# 202610260350_alpha_plan_limits

Creates the plans and their limits, and assigns organizations without a plan (ALY-238).

| File | When |
|---|---|
| `00_alpha_plan_limits.post.sql` | post |
| `00_seed_free_plan_when_absent.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
