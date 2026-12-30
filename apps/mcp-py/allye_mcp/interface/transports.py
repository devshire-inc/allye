# SPDX-License-Identifier: Elastic-2.0
"""STDIO and authenticated MCP Streamable HTTP transports."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import sys
from contextlib import AsyncExitStack
from datetime import datetime, timezone
from typing import Any, Iterable, Protocol
from urllib.parse import urlsplit

from aiohttp import web

from allye_mcp.infrastructure import observability as obs
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.auth.jwks_client import JWKSUnavailableError
from allye_mcp.infrastructure.auth.jwt_validator import (
    JWTClaims,
    JWTValidationError,
    JWTValidator,
)
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.request_context import McpPrincipal, request_scope

_SUPPORTED_PROTOCOL_VERSION = "2025-06-18"
_REQUIRED_SCOPE = "mcp:tools"
_auth_logger = logging.getLogger("allye_mcp.transport.http")


_NOT_PROCESSED = (
    "The request was not processed (nothing was saved); it is safe to retry."
)


def _auth_unavailable(
    site: str,
    cause: str,
    message: str,
    exc: BaseException | None = None,
) -> McpHttpError:
    """Record a transport-local 503 (no API call of its own) and build it."""

    request_id = obs.new_request_id()
    obs.record_503(
        logger=_auth_logger,
        site=site,
        cause=cause,
        request_id=request_id,
        exc=exc,
    )
    # The same id goes in the log and in the response body.
    return McpHttpError(
        503,
        "MCP_AUTH_UNAVAILABLE",
        f"{message} {_NOT_PROCESSED}",
        request_id=request_id,
        cause=cause,
        reached_api=None,
    )


def _invalid_grant_response(exc: BaseException | None = None) -> McpHttpError:
    return _auth_unavailable(
        obs.SITE_TRANSPORT_GRANT,
        obs.CAUSE_GRANT_RESPONSE_INVALID,
        "The grant activity response was invalid.",
        exc,
    )


class Transport(Protocol):
    name: str

    async def serve_forever(self) -> None: ...


class StdIoTransport:
    """Unauthenticated MCP framing backed by an explicitly configured API PAT."""

    name = "stdio"

    def __init__(self, server: Any):
        self._server = server
        self._logger = logging.getLogger("allye_mcp.transport.stdio")

    async def serve_forever(self) -> None:
        loop = asyncio.get_running_loop()
        self._logger.info("STDIO transport awaiting input")
        try:
            while True:
                line = await loop.run_in_executor(None, sys.stdin.readline)
                if not line:
                    await asyncio.sleep(0.05)
                    continue
                line = line.strip()
                if not line:
                    continue
                try:
                    request = json.loads(line)
                except json.JSONDecodeError:
                    continue
                try:
                    response = await self._server.handle(request)
                except Exception as exc:  # pragma: no cover - defensive CLI boundary
                    self._logger.exception("STDIO transport error")
                    error: dict[str, Any] = {"code": -32000, "message": str(exc)}
                    if isinstance(exc, McpHttpError):
                        error["data"] = {
                            "code": exc.code,
                            "requestId": exc.request_id,
                            "retryable": exc.retryable,
                        }
                    response = {
                        "jsonrpc": "2.0",
                        "id": request.get("id") if isinstance(request, dict) else None,
                        "error": error,
                    }
                if response is not None:
                    sys.stdout.write(json.dumps(response) + "\n")
                    sys.stdout.flush()
        except asyncio.CancelledError:  # pragma: no cover - cancellation path
            self._logger.debug("STDIO transport cancelled")


class HttpTransport:
    """Stateless MCP HTTP resource server with per-operation grant checks."""

    name = "http"

    def __init__(
        self,
        server: Any,
        *,
        host: str,
        port: int,
        auth_server_url: str,
        mcp_resource: str,
        allowed_origins: Iterable[str],
        jwt_validator: JWTValidator,
        api_client: Any,
    ) -> None:
        self._server = server
        self._host = host
        self._port = port
        self._auth_server_url = auth_server_url
        self._mcp_resource = mcp_resource
        self._allowed_origins = frozenset(allowed_origins)
        self._jwt_validator = jwt_validator
        self._api_client = api_client
        self._logger = logging.getLogger("allye_mcp.transport.http")
        self._runner: web.AppRunner | None = None
        self._shutdown_event = asyncio.Event()

    async def serve_forever(self) -> None:
        await self._start()
        try:
            await self._shutdown_event.wait()
        except asyncio.CancelledError:  # pragma: no cover - cancellation path
            self._logger.debug("HTTP transport cancelled")
        finally:
            await self._cleanup()

    async def shutdown(self) -> None:
        self._shutdown_event.set()
        await self._cleanup()

    async def _start(self) -> None:
        if self._runner is not None:
            return
        app = web.Application(middlewares=[self._safe_access_log])
        app.add_routes(
            [
                web.get("/health", self._handle_health),
                web.get(
                    "/.well-known/oauth-protected-resource/mcp",
                    self._handle_protected_resource_metadata,
                ),
                web.get("/mcp", self._handle_mcp_get),
                web.post("/mcp", self._handle_mcp),
                web.options("/mcp", self._handle_options),
            ]
        )
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, host=self._host, port=self._port)
        try:
            await site.start()
        except Exception:  # pragma: no cover - bind failure
            await runner.cleanup()
            raise
        self._runner = runner
        self._logger.info(
            "HTTP transport listening", extra={"host": self._host, "port": self._port}
        )

    async def _cleanup(self) -> None:
        runner, self._runner = self._runner, None
        if runner is not None:
            await runner.cleanup()

    @web.middleware
    async def _safe_access_log(
        self, request: web.Request, handler: Any
    ) -> web.StreamResponse:
        """Log only controlled route metadata; never the raw request target."""

        status = 500
        try:
            response = await handler(request)
            status = response.status
            return response
        except web.HTTPException as exc:
            status = exc.status
            raise
        finally:
            route = request.match_info.route
            resource = getattr(route, "resource", None)
            template = getattr(resource, "canonical", None) or "unmatched"
            correlation_id = self._safe_log_id(
                request.headers.get("X-Correlation-Id")
                or request.headers.get("X-Request-Id")
            )
            self._logger.info(
                "HTTP request completed",
                extra={
                    "method": request.method,
                    "route": template,
                    "status": status,
                    "correlation_id": correlation_id,
                },
            )

    @staticmethod
    def _safe_log_id(value: str | None) -> str | None:
        if value is None or not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", value):
            return None
        return value

    def _origin_error(self, request: web.Request) -> McpHttpError | None:
        origin = request.headers.get("Origin")
        if origin is not None and origin not in self._allowed_origins:
            return McpHttpError(
                403, "MCP_FORBIDDEN", "The request origin is not permitted."
            )
        return None

    def _with_cors(
        self, request: web.Request, response: web.StreamResponse
    ) -> web.StreamResponse:
        origin = request.headers.get("Origin")
        if origin is not None and origin in self._allowed_origins:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
            response.headers["Access-Control-Allow-Headers"] = (
                "Authorization, Content-Type, MCP-Protocol-Version"
            )
            response.headers["Access-Control-Allow-Methods"] = "POST, OPTIONS"
        return response

    async def _handle_health(self, request: web.Request) -> web.StreamResponse:
        origin_error = self._origin_error(request)
        if origin_error is not None:
            return self._error_response(request, origin_error)
        return self._with_cors(
            request,
            web.json_response({"status": "ok", "transport": "http"}),
        )

    async def _handle_mcp_get(self, request: web.Request) -> web.StreamResponse:
        origin_error = self._origin_error(request)
        if origin_error is not None:
            return self._error_response(request, origin_error)
        return self._with_cors(
            request, web.Response(status=405, headers={"Allow": "POST, OPTIONS"})
        )

    async def _handle_protected_resource_metadata(
        self, request: web.Request
    ) -> web.StreamResponse:
        origin_error = self._origin_error(request)
        if origin_error is not None:
            return self._error_response(request, origin_error)
        return self._with_cors(
            request,
            web.json_response(
                {
                    "resource": self._mcp_resource,
                    "authorization_servers": [self._auth_server_url],
                    "bearer_methods_supported": ["header"],
                    "scopes_supported": [_REQUIRED_SCOPE],
                }
            ),
        )

    async def _handle_options(self, request: web.Request) -> web.StreamResponse:
        origin_error = self._origin_error(request)
        if origin_error is not None:
            return self._error_response(request, origin_error)
        return self._with_cors(request, web.Response(status=204))

    async def _authenticate_request(self, request: web.Request) -> McpPrincipal:
        """Validate the bearer and its live grant off the aiohttp event loop."""

        values = request.headers.getall("Authorization", [])
        if len(values) != 1:
            raise McpHttpError(
                401, "MCP_GRANT_INVALID", "A Bearer access token is required."
            )
        scheme, separator, token = values[0].partition(" ")
        if separator != " " or scheme.lower() != "bearer" or not token.strip():
            raise McpHttpError(
                401, "MCP_GRANT_INVALID", "A Bearer access token is required."
            )
        return await asyncio.to_thread(self._validate_and_check_grant, token.strip())

    def _validate_and_check_grant(self, token: str) -> McpPrincipal:
        try:
            claims = self._jwt_validator.validate(token)
        except JWKSUnavailableError as exc:
            raise _auth_unavailable(
                obs.SITE_TRANSPORT_AUTH,
                obs.CAUSE_JWKS_UNAVAILABLE,
                "The MCP authorization service is unavailable.",
                exc,
            ) from exc
        except JWTValidationError as exc:
            raise McpHttpError(
                401,
                "MCP_GRANT_INVALID",
                "The MCP access token is invalid or expired.",
            ) from exc
        except Exception as exc:
            raise _auth_unavailable(
                obs.SITE_TRANSPORT_AUTH,
                obs.CAUSE_JWT_VALIDATOR_ERROR,
                "The MCP authorization service is unavailable.",
                exc,
            ) from exc

        try:
            grant = self._api_client.check_grant(claims.grant_id, claims.aud)
        except McpHttpError as exc:
            # Already recorded where it was created (api_client / http_client /
            # token_endpoint): re-raise without counting it twice. No tool ran
            # yet, so a 503 here is safe to retry.
            if exc.status_code == 503:
                raise McpHttpError(
                    503,
                    exc.code,
                    f"{exc.message} {_NOT_PROCESSED}",
                    exc.required_scope,
                    request_id=exc.request_id,
                    cause=exc.cause,
                    reached_api=exc.reached_api,
                ) from exc
            raise
        except Exception as exc:
            raise _auth_unavailable(
                obs.SITE_TRANSPORT_GRANT,
                obs.CAUSE_GRANT_CHECK_ERROR,
                "The MCP authorization service is unavailable.",
                exc,
            ) from exc
        return self._reconcile_principal(claims, grant)

    @staticmethod
    def _reconcile_principal(claims: JWTClaims, grant: dict[str, Any]) -> McpPrincipal:
        string_fields = {
            "grant_id": claims.grant_id,
            "user_id": claims.sub,
            "tenant_id": claims.tenant_id,
            "client_id": claims.client_id,
            "resource": claims.aud,
        }
        if not isinstance(grant, dict):
            raise _invalid_grant_response()
        for field, expected in string_fields.items():
            value = grant.get(field)
            if not isinstance(value, str) or not value:
                raise _invalid_grant_response()
            if value != expected:
                raise McpHttpError(
                    401,
                    "MCP_GRANT_INVALID",
                    "The MCP grant binding is invalid.",
                )

        raw_scopes = grant.get("scopes")
        if (
            not isinstance(raw_scopes, list)
            or not all(isinstance(scope, str) and scope for scope in raw_scopes)
            or len(set(raw_scopes)) != len(raw_scopes)
        ):
            raise _invalid_grant_response()
        grant_scopes = tuple(raw_scopes)
        if _REQUIRED_SCOPE not in claims.scopes or _REQUIRED_SCOPE not in grant_scopes:
            raise McpHttpError(
                403,
                "MCP_INSUFFICIENT_SCOPE",
                "The MCP grant does not permit this scope.",
                _REQUIRED_SCOPE,
            )

        expires_at = grant.get("expires_at")
        try:
            if not isinstance(expires_at, str):
                raise ValueError
            parsed_expiry = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            if parsed_expiry.tzinfo is None:
                raise ValueError
        except ValueError as exc:
            raise _invalid_grant_response(exc) from exc
        if parsed_expiry <= datetime.now(timezone.utc):
            raise McpHttpError(
                401,
                "MCP_GRANT_INVALID",
                "The MCP grant is invalid or no longer active.",
            )

        return McpPrincipal(
            issuer=claims.iss,
            user_id=claims.sub,
            tenant_id=claims.tenant_id,
            client_id=claims.client_id,
            resource=claims.aud,
            grant_id=claims.grant_id,
            scopes=tuple(scope for scope in claims.scopes if scope in grant_scopes),
            expires_at=claims.exp,
        )

    async def _handle_mcp(self, request: web.Request) -> web.StreamResponse:
        origin_error = self._origin_error(request)
        if origin_error is not None:
            return self._error_response(request, origin_error)

        try:
            principal = await self._authenticate_request(request)
        except McpHttpError as exc:
            return self._error_response(request, exc)

        if request.content_type != "application/json":
            return self._bad_request(request, "Content-Type must be application/json")
        try:
            payload = await request.json()
        except (ValueError, UnicodeDecodeError):
            return self._bad_request(request, "Invalid JSON")
        if not isinstance(payload, dict):
            return self._bad_request(
                request, "JSON-RPC batch requests are not supported"
            )
        if payload.get("jsonrpc") not in (None, "2.0"):
            return self._bad_request(request, "Invalid JSON-RPC version")

        method = payload.get("method")
        if not isinstance(method, str) or not method:
            return self._bad_request(request, "JSON-RPC method must be a string")
        requested_version = request.headers.get("MCP-Protocol-Version")
        if (
            method != "initialize"
            and requested_version is not None
            and requested_version != _SUPPORTED_PROTOCOL_VERSION
        ):
            return self._bad_request(request, "Unsupported MCP protocol version")

        try:
            with request_scope(principal):
                response = await self._server.handle(payload)
        except McpHttpError as exc:
            return self._error_response(request, exc)
        except Exception as exc:
            self._logger.error(
                "MCP request processing failed",
                extra={"error_type": type(exc).__name__},
            )
            return self._with_cors(
                request,
                web.json_response(
                    {
                        "jsonrpc": "2.0",
                        "id": payload.get("id"),
                        "error": {"code": -32603, "message": "Internal error"},
                    },
                    status=500,
                ),
            )

        if response is None:
            status = 202 if method == "notifications/initialized" else 202
            return self._with_cors(request, web.Response(status=status))
        return self._with_cors(request, web.json_response(response))

    def _bad_request(self, request: web.Request, message: str) -> web.StreamResponse:
        return self._with_cors(
            request,
            web.json_response(
                {"error": {"code": -32600, "message": message}}, status=400
            ),
        )

    def _error_response(
        self, request: web.Request, error: McpHttpError
    ) -> web.StreamResponse:
        headers: dict[str, str] = {}
        if error.status_code == 401:
            challenge = f'Bearer resource_metadata="{self._metadata_url()}"'
            if request.headers.get("Authorization"):
                challenge += ', error="invalid_token"'
            headers["WWW-Authenticate"] = challenge
        elif error.code == "MCP_INSUFFICIENT_SCOPE":
            headers["WWW-Authenticate"] = (
                f'Bearer error="insufficient_scope", scope="{error.required_scope}"'
            )
        detail: dict[str, Any] = {"code": error.code, "message": error.message}
        if error.retryable:
            if error.request_id is None:
                error.request_id = obs.new_request_id()
            detail["requestId"] = error.request_id
            detail["retryable"] = True
        return self._with_cors(
            request,
            web.json_response(
                {"error": {"statusCode": error.status_code, "message": detail}},
                status=error.status_code,
                headers=headers,
            ),
        )

    def _metadata_url(self) -> str:
        parsed = urlsplit(self._mcp_resource)
        return (
            f"{parsed.scheme}://{parsed.netloc}"
            "/.well-known/oauth-protected-resource/mcp"
        )


class CompositeTransport:
    def __init__(self, transports: Iterable[Transport]):
        self._transports = list(transports)
        self.name = "+".join(transport.name for transport in self._transports)

    async def serve_forever(self) -> None:
        tasks = [
            asyncio.create_task(transport.serve_forever())
            for transport in self._transports
        ]
        try:
            await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task


class TransportFactory:
    def __init__(
        self,
        settings: Settings,
        *,
        logger: logging.Logger | None = None,
        jwt_validator: JWTValidator | None = None,
    ) -> None:
        self._settings = settings
        self._logger = logger or logging.getLogger("allye_mcp.transport")
        self._jwt_validator = jwt_validator

    async def create(self, *, stack: AsyncExitStack, server: Any) -> Transport:
        transports: list[Transport] = []
        if self._settings.transport_mode in ("stdio", "both"):
            transports.append(StdIoTransport(server))
        if self._settings.transport_mode in ("http", "both"):
            if self._jwt_validator is None:
                raise ValueError("HTTP transport requires a JWT validator")
            http_transport = HttpTransport(
                server,
                host=self._settings.http_host,
                port=self._settings.http_port,
                auth_server_url=self._settings.auth_server_url,
                mcp_resource=self._settings.mcp_resource,
                allowed_origins=self._settings.allowed_origins,
                jwt_validator=self._jwt_validator,
                api_client=server.context.api_client,
            )
            stack.push_async_callback(http_transport.shutdown)
            transports.append(http_transport)
        if not transports:
            raise ValueError("No transport configured. Check ALLYE_TRANSPORT_MODE.")
        if len(transports) == 1:
            return transports[0]
        return CompositeTransport(transports)
