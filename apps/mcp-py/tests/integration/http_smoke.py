"""Authenticated smoke against a running MCP OAuth v2 resource server.

The caller must provide the canonical ``ALLYE_MCP_URL`` ending in ``/mcp`` and
``ALLYE_MCP_ACCESS_TOKEN`` obtained by the OAuth runner. Credentials are never
printed and absence of either input is a hard failure, not a PAT fallback.
"""

from __future__ import annotations

import asyncio
import os

import aiohttp


async def main() -> None:
    url = os.environ.get("ALLYE_MCP_URL", "").rstrip("/")
    token = os.environ.get("ALLYE_MCP_ACCESS_TOKEN", "")
    if not url or not token:
        raise RuntimeError("ALLYE_MCP_URL and ALLYE_MCP_ACCESS_TOKEN are required")

    requests = (
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "initialize", "arguments": {"action": "init"}},
        },
    )
    headers = {"Authorization": f"Bearer {token}"}
    async with aiohttp.ClientSession() as session:
        for index, request in enumerate(requests):
            request_headers = dict(headers)
            if index:
                request_headers["MCP-Protocol-Version"] = "2025-06-18"
            async with session.post(
                url, json=request, headers=request_headers
            ) as response:
                payload = await response.json()
                if response.status != 200:
                    raise RuntimeError(
                        f"MCP smoke request {request['method']} failed with "
                        f"HTTP {response.status}"
                    )
                if payload.get("error") or (payload.get("result") or {}).get("isError"):
                    raise RuntimeError(
                        f"MCP smoke request {request['method']} returned an error"
                    )
                print(f"{request['method']}: HTTP {response.status}")


if __name__ == "__main__":
    asyncio.run(main())
