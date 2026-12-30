"""ALY-14 AC-11 / ALY-27 AC-05: every first-party payload passes validation.

Each fixture entry names its own source repository, commit and path; the
payloads of ALY-27 [D-06] must be present and validate against the current
tool input models.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, Tuple, Type

import pytest

from allye_mcp.application.tool_base import Tool, ToolRequest, unknown_fields_error
from allye_mcp.application.tools.intelligence import (
    IntelligenceRequest,
    IntelligenceTool,
)
from allye_mcp.application.tools.productivity import (
    ProductivityRequest,
    ProductivityTool,
)
from allye_mcp.application.tools.specs import SpecsTool
from allye_mcp.application.tools.team import TeamRequest, TeamTool
from allye_mcp.application.tools.user_config import UserConfigRequest, UserConfigTool

_FIXTURE = Path(__file__).parent.parent / "fixtures" / "first_party_payloads.json"
_DATA: Dict[str, Any] = json.loads(_FIXTURE.read_text(encoding="utf-8"))
_PAYLOADS = _DATA["payloads"]

# TeamTool sets its name/request_model per instance, so map them explicitly.
_TOOLS: Dict[str, Tuple[Type[Tool], Type[ToolRequest]]] = {
    "intelligence": (IntelligenceTool, IntelligenceRequest),
    "productivity": (ProductivityTool, ProductivityRequest),
    "team": (TeamTool, TeamRequest),
    "user_config": (UserConfigTool, UserConfigRequest),
}

# Projects-module tools validate with one request model per action.
_ACTION_TOOLS = {"specs": SpecsTool}

# ALY-27 [D-06]: payloads a first-party client sends today.
_D06 = {
    ("team", "team_set_default"),
    ("intelligence", "memory_search"),
    ("intelligence", "memory_save"),
    ("specs", "spec_validate"),
}

_COMMIT = re.compile(r"^[0-9a-f]{7,40}$")


def _request_model(entry: Dict[str, Any]) -> Type[ToolRequest]:
    tool = entry["tool"]
    if tool in _ACTION_TOOLS:
        return _ACTION_TOOLS[tool].request_models[entry["arguments"]["action"]]
    return _TOOLS[tool][1]


def _entry_id(entry: Dict[str, Any]) -> str:
    return f"{entry['tool']}:{entry['arguments']['action']}"


def test_fixture_has_payloads_for_known_tools():
    assert _PAYLOADS
    assert {e["tool"] for e in _PAYLOADS} <= set(_TOOLS) | set(_ACTION_TOOLS)


def test_fixture_holds_every_d06_payload():
    present = {(e["tool"], e["arguments"]["action"]) for e in _PAYLOADS}
    assert _D06 <= present


@pytest.mark.parametrize("entry", _PAYLOADS, ids=[_entry_id(e) for e in _PAYLOADS])
def test_each_payload_names_its_source_repository_and_commit(entry):
    assert isinstance(entry.get("repository"), str) and entry["repository"].strip()
    assert isinstance(entry.get("commit"), str) and _COMMIT.match(entry["commit"])
    assert isinstance(entry.get("path"), str) and entry["path"].strip()


@pytest.mark.parametrize("name", list(_TOOLS))
def test_team_scoped_tools_use_the_strict_path(name):
    tool_class, request_model = _TOOLS[name]
    assert tool_class.reject_unknown_fields is True
    assert request_model.model_config.get("extra") == "forbid"


@pytest.mark.parametrize("entry", _PAYLOADS, ids=[_entry_id(e) for e in _PAYLOADS])
def test_first_party_payload_is_accepted(entry):
    request_model = _request_model(entry)
    arguments = entry["arguments"]

    assert request_model.model_config.get("extra") == "forbid"
    assert unknown_fields_error(request_model, arguments, entry["tool"]) is None
    payload = request_model.model_validate(arguments)
    assert payload.action == arguments["action"]
