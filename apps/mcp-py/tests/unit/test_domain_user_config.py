# SPDX-License-Identifier: Elastic-2.0
"""The retired user-config documents leave only a deprecation warning."""

from allye_mcp.domain import user_config


def test_deprecation_warning_text_is_the_contract():
    assert user_config.DEPRECATION_WARNING == (
        "user_config and include_user_docs are deprecated and return no data; "
        "update the Allye plugin; use memory_preferences for preferences."
    )
