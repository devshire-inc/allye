# 202610011100_migrations_pipeline_canary

First run of the pipeline: creates the ledger `allye_ops.schema_migrations` without touching application objects.

| File | When |
|---|---|
| `00_noop.sql` | pre |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
