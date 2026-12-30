# 202612260723_end_open_sessions

Stores when the sessions of a person became valid, so a sign-out or a password change ends the older ones.

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
