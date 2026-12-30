# SPDX-License-Identifier: Elastic-2.0
"""Read handlers of the ``kb`` tool: spaces, tree and page reads (ALY-45.2).

A read returns its completeness hash (``content_sha256`` or ``section_sha256``)
only when the whole text fits the read cap; a truncated read has no hash, so no
write can be built from it ([D-09], [D-80], [AC-02], [AC-12]).
"""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from allye_mcp.domain._service_base import ServiceBase

READ_CAP = 40_000  # characters of page or section text in one response ([D-72])
TREE_MAX_DEPTH = 3
OUTLINE_MAX_ENTRIES = 500
OUTLINE_BUDGET = 8_000  # characters of serialized outline in one response

_HEADING_RE = re.compile(r"^ {0,3}#{1,6}(?:[ \t]|$)")
_FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")

_PAGE_HINT = (
    "The page is longer than {cap} characters and was truncated after "
    "{shown} of {total} characters, so content_sha256 is omitted and "
    "kb_update cannot be used from this read. Read the remaining sections "
    "with kb_read path=[...] (see outline) and edit them with kb_section."
)
_SECTION_HINT = (
    "The section is longer than {cap} characters and was truncated after "
    "{shown} of {total} characters, so section_sha256 is omitted and it "
    "cannot be replaced from this read. Read a deeper heading path from the "
    "outline (kb_read without path) and edit that with kb_section, or use "
    "kb_section mode=append/prepend."
)
_OUTLINE_HINT = (
    "The outline is longer than {budget} characters and was cut. Read a "
    "section with kb_read path=[...] to see its sub-headings."
)
_PERSONAL_EMPTY = (
    "Your personal space (~me) has not been created yet; the first "
    "kb_create with space=~me creates it."
)


def _section_starts(text: str) -> List[int]:
    """Offsets of heading lines outside fenced code blocks."""
    starts: List[int] = []
    fence: Optional[str] = None
    offset = 0
    for line in text.splitlines(keepends=True):
        match = _FENCE_RE.match(line)
        if fence is not None:
            if (
                match
                and match.group(1)[0] == fence[0]
                and len(match.group(1)) >= len(fence)
            ):
                fence = None
        elif match:
            fence = match.group(1)
        elif _HEADING_RE.match(line):
            starts.append(offset)
        offset += len(line)
    return starts


def _is_regional_indicator(char: str) -> bool:
    return "\U0001f1e6" <= char <= "\U0001f1ff"


def _extends_previous(text: str, cut: int) -> bool:
    """``text[cut]`` belongs to the grapheme that starts before ``cut``."""
    char = text[cut]
    if (
        unicodedata.combining(char)
        or unicodedata.category(char) in ("Mn", "Me")
        or char in "\u200d\ufe0e\ufe0f"
        or "\U0001f3fb" <= char <= "\U0001f3ff"  # emoji skin-tone modifiers
        or "\U000e0020" <= char <= "\U000e007f"  # emoji tag sequences
        or text[cut - 1] == "\u200d"
    ):
        return True
    if _is_regional_indicator(char):
        # flags are pairs: an odd run of indicators before ``cut`` is half a flag
        run = 0
        while cut - run - 1 >= 0 and _is_regional_indicator(text[cut - run - 1]):
            run += 1
        return run % 2 == 1
    return False


def _safe_cut(text: str, limit: int) -> int:
    """A cut point ``<= limit`` that keeps common grapheme sequences whole.

    Python strings are code points, so no UTF-8 sequence can be split; the cut
    also steps back over combining marks, joiners, variation selectors, emoji
    modifiers and tags, and never splits a regional-indicator flag.
    """
    cut = min(limit, len(text))
    while 0 < cut < len(text) and _extends_previous(text, cut):
        cut -= 1
    return cut


def truncate_markdown(text: str, cap: int = READ_CAP) -> Optional[str]:
    """``None`` when ``text`` fits ``cap``; otherwise a prefix that ends at a
    section boundary or else a line end (either only when it keeps at least
    half the cap), else at a safe point."""
    if len(text) <= cap:
        return None
    boundaries = [start for start in _section_starts(text) if 0 < start <= cap]
    # A section boundary is preferred unless it would drop most of the cap.
    if boundaries and boundaries[-1] >= cap // 2:
        return text[: boundaries[-1]]
    newline = text.rfind("\n", 0, cap)
    if newline + 1 >= cap // 2:
        return text[: newline + 1]
    return text[: _safe_cut(text, cap)]


