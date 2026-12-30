import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tools.skills import SkillsTool

FIXTURES = json.loads(
    (
        Path(__file__).resolve().parents[1] / "fixtures" / "canonical-skills.json"
    ).read_text()
)["cases"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", FIXTURES, ids=lambda case: case["id"])
async def test_skill_validate_forwards_each_canonical_fixture_without_local_policy(
    make_context, case
):
    api = MagicMock()
    api.get_default_team.return_value = {"id": "team-1", "name": "T"}
    expected = {
        "contractVersion": "1.0",
        "valid": case["valid"],
        "issues": [{**issue, "message": "API-owned"} for issue in case["issues"]],
    }
    api.validate_skill_package.return_value = expected
    context = make_context(api)

    result = await SkillsTool(context).execute(
        {
            "action": "skill_validate",
            "skill_package": {"contractVersion": "1.0", "files": case["files"]},
        },
        context,
    )

    text = result["content"][0]["text"]
    assert str(case["valid"]) in text
    for issue in case["issues"]:
        assert issue["code"] in text
        assert issue["severity"] in text
        assert issue["path"] in text
    # ALY-27 [BR-02]: validation is gate-exempt and sends no team by default.
    api.validate_skill_package.assert_called_once_with(
        {"contractVersion": "1.0", "files": case["files"]}, team_id=None
    )
