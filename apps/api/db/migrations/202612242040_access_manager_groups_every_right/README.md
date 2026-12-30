# 202612242040_access_manager_groups_every_right

Gives the Admin group of every organization every right, as new organizations have it (ALY-304).

| File | When |
|---|---|
| `00_grant_every_right.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
