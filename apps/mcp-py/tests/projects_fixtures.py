"""Helpers to load Projects API contract fixtures (allye-api plan §6).

``tests/fixtures/projects/*.json`` hold the ``data`` payloads exactly as the
API contract defines them. ``envelope`` wraps them the way
``AllyeApiClient._request`` returns them (``body.data``), so services and
tools are exercised against the real response shape.
"""

from __future__ import annotations

import copy
import json
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Optional

from allye_mcp.infrastructure.allye_api.client import AllyeApiError

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "projects"


@lru_cache(maxsize=None)
def _read(name: str) -> str:
    return (FIXTURES / f"{name}.json").read_text()


def load(name: str) -> Any:
    """Return a fresh copy of a fixture payload."""
    return copy.deepcopy(json.loads(_read(name)))


def envelope(data: Any, *, total: Optional[int] = None) -> Dict[str, Any]:
    """Wrap ``data`` like ``AllyeApiClient`` returns it (``body.data``)."""
    result: Dict[str, Any] = {"statusCode": 200, "message": "OK", "data": data}
    if isinstance(data, list):
        result["pagination"] = {
            "limit": 50,
            "offset": 0,
            "total": len(data) if total is None else total,
        }
    return result


def fixture(name: str, *, total: Optional[int] = None) -> Dict[str, Any]:
    return envelope(load(name), total=total)


def api_error(
    code: str,
    message: str = "Request failed.",
    *,
    status: int = 409,
    details: Optional[Dict[str, Any]] = None,
) -> AllyeApiError:
    return AllyeApiError(
        f"HTTP {status} calling /api/x: {message}",
        status_code=status,
        code=code,
        api_message=message,
        details=details,
    )


def fixture_error(name: str) -> AllyeApiError:
    """Build the ``AllyeApiError`` the client raises for an error fixture."""
    raw = load(name)
    body = raw["body"]["error"]["message"]
    return api_error(
        body["code"],
        body["message"],
        status=raw["status"],
        details=body.get("details"),
    )
