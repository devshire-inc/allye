"""Route/method/params/body contract of the Projects client methods (API §6)."""

from __future__ import annotations

from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from allye_mcp.infrastructure.allye_api.client import AllyeApiClient, AllyeApiError
from allye_mcp.infrastructure.http_client import HttpClient
from tests.projects_fixtures import load

TEAM = "team-1"


def _client() -> AllyeApiClient:
    return AllyeApiClient(base_url="https://api.test", personal_access_token="pat")


def _call(method_name: str, *args: Any, **kwargs: Any):
    # Retargeted (ALY-16 BR-01): project-entity methods go through
    # ``_request_project``, which never carries a team header.
    client = _client()
    with patch.object(
        AllyeApiClient, "_request_project", return_value={"ok": True}
    ) as request:
        getattr(client, method_name)(*args, team_id=TEAM, **kwargs)
    assert request.call_count == 1
    return request.call_args


@pytest.mark.parametrize(
    "method_name,args,kwargs,http,path,params,body",
    [
        (
            "list_projects",
            (),
            {"status": "active", "q": "aly", "limit": 20, "offset": 0},
            "GET",
            "/api/projects",
            {"status": "active", "q": "aly", "limit": 20, "offset": 0, "team_id": TEAM},
            None,
        ),
        ("get_project", ("ALY",), {}, "GET", "/api/projects/ALY", None, None),
        (
            "create_project",
            ({"name": "Allye", "key": "ALY", "team_id": TEAM},),
            {},
            "POST",
            "/api/projects",
            None,
            {"name": "Allye", "key": "ALY", "team_id": TEAM},
        ),
        (
            "update_project",
            ("ALY", {"name": "New"}),
            {},
            "PATCH",
            "/api/projects/ALY",
            None,
            {"name": "New"},
        ),
        (
            "archive_project",
            ("ALY",),
            {},
            "POST",
            "/api/projects/ALY/archive",
            None,
            {},
        ),
        (
            "get_project_overview",
            ("ALY",),
            {},
            "GET",
            "/api/projects/ALY/overview",
            None,
            None,
        ),
        (
            "list_project_apps",
            ("ALY",),
            {"include_archived": True},
            "GET",
            "/api/projects/ALY/apps",
            {"include_archived": "true"},
            None,
        ),
        (
            "create_project_app",
            ("ALY", {"name": "allye-api"}),
            {},
            "POST",
            "/api/projects/ALY/apps",
            None,
            {"name": "allye-api"},
        ),
        (
            "update_project_app",
            ("ALY", "allye api", {"default_branch": "main"}),
            {},
            "PATCH",
            "/api/projects/ALY/apps/allye%20api",
            None,
            {"default_branch": "main"},
        ),
        (
            "archive_project_app",
            ("ALY", "allye-legacy"),
            {},
            "POST",
            "/api/projects/ALY/apps/allye-legacy/archive",
            None,
            {},
        ),
        (
            "unarchive_project_app",
            ("ALY", "allye-legacy"),
            {},
            "POST",
            "/api/projects/ALY/apps/allye-legacy/unarchive",
            None,
            {},
        ),
        (
            "list_epics",
            (),
            {"project_id": "ALY", "status": "planned", "limit": 20, "offset": 0},
            "GET",
            "/api/epics",
            {"project_id": "ALY", "status": "planned", "limit": 20, "offset": 0},
            None,
        ),
        ("get_epic", ("ALY-3",), {}, "GET", "/api/epics/ALY-3", None, None),
        (
            "create_epic",
            ({"project_id": "ALY", "title": "Results"},),
            {},
            "POST",
            "/api/epics",
            None,
            {"project_id": "ALY", "title": "Results"},
        ),
        (
            "update_epic",
            ("ALY-3", {"position": 2}),
            {},
            "PATCH",
            "/api/epics/ALY-3",
            None,
            {"position": 2},
        ),
        (
            "cancel_epic",
            ("ALY-3", {"reason": "dropped"}),
            {},
            "POST",
            "/api/epics/ALY-3/cancel",
            None,
            {"reason": "dropped"},
        ),
        ("reopen_epic", ("ALY-3",), {}, "POST", "/api/epics/ALY-3/reopen", None, {}),
        (
            "list_specs",
            (),
            {
                "project_id": "ALY",
                "include_done": True,
                "include_cancelled": False,
                "stale_days": None,
            },
            "GET",
            "/api/specs",
            {"project_id": "ALY", "include_done": "true", "include_cancelled": "false"},
            None,
        ),
        ("get_spec", ("ALY-7",), {}, "GET", "/api/specs/ALY-7", None, None),
        (
            "get_spec_context",
            ("ALY-7",),
            {},
            "GET",
            "/api/specs/ALY-7/context",
            None,
            None,
        ),
        (
            "create_spec",
            ({"project_id": "ALY", "title": "X", "content": ""},),
            {},
            "POST",
            "/api/specs",
            None,
            {"project_id": "ALY", "title": "X", "content": ""},
        ),
        (
            "validate_spec",
            ({"project_id": "ALY", "content": "", "tasks": []},),
            {},
            "POST",
            "/api/specs/validate",
            None,
            {"project_id": "ALY", "content": "", "tasks": []},
        ),
        (
            "update_spec",
            ("ALY-7", {"epic_id": None}),
            {},
            "PATCH",
            "/api/specs/ALY-7",
            None,
            {"epic_id": None},
        ),
        (
            "list_spec_versions",
            ("ALY-7",),
            {},
            "GET",
            "/api/specs/ALY-7/versions",
            None,
            None,
        ),
        (
            "get_spec_version",
            ("ALY-7", 3),
            {},
            "GET",
            "/api/specs/ALY-7/versions/3",
            None,
            None,
        ),
        (
            "diff_spec_versions",
            ("ALY-7", 3, 4),
            {},
            "GET",
            "/api/specs/ALY-7/versions/3/diff/4",
            None,
            None,
        ),
        (
            "list_spec_anchors",
            ("ALY-7",),
            {"include_deprecated": False},
            "GET",
            "/api/specs/ALY-7/anchors",
            {"include_deprecated": "false"},
            None,
        ),
        (
            "get_spec_coverage",
            ("ALY-7",),
            {},
            "GET",
            "/api/specs/ALY-7/coverage",
            None,
            None,
        ),
        (
            "add_spec_dependency",
            ("ALY-7", "ALY-5"),
            {},
            "POST",
            "/api/specs/ALY-7/dependencies",
            None,
            {"depends_on_spec_id": "ALY-5"},
        ),
        (
            "remove_spec_dependency",
            ("ALY-7", "ALY-5"),
            {},
            "DELETE",
            "/api/specs/ALY-7/dependencies/ALY-5",
            None,
            None,
        ),
        (
            "bulk_create_tasks",
            ("ALY-7", [{"temp_id": "t1", "title": "A"}]),
            {},
            "POST",
            "/api/specs/ALY-7/tasks/bulk",
            None,
            {"tasks": [{"temp_id": "t1", "title": "A"}]},
        ),
        (
            "list_tasks",
            (),
            {"mine": True, "project_id": "ALY", "include_done": False},
            "GET",
            "/api/tasks",
            {"mine": "true", "project_id": "ALY", "include_done": "false"},
            None,
        ),
        (
            "next_task",
            (),
            {"project_id": "ALY", "assignee_id": "me", "spec_id": None},
            "GET",
            "/api/tasks/next",
            {"project_id": "ALY", "assignee_id": "me"},
            None,
        ),
        ("get_task", ("ALY-7.3",), {}, "GET", "/api/tasks/ALY-7.3", None, None),
        (
            "create_task",
            ({"spec_id": "ALY-7", "title": "Do", "depends_on_task_ids": ["ALY-7.1"]},),
            {},
            "POST",
            "/api/tasks",
            None,
            {"spec_id": "ALY-7", "title": "Do", "depends_on_task_ids": ["ALY-7.1"]},
        ),
        (
            "update_task",
            ("ALY-7.3", {"pr_url": "https://x/pr/1"}),
            {},
            "PATCH",
            "/api/tasks/ALY-7.3",
            None,
            {"pr_url": "https://x/pr/1"},
        ),
        (
            "add_task_dependency",
            ("ALY-7.3", "ALY-7.1"),
            {},
            "POST",
            "/api/tasks/ALY-7.3/dependencies",
            None,
            {"depends_on_task_id": "ALY-7.1"},
        ),
        (
            "remove_task_dependency",
            ("ALY-7.3", "ALY-7.1"),
            {},
            "DELETE",
            "/api/tasks/ALY-7.3/dependencies/ALY-7.1",
            None,
            None,
        ),
    ],
)
def test_route_contract(method_name, args, kwargs, http, path, params, body):
    call = _call(method_name, *args, **kwargs)

    assert call.args == (http, path)
    assert "team_id" not in call.kwargs
    assert "headers" not in call.kwargs
    assert call.kwargs.get("params") == params
    assert call.kwargs.get("json") == body


