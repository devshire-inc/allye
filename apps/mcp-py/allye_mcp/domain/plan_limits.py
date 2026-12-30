# SPDX-License-Identifier: Elastic-2.0
"""The one explanation of a plan limit refusal, for every tool (ALY-344)."""

from __future__ import annotations

from typing import Optional

PLAN_LIMIT_CODE = "PLAN_LIMIT_REACHED"

_NO_SENTENCE = "A plan limit was reached."
_ADVICE = (
    "Nothing was saved. Do not retry: tell the person that a plan limit was "
    "reached. Existing items can still be read and updated."
)


def explain_plan_limit(api_message: Optional[str]) -> str:
    """The API's sentence (shown as it is) followed by what to do."""
    sentence = (api_message or "").strip() or _NO_SENTENCE
    return f"Error ({PLAN_LIMIT_CODE}): {sentence} {_ADVICE}"
