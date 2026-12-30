# SPDX-License-Identifier: Elastic-2.0
"""OAuth client credentials grant for MCP server → allye-api calls."""

from __future__ import annotations

import logging
import math
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional
from urllib.parse import quote_plus, urlsplit

import requests

from allye_mcp.infrastructure import observability as obs
from allye_mcp.infrastructure.auth.errors import McpHttpError


@dataclass
class OAuthClientCredentials:
    """Obtain and cache only the MCP server's internal service bearer."""

    token_url: str
    client_id: str
    client_secret: str = field(repr=False)
    resource: str
    scope: str = "mcp:delegate"
    _cached_token: Optional[str] = field(default=None, init=False, repr=False)
    _token_expires_at: float = field(default=0.0, init=False, repr=False)
    _logger: logging.Logger = field(init=False, repr=False)
    _lock: threading.Lock = field(
        default_factory=threading.Lock, init=False, repr=False
    )

    def __post_init__(self) -> None:
        self.token_url = self.token_url.strip()
        self.resource = self.resource.strip()
        if not all((self.token_url, self.client_id, self.client_secret, self.resource)):
            raise ValueError(
                "token_url, client_id, client_secret, and resource are required"
            )
        if self.scope != "mcp:delegate":
            raise ValueError("OAuth service scope must be exactly 'mcp:delegate'")
        self._logger = logging.getLogger("allye_mcp.auth.client_credentials")

    def get_token(self) -> str:
        """Return a service bearer, refreshing it once it has under 30 seconds left."""

        token = self._valid_cached_token()
        if token is not None:
            return token

        with self._lock:
            token = self._valid_cached_token()
            if token is not None:
                return token
            return self._fetch_token()

    def invalidate(self) -> None:
        """Atomically discard the cached service credential."""

        with self._lock:
            self._cached_token = None
            self._token_expires_at = 0.0

    def _valid_cached_token(self) -> Optional[str]:
        if self._cached_token and time.monotonic() < self._token_expires_at - 30.0:
            return self._cached_token
        return None

    def _fetch_token(self) -> str:
        """Perform one RFC 6749 client_credentials request without implicit retry."""

        request_id = obs.new_request_id()
        started = time.monotonic()

        def unavailable(
            cause: str,
            message: str,
            *,
            status: Optional[int] = None,
            exc: Optional[BaseException] = None,
        ) -> McpHttpError:
            obs.record_503(
                logger=self._logger,
                site=obs.SITE_TOKEN_ENDPOINT,
                cause=cause,
                request_id=request_id,
                method="POST",
                endpoint=urlsplit(self.token_url).path,
                elapsed_ms=(time.monotonic() - started) * 1000.0,
                status=status,
                exc=exc,
            )
            return McpHttpError(
                503,
                "MCP_AUTH_UNAVAILABLE",
                message,
                request_id=request_id,
                cause=cause,
                reached_api=False,
            )

        try:
            response = requests.post(
                self.token_url,
                data={
                    "grant_type": "client_credentials",
                    "scope": "mcp:delegate",
                    "resource": self.resource,
                },
                auth=(
                    quote_plus(self.client_id, safe=""),
                    quote_plus(self.client_secret, safe=""),
                ),
                headers={"X-Request-Id": request_id},
                timeout=10.0,
                allow_redirects=False,
            )
        except requests.RequestException as exc:
            raise unavailable(
                obs.CAUSE_TOKEN_ENDPOINT_UNREACHABLE,
                "The internal authentication service is unavailable.",
                exc=exc,
            ) from exc

        status = response.status_code
        if status != 200:
            raise unavailable(
                obs.CAUSE_TOKEN_ENDPOINT_REFUSED,
                "The internal authentication service refused the service credential.",
                status=status,
            )

        try:
            payload: Any = response.json()
        except ValueError as exc:
            raise unavailable(
                obs.CAUSE_TOKEN_ENDPOINT_INVALID,
                "The internal authentication service returned an invalid response.",
                status=status,
                exc=exc,
            ) from exc

        if not isinstance(payload, Mapping):
            raise unavailable(
                obs.CAUSE_TOKEN_ENDPOINT_INVALID,
                "The internal authentication service returned an invalid response.",
                status=status,
            )

        token = payload.get("access_token")
        expires_in = payload.get("expires_in")
        if not isinstance(token, str) or not token.strip():
            raise unavailable(
                obs.CAUSE_TOKEN_ENDPOINT_INVALID,
                "The internal authentication response did not contain an access token.",
                status=status,
            )
        numeric_expiry = (
            float(expires_in)
            if isinstance(expires_in, (int, float)) and not isinstance(expires_in, bool)
            else 0.0
        )
        if numeric_expiry <= 0 or not math.isfinite(numeric_expiry):
            raise unavailable(
                obs.CAUSE_TOKEN_ENDPOINT_INVALID,
                "The internal authentication response had an invalid expiry.",
                status=status,
            )

        self._cached_token = token.strip()
        self._token_expires_at = time.monotonic() + numeric_expiry
        self._logger.debug(
            "Client credentials token obtained",
            extra={"expires_in": numeric_expiry},
        )
        return self._cached_token