@pytest.mark.parametrize(
    "transition",
    ["submit", "back-to-draft", "approve", "remove-approval", "cancel", "reopen"],
)
def test_spec_transitions_post_to_their_route(transition):
    call = _call("transition_spec", "ALY-7", transition, {"comment": "ok"})
    assert call.args == ("POST", f"/api/specs/ALY-7/{transition}")
    assert call.kwargs["json"] == {"comment": "ok"}


@pytest.mark.parametrize(
    "transition",
    ["start", "stop", "submit", "request-changes", "complete", "cancel", "reopen"],
)
def test_task_transitions_post_to_their_route(transition):
    call = _call("transition_task", "ALY-7.3", transition)
    assert call.args == ("POST", f"/api/tasks/ALY-7.3/{transition}")
    assert call.kwargs["json"] == {}


@pytest.mark.parametrize(
    "method_name,transition",
    [("transition_spec", "set-status"), ("transition_task", "done")],
)
def test_transition_whitelist_rejects_before_http(method_name, transition):
    client = _client()
    with patch.object(AllyeApiClient, "_request_with_team") as request:
        with pytest.raises(ValueError, match="Allowed"):
            getattr(client, method_name)("ALY-7", transition)
    request.assert_not_called()


def test_list_epics_requires_project_id_but_specs_do_not():
    client = _client()
    with patch.object(AllyeApiClient, "_request_project") as request:
        with pytest.raises(ValueError, match="project_id"):
            client.list_epics(team_id=TEAM)
        # GET /specs without project_id spans the tenant (stale_days scan).
        client.list_specs(team_id=TEAM, stale_days=7)
    request.assert_called_once_with("GET", "/api/specs", params={"stale_days": 7})


