#!/usr/bin/env python3
# SPDX-License-Identifier: Elastic-2.0
"""Record the contract of this server into ``apps/mcp/contract``.

The TypeScript server has to answer the same. Every call runs against a fake
API on 127.0.0.1 that answers with the invented data of ``contract_cases``:

    definitions.json  tools, prompts and resources as clients see them
    calls.json        per call: API requests, API answers, text and error flag
    http.json         per HTTP request: status, headers and body

    python scripts/record_contract.py            write the files
    python scripts/record_contract.py --check    fail when a file differs

Keys and tokens are made while it runs; the files hold only placeholders. The
environment is emptied first, so no setting or credential can get in.
"""

from __future__ import annotations

import argparse
import ast
import asyncio
import contextlib
import http.client
import json
import logging
import os
import re
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Deque, Dict, Iterator, List, Optional
from urllib.parse import parse_qsl, urlsplit

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "allye_mcp"
CONTRACT = ROOT.parent / "mcp" / "contract"
sys.path[:0] = [str(ROOT), str(ROOT / "scripts")]

import jwt  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import rsa  # noqa: E402
from pydantic import ValidationError  # noqa: E402

import contract_cases as cases  # noqa: E402
from allye_mcp.infrastructure import request_context  # noqa: E402
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient  # noqa: E402
from allye_mcp.infrastructure.auth import (  # noqa: E402
    JWKSClient,
    JWTValidator,
    McpHttpError,
    OAuthClientCredentials,
)
from allye_mcp.infrastructure.config import Settings  # noqa: E402
from allye_mcp.infrastructure.context import AppContext  # noqa: E402
from allye_mcp.interface.mcp_server import build_server  # noqa: E402
from allye_mcp.interface.transports import HttpTransport  # noqa: E402

CLOCK = "2027-01-15T12:00:00+00:00"
SERVICE_TOKEN = "service-credential"
API_TIMEOUT = 0.4

_VARIABLE = [
    (re.compile(r"mcp-request-[0-9a-f-]{36}"), "<request-id>"),
    (re.compile(r"nonce=[0-9a-f]{16}"), "nonce=<nonce>"),
    # The words of a validation message may differ; this line names a version.
    (re.compile(r"\n +For further information visit \S+"), ""),
]


def stable(value: Any) -> Any:
    """``value`` with the parts that differ in every run as placeholders."""
    if isinstance(value, str):
        for pattern, placeholder in _VARIABLE:
            value = pattern.sub(placeholder, value)
        return value
    if isinstance(value, dict):
        return {key: stable(item) for key, item in value.items()}
    if isinstance(value, list):
        return [stable(item) for item in value]
    return value


# The fake API -------------------------------------------------------------