def _outline(headings: List[Any]) -> Tuple[List[Dict[str, Any]], bool]:
    """Outline entries within ``OUTLINE_MAX_ENTRIES`` and ``OUTLINE_BUDGET``.

    Paths are kept whole (an agent reads a section by its exact path), so the
    budget stops the list instead of shortening entries.
    """
    entries: List[Dict[str, Any]] = []
    used = 0
    for heading in headings:
        if not isinstance(heading, dict):
            continue
        entry = {key: heading.get(key) for key in ("path", "level", "index")}
        size = len(json.dumps(entry, ensure_ascii=False))
        if len(entries) >= OUTLINE_MAX_ENTRIES or used + size > OUTLINE_BUDGET:
            return entries, False
        entries.append(entry)
        used += size
    return entries, True


@dataclass(slots=True)
class KbReadService(ServiceBase):
    api: Any

    async def spaces(self) -> Dict[str, Any]:
        result = await self._call_dict(self.api.kb_list_spaces)
        items = result.get("items")
        items = items if isinstance(items, list) else []
        out: Dict[str, Any] = {"items": items}
        if not any(
            isinstance(item, dict) and item.get("space_kind") == "personal"
            for item in items
        ):
            out["personal_space"] = _PERSONAL_EMPTY
        return out

    async def tree(
        self, space: str, *, parent: Optional[str] = None, depth: int = TREE_MAX_DEPTH
    ) -> Dict[str, Any]:
        depth = max(1, min(depth, TREE_MAX_DEPTH))
        return await self._call_dict(
            self.api.kb_tree, space, parent=parent, depth=depth
        )

    async def read(
        self,
        page: str,
        *,
        path: Optional[List[str]] = None,
        index: Optional[int] = None,
    ) -> Dict[str, Any]:
        if path:
            return await self._read_section(page, path, index)
        return await self._read_page(page)

    async def _read_page(self, page: str) -> Dict[str, Any]:
        data = await self._call_dict(self.api.kb_get_page, page)
        outline = await self._call_dict(self.api.kb_get_outline, data.get("id") or page)
        content = data.get("content_md") or ""
        out: Dict[str, Any] = {
            key: data.get(key)
            for key in (
                "id",
                "short_id",
                "url_path",
                "space_kind",
                "title",
                "revision",
                "version",
                "updated_at",
                # shown like the kb_tree capabilities (ALY-54 AC-10)
                "capabilities",
                # optional: only for a copy whose source is readable (AC-06)
                "copied_from",
            )
            if key in data
        }
        headings = outline.get("headings")
        headings = headings if isinstance(headings, list) else []
        out["outline"], complete = _outline(headings)
        if not complete:
            out["outline_truncated"] = True
            out["outline_hint"] = _OUTLINE_HINT.format(budget=OUTLINE_BUDGET)
        if outline.get("revision") not in (None, data.get("revision")):
            out["outline_revision"] = outline.get("revision")
        shown = truncate_markdown(content)
        if shown is None:
            out["content_sha256"] = data.get("content_sha256")
            out["truncated"] = False
            out["content_md"] = content
        else:
            out["truncated"] = True
            out["hint"] = _PAGE_HINT.format(
                cap=READ_CAP, shown=len(shown), total=len(content)
            )
            out["content_md"] = shown
        return out

    async def _read_section(
        self, page: str, path: List[str], index: Optional[int]
    ) -> Dict[str, Any]:
        data = await self._call_dict(
            self.api.kb_get_section, page, path=path, index=index
        )
        text = data.get("text") or ""
        out: Dict[str, Any] = {
            key: data.get(key)
            for key in (
                "id",
                "short_id",
                "url_path",
                "space_kind",
                "revision",
                "path",
                "index",
                "level",
            )
            if key in data
        }
        shown = truncate_markdown(text)
        if shown is None:
            out["section_sha256"] = data.get("section_sha256")
            out["truncated"] = False
            out["text"] = text
        else:
            out["truncated"] = True
            out["hint"] = _SECTION_HINT.format(
                cap=READ_CAP, shown=len(shown), total=len(text)
            )
            out["text"] = shown
        return out


__all__ = ["KbReadService", "READ_CAP", "TREE_MAX_DEPTH", "truncate_markdown"]
