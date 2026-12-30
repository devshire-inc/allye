# SPDX-License-Identifier: Elastic-2.0
"""Tests for JWKS cache and rotation behavior."""

from unittest.mock import MagicMock, patch

import pytest
import requests

from allye_mcp.infrastructure.auth.jwks_client import (
    JWKSClient,
    JWKSUnavailableError,
)

FIRST = {"kty": "RSA", "kid": "first", "use": "sig", "alg": "RS256"}
SECOND = {"kty": "RSA", "kid": "second", "use": "sig", "alg": "RS256"}


def response_with(keys):
    response = MagicMock()
    response.raise_for_status.return_value = None
    response.json.return_value = {"keys": keys}
    return response


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_known_key_uses_current_cache_when_network_is_down(get):
    get.return_value = response_with([FIRST])
    client = JWKSClient("https://issuer.invalid/jwks")

    assert client.get_signing_key_with_refresh("first") == FIRST
    get.side_effect = requests.ConnectionError("down")
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert get.call_count == 1


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_unknown_kid_forces_refresh_and_finds_rotated_key(get):
    get.side_effect = [response_with([FIRST]), response_with([FIRST, SECOND])]
    client = JWKSClient("https://issuer.invalid/jwks")

    assert client.get_signing_key_with_refresh("first") == FIRST
    assert client.get_signing_key_with_refresh("second") == SECOND
    assert get.call_count == 2


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_successful_refresh_without_kid_returns_none(get):
    get.return_value = response_with([FIRST])
    client = JWKSClient("https://issuer.invalid/jwks")

    assert client.get_signing_key_with_refresh("first") == FIRST
    assert client.get_signing_key_with_refresh("unknown") is None
    assert get.call_count == 2


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_unknown_kid_refresh_failure_is_unavailable(get):
    get.return_value = response_with([FIRST])
    client = JWKSClient("https://issuer.invalid/jwks")
    assert client.get_signing_key_with_refresh("first") == FIRST
    get.side_effect = requests.ConnectionError("down")

    with pytest.raises(JWKSUnavailableError):
        client.get_signing_key_with_refresh("second")


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_fetch_failure_without_usable_cache_is_unavailable(get):
    get.side_effect = requests.ConnectionError("down")
    client = JWKSClient("https://issuer.invalid/jwks")

    with pytest.raises(JWKSUnavailableError):
        client.get_signing_key_with_refresh("first")


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_invalid_jwks_document_is_unavailable(get):
    response = response_with([])
    response.json.return_value = {"not_keys": []}
    get.return_value = response
    client = JWKSClient("https://issuer.invalid/jwks")

    with pytest.raises(JWKSUnavailableError):
        client.get_jwks()


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def cooled_client(clock, **kwargs):
    return JWKSClient(
        "https://issuer.invalid/jwks",
        refetch_cooldown=10.0,
        clock=clock,
        **kwargs,
    )


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_ac07_unknown_kids_make_at_most_one_fetch_per_cooldown(get):
    clock = FakeClock()
    get.return_value = response_with([FIRST])
    client = cooled_client(clock)
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert get.call_count == 1

    for index in range(25):
        assert client.get_signing_key_with_refresh(f"junk-{index}") is None
    assert get.call_count == 2

    clock.now += 9.9
    assert client.get_signing_key_with_refresh("junk-late") is None
    assert get.call_count == 2

    clock.now += 0.2
    assert client.get_signing_key_with_refresh("junk-after") is None
    assert get.call_count == 3


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_ac07_failed_forced_fetch_counts_toward_the_cooldown(get):
    clock = FakeClock()
    get.return_value = response_with([FIRST])
    client = cooled_client(clock)
    assert client.get_signing_key_with_refresh("first") == FIRST
    get.side_effect = requests.ConnectionError("down")

    with pytest.raises(JWKSUnavailableError):
        client.get_signing_key_with_refresh("junk-1")
    assert get.call_count == 2
    assert client.get_signing_key_with_refresh("junk-2") is None
    assert get.call_count == 2


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_ac07_first_fetch_of_an_empty_cache_is_not_cooled_down(get):
    clock = FakeClock()
    get.return_value = response_with([FIRST])
    client = cooled_client(clock)

    assert client.get_signing_key_with_refresh("junk-first") is None
    assert get.call_count == 1


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_ac07_rotated_key_is_accepted_once_the_cooldown_has_passed(get):
    clock = FakeClock()
    get.side_effect = [
        response_with([FIRST]),
        response_with([FIRST]),
        response_with([FIRST, SECOND]),
    ]
    client = cooled_client(clock)
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert client.get_signing_key_with_refresh("second") is None

    clock.now += 10.0
    assert client.get_signing_key_with_refresh("second") == SECOND
    assert get.call_count == 3


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_ac07_periodic_ttl_refresh_is_not_cooled_down(get):
    clock = FakeClock()
    get.return_value = response_with([FIRST])
    client = cooled_client(clock, cache_ttl=5)
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert client.get_signing_key_with_refresh("junk") is None
    assert get.call_count == 2

    clock.now += 6
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert get.call_count == 3
    clock.now += 6
    assert client.get_jwks() == {"keys": [FIRST]}
    assert get.call_count == 4


@patch("allye_mcp.infrastructure.auth.jwks_client.requests.get")
def test_ac07_known_kid_is_served_from_cache_during_the_cooldown(get):
    clock = FakeClock()
    get.return_value = response_with([FIRST])
    client = cooled_client(clock)
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert client.get_signing_key_with_refresh("junk") is None
    assert client.get_signing_key_with_refresh("first") == FIRST
    assert get.call_count == 2
