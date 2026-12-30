from pathlib import Path


def test_distribution_aggregation_is_api_owned_and_has_no_mcp_helper():
    domain_source = (
        Path(__file__).resolve().parents[2] / "allye_mcp" / "domain" / "skills.py"
    ).read_text()

    assert "derive_multi_runtime_distribution" not in domain_source
