# SPDX-License-Identifier: Elastic-2.0
"""HTTP client wrapper aligned with the Allye API."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Tuple
from urllib.parse import quote

import requests

from allye_mcp.infrastructure import observability as obs
from allye_mcp.domain.plan_limits import PLAN_LIMIT_CODE
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.http_client import (
    HttpClient,
    ServiceCredentialProvider,
)
from allye_mcp.infrastructure.request_context import get_request_principal

_BOUNDARY_ERRORS = {
    "MCP_GRANT_INVALID": (401, "The MCP grant is invalid or no longer active."),
    "MCP_INSUFFICIENT_SCOPE": (403, "The MCP grant does not permit this scope."),
    "MCP_FORBIDDEN": (403, "The MCP operation is not permitted."),
    "MCP_AUTH_UNAVAILABLE": (503, "The MCP authorization service is unavailable."),
}

# Business 403s (allye-api plan §6.7): the caller is authenticated but lacks a
# module permission, the resource belongs to another team, or the comment is
# someone else's, or the default team is not one of the caller's teams, or the
# plan is full. They are tool errors with an actionable hint, not grant
# failures; any other 403
# (no code, unknown code) stays ``MCP_FORBIDDEN``.
_BUSINESS_FORBIDDEN_CODES = frozenset(
    {
        "MISSING_PERMISSION",
        "FORBIDDEN_TEAM",
        "COMMENT_NOT_AUTHOR",
        "TEAM_NOT_MEMBER",
        # Knowledge base: the caller can read but not change (ALY-45).
        "KB_FORBIDDEN",
        # Hook pairing started over a PAT/STDIO connection (ALY-194).
        "HOOK_PAIRING_MCP_ONLY",
        # A creation refused by a plan limit (ALY-344).
        PLAN_LIMIT_CODE,
    }
)

# Query params the memory list accepts from callers (ALY-39 AC-02); anything
# else is refused before a request is made.
_MEMORY_LIST_FILTERS = frozenset({"limit", "offset", "query", "tags", "include_team"})

_logger = logging.getLogger("allye_mcp.api_client")


def _error_code(payload: Any) -> Optional[str]:
    """Best-effort ``code`` of an API error envelope, for logging only."""

    body: Any = payload
    if isinstance(payload, Mapping) and isinstance(payload.get("error"), Mapping):
        inner = payload["error"]
        body = inner["message"] if isinstance(inner.get("message"), Mapping) else inner
    code = body.get("code") if isinstance(body, Mapping) else None
    return code if isinstance(code, str) else None


_AVAILABILITY_CAUSES = frozenset(
    {
        obs.CAUSE_CONNECT_ERROR,
        obs.CAUSE_CONNECT_TIMEOUT,
        obs.CAUSE_CONNECTION_DROPPED,
        obs.CAUSE_REQUEST_ERROR,
        obs.CAUSE_API_5XX,
        obs.CAUSE_API_3XX,
        obs.CAUSE_INVALID_BODY,
    }
)


def _code_for_cause(cause: str, auth_dependency: bool) -> str:
    """503 code of a created error: business calls name the API, not the auth."""

    if not auth_dependency:
        if cause == obs.CAUSE_READ_TIMEOUT:
            return "ALLYE_API_TIMEOUT"
        if cause in _AVAILABILITY_CAUSES:
            return "ALLYE_API_UNAVAILABLE"
    return "MCP_AUTH_UNAVAILABLE"


def _peek_code(response: requests.Response) -> Optional[str]:
    try:
        return _error_code(response.json())
    except (ValueError, RecursionError):
        # Best-effort, logging only: a hostile body must not change the 503.
        return None


class AllyeApiError(RuntimeError):
    """Represents an error returned by the Allye API and its wire diagnostic."""

    def __init__(
        self,
        message: str,
        *,
        status_code: Optional[int] = None,
        code: Optional[str] = None,
        api_message: Optional[str] = None,
        details: Optional[Mapping[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.api_message = api_message
        self.details: Dict[str, Any] = dict(details) if details else {}


def _to_query_value(value: Any) -> Any:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (list, tuple, set)):
        return ",".join(str(item) for item in value)
    return value


def _strip_none(data: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        key: _to_query_value(value) for key, value in data.items() if value is not None
    }


@dataclass(slots=True)
class AllyeApiClient:
    """Facade used by tools to communicate with the REST API."""

    base_url: str
    personal_access_token: Optional[str] = field(repr=False)
    timeout: float = 30.0
    service_credentials: Optional[ServiceCredentialProvider] = field(
        default=None, repr=False
    )
    _http: HttpClient = field(init=False, repr=False)

    def __post_init__(self) -> None:
        headers: Dict[str, str] = {
            "User-Agent": "allye-mcp-py/0.1.0",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if self.personal_access_token:
            headers["Authorization"] = f"Bearer {self.personal_access_token}"

        object.__setattr__(
            self,
            "_http",
            HttpClient(
                base_url=self.base_url,
                timeout=self.timeout,
                default_headers=headers,
                service_credentials=self.service_credentials,
            ),
        )

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _build_params(
        self,
        *,
        required: Optional[Mapping[str, Any]] = None,
        optional: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {}

        if required:
            for key, value in required.items():
                if value is None:
                    raise ValueError(f"Missing required query parameter: {key}")
                params[key] = _to_query_value(value)

        if optional:
            for key, value in optional.items():
                if value is None:
                    continue
                params[key] = _to_query_value(value)

        return params

    def _request(
        self,
        method: str,
        endpoint: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        service_grant_id: Optional[str] = None,
        service_resource: Optional[str] = None,
        authenticate: bool = True,
        use_context_team: bool = True,
        auth_dependency: bool = False,
    ) -> Any:
        return self._request_traced(
            method,
            endpoint,
            params=params,
            json=json,
            headers=headers,
            service_grant_id=service_grant_id,
            service_resource=service_resource,
            authenticate=authenticate,
            use_context_team=use_context_team,
            auth_dependency=auth_dependency,
        )[0]

    def _request_traced(
        self,
        method: str,
        endpoint: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        service_grant_id: Optional[str] = None,
        service_resource: Optional[str] = None,
        authenticate: bool = True,
        use_context_team: bool = True,
        auth_dependency: bool = False,
    ) -> Tuple[Any, str]:
        """Like :meth:`_request`, also returning the last attempt's request id.

        ``auth_dependency`` marks calls whose failure is an authorization
        dependency failure (``check_grant``): their 503s stay
        ``MCP_AUTH_UNAVAILABLE`` instead of ``ALLYE_API_*``.
        """

        retried_service_credential = False
        while True:
            # One request id per attempt (the service-credential retry gets its own).
            request_id = obs.new_request_id()
            started = time.monotonic()

            def unavailable(
                cause: str,
                message: str,
                *,
                status: Optional[int] = None,
                api_code: Optional[str] = None,
                exc: Optional[BaseException] = None,
                code: Optional[str] = None,
            ) -> McpHttpError:
                obs.record_503(
                    logger=_logger,
                    site=obs.SITE_API_CLIENT,
                    cause=cause,
                    request_id=request_id,
                    method=method,
                    endpoint=endpoint,
                    elapsed_ms=(time.monotonic() - started) * 1000.0,
                    status=status,
                    api_code=api_code,
                    exc=exc,
                )
                return McpHttpError(
                    503,
                    code or _code_for_cause(cause, auth_dependency),
                    message,
                    request_id=request_id,
                    cause=cause,
                    reached_api=False if cause in obs.PRE_SEND_CAUSES else None,
                )

            def annotate(error: McpHttpError) -> McpHttpError:
                if error.request_id is None:
                    error.request_id = request_id
                return error

            try:
                response = self._http.request(
                    method,
                    endpoint,
                    params=params,
                    json=json,
                    headers={**(headers or {}), "X-Request-Id": request_id},
                    service_grant_id=service_grant_id,
                    service_resource=service_resource,
                    authenticate=authenticate,
                    use_context_team=use_context_team,
                )
            except McpHttpError as exc:
                raise annotate(exc)
            except requests.RequestException as exc:
                raise unavailable(
                    obs.classify_request_exception(exc),
                    "The Allye API is unavailable.",
                    exc=exc,
                ) from exc

            status = response.status_code
            if status == 204:
                return None, request_id

            peeked: Optional[str] = None
            if status >= 500 or 300 <= status < 400:
                # Parse first: a boundary code in the body is honored below.
                peeked = _peek_code(response)
                if peeked not in _BOUNDARY_ERRORS:
                    raise unavailable(
                        obs.CAUSE_API_5XX if status >= 500 else obs.CAUSE_API_3XX,
                        "The Allye API is unavailable.",
                        status=status,
                        api_code=peeked,
                    )

            try:
                payload: Any = response.json()
            except ValueError as exc:
                if status == 403:
                    raise McpHttpError(
                        403,
                        "MCP_FORBIDDEN",
                        "The MCP operation is not permitted.",
                        request_id=request_id,
                    ) from None
                if status == 401 or status >= 500 or 200 <= status < 400:
                    raise unavailable(
                        (
                            obs.CAUSE_API_401_NO_CODE
                            if status == 401
                            else obs.CAUSE_INVALID_BODY
                        ),
                        "The Allye API returned an invalid response.",
                        status=status,
                        exc=exc,
                    ) from exc
                raise AllyeApiError(
                    f"HTTP {response.status_code} calling {endpoint}",
                    status_code=response.status_code,
                ) from exc

            if 200 <= response.status_code < 300:
                if isinstance(payload, Mapping):
                    return payload.get("data", payload), request_id
                raise unavailable(
                    obs.CAUSE_INVALID_BODY,
                    "The Allye API returned an invalid response.",
                    status=status,
                )

            error_body: Any = payload
            if isinstance(payload, Mapping) and isinstance(
                payload.get("error"), Mapping
            ):
                inner = payload["error"]
                error_body = (
                    inner["message"]
                    if isinstance(inner.get("message"), Mapping)
                    else inner
                )

            code = error_body.get("code") if isinstance(error_body, Mapping) else None
            message = (
                error_body.get("message") if isinstance(error_body, Mapping) else None
            )
            api_message = message if isinstance(message, str) else None
            raw_details = (
                error_body.get("details") if isinstance(error_body, Mapping) else None
            )
            details = raw_details if isinstance(raw_details, Mapping) else None
            teams = error_body.get("teams") if isinstance(error_body, Mapping) else None
            if isinstance(teams, list) and not (details or {}).get("teams"):
                # The team-required interceptor sends ``teams`` at top level.
                details = {**(details or {}), "teams": teams}

            if code == "MCP_SERVICE_UNAUTHORIZED":
                if (
                    response.status_code == 401
                    and not retried_service_credential
                    and self.service_credentials is not None
                    and authenticate
                    and (
                        service_grant_id is not None
                        or get_request_principal() is not None
                    )
                ):
                    retried_service_credential = True
                    self._http.invalidate_service_token()
                    continue
                raise unavailable(
                    obs.CAUSE_SERVICE_CREDENTIAL_REFUSED,
                    "The internal service credential was refused.",
                    status=status,
                    api_code=code,
                    code="MCP_SERVICE_UNAUTHORIZED",
                )

            if isinstance(code, str) and code in _BOUNDARY_ERRORS:
                expected_status, safe_message = _BOUNDARY_ERRORS[code]
                if response.status_code != expected_status:
                    raise unavailable(
                        obs.CAUSE_BOUNDARY_CODE_MISMATCH,
                        "The API authorization response was inconsistent.",
                        status=status,
                        api_code=code,
                    )
                if expected_status == 503:
                    raise unavailable(
                        obs.CAUSE_BOUNDARY_AUTH_UNAVAILABLE,
                        safe_message,
                        status=status,
                        api_code=code,
                    )
                raise McpHttpError(
                    expected_status,
                    code,
                    safe_message,
                    "mcp:tools" if code == "MCP_INSUFFICIENT_SCOPE" else None,
                    request_id=request_id,
                    api_code=code,
                )

            if response.status_code == 403 and code not in _BUSINESS_FORBIDDEN_CODES:
                raise McpHttpError(
                    403,
                    "MCP_FORBIDDEN",
                    "The MCP operation is not permitted.",
                    request_id=request_id,
                    api_code=code if isinstance(code, str) else None,
                )

            if (
                response.status_code == 401
                or response.status_code >= 500
                or 300 <= response.status_code < 400
            ):
                raise unavailable(
                    (
                        obs.CAUSE_API_401_NO_CODE
                        if status == 401
                        else obs.CAUSE_API_5XX if status >= 500 else obs.CAUSE_API_3XX
                    ),
                    "The Allye API authentication boundary is unavailable.",
                    status=status,
                    api_code=code if isinstance(code, str) else None,
                )

            raise AllyeApiError(
                f"HTTP {response.status_code} calling {endpoint}: "
                f"{api_message or 'request failed'}",
                status_code=response.status_code,
                code=code if isinstance(code, str) else None,
                api_message=api_message,
                details=details,
            )

    def _request_with_team(
        self,
        method: str,
        endpoint: str,
        *,
        team_id: Optional[str] = None,
        params: Optional[Mapping[str, Any]] = None,
        json: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        headers: Dict[str, str] = {}
        if team_id:
            headers["X-Team-Id"] = team_id
        return self._request(
            method, endpoint, params=params, json=json, headers=headers or None
        )

    def _request_project(
        self,
        method: str,
        endpoint: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        """Project-entity request: never carries ``X-Team-Id`` ([BR-01]).

        The API authorizes projects, epics, specs and tasks by membership in
        the entity's team, so no team context is sent at all.
        """
        return self._request(
            method, endpoint, params=params, json=json, use_context_team=False
        )

    # ------------------------------------------------------------------
    # Knowledge base (``/api/kb``, ALY-42): the 15 routes delegated to the MCP.
    #
    # Page, space and spec references are passed through URL-quoted (the API
    # resolves UUIDs, short ids, space keys and spec keys). Authorization is
    # the API's, so no ``X-Team-Id`` is ever sent. Nothing here retries.
    # ------------------------------------------------------------------

    @staticmethod
    def _kb_params(**values: Any) -> Optional[Dict[str, Any]]:
        """Query dict without ``None``; lists stay lists so the key repeats."""
        params: Dict[str, Any] = {}
        for key, value in values.items():
            if value is None:
                continue
            if isinstance(value, bool):
                params[key] = "true" if value else "false"
            elif isinstance(value, (list, tuple)):
                params[key] = [str(item) for item in value]
            else:
                params[key] = value
        return params or None

    def _kb(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        return self._request(
            method,
            f"/api/kb/{path}",
            params=params,
            json=json,
            use_context_team=False,
        )

    def kb_list_spaces(self) -> Any:
        return self._kb("GET", "spaces")

    def kb_tree(
        self,
        space: str,
        *,
        parent: Optional[str] = None,
        depth: Optional[int] = None,
    ) -> Any:
        return self._kb(
            "GET",
            f"spaces/{self._ref(space)}/tree",
            params=self._kb_params(parent=parent, depth=depth),
        )

    def kb_get_page(self, page: str) -> Any:
        return self._kb("GET", f"pages/{self._ref(page)}")

    def kb_get_outline(self, page: str) -> Any:
        return self._kb("GET", f"pages/{self._ref(page)}/outline")

    def kb_get_section(
        self, page: str, *, path: List[str], index: Optional[int] = None
    ) -> Any:
        return self._kb(
            "GET",
            f"pages/{self._ref(page)}/section",
            params=self._kb_params(path=list(path), index=index),
        )

    def kb_search(
        self,
        *,
        q: str,
        space: Optional[str] = None,
        space_kind: Optional[str] = None,
        project: Optional[str] = None,
        under_page: Optional[str] = None,
        include_personal: Optional[bool] = None,
        limit: Optional[int] = None,
    ) -> Any:
        return self._kb(
            "GET",
            "search",
            params=self._kb_params(
                q=q,
                space=space,
                space_kind=space_kind,
                project=project,
                under_page=under_page,
                include_personal=include_personal,
                limit=limit,
            ),
        )

    def kb_backlinks(
        self,
        page: str,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> Any:
        return self._kb(
            "GET",
            f"pages/{self._ref(page)}/backlinks",
            params=self._kb_params(limit=limit, cursor=cursor),
        )

    def kb_spec_pages(
        self,
        spec: str,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> Any:
        return self._kb(
            "GET",
            f"specs/{self._ref(spec)}/pages",
            params=self._kb_params(limit=limit, cursor=cursor),
        )

    def kb_list_versions(
        self,
        page: str,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> Any:
        return self._kb(
            "GET",
            f"pages/{self._ref(page)}/versions",
            params=self._kb_params(limit=limit, cursor=cursor),
        )

    def kb_get_version(self, page: str, version: int) -> Any:
        return self._kb("GET", f"pages/{self._ref(page)}/versions/{self._ref(version)}")

    def kb_create_page(self, payload: Mapping[str, Any]) -> Any:
        return self._kb("POST", "pages", json=payload)

    def kb_save_page(self, page: str, payload: Mapping[str, Any]) -> Any:
        return self._kb("PUT", f"pages/{self._ref(page)}", json=payload)

    def kb_save_section(self, page: str, payload: Mapping[str, Any]) -> Any:
        return self._kb("PUT", f"pages/{self._ref(page)}/section", json=payload)

    def kb_move_page(self, page: str, payload: Mapping[str, Any]) -> Any:
        return self._kb("POST", f"pages/{self._ref(page)}/move", json=payload)

    def kb_restore_version(
        self, page: str, version: int, payload: Mapping[str, Any]
    ) -> Any:
        return self._kb(
            "POST",
            f"pages/{self._ref(page)}/versions/{self._ref(version)}/restore",
            json=dict(payload),
        )

    # ------------------------------------------------------------------
    # Health / profile
    # ------------------------------------------------------------------

    def get_health(self) -> Any:
        return self._request(
            "GET", "/health", authenticate=False, use_context_team=False
        )

    def check_grant(self, grant_id: str, resource: str) -> dict:
        """Resolve a grant using only the MCP server's service credential."""

        endpoint = "/api/internal/mcp/grants/check"
        started = time.monotonic()
        result, request_id = self._request_traced(
            "POST",
            endpoint,
            json={"grant_id": grant_id, "resource": resource},
            service_grant_id=grant_id,
            service_resource=resource,
            use_context_team=False,
            auth_dependency=True,
        )
        if not isinstance(result, dict):
            obs.record_503(
                logger=_logger,
                site=obs.SITE_API_CLIENT,
                cause=obs.CAUSE_INVALID_BODY,
                request_id=request_id,
                method="POST",
                endpoint=endpoint,
                elapsed_ms=(time.monotonic() - started) * 1000.0,
            )
            raise McpHttpError(
                503,
                "MCP_AUTH_UNAVAILABLE",
                "The grant activity response was invalid.",
                request_id=request_id,
                cause=obs.CAUSE_INVALID_BODY,
            )
        return result

    def get_profile(self) -> Any:
        """Fetch current memberships without applying a stale team preference."""

        return self._request(
            "GET",
            "/api/auth/profile",
            use_context_team=False,
        )

    def get_default_team(self) -> Optional[Dict[str, Any]]:
        """The caller's default team in this tenant, or ``None`` ([D-02]).

        ``GET /api/user-settings/default-team`` answers ``{"team": {...}|null}``;
        any other shape is treated as "no default team".
        """
        result = self._request(
            "GET", "/api/user-settings/default-team", use_context_team=False
        )
        team = result.get("team") if isinstance(result, Mapping) else None
        if isinstance(team, Mapping) and team.get("id"):
            return dict(team)
        return None

    def set_default_team(self, team_id: Optional[str]) -> Optional[Dict[str, Any]]:
        """Set (or clear with ``None``) the caller's default team ([BR-04]).

        ``PUT /api/user-settings/default-team`` with ``{"team_id": ...}`` and no
        ``X-Team-Id``; answers ``{"team": {...}|null}`` like the GET.
        """
        result = self._request(
            "PUT",
            "/api/user-settings/default-team",
            json={"team_id": team_id},
            use_context_team=False,
        )
        team = result.get("team") if isinstance(result, Mapping) else None
        if isinstance(team, Mapping) and team.get("id"):
            return dict(team)
        return None

    def start_hook_pairing(
        self, challenge: str, device_name: str, client_kind: str
    ) -> Dict[str, Any]:
        """Start a hook pairing ([D-04]): ``POST /api/hook-pairings``.

        Delegated call with no ``X-Team-Id``; answers ``{pairingCode,
        expiresAt, email, tenantName, deviceName}``. Never the exchange route.
        """
        result = self._request(
            "POST",
            "/api/hook-pairings",
            json={
                "challenge": challenge,
                "deviceName": device_name,
                "clientKind": client_kind,
            },
            use_context_team=False,
        )
        return dict(result) if isinstance(result, Mapping) else {}

    def list_members(
        self,
        *,
        team_id: str,
        query: Optional[str] = None,
        limit: int = 100,
        offset: int = 0,
    ) -> Any:
        """List active members of a team (id is the user id usable as assignee_id).

        The /members envelope nests the array one level deeper than most
        endpoints ({data: {data: [...]}}); `_request` peels one `data`, so we
        normalize the remaining shape to always return a list.
        """
        params = self._build_params(
            required={"teamId": team_id, "limit": limit, "offset": offset},
            optional={"query": query},
        )
        result = self._request_with_team(
            "GET", "/api/members", params=params, team_id=team_id
        )
        if isinstance(result, dict):
            inner = result.get("data", [])
            return inner if isinstance(inner, list) else []
        return result if isinstance(result, list) else []

    # ------------------------------------------------------------------
    # Productivity (todo items)
    #
    # Todos are strictly per user: the API scopes them by the authenticated
    # user, so no call here ever carries ``X-Team-Id``. ``team_id`` is still
    # accepted by the older methods for compatibility and is ignored.
    # ------------------------------------------------------------------

    def _todo(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        return self._request(
            method,
            f"/api/todo-items{path}",
            params=params,
            json=json,
            use_context_team=False,
        )

    @staticmethod
    def _todo_query(
        *, ints: Mapping[str, Any], strs: Mapping[str, Any]
    ) -> Optional[Dict[str, Any]]:
        """Query dict without ``None``; each value must be a str or an int."""
        params: Dict[str, Any] = {}
        for kind, values in ((int, ints), (str, strs)):
            for key, value in values.items():
                if value is None:
                    continue
                if isinstance(value, bool) or not isinstance(value, kind):
                    raise ValueError(f"{key} must be of type {kind.__name__}")
                params[key] = value
        return params or None

    @staticmethod
    def _todo_str(name: str, value: Any) -> str:
        if not isinstance(value, str) or not value:
            raise ValueError(f"{name} must be a non-empty string")
        return value

    def create_todo_item(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._todo("POST", "", json=payload)

    def list_todo_items(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        return self._todo("GET", "", params=_strip_none(filters))

    def get_todo_item(
        self,
        item_id: str,
        *,
        return_content: bool = False,
        team_id: Optional[str] = None,
    ) -> Any:
        params = self._build_params(optional={"returnContent": return_content})
        return self._todo("GET", f"/{self._ref(item_id)}", params=params)

    def update_todo_item(
        self,
        item_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._todo("PATCH", f"/{self._ref(item_id)}", json=payload)

    def delete_todo_item(self, item_id: str, *, team_id: Optional[str] = None) -> Any:
        return self._todo("DELETE", f"/{self._ref(item_id)}")

    def update_todo_item_status(
        self,
        item_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._todo("PATCH", f"/{self._ref(item_id)}/status", json=payload)

    def update_todo_item_priority(
        self,
        item_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._todo("PATCH", f"/{self._ref(item_id)}/priority", json=payload)

    def get_todo_stats(self, *, team_id: Optional[str] = None) -> Any:
        return self._todo("GET", "/stats")

    def get_todo_categories(self, *, team_id: Optional[str] = None) -> Any:
        return self._todo("GET", "/categories")

    def get_todo_tags(self, *, team_id: Optional[str] = None) -> Any:
        return self._todo("GET", "/tags")

    def search_todo_items(self, *, query: str, team_id: Optional[str] = None) -> Any:
        params = self._build_params(required={"q": query})
        return self._todo("GET", "/search", params=params)

    def list_todo_overdue(self, *, team_id: Optional[str] = None) -> Any:
        return self._todo("GET", "/overdue")

    def list_todo_upcoming(
        self, *, days: Optional[int] = None, team_id: Optional[str] = None
    ) -> Any:
        params = self._build_params(optional={"days": days})
        return self._todo("GET", "/upcoming", params=params)

    def get_todo_buckets(self, *, today: str, utc_offset: Optional[int] = None) -> Any:
        """``GET /todo-items/views``: counts of the four views."""
        params = self._todo_query(
            ints={"utc_offset": utc_offset},
            strs={"today": self._todo_str("today", today)},
        )
        return self._todo("GET", "/views", params=params)

    def list_todo_view(
        self,
        bucket: str,
        *,
        today: str,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        sort: Optional[str] = None,
        q: Optional[str] = None,
        priority: Optional[str] = None,
        tag: Optional[str] = None,
        category: Optional[str] = None,
        spec: Optional[str] = None,
    ) -> Any:
        """``GET /todo-items/views/{bucket}``: one keyset page of a view."""
        params = self._todo_query(
            ints={"limit": limit},
            strs={
                "today": self._todo_str("today", today),
                "cursor": cursor,
                "sort": sort,
                "q": q,
                "priority": priority,
                "tag": tag,
                "category": category,
                "spec": spec,
            },
        )
        return self._todo(
            "GET",
            f"/views/{self._ref(self._todo_str('bucket', bucket))}",
            params=params,
        )

    def move_todo_item(
        self,
        item_id: str,
        *,
        before_id: Optional[str] = None,
        after_id: Optional[str] = None,
    ) -> Any:
        body: Dict[str, Any] = {}
        if before_id is not None:
            body["beforeId"] = self._todo_str("before_id", before_id)
        if after_id is not None:
            body["afterId"] = self._todo_str("after_id", after_id)
        return self._todo("POST", f"/{self._ref(item_id)}/move", json=body)

    def add_todo_checklist_item(self, item_id: str, *, text: str) -> Any:
        body = {"text": self._todo_str("text", text)}
        return self._todo("POST", f"/{self._ref(item_id)}/checklist", json=body)

    def update_todo_checklist_item(
        self,
        item_id: str,
        checklist_item_id: str,
        *,
        text: Optional[str] = None,
        done: Optional[bool] = None,
    ) -> Any:
        body: Dict[str, Any] = {}
        if text is not None:
            body["text"] = self._todo_str("text", text)
        if done is not None:
            if not isinstance(done, bool):
                raise ValueError("done must be a boolean")
            body["done"] = done
        return self._todo(
            "PATCH",
            f"/{self._ref(item_id)}/checklist/{self._ref(checklist_item_id)}",
            json=body,
        )

    def remove_todo_checklist_item(self, item_id: str, checklist_item_id: str) -> Any:
        """``DELETE`` answers 204 with no body, which the client returns as ``None``."""
        return self._todo(
            "DELETE",
            f"/{self._ref(item_id)}/checklist/{self._ref(checklist_item_id)}",
        )

    # ------------------------------------------------------------------
    # Memories
    # ------------------------------------------------------------------

    def list_memories(
        self,
        *,
        include_content: bool = True,
        include_metadata: bool = True,
        team_id: Optional[str] = None,
        **filters: Any,
    ) -> Any:
        unknown = sorted(set(filters) - _MEMORY_LIST_FILTERS)
        if unknown:
            raise ValueError(f"Unsupported memory list filter(s): {', '.join(unknown)}")
        params = self._build_params(
            required={"content": include_content, "metadata": include_metadata},
            optional=filters,
        )
        return self._request_with_team(
            "GET", "/api/memories", params=params, team_id=team_id
        )

    def get_memory(
        self,
        memory_id: str,
        *,
        include_content: bool = True,
        include_metadata: bool = True,
        team_id: Optional[str] = None,
    ) -> Any:
        params = self._build_params(
            required={"content": include_content, "metadata": include_metadata}
        )
        return self._request_with_team(
            "GET",
            f"/api/memories/{self._ref(memory_id)}",
            params=params,
            team_id=team_id,
        )

    def update_memory(
        self,
        memory_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "PATCH", f"/api/memories/{memory_id}", json=payload, team_id=team_id
        )

    def record_memory_access(
        self, memory_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST", f"/api/memories/{memory_id}/access", team_id=team_id
        )

    def save_memory(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        """Smart save memory - creates or updates based on semantic similarity."""
        return self._request_with_team(
            "POST", "/api/memories/save", json=payload, team_id=team_id
        )

    def search_memories(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        """Search memories using semantic similarity (embeddings)."""
        return self._request_with_team(
            "POST", "/api/memories/search", json=payload, team_id=team_id
        )

    def get_memory_graph(
        self,
        memory_id: str,
        *,
        depth: int = 1,
        relation_types: Optional[List[str]] = None,
        include_invalidated: bool = False,
        graph_limit: Optional[int] = None,
        team_id: Optional[str] = None,
    ) -> Any:
        """BFS graph traversal for a memory node."""
        params = self._build_params(
            required={"depth": depth},
            optional={
                "relation_types": relation_types,
                "include_invalidated": (
                    include_invalidated if include_invalidated else None
                ),
                "limit": graph_limit,
            },
        )
        return self._request_with_team(
            "GET", f"/api/memories/{memory_id}/graph", params=params, team_id=team_id
        )

    def get_memory_relations(
        self,
        memory_id: str,
        *,
        direction: str = "both",
        relation_types: Optional[List[str]] = None,
        include_invalidated: bool = False,
        team_id: Optional[str] = None,
    ) -> Any:
        """1-hop direct relations for a memory node."""
        params = self._build_params(
            required={"direction": direction},
            optional={
                "relation_types": relation_types,
                "include_invalidated": (
                    include_invalidated if include_invalidated else None
                ),
            },
        )
        return self._request_with_team(
            "GET",
            f"/api/memories/{memory_id}/relations",
            params=params,
            team_id=team_id,
        )

    def list_relocation_candidates(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
    ) -> Any:
        """List personal/knowledge memories eligible for the opt-in relocation flow (TEMA-2071/2072)."""
        params = self._build_params(
            required={"limit": limit, "offset": offset},
            optional={},
        )
        return self._request_with_team(
            "GET", "/api/memories/relocation-candidates", params=params, team_id=team_id
        )

    def apply_relocations(
        self,
        relocations: List[Mapping[str, Any]],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        """Apply user-approved relocations (TEMA-2073) — each routed through the conflict resolver."""
        return self._request_with_team(
            "POST",
            "/api/memories/relocation-candidates/apply",
            json={"relocations": list(relocations)},
            team_id=team_id,
        )

    def dismiss_relocation(self, *, team_id: Optional[str] = None) -> Any:
        """Set the one-time relocation marker without applying any relocation (TEMA-2076)."""
        return self._request_with_team(
            "POST", "/api/memories/relocation-candidates/dismiss", team_id=team_id
        )

    def get_preferences(self, *, team_id: Optional[str] = None) -> Any:
        """Get the caller's pinned preferences-sector memories (TEMA-2108).

        Small, fixed budget, no semantic search — exempt from relevance
        decay. Meant to be fetched once per session as an always-injected
        briefing (alongside `initialize`).
        """
        return self._request_with_team(
            "GET", "/api/memories/preferences", team_id=team_id
        )

    # ------------------------------------------------------------------
    # Skills
    # ------------------------------------------------------------------

    def validate_skill_package(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST", "/api/skills/validate", team_id=team_id, json=payload
        )

    def create_skill(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST", "/api/skills", team_id=team_id, json=payload
        )

    def list_skills(
        self,
        *,
        team_id: Optional[str] = None,
        scope: Optional[str] = None,
        category: Optional[str] = None,
        ownerId: Optional[str] = None,
        owner_id: Optional[str] = None,
        owner: Optional[str] = None,
        lifecycle: Optional[str] = None,
        status: Optional[str] = None,
        runtime: Optional[str] = None,
        query: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        orderBy: Optional[str] = None,
        **filters: Any,
    ) -> Any:
        """List skills through the API's authorized internal-library contract.

        ``owner_id`` and ``status`` are compatibility aliases; canonical
        requests use ``ownerId`` and ``lifecycle``. Authorization and the
        complete multi-team result remain server-side responsibilities.
        """
        params: Dict[str, Any] = {
            **filters,
            "scope": scope,
            "category": category,
            "ownerId": (
                ownerId
                if ownerId is not None
                else owner_id if owner_id is not None else owner
            ),
            "lifecycle": lifecycle if lifecycle is not None else status,
            "runtime": runtime,
            "orderBy": orderBy,
            "query": query,
            "limit": limit,
            "offset": offset,
        }
        return self._request_with_team(
            "GET", "/api/skills", team_id=team_id, params=_strip_none(params)
        )

    def list_library_skills(
        self,
        *,
        team_id: Optional[str] = None,
        scope: Optional[str] = None,
        category: Optional[str] = None,
        query: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Any:
        """List the latest API-authorized documents, including workspace revisions."""
        return self.list_skills(
            team_id=team_id,
            scope=scope,
            category=category,
            query=query,
            limit=limit,
            offset=offset,
            officialOnly=False,
        )

    def get_skill(self, skill_id: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_with_team(
            "GET", f"/api/skills/{skill_id}", team_id=team_id
        )

    def resolve_skill(self, slug: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_with_team(
            "GET", f"/api/skills/resolve/{quote(slug, safe='')}", team_id=team_id
        )

    # `/maintainers` is the compatibility transport route for explicit editor grants.
    # Authorization stays entirely in the API; team_id is only X-Team-Id context.
    def list_skill_grants(self, skill_id: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_with_team(
            "GET", f"/api/skills/{skill_id}/maintainers", team_id=team_id
        )

    def grant_skill(
        self, skill_id: str, subject_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/maintainers",
            team_id=team_id,
            json={"user_id": subject_id},
        )

    def revoke_skill_grant(
        self, skill_id: str, subject_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "DELETE",
            f"/api/skills/{skill_id}/maintainers/{quote(subject_id, safe='')}",
            team_id=team_id,
        )

    def archive_skill(
        self, skill_id: str, reason: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/archive",
            team_id=team_id,
            json={"reason": reason},
        )

    def revoke_skill(
        self, skill_id: str, reason: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revoke",
            team_id=team_id,
            json={"reason": reason},
        )

    def get_skill_lifecycle(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "GET", f"/api/skills/{skill_id}/lifecycle", team_id=team_id
        )

    def update_skill(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "PATCH", f"/api/skills/{skill_id}", team_id=team_id, json=payload
        )

    def delete_skill(self, skill_id: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_with_team(
            "DELETE", f"/api/skills/{skill_id}", team_id=team_id
        )

    def trash_skill(self, skill_id: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_with_team(
            "POST", f"/api/skills/{skill_id}/trash", team_id=team_id
        )

    def fork_skill(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST", f"/api/skills/{skill_id}/fork", team_id=team_id, json=payload
        )

    def fork_personal_skill(
        self,
        skill_id: str,
        source_release_id: str,
        *,
        name: Optional[str] = None,
    ) -> object:
        """Fork an API-authorized release into the caller's personal drafts."""
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/fork",
            team_id=None,
            json=_strip_none(
                {
                    "scope": "personal",
                    "source_release_id": source_release_id,
                    "name": name,
                }
            ),
        )

    # API-owned export transport; MCP must not render formats locally.
    def export_skill(
        self, skill_id: str, format: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "GET",
            f"/api/skills/{skill_id}/export/{format}",
            team_id=team_id,
        )

    def import_github_skill(
        self,
        repo_url: str,
        *,
        scope: str = "personal",
        paths: Optional[List[str]] = None,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            "/api/skills/import",
            team_id=team_id,
            json={"url": repo_url, "scope": scope, "paths": paths or ["SKILL.md"]},
        )

    def import_personal_skill(
        self,
        repo_url: str,
        *,
        paths: Optional[List[str]] = None,
        source_branch: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            "/api/skills/import",
            team_id=team_id,
            json=_strip_none(
                {
                    "url": repo_url,
                    "scope": "personal",
                    "paths": paths or ["SKILL.md"],
                    "source_branch": source_branch,
                }
            ),
        )

    def import_personal_file(
        self,
        files: List[Mapping[str, Any]],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST", "/api/skills/import/file", team_id=team_id, json={"files": files}
        )

    def create_skill_revision(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST", f"/api/skills/{skill_id}/revisions", team_id=team_id, json=payload
        )

    def create_skill_release(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        """Create a draft canonical SkillRevision release snapshot."""
        return self._request_with_team(
            "POST", f"/api/skills/{skill_id}/revisions", team_id=team_id, json=payload
        )

    def publish_skill_release(
        self,
        skill_id: str,
        *,
        release_id: str,
        version: str,
        changelog: str,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/publish",
            team_id=team_id,
            json={"revisionId": release_id, "version": version, "changelog": changelog},
        )

    def deprecate_skill_release(
        self,
        skill_id: str,
        release_id: str,
        reason: str,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/{release_id}/deprecate",
            team_id=team_id,
            json={"reason": reason},
        )

    def revoke_skill_release(
        self,
        skill_id: str,
        release_id: str,
        reason: str,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/{release_id}/revoke",
            team_id=team_id,
            json={"reason": reason},
        )

    def list_skill_releases(
        self,
        skill_id: str,
        *,
        status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "GET",
            f"/api/skills/{skill_id}/releases",
            team_id=team_id,
            params=self._build_params(
                optional={"status": status, "limit": limit, "offset": offset}
            ),
        )

    def get_skill_release(
        self,
        skill_id: str,
        release_id: str,
        *,
        include_content: bool = False,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "GET",
            f"/api/skills/{skill_id}/releases/{release_id}",
            team_id=team_id,
            params=self._build_params(
                optional={"content": True if include_content else None}
            ),
        )

    def get_skill_artifact_compatibility(
        self,
        skill_id: str,
        release_id: str,
        *,
        canonical_hash: str,
        runtime: str,
        contract_version: str,
        allow_experimental: bool,
        team_id: Optional[str] = None,
    ) -> Any:
        """Fetch the canonical artifact and its API-owned evaluator decision."""
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/releases/{release_id}/artifact/compatibility",
            team_id=team_id,
            json={
                "canonicalHash": canonical_hash,
                "runtime": runtime,
                "contractVersion": contract_version,
                "allowExperimental": allow_experimental,
            },
        )

    def get_skill_compatibility(
        self,
        skill_id: str,
        release_id: str,
        *,
        canonical_hash: str,
        runtime: str,
        contract_version: str,
        allow_experimental: bool,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/releases/{release_id}/compatibility",
            team_id=team_id,
            json={
                "canonicalHash": canonical_hash,
                "runtime": runtime,
                "contractVersion": contract_version,
                "allowExperimental": allow_experimental,
            },
        )

    def request_skill_distribution_initial(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/request",
            team_id=team_id,
            json={**_strip_none(payload), "skillId": skill_id},
        )

    def request_claude_skill_export(
        self,
        skill_id: str,
        *,
        release_id: str,
        runtime: str,
        runtime_version: str,
        allow_experimental: bool,
        target: str,
        idempotency_key: str,
        team_id: Optional[str] = None,
    ) -> Any:
        """Transport one API-authorized Claude export; never install locally."""
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/export",
            team_id=team_id,
            json={
                "skillId": skill_id,
                "releaseId": release_id,
                "runtime": runtime,
                "runtimeVersion": runtime_version,
                "allowExperimental": allow_experimental,
                "target": target,
                "idempotencyKey": idempotency_key,
            },
        )

    def get_skill_distribution_results(
        self,
        skill_id: str,
        distribution_ids: List[str],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        """The API, not MCP, derives the fail-closed multi-runtime aggregate."""
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/results",
            team_id=team_id,
            json={"distributionIds": distribution_ids},
        )

    def remove_skill_distribution(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/remove",
            team_id=team_id,
            json={**_strip_none(payload), "skillId": skill_id},
        )

    def request_skill_distribution(
        self,
        skill_id: str,
        *,
        release_id: str,
        runtime: str,
        runtime_version: str,
        allow_experimental: bool,
        target: str,
        base_release_id: str,
        observed_hash: str,
        idempotency_key: str,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/update",
            team_id=team_id,
            json={
                "skillId": skill_id,
                "releaseId": release_id,
                "runtime": runtime,
                "runtimeVersion": runtime_version,
                "allowExperimental": allow_experimental,
                "target": target,
                "baseReleaseId": base_release_id,
                "observedHash": observed_hash,
                "idempotencyKey": idempotency_key,
            },
        )

    def request_skill_distribution_rollback(
        self,
        skill_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        """Forward an explicit API-authorized rollback request unchanged."""
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/rollback",
            team_id=team_id,
            json={**_strip_none(payload), "skillId": skill_id},
        )

    def complete_skill_distribution(
        self,
        skill_id: str,
        distribution_id: str,
        *,
        observed_hash: str,
        runtime_version: str,
        verified_at: str,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/{distribution_id}/complete",
            team_id=team_id,
            json={
                "observedHash": observed_hash,
                "runtimeVersion": runtime_version,
                "verifiedAt": verified_at,
            },
        )

    def fail_skill_distribution(
        self,
        skill_id: str,
        distribution_id: str,
        *,
        code: str,
        diagnostic: str,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/distributions/{distribution_id}/fail",
            team_id=team_id,
            json={"code": code, "diagnostic": diagnostic},
        )

    def list_skill_revisions(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "GET", f"/api/skills/{skill_id}/revisions", team_id=team_id
        )

    def restore_skill_revision(
        self,
        skill_id: str,
        revision_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/{revision_id}/restore",
            team_id=team_id,
        )

    def submit_skill_revision(
        self, skill_id: str, revision_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/{revision_id}/submit",
            team_id=team_id,
        )

    def submit_skill_for_review(
        self,
        skill_id: str,
        *,
        revision_id: str,
        scope: str,
        tenant_id: str,
        skill_team_id: Optional[str] = None,
        comment: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Any:
        """Submit one exact draft revision to the API review workflow."""
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/submissions",
            team_id=team_id,
            json=_strip_none(
                {
                    "revisionId": revision_id,
                    "scope": scope,
                    "tenantId": tenant_id,
                    "teamId": skill_team_id,
                    "comment": comment,
                }
            ),
        )

    def get_skill_submission(
        self, skill_id: str, submission_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "GET",
            f"/api/skills/{skill_id}/submissions/{submission_id}",
            team_id=team_id,
        )

    def decide_skill_submission(
        self,
        submission_id: str,
        *,
        decision: str,
        comment: str,
        version: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Any:
        """Approve or reject one in-review submission via the API decision endpoint."""
        return self._request_with_team(
            "POST",
            f"/api/skills/submissions/{submission_id}/decision",
            team_id=team_id,
            json=_strip_none(
                {
                    "decision": decision,
                    "comment": comment,
                    "version": version,
                }
            ),
        )

    def get_skill_submission_decision(
        self, skill_id: str, submission_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "GET",
            f"/api/skills/{skill_id}/submissions/{submission_id}/decision",
            team_id=team_id,
        )

    def reopen_skill_revision(
        self, skill_id: str, revision_id: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/{revision_id}/reopen",
            team_id=team_id,
        )

    def review_skill_revision(
        self,
        skill_id: str,
        revision_id: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_with_team(
            "POST",
            f"/api/skills/{skill_id}/revisions/{revision_id}/review",
            team_id=team_id,
            json=payload,
        )

    # ------------------------------------------------------------------
    # API Catalog
    # ------------------------------------------------------------------

    def list_api_catalog(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        """List API specifications with optional filters."""
        return self._request_with_team(
            "GET", "/api/api-catalog", team_id=team_id, params=_strip_none(filters)
        )

    def get_api_catalog(self, spec_id: str, *, team_id: Optional[str] = None) -> Any:
        """Get API specification details by ID."""
        return self._request_with_team(
            "GET", f"/api/api-catalog/{spec_id}", team_id=team_id
        )

    def search_api_catalog_text(
        self,
        *,
        query: str,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
        status: Optional[str] = None,
        tags: Optional[List[str]] = None,
    ) -> Any:
        """Full-text search in API specifications."""
        params = self._build_params(
            required={"q": query},
            optional={
                "limit": limit,
                "offset": offset,
                "status": status,
                "tags": ",".join(tags) if tags else None,
            },
        )
        return self._request_with_team(
            "GET", "/api/api-catalog/search/apis", team_id=team_id, params=params
        )

    def search_api_catalog_endpoints_text(
        self,
        *,
        query: str,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
        specification_id: Optional[str] = None,
        method: Optional[str] = None,
    ) -> Any:
        """Full-text search in API endpoints."""
        params = self._build_params(
            required={"q": query},
            optional={
                "limit": limit,
                "offset": offset,
                "specificationId": specification_id,
                "method": method,
            },
        )
        return self._request_with_team(
            "GET",
            "/api/api-catalog/search/endpoints",
            team_id=team_id,
            params=params,
        )

    def search_api_catalog_semantic(
        self,
        *,
        query: str,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
        threshold: Optional[float] = None,
        status: Optional[str] = None,
        tags: Optional[List[str]] = None,
    ) -> Any:
        """Semantic search in API specifications using embeddings."""
        params = self._build_params(
            required={"q": query},
            optional={
                "limit": limit,
                "offset": offset,
                "threshold": threshold,
                "status": status,
                "tags": ",".join(tags) if tags else None,
            },
        )
        return self._request_with_team(
            "GET", "/api/api-catalog/semantic/apis", team_id=team_id, params=params
        )

    def search_api_catalog_endpoints_semantic(
        self,
        *,
        query: str,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
        threshold: Optional[float] = None,
        specification_id: Optional[str] = None,
        method: Optional[str] = None,
    ) -> Any:
        """Semantic search in API endpoints using embeddings."""
        params = self._build_params(
            required={"q": query},
            optional={
                "limit": limit,
                "offset": offset,
                "threshold": threshold,
                "specificationId": specification_id,
                "method": method,
            },
        )
        return self._request_with_team(
            "GET",
            "/api/api-catalog/semantic/endpoints",
            team_id=team_id,
            params=params,
        )

    # ------------------------------------------------------------------
    # Projects (Project → Epic → Spec → Task)
    #
    # Contract: allye-api docs/plans/2026-10-01-projects-api-plan.md §6.
    # Every ``:id`` accepts a UUID or a key (ALY, ALY-7, ALY-7.3) and
    # ``:appId`` accepts a UUID or an app name, so references are passed
    # through (URL-quoted) without any client-side resolution.
    #
    # Team follows the project ([BR-01]): these requests never send
    # ``X-Team-Id``. The ``team_id`` keyword is accepted for compatibility and
    # ignored, except on ``list_projects`` (query filter) and in the
    # ``create_project`` body.
    # ------------------------------------------------------------------

    _SPEC_TRANSITIONS = frozenset(
        {"submit", "back-to-draft", "approve", "remove-approval", "cancel", "reopen"}
    )
    _TASK_TRANSITIONS = frozenset(
        {"start", "stop", "submit", "request-changes", "complete", "cancel", "reopen"}
    )

    @staticmethod
    def _ref(value: str) -> str:
        return quote(str(value), safe="")

    def list_projects(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        """List projects; ``team_id`` filters on the query string only ([D-12]).

        Without ``team_id`` the API lists the projects of all the caller's
        teams, each labelled with its ``team``.
        """
        params = _strip_none({**filters, "team_id": team_id})
        return self._request_project("GET", "/api/projects", params=params)

    def get_project(self, project: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_project("GET", f"/api/projects/{self._ref(project)}")

    def create_project(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project("POST", "/api/projects", json=payload)

    def update_project(
        self,
        project: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "PATCH",
            f"/api/projects/{self._ref(project)}",
            json=payload,
        )

    def archive_project(self, project: str, *, team_id: Optional[str] = None) -> Any:
        """Archive a project. Not exposed as a tool action (e2e teardown only)."""
        return self._request_project(
            "POST",
            f"/api/projects/{self._ref(project)}/archive",
            json={},
        )

    def get_project_overview(
        self, project: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "GET", f"/api/projects/{self._ref(project)}/overview"
        )

    def list_project_apps(
        self,
        project: str,
        *,
        include_archived: bool = False,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "GET",
            f"/api/projects/{self._ref(project)}/apps",
            params={"include_archived": _to_query_value(include_archived)},
        )

    def create_project_app(
        self,
        project: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/projects/{self._ref(project)}/apps",
            json=payload,
        )

    def update_project_app(
        self,
        project: str,
        app: str,
        payload: Mapping[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "PATCH",
            f"/api/projects/{self._ref(project)}/apps/{self._ref(app)}",
            json=payload,
        )

    def archive_project_app(
        self, project: str, app: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/projects/{self._ref(project)}/apps/{self._ref(app)}/archive",
            json={},
        )

    def unarchive_project_app(
        self, project: str, app: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/projects/{self._ref(project)}/apps/{self._ref(app)}/unarchive",
            json={},
        )

    def resolve_project_app(self, repository_url: str) -> Any:
        """``POST /project-apps/resolve`` ([D-01]); no team header."""
        return self._request_project(
            "POST",
            "/api/project-apps/resolve",
            json={"repository_url": repository_url},
        )

    # Epics -------------------------------------------------------------

    def list_epics(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        params = self._build_params(
            required={"project_id": filters.pop("project_id", None)},
            optional=filters,
        )
        return self._request_project("GET", "/api/epics", params=params)

    def get_epic(self, epic: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_project("GET", f"/api/epics/{self._ref(epic)}")

    def create_epic(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project("POST", "/api/epics", json=payload)

    def update_epic(
        self, epic: str, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "PATCH", f"/api/epics/{self._ref(epic)}", json=payload
        )

    def cancel_epic(
        self,
        epic: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/epics/{self._ref(epic)}/cancel",
            json=dict(payload or {}),
        )

    def reopen_epic(
        self,
        epic: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/epics/{self._ref(epic)}/reopen",
            json=dict(payload or {}),
        )

    # Specs -------------------------------------------------------------

    def list_specs(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        """``GET /specs``; without ``project_id`` the list spans the tenant."""
        params = self._build_params(optional=filters)
        return self._request_project("GET", "/api/specs", params=params)

    def get_spec(self, spec: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_project("GET", f"/api/specs/{self._ref(spec)}")

    def get_spec_context(self, spec: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_project("GET", f"/api/specs/{self._ref(spec)}/context")

    def create_spec(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project("POST", "/api/specs", json=payload)

    def validate_spec(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project("POST", "/api/specs/validate", json=payload)

    def update_spec(
        self, spec: str, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        """PATCH a spec. ``payload`` is sent as-is: ``epic_id: None`` detaches."""
        return self._request_project(
            "PATCH", f"/api/specs/{self._ref(spec)}", json=payload
        )

    def transition_spec(
        self,
        spec: str,
        transition: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        if transition not in self._SPEC_TRANSITIONS:
            allowed = ", ".join(sorted(self._SPEC_TRANSITIONS))
            raise ValueError(
                f"Unknown spec transition '{transition}'. Allowed: {allowed}"
            )
        return self._request_project(
            "POST",
            f"/api/specs/{self._ref(spec)}/{transition}",
            json=dict(payload or {}),
        )

    def list_spec_versions(self, spec: str, *, team_id: Optional[str] = None) -> Any:
        """Every version, newest first (the route is not paginated)."""
        return self._request_project("GET", f"/api/specs/{self._ref(spec)}/versions")

    def get_spec_version(
        self, spec: str, version: int, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "GET",
            f"/api/specs/{self._ref(spec)}/versions/{int(version)}",
        )

    def diff_spec_versions(
        self,
        spec: str,
        from_version: int,
        to_version: int,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "GET",
            f"/api/specs/{self._ref(spec)}/versions/"
            f"{int(from_version)}/diff/{int(to_version)}",
        )

    def list_spec_anchors(
        self,
        spec: str,
        *,
        include_deprecated: bool = False,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "GET",
            f"/api/specs/{self._ref(spec)}/anchors",
            params={"include_deprecated": _to_query_value(include_deprecated)},
        )

    def get_spec_coverage(self, spec: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_project("GET", f"/api/specs/{self._ref(spec)}/coverage")

    def add_spec_dependency(
        self, spec: str, depends_on: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/specs/{self._ref(spec)}/dependencies",
            json={"depends_on_spec_id": depends_on},
        )

    def remove_spec_dependency(
        self, spec: str, depends_on: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "DELETE",
            f"/api/specs/{self._ref(spec)}/dependencies/{self._ref(depends_on)}",
        )

    def bulk_create_tasks(
        self,
        spec: str,
        tasks: List[Mapping[str, Any]],
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/specs/{self._ref(spec)}/tasks/bulk",
            json={"tasks": [dict(task) for task in tasks]},
        )

    # Tasks -------------------------------------------------------------

    def list_tasks(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        params = self._build_params(optional=filters)
        return self._request_project("GET", "/api/tasks", params=params)

    def next_task(self, *, team_id: Optional[str] = None, **filters: Any) -> Any:
        params = self._build_params(optional=filters)
        return self._request_project("GET", "/api/tasks/next", params=params)

    def get_task(self, task: str, *, team_id: Optional[str] = None) -> Any:
        return self._request_project("GET", f"/api/tasks/{self._ref(task)}")

    def create_task(
        self, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project("POST", "/api/tasks", json=payload)

    def update_task(
        self, task: str, payload: Mapping[str, Any], *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "PATCH", f"/api/tasks/{self._ref(task)}", json=payload
        )

    def transition_task(
        self,
        task: str,
        transition: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        team_id: Optional[str] = None,
    ) -> Any:
        if transition not in self._TASK_TRANSITIONS:
            allowed = ", ".join(sorted(self._TASK_TRANSITIONS))
            raise ValueError(
                f"Unknown task transition '{transition}'. Allowed: {allowed}"
            )
        return self._request_project(
            "POST",
            f"/api/tasks/{self._ref(task)}/{transition}",
            json=dict(payload or {}),
        )

    def add_task_dependency(
        self, task: str, depends_on: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "POST",
            f"/api/tasks/{self._ref(task)}/dependencies",
            json={"depends_on_task_id": depends_on},
        )

    def remove_task_dependency(
        self, task: str, depends_on: str, *, team_id: Optional[str] = None
    ) -> Any:
        return self._request_project(
            "DELETE",
            f"/api/tasks/{self._ref(task)}/dependencies/{self._ref(depends_on)}",
        )
