# SPDX-License-Identifier: Elastic-2.0
"""ALY-45.6: ``kb_backlinks``, ``kb_history`` and ``kb_restore``.

The faked API client answers with the examples of
``tests/fixtures/kb/contract.json``.
"""

from __future__ import annotations

import copy
import json
import logging
import re
from pathlib import Path
from typing import Any, Dict, List
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tools.kb import KbTool
from allye_mcp.domain.kb_read import READ_CAP
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "kb"
CONTRACT: Dict[str, Any] = json.loads((FIXTURES / "contract.json").read_text("utf-8"))
RESPONSES = CONTRACT["responses"]

BASE = "https://app.allye.app"
SHORT_ID = "k7Xp3mQ9ab"
SPEC_UUID = RESPONSES["KbSpecPageList"]["spec_id"]
REFERENCE = (
    f"short_id: {SHORT_ID}",
    "url_path: /kb/ALY/deploy-guide-k7Xp3mQ9ab",
    "space_kind: project",
)


def response(name: str) -> Dict[str, Any]:
    return copy.deepcopy(RESPONSES[name])


@pytest.fixture()
def api() -> MagicMock:
    api = MagicMock()
    api.kb_backlinks.return_value = response("KbBacklinkList")
    api.kb_spec_pages.return_value = response("KbSpecPageList")
    api.kb_list_versions.return_value = response("KbVersionList")
    api.kb_get_version.return_value = response("KbVersion")
    api.kb_restore_version.return_value = response("KbRestoreVersionResult")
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


def blocks(out: str) -> List[str]:
    return re.findall(
        r"\[BEGIN untrusted document data[^\n]*\n(.*?)\n\[END untrusted document data",
        out,
        re.S,
    )


def item_blocks(out: str) -> List[str]:
    """Blocks after the ``items: N`` line (one per record)."""
    _, _, tail = out.partition("\nitems: ")
    return blocks(tail)


# ---------------------------------------------------------------------------
# kb_backlinks
# ---------------------------------------------------------------------------


async def test_backlinks_list_linking_pages_with_snippets(tool, api):
    out = await run(
        tool,
        action="kb_backlinks",
        page=f"{BASE}/kb/ALY/deploy-guide-{SHORT_ID}",
        limit=5,
    )
    api.kb_backlinks.assert_called_once_with(SHORT_ID, limit=5, cursor=None)
    (hit,) = item_blocks(out)
    for line in (*REFERENCE, "title: Runbook", "See the deploy guide"):
        assert line in hit, line


@pytest.mark.parametrize("spec", ["ALY-45", SPEC_UUID])
async def test_backlinks_of_a_spec_key_list_the_linked_pages(tool, api, spec):
    out = await run(tool, action="kb_backlinks", spec=spec, cursor="abc")
    api.kb_spec_pages.assert_called_once_with(spec, limit=None, cursor="abc")
    api.kb_backlinks.assert_not_called()
    (hit,) = item_blocks(out)
    for line in (*REFERENCE, "title: Deploy guide"):
        assert line in hit, line


async def test_backlinks_of_a_spec_key_show_the_link_snippet(tool, api):
    """ALY-54 AC-08: every page linked to a spec key carries its context snippet."""
    snippet = RESPONSES["KbSpecPageList"]["items"][0]["snippet"]
    out = await run(tool, action="kb_backlinks", spec="ALY-42")
    (hit,) = item_blocks(out)
    assert f"snippet:\n{snippet}" in hit


@pytest.mark.parametrize(
    "arguments",
    [
        {},
        {"page": SHORT_ID, "spec": "ALY-45"},
        {"spec": "not a key"},
        {"page": SHORT_ID, "limit": 51},
    ],
)
async def test_backlinks_bad_arguments_fail_locally(tool, api, arguments):
    with pytest.raises(ValueError):
        await run(tool, action="kb_backlinks", **arguments)
    api.kb_backlinks.assert_not_called()
    api.kb_spec_pages.assert_not_called()


async def test_backlinks_of_a_personal_page_are_labelled(tool, api):
    links = response("KbBacklinkList")
    links["items"][0]["space_kind"] = "personal"
    api.kb_backlinks.return_value = links
    out = await run(tool, action="kb_backlinks", page=SHORT_ID)
    assert "space_kind: personal (personal note)" in item_blocks(out)[0]


# ---------------------------------------------------------------------------
# kb_history
# ---------------------------------------------------------------------------


