# 202610301200_live_requests

Requests of an agent to its owner, their append-only audit trail and the push subscriptions (ALY-268). Audit rows are deleted only by `live_requests_retention_delete_run`, together with their run.

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
