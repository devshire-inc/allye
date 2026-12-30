# 202612291800_hook_client_kinds

A hook pairing may name `claude-code`, `codex` or `opencode` (ALY-351).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `inventory.sql` | by hand only, read-only counts |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