def _wire_headers(method_name: str, *args: Any, **kwargs: Any) -> dict:
    client = _client()
    response = MagicMock(status_code=200)
    response.json.return_value = {"data": {"ok": True}}
    session_request = MagicMock(return_value=response)
    client._http._session.request = session_request
    getattr(client, method_name)(*args, team_id=TEAM, **kwargs)
    assert session_request.call_count == 1
    return session_request.call_args.kwargs


@pytest.mark.parametrize(
    "method_name,args",
    [
        ("list_projects", ()),
        ("get_project", ("ALY",)),
        ("create_project", ({"name": "A", "key": "ALY", "team_id": TEAM},)),
        ("update_project", ("ALY", {"name": "B"})),
        ("get_project_overview", ("ALY",)),
        ("list_project_apps", ("ALY",)),
        ("create_project_app", ("ALY", {"name": "web"})),
        ("archive_project_app", ("ALY", "web")),
        ("list_epics", ()),
        ("create_epic", ({"title": "E"},)),
        ("update_epic", ("ALY-3", {"title": "E"})),
        ("list_specs", ()),
        ("validate_spec", ({"project_id": "ALY", "content": ""},)),
        ("update_spec", ("TEMA-12", {"title": "S"})),
        ("transition_spec", ("ALY-7", "submit")),
        ("add_spec_dependency", ("ALY-7", "ALY-8")),
        ("bulk_create_tasks", ("ALY-7", [{"title": "t"}])),
        ("list_tasks", ()),
        ("next_task", ()),
        ("update_task", ("ALY-7.3", {"title": "t"})),
        ("transition_task", ("ALY-7.3", "start")),
        ("remove_task_dependency", ("ALY-7.3", "ALY-7.1")),
    ],
)
def test_project_entity_requests_never_send_x_team_id(method_name, args):
    kwargs = {"project_id": "ALY"} if method_name == "list_epics" else {}
    sent = _wire_headers(method_name, *args, **kwargs)
    assert not any(name.lower() == "x-team-id" for name in sent["headers"])