class FakeApi:
    """Answers the scripted replies in order and keeps what was asked."""

    def __init__(self) -> None:
        self.replies: Deque[Dict[str, Any]] = deque()
        self.exchanges: List[Dict[str, Any]] = []
        self.problems: List[str] = []
        self.failed: List[str] = []
        self.jwks: Dict[str, Any] = {"keys": []}
        # Replies of the sign-in service, when a case does not want the usual ones.
        self.sign_in: Dict[str, Deque[Dict[str, Any]]] = {}
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            disable_nagle_algorithm = True

            def log_message(self, *args: Any) -> None:
                pass

            def _serve(self) -> None:
                fake.serve(self)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _serve

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(
            target=self.server.serve_forever, args=(0.01,), daemon=True
        ).start()

    def script(self, replies: List[Dict[str, Any]]) -> None:
        self.replies = deque(replies)
        self.exchanges = []
        self.problems = []
        self.sign_in = {}

    def _usual(self, path: str) -> Optional[Dict[str, Any]]:
        if path == "/oauth/v2/jwks":
            return {"status": 200, "body": self.jwks, "recorded": "<jwks>"}
        if path == "/oauth/v2/token":
            body = {"access_token": SERVICE_TOKEN, "expires_in": 3600}
            return {"status": 200, "body": body}
        return None

    def serve(self, request: BaseHTTPRequestHandler) -> None:
        target = urlsplit(request.path)
        raw = request.rfile.read(int(request.headers.get("Content-Length") or 0))
        special = self.sign_in.get(target.path)
        reply = special.popleft() if special else self._usual(target.path)
        if reply is None:
            if not self.replies:
                self.problems.append(f"no reply for {request.command} {target.path}")
                reply = {"status": 599, "body": {}}
            else:
                reply = self.replies.popleft()
        body: Any = None
        if raw:
            try:
                body = json.loads(raw)
            except ValueError:
                body = dict(parse_qsl(raw.decode()))
        answer = {k: v for k, v in reply.items() if k != "recorded"}
        if "recorded" in reply:
            answer["body"] = reply["recorded"]
        self.exchanges.append(
            {
                "request": {
                    "method": request.command,
                    "path": target.path,
                    "query": [
                        list(pair)
                        for pair in parse_qsl(target.query, keep_blank_values=True)
                    ],
                    "body": body,
                    "team": request.headers.get("X-Team-Id"),
                },
                "response": answer,
            }
        )
        fault = reply.get("fault")
        if fault == "timeout":
            time.sleep(API_TIMEOUT * 1.5)
        if fault:
            request.close_connection = True
            return
        if "raw" in reply:
            payload = str(reply["raw"]).encode()
        elif reply["status"] == 204:
            payload = b""
        else:
            payload = json.dumps(reply["body"]).encode()
        with contextlib.suppress(OSError):
            request.send_response(reply["status"])
            for name, value in (reply.get("headers") or {}).items():
                request.send_header(name, value)
            request.send_header("Content-Type", "application/json")
            request.send_header("Content-Length", str(len(payload)))
            request.end_headers()
            request.wfile.write(payload)

    def finish(self, name: str) -> List[Dict[str, Any]]:
        if self.replies:
            self.problems.append(f"{len(self.replies)} replies were not used")
        if self.problems:
            self.failed.append(f"{name}: {'; '.join(self.problems)}")
        return self.exchanges


# Calls --------------------------------------------------------------------


class _ServiceCredential:
    def get_token(self) -> str:
        return SERVICE_TOKEN

    def invalidate(self) -> None:
        pass


def _settings(api_url: str, **more: Any) -> Settings:
    return Settings(  # type: ignore[call-arg]
        **{
            "_env_file": None,
            "api_url": api_url,
            "kb_base_url": cases.KB_BASE_URL,
            **more,
        }
    )


def _build(
    api_url: str, *, credentials: Any, pat: Optional[str], **settings: Any
) -> Any:
    client = AllyeApiClient(
        base_url=api_url,
        personal_access_token=pat,
        timeout=API_TIMEOUT,
        service_credentials=credentials,
    )
    server = build_server(
        AppContext(_settings(api_url, **settings), logging.getLogger("record"), client)
    )
    now = datetime.fromisoformat(CLOCK)
    tools = server.registry._tools
    tools["specs"]._now = lambda: now  # type: ignore[attr-defined]
    tools["productivity"]._service._clock = lambda: now  # type: ignore[attr-defined]
    return server


def _principal() -> request_context.McpPrincipal:
    return request_context.McpPrincipal(
        issuer=cases.ISSUER,
        user_id=cases.USER_ID,
        tenant_id=cases.TENANT_ID,
        client_id=cases.CLIENT_ID,
        resource=cases.RESOURCE,
        grant_id=cases.GRANT_ID,
        scopes=("mcp:tools",),
        expires_at=0,
    )


def _error(exc: McpHttpError) -> Dict[str, Any]:
    return {
        "status": exc.status_code,
        "code": exc.code,
        "message": exc.message,
        "retryable": exc.retryable,
    }


