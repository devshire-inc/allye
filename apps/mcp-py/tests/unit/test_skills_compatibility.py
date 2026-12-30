from __future__ import annotations

import pytest

from allye_mcp.application.tools.skills import SkillsTool
from tests.conftest import DEFAULT_TEAM_ID

SKILL_ID = "11111111-1111-1111-1111-111111111111"
RELEASE_ID = "22222222-2222-2222-2222-222222222222"
HASH = "a" * 64


@pytest.mark.asyncio
async def test_skill_compatibility_forwards_stable_runtime_and_contract_version(
    make_context, mock_api_client
):
    context = make_context(mock_api_client, default_team=DEFAULT_TEAM_ID)
    mock_api_client.get_skill_compatibility.return_value = {
        "release_id": RELEASE_ID,
        "canonical_hash": HASH,
        "runtime": "codex",
        "contract_version": "1.0.0",
        "state": "experimental",
        "allowed": False,
        "adapter": "codex-workspace",
        "adapter_version": "1.0.0",
        "limitations": ["Requires explicit acknowledgement"],
        "code": "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED",
    }

    result = await SkillsTool(context).execute(
        {
            "action": "skill_compatibility",
            "skill_id": SKILL_ID,
            "release_id": RELEASE_ID,
            "canonical_hash": HASH,
            "runtime": "codex",
            "contract_version": "1.0.0",
            "allow_experimental": False,
        },
        context,
    )

    content = result["content"][0]["text"]
    assert "State: experimental" in content
    assert "Distribution: blocked" in content
    assert f"Release: {RELEASE_ID}" in content
    assert f"Canonical hash: {HASH}" in content
    assert "Adapter: codex-workspace (1.0.0)" in content
    mock_api_client.get_skill_compatibility.assert_called_once_with(
        SKILL_ID,
        RELEASE_ID,
        canonical_hash=HASH,
        runtime="codex",
        contract_version="1.0.0",
        allow_experimental=False,
        # ALY-27 [BR-02]: compatibility is gate-exempt and sends no team.
        team_id=None,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "state, allowed",
    [
        ("compatible", True),
        ("experimental", False),
        ("incompatible", False),
        ("unsupported", False),
        ("unknown", False),
    ],
)
async def test_skill_compatibility_formats_each_api_owned_state(
    make_context, mock_api_client, state, allowed
):
    context = make_context(mock_api_client, default_team=DEFAULT_TEAM_ID)
    mock_api_client.get_skill_compatibility.return_value = {
        "release_id": RELEASE_ID,
        "canonical_hash": HASH,
        "runtime": "codex",
        "contract_version": "1.0.0",
        "state": state,
        "allowed": allowed,
        "adapter": None,
        "adapter_version": None,
        "limitations": [],
        "code": None,
    }
    result = await SkillsTool(context).execute(
        {
            "action": "skill_compatibility",
            "skill_id": SKILL_ID,
            "release_id": RELEASE_ID,
            "canonical_hash": HASH,
            "runtime": "codex",
            "contract_version": "1.0.0",
            "allow_experimental": allowed,
        },
        context,
    )
    assert f"State: {state}" in result["content"][0]["text"]
    assert (
        f"Distribution: {'allowed' if allowed else 'blocked'}"
        in result["content"][0]["text"]
    )
