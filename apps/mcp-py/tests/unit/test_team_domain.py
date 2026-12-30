import pytest

from allye_mcp.domain.team import match_team_by_name

SAMPLE_TEAMS = [
    {"id": "aaa-111", "name": "Development", "prefix": "DVPT"},
    {"id": "bbb-222", "name": "Marketing", "prefix": "MKTG"},
    {"id": "ccc-333", "name": "Dev Operations", "prefix": "DVOP"},
]


class TestMatchTeamByName:
    def test_exact_match_case_insensitive(self):
        result = match_team_by_name("development", SAMPLE_TEAMS)
        assert result == {"id": "aaa-111", "name": "Development", "prefix": "DVPT"}

    def test_exact_match_mixed_case(self):
        result = match_team_by_name("MARKETING", SAMPLE_TEAMS)
        assert result == {"id": "bbb-222", "name": "Marketing", "prefix": "MKTG"}

    def test_partial_name_is_not_selected_and_suggests(self):
        with pytest.raises(ValueError) as raised:
            match_team_by_name("market", SAMPLE_TEAMS)
        message = str(raised.value)
        assert "Did you mean" in message
        suggestions = message.split("Did you mean")[1].split("All teams")[0]
        assert "Marketing [MKTG]: bbb-222" in suggestions
        assert "Development" not in suggestions

    def test_prefix_match(self):
        result = match_team_by_name("DVPT", SAMPLE_TEAMS)
        assert result == {"id": "aaa-111", "name": "Development", "prefix": "DVPT"}

    def test_prefix_match_case_insensitive(self):
        result = match_team_by_name("mktg", SAMPLE_TEAMS)
        assert result == {"id": "bbb-222", "name": "Marketing", "prefix": "MKTG"}

    def test_name_starts_with_is_not_selected(self):
        # "Dev" must not select Development by name prefix.
        with pytest.raises(ValueError) as raised:
            match_team_by_name("Dev", SAMPLE_TEAMS)
        message = str(raised.value)
        suggestions = message.split("Did you mean")[1].split("All teams")[0]
        assert "Development [DVPT]" in suggestions
        assert "Dev Operations [DVOP]" in suggestions
        assert "Marketing" not in suggestions

    def test_no_match_lists_all_teams_and_next_action(self):
        with pytest.raises(ValueError) as raised:
            match_team_by_name("Finance", SAMPLE_TEAMS)
        message = str(raised.value)
        assert "No team matches 'Finance' exactly" in message
        assert "Did you mean" not in message
        all_teams = message.split("All teams")[1]
        for team in SAMPLE_TEAMS:
            assert f"{team['name']} [{team['prefix']}]: {team['id']}" in all_teams
        assert "exact team name, prefix or id" in message

    def test_substring_mo_does_not_select_demo_but_suggests_it(self):
        teams = [
            {"id": "t-dev", "name": "Development", "prefix": "TEMA"},
            {"id": "t-shop", "name": "ShopApp", "prefix": "SHOP"},
            {"id": "t-demo", "name": "DEMO", "prefix": "DEMO"},
        ]
        with pytest.raises(ValueError) as raised:
            match_team_by_name("mo", teams)
        suggestions = str(raised.value).split("Did you mean")[1].split("All teams")[0]
        assert "DEMO [DEMO]: t-demo" in suggestions
        assert "ShopApp" not in suggestions

    def test_suggestion_by_prefix_start(self):
        with pytest.raises(ValueError) as raised:
            match_team_by_name("mk", SAMPLE_TEAMS)
        suggestions = str(raised.value).split("Did you mean")[1].split("All teams")[0]
        assert "Marketing [MKTG]" in suggestions

    def test_exact_name_is_trimmed(self):
        result = match_team_by_name("  marketing  ", SAMPLE_TEAMS)
        assert result["id"] == "bbb-222"

    def test_duplicate_exact_name_selects_neither(self):
        teams = [
            {"id": "aaa-111", "name": "Platform", "prefix": "PLA"},
            {"id": "bbb-222", "name": "platform", "prefix": "PLB"},
        ]
        with pytest.raises(ValueError) as raised:
            match_team_by_name("Platform", teams)
        message = str(raised.value)
        assert "Platform [PLA]: aaa-111" in message
        assert "platform [PLB]: bbb-222" in message
        assert "prefix or id" in message

    def test_duplicate_exact_prefix_selects_neither(self):
        teams = [
            {"id": "aaa-111", "name": "Alpha", "prefix": "DUP"},
            {"id": "bbb-222", "name": "Beta", "prefix": "dup"},
        ]
        with pytest.raises(ValueError) as raised:
            match_team_by_name("Dup", teams)
        message = str(raised.value)
        assert message.startswith("Ambiguous")
        assert "Alpha [DUP]: aaa-111" in message
        assert "Beta [dup]: bbb-222" in message
        assert "Next: retry with the team name or id" in message

    def test_whitespace_query_is_rejected_as_missing(self):
        with pytest.raises(ValueError) as raised:
            match_team_by_name("   ", SAMPLE_TEAMS)
        assert "No team matches" not in str(raised.value)
        assert "Missing team query" in str(raised.value)

    def test_query_is_rendered_as_truncated_repr(self):
        query = "a\n" + "q" * 100
        with pytest.raises(ValueError) as raised:
            match_team_by_name(query, SAMPLE_TEAMS)
        message = str(raised.value)
        assert repr(query)[:64] in message
        assert repr(query)[:65] not in message

    def test_duplicate_name_still_selectable_by_prefix(self):
        teams = [
            {"id": "aaa-111", "name": "Platform", "prefix": "PLA"},
            {"id": "bbb-222", "name": "Platform", "prefix": "PLB"},
        ]
        assert match_team_by_name("plb", teams)["id"] == "bbb-222"

    def test_no_match_raises(self):
        try:
            _ = match_team_by_name("Finance", SAMPLE_TEAMS)
            assert False, "Should have raised ValueError"
        except ValueError as e:
            assert "no team" in str(e).lower() or "not found" in str(e).lower()
            assert "Development" in str(e)
            assert "Marketing" in str(e)

    def test_uuid_passthrough(self):
        result = match_team_by_name("bbb-222", SAMPLE_TEAMS)
        assert result == {"id": "bbb-222", "name": "Marketing", "prefix": "MKTG"}

    def test_uuid_not_found_raises(self):
        try:
            _ = match_team_by_name("zzz-999", SAMPLE_TEAMS)
            assert False, "Should have raised ValueError"
        except ValueError as e:
            assert "not found" in str(e).lower() or "no team" in str(e).lower()

    def test_empty_teams_raises(self):
        try:
            _ = match_team_by_name("anything", [])
            assert False, "Should have raised ValueError"
        except ValueError as e:
            assert "no teams" in str(e).lower()

    def test_exact_match_takes_priority_over_partial(self):
        teams = [
            {"id": "aaa-111", "name": "Dev", "prefix": "DEV"},
            {"id": "bbb-222", "name": "Development", "prefix": "DVPT"},
        ]
        result = match_team_by_name("Dev", teams)
        assert result == {"id": "aaa-111", "name": "Dev", "prefix": "DEV"}

    def test_development_requires_exact_name(self):
        teams = [{"id": "bbb-222", "name": "Development", "prefix": "DVPT"}]
        with pytest.raises(ValueError):
            match_team_by_name("Dev", teams)
