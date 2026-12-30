# 202610141300_drop_legacy_documentation

Archives and drops the table and enums of the old documentation module (ALY-62). It refuses to run while a row holds an address with a password in it; clean the rows that the message names and run the post phase again. The archive is readable by its owner only.

| File | When |
|---|---|
| `00_archive.post.sql` | post |
| `10_drop.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
