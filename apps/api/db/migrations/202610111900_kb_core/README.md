# 202610111900_kb_core

All tables of the knowledge base: spaces, pages, versions, events, links, chunks, attachments, comments and favourites (ALY-42). `prisma/schema.prisma` declares what Prisma can express; checks, partial indexes, triggers and generated columns live only in the SQL files.

| File | When |
|---|---|
| `00_kb_core.sql` | pre |
| `10_kb_core.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
