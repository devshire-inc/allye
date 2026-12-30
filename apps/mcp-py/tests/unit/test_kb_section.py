# SPDX-License-Identifier: Elastic-2.0
"""ALY-45.5: ``kb_section`` replace, append and prepend.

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

from allye_mcp.application.tools.kb import KbTool
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "kb"
CONTRACT: Dict[str, Any] = json.loads((FIXTURES / "contract.json").read_text("utf-8"))

BASE = "https://app.allye.app"
SHORT_ID = "k7Xp3mQ9ab"
SHA = "b" * 64
PATH = ["Deploy guide", "Rollback"]


@pytest.fixture()
def api() -> MagicMock:
    api = MagicMock()
    api.kb_save_section.return_value = copy.deepcopy(
        CONTRACT["responses"]["KbMutationResult"]
    )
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
    arguments = {"action": "kb_section", "page": SHORT_ID, "path": PATH, **arguments}
    result = await tool.execute(arguments, tool._context)
    return result["content"][0]["text"]


def error(code: str, **details: Any) -> AllyeApiError:
    body = CONTRACT["errors"][code]
    return AllyeApiError(
        f"HTTP {CONTRACT['error_status'][code]}",
        status_code=CONTRACT["error_status"][code],
        code=code,
        api_message=body["message"],
        details={**(body.get("details") or {}), **details},
    )


async def test_replace_sends_revision_and_section_hash(tool, api):
    out = await run(
        tool,
        mode="replace",
        text="Revert with the previous tag.\n",
        base_revision=7,
        base_section_sha256=SHA,
        mission_ref="ALY-45.5",
    )
    page, body = api.kb_save_section.call_args.args
    assert page == SHORT_ID
    assert body == {
        "path": PATH,
        "mode": "replace",
        "text": "Revert with the previous tag.\n",
        "base_revision": 7,
        "base_section_sha256": SHA,
        "mission_ref": "ALY-45.5",
    }
    result = CONTRACT["responses"]["KbMutationResult"]
    assert f"revision: {result['revision']}" in out


@pytest.mark.parametrize("mode", ["append", "prepend"])
async def test_append_and_prepend_need_only_the_revision(tool, api, mode):
    await run(tool, mode=mode, text="More.\n", base_revision=7, index=1)
    _, body = api.kb_save_section.call_args.args
    assert body == {
        "path": PATH,
        "index": 1,
        "mode": mode,
        "text": "More.\n",
        "base_revision": 7,
    }


@pytest.mark.parametrize("mode", ["replace", "append", "prepend"])
async def test_every_mode_requires_base_revision(tool, api, mode):
    with pytest.raises(ValueError, match="base_revision"):
        await run(tool, mode=mode, text="x", base_section_sha256=SHA)
    api.kb_save_section.assert_not_called()


async def test_replace_requires_the_hash_of_a_complete_section_read(tool, api):
    with pytest.raises(ValueError, match="base_section_sha256"):
        await run(tool, mode="replace", text="x", base_revision=7)
    api.kb_save_section.assert_not_called()


@pytest.mark.parametrize("bad", ["", "z" * 64, "a" * 63])
async def test_replace_rejects_a_malformed_hash(tool, api, bad):
    with pytest.raises(ValueError):
        await run(
            tool, mode="replace", text="x", base_revision=7, base_section_sha256=bad
        )
    api.kb_save_section.assert_not_called()


async def test_section_path_is_required(tool, api):
    with pytest.raises(ValueError, match="path"):
        await tool.execute(
            {
                "action": "kb_section",
                "page": SHORT_ID,
                "mode": "append",
                "text": "x",
                "base_revision": 7,
            },
            tool._context,
        )


async def test_section_text_above_the_write_cap_is_refused(tool, api):
    with pytest.raises(ValueError, match="capped at 100,000 characters"):
        await run(tool, mode="append", text="x" * 100_001, base_revision=7)
    api.kb_save_section.assert_not_called()


async def test_stale_revision_says_to_re_read_the_section(tool, api):
    api.kb_save_section.side_effect = error(
        "KB_STALE_REVISION", content_md="PAGE TEXT THAT MUST NOT LEAK"
    )
    out = await run(
        tool, mode="replace", text="x", base_revision=6, base_section_sha256=SHA
    )
    assert "Re-read the section with kb_read path=[...]" in out
    assert "section_sha256" in out
    assert "PAGE TEXT THAT MUST NOT LEAK" not in out


async def test_block_conflict_says_to_re_read_and_retry(tool, api):
    api.kb_save_section.side_effect = error("KB_BLOCK_CONFLICT")
    out = await run(tool, mode="append", text="x", base_revision=6)
    assert "re-read the section" in out
    for leaked in ("mine", "theirs"):
        conflicts = CONTRACT["errors"]["KB_BLOCK_CONFLICT"]["details"]["conflicts"]
        for conflict in conflicts:
            value = conflict.get(leaked)
            if isinstance(value, str) and value.strip():
                assert value not in out


async def test_missing_heading_path_says_to_re_read_the_outline(tool, api):
    api.kb_save_section.side_effect = error("KB_INVALID_CONTENT")
    out = await run(tool, mode="append", text="x", base_revision=7)
    assert "re-read the outline" in out


async def test_timeout_says_to_re_read_and_is_never_retried(tool, api):
    api.kb_save_section.side_effect = McpHttpError(
        503, "ALLYE_API_TIMEOUT", "slow", reached_api=None
    )
    out = await run(tool, mode="append", text="x", base_revision=7)
    assert "may have been applied" in out and "kb_read" in out
    assert api.kb_save_section.call_count == 1
