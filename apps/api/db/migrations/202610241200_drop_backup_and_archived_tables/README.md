# 202610241200_drop_backup_and_archived_tables

Drops old backup and archive tables that nothing reads (ALY-218).

| File | When |
|---|---|
| `00_drop.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
