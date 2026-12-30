"""``projects`` tool: one test per action plus guards."""

from __future__ import annotations

import json
import re

import pytest

from allye_mcp.application.tools.projects import ProjectsTool
from tests.conftest import SAMPLE_TEAMS

# Retargeted (ALY-16 BR-01): project-entity calls pass no team (team_id=None);
# ``default_team`` in make_context now stands for the API default team.
from tests.projects_fixtures import api_error, fixture, load

TEAM = "11111111-1111-1111-1111-111111111111"
APP_ID = "44444444-4444-4444-4444-444444444443"
ACTIONS = [
    "project_list",
    "project_get",
    "project_create",
    "project_update",
    "project_overview",
    "app_list",
    "app_create",
    "app_update",
    "app_archive",
    "app_unarchive",
    "project_resolve",
]


@pytest.fixture()
def tool(make_context, mock_api_client):
    instance = ProjectsTool(make_context(mock_api_client, default_team=TEAM))
    instance.ctx = make_context(mock_api_client, default_team=TEAM)
    return instance


def _text(result) -> str:
    return result["content"][0]["text"]


def test_advertises_the_eleven_actions(tool):
    branches = tool.schema()["inputSchema"]["oneOf"]
    assert [b["properties"]["action"]["const"] for b in branches] == ACTIONS
    assert all(hasattr(tool, f"_handle_{action}") for action in ACTIONS)
    assert not [a for a in tool.request_models if a.endswith("_delete")]


# Retargeted (ALY-16 D-12, AC-05): project_list never filters by the default
# team; without team_id it lists every team's projects, labelled by team.
async def test_project_list_lists_all_teams_without_reading_the_default(
    tool, mock_api_client
):
    page = fixture("project_list", total=3)
    page["data"][0]["team"] = {"id": TEAM, "name": "Development", "prefix": "TEMA"}
    mock_api_client.list_projects.return_value = page
    text = _text(
        await tool.execute({"action": "project_list", "query": "aly"}, tool.ctx)
    )
    mock_api_client.list_projects.assert_called_once_with(
        team_id=None, status="active", q="aly", limit=20, offset=0
    )
    mock_api_client.get_default_team.assert_not_called()
    assert text.splitlines() == [
        "Projects (1 of 3)",
        "ALY  Allye Platform [active] · team TEMA · specs 12 (58% done)",
    ]


async def test_project_list_multi_team_without_default_lists_everything(
    make_context, mock_api_client
):
    mock_api_client.list_projects.return_value = fixture("project_list", total=1)
    tool = ProjectsTool(make_context(mock_api_client, user_teams=SAMPLE_TEAMS))
    tool.ctx = make_context(mock_api_client, user_teams=SAMPLE_TEAMS)
    result = await tool.execute({"action": "project_list"}, tool.ctx)
    assert not result.get("isError")
    assert mock_api_client.list_projects.call_args.kwargs["team_id"] is None


async def test_project_list_with_explicit_team_filters_by_it(tool, mock_api_client):
    other = SAMPLE_TEAMS[1]["id"]
    mock_api_client.list_projects.return_value = fixture("project_list", total=1)
    await tool.execute({"action": "project_list", "team_id": TEAM}, tool.ctx)
    assert mock_api_client.list_projects.call_args.kwargs["team_id"] == TEAM
    assert other  # SAMPLE_TEAMS is untouched


async def test_project_list_empty(tool, mock_api_client):
    mock_api_client.list_projects.return_value = fixture("project_list", total=0)
    mock_api_client.list_projects.return_value["data"] = []
    text = _text(await tool.execute({"action": "project_list"}, tool.ctx))
    assert "No active projects found." in text


async def test_project_get(tool, mock_api_client):
    mock_api_client.get_project.return_value = fixture("project")
    text = _text(
        await tool.execute({"action": "project_get", "project": "aly"}, tool.ctx)
    )
    mock_api_client.get_project.assert_called_once_with("ALY", team_id=None)
    assert text.startswith("ALY Allye Platform [active]")


async def test_project_create(tool, mock_api_client):
    mock_api_client.create_project.return_value = fixture("project")
    text = _text(
        await tool.execute(
            {
                "action": "project_create",
                "name": "Allye Platform",
                "key": "ALY",
                "description": "line1\\nline2",
            },
            tool.ctx,
        )
    )
    # AC-04: the team (here the default team) travels in the body only.
    mock_api_client.create_project.assert_called_once_with(
        {
            "team_id": TEAM,
            "name": "Allye Platform",
            "key": "ALY",
            "description": "line1\nline2",
        },
        team_id=None,
    )
    assert mock_api_client.get_default_team.call_count == 1
    assert text.startswith("Project created: ALY Allye Platform")
    assert "Next: projects.app_create project=ALY" in text


