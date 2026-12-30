# SPDX-License-Identifier: Elastic-2.0
"""Tests for api_catalog formatter — pure functions, no mocks needed."""

from allye_mcp.application.formatters.api_catalog import (
    _format_api_detail,
    _format_api_item,
    _format_api_search_result,
)


# ---------------------------------------------------------------------------
# _format_api_search_result
# ---------------------------------------------------------------------------
class TestFormatApiSearchResult:
    def test_basic_result(self):
        api = {
            "title": "Users API",
            "slug": "users-api",
            "lifecycle_status": "active",
        }
        out = _format_api_search_result(api)
        assert "🔗 **Users API**" in out
        assert "Slug: users-api" in out
        assert "Status: active" in out

    def test_with_similarity(self):
        api = {"title": "Auth API", "slug": "auth", "similarity": 0.85}
        out = _format_api_search_result(api)
        assert "85% match" in out

    def test_no_similarity(self):
        api = {"title": "Auth API", "slug": "auth"}
        out = _format_api_search_result(api)
        assert "match" not in out

    def test_long_description_truncated(self):
        api = {
            "title": "API",
            "slug": "api",
            "description": "x" * 200,
        }
        out = _format_api_search_result(api)
        assert "..." in out
        # Should truncate to 150 + ...
        assert "x" * 150 in out

    def test_short_description_not_truncated(self):
        api = {"title": "API", "slug": "api", "description": "short desc"}
        out = _format_api_search_result(api)
        assert "short desc" in out
        assert "..." not in out

    def test_team_info(self):
        api = {
            "title": "API",
            "slug": "api",
            "team": {"id": "t-1", "name": "Backend Team", "prefix": "BE"},
        }
        out = _format_api_search_result(api)
        assert "Team: Backend Team [BE] (t-1)" in out.splitlines()

    def test_team_not_dict_ignored(self):
        api = {"title": "API", "slug": "api", "team": "not-a-dict"}
        out = _format_api_search_result(api)
        assert "Team:" not in out

    def test_matched_endpoint(self):
        api = {
            "title": "API",
            "slug": "api",
            "matchedEndpoint": {
                "method": "get",
                "path": "/users",
                "summary": "List users",
            },
        }
        out = _format_api_search_result(api)
        assert "**GET /users**" in out
        assert "List users" in out

    def test_matched_endpoint_without_summary(self):
        api = {
            "title": "API",
            "slug": "api",
            "matchedEndpoint": {"method": "post", "path": "/items"},
        }
        out = _format_api_search_result(api)
        assert "**POST /items**" in out
        assert "└─" not in out

    def test_current_version(self):
        api = {
            "title": "API",
            "slug": "api",
            "current_version": {"version": "2.1.0"},
        }
        out = _format_api_search_result(api)
        assert "Version: 2.1.0" in out

    def test_defaults_for_missing_fields(self):
        out = _format_api_search_result({})
        assert "Untitled API" in out
        assert "Status: unknown" in out


# ---------------------------------------------------------------------------
# _format_api_item
# ---------------------------------------------------------------------------
class TestFormatApiItem:
    def test_basic_item(self):
        api = {
            "id": "abc-123",
            "title": "Orders API",
            "slug": "orders",
            "lifecycle_status": "deprecated",
        }
        out = _format_api_item(api)
        assert "📦 **Orders API**" in out
        assert "ID: abc-123" in out
        assert "Slug: orders" in out
        assert "Status: deprecated" in out

    def test_with_tags(self):
        api = {
            "title": "API",
            "slug": "api",
            "tags": ["rest", "v2"],
        }
        out = _format_api_item(api)
        assert "Tags: rest, v2" in out

    def test_empty_tags_not_shown(self):
        api = {"title": "API", "slug": "api", "tags": []}
        out = _format_api_item(api)
        assert "Tags:" not in out

    def test_team_and_version(self):
        api = {
            "title": "API",
            "slug": "api",
            "team": {"id": "t-2", "name": "DevOps"},
            "current_version": {"version": "1.0"},
        }
        out = _format_api_item(api)
        assert "Team: DevOps (t-2)" in out.splitlines()
        assert "Version: 1.0" in out

    def test_defaults(self):
        out = _format_api_item({})
        assert "Untitled API" in out
        assert "ID: N/A" in out
        assert "Status: unknown" in out


