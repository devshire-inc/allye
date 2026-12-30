# SPDX-License-Identifier: Elastic-2.0
"""Thread-safe JWKS retrieval with bounded key caching."""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable

import requests


class JWKSUnavailableError(RuntimeError):
    """The authorization server's signing keys could not be obtained."""


@dataclass
class JWKSClient:
    """Fetch signing keys and refresh once when a token references a new ``kid``."""

    jwks_url: str
    cache_ttl: int = 3600
    timeout: float = 10.0
    refetch_cooldown: float = 10.0
    clock: Callable[[], float] = time.monotonic
    _last_forced_fetch: float | None = field(default=None, init=False, repr=False)
    _cache: dict[str, Any] | None = field(default=None, init=False, repr=False)
    _cache_expires_at: float = field(default=0.0, init=False, repr=False)
    _lock: threading.RLock = field(
        default_factory=threading.RLock, init=False, repr=False
    )

    def get_jwks(self) -> dict[str, Any]:
        with self._lock:
            if self._cache is not None and self.clock() < self._cache_expires_at:
                return self._cache
            return self._fetch_jwks_locked()

    def get_signing_key(self, kid: str) -> dict[str, Any] | None:
        if not isinstance(kid, str) or not kid:
            return None
        return self._find_key(self.get_jwks(), kid)

    def get_signing_key_with_refresh(self, kid: str) -> dict[str, Any] | None:
        """Return a cached key, or force a refresh for an unknown key.

        Forced refreshes are limited to one per ``refetch_cooldown``; a miss
        inside the window returns ``None`` without a fetch. An empty or expired
        cache is always fetched.
        """

        if not isinstance(kid, str) or not kid:
            return None
        with self._lock:
            cache_is_current = (
                self._cache is not None and self.clock() < self._cache_expires_at
            )
            if cache_is_current:
                key = self._find_key(self._cache, kid)
                if key is not None:
                    return key

            if cache_is_current and self._in_cooldown():
                return None

            if cache_is_current:
                # Set before the fetch so a failed fetch also starts the cooldown.
                self._last_forced_fetch = self.clock()
            refreshed = self._fetch_jwks_locked()
            return self._find_key(refreshed, kid)

    def _in_cooldown(self) -> bool:
        last = self._last_forced_fetch
        return last is not None and self.clock() - last < self.refetch_cooldown

    def invalidate(self) -> None:
        with self._lock:
            self._cache = None
            self._cache_expires_at = 0.0

    @staticmethod
    def _find_key(jwks: dict[str, Any], kid: str) -> dict[str, Any] | None:
        keys = jwks.get("keys")
        if not isinstance(keys, list):
            return None
        for key in keys:
            if isinstance(key, dict) and key.get("kid") == kid:
                return key
        return None

    def _fetch_jwks_locked(self) -> dict[str, Any]:
        try:
            response = requests.get(self.jwks_url, timeout=self.timeout)
            response.raise_for_status()
            data = response.json()
        except (requests.RequestException, ValueError) as exc:
            raise JWKSUnavailableError(
                "The authorization server signing keys are unavailable"
            ) from exc

        if not isinstance(data, dict) or not isinstance(data.get("keys"), list):
            raise JWKSUnavailableError(
                "The authorization server returned an invalid JWKS document"
            )
        if not all(isinstance(key, dict) for key in data["keys"]):
            raise JWKSUnavailableError(
                "The authorization server returned an invalid JWKS document"
            )

        self._cache = data
        self._cache_expires_at = self.clock() + self.cache_ttl
        return data
