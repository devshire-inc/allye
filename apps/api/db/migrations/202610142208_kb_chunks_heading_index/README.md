# 202610142208_kb_chunks_heading_index

Adds `kb_chunks.heading_index`, so a search hit links to the right section when headings repeat; the sweeper fills it for older pages (ALY-54).

| File | When |
|---|---|
| `00_kb_chunks_heading_index.sql` | pre |
| `10_mark_pages_for_heading_index.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
