# SPDX-License-Identifier: Elastic-2.0
"""Tests for normalize_markdown_newlines() in allye_mcp.application.tool_base."""

from __future__ import annotations

from allye_mcp.application.tool_base import normalize_markdown_newlines

# ── normalize_markdown_newlines ────────────────────────────────────────


class TestNormalizeMarkdownNewlines:
    """Conservative un-escaping of literal ``\\n`` in flattened markdown."""

    def test_flattened_content_is_unescaped(self):
        # Client sent the literal two-char sequence \n, no real newline.
        assert normalize_markdown_newlines("L1\\nL2") == "L1\nL2"

    def test_flattened_headings_are_unescaped(self):
        flattened = "## Title\\nbody text\\n- item"
        assert normalize_markdown_newlines(flattened) == "## Title\nbody text\n- item"

    def test_already_formatted_with_code_sample_is_preserved(self):
        # Has a real newline → the remaining literal \n (code sample) is intentional.
        formatted = 'Real text\n```python\nprint("\\n")\n```'
        assert normalize_markdown_newlines(formatted) == formatted

    def test_real_newline_without_literal_is_untouched(self):
        text = "line one\nline two"
        assert normalize_markdown_newlines(text) == text

    def test_plain_text_without_newlines_is_untouched(self):
        assert normalize_markdown_newlines("just a sentence") == "just a sentence"

    def test_none_is_passed_through(self):
        assert normalize_markdown_newlines(None) is None

    def test_empty_string_is_passed_through(self):
        assert normalize_markdown_newlines("") == ""

    def test_non_string_is_passed_through(self):
        assert normalize_markdown_newlines(42) == 42
