# SPDX-License-Identifier: Elastic-2.0
"""ALY-45.4: ``kb_create``, ``kb_update`` and ``kb_move`` (required arguments,
write cap, audit-only ``mission_ref``, no ``source``/actor/client fields).

The faked API client answers with the examples of
``tests/fixtures/kb/contract.json``.
"""

from __future__ import annotations

import copy
import json
import logging
from pathlib import Path
from typing import Any, Dict
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tools.kb import KB_DESCRIPTION, KbTool
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "kb"
CONTRACT: Dict[str, Any] = json.loads((FIXTURES / "contract.json").read_text("utf-8"))
RESPONSES = CONTRACT["responses"]

BASE = "https://app.allye.app"
SHORT_ID = "k7Xp3mQ9ab"
PARENT_SHORT = "Hn4Rt8Wq2z"
SHA = "a" * 64
FORBIDDEN_FIELDS = {"source", "actor", "actor_id", "actor_client", "client"}


@pytest.fixture()
def api() -> MagicMock:
    api = MagicMock()
    api.kb_create_page.return_value = copy.deepcopy(RESPONSES["KbCreateResult"])
    api.kb_save_page.return_value = copy.deepcopy(RESPONSES["KbMutationResult"])
    api.kb_move_page.return_value = copy.deepcopy(RESPONSES["KbMutationResult"])
    api.kb_get_page.return_value = copy.deepcopy(RESPONSES["KbPage"])
    return api


@pytest.fixture()
def tool(api: MagicMock) -> KbTool:
    context = AppContext(
        settings=Settings(kb_base_url=BASE),
        logger=logging.getLogger("test"),
        api_client=api,
    )
    return KbTool(context)


async def run(tool: KbTool, **arguments: Any) -> str:
    result = await tool.execute(arguments, tool._context)
    return result["content"][0]["text"]


def sent_body(mock: MagicMock) -> Dict[str, Any]:
    return mock.call_args.args[-1]


# ---------------------------------------------------------------------------
# kb_create
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("space", ["~me", "ALY", "_company"])
async def test_create_with_an_explicit_space(tool, api, space):
    out = await run(
        tool,
        action="kb_create",
        space=space,
        title="Runbook",
        content_md="# Runbook\n",
        mission_ref="ALY-45.4",
    )
    assert sent_body(api.kb_create_page) == {
        "space": space,
        "title": "Runbook",
        "content_md": "# Runbook\n",
        "mission_ref": "ALY-45.4",
    }
    api.kb_get_page.assert_not_called()
    result = RESPONSES["KbCreateResult"]
    assert f"short_id: {result['short_id']}" in out
    assert f"revision: {result['revision']}" in out


async def test_create_under_a_parent_takes_the_parent_space(tool, api):
    await run(
        tool,
        action="kb_create",
        parent=f"{BASE}/kb/ALY/ops-{PARENT_SHORT}",
        title="Child",
    )
    api.kb_get_page.assert_called_once_with(PARENT_SHORT)
    assert sent_body(api.kb_create_page) == {
        "space": RESPONSES["KbPage"]["space_id"],
        "parent": PARENT_SHORT,
        "title": "Child",
    }


async def test_create_without_space_or_parent_fails_locally(tool, api):
    with pytest.raises(ValueError, match="explicit space .* or a parent page"):
        await run(tool, action="kb_create", title="Orphan")
    api.kb_create_page.assert_not_called()


# ---------------------------------------------------------------------------
# kb_update
# ---------------------------------------------------------------------------


async def test_update_sends_revision_and_hash(tool, api):
    await run(
        tool,
        action="kb_update",
        page=SHORT_ID,
        content_md="new",
        base_revision=7,
        base_content_sha256=SHA,
    )
    api.kb_save_page.assert_called_once()
    assert api.kb_save_page.call_args.args[0] == SHORT_ID
    assert sent_body(api.kb_save_page) == {
        "content_md": "new",
        "base_revision": 7,
        "base_content_sha256": SHA,
    }


@pytest.mark.parametrize(
    "missing,expected",
    [("base_revision", "base_revision"), ("base_content_sha256", "base_content")],
)
async def test_update_without_revision_or_hash_fails_locally(
    tool, api, missing, expected
):
    arguments = {
        "action": "kb_update",
        "page": SHORT_ID,
        "content_md": "new",
        "base_revision": 7,
        "base_content_sha256": SHA,
    }
    del arguments[missing]
    with pytest.raises(ValueError, match=expected):
        await run(tool, **arguments)
    api.kb_save_page.assert_not_called()


