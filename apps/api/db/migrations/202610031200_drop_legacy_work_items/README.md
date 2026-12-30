# 202610031200_drop_legacy_work_items

Archives and drops the tables, columns and enums of the removed Work Items module.

| File | When |
|---|---|
| `00_archive.post.sql` | post |
| `10_purge_and_drop.post.sql` | post |
| `20_enum_labels.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
