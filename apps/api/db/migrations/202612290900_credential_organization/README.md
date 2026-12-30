# 202612290900_credential_organization

Every personal access token names its organization, and "last active" is kept per membership (ALY-331).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `10_backfill.sql` | pre |
| `20_finish.post.sql` | post |
| `down.sql` | by hand only |
| `inventory.sql` | by hand only, read-only counts |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