class _Validation:
    """Remembers the field errors of the last refused arguments."""

    def __init__(self, server: Any) -> None:
        self.fields: Optional[List[Dict[str, Any]]] = None
        execute = server.registry.execute

        async def watched(name: str, arguments: dict, context: AppContext) -> Any:
            self.fields = None
            try:
                return await execute(name, arguments, context)
            except Exception as exc:
                found: Optional[BaseException] = exc
                while found and not isinstance(found, ValidationError):
                    found = found.__context__
                if isinstance(found, ValidationError):
                    self.fields = [
                        {
                            "field": ".".join(
                                str(part) for part in item["loc"] if part != "action"
                            ),
                            # Our own text, which has to stay word for word.
                            "text": (
                                str(item["msg"]).removeprefix("Value error, ")
                                if item["type"] == "value_error"
                                else None
                            ),
                        }
                        for item in found.errors()
                    ]
                raise

        server.registry.execute = watched


async def _record_calls(api: FakeApi) -> Dict[str, Any]:
    servers = {
        "grant": _build(api.url, credentials=_ServiceCredential(), pat=None),
        "pat": _build(api.url, credentials=None, pat="invented"),
        "grant without kb": _build(
            api.url, credentials=_ServiceCredential(), pat=None, kb_base_url=""
        ),
    }
    watchers = {name: _Validation(server) for name, server in servers.items()}
    calls, messages = [], []
    for case in cases.calls():
        mode = case.get("as", "grant")
        api.script(case["replies"])
        request = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": case.get("method", "tools/call"),
            "params": case.get("params")
            or {"name": case.get("tool"), "arguments": case.get("arguments")},
        }
        watchers[mode].fields = None
        request_context._session_store.clear()
        servers[mode].context._user_teams = []
        scope = (
            request_context.request_scope(_principal())
            if mode != "pat"
            else contextlib.nullcontext()
        )
        outcome: Dict[str, Any]
        try:
            with scope:
                answer = await servers[mode].handle(request)
            outcome = {key: answer[key] for key in ("result", "error") if key in answer}
        except McpHttpError as exc:
            outcome = {"httpError": _error(exc)}
        except Exception as exc:
            # Over HTTP this is a 500 with a fixed text, over stdio the text.
            outcome = {"failure": str(exc)}
        entry = {"name": case["name"], "as": mode}
        if "tool" in case:
            entry |= {"tool": case["tool"], "arguments": case["arguments"]}
        else:
            entry |= {"method": case["method"], "params": case["params"]}
        entry["api"] = api.finish(case["name"])
        if "tool" in case and "result" in outcome:
            result = outcome["result"]
            content = result["content"]
            assert len(content) == 1 and content[0]["type"] == "text"
            entry["result"] = {
                "text": content[0]["text"],
                "isError": bool(result.get("isError")),
            }
            if watchers[mode].fields is not None:
                entry["validation"] = watchers[mode].fields
        else:
            entry |= outcome
        (calls if "tool" in case else messages).append(stable(entry))
    return {"calls": calls, "messages": messages}


def _definitions(api: FakeApi) -> Dict[str, Any]:
    server = _build(api.url, credentials=None, pat=None)
    return {
        "tools": server.registry.list_definitions(),
        "prompts": server.prompt_registry.list_definitions(),
        "resources": [
            {
                "uri": "allye://my-teams",
                "name": "My Teams",
                "mimeType": "application/json",
            }
        ],
    }


# HTTP ---------------------------------------------------------------------


