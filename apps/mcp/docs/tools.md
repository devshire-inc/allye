# Tools

The fields and limits of each tool are in the input schema that `tools/list` returns. Actions and API routes:
[action-matrix.md](action-matrix.md). The code is in [`src/tools`](../src/tools).

| Tool | What it does |
| --- | --- |
| `allye_health_check` | Checks that the Allye API answers |
| `initialize` | Session context: user, organization, teams, open tasks and specs in review |
| `intelligence` | Memories: save, search, read, relations and preferences |
| `productivity` | Personal todos and their checklists |
| `kb` | Knowledge base pages: search, read, write by section, move, backlinks, history and restore |
| `skills` | Skills library: list, read, create, update, delete and revisions |
| `api_catalog` | Search, list and read API specifications |
| `team` | Default team and team members |
| `user_config` | Deprecated: returns no data. Use `memory_preferences` |
| `projects` | Projects and their apps |
| `epics` | Epics of a project |
| `specs` | Specs, their lifecycle, versions, anchors and dependencies |
| `tasks` | Tasks of a spec and their lifecycle |
| `hooks` | Starts the pairing of Allye hooks |

## Read-only organization

When an organization is read-only, the API refuses each write. Every tool then answers with a tool error, and the
connection stays:

```text
Error (ORGANIZATION_READ_ONLY): <sentence of the API>
Do not retry: tell the person. Reading, searching and exporting still work.
```

The sentence of the API says where to fix it. It is replaced by `This organization is read-only. Nothing was saved.`,
with no address, when the answer has no sentence or its `fixUrl` is missing or is not an `https` address (`http` only
for loopback).

## Prompts and resources

- Prompts: `api`, `mine`, `memory`, `todo`, `todo-add`.
- Resource: `allye://my-teams`, the teams of the signed-in person as JSON.
