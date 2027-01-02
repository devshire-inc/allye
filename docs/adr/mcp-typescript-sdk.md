# The MCP server in TypeScript, on the official SDK

Status: accepted, December 2026.

## Context

The MCP server was the only Python part of Allye, with its own protocol and sign-in code that spoke one protocol revision.

## Decision

- **`apps/mcp` is TypeScript** and offers the tools of the Python server. It runs on Node; Bun only installs packages and starts
  scripts, as in the rest of the repository ([Node and Bun](node-26-and-bun.md)).
- **The official MCP TypeScript SDK v2** (the `server` and `node` packages of `@modelcontextprotocol`, versions 2.6 and 2.1) speaks the
  protocol, and `jose` checks token signatures.
- `apps/mcp` declares `zod` ^4.2 itself, because the SDK needs it. The shared version in the catalog stays 3 for the web app.
- Tools use the low-level `Server` of the SDK: one tool has one input branch per action, and the high-level helper is made for
  one flat schema per tool. No web framework: the Node adapter of the SDK is enough.

## What follows

- The contract recorded from the Python server (`apps/mcp/contract`) stays as a regression test.
- Stdio is a mode of the same program. No package is published.

## Other ways that we looked at

- **SDK v1:** a new server would start on the old line.
- **FastMCP, MCP-Nest, mcp-framework:** one more layer over the SDK, or their own, for things this server does not need.