class Keys:
    """Signing keys made for this run."""

    def __init__(self) -> None:
        self.own = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.other = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def jwks(self) -> Dict[str, Any]:
        public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.own.public_key()))
        return {"keys": [{**public, "kid": "key-1", "alg": "RS256", "use": "sig"}]}

    def token(self, recipe: Dict[str, Any]) -> str:
        """A token from ``{header, claims, without, signature}``; ``iat``, ``nbf``
        and ``exp`` are seconds from now."""
        now = int(time.time())
        claims = {**cases.CLAIMS, **recipe.get("claims", {})}
        for name in ("iat", "nbf", "exp"):
            if isinstance(claims.get(name), int):
                claims[name] += now
        for name in recipe.get("without", []):
            claims.pop(name, None)
        header = {"typ": "at+jwt", "kid": "key-1", **recipe.get("header", {})}
        header = {key: value for key, value in header.items() if value is not None}
        algorithm = header.pop("alg", "RS256")
        key: Any = self.other if recipe.get("signature") == "other" else self.own
        if algorithm == "HS256":
            key = "x" * 32
        elif algorithm == "none":
            key = None
        # ``typ`` is set by the library when the header has none.
        if "typ" not in header:
            header["typ"] = None
        # encode() checks the type of iss; a recipe may want a wrong one.
        return jwt.PyJWS().encode(
            json.dumps(claims).encode(), key, algorithm=algorithm, headers=header
        )


@dataclass
class _Http:
    status: int
    headers: Dict[str, str]
    body: Any = field(default=None)


_DROPPED_HEADERS = frozenset({"date", "server", "content-length"})


def _send(port: int, request: Dict[str, Any], tokens: List[str]) -> _Http:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    connection.putrequest(request["method"], request["path"])
    body = request.get("rawBody")
    if "repeatBody" in request:
        body = '"' + "x" * request["repeatBody"] + '"'
    if "body" in request:
        body = json.dumps(request["body"])
    for name, value in request["headers"]:
        if value.count("<token>"):
            value = value.replace("<token>", tokens.pop(0))
        connection.putheader(name, value)
    if body is not None:
        connection.putheader("Content-Length", str(len(body.encode())))
    connection.endheaders()
    with contextlib.suppress(OSError):
        if body is not None:
            connection.send(body.encode())
    response = connection.getresponse()
    raw = response.read().decode()
    headers = {
        name.lower(): value
        for name, value in response.getheaders()
        if name.lower() not in _DROPPED_HEADERS
    }
    connection.close()
    try:
        parsed: Any = json.loads(raw) if raw else None
    except ValueError:
        parsed = raw
    return _Http(response.status, headers, parsed)


async def _record_http(api: FakeApi, keys: Keys) -> List[Dict[str, Any]]:
    api.jwks = keys.jwks()
    recorded = []
    for case in cases.http():
        grant = case.get("grant", [cases.active_grant()])
        calls_grant = case.get("token") is not None and not case.get("stopsAtToken")
        api.script((grant if calls_grant else []) + case.get("replies", []))
        api.sign_in = {path: deque(r) for path, r in case.get("signIn", {}).items()}
        api_url = cases.CLOSED_URL if case.get("apiDown") else api.url
        credentials = OAuthClientCredentials(
            token_url=f"{cases.CLOSED_URL if case.get('tokenDown') else api.url}"
            "/oauth/v2/token",
            client_id="invented-client",
            client_secret="invented-secret",
            resource=cases.INTERNAL_RESOURCE,
        )
        request_context._session_store.clear()
        server = _build(api_url, credentials=credentials, pat=None)
        transport = HttpTransport(
            server,
            host="127.0.0.1",
            port=0,
            auth_server_url=cases.ISSUER,
            mcp_resource=cases.RESOURCE,
            allowed_origins=[cases.ORIGIN],
            jwt_validator=JWTValidator(
                jwks_client=JWKSClient(
                    f"{cases.CLOSED_URL if case.get('jwksDown') else api.url}"
                    "/oauth/v2/jwks"
                ),
                issuer=cases.ISSUER,
                resource=cases.RESOURCE,
            ),
            api_client=server.context.api_client,
        )
        await transport._start()
        try:
            runner: Any = transport._runner
            port = runner.addresses[0][1]
            recipe = case.get("token")
            tokens = [] if recipe is None else [keys.token(recipe)] * 2
            answer = await asyncio.to_thread(_send, port, case["request"], tokens)
        finally:
            await transport._cleanup()
        entry = {
            key: case[key]
            for key in ("name", "token", "jwksDown", "tokenDown", "apiDown", "request")
            if key in case
        }
        entry["upstream"] = api.finish(case["name"])
        entry["response"] = {
            "status": answer.status,
            "headers": dict(sorted(answer.headers.items())),
            "body": answer.body,
        }
        recorded.append(stable(entry))
    return recorded


