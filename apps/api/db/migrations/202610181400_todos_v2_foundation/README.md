# 202610181400_todos_v2_foundation

Planning day, close time and manual order of the personal todos, with row level security and the delete rule of the user reference (ALY-144).

| File | When |
|---|---|
| `00_columns_rls.sql` | pre |
| `05_user_fk.sql` | pre |
| `10_indexes.sql` | pre |
| `20_backfill.post.sql` | post |
| `down.sql` | by hand only |
| `inventory.sql` | by hand only, read-only counts |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
