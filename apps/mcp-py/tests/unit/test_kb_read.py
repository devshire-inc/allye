# SPDX-License-Identifier: Elastic-2.0
"""ALY-45.2: ``kb_spaces``, ``kb_tree`` and ``kb_read`` (outline, caps, hashes).

The faked API client answers with the examples of
``tests/fixtures/kb/contract.json``.
"""

from __future__ import annotations

import copy
import json
import logging
import re
import unicodedata
from pathlib import Path
from typing import Any, Dict
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tools.kb import KbTool
from allye_mcp.domain.kb_read import READ_CAP, truncate_markdown
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "kb"
CONTRACT: Dict[str, Any] = json.loads((FIXTURES / "contract.json").read_text("utf-8"))
RESPONSES = CONTRACT["responses"]

BASE = "https://app.allye.app"
SHORT_ID = "k7Xp3mQ9ab"
SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"


def response(name: str) -> Dict[str, Any]:
    return copy.deepcopy(RESPONSES[name])


@pytest.fixture()
def api() -> MagicMock:
    api = MagicMock()
    api.kb_list_spaces.return_value = response("KbSpaceList")
    api.kb_tree.return_value = response("KbTree")
    api.kb_get_page.return_value = response("KbPage")
    api.kb_get_outline.return_value = response("KbOutline")
    api.kb_get_section.return_value = response("KbSection")
    return api


@pytest.fixture()
def tool(api: MagicMock) -> KbTool:
    context = AppContext(
        settings=Settings(kb_base_url=BASE),
        logger=logging.getLogger("test"),
        api_client=api,
    )
    return KbTool(context)


def text_of(result: Dict[str, Any]) -> str:
    return result["content"][0]["text"]


async def run(tool: KbTool, **arguments: Any) -> str:
    return text_of(await tool.execute(arguments, tool._context))


def inside_block(out: str, needle: str) -> bool:
    """``needle`` appears between a BEGIN and END untrusted-data marker."""
    for match in re.finditer(
        r"\[BEGIN untrusted document data.*?\n(.*?)\n\[END untrusted document data",
        out,
        re.S,
    ):
        if needle in match.group(1):
            return True
    return False


# ---------------------------------------------------------------------------
# kb_spaces
# ---------------------------------------------------------------------------


async def test_spaces_lists_readable_spaces_inside_the_block(tool, api):
    out = await run(tool, action="kb_spaces")
    api.kb_list_spaces.assert_called_once_with()
    assert inside_block(out, "name: Allye")
    assert inside_block(out, "space_kind: project")


async def test_spaces_labels_the_personal_space(tool, api):
    spaces = response("KbSpaceList")
    personal = dict(spaces["items"][0], space_kind="personal", key="~me", name="Me")
    spaces["items"].append(personal)
    api.kb_list_spaces.return_value = spaces
    out = await run(tool, action="kb_spaces")
    assert inside_block(out, "space_kind: personal (personal note)")
    assert "not been created yet" not in out


async def test_spaces_says_when_the_personal_space_is_not_created(tool):
    out = await run(tool, action="kb_spaces")
    assert "personal space (~me) has not been created yet" in out


# ---------------------------------------------------------------------------
# kb_tree
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("space", ["ALY", "~me", "_company"])
async def test_tree_resolves_space_keys_and_defaults_to_depth_3(tool, api, space):
    out = await run(tool, action="kb_tree", space=space)
    api.kb_tree.assert_called_once_with(space, parent=None, depth=3)
    assert inside_block(out, f"short_id: {SHORT_ID}")
    assert inside_block(out, "url_path: /kb/ALY/deploy-guide-k7Xp3mQ9ab")
    assert inside_block(out, "space_kind: project")
    assert inside_block(out, "title: Deploy guide")


async def test_tree_rejects_depth_above_3_before_any_call(tool, api):
    with pytest.raises(ValueError, match="depth"):
        await run(tool, action="kb_tree", space="ALY", depth=4)
    api.kb_tree.assert_not_called()


async def test_tree_parent_url_is_normalized_to_its_short_id(tool, api):
    await run(
        tool,
        action="kb_tree",
        space="ALY",
        parent=f"{BASE}/kb/ALY/deploy-guide-{SHORT_ID}?x=1#top",
        depth=2,
    )
    api.kb_tree.assert_called_once_with("ALY", parent=SHORT_ID, depth=2)


async def test_tree_of_an_uncreated_personal_space_is_empty(tool, api):
    api.kb_tree.return_value = {"space_id": None, "nodes": []}
    out = await run(tool, action="kb_tree", space="~me")
    assert "nodes: none" in out


# ---------------------------------------------------------------------------
# kb_read: whole page
# ---------------------------------------------------------------------------