# Fixed error texts ----------------------------------------------------------

# Modules whose error texts no client ever gets, and why.
NOT_FOR_CLIENTS = {
    "application/tools/skills.py": "the retired skills tool, which is not registered",
    "application/formatters/skill.py": "no error text",
    "domain/skills.py": "only the retired skills tool gets to these checks",
    "infrastructure/auth/errors.py": "programming errors",
    "infrastructure/auth/jwks_client.py": "the transport answers its own text",
    "infrastructure/auth/jwt_validator.py": "the transport answers its own text",
    "infrastructure/config.py": "the server does not start",
    "infrastructure/observability.py": "only for the log",
    "infrastructure/request_context.py": "programming error",
    "main.py": "the server does not start",
}
_ERROR_CALLS = frozenset(
    "error_text McpHttpError unavailable _auth_unavailable _const KbReferenceError "
    "_not_saved".split()
)
_ERROR_FUNCTION = re.compile(
    r"(^_?explain|hint$|^_refusal$|error_text$|^validate_bulk$)"
)
_ERROR_CONSTANT = re.compile(
    r"(_ERRORS?$|_ERROR_TEXTS?$|_NOT_FOUND_TEXT|_RATE_LIMITED|_ADVICE$|_REREAD$"
    r"|_NO_SENTENCE|_NOT_SAVED|_NOT_PROCESSED|APPROVE_RULE|QUESTIONS_HINT)"
)
_REFUSAL_START = re.compile(
    r"^(❌|⚠️ Could|Provide `|Invalid action|Unsupported|Failed|Graph traversal timed"
    r"|Relations lookup timed|\{\} has only v|Nothing to diff)"
)
_PLACEHOLDER = re.compile(r"\{\w*\}")


def _template(node: Optional[ast.AST]) -> Optional[str]:
    if isinstance(node, ast.Constant):
        return node.value if isinstance(node.value, str) else None
    if isinstance(node, ast.JoinedStr):
        return "".join(
            str(part.value) if isinstance(part, ast.Constant) else "{}"
            for part in node.values
        )
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        parts = [_template(node.left), _template(node.right)]
        if any(parts):
            return "".join(part or "{}" for part in parts)
    return None


def _sentence(text: Optional[str]) -> bool:
    words = re.findall(r"[A-Za-z]{2,}", _PLACEHOLDER.sub(" ", text or ""))
    return len(words) >= 3 and " " in (text or "").strip()


def _strings(node: ast.AST) -> Iterator[str]:
    """Every whole text under ``node``; the parts of one text are not repeated."""
    found = _template(node)
    if found is not None:
        yield found
        return
    if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
        return  # a docstring
    for child in ast.iter_child_nodes(node):
        yield from _strings(child)


def _name(node: ast.AST) -> str:
    return ast.unparse(node).split(".")[-1]