async def test_update_without_a_change_fails_locally(tool, api):
    with pytest.raises(ValueError, match="title or content_md"):
        await run(
            tool,
            action="kb_update",
            page=SHORT_ID,
            base_revision=7,
            base_content_sha256=SHA,
        )


# ---------------------------------------------------------------------------
# kb_move
# ---------------------------------------------------------------------------


async def test_move_to_another_parent(tool, api):
    await run(tool, action="kb_move", page=SHORT_ID, parent=PARENT_SHORT)
    assert api.kb_move_page.call_args.args[0] == SHORT_ID
    assert sent_body(api.kb_move_page) == {"parent": PARENT_SHORT}


async def test_move_to_the_space_root_sends_null(tool, api):
    await run(tool, action="kb_move", page=SHORT_ID, parent=None, after=PARENT_SHORT)
    assert sent_body(api.kb_move_page) == {"parent": None, "after": PARENT_SHORT}


async def test_move_without_a_target_fails_locally(tool, api):
    with pytest.raises(ValueError, match="kb_move needs parent"):
        await run(tool, action="kb_move", page=SHORT_ID)
    api.kb_move_page.assert_not_called()


# ---------------------------------------------------------------------------
# Write cap, mission_ref, forbidden fields
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "arguments",
    [
        {"action": "kb_create", "space": "ALY", "title": "T"},
        {
            "action": "kb_update",
            "page": SHORT_ID,
            "base_revision": 1,
            "base_content_sha256": SHA,
        },
    ],
)
async def test_writes_above_100000_characters_are_refused_locally(tool, api, arguments):
    with pytest.raises(ValueError, match="capped at 100,000 characters"):
        await run(tool, content_md="x" * 100_001, **arguments)
    api.kb_create_page.assert_not_called()
    api.kb_save_page.assert_not_called()


async def test_a_write_of_exactly_100000_characters_is_sent(tool, api):
    await run(
        tool, action="kb_create", space="ALY", title="T", content_md="x" * 100_000
    )
    assert len(sent_body(api.kb_create_page)["content_md"]) == 100_000


@pytest.mark.parametrize(
    "mission_ref",
    ["ALY", "ALY-", "ALY-45.", "../ALY-45", "ALY-45 or 1=1", "A" * 10 + "-" + "1" * 22],
)
async def test_bad_mission_ref_is_refused_locally(tool, api, mission_ref):
    with pytest.raises(ValueError, match="mission_ref"):
        await run(
            tool,
            action="kb_create",
            space="ALY",
            title="T",
            mission_ref=mission_ref,
        )
    api.kb_create_page.assert_not_called()


@pytest.mark.parametrize("mission_ref", ["ALY-45", "ALY-45.4", "TEMA-2210"])
async def test_mission_ref_is_sent_only_as_the_audit_field(tool, api, mission_ref):
    await run(
        tool,
        action="kb_move",
        page=SHORT_ID,
        parent=None,
        mission_ref=mission_ref,
    )
    body = sent_body(api.kb_move_page)
    assert body["mission_ref"] == mission_ref
    assert set(body) == {"parent", "mission_ref"}


def test_description_says_mission_ref_is_audit_only():
    assert "mission_ref" in KB_DESCRIPTION
    assert "never grants access or raises caps" in KB_DESCRIPTION


@pytest.mark.parametrize("field", sorted(FORBIDDEN_FIELDS))
@pytest.mark.parametrize(
    "arguments",
    [
        {"action": "kb_create", "space": "ALY", "title": "T"},
        {
            "action": "kb_update",
            "page": SHORT_ID,
            "content_md": "x",
            "base_revision": 1,
            "base_content_sha256": SHA,
        },
        {"action": "kb_move", "page": SHORT_ID, "parent": None},
    ],
)
async def test_source_actor_and_client_fields_cannot_be_sent(
    tool, api, arguments, field
):
    with pytest.raises(ValueError):
        await run(tool, **arguments, **{field: "agent"})
    api.kb_create_page.assert_not_called()
    api.kb_save_page.assert_not_called()
    api.kb_move_page.assert_not_called()


async def test_sent_bodies_never_carry_source_actor_or_client(tool, api):
    await run(tool, action="kb_create", space="ALY", title="T")
    await run(
        tool,
        action="kb_update",
        page=SHORT_ID,
        title="T2",
        base_revision=1,
        base_content_sha256=SHA,
    )
    await run(tool, action="kb_move", page=SHORT_ID, parent=None)
    for mock in (api.kb_create_page, api.kb_save_page, api.kb_move_page):
        assert not FORBIDDEN_FIELDS & set(sent_body(mock))


# ---------------------------------------------------------------------------
# Failures of writes
# ---------------------------------------------------------------------------


