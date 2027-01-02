# Configuration

Settings are read from the environment of the process only, never from a `.env` file. A missing or wrong setting stops the
start with a message that names the setting and does not show its value.

## All modes

| Variable | Default | Meaning |
| --- | --- | --- |
| `ALLYE_TRANSPORT_MODE` | `stdio` | `stdio`, `http` or `both`. The image sets `http` |
| `ALLYE_API_URL` | `https://api.allye.app` in `stdio` mode; required otherwise | Address of the Allye API |
| `ALLYE_KB_BASE_URL` | empty | Public address of the knowledge base web app. Page URLs given to `kb` must start with it; empty refuses page URLs |
| `ALLYE_HTTP_TIMEOUT` | `30` | Seconds for one API request |
| `ALLYE_LOG_LEVEL` | `INFO` | `CRITICAL`, `ERROR`, `WARNING`, `INFO` or `DEBUG` |

The log is one JSON object per line when `RAILWAY_ENVIRONMENT` or `PRODUCTION` is set, else one text line. It goes to
standard error.

## stdio

| Variable | Meaning |
| --- | --- |
| `ALLYE_PAT_TOKEN` | Personal access token. HTTP requests never use it |

## HTTP

The first seven are required in `http` and `both` mode.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ALLYE_AUTH_SERVER_URL` | | Issuer of the access tokens; `<issuer>/token` gives the service credential |
| `ALLYE_JWKS_URL` | | Address of the signing keys |
| `ALLYE_MCP_CLIENT_ID` | | OAuth client of this server |
| `ALLYE_MCP_CLIENT_SECRET` | | Its secret |
| `ALLYE_MCP_RESOURCE` | | Public address of this server, and the audience of the access tokens |
| `ALLYE_INTERNAL_RESOURCE` | | Audience of the service credential |
| `ALLYE_ALLOWED_ORIGINS` | | JSON list of browser origins, at least one: `["https://allye.app"]` |
| `ALLYE_HTTP_HOST` | `127.0.0.1` | Address to listen on. The image sets `0.0.0.0` |
| `ALLYE_HTTP_PORT` | `3000` | Port |
| `ALLYE_JWKS_CACHE_TTL` | `3600` | Seconds that the signing keys are kept |
| `ALLYE_JWKS_REFETCH_COOLDOWN_SECONDS` | `10` | Least seconds between fetches forced by an unknown key |
