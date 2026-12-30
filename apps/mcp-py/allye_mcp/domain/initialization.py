# SPDX-License-Identifier: Elastic-2.0
"""Domain helpers for initialization operations."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.auth.errors import McpHttpError


@dataclass(slots=True)
class InitializationData:
    profile: Optional[Dict[str, Any]]
    my_open_tasks: List[Dict[str, Any]]
    my_specs_in_review: List[Dict[str, Any]]
    # The API default team ([D-02]); None when unset or unreadable.
    default_team: Optional[Dict[str, Any]] = None


class InitializationService:
    """Fetch and format initialization data from the Allye API."""

    def __init__(self, api_client: AllyeApiClient, logger):
        self._api = api_client
        self._logger = logger

    async def gather_data(self) -> InitializationData:
        profile = await self._safe_call(self._api.get_profile)
        # One default-team read per initialize ([BR-09], [NFR-01]).
        default_team = await self._safe_call(self._api.get_default_team)

        # Proactive context: my open tasks and the specs I own awaiting review
        tasks_response = await self._safe_call(
            self._api.list_tasks,
            mine=True,
            include_done=False,
            include_cancelled=False,
            limit=10,
        )
        my_open_tasks = self._extract_items(tasks_response, "tasks")

        my_specs_in_review: List[Dict[str, Any]] = []
        user_id = self._user_id(profile)
        if user_id:
            specs_response = await self._safe_call(
                self._api.list_specs,
                owner_id=user_id,
                status="in_review",
                limit=10,
            )
            my_specs_in_review = self._extract_items(specs_response, "specs")

        return InitializationData(
            profile=profile,
            my_open_tasks=my_open_tasks,
            my_specs_in_review=my_specs_in_review,
            default_team=(
                default_team
                if isinstance(default_team, dict) and default_team.get("id")
                else None
            ),
        )

    async def _safe_call(self, func, *args, **kwargs):
        try:
            from allye_mcp.domain._service_base import run_in_context

            return await run_in_context(func, *args, **kwargs)
        except McpHttpError:
            raise
        except Exception as exc:  # pragma: no cover - defensive logging path
            self._logger.warning("Initialization API call failed: %s", exc)
            return None

    @staticmethod
    def _user_id(profile: Any) -> Optional[str]:
        if not isinstance(profile, dict):
            return None
        user = profile.get("user")
        if isinstance(user, dict) and user.get("id"):
            return str(user["id"])
        return None

    @staticmethod
    def _extract_items(payload: Any, key: str) -> List[Dict[str, Any]]:
        if payload is None:
            return []
        if isinstance(payload, list):
            return [item for item in payload if isinstance(item, dict)]
        if isinstance(payload, dict):
            value = payload.get(key) or payload.get("data")
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
        return []
