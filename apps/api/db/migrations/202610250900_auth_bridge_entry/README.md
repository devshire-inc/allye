# 202610250900_auth_bridge_entry

The table `auth_bridge_entry`: hashed link tokens, two-step tickets, OAuth state and counters of the sign-in (ALY-225).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
