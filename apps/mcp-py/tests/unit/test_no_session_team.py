# SPDX-License-Identifier: Elastic-2.0
"""AC-15: no session-team shim and no core-document code in ``allye_mcp/``.

ALY-16 [BR-01]/[D-11]/[D-15]: the MCP holds no per-connection team and never
reads the legacy ``allye_mcp_active_team`` core document. ALY-170 [AC-06]:
the document client methods and the legacy team-doc vestige are gone, with no
exemption.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import List

import pytest

PACKAGE_ROOT = Path(__file__).resolve().parents[2] / "allye_mcp"

FORBIDDEN_NAMES = (
    "active_team_id",
    "active_team_name",
    "team_explicit",
    "team_preference_checked",
    "set_active_team",
    "allye_mcp_active_team",
    "legacy_team_doc_name",
    "without_legacy_team_doc",
    "list_core_documents",
    "get_core_document",
    "list_user_core_documents",
    "get_user_core_document",
    "create_user_core_document",
    "update_user_core_document",
    "delete_user_core_document",
)

# Only letters/digits bound a name: "_" may precede or follow it, so private
# attributes (``self._active_team_id``) are caught; case-insensitive so
# constants (``ACTIVE_TEAM_ID``) are caught too.
_PATTERN = re.compile(
    r"(?<![A-Za-z0-9])("
    + "|".join(map(re.escape, FORBIDDEN_NAMES))
    + r")(?![A-Za-z0-9])",
    re.IGNORECASE,
)


def _scan(root: Path) -> List[str]:
    """Return the violations for every ``.py`` under ``root``."""
    violations: List[str] = []
    for path in sorted(root.rglob("*.py")):
        rel = path.relative_to(root).as_posix()
        for number, line in enumerate(path.read_text("utf-8").splitlines(), 1):
            if not _PATTERN.search(line):
                continue
            names = sorted({name.lower() for name in _PATTERN.findall(line)})
            violations.append(f"allye_mcp/{rel}:{number}: {', '.join(names)}")
    return violations


def test_package_has_no_session_team_reference():
    violations = _scan(PACKAGE_ROOT)
    assert violations == [], "Session-team references found:\n" + "\n".join(violations)


def test_scan_catches_a_reintroduced_name(tmp_path):
    """Each forbidden name is reported wherever it is reintroduced."""
    for name in FORBIDDEN_NAMES:
        (tmp_path / "mod.py").write_text(f"x = obj.{name}\n", encoding="utf-8")
        violations = _scan(tmp_path)
        assert violations == [f"allye_mcp/mod.py:1: {name}"]


@pytest.mark.parametrize(
    "line,name",
    [
        # "_" is a word character: private attributes must not slip through.
        ("self._active_team_id = None", "active_team_id"),
        ("self._team_explicit = False", "team_explicit"),
        ("_team_preference_checked = True", "team_preference_checked"),
        ("self.__active_team_name = None", "active_team_name"),
        ("client._set_active_team(x)", "set_active_team"),
        # Case variants (constants, env-style names).
        ("ACTIVE_TEAM_ID = 'x'", "active_team_id"),
        ("DOC = 'ALLYE_MCP_ACTIVE_TEAM'", "allye_mcp_active_team"),
    ],
)
def test_scan_catches_private_and_case_variants(tmp_path, line, name):
    (tmp_path / "mod.py").write_text(line + "\n", encoding="utf-8")
    violations = _scan(tmp_path)
    assert violations == [f"allye_mcp/mod.py:1: {name}"]
