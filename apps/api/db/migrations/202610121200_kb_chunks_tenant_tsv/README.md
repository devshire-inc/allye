# 202610121200_kb_chunks_tenant_tsv

A composite GIN index `(tenant_id, tsv)`, so a full-text search starts from the organization (ALY-43).

| File | When |
|---|---|
| `00_kb_chunks_tenant_tsv.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