def test_list_projects_sends_team_only_as_query_and_only_when_given():
    with_team = _wire_headers("list_projects")
    assert with_team["params"]["team_id"] == TEAM

    client = _client()
    response = MagicMock(status_code=200)
    response.json.return_value = {"data": []}
    session_request = MagicMock(return_value=response)
    client._http._session.request = session_request
    client.list_projects(status="active")
    sent = session_request.call_args.kwargs
    assert "team_id" not in sent["params"]
    assert not any(name.lower() == "x-team-id" for name in sent["headers"])


def test_create_project_sends_team_in_the_body():
    sent = _wire_headers(
        "create_project", {"name": "A", "key": "ALY", "team_id": "body-team"}
    )
    assert sent["json"]["team_id"] == "body-team"


def test_api_error_exposes_contract_details():
    raw = load("error_task_blocked")
    response = MagicMock()
    response.status_code = raw["status"]
    response.json.return_value = raw["body"]
    client = _client()
    with patch.object(HttpClient, "request", return_value=response):
        with pytest.raises(AllyeApiError) as caught:
            client.transition_task("ALY-7.3", "start")

    assert caught.value.code == "TASK_BLOCKED"
    assert caught.value.status_code == 422
    assert caught.value.api_message == "task ALY-7.3 blocked by ALY-7.2 (in_progress)"
    assert caught.value.details["blocked_by"][0]["key"] == "ALY-7.2"


def test_api_error_without_details_defaults_to_empty_mapping():
    error = AllyeApiError("boom", status_code=409, code="X")
    assert error.details == {}


# ALY-16.3 (BR-07, D-01): POST /api/project-apps/resolve, no team header.
# The client returns what _request gives (the handler's own envelope); the
# domain service unwraps it (test_domain_projects, OPT-05).
def test_resolve_project_app_posts_the_url_without_team():
    handler_body = {"statusCode": 200, "message": "OK", "data": {"status": "x"}}
    client = _client()
    response = MagicMock(status_code=200)
    response.json.return_value = {"data": handler_body}
    session_request = MagicMock(return_value=response)
    client._http._session.request = session_request
    assert client.resolve_project_app("https://host/org/repo") == handler_body
    sent = session_request.call_args.kwargs
    assert sent["method"] == "POST"
    assert sent["url"].endswith("/api/project-apps/resolve")
    assert sent["json"] == {"repository_url": "https://host/org/repo"}
    assert not any(name.lower() == "x-team-id" for name in sent["headers"])


def test_resolve_project_app_returns_the_request_result_as_is():
    envelope = {"statusCode": 200, "data": {"status": "resolved"}}
    with patch.object(
        AllyeApiClient, "_request_project", return_value=envelope
    ) as request:
        assert _client().resolve_project_app("https://h/o/r") is envelope
    request.assert_called_once_with(
        "POST", "/api/project-apps/resolve", json={"repository_url": "https://h/o/r"}
    )