# ---------------------------------------------------------------------------
# _format_api_detail
# ---------------------------------------------------------------------------
class TestFormatApiDetail:
    def test_basic_detail(self):
        api = {
            "id": "det-1",
            "title": "Payment API",
            "slug": "payment",
            "lifecycle_status": "active",
        }
        out = _format_api_detail(api)
        assert "📚 **Payment API**" in out
        assert "ID: det-1" in out
        assert "Slug: payment" in out
        assert "Status: active" in out

    def test_with_description(self):
        api = {
            "title": "API",
            "slug": "api",
            "description": "Handles payments",
        }
        out = _format_api_detail(api)
        assert "**Description:**" in out
        assert "Handles payments" in out

    def test_no_description(self):
        api = {"title": "API", "slug": "api"}
        out = _format_api_detail(api)
        assert "**Description:**" not in out

    def test_with_tags(self):
        api = {"title": "API", "slug": "api", "tags": ["graphql"]}
        out = _format_api_detail(api)
        assert "Tags: graphql" in out

    def test_with_endpoints(self):
        api = {
            "title": "API",
            "slug": "api",
            "current_version": {
                "version": "3.0",
                "openapi_version": "3.1.0",
                "endpoint_embeddings": [
                    {"method": "get", "path": "/items", "summary": "List items"},
                    {"method": "post", "path": "/items"},
                ],
            },
        }
        out = _format_api_detail(api)
        assert "Version: 3.0" in out
        assert "OpenAPI: 3.1.0" in out
        assert "Endpoints: 2" in out
        assert "**GET** /items - List items" in out
        assert "**POST** /items" in out

    def test_endpoints_truncated_at_10(self):
        endpoints = [{"method": "get", "path": f"/ep{i}"} for i in range(15)]
        api = {
            "title": "API",
            "slug": "api",
            "current_version": {
                "version": "1.0",
                "endpoint_embeddings": endpoints,
            },
        }
        out = _format_api_detail(api)
        assert "... and 5 more endpoints" in out

    def test_with_environments(self):
        api = {
            "title": "API",
            "slug": "api",
            "environments": [
                {"name": "Production", "base_url": "https://api.example.com"},
                {"name": "Staging", "base_url": "https://staging.example.com"},
            ],
        }
        out = _format_api_detail(api)
        assert "**Environments:**" in out
        assert "Production: https://api.example.com" in out
        assert "Staging: https://staging.example.com" in out

    def test_with_permissions(self):
        api = {
            "title": "API",
            "slug": "api",
            "permissions": {
                "canEdit": True,
                "canDelete": True,
                "canPublish": False,
                "canManageVersions": True,
            },
        }
        out = _format_api_detail(api)
        assert "✅ Edit" in out
        assert "✅ Delete" in out
        assert "Publish" not in out or "✅ Publish" not in out
        assert "✅ Manage Versions" in out

    def test_defaults(self):
        out = _format_api_detail({})
        assert "Untitled API" in out
        assert "ID: N/A" in out


# ---- ALY-16 [BR-10]: the API team line comes from the one helper ----


def test_api_detail_team_line_and_team_without_id():
    team = {"id": "t-1", "name": "Backend", "prefix": "BE"}
    out = _format_api_detail({"title": "A", "team": team})
    assert [line for line in out.splitlines() if line.startswith("Team:")] == [
        "Team: Backend [BE] (t-1)"
    ]
    # No id, no team line (BR-10: the helper needs the team id).
    assert "Team:" not in _format_api_item({"title": "A", "team": {"name": "X"}})
