# SPDX-License-Identifier: Elastic-2.0
"""One log event and one counter increment per MCP-created 503 (ALY-25).

Only the site that *creates* a 503 calls :func:`record_503`; layers that merely
re-raise an existing :class:`McpHttpError` must not, so each 503 is counted once.
"""

from __future__ import annotations

import logging
import re
import threading
from collections import Counter
from typing import Any, Dict, Iterator, List, Optional, Tuple
from uuid import uuid4

import requests
import urllib3

SERVICE = "allye-mcp"
METRICS = "allye_mcp.metrics"
METRIC_503 = "allye_503_total"

# Sites ------------------------------------------------------------------
SITE_API_CLIENT = "api_client"
SITE_HTTP_CLIENT = "http_client"
SITE_TOKEN_ENDPOINT = "token_endpoint"
SITE_TRANSPORT_AUTH = "transport_auth"
SITE_TRANSPORT_GRANT = "transport_grant"
SITES = frozenset(
    {
        SITE_API_CLIENT,
        SITE_HTTP_CLIENT,
        SITE_TOKEN_ENDPOINT,
        SITE_TRANSPORT_AUTH,
        SITE_TRANSPORT_GRANT,
    }
)

# Causes: the request never reached the API --------------------------------
CAUSE_CREDENTIALS_MISSING = "credentials_missing"
CAUSE_PRINCIPAL_INCOMPLETE = "principal_incomplete"
CAUSE_TOKEN_ENDPOINT_UNREACHABLE = "token_endpoint_unreachable"
CAUSE_TOKEN_ENDPOINT_REFUSED = "token_endpoint_refused"
CAUSE_TOKEN_ENDPOINT_INVALID = "token_endpoint_invalid"
CAUSE_CONNECT_ERROR = "connect_error"
CAUSE_CONNECT_TIMEOUT = "connect_timeout"

# Causes: the request may have been processed ------------------------------
CAUSE_READ_TIMEOUT = "read_timeout"
CAUSE_CONNECTION_DROPPED = "connection_dropped"
CAUSE_REQUEST_ERROR = "request_error"
CAUSE_API_5XX = "api_5xx"
CAUSE_API_3XX = "api_3xx"
CAUSE_API_401_NO_CODE = "api_401_no_code"
CAUSE_INVALID_BODY = "invalid_body"
CAUSE_BOUNDARY_AUTH_UNAVAILABLE = "boundary_auth_unavailable"
CAUSE_BOUNDARY_CODE_MISMATCH = "boundary_code_mismatch"
CAUSE_SERVICE_CREDENTIAL_REFUSED = "service_credential_refused"

# Causes: local to the transport, no API call involved ---------------------
CAUSE_JWKS_UNAVAILABLE = "jwks_unavailable"
CAUSE_JWT_VALIDATOR_ERROR = "jwt_validator_error"
CAUSE_GRANT_CHECK_ERROR = "grant_check_error"
CAUSE_GRANT_RESPONSE_INVALID = "grant_response_invalid"

PRE_SEND_CAUSES = frozenset(
    {
        CAUSE_CREDENTIALS_MISSING,
        CAUSE_PRINCIPAL_INCOMPLETE,
        CAUSE_TOKEN_ENDPOINT_UNREACHABLE,
        CAUSE_TOKEN_ENDPOINT_REFUSED,
        CAUSE_TOKEN_ENDPOINT_INVALID,
        CAUSE_CONNECT_ERROR,
        CAUSE_CONNECT_TIMEOUT,
    }
)
AMBIGUOUS_CAUSES = frozenset(
    {
        CAUSE_READ_TIMEOUT,
        CAUSE_CONNECTION_DROPPED,
        CAUSE_REQUEST_ERROR,
        CAUSE_API_5XX,
        CAUSE_API_3XX,
        CAUSE_API_401_NO_CODE,
        CAUSE_INVALID_BODY,
        CAUSE_BOUNDARY_AUTH_UNAVAILABLE,
        CAUSE_BOUNDARY_CODE_MISMATCH,
        CAUSE_SERVICE_CREDENTIAL_REFUSED,
    }
)
_ALL_CAUSES: frozenset = frozenset()
TRANSPORT_LOCAL_CAUSES = frozenset(
    {
        CAUSE_JWKS_UNAVAILABLE,
        CAUSE_JWT_VALIDATOR_ERROR,
        CAUSE_GRANT_CHECK_ERROR,
        CAUSE_GRANT_RESPONSE_INVALID,
    }
)

