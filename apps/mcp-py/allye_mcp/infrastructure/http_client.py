# SPDX-License-Identifier: Elastic-2.0
"""Synchronous HTTP client for private MCP-to-API delegation."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Protocol
from uuid import uuid4

import requests
from requests import Response, Session

from allye_mcp.infrastructure import observability as obs
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.request_context import get_request_principal

_DELEGATION_HEADERS = frozenset(
    {
        "authorization",
        "x-allye-grant-id",
        "x-allye-mcp-resource",
        "x-user-id",
        "x-tenant-id",
    }
)


class ServiceCredentialProvider(Protocol):
    """Minimal credential interface consumed by outbound requests."""

    def get_token(self) -> str: ...

    def invalidate(self) -> None: ...


@dataclass(slots=True)
class HttpClient:
    """Issue requests without forwarding the external MCP bearer."""

    base_url: str
    timeout: float = 30.0
    default_headers: Optional[Mapping[str, str]] = field(default=None, repr=False)
    service_credentials: Optional[ServiceCredentialProvider] = field(
        default=None, repr=False
    )
    _logger: logging.Logger = field(init=False, repr=False)
    _session: Session = field(init=False, repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "_logger", logging.getLogger("allye_mcp.http"))
        object.__setattr__(self, "_session", requests.Session())

    def invalidate_service_token(self) -> None:
        """Discard the cached internal credential after an explicit guard refusal."""

        if self.service_credentials is not None:
            self.service_credentials.invalidate()

    def request(
        self,
        method: str,
        endpoint: str,
        *,
        json: Optional[Mapping[str, Any]] = None,
        params: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        service_grant_id: Optional[str] = None,
        service_resource: Optional[str] = None,
        authenticate: bool = True,
        use_context_team: bool = True,
    ) -> Response:
        """Send exactly one request.

        ``service_grant_id`` and ``service_resource`` allow the grant activity
        check to authenticate before a :class:`McpPrincipal` has been installed.
        They must be supplied together.
        """

        supplied_headers = headers or {}
        overridden = _DELEGATION_HEADERS.intersection(
            name.lower() for name in supplied_headers
        )
        if overridden:
            raise ValueError(
                "Delegation headers are owned by HttpClient and cannot be overridden"
            )
        if (service_grant_id is None) != (service_resource is None):
            raise ValueError(
                "service_grant_id and service_resource must be supplied together"
            )

        url = f"{self.base_url}{endpoint}"
        principal = get_request_principal()
        merged_headers = dict(self.default_headers or {})
        for name in tuple(merged_headers):
            # X-Team-Id is never a default: only an explicit caller header.
            if name.lower() == "x-team-id" or (
                (principal is not None or service_grant_id is not None)
                and name.lower() in _DELEGATION_HEADERS
            ):
                del merged_headers[name]
        merged_headers.update(supplied_headers)
        merged_headers.setdefault("X-Allye-Channel", "mcp")
        merged_headers.setdefault("X-Correlation-Id", f"mcp-correlation-{uuid4()}")
        # A caller-supplied request id (AllyeApiClient, one per attempt) wins.
        merged_headers.setdefault("X-Request-Id", obs.new_request_id())
        request_id = merged_headers["X-Request-Id"]
        path = endpoint.split("?", 1)[0]

        grant_id = service_grant_id
        resource = service_resource
        if principal is not None:
            if grant_id is not None and (
                grant_id != principal.grant_id or resource != principal.resource
            ):
                raise ValueError(
                    "Service delegation reference conflicts with principal"
                )
            grant_id = principal.grant_id
            resource = principal.resource

        if authenticate and grant_id is not None:
            credentials = self.service_credentials
            if credentials is None:
                obs.record_503(
                    logger=self._logger,
                    site=obs.SITE_HTTP_CLIENT,
                    cause=obs.CAUSE_CREDENTIALS_MISSING,
                    request_id=request_id,
                    method=method,
                    endpoint=path,
                )
                raise McpHttpError(
                    503,
                    "MCP_AUTH_UNAVAILABLE",
                    "Internal service credentials are not configured.",
                    request_id=request_id,
                    cause=obs.CAUSE_CREDENTIALS_MISSING,
                    reached_api=False,
                )
            # Token endpoint failures are recorded where the 503 is created.
            try:
                token = credentials.get_token()
            except McpHttpError as exc:
                # The API call was never sent: annotate, keep the original error.
                if exc.request_id is None:
                    exc.request_id = request_id
                exc.reached_api = False
                raise
            merged_headers["Authorization"] = f"Bearer {token}"
            merged_headers["X-Allye-Grant-Id"] = grant_id
            merged_headers["X-Allye-Mcp-Resource"] = resource or ""
        elif principal is not None and authenticate:
            obs.record_503(
                logger=self._logger,
                site=obs.SITE_HTTP_CLIENT,
                cause=obs.CAUSE_PRINCIPAL_INCOMPLETE,
                request_id=request_id,
                method=method,
                endpoint=path,
            )
            raise McpHttpError(
                503,
                "MCP_AUTH_UNAVAILABLE",
                "The delegated principal is incomplete.",
                request_id=request_id,
                cause=obs.CAUSE_PRINCIPAL_INCOMPLETE,
                reached_api=False,
            )
        elif not authenticate:
            for name in tuple(merged_headers):
                if name.lower() in _DELEGATION_HEADERS:
                    del merged_headers[name]

        if not use_context_team:
            # Opt-out callers (e.g. project-entity requests) never send a team.
            for name in tuple(merged_headers):
                if name.lower() == "x-team-id":
                    del merged_headers[name]
        self._logger.debug(
            "HTTP request",
            extra={
                "method": method,
                "has_body": json is not None,
                "request_id": request_id,
            },
        )

        started = time.monotonic()
        response = self._session.request(
            method=method.upper(),
            url=url,
            json=json,
            params=params,
            headers=merged_headers,
            timeout=self.timeout,
            allow_redirects=False,
        )

        elapsed_ms = round((time.monotonic() - started) * 1000.0, 1)
        self._logger.info(
            "HTTP response request_id=%s method=%s endpoint=%s status=%s "
            "elapsed_ms=%s",
            request_id,
            method.upper(),
            path,
            response.status_code,
            elapsed_ms,
            extra={
                "request_id": request_id,
                "method": method.upper(),
                "endpoint": path,
                "status": response.status_code,
                "elapsed_ms": elapsed_ms,
            },
        )
        return response