async def test_read_returns_markdown_revision_outline_and_hash(tool, api):
    out = await run(tool, action="kb_read", page=SHORT_ID)
    api.kb_get_page.assert_called_once_with(SHORT_ID)
    page_id = RESPONSES["KbPage"]["id"]
    api.kb_get_outline.assert_called_once_with(page_id)
    assert inside_block(out, "Run the pipeline.")
    assert inside_block(out, "revision: 7")
    assert inside_block(out, "version: 3")
    assert inside_block(out, "space_kind: project")
    assert inside_block(out, f"short_id: {SHORT_ID}")
    assert inside_block(out, "url_path: /kb/ALY/deploy-guide-k7Xp3mQ9ab")
    assert inside_block(out, '"Rollback"')  # outline path
    assert inside_block(out, f"content_sha256: {SHA}")
    assert inside_block(out, "truncated: false")


def capabilities_lines(out: str) -> list:
    return [line for line in out.splitlines() if line.startswith("capabilities: ")]


@pytest.mark.parametrize("write", [True, False])
async def test_read_shows_the_page_capabilities_like_the_tree(tool, api, write):
    """ALY-54 AC-10: kb_read and kb_tree show the same capabilities."""
    page = response("KbPage")
    page["capabilities"]["write"] = write
    api.kb_get_page.return_value = page
    tree = response("KbTree")
    tree["capabilities"] = copy.deepcopy(page["capabilities"])
    api.kb_tree.return_value = tree
    read_out = await run(tool, action="kb_read", page=SHORT_ID)
    tree_out = await run(tool, action="kb_tree", space="ALY")
    assert capabilities_lines(read_out) == capabilities_lines(tree_out)
    (line,) = capabilities_lines(read_out)
    assert inside_block(read_out, line)
    assert json.loads(line.split(": ", 1)[1]) == page["capabilities"]


async def test_read_of_a_copy_shows_its_readable_source(tool, api):
    """ALY-54 AC-06 / BR-03: ``copied_from`` links the source page."""
    source = RESPONSES["KbPage"]["copied_from"]
    out = await run(tool, action="kb_read", page=SHORT_ID)
    (line,) = [line for line in out.splitlines() if line.startswith("copied_from: ")]
    assert inside_block(out, line)
    assert json.loads(line.split(": ", 1)[1]) == source


async def test_read_without_copied_from_prints_no_copied_from_line(tool, api):
    """``copied_from`` is optional: the API omits it for a page that is not a
    copy or whose source the caller cannot read."""
    assert "KbPage.copied_from" in CONTRACT["optional_response_keys"]
    page = response("KbPage")
    del page["copied_from"]
    api.kb_get_page.return_value = page
    out = await run(tool, action="kb_read", page=SHORT_ID)
    assert "copied_from" not in out
    assert inside_block(out, f"short_id: {SHORT_ID}")


async def test_read_of_a_personal_page_is_labelled(tool, api):
    page = response("KbPage")
    page["space_kind"] = "personal"
    api.kb_get_page.return_value = page
    out = await run(tool, action="kb_read", page=SHORT_ID)
    assert inside_block(out, "space_kind: personal (personal note)")


