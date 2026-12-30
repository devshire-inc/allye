# 202610030015_remove_legacy_work_items_permissions

Deletes the access group rights of the removed modules `work_items` and `boards`.

| File | When |
|---|---|
| `00_delete_permissions.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
