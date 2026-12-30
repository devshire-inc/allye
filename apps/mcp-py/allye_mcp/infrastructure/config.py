# SPDX-License-Identifier: Elastic-2.0
"""Configuration helpers for the Allye MCP server."""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, HttpUrl, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """All configuration knobs consumed by the server."""

    api_url: str = Field(
        default="",
        description="Base URL for the Allye API.",
    )
    kb_base_url: str = Field(
        default="",
        description=(
            "Public base URL of the knowledge base web app (scheme, host and "
            "base path). Page URLs given to the kb tool must start with it; "
            "empty means page URLs are refused."
        ),
    )
    http_timeout: float = Field(
        default=30.0, description="Default HTTP timeout in seconds."
    )
    log_level: str = Field(default="INFO", description="Root log level.")
    transport_mode: Literal["stdio", "http", "both"] = Field(
        default="stdio",
        description="Active transport mode: stdio, http or both.",
    )
    http_host: str = Field(default="127.0.0.1", description="HTTP bind host.")
    http_port: int = Field(
        default=3000, description="HTTP port when running with network transport."
    )

    # OAuth Resource Server settings
    auth_server_url: str = Field(
        default="",
        description="URL of the OAuth Authorization Server (allye-api).",
    )
    jwks_url: str = Field(
        default="",
        description="JWKS endpoint URL for JWT validation.",
    )
    mcp_resource: str = Field(
        default="",
        description="Canonical public MCP resource and access-token audience.",
    )
    internal_resource: str = Field(
        default="",
        description="Private allye-api audience for the MCP service credential.",
    )
    allowed_origins: list[str] = Field(
        default_factory=list,
        description="Browser origins permitted to call the MCP resource.",
    )
    jwks_cache_ttl: int = Field(
        default=3600,
        description="JWKS cache TTL in seconds.",
    )
    jwks_refetch_cooldown_seconds: float = Field(
        default=10.0,
        ge=0,
        description=(
            "Minimum seconds between forced JWKS refetches for unknown key ids."
        ),
    )
    mcp_client_id: str = Field(
        default="",
        description="OAuth client ID for client_credentials grant.",
    )
    mcp_client_secret: str = Field(
        default="",
        description="OAuth client secret for client_credentials grant.",
    )

    model_config = SettingsConfigDict(
        populate_by_name=True,
        env_prefix="ALLYE_",
        env_file=".env",
        env_file_encoding="utf-8",
        hide_input_in_errors=True,
    )

    @field_validator("log_level")
    @classmethod
    def _validate_level(cls, value: str) -> str:
        upper = value.upper()
        allowed = {"CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"}
        if upper not in allowed:
            raise ValueError(f"Invalid log level '{value}'. Allowed: {sorted(allowed)}")
        return upper

    @field_validator("api_url")
    @classmethod
    def _validate_api_url(cls, value: str) -> str:
        if value:
            HttpUrl(value)
        return value

    @field_validator("kb_base_url")
    @classmethod
    def _validate_kb_base_url(cls, value: str) -> str:
        if value and value.strip():
            # Local import: the domain helper imports the API client package.
            from allye_mcp.domain.kb_common import base_url_problem

            problem = base_url_problem(value)
            if problem is not None:
                raise ValueError(f"Invalid ALLYE_KB_BASE_URL: {problem}")
        return value

    @model_validator(mode="after")
    def _validate_http_oauth_configuration(self) -> "Settings":
        if self.transport_mode == "stdio":
            if not self.api_url:
                self.api_url = "https://api.allye.app"
            return self

        required = {
            "api_url": self.api_url,
            "auth_server_url": self.auth_server_url,
            "jwks_url": self.jwks_url,
            "mcp_client_id": self.mcp_client_id,
            "mcp_client_secret": self.mcp_client_secret,
            "mcp_resource": self.mcp_resource,
            "internal_resource": self.internal_resource,
        }
        missing = [name for name, value in required.items() if not value.strip()]
        if missing:
            raise ValueError(
                "HTTP transport requires OAuth settings: " + ", ".join(missing)
            )

        if not self.allowed_origins:
            raise ValueError("HTTP transport requires OAuth settings: allowed_origins")

        for name in (
            "api_url",
            "auth_server_url",
            "jwks_url",
            "mcp_resource",
            "internal_resource",
        ):
            HttpUrl(getattr(self, name))
        for origin in self.allowed_origins:
            parsed = HttpUrl(origin)
            if parsed.path not in (None, "/") or parsed.query or parsed.fragment:
                raise ValueError("allowed_origins entries must be URL origins")
        return self


@lru_cache(maxsize=1)
def load_settings() -> Settings:
    """Load settings from environment / .env file (cached)."""

    return Settings()  # type: ignore[call-arg]
