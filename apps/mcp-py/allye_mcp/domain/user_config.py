# SPDX-License-Identifier: Elastic-2.0
"""Deprecation stub for the retired user configuration documents.

``user_config`` and ``initialize(include_user_docs)`` stay callable for old
clients ([BR-03]); they make no API call and return no data.
"""

from __future__ import annotations

DEPRECATION_WARNING = (
    "user_config and include_user_docs are deprecated and return no data; "
    "update the Allye plugin; use memory_preferences for preferences."
)