def big_page(sections: int = 30, body: int = 2_000) -> str:
    parts = ["# Title\n\nIntro.\n"]
    for n in range(sections):
        parts.append(f"\n## Part {n}\n\n" + ("word " * (body // 5)) + "\n")
    return "".join(parts)


async def test_read_truncates_a_big_page_at_a_section_boundary_without_hash(tool, api):
    content = big_page()
    assert len(content) > READ_CAP
    page = response("KbPage")
    page["content_md"] = content
    api.kb_get_page.return_value = page
    out = await run(tool, action="kb_read", page=SHORT_ID)
    assert "content_sha256:" not in out
    assert SHA not in out
    assert inside_block(out, "truncated: true")
    assert "kb_section" in out and "kb_read path=" in out
    shown = truncate_markdown(content)
    assert shown is not None and len(shown) <= READ_CAP
    assert content[len(shown) :].startswith("\n## Part") or content[
        len(shown) :
    ].startswith("## Part")
    assert f"{len(shown)} of {len(content)} characters" in out


def test_truncation_ignores_headings_inside_code_fences():
    fenced = "```\n" + "\n".join(f"# not a heading {n}" for n in range(9_000))
    content = "# Title\n\n" + fenced + "\n```\n"
    shown = truncate_markdown(content)
    assert shown is not None
    assert len(shown) <= READ_CAP
    # no heading boundary outside the fence after offset 0: cut at a line end
    assert shown.endswith("\n")


def test_truncation_without_newlines_never_splits_a_grapheme():
    unit = "é"  # e + combining acute accent
    content = unit * (READ_CAP // 2 + 10)
    shown = truncate_markdown(content)
    assert shown is not None and len(shown) <= READ_CAP
    assert not unicodedata.combining(content[len(shown)]) or len(shown) == 0
    assert shown.endswith("́")


def test_truncation_keeps_emoji_zwj_sequences_whole():
    family = "\U0001f468‍\U0001f469‍\U0001f467"
    content = "x" + family * (READ_CAP // len(family) + 5)
    shown = truncate_markdown(content)
    assert shown is not None
    assert shown[-1] != "‍"
    assert content[len(shown)] != "‍"


def test_content_within_the_cap_is_not_truncated():
    assert truncate_markdown("a" * READ_CAP) is None


# ---------------------------------------------------------------------------
# kb_read: one section
# ---------------------------------------------------------------------------


async def test_read_section_returns_text_and_section_hash(tool, api):
    out = await run(
        tool, action="kb_read", page=SHORT_ID, path=["Deploy guide", "Rollback"]
    )
    api.kb_get_section.assert_called_once_with(
        SHORT_ID, path=["Deploy guide", "Rollback"], index=None
    )
    api.kb_get_page.assert_not_called()
    assert inside_block(out, "Revert the release.")
    assert inside_block(out, f"section_sha256: {SHA}")
    assert inside_block(out, "truncated: false")


async def test_read_big_section_omits_section_hash(tool, api):
    section = response("KbSection")
    section["text"] = "## Rollback\n\n" + ("line of text\n" * 4_000)
    api.kb_get_section.return_value = section
    out = await run(
        tool,
        action="kb_read",
        page=SHORT_ID,
        path=["Deploy guide", "Rollback"],
        index=1,
    )
    api.kb_get_section.assert_called_once_with(
        SHORT_ID, path=["Deploy guide", "Rollback"], index=1
    )
    assert "section_sha256:" not in out
    assert SHA not in out
    assert inside_block(out, "truncated: true")
    assert "kb_section" in out


async def test_index_without_path_is_rejected_locally(tool, api):
    with pytest.raises(ValueError, match="index needs path"):
        await run(tool, action="kb_read", page=SHORT_ID, index=1)
    api.kb_get_page.assert_not_called()


# ---------------------------------------------------------------------------
# Correction round (slice reviews of ALY-45.2)
# ---------------------------------------------------------------------------


async def test_outline_has_a_character_budget(tool, api):
    """Deep, long headings cannot blow the response cap."""
    long = "h" * 300
    outline = response("KbOutline")
    outline["headings"] = [
        {"path": [f"{long}{n}"] * 6, "level": 6, "index": 0} for n in range(500)
    ]
    api.kb_get_outline.return_value = outline
    out = await run(tool, action="kb_read", page=SHORT_ID)
    assert "outline_truncated: true" in out
    assert "kb_read path=[...]" in out
    assert len(out) < READ_CAP + 10_000


async def test_small_outline_is_complete(tool, api):
    out = await run(tool, action="kb_read", page=SHORT_ID)
    assert "outline_truncated" not in out


async def test_tree_of_the_personal_space_labels_nodes(tool, api):
    tree = response("KbTree")
    tree["nodes"][0]["space_kind"] = "personal"
    api.kb_tree.return_value = tree
    out = await run(tool, action="kb_tree", space="~me")
    assert inside_block(out, "space_kind: personal (personal note)")


async def test_read_of_a_personal_section_is_labelled(tool, api):
    section = response("KbSection")
    section["space_kind"] = "personal"
    api.kb_get_section.return_value = section
    out = await run(tool, action="kb_read", page=SHORT_ID, path=["A"])
    assert inside_block(out, "space_kind: personal (personal note)")


def test_truncation_keeps_most_of_the_cap_when_the_only_newline_is_early():
    shown = truncate_markdown("a\n" + "x" * 50_000)
    assert shown is not None and READ_CAP // 2 <= len(shown) <= READ_CAP


@pytest.mark.parametrize(
    "unit",
    [
        "\U0001f1e7\U0001f1f7",  # flag: a regional-indicator pair
        "\U0001f44d\U0001f3fd",  # thumbs up + skin tone
        "\U0001f3f4\U000e0067\U000e0062\U000e0073\U000e0063\U000e0074\U000e007f",
    ],
)
@pytest.mark.parametrize("prefix", ["", "x"])
def test_truncation_keeps_emoji_sequences_whole(unit, prefix):
    """Hostile values."""
    content = prefix + unit * (READ_CAP // len(unit) + 5)
    shown = truncate_markdown(content)
    assert shown is not None and len(shown) <= READ_CAP
    body = shown[len(prefix) :]
    assert len(body) % len(unit) == 0, (len(body), len(unit))
    assert body == unit * (len(body) // len(unit))


async def test_read_of_a_page_without_newlines_truncates_safely_without_hash(tool, api):
    """Grapheme-safe truncation through the tool."""
    page = response("KbPage")
    page["content_md"] = "é" * (READ_CAP // 2 + 10)
    api.kb_get_page.return_value = page
    out = await run(tool, action="kb_read", page=SHORT_ID)
    assert SHA not in out and "content_sha256:" not in out
    assert inside_block(out, "truncated: true")
    body = out.split("content_md:\n", 1)[1].split("\n[END", 1)[0]
    assert body.endswith("́")
