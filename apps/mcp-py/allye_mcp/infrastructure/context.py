# SPDX-License-Identifier: Elastic-2.0
"""Shared context dependency injected into tools."""

from __future__ import annotations

from logging import Logger
from typing import Any

from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.request_context import (
    get_request_principal,
    get_request_user_teams,
    set_request_user_teams,
)


class AppContext:
    """Runtime dependencies shared by tools.

    There is no session team ([BR-01]): the team is resolved per call
    (``tool_base.resolve_team_id``). ``user_teams`` is the membership cache:
    per grant over HTTP, instance-local in STDIO.
    """

    def __init__(
        self,
        settings: Settings,
        logger: Logger,
        api_client: AllyeApiClient,
        user_teams: list[dict[str, Any]] | None = None,
    ) -> None:
        self.settings = settings
        self.logger = logger
        self.api_client = api_client
        self._user_teams = user_teams if user_teams is not None else []

    # -- user_teams ----------------------------------------------------
    @property
    def user_teams(self) -> list[dict[str, Any]]:
        if get_request_principal() is not None:
            return get_request_user_teams()
        return self._user_teams

    @user_teams.setter
    def user_teams(self, value: list[dict[str, Any]]) -> None:
        if get_request_principal() is not None:
            set_request_user_teams(value)
        else:
            self._user_teams = value