async def test_stale_update_says_to_re_read_and_never_echoes_content(tool, api):
    body = CONTRACT["errors"]["KB_STALE_REVISION"]
    api.kb_save_page.side_effect = AllyeApiError(
        "HTTP 409",
        status_code=409,
        code="KB_STALE_REVISION",
        api_message=body["message"],
        details={**body.get("details", {}), "content_md": "SECRET PAGE TEXT"},
    )
    out = await run(
        tool,
        action="kb_update",
        page=SHORT_ID,
        content_md="x",
        base_revision=1,
        base_content_sha256=SHA,
    )
    assert "re-read" in out
    assert "SECRET PAGE TEXT" not in out


@pytest.mark.parametrize(
    "method,arguments",
    [
        ("kb_create_page", {"action": "kb_create", "space": "ALY", "title": "T"}),
        ("kb_move_page", {"action": "kb_move", "page": SHORT_ID, "parent": None}),
    ],
)
async def test_create_and_move_timeouts_are_not_retried(tool, api, method, arguments):
    getattr(api, method).side_effect = McpHttpError(
        503, "ALLYE_API_TIMEOUT", "slow", reached_api=None
    )
    out = await run(tool, **arguments)
    assert "may have been applied" in out
    assert getattr(api, method).call_count == 1


# ---------------------------------------------------------------------------
# Correction round (slice reviews of ALY-45.4)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("code", ["ALLYE_API_TIMEOUT", "ALLYE_API_UNAVAILABLE"])
async def test_failed_parent_read_says_nothing_was_created(tool, api, code):
    """Only the GET of the parent failed."""
    api.kb_get_page.side_effect = McpHttpError(503, code, "slow", reached_api=None)
    with pytest.raises(ValueError, match="nothing was created"):
        await run(tool, action="kb_create", parent=PARENT_SHORT, title="Child")
    api.kb_create_page.assert_not_called()


async def test_longest_valid_mission_ref_is_accepted(tool, api):
    """A 30-character key reaches the body."""
    ref = "ABCDEFGHIJ-123456789.123456789"
    assert len(ref) == 30
    await run(
        tool,
        action="kb_update",
        page=SHORT_ID,
        content_md="x",
        base_revision=1,
        base_content_sha256=SHA,
        mission_ref=ref,
    )
    assert sent_body(api.kb_save_page)["mission_ref"] == ref


def test_mission_ref_length_cap_is_enforced_on_its_own(monkeypatch):
    """The 32-character cap is checked independently of the format."""
    from allye_mcp.application.tools.kb import KbCreateRequest
    from allye_mcp.domain import kb_common

    monkeypatch.setattr(kb_common, "MISSION_REF_MAX", 10)
    with pytest.raises(ValueError, match="at most 10 characters"):
        KbCreateRequest.model_validate(
            {
                "action": "kb_create",
                "space": "ALY",
                "title": "T",
                "mission_ref": "ALY-45.12345",
            }
        )


async def test_restore_takes_no_mission_ref(tool, api):
    """The API's restore body has no mission_ref."""
    with pytest.raises(ValueError, match="mission_ref"):
        await run(
            tool, action="kb_restore", page=SHORT_ID, version=2, mission_ref="ALY-45"
        )
    assert "kb_create, kb_update, kb_section and kb_move" in " ".join(
        KB_DESCRIPTION.split()
    )


@pytest.mark.parametrize("field", sorted(FORBIDDEN_FIELDS))
@pytest.mark.parametrize(
    "arguments",
    [
        {
            "action": "kb_section",
            "page": SHORT_ID,
            "path": ["A"],
            "mode": "append",
            "text": "x",
            "base_revision": 1,
        },
        {"action": "kb_restore", "page": SHORT_ID, "version": 2},
    ],
)
async def test_section_and_restore_refuse_source_actor_and_client(
    tool, api, arguments, field
):
    """D-75."""
    with pytest.raises(ValueError):
        await run(tool, **arguments, **{field: "agent"})
    assert api.method_calls == []


@pytest.mark.parametrize(
    "arguments,method,key",
    [
        (
            {
                "action": "kb_update",
                "page": SHORT_ID,
                "base_revision": 1,
                "base_content_sha256": SHA,
            },
            "kb_save_page",
            "content_md",
        ),
        (
            {
                "action": "kb_section",
                "page": SHORT_ID,
                "path": ["A"],
                "mode": "append",
                "base_revision": 1,
            },
            "kb_save_section",
            "text",
        ),
    ],
)
async def test_exactly_100000_characters_are_sent_for_update_and_section(
    tool, api, arguments, method, key
):
    await run(tool, **arguments, **{key: "x" * 100_000})
    assert len(sent_body(getattr(api, method))[key]) == 100_000
