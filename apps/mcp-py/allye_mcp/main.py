# SPDX-License-Identifier: Elastic-2.0
"""CLI entry point for the Allye MCP server."""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
from contextlib import AsyncExitStack

from allye_mcp.infrastructure.config import Settings, load_settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.logging import configure_logging
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.auth import (
    JWKSClient,
    JWTValidator,
    OAuthClientCredentials,
)
from allye_mcp.interface.mcp_server import build_server
from allye_mcp.interface.transports import TransportFactory


def _normalize_pat(token: str | None) -> str | None:
    if token is None:
        return None
    value = token.strip()
    if value.lower().startswith("bearer "):
        value = value[7:].strip()
    return value or None


async def _run_async(pat_token: str | None) -> None:
    """Async bootstrap so we can support both STDIO and HTTP/SSE transports."""

    settings: Settings = load_settings()
    configure_logging(level=settings.log_level)

    logger = logging.getLogger("allye_mcp.main")
    settings_payload = settings.model_dump(mode="python")
    settings_payload["api_url"] = str(settings.api_url)
    logger.info(
        "Loaded configuration: transport=%s api_url=%s http=%s:%s",
        settings.transport_mode,
        settings_payload["api_url"],
        settings.http_host,
        settings.http_port,
    )

    configured_pat = _normalize_pat(pat_token) or _normalize_pat(
        os.getenv("ALLYE_PAT_TOKEN")
    )
    token = configured_pat if settings.transport_mode in {"stdio", "both"} else None

    if token:
        logger.debug("Using PAT token (length=%s)", len(token))
    else:
        logger.debug("No PAT token provided; relying on Authorization headers")

    service_credentials = None
    if settings.transport_mode in {"http", "both"}:
        service_credentials = OAuthClientCredentials(
            token_url=f"{settings.auth_server_url.rstrip('/')}/token",
            client_id=settings.mcp_client_id,
            client_secret=settings.mcp_client_secret,
            resource=settings.internal_resource,
        )

    api_client = AllyeApiClient(
        base_url=str(settings.api_url),
        personal_access_token=token,
        timeout=settings.http_timeout,
        service_credentials=service_credentials,
    )

    context = AppContext(
        settings=settings,
        logger=logging.getLogger("allye_mcp"),
        api_client=api_client,
    )

    jwt_validator = None
    if settings.transport_mode in {"http", "both"}:
        jwks_client = JWKSClient(
            jwks_url=settings.jwks_url,
            cache_ttl=settings.jwks_cache_ttl,
            refetch_cooldown=settings.jwks_refetch_cooldown_seconds,
        )
        jwt_validator = JWTValidator(
            jwks_client=jwks_client,
            issuer=settings.auth_server_url,
            resource=settings.mcp_resource,
        )
        logger.info(
            "OAuth resource server enabled: issuer=%s resource=%s",
            settings.auth_server_url,
            settings.mcp_resource,
        )

    async with AsyncExitStack() as stack:
        server = build_server(context=context)
        transport = await TransportFactory(
            settings,
            logger=logger,
            jwt_validator=jwt_validator,
        ).create(stack=stack, server=server)
        logger.info("Allye MCP server started (mode=%s)", transport.name)
        await transport.serve_forever()


def run() -> None:
    """Entry point used by scripts."""

    parser = argparse.ArgumentParser(description="Allye MCP server")
    parser.add_argument(
        "--pat",
        dest="pat_token",
        default=None,
        help="Personal Access Token for the Allye API (with or without 'Bearer ').",
    )
    args = parser.parse_args()

    try:
        asyncio.run(_run_async(args.pat_token))
    except KeyboardInterrupt:
        logging.getLogger("allye_mcp.main").info("Allye MCP server interrupted by user")


if __name__ == "__main__":
    run()
