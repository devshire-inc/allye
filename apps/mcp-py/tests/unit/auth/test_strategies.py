# SPDX-License-Identifier: Elastic-2.0
"""HTTP authentication has no PAT or composite fallback."""

from unittest.mock import MagicMock

import pytest

from allye_mcp.infrastructure.auth.jwt_validator import (
    JWTClaims,
    JWTValidationError,
    JWTValidator,
)
from allye_mcp.infrastructure.auth.strategies import OAuthStrategy


def claims() -> JWTClaims:
    return JWTClaims(
        iss="https://api.allye.app/oauth/v2",
        sub="user-1",
        aud="https://mcp.allye.app/mcp",
        client_id="client-1",
        tenant_id="tenant-1",
        grant_id="grant-1",
        scopes=("mcp:tools",),
        exp=2_000_000_000,
        iat=1_999_996_400,
        jti="token-1",
    )


def test_oauth_strategy_returns_verified_claims():
    validator = MagicMock(spec=JWTValidator)
    validator.validate.return_value = claims()
    strategy = OAuthStrategy(validator)

    assert strategy.authenticate("signed-token") == claims()
    validator.validate.assert_called_once_with("signed-token")


def test_non_jwt_pat_is_not_an_applicability_fallback():
    validator = MagicMock(spec=JWTValidator)
    validator.validate.side_effect = JWTValidationError("malformed")
    strategy = OAuthStrategy(validator)

    with pytest.raises(JWTValidationError):
        strategy.authenticate("fnx_pat")
