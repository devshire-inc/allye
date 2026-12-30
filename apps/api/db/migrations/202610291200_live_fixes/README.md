# 202610291200_live_fixes

Segments, activity and labels of agent runs, and the new key of a subagent (ALY-262).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `10_drop_old_subagent_key.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