async def test_project_create_explicit_team_skips_the_default_read(
    make_context, mock_api_client
):
    mock_api_client.create_project.return_value = fixture("project")
    team = "22222222-2222-2222-2222-222222222222"
    teams = [{"id": TEAM, "name": "A"}, {"id": team, "name": "B"}]
    ctx = make_context(mock_api_client, user_teams=teams)
    await ProjectsTool(ctx).execute(
        {"action": "project_create", "name": "X", "key": "ALY", "team_id": team}, ctx
    )
    assert mock_api_client.create_project.call_args.args[0]["team_id"] == team
    mock_api_client.get_default_team.assert_not_called()


async def test_project_create_single_team_without_default(
    make_context, mock_api_client
):
    mock_api_client.create_project.return_value = fixture("project")
    ctx = make_context(mock_api_client, user_teams=SAMPLE_TEAMS[:1])
    await ProjectsTool(ctx).execute(
        {"action": "project_create", "name": "X", "key": "ALY"}, ctx
    )
    assert (
        mock_api_client.create_project.call_args.args[0]["team_id"]
        == SAMPLE_TEAMS[0]["id"]
    )


async def test_project_create_several_teams_without_default_is_br02_error(
    make_context, mock_api_client
):
    ctx = make_context(mock_api_client, user_teams=SAMPLE_TEAMS)
    with pytest.raises(ValueError, match="team_set_default"):
        await ProjectsTool(ctx).execute(
            {"action": "project_create", "name": "X", "key": "ALY"}, ctx
        )
    mock_api_client.create_project.assert_not_called()


async def test_explicit_team_on_project_entity_action_is_ignored(tool, mock_api_client):
    # Round 1 (OPT-04): no note line; the team is simply never sent.
    mock_api_client.get_project.return_value = fixture("project")
    await tool.execute(
        {"action": "project_get", "project": "ALY", "team_id": TEAM}, tool.ctx
    )
    mock_api_client.get_project.assert_called_once_with("ALY", team_id=None)


@pytest.mark.parametrize("key", ["aly", "A", "1ABC", "ABCDEFGHIJK", "AL-Y"])
async def test_project_create_rejects_invalid_key(tool, mock_api_client, key):
    with pytest.raises(ValueError, match="Invalid arguments for project_create: key"):
        await tool.execute(
            {"action": "project_create", "name": "X", "key": key}, tool.ctx
        )
    mock_api_client.create_project.assert_not_called()


async def test_project_create_key_taken_becomes_hint(tool, mock_api_client):
    mock_api_client.create_project.side_effect = api_error(
        "PROJECT_KEY_TAKEN", "Project key 'ALY' is already used in this tenant."
    )
    result = await tool.execute(
        {"action": "project_create", "name": "X", "key": "ALY"}, tool.ctx
    )
    assert result["isError"] is True
    assert "pick another 2-10 char uppercase key" in _text(result)


async def test_project_update_requires_a_field(tool):
    with pytest.raises(ValueError, match="requires at least one of: name, description"):
        await tool.execute({"action": "project_update", "project": "ALY"}, tool.ctx)


async def test_project_update_rejects_key_change(tool):
    with pytest.raises(ValueError, match="key"):
        await tool.execute(
            {"action": "project_update", "project": "ALY", "key": "NEW"}, tool.ctx
        )


async def test_project_update(tool, mock_api_client):
    mock_api_client.update_project.return_value = fixture("project")
    text = _text(
        await tool.execute(
            {"action": "project_update", "project": "ALY", "name": "Allye"}, tool.ctx
        )
    )
    mock_api_client.update_project.assert_called_once_with(
        "ALY", {"name": "Allye"}, team_id=None
    )
    assert text.startswith("Project updated: ALY")


async def test_project_overview(tool, mock_api_client):
    mock_api_client.get_project_overview.return_value = fixture("overview")
    text = _text(
        await tool.execute({"action": "project_overview", "project": "ALY"}, tool.ctx)
    )
    assert "velocity 1.5/wk" in text
    assert "specs 7/11 done (64%) · cancelled 1 · tasks 25/38 done" in text


