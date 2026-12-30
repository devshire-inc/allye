"""ProjectService / EpicService against contract fixtures."""

from __future__ import annotations

import pytest

from allye_mcp.domain.projects import (
    EpicService,
    ProjectService,
    as_page,
    strip_repository_url,
)
from tests.projects_fixtures import fixture, load

API_ID = "44444444-4444-4444-4444-444444444441"
LEGACY_ID = "44444444-4444-4444-4444-444444444443"


@pytest.fixture()
def projects(mock_api_client):
    return ProjectService(mock_api_client)


@pytest.fixture()
def epics(mock_api_client):
    return EpicService(mock_api_client)


def test_as_page_reads_pagination_total():
    page = as_page(fixture("project_list", total=31))
    assert page.total == 31
    assert page.items[0]["key"] == "ALY"
    assert as_page(load("apps")).total == 3
    assert as_page(None).items == []


async def test_list_sends_team_status_query_and_paging(projects, mock_api_client):
    mock_api_client.list_projects.return_value = fixture("project_list")
    page = await projects.list(team_id="t1", status="active", query="aly", limit=5)
    mock_api_client.list_projects.assert_called_once_with(
        team_id="t1", status="active", q="aly", limit=5, offset=0
    )
    assert page.total == 1


async def test_refs_by_key_go_straight_to_the_api(projects, mock_api_client):
    mock_api_client.get_project.return_value = fixture("project")
    project = await projects.get("ALY", team_id="t1")
    assert project["key"] == "ALY"
    mock_api_client.get_project.assert_called_once_with("ALY", team_id="t1")
    mock_api_client.list_projects.assert_not_called()


async def test_app_ids_resolves_names_including_archived(projects, mock_api_client):
    mock_api_client.list_project_apps.return_value = fixture("apps")
    ids = await projects.app_ids("ALY", ["allye-api", "ALLYE-LEGACY"], team_id="t1")
    assert ids == [API_ID, LEGACY_ID]
    mock_api_client.list_project_apps.assert_called_once_with(
        "ALY", include_archived=True, team_id="t1"
    )


async def test_app_ids_with_only_uuids_skips_the_lookup(projects, mock_api_client):
    assert await projects.app_ids("ALY", [API_ID]) == [API_ID]
    mock_api_client.list_project_apps.assert_not_called()


async def test_unknown_app_name_lists_available(projects, mock_api_client):
    mock_api_client.list_project_apps.return_value = fixture("apps")
    with pytest.raises(ValueError) as caught:
        await projects.app_ids("ALY", ["nope"])
    message = str(caught.value)
    assert "Unknown app(s) in ALY: nope" in message
    assert "allye-api, allye-app, allye-legacy [archived]" in message


async def test_archive_and_unarchive_app_call_the_right_routes(
    projects, mock_api_client
):
    mock_api_client.archive_project_app.return_value = {"data": load("app")}
    mock_api_client.unarchive_project_app.return_value = {"data": load("app")}
    await projects.archive_app("ALY", "allye-legacy", team_id="t1")
    await projects.unarchive_app("ALY", API_ID, team_id="t1")
    mock_api_client.archive_project_app.assert_called_once_with(
        "ALY", "allye-legacy", team_id="t1"
    )
    mock_api_client.unarchive_project_app.assert_called_once_with(
        "ALY", API_ID, team_id="t1"
    )


async def test_list_apps_passes_include_archived(projects, mock_api_client):
    mock_api_client.list_project_apps.return_value = fixture("apps")
    apps = await projects.list_apps("ALY", include_archived=False)
    assert len(apps) == 3
    mock_api_client.list_project_apps.assert_called_once_with(
        "ALY", include_archived=False, team_id=None
    )


async def test_epic_list_cancel_reopen(epics, mock_api_client):
    mock_api_client.list_epics.return_value = fixture("epic_list")
    mock_api_client.cancel_epic.return_value = fixture("epic_cancel")
    mock_api_client.reopen_epic.return_value = fixture("epic")
    page = await epics.list("ALY", status="planned")
    mock_api_client.list_epics.assert_called_once_with(
        team_id=None, project_id="ALY", status="planned", limit=20, offset=0
    )
    assert page.items[0]["key"] == "ALY-3"
    cancelled = await epics.cancel("ALY-3", reason="dropped")
    assert cancelled["epic"]["status"] == "cancelled"
    mock_api_client.cancel_epic.assert_called_once_with(
        "ALY-3", {"reason": "dropped"}, team_id=None
    )
    await epics.reopen("ALY-3")
    mock_api_client.reopen_epic.assert_called_once_with("ALY-3", {}, team_id=None)


