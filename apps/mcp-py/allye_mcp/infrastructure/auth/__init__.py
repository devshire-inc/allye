# SPDX-License-Identifier: Elastic-2.0
"""OAuth authentication infrastructure for the MCP resource server."""

from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.auth.jwks_client import (
    JWKSClient,
    JWKSUnavailableError,
)
from allye_mcp.infrastructure.auth.jwt_validator import (
    JWTClaims,
    JWTValidationError,
    JWTValidator,
)
from allye_mcp.infrastructure.auth.oauth_client_credentials import (
    OAuthClientCredentials,
)
from allye_mcp.infrastructure.auth.strategies import OAuthStrategy

__all__ = [
    "JWKSClient",
    "JWKSUnavailableError",
    "JWTClaims",
    "JWTValidationError",
    "JWTValidator",
    "OAuthClientCredentials",
    "McpHttpError",
    "OAuthStrategy",
]
