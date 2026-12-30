# 202610211210_drop_default_team_backfill_fn

Drops a one-time function that read the removed Core Documents tables (ALY-173).

| File | When |
|---|---|
| `00_drop_fn.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
