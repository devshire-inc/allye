"""Reference validation for Projects requests (key or UUID per entity)."""

from __future__ import annotations

from typing import List, Literal, Optional

import pytest
from pydantic import ValidationError

from allye_mcp.application.tools._projects_types import (
    AnchorRef,
    EpicRef,
    ProjectRef,
    ProjectsRequestBase,
    SpecRef,
    TaskRef,
    is_uuid,
    require_any_field,
)

UUID = "123e4567-e89b-12d3-a456-426614174000"


class Refs(ProjectsRequestBase):
    action: Literal["x"] = "x"
    project: Optional[ProjectRef] = None
    epic: Optional[EpicRef] = None
    spec: Optional[SpecRef] = None
    task: Optional[TaskRef] = None
    refs: Optional[List[AnchorRef]] = None


@pytest.mark.parametrize(
    "field,value",
    [
        ("project", "ALY"),
        ("project", "A1"),
        ("project", UUID),
        ("epic", "ALY-3"),
        ("spec", "ALY-7"),
        ("spec", UUID),
        ("task", "ALY-7.3"),
    ],
)
def test_accepts_keys_and_uuids(field, value):
    assert getattr(Refs(**{field: value}), field) == value


def test_keys_are_upper_cased():
    assert Refs(spec="aly-7").spec == "ALY-7"
    assert Refs(project=" aly ").project == "ALY"


def test_task_key_in_spec_field_has_a_clear_message():
    with pytest.raises(ValidationError) as caught:
        Refs(spec="ALY-7.3")
    message = str(caught.value)
    assert "spec expects a spec key like ALY-7 or a UUID" in message
    assert "a task key (tasks tool)" in message


def test_spec_key_in_task_field_is_rejected():
    with pytest.raises(ValidationError, match="'ALY-7' is an epic/spec key"):
        Refs(task="ALY-7")


def test_project_rejects_long_or_lowercase_garbage():
    with pytest.raises(ValidationError, match="not a valid key or UUID"):
        Refs(project="TOOLONGKEY12")


def test_anchor_refs():
    assert Refs(refs=["ac-03", "BR-01", "NFR-10", "Q-01", "D-02"]).refs == [
        "AC-03",
        "BR-01",
        "NFR-10",
        "Q-01",
        "D-02",
    ]
    with pytest.raises(ValidationError, match="invalid anchor 'AC-3'"):
        Refs(refs=["AC-3"])
    with pytest.raises(ValidationError, match="invalid anchor 'XX-01'"):
        Refs(refs=["XX-01"])


def test_extra_fields_are_forbidden_and_team_is_uuid():
    with pytest.raises(ValidationError):
        Refs(status_set="done")
    with pytest.raises(ValidationError):
        Refs(team_id="not-a-uuid")


def test_is_uuid():
    assert is_uuid(UUID)
    assert not is_uuid("ALY-7")
    assert not is_uuid(None)


def test_require_any_field():
    model = Refs()
    with pytest.raises(ValueError, match="x requires at least one of: spec, task"):
        require_any_field(model, ["spec", "task"], "x")
    require_any_field(Refs(task="ALY-1.1"), ["spec", "task"], "x")
