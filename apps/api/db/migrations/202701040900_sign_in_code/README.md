# 202701040900_sign_in_code

`auth_bridge_entry` also holds one-time codes sent by mail and the counters of their limits (ALY-373).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
