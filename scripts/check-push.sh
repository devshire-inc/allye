#!/usr/bin/env bash
# Local check before a push. GitHub Actions only deploys, so tests and build run here first, for the parts of the
# repository that the commit changes: apps/api, apps/mcp-py, the web app with the desktop app, and the workflows.
#   scripts/check-push.sh          run the checks on the current commit and remember the pass
#   scripts/check-push.sh verify   used by .githooks/pre-push: refuse commits that did not pass
# A pass is stored per content (git tree) in the shared .git folder, so it also counts in other
# worktrees and after a merge or commit message change that leaves the files the same.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
passes="$(git rev-parse --path-format=absolute --git-common-dir)/local-check-passes"

# The commit of origin/develop that the work starts from; empty when this clone has none.
base_of() { git merge-base "$1" origin/develop 2>/dev/null || true; }

# parts_of COMMIT: the parts whose checks the commit needs, one per line: api, mcp, web, workflows. Compared with
# origin/develop; without it every part. A file of the root belongs to the web app, whose install it changes.
parts_of() {
  local base files
  base="$(base_of "$1")"
  if [ -z "$base" ]; then printf 'api\nmcp\nweb\nworkflows\n'; return 0; fi
  # No rename detection: code moved into docs/ must still show the file that left.
  files="$(git diff --no-renames --name-only "$base" "$1")" || return 1
  while IFS= read -r file; do
    case "$file" in
      "") ;;
      # Tests of the API and of the MCP server read the workflow files.
      .github/*) printf 'api\nmcp\nworkflows\n' ;;
      # The test of the web and desktop workflows is in scripts/ and reads the versions of the root.
      scripts/* | package.json | bun.lock) printf 'web\nworkflows\n' ;;
      # Several unit tests of the API read its docs, so they need a pass too.
      apps/api/*) echo api ;;
      # Docs of the other parts and of the root start no deploy and no check.
      apps/mcp-py/docs/* | docs/*) ;;
      apps/mcp-py/*/*) echo mcp ;;
      apps/mcp-py/*.md) ;;
      apps/mcp-py/*) echo mcp ;;
      */*) echo web ;;
      *.md | LICENSE) ;;
      *) echo web ;;
    esac
  done <<<"$files" | sort -u
}

check_api() (
  cd apps/api
  # Closed local addresses: the unit tests must never reach the database of a local .env.
  export DATABASE_URL=postgresql://test@127.0.0.1:1/none
  export OAUTH_DATABASE_URL=postgresql://test@127.0.0.1:1/none
  npm run build
  npm run test:module -- test/unit
)

check_mcp() (
  cd apps/mcp-py
  python=python3
  if [ -x .venv/bin/python ]; then python=.venv/bin/python; fi
  "$python" -m black --check allye_mcp tests
  "$python" -m flake8 allye_mcp tests
  "$python" -m mypy allye_mcp
  "$python" -m pytest tests -q
)

check_web() (
  cd apps/web
  # Low priority: the computer stays usable while the checks run.
  renice -n 10 "$BASHPID" >/dev/null 2>&1 || true
  # The limits of the speed tests are set for this version: on Node 22 two of them need ten times longer and fail.
  node_major="$(bun run --silent node -p 'process.versions.node.split(".")[0]')"
  if [ "$node_major" -lt 26 ]; then
    echo "The web tests need Node 26 or later, this shell gives Node $node_major." >&2
    return 1
  fi
  bun run lint
  bun run typecheck
  # The tests the branch affects, compared with origin/develop. A change of apps/web/package.json, the vitest
  # config or the test setup runs the whole suite. Run the full suite once before opening a pull request.
  if [ -n "$(cd ../.. && base_of HEAD)" ]; then bun run test:changed; else bun run test; fi
  bun run build
)

check_workflows() (
  node --test scripts/workflows.test.mjs
)

run_checks() {
  local parts part
  parts="$(parts_of HEAD)"
  echo "Parts to check: $(tr '\n' ' ' <<<"${parts:-none}")"
  # A command that fails ends the script (set -e), so the parts run outside any condition.
  for part in $parts; do
    echo "== $part"
    "check_$part"
  done
}

verify() {
  local ref sha remote_ref remote_sha parts failed=0
  while read -r ref sha remote_ref remote_sha; do
    # A deleted branch has an all-zero sha.
    [ -n "${sha//0/}" ] || continue
    if [ -e "$passes/$(git rev-parse "$sha^{tree}")" ]; then continue; fi
    # Only docs: no part needs a check. A clone without origin/develop cannot tell.
    if parts="$(parts_of "$sha")" && [ -z "$parts" ]; then continue; fi
    echo "push refused: ${ref#refs/heads/} (${sha:0:8}) did not pass the local check." >&2
    failed=1
  done
  if [ "$failed" = 1 ]; then
    echo "Commit your work, run: bun run check:push   then push again." >&2
  fi
  return "$failed"
}

if [ "${1:-run}" = verify ]; then
  verify
  exit
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "Commit or stash your changes first: the check must cover exactly what you push." >&2
  exit 1
fi
git config core.hooksPath .githooks
tree="$(git rev-parse 'HEAD^{tree}')"
run_checks
if [ -n "$(git status --porcelain)" ] || [ "$(git rev-parse 'HEAD^{tree}')" != "$tree" ]; then
  echo "The files changed during the check, so the result does not count. Run it again." >&2
  exit 1
fi
mkdir -p "$passes"
touch "$passes/$tree"
echo "Local check passed for $(git rev-parse --short HEAD). You can push."
