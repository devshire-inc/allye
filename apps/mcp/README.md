# Allye MCP server

Connects coding agents to Allye over the Model Context Protocol. TypeScript on Node, with the official MCP TypeScript SDK
([why](../../docs/adr/mcp-typescript-sdk.md)).

Staging and production run this server. The Python server in [`apps/mcp-py`](../mcp-py/README.md) is deployed no more
and will be deleted.

## Use the hosted server

Add a remote MCP server named `allye` with this address and sign in with the client's OAuth flow. Set no token and no
`Authorization` header.

```text
https://mcp.allye.app/mcp
```

```bash
# Claude Code
claude mcp add --transport http allye https://mcp.allye.app/mcp
# Codex
codex mcp add allye --url https://mcp.allye.app/mcp
codex mcp login allye
```

The hosted address replaces the PyPI package `allye-mcp`. The package stays at its last version and gets no updates.

## Run over stdio

For local use with a personal access token. Build from the root of the repository:

```bash
bun install
bun run --cwd apps/mcp build
```

Then let the MCP client start the program, with the token in its environment:

```json
{
  "command": "node",
  "args": ["/path/to/allye/apps/mcp/dist/main.js"],
  "env": { "ALLYE_PAT_TOKEN": "<token>" }
}
```

Give the token only in `ALLYE_PAT_TOKEN`. The program also accepts `--pat <token>`, but other users of the computer can see a
command argument in the process list.

The API is `https://api.allye.app` unless `ALLYE_API_URL` says otherwise. Standard output carries only protocol messages, the
log goes to standard error, and the program ends when the client closes its input.

## Settings

Only from the environment of the process: no `.env` file is read. The list: [docs/configuration.md](docs/configuration.md).

## Tools

[docs/tools.md](docs/tools.md) and [docs/action-matrix.md](docs/action-matrix.md). The server also offers prompts and the
`allye://my-teams` resource.

## Parts

| Path in `src` | What it does |
| --- | --- |
| `main.ts`, `config.ts` | Start and settings |
| `http.ts`, `stdio.ts` | The two modes. HTTP serves `/mcp`, `/health` and the protected resource metadata, and keeps no session |
| `auth/` | Checks the access token and asks the API whether the grant is active |
| `api/` | The client of the Allye API and the service credential |
| `server.ts` | The protocol server: a new one for each HTTP request, one for a stdio session |
| `tools/`, `format/`, `kb/` | The tools and the texts of their answers |
| `instructions.ts`, `prompts.ts`, `resources.ts` | Session instructions, prompts, resources |
| `logging.ts`, `observability.ts` | Log lines and the record of each 503 answer |

## Test

From the root of the repository:

```bash
bun run --cwd apps/mcp test        # Vitest; no network outside this computer
bun run --cwd apps/mcp lint
bun run --cwd apps/mcp typecheck
bun run --cwd apps/mcp build
docker build -f apps/mcp/Dockerfile -t allye-mcp .   # the production image
```

`contract/` holds tool definitions, calls and HTTP exchanges recorded from the Python server against a fake API with invented
data. `test/contract.test.ts` replays them. The recorder is `apps/mcp-py/scripts/record_contract.py`.

Deploy, rollback and log searches: [docs/runbooks/deploy.md](../../docs/runbooks/deploy.md).
