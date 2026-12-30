# SPDX-License-Identifier: Elastic-2.0
"""Explicit authentication strategies for each MCP transport boundary."""

from __future__ import annotations

from dataclasses import dataclass

from allye_mcp.infrastructure.auth.jwt_validator import JWTClaims, JWTValidator


@dataclass(frozen=True, slots=True)
class OAuthStrategy:
    """Strictly validate an HTTP bearer as an OAuth v2 MCP access token.

    This strategy deliberately has no applicability probe and no PAT fallback. A
    bearer presented to the HTTP resource server is either a valid OAuth access
    token or authentication fails closed. STDIO PAT configuration is composed
    separately and never passes through this strategy.
    """

    jwt_validator: JWTValidator

    def authenticate(self, token: str) -> JWTClaims:
        return self.jwt_validator.validate(token)
