# SPDX-License-Identifier: Elastic-2.0
"""Unit tests for allye_mcp.infrastructure.config — Settings loading and validation."""

from __future__ import annotations

import json

import pytest
from pydantic import ValidationError

from allye_mcp.infrastructure.config import Settings

HTTP_OAUTH_SETTINGS = {
    "api_url": "https://allye-api.internal",
    "auth_server_url": "https://api.allye.app/oauth/v2",
    "jwks_url": "https://api.allye.app/oauth/v2/jwks",
    "mcp_client_id": "allye-mcp-internal",
    "mcp_client_secret": "service-secret",
    "mcp_resource": "https://mcp.allye.app/mcp",
    "internal_resource": "https://api.allye.app/internal/mcp",
    "allowed_origins": ["https://allye.app"],
}


class TestSettingsDefaults:
    """Test default values."""

    def test_default_api_url(self):
        s = Settings()
        assert s.api_url == "https://api.allye.app"

    def test_default_timeout(self):
        s = Settings()
        assert s.http_timeout == 30.0

    def test_default_log_level(self):
        s = Settings()
        assert s.log_level == "INFO"

    def test_default_transport_mode(self):
        s = Settings()
        assert s.transport_mode == "stdio"

    def test_default_http_host(self):
        s = Settings()
        assert s.http_host == "127.0.0.1"

    def test_default_http_port(self):
        s = Settings()
        assert s.http_port == 3000


class TestSettingsFromEnv:
    """Test loading from environment variables."""

    def test_api_url_from_env(self, monkeypatch):
        monkeypatch.setenv("ALLYE_API_URL", "https://custom-api.example.com")
        s = Settings()
        assert s.api_url == "https://custom-api.example.com"

    def test_http_timeout_from_env(self, monkeypatch):
        monkeypatch.setenv("ALLYE_HTTP_TIMEOUT", "60")
        s = Settings()
        assert s.http_timeout == 60.0

    def test_log_level_from_env(self, monkeypatch):
        monkeypatch.setenv("ALLYE_LOG_LEVEL", "debug")
        s = Settings()
        assert s.log_level == "DEBUG"

    def test_http_transport_from_env_requires_complete_oauth_configuration(
        self, monkeypatch
    ):
        monkeypatch.setenv("ALLYE_TRANSPORT_MODE", "http")
        for name, value in HTTP_OAUTH_SETTINGS.items():
            encoded = json.dumps(value) if isinstance(value, list) else value
            monkeypatch.setenv(f"ALLYE_{name.upper()}", encoded)
        s = Settings()
        assert s.transport_mode == "http"
        assert s.mcp_resource == "https://mcp.allye.app/mcp"
        assert s.allowed_origins == ["https://allye.app"]


class TestSettingsValidation:
    """Test validation rules."""

    def test_invalid_log_level_rejected(self):
        with pytest.raises(ValidationError, match="Invalid log level"):
            Settings(log_level="TRACE")

    def test_log_level_case_insensitive(self):
        s = Settings(log_level="warning")
        assert s.log_level == "WARNING"

    def test_all_valid_log_levels(self):
        for level in ("CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"):
            s = Settings(log_level=level)
            assert s.log_level == level

    def test_invalid_api_url_rejected(self):
        with pytest.raises(ValidationError):
            Settings(api_url="not-a-url")

    def test_valid_api_url_accepted(self):
        s = Settings(api_url="http://localhost:3000")
        assert s.api_url == "http://localhost:3000"

    @pytest.mark.parametrize("transport_mode", ["http", "both"])
    def test_network_transport_rejects_implicit_public_api_url(self, transport_mode):
        settings = dict(HTTP_OAUTH_SETTINGS)
        settings["api_url"] = ""
        with pytest.raises(ValidationError, match="api_url"):
            Settings(transport_mode=transport_mode, **settings)

    def test_invalid_transport_mode_rejected(self):
        with pytest.raises(ValidationError):
            Settings(transport_mode="grpc")

    def test_http_transport_rejects_missing_service_configuration(self):
        missing = {
            name: [] if name == "allowed_origins" else ""
            for name in HTTP_OAUTH_SETTINGS
        }
        with pytest.raises(ValidationError):
            Settings(transport_mode="http", **missing)

    def test_http_validation_error_hides_service_secret(self):
        settings = dict(HTTP_OAUTH_SETTINGS)
        canary = "oauth-client-secret-canary"
        settings["mcp_client_secret"] = canary
        settings["jwks_url"] = ""

        with pytest.raises(ValidationError) as captured:
            Settings(transport_mode="http", **settings)

        assert canary not in str(captured.value)
        assert "input_value" not in str(captured.value)

    def test_http_transport_accepts_complete_service_configuration(self):
        settings = Settings(transport_mode="http", **HTTP_OAUTH_SETTINGS)
        assert settings.internal_resource == "https://api.allye.app/internal/mcp"

    def test_http_transport_rejects_missing_origin_allowlist(self):
        settings = dict(HTTP_OAUTH_SETTINGS)
        settings["allowed_origins"] = []
        with pytest.raises(ValidationError, match="allowed_origins"):
            Settings(transport_mode="http", **settings)

    def test_http_transport_rejects_origin_with_path(self):
        settings = dict(HTTP_OAUTH_SETTINGS)
        settings["allowed_origins"] = ["https://allye.app/not-an-origin"]
        with pytest.raises(ValidationError, match="URL origins"):
            Settings(transport_mode="http", **settings)
