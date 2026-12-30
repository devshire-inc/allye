# 202610070001_memories_permission

Adds the permission module `memories` and gives it to the existing groups that hold the same right on `documentation_items` (ALY-36). Rollback deletes these rights: an older API that does not know the module cannot read rows that name it, and rights granted by hand have to be granted again.

| File | When |
|---|---|
| `00_enums.sql` | pre |
| `01_backfill_memories_permission.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