@pytest.mark.parametrize("include_archived", [False, True])
async def test_app_list(tool, mock_api_client, include_archived):
    apps = load("apps")
    if not include_archived:
        apps = [a for a in apps if not a["archived_at"]]
    mock_api_client.list_project_apps.return_value = {"data": apps}
    args = {"action": "app_list", "project": "ALY"}
    if include_archived:
        args["include_archived"] = True
    text = _text(await tool.execute(args, tool.ctx))
    mock_api_client.list_project_apps.assert_called_once_with(
        "ALY", include_archived=include_archived, team_id=None
    )
    assert ("[archived]" in text) is include_archived


async def test_app_list_empty(tool, mock_api_client):
    mock_api_client.list_project_apps.return_value = {"data": []}
    text = _text(await tool.execute({"action": "app_list", "project": "ALY"}, tool.ctx))
    assert "No apps in ALY (archived apps hidden)." in text


async def test_app_create_and_name_taken(tool, mock_api_client):
    mock_api_client.create_project_app.return_value = fixture("app")
    text = _text(
        await tool.execute(
            {
                "action": "app_create",
                "project": "ALY",
                "name": "allye-api",
                "default_branch": "develop",
            },
            tool.ctx,
        )
    )
    mock_api_client.create_project_app.assert_called_once_with(
        "ALY", {"name": "allye-api", "default_branch": "develop"}, team_id=None
    )
    assert text.startswith("App created: allye-api (id 44444444-")
    mock_api_client.create_project_app.side_effect = api_error(
        "PROJECT_APP_NAME_TAKEN", "App 'allye-api' already exists in ALY."
    )
    result = await tool.execute(
        {"action": "app_create", "project": "ALY", "name": "allye-api"}, tool.ctx
    )
    assert "use app_update" in _text(result)


async def test_app_update(tool, mock_api_client):
    mock_api_client.update_project_app.return_value = fixture("app")
    text = _text(
        await tool.execute(
            {
                "action": "app_update",
                "project": "ALY",
                "app": "allye-api",
                "default_branch": "main",
            },
            tool.ctx,
        )
    )
    mock_api_client.update_project_app.assert_called_once_with(
        "ALY", "allye-api", {"default_branch": "main"}, team_id=None
    )
    assert text.startswith("App updated: allye-api")
    with pytest.raises(ValueError, match="app_update requires"):
        await tool.execute(
            {"action": "app_update", "project": "ALY", "app": "allye-api"}, tool.ctx
        )


@pytest.mark.parametrize("app", ["allye-legacy", APP_ID])
async def test_app_archive_and_unarchive_by_name_or_uuid(tool, mock_api_client, app):
    archived = load("apps")[2]
    mock_api_client.archive_project_app.return_value = {"data": archived}
    mock_api_client.unarchive_project_app.return_value = {
        "data": {**archived, "archived_at": None}
    }
    text = _text(
        await tool.execute(
            {"action": "app_archive", "project": "ALY", "app": app}, tool.ctx
        )
    )
    assert text == (
        "App archived: allye-legacy (spec links kept; hidden from app_list)"
    )
    mock_api_client.archive_project_app.assert_called_once_with(
        "ALY", app, team_id=None
    )
    text = _text(
        await tool.execute(
            {"action": "app_unarchive", "project": "ALY", "app": app}, tool.ctx
        )
    )
    assert text == "App unarchived: allye-legacy"
    mock_api_client.unarchive_project_app.assert_called_once_with(
        "ALY", app, team_id=None
    )


# ALY-16.3 (BR-07, D-01, AC-09, AC-16): project_resolve.
RESOLVED = {
    "repository_url": "host/org/repo",
    "status": "resolved",
    "match": {
        "project": {"id": "p-1", "key": "ALY", "name": "Allye Platform"},
        "app": {
            "id": APP_ID,
            "name": "allye-api",
            "repository_url": "https://host/org/repo",
            "default_branch": "develop",
        },
        "team": {"id": TEAM, "name": "Development", "prefix": "TEMA"},
    },
    "candidates": [],
}


def _json_block(text: str):
    blocks = re.findall(r"```json\n(.*?)\n```", text, re.S)
    assert len(blocks) == 1, text
    return json.loads(blocks[0])


async def test_project_resolve_strips_credentials_query_and_fragment(
    tool, mock_api_client
):
    # AC-16: the POST body carries https://host/org/repo; nothing echoes the token.
    mock_api_client.resolve_project_app.return_value = RESOLVED
    result = await tool.execute(
        {
            "action": "project_resolve",
            "repository_url": "https://user:tok@host/org/repo?x=1#y",
        },
        tool.ctx,
    )
    mock_api_client.resolve_project_app.assert_called_once_with("https://host/org/repo")
    mock_api_client.get_default_team.assert_not_called()
    text = _text(result)
    assert not result.get("isError")
    assert "tok" not in text and "user:" not in text
    assert text.startswith("Repository host/org/repo: resolved")
    assert "team: Development [TEMA]" in text
    assert _json_block(text) == RESOLVED


