# 202610242343_uploads_private_content_rewrite

Rewrites image addresses in stored content to attachment ids (`/api/storage/<id>`), in batches and with a backup of the original text (ALY-221). Safe to run again: rewritten text has nothing left to rewrite.

| File | When |
|---|---|
| `00_rewrite.post.sql` | post |
| `down.sql` | by hand only |
| `inventory.sql` | by hand only, read-only counts |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
