"""Legacy keys carried over by the migration to Projects.

Migrated specs keep their legacy key (``TEMA-12``) inside project ``ALY``;
tasks keep ``TEMA-12.3``. The project must always come from the payload,
never from the key prefix, and ``source: migration`` reads ``migrated``.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from allye_mcp.application.formatters.projects import project_ref, source_label
from allye_mcp.application.formatters.specs import (
    format_spec_context,
    format_spec_detail,
)
from allye_mcp.application.tools.epics import EpicsTool
from allye_mcp.application.tools.specs import SpecsTool
from tests.projects_fixtures import envelope, fixture, load

TEAM = "11111111-1111-1111-1111-111111111111"
PROJECT_ID = "22222222-2222-2222-2222-222222222222"
API_APP = "44444444-4444-4444-4444-444444444441"
NOW = datetime(2026, 10, 1, 14, 2, tzinfo=timezone.utc)


def _text(result) -> str:
    return result["content"][0]["text"]


def _legacy_spec() -> dict:
    spec = load("spec")
    spec["key"] = "TEMA-12"
    spec["project"] = {"id": PROJECT_ID, "key": "ALY", "name": "Allye"}
    return spec


@pytest.fixture()
def ctx(make_context, mock_api_client):
    return make_context(mock_api_client, default_team=TEAM)


async def test_spec_update_apps_resolves_project_from_payload(ctx, mock_api_client):
    spec = _legacy_spec()
    mock_api_client.get_spec.return_value = envelope(spec)
    mock_api_client.list_project_apps.return_value = fixture("apps")
    mock_api_client.update_spec.return_value = envelope(spec)
    tool = SpecsTool(ctx, now=lambda: NOW)
    await tool.execute(
        {"action": "spec_update", "spec": "TEMA-12", "apps": ["allye-api"]}, ctx
    )
    assert mock_api_client.get_spec.call_args.args[0] == "TEMA-12"
    assert mock_api_client.list_project_apps.call_args.args[0] == "ALY"
    assert mock_api_client.update_spec.call_args.args[1] == {"app_ids": [API_APP]}


async def test_spec_update_apps_falls_back_to_project_id(ctx, mock_api_client):
    spec = load("spec")
    spec["key"] = "TEMA-12"
    mock_api_client.get_spec.return_value = envelope(spec)
    mock_api_client.list_project_apps.return_value = fixture("apps")
    mock_api_client.update_spec.return_value = envelope(spec)
    tool = SpecsTool(ctx, now=lambda: NOW)
    await tool.execute(
        {"action": "spec_update", "spec": "TEMA-12", "apps": ["allye-api"]}, ctx
    )
    assert mock_api_client.list_project_apps.call_args.args[0] == PROJECT_ID


def test_context_project_from_spec_payload_not_key_prefix():
    context = load("spec_context")
    context.pop("project")
    context["spec"]["key"] = "TEMA-12"
    context["spec"]["project"] = {"key": "ALY", "name": "Allye"}
    text = format_spec_context(context)
    assert "project: ALY" in text
    assert "project: TEMA" not in text


def test_context_without_project_never_guesses_from_key():
    context = load("spec_context")
    context.pop("project")
    context["spec"]["key"] = "TEMA-12"
    assert "project:" not in format_spec_context(context)


def test_migrated_approval_reads_migrated():
    spec = _legacy_spec()
    spec["approvals"][0]["source"] = "migration"
    spec["approvals"][0]["self_approval"] = False
    text = format_spec_detail(spec, include_content=False)
    assert "Bento Ferreira (migrated)" in text
    assert "migration" not in text


def test_helpers():
    assert source_label("migration") == "migrated"
    assert source_label("mcp") == "mcp"
    assert source_label(None) is None
    assert project_ref({"key": "TEMA-12", "project": {"key": "ALY"}}) == "ALY"
    assert project_ref({"key": "TEMA-12", "project_key": "ALY"}) == "ALY"
    assert project_ref({"key": "TEMA-12"}) is None


async def test_spec_approve_migration_source(ctx, mock_api_client):
    result = load("spec_transition")
    result["spec"].update(key="TEMA-12", status="approved", current_version=3)
    result["transition"] = {"action": "approve", "from": "in_review", "to": "approved"}
    result["previous_status"] = "in_review"
    result["approval"] = {"version": 3, "source": "migration"}
    mock_api_client.transition_spec.return_value = envelope(result)
    tool = SpecsTool(ctx, now=lambda: NOW)
    text = _text(
        await tool.execute(
            {"action": "spec_approve", "spec": "TEMA-12", "user_requested": True},
            ctx,
        )
    )
    assert "Approval recorded on TEMA-12 v3 (source: migrated)." in text


async def test_epic_create_hint_uses_real_project_key(make_context, mock_api_client):
    ctx = make_context(mock_api_client, default_team=TEAM)
    epic = load("epic_list")[0]
    epic["key"] = "TEMA-3"
    epic["project"] = {"id": PROJECT_ID, "key": "ALY"}
    mock_api_client.create_epic.return_value = {"data": epic}
    text = _text(
        await EpicsTool(ctx).execute(
            {"action": "epic_create", "project": PROJECT_ID, "title": "Results"},
            ctx,
        )
    )
    assert "Next: specs.spec_create project=ALY epic=TEMA-3" in text
