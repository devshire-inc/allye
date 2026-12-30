# SPDX-License-Identifier: Elastic-2.0
"""Unit tests for allye_mcp.infrastructure.logging — sensitive data sanitization."""

from __future__ import annotations

import logging

from allye_mcp.infrastructure.logging import (
    _SensitiveJsonFormatter,
    _SensitiveTextFormatter,
    configure_logging,
)


class TestSensitiveJsonFormatter:
    """Test JSON formatter sanitization."""

    def _make_record(self, msg="test", **kwargs):
        record = logging.LogRecord(
            name="test",
            level=logging.INFO,
            pathname="",
            lineno=0,
            msg=msg,
            args=(),
            exc_info=None,
        )
        for k, v in kwargs.items():
            setattr(record, k, v)
        return record

    def test_sanitizes_fnx_token_in_string_field(self):
        fmt = _SensitiveJsonFormatter()
        record = self._make_record()
        log_record = {}
        record.token = "fnx_abcdefghij1234567890verylong"
        fmt.add_fields(log_record, record, {})
        assert log_record.get("token") == "[redacted]"

    def test_sanitizes_pat_token_in_string_field(self):
        fmt = _SensitiveJsonFormatter()
        record = self._make_record()
        log_record = {}
        record.secret = "pat_secretvalue12345678end1"
        fmt.add_fields(log_record, record, {})
        assert log_record.get("secret") == "[redacted]"

    def test_does_not_sanitize_normal_strings(self):
        fmt = _SensitiveJsonFormatter()
        record = self._make_record()
        log_record = {}
        record.safe_field = "hello world"
        fmt.add_fields(log_record, record, {})
        assert log_record.get("safe_field") == "hello world"

    def test_sanitizes_nested_dict(self):
        fmt = _SensitiveJsonFormatter()
        result = fmt._sanitize({"key": "fnx_abcdefghij1234567890verylong"})
        assert result["key"] == "[redacted]"

    def test_sanitizes_list(self):
        fmt = _SensitiveJsonFormatter()
        result = fmt._sanitize(["fnx_abcdefghij1234567890verylong", "safe"])
        assert result[0] == "[redacted]"
        assert result[1] == "safe"

    def test_no_part_of_a_token_inside_a_text_is_logged(self):
        fmt = _SensitiveJsonFormatter()
        text = "call with fnx_0123456789ab.secretpart and alyh_abcdefgh1234 failed"
        assert fmt._sanitize(text) == "call with [redacted] and [redacted] failed"
        jwt = "eyJhbGciOiJ.eyJzdWIiOiI.c2lnbmF0dXJl"
        assert fmt._sanitize(f"Bearer {jwt}") == "Bearer [redacted]"
        assert fmt._sanitize("compat_mode is on") == "compat_mode is on"

    def test_adds_level_and_logger_fields(self):
        fmt = _SensitiveJsonFormatter()
        record = self._make_record()
        log_record = {}
        fmt.add_fields(log_record, record, {})
        assert log_record["level"] == "info"
        assert log_record["logger"] == "test"

    def test_non_string_passthrough(self):
        fmt = _SensitiveJsonFormatter()
        assert fmt._sanitize(42) == 42
        assert fmt._sanitize(None) is None
        assert fmt._sanitize(True) is True


class TestSensitiveTextFormatter:
    """Test text formatter sanitization."""

    def test_sanitizes_dict_args(self):
        fmt = _SensitiveTextFormatter(fmt="%(message)s")
        # Python 3.14 changed LogRecord.__init__ to index dict args with args[0],
        # so we can't pass a dict directly via constructor. Instead, create the
        # record with tuple args then manually set .args to the dict afterward.
        record = logging.LogRecord(
            name="test",
            level=logging.INFO,
            pathname="",
            lineno=0,
            msg="Token: %(token)s",
            args=("placeholder",),
            exc_info=None,
        )
        record.args = {"token": "fnx_abcdefghij1234567890verylong"}
        result = fmt.format(record)
        assert result == "Token: [redacted]"

    def test_sanitizes_tuple_args(self):
        fmt = _SensitiveTextFormatter(fmt="%(message)s")
        record = logging.LogRecord(
            name="test",
            level=logging.INFO,
            pathname="",
            lineno=0,
            msg="Token: %s",
            args=("fnx_abcdefghij1234567890verylong",),
            exc_info=None,
        )
        result = fmt.format(record)
        assert result == "Token: [redacted]"

    def test_does_not_sanitize_normal_string(self):
        fmt = _SensitiveTextFormatter(fmt="%(message)s")
        record = logging.LogRecord(
            name="test",
            level=logging.INFO,
            pathname="",
            lineno=0,
            msg="Value: %s",
            args=("hello",),
            exc_info=None,
        )
        result = fmt.format(record)
        assert result == "Value: hello"


class TestConfigureLogging:
    """Test configure_logging function."""

    def teardown_method(self):
        # Reset root logger
        root = logging.getLogger()
        root.handlers.clear()
        root.setLevel(logging.WARNING)

    def test_sets_log_level(self):
        configure_logging(level="DEBUG")
        root = logging.getLogger()
        assert root.level == logging.DEBUG

    def test_adds_handler(self):
        configure_logging(level="INFO")
        root = logging.getLogger()
        assert len(root.handlers) == 1

    def test_clears_existing_handlers(self):
        root = logging.getLogger()
        root.addHandler(logging.StreamHandler())
        root.addHandler(logging.StreamHandler())
        configure_logging(level="INFO")
        assert len(root.handlers) == 1

    def test_production_uses_json_formatter(self, monkeypatch):
        monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")
        configure_logging(level="INFO")
        root = logging.getLogger()
        formatter = root.handlers[0].formatter
        assert isinstance(formatter, _SensitiveJsonFormatter)

    def test_dev_uses_text_formatter(self, monkeypatch):
        monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
        monkeypatch.delenv("PRODUCTION", raising=False)
        configure_logging(level="INFO")
        root = logging.getLogger()
        formatter = root.handlers[0].formatter
        assert isinstance(formatter, _SensitiveTextFormatter)

    def test_suppresses_aiohttp_access_logs(self):
        configure_logging(level="INFO")
        aiohttp_logger = logging.getLogger("aiohttp.access")
        assert aiohttp_logger.level == logging.WARNING

    def test_suppresses_urllib3_request_urls_even_at_debug(self):
        configure_logging(level="DEBUG")
        assert logging.getLogger("urllib3").level == logging.WARNING
