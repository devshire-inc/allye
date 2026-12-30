# SPDX-License-Identifier: Elastic-2.0
"""Behavior of the MCP 503 observability helper (ALY-25 AC-02, AC-08, NFR-01)."""

from __future__ import annotations

import logging
import re
import socket

import pytest
import requests
import urllib3

from allye_mcp.infrastructure import observability as obs


class _Records(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records: list[logging.LogRecord] = []

    def emit(self, record):
        self.records.append(record)


@pytest.fixture
def sink():
    handler = _Records()
    loggers = [logging.getLogger("allye_mcp.test"), logging.getLogger(obs.METRICS)]
    previous = [logger.level for logger in loggers]
    for logger in loggers:
        logger.setLevel(logging.DEBUG)
        logger.addHandler(handler)
    obs.reset_503_counts()
    try:
        yield handler.records
    finally:
        for logger, level in zip(loggers, previous):
            logger.removeHandler(handler)
            logger.setLevel(level)
        obs.reset_503_counts()


def test_new_request_id_is_unique_and_prefixed():
    first, second = obs.new_request_id(), obs.new_request_id()
    assert re.fullmatch(r"mcp-request-[0-9a-f-]{36}", first)
    assert first != second


def test_cause_sets_are_closed_and_disjoint():
    assert obs.CAUSE_CONNECT_ERROR in obs.PRE_SEND_CAUSES
    assert obs.CAUSE_CONNECT_TIMEOUT in obs.PRE_SEND_CAUSES
    assert obs.CAUSE_READ_TIMEOUT in obs.AMBIGUOUS_CAUSES
    assert obs.CAUSE_API_5XX in obs.AMBIGUOUS_CAUSES
    assert obs.CAUSE_INVALID_BODY in obs.AMBIGUOUS_CAUSES
    assert not obs.PRE_SEND_CAUSES & obs.AMBIGUOUS_CAUSES
    assert obs.SERVICE == "allye-mcp"


def _connection_error_with(reason: Exception) -> requests.ConnectionError:
    pool_error = urllib3.exceptions.MaxRetryError(None, "/x", reason=reason)
    return requests.ConnectionError(pool_error)


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (requests.ConnectTimeout("connect"), "connect_timeout"),
        (requests.ReadTimeout("read"), "read_timeout"),
        (requests.Timeout("other"), "read_timeout"),
        (
            _connection_error_with(
                urllib3.exceptions.NewConnectionError(None, "refused")
            ),
            "connect_error",
        ),
        (
            _connection_error_with(
                urllib3.exceptions.NameResolutionError(
                    "nohost", None, socket.gaierror("dns")
                )
            ),
            "connect_error",
        ),
        (
            _connection_error_with(
                urllib3.exceptions.ProtocolError("Connection aborted.")
            ),
            "connection_dropped",
        ),
        (requests.ConnectionError("reset by peer"), "connection_dropped"),
        (requests.TooManyRedirects("loop"), "request_error"),
    ],
)
def test_classifies_request_exceptions(exc, expected):
    assert obs.classify_request_exception(exc) == expected


def test_connect_error_detected_through_cause_chain():
    try:
        try:
            raise urllib3.exceptions.NewConnectionError(None, "refused")
        except Exception as inner:
            raise requests.ConnectionError("wrapped") from inner
    except requests.ConnectionError as exc:
        assert obs.classify_request_exception(exc) == "connect_error"


def test_real_refused_connection_is_connect_error(refused_url):
    with pytest.raises(requests.RequestException) as raised:
        requests.get(f"{refused_url}/x", timeout=1)
    assert obs.classify_request_exception(raised.value) == "connect_error"


@pytest.mark.parametrize(
    ("text", "canary"),
    [
        ("GET https://api.allye.app/api/x?token=qcanary failed", "qcanary"),
        ("url: /api/tasks?code=pathcanary (Caused by X)", "pathcanary"),
        ("Authorization: Bearer bearercanary123", "bearercanary123"),
        ("jwt eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl here", "eyJzdWIi"),
        ('{"access_token": "atcanary"}', "atcanary"),
        ("refresh_token=rtcanary&x=1", "rtcanary"),
        ("client_secret=cscanary", "cscanary"),
        ("pat fnx_abcdefcanary and pat_ghijklcanary", "canary"),
    ],
)
def test_redact_strips_query_strings_and_secrets(text, canary):
    assert canary not in obs.redact(text)


def test_redact_keeps_the_path():
    assert "/api/memories/save" in obs.redact(
        "POST http://h/api/memories/save?x=1 timed out"
    )


def test_record_503_logs_one_error_with_fields_in_message_and_extra(sink):
    logger = logging.getLogger("allye_mcp.test")
    try:
        try:
            raise ValueError("inner Bearer innercanary")
        except ValueError as inner:
            raise requests.ReadTimeout(
                "Read timed out url: /api/memories/save?token=urlcanary"
            ) from inner
    except requests.ReadTimeout as exc:
        obs.record_503(
            logger=logger,
            site=obs.SITE_API_CLIENT,
            cause=obs.CAUSE_READ_TIMEOUT,
            request_id="mcp-request-abc",
            method="POST",
            endpoint="/api/memories/save?token=endpointcanary",
            elapsed_ms=30012.5,
            exc=exc,
        )

    errors = [r for r in sink if r.levelno == logging.ERROR]
    assert len(errors) == 1
    record = errors[0]
    message = record.getMessage()
    for expected in (
        "site=api_client",
        "cause=read_timeout",
        "request_id=mcp-request-abc",
        "method=POST",
        "endpoint=/api/memories/save",
        "elapsed_ms=30012",
        "ReadTimeout",
        "ValueError",
    ):
        assert expected in message
    assert record.request_id == "mcp-request-abc"
    assert record.site == "api_client"
    assert record.cause == "read_timeout"
    assert record.endpoint == "/api/memories/save"
    assert record.error_class == "ReadTimeout"
    assert "ValueError" in record.error_chain
    flat = message + repr(record.__dict__)
    for canary in ("urlcanary", "endpointcanary", "innercanary"):
        assert canary not in flat