# ALY-16.3 (BR-07, AC-16): userinfo, query and fragment are stripped locally;
# the full D-01 normalization and all input validation stay in the API.
@pytest.mark.parametrize(
    "raw,expected",
    [
        ("https://user:tok@host/org/repo?x=1#y", "https://host/org/repo"),
        ("https://host/org/repo", "https://host/org/repo"),
        (
            "http://tok@Host.example:8080/Org/Repo.git",
            "http://Host.example:8080/Org/Repo.git",
        ),
        ("ssh://git@github.com/org/repo.git", "ssh://github.com/org/repo.git"),
        ("git+ssh://git@github.com/org/repo", "git+ssh://github.com/org/repo"),
        ("git://github.com/org/repo#main", "git://github.com/org/repo"),
        ("git@github.com:org/repo.git", "github.com:org/repo.git"),
        ("github.com:org/sub/repo", "github.com:org/sub/repo"),
        ("github.com/org/repo?ref=x", "github.com/org/repo"),
        ("user:pw@github.com/org/repo", "github.com/org/repo"),
        ("https://user:to#k@host/org/repo", "https://host/org/repo"),
        # Userinfo ends at the LAST "@" (round 1: V12).
        ("https://u:p@ss@host/org/repo", "https://host/org/repo"),
        ("https://u:to/ken@host/org/r", "https://host/org/r"),
        ("user:pa/ss@host:org/repo", "host:org/repo"),
        ("https:/user:pw@host/o/r", "https:/host/o/r"),
        ("u:/pw@host/o", "host/o"),
        ("ftp://user:secret@host/org/repo", "ftp://host/org/repo"),
        # Malformed input is not validated here (the API answers 400
        # INVALID_REPOSITORY_URL) but its credentials are still stripped.
        ("https://user:secret@host/org/my repo", "https://host/org/my repo"),
        ("https://user:secret@host/org/repo\x00", "https://host/org/repo\x00"),
        ("https://user:secret\n@host/o/r", "https://host/o/r"),
        # Round 2: ";" path parameters are cut like "?" and "#".
        ("https://u:pw@host/o/r;token=X", "https://host/o/r"),
        ("git@host:org/repo.git;access_token=abc", "host:org/repo.git"),
        # ";" inside the userinfo: the userinfo cut runs before the ";" cut.
        ("https://u:p;w@host/o/r", "https://host/o/r"),
        # Round 2: "%40" and the fullwidth/small "@" (U+FF20, U+FE6B) end the
        # userinfo like "@".
        ("https://user:SECRET%40host/o/r", "https://host/o/r"),
        ("https://user:SECRET＠host/o/r", "https://host/o/r"),
        ("https://user:SECRET﹫host/o/r", "https://host/o/r"),
        ("https://u:a@b%40host/o/r", "https://host/o/r"),
        ("https://u:a%40b@host/o/r", "https://host/o/r"),
        # Round 2: a plain trim before scheme detection (medic advisory 1).
        (
            "  ssh://git@gitlab.corp.com:2222/grp/repo",
            "ssh://gitlab.corp.com:2222/grp/repo",
        ),
    ],
)
def test_strip_repository_url(raw, expected):
    assert strip_repository_url(raw) == expected


# Known limitation (round 1, item 3): a credential-free "@" in a query or an
# scp path is indistinguishable from a password containing "?", "#", "/" or
# ":" (`https://u:a/b#c@host/x`, `u:p@h:x@host/r`). Leak safety wins: the last
# "@" always ends the userinfo, so these inputs lose their real host (the API
# then answers not_found or 400) but no credential can ever be forwarded.
@pytest.mark.parametrize(
    "raw,expected",
    [
        ("https://host?a=b@c/x", "https://c/x"),
        ("https://host/org/repo?u=a@b", "https://b"),
        ("git@host:org@x/repo", "x/repo"),
        # A wrong match is possible, but it needs a host-like "@" tail in the
        # query (that tail then becomes the host).
        (
            "https://host/org/repo?ref=a@github.com/other/r",
            "https://github.com/other/r",
        ),
    ],
)
def test_strip_repository_url_last_at_wins_over_query_and_scp_path(raw, expected):
    assert strip_repository_url(raw) == expected


async def test_resolve_calls_the_client_with_the_url(projects, mock_api_client):
    data = {"repository_url": "host/org/repo", "status": "not_found"}
    mock_api_client.resolve_project_app.return_value = data
    assert await projects.resolve("https://host/org/repo") == data
    mock_api_client.resolve_project_app.assert_called_once_with("https://host/org/repo")


async def test_resolve_unwraps_the_handler_envelope(projects, mock_api_client):
    # The client returns the handler's {statusCode, message, data} as is
    # (OPT-05); the service unwraps it.
    inner = {
        "repository_url": "host/org/repo",
        "status": "not_found",
        "match": None,
        "candidates": [],
    }
    mock_api_client.resolve_project_app.return_value = {
        "statusCode": 200,
        "message": "OK",
        "data": inner,
    }
    assert await projects.resolve("https://host/org/repo") == inner
