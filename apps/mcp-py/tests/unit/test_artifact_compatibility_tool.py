import json
import pytest
from allye_mcp.application.tools.skills import SkillsTool
from tests.conftest import DEFAULT_TEAM_ID


@pytest.mark.asyncio
async def test_artifact_compatibility_returns_stable_plugin_transport(
    make_context, mock_api_client
):
    ctx = make_context(mock_api_client, default_team=DEFAULT_TEAM_ID)
    payload = {
        "release_id": "22222222-2222-2222-2222-222222222222",
        "canonical_hash": "a" * 64,
        "files": [],
        "integrity": {"valid": True},
        "manifest": {"sha256": "a" * 64, "files": []},
        "distribution_decision": {
            "release_id": "22222222-2222-2222-2222-222222222222",
            "canonical_hash": "a" * 64,
            "runtime": "claude",
            "contract_version": "1.0.0",
            "state": "compatible",
            "allowed": True,
            "adapter": "claude-workspace",
            "adapter_version": "1.0.0",
        },
    }
    mock_api_client.get_skill_artifact_compatibility.return_value = payload
    result = await SkillsTool(ctx).execute(
        {
            "action": "skill_artifact_compatibility",
            "skill_id": "11111111-1111-1111-1111-111111111111",
            "release_id": "22222222-2222-2222-2222-222222222222",
            "canonical_hash": "a" * 64,
            "runtime": "claude",
            "contract_version": "1.0.0",
            "allow_experimental": False,
        },
        ctx,
    )
    assert json.loads(result["content"][0]["text"]) == payload
