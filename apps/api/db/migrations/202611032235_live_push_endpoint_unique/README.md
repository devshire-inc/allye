# 202611032235_live_push_endpoint_unique

One push endpoint belongs to one person: a unique index, after removing duplicates (ALY-274).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
