# SPDX-License-Identifier: Elastic-2.0
"""ALY-45.3: ``kb_search`` (limit, filters, personal opt-in, hit fields).

The faked API client answers with the examples of
``tests/fixtures/kb/contract.json``.
"""

from __future__ import annotations

import copy
import json
import logging
import re
from pathlib import Path
from typing import Any, Dict
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tools.kb import KbTool
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "kb"
CONTRACT: Dict[str, Any] = json.loads((FIXTURES / "contract.json").read_text("utf-8"))
HIT = CONTRACT["responses"]["KbSearchResult"]["items"][0]

BASE = "https://app.allye.app"
SHORT_ID = "k7Xp3mQ9ab"
PAGE_UUID = HIT["id"]


def hits(count: int, **overrides: Any) -> Dict[str, Any]:
    items = []
    for n in range(count):
        item = copy.deepcopy(HIT)
        item.update(overrides)
        item["title"] = f"Hit {n}"
        items.append(item)
    return {"items": items}


@pytest.fixture()
def api() -> MagicMock:
    api = MagicMock()
    api.kb_search.return_value = copy.deepcopy(CONTRACT["responses"]["KbSearchResult"])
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
    result = await tool.execute({"action": "kb_search", **arguments}, tool._context)
    return result["content"][0]["text"]


def blocks(out: str) -> list:
    return re.findall(
        r"\[BEGIN untrusted document data.*?\n(.*?)\n\[END untrusted document data",
        out,
        re.S,
    )


async def test_search_defaults_to_10_and_returns_the_hit_fields(tool, api):
    out = await run(tool, query="  rollback  ")
    api.kb_search.assert_called_once_with(q="rollback", limit=10)
    (hit,) = blocks(out)
    for line in (
        f"id: {PAGE_UUID}",
        f"short_id: {SHORT_ID}",
        "url_path: /kb/ALY/deploy-guide-k7Xp3mQ9ab",
        "space_kind: project",
        "title: Deploy guide",
        "breadcrumb: Allye > Deploy guide > Rollback",
        'heading_path: ["Rollback"]',
        "stale: false",
        "mode: fts",
        "score: 0.0607927",
        "Revert the release with the previous image tag.",
    ):
        assert line in hit, line


@pytest.mark.parametrize("result", ["KbSearchResult", "KbSearchResultHybrid"])
async def test_hits_show_the_heading_index_next_to_the_heading_path(tool, api, result):
    """ALY-54 AC-07 / BR-03: two hits under the same heading path of one page
    are told apart by their occurrence index, the one kb_read index= takes."""
    example = CONTRACT["responses"][result]["items"][0]
    first = copy.deepcopy(example)
    second = copy.deepcopy(example)
    second["heading_index"] = example["heading_index"] + 1
    api.kb_search.return_value = {"items": [first, second]}
    out = await run(tool, query="rollback")
    path_line = f"heading_path: {json.dumps(example['heading_path'])}"
    found = blocks(out)
    assert len(found) == 2
    for block, item in zip(found, (first, second)):
        lines = block.splitlines()
        index_line = lines[lines.index(path_line) + 1]
        assert index_line == f"heading_index: {item['heading_index']}"


async def test_a_hit_with_a_null_heading_index_renders_null(tool, api):
    """Chunks not yet backfilled after the API deploy carry no index."""
    api.kb_search.return_value = hits(1, heading_index=None)
    out = await run(tool, query="deploy")
    assert "heading_index: null" in blocks(out)[0]


async def test_search_never_returns_more_than_limit(tool, api):
    api.kb_search.return_value = hits(25)
    out = await run(tool, query="deploy", limit=3)
    api.kb_search.assert_called_once_with(q="deploy", limit=3)
    assert len(blocks(out)) == 3


@pytest.mark.parametrize(
    "arguments,expected",
    [
        ({"limit": 0}, "limit"),
        ({"limit": 21}, "limit"),
        ({"query": ""}, "query must not be empty"),
        ({"query": " \n "}, "query must not be empty"),
        ({"query": "x" * 501}, "at most 500 characters"),
    ],
)
async def test_bad_query_or_limit_fails_locally(tool, api, arguments, expected):
    arguments = {"query": "deploy", **arguments}
    with pytest.raises(ValueError, match=expected):
        await run(tool, **arguments)
    api.kb_search.assert_not_called()


async def test_query_of_500_characters_is_accepted(tool, api):
    await run(tool, query="x" * 500)
    api.kb_search.assert_called_once()


async def test_filters_are_sent_and_under_page_is_normalized(tool, api):
    await run(
        tool,
        query="deploy",
        space="ALY",
        space_kind="project",
        project="ALY",
        under_page=f"{BASE}/kb/ALY/deploy-guide-{SHORT_ID}",
        limit=20,
    )
    api.kb_search.assert_called_once_with(
        q="deploy",
        space="ALY",
        space_kind="project",
        project="ALY",
        under_page=SHORT_ID,
        limit=20,
    )


async def test_personal_hits_are_dropped_without_an_explicit_opt_in(tool, api):
    response = hits(2)
    response["items"][1]["space_kind"] = "personal"
    api.kb_search.return_value = response
    out = await run(tool, query="deploy")
    assert len(blocks(out)) == 1
    assert "personal" not in out
    assert "include_personal" not in api.kb_search.call_args.kwargs


@pytest.mark.parametrize(
    "opt_in,sent",
    [
        ({"space_kind": "personal"}, {"space_kind": "personal"}),
        ({"space": "~me"}, {"space": "~me"}),
        ({"include_personal": True}, {"include_personal": True}),
    ],
)
async def test_personal_hits_are_returned_and_labelled_on_opt_in(
    tool, api, opt_in, sent
):
    response = hits(2)
    response["items"][1]["space_kind"] = "personal"
    api.kb_search.return_value = response
    out = await run(tool, query="deploy", **opt_in)
    api.kb_search.assert_called_once_with(q="deploy", limit=10, **sent)
    found = blocks(out)
    assert len(found) == 2
    assert "space_kind: personal (personal note)" in found[1]


async def test_no_hits_says_so(tool, api):
    api.kb_search.return_value = {"items": []}
    out = await run(tool, query="nothing")
    assert "items: none" in out


async def test_stale_hits_keep_their_flag(tool, api):
    api.kb_search.return_value = hits(1, stale=True)
    out = await run(tool, query="deploy")
    assert "stale: true" in blocks(out)[0]


# The client-side personal filter fails closed.


@pytest.mark.parametrize(
    "marker",
    [
        {"space_kind": None},
        {"space_kind": "unknown"},
        {"space_key": "~me"},
        {"url_path": "/kb/~me/note-k7Xp3mQ9ab"},
    ],
)
async def test_hits_without_a_known_shared_kind_are_dropped_without_opt_in(
    tool, api, marker
):
    response = hits(2)
    response["items"][1].update(marker)
    if marker == {"space_kind": None}:
        del response["items"][1]["space_kind"]
    api.kb_search.return_value = response
    out = await run(tool, query="deploy")
    assert len(blocks(out)) == 1
    assert "~me" not in out and "personal" not in out


@pytest.mark.parametrize(
    "marker", [{"space_key": "~me"}, {"url_path": "/kb/~me/note-k7Xp3mQ9ab"}]
)
async def test_a_hit_with_any_personal_marker_is_labelled_on_opt_in(tool, api, marker):
    response = hits(1)
    response["items"][0].update(marker)
    api.kb_search.return_value = response
    out = await run(tool, query="deploy", include_personal=True)
    assert "space_kind: personal (personal note)" in blocks(out)[0]
