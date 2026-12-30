from allye_mcp.application.formatters.skill import _format_internal_skill


def test_formats_api_authoritative_release_metadata_without_marketplace_fallback():
    rendered = _format_internal_skill(
        {
            "id": "skill-1",
            "name": "Provenance",
            "scope": "team",
            "release": {
                "release_id": "revision-1",
                "version": "1.2.3",
                "canonical_hash": "a" * 64,
                "origin": {
                    "url": "https://example.test/skill",
                    "repository": "org/repo",
                    "path": "SKILL.md",
                    "commit": "abc",
                    "author": "Ada",
                },
                "license": "MIT",
                "compatibility": {"agents": ["pi"]},
                "container": {"type": "team", "id": "team-1"},
            },
        }
    )

    assert "Canonical package hash: " + "a" * 64 in rendered
    assert "Package origin:" in rendered
    assert "License: MIT" in rendered
    assert "Release compatibility:" in rendered
    assert "Marketplace" not in rendered
    assert "Rule" not in rendered


def test_formats_explicitly_absent_optional_package_metadata():
    rendered = _format_internal_skill(
        {
            "id": "skill-1",
            "name": "Absent",
            "scope": "personal",
            "release": {
                "release_id": "revision-1",
                "canonical_hash": "a" * 64,
                "origin": None,
                "license": None,
                "compatibility": None,
            },
        }
    )

    assert "Package origin: explicitly absent" in rendered
    assert "License: explicitly absent" in rendered
    assert "Release compatibility: explicitly absent" in rendered
    assert "artifact unavailable" not in rendered


def test_skill_get_formats_an_unavailable_artifact_as_a_group_not_explicit_absence():
    rendered = _format_internal_skill(
        {
            "id": "skill-1",
            "name": "Unavailable",
            "scope": "personal",
            "release": {
                "release_id": "revision-1",
                "canonical_hash": None,
                "origin": None,
                "license": None,
                "compatibility": None,
            },
        }
    )

    assert rendered.count("artifact unavailable") == 4
    assert "explicitly absent" not in rendered