def fixed_error_texts() -> List[Dict[str, str]]:
    """The error texts in the source that a client can get, ``{}`` for a value."""
    found: Dict[str, str] = {}
    for path in sorted(SOURCE.rglob("*.py")):
        module = path.relative_to(SOURCE).as_posix()
        if module in NOT_FOR_CLIENTS:
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            texts: List[str] = []
            if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call):
                texts = list(_strings(node.exc))
            elif isinstance(node, ast.Call) and _name(node.func) in _ERROR_CALLS:
                texts = list(_strings(node))
            elif isinstance(node, ast.Call) and _name(node.func) == "text":
                texts = [t for t in _strings(node) if _REFUSAL_START.match(t)]
            elif isinstance(node, ast.FunctionDef):
                if _ERROR_FUNCTION.search(node.name):
                    texts = [t for part in node.body for t in _strings(part)]
            elif isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value:
                target = (
                    node.targets[0] if isinstance(node, ast.Assign) else node.target
                )
                if _ERROR_CONSTANT.search(_name(target)):
                    texts = list(_strings(node.value))
            for text in texts:
                text = _PLACEHOLDER.sub("{}", text)
                if _sentence(text):
                    found.setdefault(text, module)
    return [{"text": text, "source": found[text]} for text in sorted(found)]


def shows(text: str, template: str) -> bool:
    """Whether ``text`` has the words of ``template``, in this order."""
    position = 0
    for part in template.split("{}"):
        found = text.find(part.strip("\n"), position)
        if found < 0:
            return False
        position = found + len(part.strip("\n"))
    return True


def recorded_texts(calls: Dict[str, Any], exchanges: List[Dict[str, Any]]) -> List[str]:
    """Every text a client got."""

    def texts(value: Any) -> Iterator[str]:
        if isinstance(value, str):
            yield value
        elif isinstance(value, (dict, list)):
            for item in value.values() if isinstance(value, dict) else value:
                yield from texts(item)

    found: List[str] = []
    for entry in calls["calls"] + calls["messages"]:
        for key in ("result", "error", "httpError", "failure"):
            found += texts(entry.get(key))
    for exchange in exchanges:
        found += texts(exchange["response"]["body"])
    return found


# Files ----------------------------------------------------------------------


def record() -> Dict[str, Any]:
    """The three files, as data."""
    api = FakeApi()
    calls = asyncio.run(_record_calls(api))
    exchanges = asyncio.run(_record_http(api, Keys()))
    if api.failed:
        raise SystemExit("Wrong replies for:\n" + "\n".join(api.failed))
    texts = fixed_error_texts()
    return {
        "definitions.json": _definitions(api),
        "calls.json": {
            "clock": CLOCK,
            "kbBaseUrl": cases.KB_BASE_URL,
            "person": {
                "userId": cases.USER_ID,
                "tenantId": cases.TENANT_ID,
                "grantId": cases.GRANT_ID,
                "clientId": cases.CLIENT_ID,
                "resource": cases.RESOURCE,
            },
            "errorTexts": [t for t in texts if t["text"] not in cases.UNREACHABLE],
            "unreachableTexts": [
                {**t, "reason": cases.UNREACHABLE[t["text"]]}
                for t in texts
                if t["text"] in cases.UNREACHABLE
            ],
            **calls,
        },
        "http.json": {
            "issuer": cases.ISSUER,
            "resource": cases.RESOURCE,
            "internalResource": cases.INTERNAL_RESOURCE,
            "allowedOrigins": [cases.ORIGIN],
            "claims": cases.CLAIMS,
            "exchanges": exchanges,
        },
    }


def rendered(data: Dict[str, Any]) -> str:
    """One line per entry of a list, so a change shows the call it belongs to."""

    def line(value: Any) -> str:
        return json.dumps(value, ensure_ascii=False)

    parts = []
    for key, value in data.items():
        if isinstance(value, list) and value:
            value = "[\n" + ",\n".join(f"  {line(item)}" for item in value) + "\n ]"
        else:
            value = line(value)
        parts.append(f" {line(key)}: {value}")
    return "{\n" + ",\n".join(parts) + "\n}\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--check", action="store_true", help="compare, do not write")
    check = parser.parse_args().check
    os.environ.clear()
    logging.disable(logging.CRITICAL)
    different = []
    for name, data in record().items():
        target = CONTRACT / name
        text = rendered(data)
        if check:
            if not target.exists() or target.read_text() != text:
                different.append(name)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
    if different:
        print(f"The contract is not what the server does: {', '.join(different)}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
