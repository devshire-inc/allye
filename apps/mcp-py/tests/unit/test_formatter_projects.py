"""Project/app/overview/epic formatters against contract fixtures."""

from __future__ import annotations

import json
import re

from allye_mcp.application.formatters import (
    format_app_line,
    format_epic_detail,
    format_epic_line,
    format_overview,
    format_project_detail,
    format_project_line,
)
from allye_mcp.application.formatters.projects import format_resolve
from tests.projects_fixtures import load


def _no_placeholders(text: str) -> None:
    assert "None" not in text
    assert "N/A" not in text


def test_project_line_and_detail():
    summary = load("project_list")[0]
    # Retargeted (ALY-16 AC-05): list lines are labelled with the team.
    assert format_project_line(summary) == (
        "ALY  Allye Platform [active] · team Development · specs 12 (58% done)"
    )
    labelled = {**summary, "team": {"id": "t", "name": "Dev", "prefix": "TEMA"}}
    assert " · team TEMA · " in format_project_line(labelled)
    unlabelled = {k: v for k, v in summary.items() if k != "team"}
    assert " · team " not in format_project_line(unlabelled)
    line = format_project_line(load("project"))
    assert line.endswith("apps: allye-api, allye-app")
    detail = format_project_detail(load("project"))
    assert detail.splitlines()[0] == "ALY Allye Platform [active]"
    assert "team: Development" in detail
    assert "specs: 7/12 done (58%)" in detail
    assert "tasks: 25/40 done" in detail
    assert "  allye-api · github.com/allye/allye-api · develop" in detail
    assert "  allye-legacy [archived]" in detail
    assert detail.endswith("Next: specs.spec_list project=ALY")
    _no_placeholders(detail)


def test_app_line_omits_missing_fields():
    apps = load("apps")
    assert (
        format_app_line(apps[1]) == "allye-app · github.com/allye/allye-app · develop"
    )
    assert format_app_line(apps[2]) == "allye-legacy [archived]"


def test_overview():
    text = format_overview("ALY", load("overview"))
    lines = text.splitlines()
    assert lines[1] == (
        "specs 7/11 done (64%) · cancelled 1 · tasks 25/38 done · velocity 1.5/wk"
        " · avg approved→done 6.2d"
    )
    assert "specs 12" not in text  # specs_total counts cancelled specs
    assert (
        "specs: draft 1 · in_review 1 · approved 1 · in_progress 1 · done 7 · "
        "cancelled 1" in text
    )
    assert "  ALY-3 Results pipeline [in_progress] 3/5" in text
    _no_placeholders(text)


def test_overview_without_cancelled_specs_omits_the_count():
    overview = load("overview")
    overview.update(specs_cancelled=0, specs_count=12)
    line = format_overview("ALY", overview).splitlines()[1]
    assert line.startswith("specs 7/12 done (64%) · tasks 25/38 done")


def test_overview_falls_back_to_specs_total_on_older_api():
    overview = load("overview")
    for key in ("specs_count", "specs_cancelled", "specs_done"):
        overview.pop(key)
    overview.pop("tasks_total")
    line = format_overview("ALY", overview).splitlines()[1]
    assert line.startswith("specs 12 · done 64% · velocity 1.5/wk")


def test_overview_without_avg():
    overview = load("overview")
    overview["avg_approved_to_done_days"] = None
    assert "avg" not in format_overview("ALY", overview)


def test_epic_line_and_detail():
    assert (
        format_epic_line(load("epic_list")[0])
        == "ALY-3  Results pipeline [in_progress] 3/5 specs done"
    )
    detail = format_epic_detail(load("epic"))
    assert detail.splitlines()[0] == "ALY-3 Results pipeline [in_progress]"
    assert "progress: 3/5 specs done (60%)" in detail
    assert "Goal: reprocess results." in detail
    assert (
        "  ALY-7 [approved] functional · Placement projections reprocessing" in detail
    )
    assert detail.endswith("Next: specs.spec_create epic=ALY-3")
    without = format_epic_detail(load("epic"), include_description=False)
    assert "Goal" not in without
    _no_placeholders(detail)


# ALY-16.3 (AC-09, D-01): project_resolve renders text plus one ```json block
# holding exactly the D-01 fields.
TEAM_DEV = {"id": "t-1", "name": "Development", "prefix": "TEMA"}
PROJECT_ALY = {"id": "p-1", "key": "ALY", "name": "Allye Platform"}
APP_API = {
    "id": "a-1",
    "name": "allye-api",
    "repository_url": "https://github.com/allye/allye-api",
    "default_branch": "develop",
}


def _resolution(status, match=None, candidates=()):
    return {
        "repository_url": "github.com/allye/allye-api",
        "status": status,
        "match": match,
        "candidates": list(candidates),
    }


def _json_blocks(text):
    return [json.loads(b) for b in re.findall(r"```json\n(.*?)\n```", text, re.S)]


def test_resolve_resolved_with_app():
    data = _resolution(
        "resolved", {"project": PROJECT_ALY, "app": APP_API, "team": TEAM_DEV}
    )
    text = format_resolve({**data, "extra": "ignored"})
    lines = text.splitlines()
    assert lines[0] == "Repository github.com/allye/allye-api: resolved"
    assert "project: ALY Allye Platform (p-1)" in lines
    assert (
        "app: allye-api (a-1) · https://github.com/allye/allye-api · develop" in lines
    )
    assert "team: Development [TEMA] (t-1)" in lines
    assert not [line for line in lines if line.startswith("Team:")]
    assert _json_blocks(text) == [data]
    _no_placeholders(text.split("```json")[0])


def test_resolve_resolved_without_single_app():
    data = _resolution(
        "resolved", {"project": PROJECT_ALY, "app": None, "team": TEAM_DEV}
    )
    text = format_resolve(data)
    assert "app: no single app (several apps of ALY share this URL)" in text
    assert _json_blocks(text) == [data]


def test_resolve_ambiguous_lists_candidates_and_asks_to_choose():
    other = {"id": "p-2", "key": "WEB", "name": "Web"}
    shop = {"id": "t-2", "name": "ShopApp", "prefix": "SHOP"}
    data = _resolution(
        "ambiguous",
        None,
        [
            {"project": PROJECT_ALY, "app": APP_API, "team": TEAM_DEV},
            {"project": other, "app": None, "team": shop},
        ],
    )
    text = format_resolve(data)
    lines = text.splitlines()
    assert lines[0] == "Repository github.com/allye/allye-api: ambiguous"
    assert "  1. ALY Allye Platform · app allye-api · team Development [TEMA]" in lines
    assert "  2. WEB Web · no single app · team ShopApp [SHOP]" in lines
    assert any(line.startswith("Next: ask the user which project") for line in lines)
    assert _json_blocks(text) == [data]


def test_resolve_not_found_suggests_next_steps():
    data = _resolution("not_found")
    text = format_resolve(data)
    assert text.splitlines()[0] == "Repository github.com/allye/allye-api: not_found"
    assert "projects.app_update" in text
    assert "repository_url=" in text
    assert ".allye/project.json" in text
    assert _json_blocks(text) == [data]
