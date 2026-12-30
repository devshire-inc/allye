# SPDX-License-Identifier: Elastic-2.0
"""Behavioral tests for the OAuth v2 MCP access-token verifier."""

from __future__ import annotations

import time
from copy import deepcopy
from unittest.mock import MagicMock

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from jwt.algorithms import RSAAlgorithm

from allye_mcp.infrastructure.auth.jwks_client import JWKSClient
from allye_mcp.infrastructure.auth.jwt_validator import (
    JWTValidationError,
    JWTValidator,
)

ISSUER = "https://api.allye.app/oauth/v2"
RESOURCE = "https://mcp.allye.app/mcp"
KID = "oauth-v2-rsa"


@pytest.fixture
def key_pair():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def jwk(key_pair):
    value = RSAAlgorithm.to_jwk(key_pair.public_key(), as_dict=True)
    value.update({"kid": KID, "use": "sig", "alg": "RS256"})
    return value


@pytest.fixture
def claims():
    now = int(time.time())
    return {
        "iss": ISSUER,
        "sub": "user-1",
        "aud": RESOURCE,
        "client_id": "native-client",
        "tenant_id": "tenant-1",
        "grant_id": "opaque:grant:1",
        "scope": "openid mcp:tools",
        "exp": now + 3600,
        "iat": now,
        "jti": "access-token-1",
    }


@pytest.fixture
def validator(jwk):
    client = MagicMock(spec=JWKSClient)
    client.get_signing_key_with_refresh.return_value = jwk
    return JWTValidator(client, issuer=ISSUER, resource=RESOURCE)


def sign(key, payload, *, kid=KID, typ="at+jwt"):
    return jwt.encode(
        payload,
        key,
        algorithm="RS256",
        headers={"kid": kid, "typ": typ},
    )


def test_valid_real_rs256_access_token_projects_only_authority_claims(
    validator, key_pair, claims
):
    token_claims = {**claims, "team_id": "untrusted", "app_metadata": {"team_id": "x"}}
    result = validator.validate(sign(key_pair, token_claims))

    assert result.sub == "user-1"
    assert result.tenant_id == "tenant-1"
    assert result.grant_id == "opaque:grant:1"
    assert result.scopes == ("openid", "mcp:tools")
    assert not hasattr(result, "team_id")
    assert not hasattr(result, "raw")


@pytest.mark.parametrize(
    ("mutation", "header"),
    [
        (lambda value: value.update(iss="https://wrong.invalid/oauth/v2"), {}),
        (lambda value: value.update(aud="authenticated"), {}),
        (lambda value: value.update(aud=[RESOURCE]), {}),
        (lambda value: value.update(exp=value["iat"]), {}),
        (lambda value: value.update(scope=""), {}),
        (lambda value: value.update(sub=123), {}),
        (lambda value: None, {"typ": "JWT"}),
        (lambda value: None, {"kid": ""}),
    ],
)
def test_rejects_wrong_binding_types_and_headers(
    validator, key_pair, claims, mutation, header
):
    payload = deepcopy(claims)
    mutation(payload)
    token = sign(
        key_pair,
        payload,
        kid=header.get("kid", KID),
        typ=header.get("typ", "at+jwt"),
    )
    with pytest.raises(JWTValidationError):
        validator.validate(token)


@pytest.mark.parametrize(
    "missing",
    [
        "iss",
        "sub",
        "aud",
        "client_id",
        "tenant_id",
        "grant_id",
        "scope",
        "exp",
        "iat",
        "jti",
    ],
)
def test_rejects_every_missing_required_claim(validator, key_pair, claims, missing):
    payload = deepcopy(claims)
    payload.pop(missing)
    with pytest.raises(JWTValidationError):
        validator.validate(sign(key_pair, payload))


def test_metadata_tenant_cannot_replace_top_level_binding(validator, key_pair, claims):
    payload = deepcopy(claims)
    payload.pop("tenant_id")
    payload["app_metadata"] = {"tenant_id": "tenant-1"}
    with pytest.raises(JWTValidationError):
        validator.validate(sign(key_pair, payload))


def test_hs256_is_rejected_before_key_lookup(validator, claims):
    token = jwt.encode(
        claims,
        "oauth-test-symmetric-secret-at-least-32-bytes",
        algorithm="HS256",
        headers={"kid": KID, "typ": "at+jwt"},
    )
    with pytest.raises(JWTValidationError, match="RS256"):
        validator.validate(token)
    validator.jwks_client.get_signing_key_with_refresh.assert_not_called()


def test_es256_is_rejected_before_key_lookup(validator, claims):
    key = ec.generate_private_key(ec.SECP256R1())
    token = jwt.encode(
        claims,
        key,
        algorithm="ES256",
        headers={"kid": KID, "typ": "at+jwt"},
    )
    with pytest.raises(JWTValidationError, match="RS256"):
        validator.validate(token)
    validator.jwks_client.get_signing_key_with_refresh.assert_not_called()


def test_unknown_kid_is_invalid_after_successful_jwks_refresh(
    validator, key_pair, claims
):
    validator.jwks_client.get_signing_key_with_refresh.return_value = None
    with pytest.raises(JWTValidationError, match="unknown signing key"):
        validator.validate(sign(key_pair, claims, kid="new-key"))


def test_forged_signature_is_rejected(validator, claims):
    attacker = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    with pytest.raises(JWTValidationError):
        validator.validate(sign(attacker, claims))


def test_access_lifetime_cannot_exceed_one_hour(validator, key_pair, claims):
    with pytest.raises(JWTValidationError):
        validator.validate(sign(key_pair, {**claims, "exp": claims["iat"] + 3601}))


def test_ac07_alg_none_is_rejected_before_key_lookup(validator, claims):
    token = jwt.encode(
        claims, None, algorithm="none", headers={"kid": KID, "typ": "at+jwt"}
    )
    with pytest.raises(JWTValidationError, match="RS256"):
        validator.validate(token)
    validator.jwks_client.get_signing_key_with_refresh.assert_not_called()


def test_ac07_token_without_aud_is_rejected(validator, key_pair, claims):
    payload = deepcopy(claims)
    payload.pop("aud")
    with pytest.raises(JWTValidationError):
        validator.validate(sign(key_pair, payload))


def test_ac07_unknown_kid_is_rejected(validator, key_pair, claims):
    validator.jwks_client.get_signing_key_with_refresh.return_value = None
    with pytest.raises(JWTValidationError, match="unknown signing key"):
        validator.validate(sign(key_pair, claims, kid="not-published"))


def test_ac04_token_signed_by_key_not_published_here_is_rejected(validator, claims):
    other_environment = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    with pytest.raises(JWTValidationError):
        validator.validate(sign(other_environment, claims))


@pytest.mark.parametrize(
    "mutation",
    [
        {"iss": "https://hml.allye.invalid/oauth/v2"},
        {"aud": "https://hml.allye.invalid/mcp"},
    ],
)
def test_ac04_other_environment_issuer_or_resource_is_rejected(
    validator, key_pair, claims, mutation
):
    with pytest.raises(JWTValidationError):
        validator.validate(sign(key_pair, {**claims, **mutation}))
