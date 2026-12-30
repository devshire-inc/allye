# SPDX-License-Identifier: Elastic-2.0
"""Tests for allye_mcp.application.presenters."""

from __future__ import annotations

from allye_mcp.application.presenters import bullet_list, key_value, text


class TestText:
    """Test text() presenter."""

    def test_wraps_string_in_content(self):
        result = text("hello")
        assert result == {"content": [{"type": "text", "text": "hello"}]}

    def test_empty_string(self):
        result = text("")
        assert result["content"][0]["text"] == ""

    def test_multiline_string(self):
        result = text("line1\nline2")
        assert "line1\nline2" in result["content"][0]["text"]


class TestBulletList:
    """Test bullet_list() presenter."""

    def test_formats_title_and_items(self):
        result = bullet_list("My List", ["a", "b", "c"])
        output = result["content"][0]["text"]
        assert output.startswith("My List\n")
        assert "- a" in output
        assert "- b" in output
        assert "- c" in output

    def test_empty_items(self):
        result = bullet_list("Title", [])
        output = result["content"][0]["text"]
        assert "Title" in output
        # Only title and empty line
        assert output == "Title\n"

    def test_single_item(self):
        result = bullet_list("Header", ["only"])
        output = result["content"][0]["text"]
        assert "- only" in output

    def test_items_are_prefixed_with_dash(self):
        result = bullet_list("T", ["x"])
        output = result["content"][0]["text"]
        lines = output.strip().split("\n")
        # Last line should be "- x"
        assert lines[-1] == "- x"


class TestKeyValue:
    """Test key_value() presenter."""

    def test_formats_title_and_pairs(self):
        result = key_value("Info", name="Alice", role="Admin")
        output = result["content"][0]["text"]
        assert output.startswith("Info\n")
        assert "name: Alice" in output
        assert "role: Admin" in output

    def test_empty_values(self):
        result = key_value("Empty")
        output = result["content"][0]["text"]
        assert output == "Empty\n"

    def test_single_pair(self):
        result = key_value("One", key="val")
        output = result["content"][0]["text"]
        assert "key: val" in output


# ---- ALY-16 [BR-10]: one team-line format, one helper ----

_TEAM_ID = "00000000-0000-4000-8000-000000000002"


class TestTeamLine:
    def test_mapping_renders_name_prefix_and_id(self):
        from allye_mcp.application.presenters import team_line

        team = {"id": _TEAM_ID, "name": "Development", "prefix": "TEMA"}
        assert team_line(team) == f"Team: Development [TEMA] ({_TEAM_ID})"

    def test_resolved_team_renders_the_same_line(self):
        from allye_mcp.application.presenters import team_line
        from allye_mcp.application.tool_base import ResolvedTeam

        team = ResolvedTeam(
            id=_TEAM_ID, name="Development", prefix="TEMA", source="default"
        )
        assert team_line(team) == f"Team: Development [TEMA] ({_TEAM_ID})"

    def test_no_team_or_missing_id_is_none(self):
        from allye_mcp.application.presenters import team_line

        assert team_line(None) is None
        assert team_line({}) is None
        assert team_line({"name": "Development", "prefix": "TEMA"}) is None
        assert team_line("not-a-team") is None

    def test_partial_team_keeps_what_is_known(self):
        from allye_mcp.application.presenters import team_line

        assert team_line({"id": "t-1", "name": "Platform"}) == "Team: Platform (t-1)"
        assert team_line({"id": "t-1"}) == "Team: t-1"


class TestWithTeamLine:
    def test_inserts_the_line_after_the_first_line(self):
        from allye_mcp.application.presenters import with_team_line

        team = {"id": _TEAM_ID, "name": "Development", "prefix": "TEMA"}
        body = with_team_line("Spec ALY-7 saved\nNext: x", team)
        assert body.splitlines() == [
            "Spec ALY-7 saved",
            f"Team: Development [TEMA] ({_TEAM_ID})",
            "Next: x",
        ]

    def test_single_line_body_and_no_team(self):
        from allye_mcp.application.presenters import with_team_line

        team = {"id": "t-1", "name": "D", "prefix": "D1"}
        assert with_team_line("Done", team) == "Done\nTeam: D [D1] (t-1)"
        assert with_team_line("Done", None) == "Done"

    def test_never_adds_a_second_identical_line(self):
        from allye_mcp.application.presenters import with_team_line

        team = {"id": "t-1", "name": "D", "prefix": "D1"}
        once = with_team_line("Done\nmore", team)
        # Retargeted (round 2): no text-based dedupe (content could spoof
        # it); a caller that names the line it rendered gets it replaced.
        line = "Team: D [D1] (t-1)"
        assert with_team_line(once, team, rendered=line) == once

    def test_with_team_wraps_a_tool_response(self):
        from allye_mcp.application.presenters import text, with_team

        team = {"id": "t-1", "name": "D", "prefix": "D1"}
        result = with_team(text("Done"), team)
        assert result["content"][0]["text"] == "Done\nTeam: D [D1] (t-1)"


class TestTeamPrefix:
    def test_prefix_then_name(self):
        from allye_mcp.application.presenters import team_prefix

        assert team_prefix({"id": "t", "name": "Dev", "prefix": "TEMA"}) == "TEMA"
        assert team_prefix({"id": "t", "name": "Dev"}) == "Dev"
        assert team_prefix(None) is None


# ---- ALY-16 round 1: one placement rule ([OPT-01]) and the landing team ----