def test_record_503_logs_api_status_and_code(sink):
    obs.record_503(
        logger=logging.getLogger("allye_mcp.test"),
        site=obs.SITE_API_CLIENT,
        cause=obs.CAUSE_API_5XX,
        request_id="mcp-request-x",
        method="GET",
        endpoint="/api/tasks",
        elapsed_ms=3.0,
        status=502,
        api_code="BAD_GATEWAY",
    )
    message = [r for r in sink if r.levelno == logging.ERROR][0].getMessage()
    assert "status=502" in message
    assert "api_code=BAD_GATEWAY" in message


def test_record_503_counts_once_and_emits_metric_event(sink):
    for _ in range(2):
        obs.record_503(
            logger=logging.getLogger("allye_mcp.test"),
            site=obs.SITE_TOKEN_ENDPOINT,
            cause=obs.CAUSE_TOKEN_ENDPOINT_REFUSED,
            request_id=obs.new_request_id(),
        )
    assert obs.allye_503_counts() == {
        ("allye-mcp", "token_endpoint", "token_endpoint_refused"): 2
    }
    metrics = [r for r in sink if r.name == obs.METRICS]
    assert len(metrics) == 2
    assert metrics[0].getMessage() == "allye_503_total"
    assert metrics[0].service == "allye-mcp"
    assert metrics[0].site == "token_endpoint"
    assert metrics[0].cause == "token_endpoint_refused"
    assert metrics[0].value == 1

    obs.reset_503_counts()
    assert obs.allye_503_counts() == {}


@pytest.mark.parametrize(
    ("text", "canary"),
    [
        ("GET http://user:pwcanary@host/api/x failed", "pwcanary"),
        ("Authorization: Basic authcanary\nnext", "authcanary"),
        ("proxy-authorization: Basic proxycanary", "proxycanary"),
        ("Cookie: sid=cookiecanary; a=b", "cookiecanary"),
        ("Set-Cookie: sid=setcanary", "setcanary"),
        ("X-Allye-Grant-Id: grantcanary", "grantcanary"),
        ('{"id_token": "idcanary"}', "idcanary"),
        ("access-token=dashcanary", "dashcanary"),
        ("password=pwdcanary", "pwdcanary"),
        ("code=codecanary&x=1", "codecanary"),
        ("bearer%20pctcanary", "pctcanary"),
        ("access_token%3Dpctkeycanary", "pctkeycanary"),
        ('"client_secret": "has spaces spacecanary"', "spacecanary"),
        ("GET /api/x#fragcanary", "fragcanary"),
    ],
)
def test_redact_covers_header_userinfo_encoded_and_quoted_forms(text, canary):
    assert canary not in obs.redact(text)


def _error_message(sink):
    [record] = [r for r in sink if r.levelno == logging.ERROR]
    return record


def test_log_injection_is_neutralised_and_api_code_allow_listed(sink):
    logger = logging.getLogger("allye_mcp.test")
    obs.record_503(
        logger=logger,
        site=obs.SITE_API_CLIENT,
        cause=obs.CAUSE_API_5XX,
        request_id="mcp-request-x\nFAKE REQID",
        method="GET",
        endpoint="/api/x\r\nFAKE ENDPOINT",
        api_code="BAD\nFAKE LINE",
        exc=ValueError("first\nFAKE EXC LINE\u2028more"),
    )
    obs.record_503(
        logger=logger,
        site=obs.SITE_API_CLIENT,
        cause=obs.CAUSE_API_5XX,
        request_id="r",
        api_code="A" * 5000,
        exc=ValueError("x" * 5000),
    )
    first, second = [r for r in sink if r.levelno == logging.ERROR]
    for record in (first, second):
        message = record.getMessage()
        assert "\n" not in message and "\r" not in message
        assert "\u2028" not in message
        assert len(message) < 1500
        for value in record.__dict__.values():
            if isinstance(value, str) and record.name == "allye_mcp.test":
                assert "\n" not in value
    assert first.api_code == "invalid"
    assert second.api_code == "invalid"
    assert "FAKE LINE" not in first.getMessage()


def test_record_503_http_library_messages_are_not_logged(sink):
    exc = requests.ConnectionError("HTTPSConnectionPool(host='h'): url: /x?t=libcanary")
    obs.record_503(
        logger=logging.getLogger("allye_mcp.test"),
        site=obs.SITE_API_CLIENT,
        cause=obs.CAUSE_CONNECTION_DROPPED,
        request_id="r",
        exc=exc,
    )
    record = _error_message(sink)
    assert "ConnectionError" in record.getMessage()
    assert "libcanary" not in record.getMessage() + repr(record.__dict__)


def test_unknown_site_and_cause_are_coerced(sink):
    obs.record_503(
        logger=logging.getLogger("allye_mcp.test"),
        site="made\nup",
        cause="whatever",
        request_id="r",
    )
    record = _error_message(sink)
    assert record.site == "unknown" and record.cause == "unknown"
    assert obs.allye_503_counts() == {("allye-mcp", "unknown", "unknown"): 1}
