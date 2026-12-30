"""``specs`` request models: 19 branches, approval rule, update guards."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from allye_mcp.application.tools.specs_models import (
    SPEC_REQUEST_MODELS,
    SpecApproveRequest,
    SpecListRequest,
    SpecUpdateRequest,
    SpecValidateRequest,
)

EXPECTED = [
    "spec_list",
    "spec_get",
    "spec_context",
    "spec_create",
    "spec_validate",
    "spec_update",
    "spec_submit",
    "spec_back_to_draft",
    "spec_approve",
    "spec_remove_approval",
    "spec_cancel",
    "spec_reopen",
    "spec_versions",
    "spec_diff",
    "spec_anchors",
    "spec_coverage",
    "spec_dependency_add",
    "spec_dependency_remove",
    "spec_stale",
]


def test_nineteen_models():
    assert list(SPEC_REQUEST_MODELS) == EXPECTED


@pytest.mark.parametrize("value", [None, False, "yes"])
def test_approve_requires_explicit_user_request(value):
    args = {"action": "spec_approve", "spec": "ALY-7"}
    if value is not None:
        args["user_requested"] = value
    with pytest.raises(ValidationError) as caught:
        SpecApproveRequest.model_validate(args)
    assert "user_requested" in str(caught.value)


def test_approve_rule_message():
    with pytest.raises(ValidationError, match="ONLY when the user explicitly asked"):
        SpecApproveRequest.model_validate({"action": "spec_approve", "spec": "ALY-7"})


def test_approve_schema_marks_user_requested_required_const_true():
    schema = SpecApproveRequest.model_json_schema()
    assert "user_requested" in schema["required"]
    assert schema["properties"]["user_requested"]["const"] is True


def test_approve_ok():
    req = SpecApproveRequest.model_validate(
        {"action": "spec_approve", "spec": "ALY-7", "user_requested": True}
    )
    assert req.user_requested is True


def test_update_requires_a_field_and_exclusive_epic_options():
    with pytest.raises(ValidationError, match="spec_update requires at least one of"):
        SpecUpdateRequest.model_validate({"action": "spec_update", "spec": "ALY-7"})
    with pytest.raises(ValidationError, match="not both"):
        SpecUpdateRequest.model_validate(
            {
                "action": "spec_update",
                "spec": "ALY-7",
                "epic": "ALY-3",
                "detach_epic": True,
            }
        )


def test_update_has_no_status_field():
    with pytest.raises(ValidationError):
        SpecUpdateRequest.model_validate(
            {"action": "spec_update", "spec": "ALY-7", "status": "done"}
        )


@pytest.mark.parametrize(
    "value,expected", [("none", "none"), ("NONE", "none"), ("aly-3", "ALY-3")]
)
def test_spec_list_epic_accepts_none(value, expected):
    req = SpecListRequest.model_validate(
        {"action": "spec_list", "project": "ALY", "epic": value}
    )
    assert req.epic == expected


def test_spec_list_epic_rejects_task_key():
    with pytest.raises(ValidationError, match="epic expects an epic key"):
        SpecListRequest.model_validate(
            {"action": "spec_list", "project": "ALY", "epic": "ALY-3.1"}
        )


def _validate(**extra):
    return SpecValidateRequest.model_validate(
        {"action": "spec_validate", "project": "ALY", "content": "", **extra}
    )


def test_validate_task_items_drop_extra_plan_fields():
    req = _validate(
        tasks=[
            {
                "temp_id": "t1",
                "title": "Do it",
                "refs": ["AC-01"],
                "files": ["a.py"],
                "verify": "pytest",
                "notes": "n",
                "depends_on_temp_ids": ["t0"],
            }
        ]
    )
    assert req.tasks is not None
    assert req.tasks[0].model_dump() == {
        "temp_id": "t1",
        "title": "Do it",
        "refs": ["AC-01"],
    }


def test_validate_task_temp_id_and_refs_are_optional():
    req = _validate(tasks=[{"title": "Do it"}])
    assert req.tasks is not None
    assert req.tasks[0].model_dump() == {"temp_id": None, "title": "Do it", "refs": []}


def test_validate_accepts_fifty_tasks_and_rejects_fifty_one():
    assert len(_validate(tasks=[{"title": f"T{i}"} for i in range(50)]).tasks) == 50
    with pytest.raises(ValidationError):
        _validate(tasks=[{"title": f"T{i}"} for i in range(51)])


def test_validate_rejects_malformed_task_ref():
    with pytest.raises(ValidationError, match="invalid anchor"):
        _validate(tasks=[{"title": "T", "refs": ["AC-1"]}])


def test_validate_rejects_unknown_top_level_field():
    with pytest.raises(ValidationError):
        _validate(priority="high")


def test_validate_requires_content_and_project():
    with pytest.raises(ValidationError):
        SpecValidateRequest.model_validate(
            {"action": "spec_validate", "project": "ALY"}
        )
    with pytest.raises(ValidationError):
        SpecValidateRequest.model_validate({"action": "spec_validate", "content": ""})


def test_validate_task_item_schema_allows_extra_keys():
    schema = SpecValidateRequest.model_json_schema()
    item = schema["$defs"]["SpecValidateTaskInput"]
    assert item.get("additionalProperties") is not False


def test_validate_is_registered():
    assert SPEC_REQUEST_MODELS["spec_validate"] is SpecValidateRequest


def test_validate_rejects_empty_temp_id():
    with pytest.raises(ValidationError):
        _validate(tasks=[{"temp_id": "", "title": "T"}])
