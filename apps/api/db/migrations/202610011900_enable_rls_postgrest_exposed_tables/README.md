# 202610011900_enable_rls_postgrest_exposed_tables

Enables row level security, without policies, on tables that only the API reads.

| File | When |
|---|---|
| `00_enable_rls.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
