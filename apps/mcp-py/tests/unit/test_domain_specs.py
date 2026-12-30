"""SpecService wrappers and pure helpers."""

from __future__ import annotations

import pytest

from allye_mcp.domain.specs import SpecService, default_diff_range
from tests.projects_fixtures import fixture


@pytest.fixture()
def specs(mock_api_client):
    return SpecService(mock_api_client)


@pytest.mark.parametrize(
    "current,expected", [(1, None), (None, None), (2, (1, 2)), (5, (4, 5))]
)
def test_default_diff_range(current, expected):
    assert default_diff_range(current) == expected


async def test_stale_uses_stale_days_on_the_list_route(specs, mock_api_client):
    mock_api_client.list_specs.return_value = fixture("spec_list")
    page = await specs.stale("ALY", days=10, limit=5, team_id="t1")
    mock_api_client.list_specs.assert_called_once_with(
        team_id="t1", project_id="ALY", stale_days=10, limit=5
    )
    assert page.items[0]["key"] == "ALY-7"


async def test_list_forwards_filters(specs, mock_api_client):
    mock_api_client.list_specs.return_value = fixture("spec_list")
    await specs.list(project_id="ALY", include_cancelled=True)
    mock_api_client.list_specs.assert_called_once_with(
        team_id=None, project_id="ALY", include_cancelled=True
    )


async def test_transition_and_reads(specs, mock_api_client):
    mock_api_client.transition_spec.return_value = fixture("spec_transition")
    mock_api_client.list_spec_versions.return_value = fixture("spec_versions")
    mock_api_client.diff_spec_versions.return_value = fixture("spec_diff")
    mock_api_client.list_spec_anchors.return_value = fixture("anchors")
    mock_api_client.get_spec_context.return_value = fixture("spec_context")

    result = await specs.transition("ALY-7", "submit")
    assert result["transition"]["to"] == "in_review"
    mock_api_client.transition_spec.assert_called_once_with(
        "ALY-7", "submit", {}, team_id=None
    )
    versions = await specs.versions("ALY-7", limit=3)
    assert [v["version"] for v in versions] == [4, 3, 2]
    mock_api_client.list_spec_versions.assert_called_once_with("ALY-7", team_id=None)
    assert (await specs.diff("ALY-7", 3, 4))["to"] == 4
    assert len(await specs.anchors("ALY-7", include_deprecated=True)) == 7
    assert (await specs.context("ALY-7"))["spec"]["key"] == "ALY-7"


async def test_dependencies(specs, mock_api_client):
    mock_api_client.add_spec_dependency.return_value = fixture("spec_dependencies")
    mock_api_client.remove_spec_dependency.return_value = fixture("spec_dependencies")
    await specs.add_dependency("ALY-7", "ALY-5")
    await specs.remove_dependency("ALY-7", "ALY-5")
    mock_api_client.add_spec_dependency.assert_called_once_with(
        "ALY-7", "ALY-5", team_id=None
    )
    mock_api_client.remove_spec_dependency.assert_called_once_with(
        "ALY-7", "ALY-5", team_id=None
    )
