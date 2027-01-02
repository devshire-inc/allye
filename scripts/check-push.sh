#!/usr/bin/env bash
# Local check before a push, for the parts of the repository that the commit changes: apps/api, apps/desktop, apps/mcp,
# apps/mcp-py, apps/web, and the scripts with the workflows. It is the fast one: every pull request runs
# .github/workflows/check.yml.
#   scripts/check-push.sh          run the checks on the current commit and remember the pass
#   scripts/check-push.sh verify   used by .githooks/pre-push: refuse commits that did not pass
#   scripts/check-push.sh parts BASE   used by check.yml: only print the parts that differ from the commit BASE
# A pass is stored per content (git tree) in the shared .git folder, so it also counts in other
# worktrees and after a merge or commit message change that leaves the files the same.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
passes="$(git rev-parse --path-format=absolute --git-common-dir)/local-check-passes"

# The commit of origin/develop that the work starts from; empty when this clone has none.
base_of() { git merge-base "$1" origin/develop 2>/dev/null || true; }

# parts_of COMMIT [BASE]: the parts whose checks the commit needs, one per line: api, desktop, mcp, mcp-py, scripts, web.
# Compared with BASE, else with origin/develop; without both every part. check.yml uses the same list, so a pull request
# and a push check the same parts.
parts_of() {
  local base files all='api\ndesktop\nmcp\nmcp-py\nscripts\nweb\n'
  base="${2:-$(base_of "$1")}"
  if [ -z "$base" ]; then printf "$all"; return 0; fi
  # No rename detection: code moved into docs/ must still show the file that left.
  files="$(git diff --no-renames --name-only "$base" "$1")" || return 1
  while IFS= read -r file; do
    # The tests in scripts/ read the manifests of the apps, the workflows and the files of the desktop app.
    case "$file" in apps/*/package.json | apps/desktop/*) echo scripts ;; esac
    case "$file" in
      "") ;;
      # What every install and every app uses, and the workflows, which the tests of the API and of both MCP servers read.
      .github/* | packages/* | scripts/check-tools.mjs | scripts/patches/*) printf "$all" ;;
      .dockerignore | .railwayignore) printf 'api\nmcp\nscripts\n' ;;
      scripts/* | .githooks/*) echo scripts ;;
      # Several unit tests of the API read its docs, so they need a pass too.
      apps/api/*) echo api ;;
      # The desktop app is a shell around the web app: its preload is part of what the web tests expect.
      apps/desktop/*) printf 'desktop\nweb\n' ;;
      apps/web/*) echo web ;;
      # Not configured yet: nothing to check but its manifest.
      apps/mobile/*) ;;
      # Docs of the other parts and of the root start no deploy and no check.
      apps/mcp/docs/* | apps/mcp-py/docs/* | docs/*) ;;
      # Python records the contract and tests it; the TypeScript tests read a fixture of the Python ones.
      apps/mcp/contract/* | apps/mcp-py/tests/fixtures/*) printf 'mcp\nmcp-py\n' ;;
      apps/mcp/*/* | apps/mcp-py/*/*) cut -d/ -f2 <<<"$file" ;;
      apps/mcp/*.md | apps/mcp-py/*.md) ;;
      apps/mcp/* | apps/mcp-py/*) cut -d/ -f2 <<<"$file" ;;
      *.md | LICENSE) ;;
      # A manifest, the lockfile or a shared setting of the root.
      *) printf "$all" ;;
    esac
  done <<<"$files" | sort -u
}

check_api() (
  cd apps/api
  # Closed local addresses: the unit tests must never reach the database of a local .env.
  export DATABASE_URL=postgresql://test@127.0.0.1:1/none
  export OAUTH_DATABASE_URL=postgresql://test@127.0.0.1:1/none
  bun run lint
  bun run build
  bun run test:unit
)

check_desktop() (
  cd apps/desktop
  bun run lint
  bun run typecheck
  bun run compile
)

check_mcp() (
  cd apps/mcp
  bun run lint
  bun run typecheck
  bun run test
  bun run build
)

check_mcp-py() (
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
  bun run lint
  bun run typecheck
  # The tests the branch affects, compared with origin/develop. A change of apps/web/package.json, the vitest
  # config or the test setup runs the whole suite. Run the full suite once before opening a pull request.
  if [ -n "$(cd ../.. && base_of HEAD)" ]; then bun run test:changed; else bun run test; fi
  bun run build
)

check_scripts() (
  bun run --silent node scripts/check-tools.mjs --repository
  bun run --silent node --test scripts/*.test.mjs
)

run_checks() {
  local parts part
  parts="$(parts_of HEAD)"
  echo "Parts to check: $(tr '\n' ' ' <<<"${parts:-none}")"
  # Asked through Bun: the Node of its scripts can be another one than the Node of this shell.
  bun run --silent node scripts/check-tools.mjs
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

if [ "${1:-run}" = parts ]; then
  parts_of HEAD "${2:?the commit to compare with}"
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