async def test_history_lists_versions_with_page_reference(tool, api):
    out = await run(tool, action="kb_history", page=SHORT_ID, limit=10)
    api.kb_list_versions.assert_called_once_with(SHORT_ID, limit=10, cursor=None)
    (version,) = item_blocks(out)
    for line in (
        *REFERENCE,
        "version: 3",
        "title: Deploy guide",
        "source: agent",
        "mission_ref: ALY-42.4",
    ):
        assert line in version, line
    assert "next_cursor: 3" in out


async def test_history_of_a_personal_page_labels_every_version(tool, api):
    versions = response("KbVersionList")
    versions["space_kind"] = "personal"
    api.kb_list_versions.return_value = versions
    out = await run(tool, action="kb_history", page=SHORT_ID)
    for block in blocks(out):
        assert "space_kind: personal (personal note)" in block
    assert out.count("personal note;") == len(blocks(out))


async def test_history_reads_one_version(tool, api):
    out = await run(tool, action="kb_history", page=SHORT_ID, version=3)
    api.kb_get_version.assert_called_once_with(SHORT_ID, 3)
    (version,) = blocks(out)
    for line in (*REFERENCE, "version: 3", "# Deploy guide"):
        assert line in version, line


async def test_a_big_version_is_truncated_with_a_hint(tool, api):
    big = response("KbVersion")
    big["content_md"] = "line\n" * (READ_CAP // 4 + 10)
    total = len(big["content_md"])
    api.kb_get_version.return_value = big
    out = await run(tool, action="kb_history", page=SHORT_ID, version=3)
    assert "truncated: true" in out
    assert f"of {total} characters" in out


async def test_history_rejects_a_bad_version_locally(tool, api):
    with pytest.raises(ValueError):
        await run(tool, action="kb_history", page=SHORT_ID, version=0)
    api.kb_get_version.assert_not_called()


# ---------------------------------------------------------------------------
# kb_restore
# ---------------------------------------------------------------------------


async def test_restore_returns_the_new_version(tool, api):
    out = await run(
        tool, action="kb_restore", page=SHORT_ID, version=2, base_revision=6
    )
    api.kb_restore_version.assert_called_once_with(SHORT_ID, 2, {"base_revision": 6})
    result = RESPONSES["KbRestoreVersionResult"]
    for line in (
        f"version: {result['version']}",
        f"revision: {result['revision']}",
        f"restored_from: {result['restored_from']}",
    ):
        assert line in out, line


async def test_restore_needs_a_version(tool, api):
    with pytest.raises(ValueError, match="version"):
        await run(tool, action="kb_restore", page=SHORT_ID)
    api.kb_restore_version.assert_not_called()


async def test_restore_of_an_unknown_page_gives_the_not_found_message(tool, api):
    body = CONTRACT["errors"]["KB_NOT_FOUND"]
    api.kb_restore_version.side_effect = AllyeApiError(
        "HTTP 404",
        status_code=404,
        code="KB_NOT_FOUND",
        api_message=body["message"],
        details=body.get("details"),
    )
    out = await run(tool, action="kb_restore", page=SHORT_ID, version=2)
    assert "does not exist or is not accessible" in out


async def test_restore_timeout_is_reported_as_unknown_and_not_retried(tool, api):
    api.kb_restore_version.side_effect = McpHttpError(
        503, "ALLYE_API_TIMEOUT", "slow", reached_api=None
    )
    out = await run(tool, action="kb_restore", page=SHORT_ID, version=2)
    assert "may have been applied" in out
    assert api.kb_restore_version.call_count == 1


# ---------------------------------------------------------------------------
# Correction round (slice reviews of ALY-45.6)
# ---------------------------------------------------------------------------


async def test_a_big_version_is_truncated_without_any_hash(tool, api):
    """No completeness hash on truncated output."""
    big = response("KbVersion")
    big["content_md"] = "line\n" * (READ_CAP // 4 + 10)
    big["content_sha256"] = "f" * 64
    big["section_sha256"] = "d" * 64
    api.kb_get_version.return_value = big
    out = await run(tool, action="kb_history", page=SHORT_ID, version=3)
    assert "truncated: true" in out
    assert "f" * 64 not in out and "d" * 64 not in out
    assert "content_sha256:" not in out and "section_sha256:" not in out


async def test_stale_restore_says_to_re_read_and_retry_the_restore(tool, api):
    """Bounded output."""
    body = CONTRACT["errors"]["KB_STALE_REVISION"]
    api.kb_restore_version.side_effect = AllyeApiError(
        "HTTP 409",
        status_code=409,
        code="KB_STALE_REVISION",
        api_message=body["message"],
        details=body.get("details"),
    )
    out = await run(
        tool, action="kb_restore", page=SHORT_ID, version=2, base_revision=1
    )
    assert "nothing was restored" in out
    assert "retry kb_restore" in out
    assert "hash" not in out
