# 202610241210_revoke_api_role_grants_rls_skill_slug_aliases

Revokes table privileges of the database roles that the API does not use, and enables row level security on `skill_slug_aliases` (ALY-218).

| File | When |
|---|---|
| `00_revoke_and_rls.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
