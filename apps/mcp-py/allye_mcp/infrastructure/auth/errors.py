# SPDX-License-Identifier: Elastic-2.0
"""Authentication boundary failures that must escape the MCP tool envelope."""

from __future__ import annotations


class McpHttpError(RuntimeError):
    """An authentication or authorization failure with an external HTTP status."""

    _ALLOWED_STATUS_CODES = frozenset({401, 403, 503})

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        required_scope: str | None = None,
        *,
        request_id: str | None = None,
        cause: str | None = None,
        reached_api: bool | None = None,
        api_code: str | None = None,
    ) -> None:
        if status_code not in self._ALLOWED_STATUS_CODES:
            raise ValueError("McpHttpError status_code must be 401, 403, or 503")
        if not code:
            raise ValueError("McpHttpError code must not be empty")
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.required_scope = required_scope
        # Diagnostics (ALY-25). ``request_id`` is mutable: an outer layer fills it
        # only when None. ``reached_api`` is False only for pre-send causes; None
        # means unknown, so nobody may claim the request was not processed.
        self.request_id = request_id
        self.cause = cause
        self.reached_api = reached_api
        # The error code the API body carried, when this error mirrors one
        # (ALY-45): a 403 synthesized from an unknown or missing code has the
        # API's own code here, not ``code``.
        self.api_code = api_code

    @property
    def retryable(self) -> bool:
        return self.status_code == 503