_ALL_CAUSES = PRE_SEND_CAUSES | AMBIGUOUS_CAUSES | TRANSPORT_LOCAL_CAUSES

_COUNTS: "Counter[Tuple[str, str, str]]" = Counter()
_COUNTS_LOCK = threading.Lock()
_metrics_logger = logging.getLogger(METRICS)
_MAX_CHAIN = 8


def new_request_id() -> str:
    """Per-call request id, same format as the HttpClient default."""

    return f"mcp-request-{uuid4()}"


# Redaction ---------------------------------------------------------------
_REDACTIONS: List[Tuple["re.Pattern[str]", str]] = [
    # URL userinfo (scheme://user:pw@host).
    (re.compile(r"(?i)(://)[^/\s@]*@"), r"\1[REDACTED]@"),
    # Header forms: the value runs to the end of the line.
    (
        re.compile(
            r"(?im)\b(proxy-authorization|authorization|set-cookie|cookie|x-allye-[a-z-]+)"
            r"(\s*[:=]\s*).*$"
        ),
        r"\1\2[REDACTED]",
    ),
    # Percent-encoded forms are decoded-looking before the generic rules run.
    (re.compile(r"(?i)\bbearer(?:\s|%20|\+)+[^\s'\",;&]+"), "Bearer [REDACTED]"),
    # Query strings (and fragments) on full URLs and bare paths.
    (re.compile(r"(/[^\s?#'\"()]*)[?#][^\s'\"()]*"), r"\1"),
    (re.compile(r"#[^\s'\"()]*"), ""),
    (
        re.compile(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?"),
        "[REDACTED_JWT]",
    ),
    # key: "quoted value with spaces" up to the closing quote.
    (
        re.compile(
            r"(?i)\b(access[_-]token|refresh[_-]token|id[_-]token|client[_-]secret"
            r"|password|code)([\"']?\s*(?::|=|%3d)\s*)([\"'])[^\"']*\3"
        ),
        r"\1\2\3[REDACTED]\3",
    ),
    (
        re.compile(
            r"(?i)\b(access[_-]token|refresh[_-]token|id[_-]token|client[_-]secret"
            r"|password|code)([\"']?\s*(?::|=|%3d)\s*)[^\s&\"',}]+"
        ),
        r"\1\2[REDACTED]",
    ),
    (re.compile(r"\b(fnx|pat)_[A-Za-z0-9_-]+"), r"\1_[REDACTED]"),
]


def redact(text: str) -> str:
    """Strip URL query strings and token-shaped secrets from ``text``."""

    for pattern, replacement in _REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


_UNSAFE_CHARS = re.compile("[\x00-\x1f\x7f\u2028\u2029]")
_API_CODE = re.compile(r"^[A-Z0-9_]{1,64}$")
_MSG_LIMIT = 500
_FIELD_LIMIT = 200


def _clean(value: Any, limit: int = _MSG_LIMIT) -> str:
    """Single sanitizer for every logged field: no control chars, bounded size."""

    text = _UNSAFE_CHARS.sub(
        lambda m: f"\\x{ord(m.group()):02x}" if ord(m.group()) < 256 else " ",
        str(value),
    )
    return text if len(text) <= limit else text[:limit] + "...[truncated]"


def _path_only(endpoint: Optional[str]) -> Optional[str]:
    if endpoint is None:
        return None
    return endpoint.split("?", 1)[0].split("#", 1)[0]


# Exception chain ---------------------------------------------------------
def _chain(exc: BaseException) -> Iterator[BaseException]:
    """Walk ``exc``, its ``__cause__``/``__context__`` and wrapped reasons."""

    seen: set[int] = set()
    pending: List[BaseException] = [exc]
    while pending and len(seen) < _MAX_CHAIN:
        current = pending.pop(0)
        if id(current) in seen:
            continue
        seen.add(id(current))
        yield current
        reason = getattr(current, "reason", None)
        if isinstance(reason, BaseException):
            pending.append(reason)
        pending.extend(arg for arg in current.args if isinstance(arg, BaseException))
        if current.__cause__ is not None:
            pending.append(current.__cause__)
        if current.__context__ is not None:
            pending.append(current.__context__)


def _is_http_library_error(exc: BaseException) -> bool:
    module = type(exc).__module__ or ""
    return module.split(".", 1)[0] in ("requests", "urllib3")


def _describe(exc: BaseException) -> str:
    # requests/urllib3 messages embed the full URL (query, userinfo): class only.
    if _is_http_library_error(exc):
        return type(exc).__name__
    return _clean(f"{type(exc).__name__}: {redact(str(exc))}")


def classify_request_exception(exc: requests.RequestException) -> str:
    """Map a requests failure to a cause; anything uncertain is ambiguous."""

    if isinstance(exc, requests.ConnectTimeout):
        return CAUSE_CONNECT_TIMEOUT
    if isinstance(exc, requests.Timeout):
        return CAUSE_READ_TIMEOUT
    if isinstance(exc, requests.ConnectionError):
        for link in _chain(exc):
            if isinstance(
                link,
                (
                    urllib3.exceptions.NewConnectionError,
                    urllib3.exceptions.NameResolutionError,
                ),
            ):
                return CAUSE_CONNECT_ERROR
        return CAUSE_CONNECTION_DROPPED
    return CAUSE_REQUEST_ERROR


# Recording ---------------------------------------------------------------
def record_503(
    *,
    logger: logging.Logger,
    site: str,
    cause: str,
    request_id: str,
    method: Optional[str] = None,
    endpoint: Optional[str] = None,
    elapsed_ms: Optional[float] = None,
    status: Optional[int] = None,
    api_code: Optional[str] = None,
    exc: Optional[BaseException] = None,
) -> None:
    """Log one ERROR event, emit one metric event and count one 503."""

    site = site if site in SITES else "unknown"
    cause = cause if cause in _ALL_CAUSES else "unknown"
    path = _path_only(endpoint)
    fields: Dict[str, Any] = {
        "service": SERVICE,
        "site": site,
        "cause": cause,
        "request_id": _clean(request_id, _FIELD_LIMIT),
        "method": _clean(method.upper(), 16) if method else None,
        "endpoint": _clean(redact(path), _FIELD_LIMIT) if path is not None else None,
        "elapsed_ms": round(elapsed_ms, 1) if elapsed_ms is not None else None,
        "status": status,
        "api_code": (
            (api_code if _API_CODE.match(api_code) else "invalid") if api_code else None
        ),
    }
    if exc is not None:
        links = list(_chain(exc))
        fields["error_class"] = _clean(type(exc).__name__, _FIELD_LIMIT)
        fields["error_message"] = (
            "" if _is_http_library_error(exc) else _clean(redact(str(exc)))
        )
        fields["error_chain"] = _clean(
            " <- ".join(_describe(link) for link in links[1:])
        )

    parts = [
        f"{key}={value}"
        for key, value in fields.items()
        if key not in ("service", "error_chain", "error_message") and value is not None
    ]
    message = "MCP 503 " + " ".join(parts)
    if exc is not None:
        message += f" error={_describe(exc)}"
        if fields["error_chain"]:
            message += f" caused_by={fields['error_chain']}"
    logger.error("%s", message, extra=fields)

    with _COUNTS_LOCK:
        _COUNTS[(SERVICE, site, cause)] += 1
    _metrics_logger.info(
        METRIC_503,
        extra={"service": SERVICE, "site": site, "cause": cause, "value": 1},
    )


def allye_503_counts() -> Dict[Tuple[str, str, str], int]:
    """Snapshot of the process-local 503 counter."""

    with _COUNTS_LOCK:
        return dict(_COUNTS)


def reset_503_counts() -> None:
    with _COUNTS_LOCK:
        _COUNTS.clear()