class TestPlacementRule:
    def test_replaces_the_first_team_line_instead_of_adding_one(self):
        from allye_mcp.application.presenters import with_team_line

        team = {"id": "t-1", "name": "D", "prefix": "D1"}
        # Retargeted (round 2): only the line the formatter rendered for the
        # entity is replaced, never any other "Team:" line.
        body = "Header\n\nTitle\nTeam: t-1\nTeam: other\nmore"
        assert with_team_line(body, team, rendered="Team: t-1").splitlines() == [
            "Header",
            "",
            "Title",
            "Team: D [D1] (t-1)",
            "Team: other",
            "more",
        ]

    def test_rendered_only_below_the_content_marker_is_never_replaced(self):
        from allye_mcp.application.presenters import with_team_line

        team = {"id": "t-1", "name": "D", "prefix": "D1"}
        rendered = "Team: t-1"
        below = ["**Content:**", rendered, "Team: spoof", "tail"]
        body = "\n".join(["Doc saved", "Title", *below])

        lines = with_team_line(body, team, rendered=rendered).splitlines()

        assert lines[:3] == ["Doc saved", "Team: D [D1] (t-1)", "Title"]
        assert lines[3:] == below

    def test_no_team_leaves_the_body_alone(self):
        from allye_mcp.application.presenters import with_team_line

        assert with_team_line("H\nTeam: t-1", None) == "H\nTeam: t-1"


class TestLandingTeam:
    @staticmethod
    def _sent():
        from allye_mcp.application.tool_base import ResolvedTeam

        return ResolvedTeam(id="b", name="Beta", prefix="BET", source="default")

    def test_entity_team_wins_over_the_team_sent(self):
        from allye_mcp.application.presenters import landing_team, team_line

        assert team_line(landing_team({"team_id": "a"}, self._sent())) == "Team: a"
        entity = {"team": {"id": "a", "name": "Alpha", "prefix": "ALP"}}
        assert team_line(landing_team(entity, self._sent())) == (
            "Team: Alpha [ALP] (a)"
        )

    def test_same_team_keeps_the_full_label_of_the_team_sent(self):
        from allye_mcp.application.presenters import landing_team, team_line

        assert team_line(landing_team({"team_id": "b"}, self._sent())) == (
            "Team: Beta [BET] (b)"
        )

    def test_entity_without_team_uses_the_team_sent(self):
        from allye_mcp.application.presenters import landing_team

        assert landing_team({"id": "x"}, self._sent()) == self._sent()
        assert landing_team(None, self._sent()) == self._sent()

    def test_entity_not_team_scoped_has_no_landing_team(self):
        from allye_mcp.application.presenters import landing_team

        assert landing_team({"scope": "organization"}, self._sent()) is None
        assert landing_team({"scope": "personal", "team_id": "b"}, self._sent()) is None


def test_with_team_prefix_lives_with_team_prefix():
    from allye_mcp.application.presenters import with_team_prefix

    item = {"team": {"id": "t", "name": "Dev", "prefix": "TEMA"}}
    assert with_team_prefix("ALY-7", item, True) == "[TEMA] ALY-7"
    assert with_team_prefix("ALY-7", item, False) == "ALY-7"


# ---- ALY-16 round 2: never rewrite content; fill partial teams from cache ----


class TestContentIsNeverRewritten:
    _TEAM = {"id": "t-1", "name": "D", "prefix": "D1"}

    def test_a_content_team_line_is_kept_and_the_echo_inserted(self):
        from allye_mcp.application.presenters import with_team_line

        body = "Skill saved\n\n**Content:**\n# Deploy\nTeam: platform owns this\nStep 1"
        assert with_team_line(body, self._TEAM).splitlines() == [
            "Skill saved",
            "Team: D [D1] (t-1)",
            "",
            "**Content:**",
            "# Deploy",
            "Team: platform owns this",
            "Step 1",
        ]

    def test_only_the_rendered_entity_line_is_replaced(self):
        from allye_mcp.application.presenters import with_team_line

        body = "Header\n\nTitle\nTeam: t-1\n\nTeam: t-1 in content"
        out = with_team_line(body, self._TEAM, rendered="Team: t-1")
        assert out.splitlines() == [
            "Header",
            "",
            "Title",
            "Team: D [D1] (t-1)",
            "",
            "Team: t-1 in content",
        ]

    def test_rendered_line_absent_inserts_after_line_one(self):
        from allye_mcp.application.presenters import with_team_line

        out = with_team_line("H\nTeam: x", self._TEAM, rendered="Team: other")
        assert out.splitlines() == ["H", "Team: D [D1] (t-1)", "Team: x"]


class TestLandingTeamFromMemberships:
    _MEMBERS = [{"id": "a", "name": "Alpha", "prefix": "ALP"}]

    def test_partial_or_id_only_team_is_filled_from_memberships(self):
        from allye_mcp.application.presenters import landing_team, team_line

        for entity in ({"team": {"id": "a", "name": "Alpha"}}, {"team_id": "a"}):
            team = landing_team(entity, None, self._MEMBERS)
            assert team_line(team) == "Team: Alpha [ALP] (a)"

    def test_non_member_team_keeps_what_the_response_says(self):
        from allye_mcp.application.presenters import landing_team, team_line

        assert team_line(landing_team({"team_id": "z"}, None, self._MEMBERS)) == (
            "Team: z"
        )
