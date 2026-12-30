# SPDX-License-Identifier: Elastic-2.0
"""Request-scoped MCP authority and non-authoritative per-grant preferences."""

from __future__ import annotations

import hashlib
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Iterator


@dataclass(frozen=True, slots=True)
class McpPrincipal:
    """Immutable authority established for one verified, active MCP grant."""

    issuer: str
    user_id: str
    tenant_id: str
    client_id: str
    resource: str
    grant_id: str
    scopes: tuple[str, ...]
    expires_at: int


@dataclass
class SessionState:
    """Restart-safe-to-lose, non-authoritative state isolated by issuer and grant.

    There is no session team ([BR-01]); only the membership cache and the
    initialize instructions live here.
    """

    user_teams: list[dict[str, Any]] = field(default_factory=list)
    init_instructions: str | None = None
    last_access: float = field(default_factory=time.monotonic)


_current_principal: ContextVar[McpPrincipal | None] = ContextVar(
    "current_mcp_principal", default=None
)
_current_user_teams: ContextVar[list[dict[str, Any]] | None] = ContextVar(
    "current_mcp_user_teams", default=None
)
_current_session: ContextVar[SessionState | None] = ContextVar(
    "current_mcp_session", default=None
)

_session_store: dict[str, SessionState] = {}
_session_store_lock = threading.RLock()
_SESSION_TTL_SECONDS = 3600


def _principal_key(principal: McpPrincipal) -> str:
    binding = f"{principal.issuer}\0{principal.grant_id}".encode()
    return hashlib.sha256(binding).hexdigest()


def _cleanup_expired_locked() -> None:
    now = time.monotonic()
    expired = [
        key
        for key, state in _session_store.items()
        if now - state.last_access > _SESSION_TTL_SECONDS
    ]
    for key in expired:
        del _session_store[key]


def _bind_session(principal: McpPrincipal) -> SessionState:
    key = _principal_key(principal)
    with _session_store_lock:
        _cleanup_expired_locked()
        session = _session_store.get(key)
        if session is None:
            session = SessionState()
            _session_store[key] = session
        session.last_access = time.monotonic()
        return session


@contextmanager
def request_scope(principal: McpPrincipal) -> Iterator[None]:
    """Install one operation snapshot and reset every ContextVar in ``finally``.

    Only the principal, the membership cache and the session are installed;
    there is no team ([BR-01]).
    """

    session = _bind_session(principal)
    with _session_store_lock:
        selected_teams = list(session.user_teams)
    principal_token = _current_principal.set(principal)
    user_teams_token = _current_user_teams.set(selected_teams)
    session_token = _current_session.set(session)
    try:
        yield
    finally:
        _current_session.reset(session_token)
        _current_user_teams.reset(user_teams_token)
        _current_principal.reset(principal_token)


def get_request_principal() -> McpPrincipal | None:
    return _current_principal.get()


def get_session_state() -> SessionState | None:
    return _current_session.get()


def get_request_user_teams() -> list[dict[str, Any]]:
    return list(_current_user_teams.get() or [])


def set_request_user_teams(teams: list[dict[str, Any]]) -> None:
    session = _current_session.get()
    if session is None or _current_principal.get() is None:
        raise RuntimeError("A principal request scope is required")
    snapshot = list(teams)
    _current_user_teams.set(snapshot)
    with _session_store_lock:
        session.user_teams = snapshot
