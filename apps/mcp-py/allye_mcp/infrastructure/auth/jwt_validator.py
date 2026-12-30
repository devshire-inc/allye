# SPDX-License-Identifier: Elastic-2.0
"""Strict OAuth v2 access-token validation for the MCP resource server."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import jwt
from jwt import PyJWK

from allye_mcp.infrastructure.auth.jwks_client import JWKSClient, JWKSUnavailableError


class JWTValidationError(RuntimeError):
    """The presented bearer is not a valid Allye MCP access token."""


@dataclass(frozen=True, slots=True)
class JWTClaims:
    """Authority-bearing claims from one cryptographically verified access token."""

    iss: str
    sub: str
    aud: str
    client_id: str
    tenant_id: str
    grant_id: str
    scopes: tuple[str, ...]
    exp: int
    iat: int
    jti: str


@dataclass(frozen=True, slots=True)
class JWTValidator:
    """Validate only RS256 ``at+jwt`` tokens for one issuer and resource."""

    jwks_client: JWKSClient
    issuer: str
    resource: str

    def validate(self, token: str) -> JWTClaims:
        if not isinstance(token, str) or not token:
            raise JWTValidationError("Bearer token is empty")

        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError as exc:
            raise JWTValidationError("Bearer token is malformed") from exc

        if header.get("alg") != "RS256":
            raise JWTValidationError("Bearer token must use RS256")
        if header.get("typ") != "at+jwt":
            raise JWTValidationError("Bearer token type must be at+jwt")
        kid = self._required_string(header, "kid", "token header")

        key_data = self.jwks_client.get_signing_key_with_refresh(kid)
        if key_data is None:
            raise JWTValidationError("Bearer token uses an unknown signing key")
        if (
            key_data.get("kty") != "RSA"
            or key_data.get("kid") != kid
            or key_data.get("alg") not in (None, "RS256")
            or key_data.get("use") not in (None, "sig")
        ):
            raise JWTValidationError("Bearer token signing key is not valid for RS256")

        try:
            signing_key = PyJWK(key_data, algorithm="RS256").key
        except (jwt.PyJWTError, TypeError, ValueError) as exc:
            raise JWKSUnavailableError("The published signing key is unusable") from exc

        try:
            payload = jwt.decode(
                token,
                key=signing_key,
                algorithms=["RS256"],
                audience=self.resource,
                issuer=self.issuer,
                options={
                    "require": [
                        "exp",
                        "iat",
                        "sub",
                        "iss",
                        "aud",
                        "jti",
                        "client_id",
                        "tenant_id",
                        "grant_id",
                        "scope",
                    ],
                    "strict_aud": True,
                    "verify_exp": True,
                    "verify_iat": True,
                    "verify_aud": True,
                    "verify_iss": True,
                },
            )
        except jwt.ExpiredSignatureError as exc:
            raise JWTValidationError("Bearer token has expired") from exc
        except jwt.PyJWTError as exc:
            raise JWTValidationError("Bearer token verification failed") from exc
        except (TypeError, ValueError) as exc:
            raise JWTValidationError("Bearer token signing key is malformed") from exc

        issuer = self._required_string(payload, "iss", "token")
        subject = self._required_string(payload, "sub", "token")
        audience = self._required_string(payload, "aud", "token")
        client_id = self._required_string(payload, "client_id", "token")
        tenant_id = self._required_string(payload, "tenant_id", "token")
        grant_id = self._required_string(payload, "grant_id", "token")
        token_id = self._required_string(payload, "jti", "token")
        scope = self._required_string(payload, "scope", "token")
        expires_at = self._required_integer(payload, "exp")
        issued_at = self._required_integer(payload, "iat")

        if issuer != self.issuer or audience != self.resource:
            raise JWTValidationError("Bearer token binding is invalid")
        if expires_at <= issued_at or expires_at - issued_at > 3600:
            raise JWTValidationError(
                "Bearer token lifetime must be positive and at most one hour"
            )

        scopes = tuple(scope.split())
        if not scopes or len(set(scopes)) != len(scopes):
            raise JWTValidationError("Bearer token scope is invalid")

        return JWTClaims(
            iss=issuer,
            sub=subject,
            aud=audience,
            client_id=client_id,
            tenant_id=tenant_id,
            grant_id=grant_id,
            scopes=scopes,
            exp=expires_at,
            iat=issued_at,
            jti=token_id,
        )

    @staticmethod
    def _required_string(values: dict[str, Any], name: str, container: str) -> str:
        value = values.get(name)
        if not isinstance(value, str) or not value.strip():
            raise JWTValidationError(
                f"{container} claim {name} must be a non-empty string"
            )
        return value

    @staticmethod
    def _required_integer(values: dict[str, Any], name: str) -> int:
        value = values.get(name)
        if isinstance(value, bool) or not isinstance(value, int):
            raise JWTValidationError(f"token claim {name} must be an integer")
        return value
