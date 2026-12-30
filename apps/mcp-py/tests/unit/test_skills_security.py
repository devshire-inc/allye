from allye_mcp.application.formatters.skill import _format_skill_distribution


def test_full_api_eligibility_envelope_is_rendered_without_reclassification():
    payload = {
        "status": "blocked",
        "release_id": "release-1",
        "canonical_hash": "a" * 64,
        "eligible": False,
        "integrity_status": "risk_blocked",
        "reason_codes": ["RISK_FINDING_BLOCKED"],
        "findings": [
            {
                "code": "STATIC_SCRIPT",
                "severity": "high",
                "evidence": {"path": "scripts/x.sh", "detector": "static"},
                "blocking": True,
            }
        ],
    }
    rendered = _format_skill_distribution(payload)
    assert "Eligibility: False" in rendered
    assert "Eligibility release: release-1" in rendered
    assert "Eligibility canonical hash: " + "a" * 64 in rendered
    assert "Integrity status: risk_blocked" in rendered
    assert "Eligibility reason: RISK_FINDING_BLOCKED" in rendered


def test_formatter_does_not_expose_finding_evidence_sentinel():
    secret = "token-super-secret"
    rendered = _format_skill_distribution(
        {
            "status": "blocked",
            "release_id": "release-1",
            "canonical_hash": "a" * 64,
            "eligible": False,
            "integrity_status": "risk_blocked",
            "reason_codes": ["RISK_FINDING_BLOCKED"],
            "findings": [
                {
                    "code": "STATIC_SCRIPT",
                    "severity": "high",
                    "evidence": {"path": "scripts/x.sh", "detector": secret},
                    "blocking": True,
                }
            ],
            "diagnostic": "blocked",
        }
    )
    assert secret not in rendered
    assert "scripts/x.sh" not in rendered
