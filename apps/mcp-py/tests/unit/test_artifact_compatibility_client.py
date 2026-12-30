from unittest.mock import patch
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient


def test_fetches_composed_artifact_compatibility_transport():
    client = AllyeApiClient(base_url="https://api.test", personal_access_token=None)
    with patch.object(
        AllyeApiClient,
        "_request",
        return_value={"release_id": "r", "distribution_decision": {"allowed": True}},
    ) as request:
        result = client.get_skill_artifact_compatibility(
            "skill",
            "release",
            canonical_hash="a" * 64,
            runtime="claude",
            contract_version="1.0.0",
            allow_experimental=False,
            team_id="team",
        )
    assert result["distribution_decision"]["allowed"] is True
    assert request.call_args.args == (
        "POST",
        "/api/skills/skill/releases/release/artifact/compatibility",
    )
    assert request.call_args.kwargs["json"] == {
        "canonicalHash": "a" * 64,
        "runtime": "claude",
        "contractVersion": "1.0.0",
        "allowExperimental": False,
    }
