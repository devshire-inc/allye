# 202610041200_team_follows_project

Stores the default team of a person per organization (`user_tenant_settings`), and lets project data follow the team of its project (ALY-15).

| File | When |
|---|---|
| `00_user_tenant_settings.sql` | pre |
| `10_default_team_backfill_fn.sql` | pre |
| `20_project_apps_repository_url_normalized.sql` | pre |
| `50_comments_activity_team.post.sql` | post |
| `60_default_team_backfill.post.sql` | post |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
