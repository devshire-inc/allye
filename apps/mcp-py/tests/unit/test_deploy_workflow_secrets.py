"""The deploy workflows send ALLYE_MCP_CLIENT_SECRET to Railway only on stdin (ALY-198).

Each test extracts the run block of the "Set Railway variables" step as text, runs it
with bash and a fake ``railway`` first on PATH that records argv and stdin, and checks
the secret never reaches a command argument. Assertions compare booleans so a failure
never prints the (throwaway) value.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import textwrap
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
WORKFLOWS = ROOT / ".github" / "workflows"
WORKFLOW_FILES = ["mcp-hml.yml", "mcp-prod.yml"]
SECRET_NAME = "ALLYE_MCP_CLIENT_SECRET"
THROWAWAY_SECRET = "throwaway-test-value-7f3c"
SERVICE_ID = "fake-service-id"
# Staging takes its public addresses from the GitHub environment.
STAGING_ADDRESSES = {
    "OAUTH_ISSUER_URL": "https://api.staging.example/oauth/v2",
    "OAUTH_INTERNAL_RESOURCE": "https://api.staging.example/internal/mcp",
    "MCP_RESOURCE": "https://mcp.staging.example/mcp",
    "WEB_ORIGIN": "https://staging.example",
}
CALL_MARKER = "::fake-railway-call::"

FAKE_RAILWAY = """#!/bin/bash
set -eu
log="$FAKE_RAILWAY_LOG"
n=$(cat "$log/count" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$log/count"
printf '%s\\0' "$@" > "$log/call-$n.argv"
: > "$log/call-$n.stdin"
for arg in "$@"; do
  if [ "$arg" = "--stdin" ]; then
    cat > "$log/call-$n.stdin"
  fi
done
echo "${CALL_MARKER}$n"
""".replace("${CALL_MARKER}", CALL_MARKER)


def extract_set_variables_run(text: str) -> str:
    lines = text.splitlines()
    start = next(
        i
        for i, line in enumerate(lines)
        if line.strip().startswith("- name: Set Railway variables")
    )
    run_idx = next(
        i for i in range(start + 1, len(lines)) if lines[i].strip() == "run: |"
    )
    run_indent = len(lines[run_idx]) - len(lines[run_idx].lstrip())
    block: list[str] = []
    for line in lines[run_idx + 1 :]:
        if line.strip() and len(line) - len(line.lstrip()) <= run_indent:
            break
        block.append(line)
    return textwrap.dedent("\n".join(block)) + "\n"


def run_step(
    workflow: str,
    tmp_path: Path,
    secret: str,
    changes: dict[str, str] | None = None,
) -> dict:
    script = extract_set_variables_run((WORKFLOWS / workflow).read_text())
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    fake = fake_bin / "railway"
    fake.write_text(FAKE_RAILWAY)
    fake.chmod(0o755)
    log = tmp_path / "log"
    log.mkdir()
    path = f"{fake_bin}:/usr/bin:/bin"
    assert shutil.which("railway", path=path) == str(fake)
    env = {
        "PATH": path,
        "FAKE_RAILWAY_LOG": str(log),
        "RAILWAY_TOKEN": "fake-token",
        "RAILWAY_SERVICE_ID": SERVICE_ID,
        "ALLYE_API_URL": "http://api.internal:3001",
        SECRET_NAME: secret,
        **STAGING_ADDRESSES,
        **(changes or {}),
    }
    result = subprocess.run(
        ["bash", "-c", script],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=30,
        cwd=tmp_path,
    )
    count = int((log / "count").read_text()) if (log / "count").exists() else 0
    calls = []
    for n in range(1, count + 1):
        argv = (log / f"call-{n}.argv").read_bytes().split(b"\0")[:-1]
        calls.append(
            {
                "n": n,
                "argv": [a.decode() for a in argv],
                "stdin": (log / f"call-{n}.stdin").read_text(),
            }
        )
    return {"script": script, "result": result, "calls": calls}


@pytest.mark.parametrize("workflow", WORKFLOW_FILES)
def test_secret_reaches_railway_only_on_stdin_after_mask(
    workflow: str, tmp_path: Path
) -> None:
    run = run_step(workflow, tmp_path, THROWAWAY_SECRET)
    result, calls = run["result"], run["calls"]
    assert result.returncode == 0, "step failed"
    assert calls, "railway was never called"

    leaked_in_argv = any(
        THROWAWAY_SECRET in arg for call in calls for arg in call["argv"]
    )
    assert not leaked_in_argv, "secret value found in a railway argument"

    expected_argv = [
        "variable",
        "set",
        SECRET_NAME,
        "--stdin",
        "--service",
        SERVICE_ID,
        "--skip-deploys",
    ]
    secret_calls = [c for c in calls if c["argv"] == expected_argv]
    assert len(secret_calls) == 1, "expected exactly one stdin call for the secret"
    stdin_matches = secret_calls[0]["stdin"] == THROWAWAY_SECRET
    assert stdin_matches, "secret call stdin does not carry the exact value"

    others_carry_secret = any(
        THROWAWAY_SECRET in c["stdin"] for c in calls if c is not secret_calls[0]
    )
    assert not others_carry_secret, "secret value sent on another call's stdin"
    names_on_argv = any(
        SECRET_NAME in arg
        for c in calls
        if c is not secret_calls[0]
        for arg in c["argv"]
    )
    assert not names_on_argv, "secret variable also set through another call"

    out_lines = result.stdout.splitlines()
    mask_line = f"::add-mask::{THROWAWAY_SECRET}"
    mask_positions = [i for i, line in enumerate(out_lines) if line == mask_line]
    call_line = f"{CALL_MARKER}{secret_calls[0]['n']}"
    call_positions = [i for i, line in enumerate(out_lines) if line == call_line]
    assert mask_positions, "no ::add-mask:: line for the secret"
    assert call_positions, "secret call marker missing from output"
    assert (
        mask_positions[0] < call_positions[0]
    ), "mask line does not precede the secret call"

    printed_elsewhere = any(
        THROWAWAY_SECRET in line
        for i, line in enumerate(out_lines)
        if i not in mask_positions
    ) or (THROWAWAY_SECRET in result.stderr)
    assert not printed_elsewhere, "secret value printed outside the mask command"


@pytest.mark.parametrize("workflow", WORKFLOW_FILES)
def test_empty_secret_fails_naming_the_variable_only(
    workflow: str, tmp_path: Path
) -> None:
    run = run_step(workflow, tmp_path, "")
    result, calls = run["result"], run["calls"]
    assert result.returncode != 0, "step succeeded with an empty secret"
    assert not calls, "railway was called before the empty secret was rejected"
    output = result.stdout + result.stderr
    assert f"::error::Required GitHub secret is not configured: {SECRET_NAME}" in output
    assert "fake-token" not in output
    assert SERVICE_ID not in output


@pytest.mark.parametrize("workflow", WORKFLOW_FILES)
@pytest.mark.parametrize(
    "name", ["RAILWAY_TOKEN", "RAILWAY_SERVICE_ID", "ALLYE_API_URL", SECRET_NAME]
)
def test_the_word_unset_is_refused_like_an_empty_value(
    workflow: str, name: str, tmp_path: Path
) -> None:
    """ALY-368 BR-06: "unset" stands for no value, and the deploy needs each one."""
    run = run_step(workflow, tmp_path, THROWAWAY_SECRET, {name: "unset"})
    assert run["result"].returncode == 1
    assert not run["calls"]
    message = f"::error::Required GitHub secret is not configured: {name}"
    assert message in run["result"].stdout


@pytest.mark.parametrize("name", list(STAGING_ADDRESSES))
@pytest.mark.parametrize("value", ["", "unset"])
def test_staging_needs_each_of_its_addresses(
    name: str, value: str, tmp_path: Path
) -> None:
    run = run_step("mcp-hml.yml", tmp_path, THROWAWAY_SECRET, {name: value})
    assert run["result"].returncode == 1
    assert not run["calls"]
    message = f"::error::Required GitHub secret is not configured: {name}"
    assert message in run["result"].stdout


def test_staging_addresses_reach_the_service(tmp_path: Path) -> None:
    calls = run_step("mcp-hml.yml", tmp_path, THROWAWAY_SECRET)["calls"]
    sent = [arg for call in calls for arg in call["argv"]]
    assert "ALLYE_AUTH_SERVER_URL=https://api.staging.example/oauth/v2" in sent
    assert "ALLYE_JWKS_URL=https://api.staging.example/oauth/v2/jwks" in sent
    assert "ALLYE_MCP_RESOURCE=https://mcp.staging.example/mcp" in sent
    assert "ALLYE_INTERNAL_RESOURCE=https://api.staging.example/internal/mcp" in sent
    assert 'ALLYE_ALLOWED_ORIGINS=["https://staging.example"]' in sent
    assert "ALLYE_KB_BASE_URL=https://staging.example/hq" in sent


def test_secret_handling_is_identical_in_both_workflows() -> None:
    def secret_lines(workflow: str) -> list[str]:
        script = extract_set_variables_run((WORKFLOWS / workflow).read_text())
        return [line.strip() for line in script.splitlines() if SECRET_NAME in line]

    hml, prod = (secret_lines(w) for w in WORKFLOW_FILES)
    assert hml, "no secret handling found"
    assert hml == prod


# Staging deploys the TypeScript server: apps/mcp/test/deploy-workflows.test.ts.
@pytest.mark.parametrize(
    ("workflow", "environment", "branch"),
    [("mcp-prod.yml", "prod", "main")],
)
def test_deploys_only_the_mcp_folder_and_hides_its_private_address(
    workflow: str, environment: str, branch: str
) -> None:
    """ALY-368 AC-03, AC-06 and BR-09, in a repository with public logs."""
    text = (WORKFLOWS / workflow).read_text()
    assert f'branches: ["{branch}"]' in text
    assert re.findall(r'^      - "(.*)"$', text, re.M) == [
        "apps/mcp-py/**",
        "!apps/mcp-py/docs/**",
        "!apps/mcp-py/*.md",
        f".github/workflows/{workflow}",
    ]
    assert f"    environment: {environment}\n" in text
    assert "pull_request" not in text
    assert "vars." not in text
    assert re.findall(r"railway up .*", text) == [
        'railway up apps/mcp-py --path-as-root --service "$RAILWAY_SERVICE_ID" --ci'
        ' > "$RUNNER_TEMP/railway-up.log" 2>&1 || {'
    ]


def test_railway_command_comes_from_the_lockfile_with_an_exact_version() -> None:
    package = json.loads((ROOT / "package.json").read_text())
    version = package["devDependencies"].get("@railway/cli", "missing")
    assert re.fullmatch(r"\d+\.\d+\.\d+", version)
    # bun.lock has commas at the end of lists, so it is read as text.
    lock = (ROOT / "bun.lock").read_text()
    assert f'"@railway/cli": ["@railway/cli@{version}", ' in lock


@pytest.mark.parametrize("workflow", WORKFLOW_FILES)
def test_the_job_installs_only_the_tools_of_the_root_and_uses_no_cache(
    workflow: str,
) -> None:
    text = (WORKFLOWS / workflow).read_text()
    before_railway = text.split("- name: Install Railway CLI")[0]
    assert re.findall(r"bun install.*", before_railway) == [
        "bun install --frozen-lockfile --filter allye-core"
    ]
    assert "node-version-file: .node-version" in text
    assert "no-cache: true" in text
    assert not re.search(r"^\s*cache:|actions/cache", text, re.M)