async def test_project_resolve_sends_scp_form_without_user(tool, mock_api_client):
    mock_api_client.resolve_project_app.return_value = RESOLVED
    await tool.execute(
        {"action": "project_resolve", "repository_url": "git@host:org/repo.git"},
        tool.ctx,
    )
    mock_api_client.resolve_project_app.assert_called_once_with("host:org/repo.git")


@pytest.mark.parametrize(
    "status,match,candidates,expected",
    [
        ("resolved", {**RESOLVED["match"], "app": None}, [], "no single app"),
        ("ambiguous", None, [RESOLVED["match"]], "Next: ask the user which project"),
        ("not_found", None, [], ".allye/project.json"),
    ],
)
async def test_project_resolve_renders_every_status(
    tool, mock_api_client, status, match, candidates, expected
):
    # AC-09: text plus one JSON block with the D-01 fields, for every status.
    data = {
        "repository_url": "host/org/repo",
        "status": status,
        "match": match,
        "candidates": candidates,
    }
    mock_api_client.resolve_project_app.return_value = data
    text = _text(
        await tool.execute(
            {"action": "project_resolve", "repository_url": "https://host/org/repo"},
            tool.ctx,
        )
    )
    assert expected in text
    assert _json_block(text) == data


async def test_project_resolve_cuts_userinfo_at_the_last_at(tool, mock_api_client):
    mock_api_client.resolve_project_app.return_value = RESOLVED
    await tool.execute(
        {"action": "project_resolve", "repository_url": "https://u:p@ss@host/org/repo"},
        tool.ctx,
    )
    (sent,) = mock_api_client.resolve_project_app.call_args.args
    assert sent == "https://host/org/repo"
    assert "ss@" not in sent and "u:p" not in sent


@pytest.mark.parametrize(
    "raw",
    [
        "https://user:secret@host/org/my repo",
        "https://user:secret@host/\x01",
        "https://user:se cret@host/org/repo",
        "user:sec/ret@host:org/repo",
    ],
)
async def test_project_resolve_malformed_input_is_stripped_and_left_to_the_api(
    tool, mock_api_client, raw
):
    # OPT-04: no local validation; the API's 400 is the tool error, and the
    # credentials never reach the API nor the tool output.
    mock_api_client.resolve_project_app.side_effect = api_error(
        "INVALID_REPOSITORY_URL", "repository_url is not valid", status=400
    )
    result = await tool.execute(
        {"action": "project_resolve", "repository_url": raw}, tool.ctx
    )
    (sent,) = mock_api_client.resolve_project_app.call_args.args
    assert "secret" not in sent and "user" not in sent and "cret" not in sent
    text = _text(result)
    assert result["isError"] is True
    assert text.startswith("Error (INVALID_REPOSITORY_URL): repository_url is not")
    assert "secret" not in text and "cret" not in text and raw not in text
    assert "Next: pass a clone URL" in text


@pytest.mark.parametrize(
    "code,message",
    [
        ("INVALID_REPOSITORY_URL", "repository_url is not a supported repository URL"),
        ("VALIDATION_FAILED", "repository_url must be a string"),
    ],
)
async def test_project_resolve_api_400_is_a_tool_error_with_the_api_message(
    tool, mock_api_client, code, message
):
    mock_api_client.resolve_project_app.side_effect = api_error(
        code, message, status=400
    )
    result = await tool.execute(
        {
            "action": "project_resolve",
            "repository_url": "ftp://user:secret@host/org/repo",
        },
        tool.ctx,
    )
    text = _text(result)
    assert result["isError"] is True
    assert text.startswith(f"Error ({code}): {message}")
    assert "secret" not in text and "ftp://" not in text
    assert "Next:" in text


@pytest.mark.parametrize(
    "args,match",
    [
        ({}, "repository_url"),
        ({"repository_url": ""}, "repository_url"),
        ({"repository_url": "https://h/" + "a" * 500}, "repository_url"),
        ({"repository_url": "https://h/o/r", "project": "ALY"}, "project"),
    ],
)
async def test_project_resolve_inputs_are_strict(tool, mock_api_client, args, match):
    with pytest.raises(ValueError, match=match):
        await tool.execute({"action": "project_resolve", **args}, tool.ctx)
    mock_api_client.resolve_project_app.assert_not_called()
