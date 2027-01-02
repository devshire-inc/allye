# Action matrix

Every tool and action, the fields that the input schema requires besides `action`, and the API routes that the recorded
calls of [`contract/`](../contract) reach. A call can use only some of them. An action checks some fields by itself, so it
can need more than the schema lists. What each tool does: [tools.md](tools.md).

| Tool | Action | Required by the schema | API routes |
| --- | --- | --- | --- |
| `allye_health_check` | none | none | `GET /health` |
| `initialize` | `init` | none | `GET /api/auth/profile`<br>`GET /api/specs`<br>`GET /api/tasks`<br>`GET /api/user-settings/default-team` |
| `intelligence` | `memory_save` | none | `GET /api/auth/profile`<br>`GET /api/user-settings/default-team`<br>`POST /api/memories/save` |
| `intelligence` | `memory_search` | none | `GET /api/auth/profile`<br>`POST /api/memories/search` |
| `intelligence` | `memory_graph` | none | `GET /api/memories/:memory/graph` |
| `intelligence` | `memory_relations` | none | `GET /api/memories/:memory/relations` |
| `intelligence` | `memory_relocation_candidates` | none | `GET /api/memories/relocation-candidates` |
| `intelligence` | `memory_relocation_apply` | none | `GET /api/user-settings/default-team`<br>`POST /api/memories/relocation-candidates/apply` |
| `intelligence` | `memory_relocation_dismiss` | none | `GET /api/user-settings/default-team`<br>`POST /api/memories/relocation-candidates/dismiss` |
| `intelligence` | `memory_preferences` | none | `GET /api/memories/preferences` |
| `intelligence` | `memory_get` | none | `GET /api/memories/:memory` |
| `intelligence` | `memory_list` | none | `GET /api/memories` |
| `productivity` | `todo_create` | none | `POST /api/todo-items`<br>`POST /api/todo-items/:item/checklist` |
| `productivity` | `todo_list` | none | `GET /api/todo-items`<br>`GET /api/todo-items/views/:bucket` |
| `productivity` | `todo_get` | none | `GET /api/todo-items/:item` |
| `productivity` | `todo_update` | none | `PATCH /api/todo-items/:item` |
| `productivity` | `todo_delete` | none | `DELETE /api/todo-items/:item` |
| `productivity` | `todo_stats` | none | `GET /api/todo-items/stats` |
| `productivity` | `todo_search` | none | `GET /api/todo-items/search` |
| `productivity` | `todo_overdue` | none | `GET /api/todo-items/overdue` |
| `productivity` | `todo_upcoming` | none | `GET /api/todo-items/upcoming` |
| `productivity` | `todo_categories` | none | `GET /api/todo-items/categories` |
| `productivity` | `todo_tags` | none | `GET /api/todo-items/tags` |
| `productivity` | `todo_buckets` | none | `GET /api/todo-items/views` |
| `productivity` | `todo_move` | none | `POST /api/todo-items/:item/move` |
| `productivity` | `todo_checklist_add` | none | `GET /api/todo-items/:item`<br>`POST /api/todo-items/:item/checklist` |
| `productivity` | `todo_checklist_update` | none | `GET /api/todo-items/:item`<br>`PATCH /api/todo-items/:item/checklist/:checklistItem` |
| `productivity` | `todo_checklist_remove` | none | `DELETE /api/todo-items/:item/checklist/:checklistItem`<br>`GET /api/todo-items/:item` |
| `productivity` | `todo_help` | none | none |
| `kb` | `kb_spaces` | none | `GET /api/kb/spaces` |
| `kb` | `kb_tree` | `space` | `GET /api/kb/spaces/:space/tree` |
| `kb` | `kb_search` | `query` | `GET /api/kb/search` |
| `kb` | `kb_read` | `page` | `GET /api/kb/pages/:page`<br>`GET /api/kb/pages/:page/outline`<br>`GET /api/kb/pages/:page/section` |
| `kb` | `kb_create` | `title` | `GET /api/kb/pages/:page`<br>`POST /api/kb/pages` |
| `kb` | `kb_update` | `page`, `base_revision`, `base_content_sha256` | `PUT /api/kb/pages/:page` |
| `kb` | `kb_section` | `page`, `path`, `mode`, `text`, `base_revision` | `PUT /api/kb/pages/:page/section` |
| `kb` | `kb_move` | `page`, `parent` | `POST /api/kb/pages/:page/move` |
| `kb` | `kb_backlinks` | none | `GET /api/kb/pages/:page/backlinks`<br>`GET /api/kb/specs/:spec/pages` |
| `kb` | `kb_history` | `page` | `GET /api/kb/pages/:page/versions`<br>`GET /api/kb/pages/:page/versions/:version` |
| `kb` | `kb_restore` | `page`, `version` | `POST /api/kb/pages/:page/versions/:version/restore` |
| `skills` | `skill_list` | none | `GET /api/skills` |
| `skills` | `skill_get` | `skill_id` | `GET /api/skills/:skill` |
| `skills` | `skill_create` | `name`, `content`, `scope` | `GET /api/auth/profile`<br>`GET /api/user-settings/default-team`<br>`POST /api/skills` |
| `skills` | `skill_update` | `skill_id` | `GET /api/auth/profile`<br>`GET /api/user-settings/default-team`<br>`PATCH /api/skills/:skill` |
| `skills` | `skill_delete` | `skill_id` | `GET /api/user-settings/default-team`<br>`POST /api/skills/:skill/trash` |
| `skills` | `skill_list_revisions` | `skill_id` | `GET /api/skills/:skill/revisions` |
| `skills` | `skill_restore_revision` | `skill_id`, `revision_id` | `GET /api/user-settings/default-team`<br>`POST /api/skills/:skill/revisions/:revision/restore` |
| `api_catalog` | `api_catalog_search` | none | `GET /api/api-catalog/semantic/apis` |
| `api_catalog` | `api_catalog_list` | none | `GET /api/api-catalog` |
| `api_catalog` | `api_catalog_get` | none | `GET /api/api-catalog/:api` |
| `team` | `team_help` | none | none |
| `team` | `team_set_default` | none | `GET /api/auth/profile`<br>`PUT /api/user-settings/default-team` |
| `team` | `team_switch` | none | `GET /api/auth/profile`<br>`PUT /api/user-settings/default-team` |
| `team` | `team_list` | none | `GET /api/auth/profile`<br>`GET /api/user-settings/default-team` |
| `team` | `team_current` | none | `GET /api/auth/profile`<br>`GET /api/user-settings/default-team` |
| `team` | `team_members` | none | `GET /api/auth/profile`<br>`GET /api/members`<br>`GET /api/user-settings/default-team` |
| `user_config` | `create` | none | none |
| `user_config` | `list` | none | none |
| `user_config` | `get` | none | none |
| `user_config` | `update` | none | none |
| `user_config` | `delete` | none | none |
| `user_config` | `help` | none | none |
| `projects` | `project_list` | none | `GET /api/projects` |
| `projects` | `project_get` | `project` | `GET /api/projects/:project` |
| `projects` | `project_create` | `name`, `key` | `GET /api/auth/profile`<br>`GET /api/user-settings/default-team`<br>`POST /api/projects` |
| `projects` | `project_update` | `project` | `PATCH /api/projects/:project` |
| `projects` | `project_overview` | `project` | `GET /api/projects/:project/overview` |
| `projects` | `app_list` | `project` | `GET /api/projects/:project/apps` |
| `projects` | `app_create` | `project`, `name` | `POST /api/projects/:project/apps` |
| `projects` | `app_update` | `project`, `app` | `PATCH /api/projects/:project/apps/:app` |
| `projects` | `app_archive` | `project`, `app` | `POST /api/projects/:project/apps/:app/archive` |
| `projects` | `app_unarchive` | `project`, `app` | `POST /api/projects/:project/apps/:app/unarchive` |
| `projects` | `project_resolve` | `repository_url` | `POST /api/project-apps/resolve` |
| `epics` | `epic_list` | `project` | `GET /api/epics` |
| `epics` | `epic_get` | `epic` | `GET /api/epics/:epic` |
| `epics` | `epic_create` | `project`, `title` | `POST /api/epics` |
| `epics` | `epic_update` | `epic` | `PATCH /api/epics/:epic` |
| `epics` | `epic_cancel` | `epic` | `POST /api/epics/:epic/cancel` |
| `epics` | `epic_reopen` | `epic` | `POST /api/epics/:epic/reopen` |
| `specs` | `spec_list` | none | `GET /api/projects/:project/apps`<br>`GET /api/specs` |
| `specs` | `spec_get` | `spec` | `GET /api/specs/:spec`<br>`GET /api/specs/:spec/anchors`<br>`GET /api/specs/:spec/versions/:version` |
| `specs` | `spec_context` | `spec` | `GET /api/specs/:spec/context` |
| `specs` | `spec_create` | `project`, `title`, `type` | `GET /api/projects/:project/apps`<br>`POST /api/specs` |
| `specs` | `spec_validate` | `project`, `content` | `GET /api/projects/:project/apps`<br>`POST /api/specs/validate` |
| `specs` | `spec_update` | `spec` | `GET /api/projects/:project/apps`<br>`GET /api/specs/:spec`<br>`PATCH /api/specs/:spec` |
| `specs` | `spec_submit` | `spec` | `POST /api/specs/:spec/submit` |
| `specs` | `spec_back_to_draft` | `spec` | `POST /api/specs/:spec/back-to-draft` |
| `specs` | `spec_approve` | `spec`, `user_requested` | `POST /api/specs/:spec/approve` |
| `specs` | `spec_remove_approval` | `spec` | `POST /api/specs/:spec/remove-approval` |
| `specs` | `spec_cancel` | `spec` | `POST /api/specs/:spec/cancel` |
| `specs` | `spec_reopen` | `spec` | `POST /api/specs/:spec/reopen` |
| `specs` | `spec_versions` | `spec` | `GET /api/specs/:spec/versions` |
| `specs` | `spec_diff` | `spec` | `GET /api/specs/:spec`<br>`GET /api/specs/:spec/versions/:from/diff/:to` |
| `specs` | `spec_anchors` | `spec` | `GET /api/specs/:spec/anchors` |
| `specs` | `spec_coverage` | `spec` | `GET /api/specs/:spec/coverage` |
| `specs` | `spec_dependency_add` | `spec`, `depends_on` | `POST /api/specs/:spec/dependencies` |
| `specs` | `spec_dependency_remove` | `spec`, `depends_on` | `DELETE /api/specs/:spec/dependencies/:dependsOn` |
| `specs` | `spec_stale` | none | `GET /api/specs` |
| `tasks` | `task_list` | none | `GET /api/tasks` |
| `tasks` | `task_mine` | none | `GET /api/tasks` |
| `tasks` | `task_get` | `task` | `GET /api/tasks/:task` |
| `tasks` | `task_create` | `spec`, `title` | `GET /api/auth/profile`<br>`POST /api/tasks` |
| `tasks` | `task_update` | `task` | `DELETE /api/tasks/:task/dependencies/:dependsOn`<br>`PATCH /api/tasks/:task`<br>`POST /api/tasks/:task/dependencies` |
| `tasks` | `task_bulk_create` | `spec`, `tasks` | `POST /api/specs/:spec/tasks/bulk` |
| `tasks` | `task_start` | `task` | `POST /api/tasks/:task/start` |
| `tasks` | `task_stop` | `task` | `POST /api/tasks/:task/stop` |
| `tasks` | `task_submit` | `task` | `PATCH /api/tasks/:task`<br>`POST /api/tasks/:task/submit` |
| `tasks` | `task_request_changes` | `task` | `POST /api/tasks/:task/request-changes` |
| `tasks` | `task_complete` | `task` | `POST /api/tasks/:task/complete` |
| `tasks` | `task_cancel` | `task` | `POST /api/tasks/:task/cancel` |
| `tasks` | `task_reopen` | `task` | `POST /api/tasks/:task/reopen` |
| `tasks` | `task_next` | none | `GET /api/tasks/next` |
| `hooks` | `hooks_pair_start` | `challenge`, `device_name` | `POST /api/hook-pairings` |
