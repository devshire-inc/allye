-- 202612242040_access_manager_groups_every_right: manual rollback only, never run by CI.
-- Deletes nothing on purpose. The added rows cannot be told apart from rows an administrator added later, and the
-- groups that got them already manage access. Without these rows, ALY-300 leaves older organizations with nobody
-- who can give some rights.
SELECT 1;
