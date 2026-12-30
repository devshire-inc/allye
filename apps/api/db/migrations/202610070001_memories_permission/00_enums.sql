-- 202610070001_memories_permission: phase pre (own transaction, before the deploy).
-- ALY-36 AC-22 / D-22: adds the `memories` label to ClientModule so memory and embeddings-index
-- routes can be guarded by memories:select / memories:update. The label is only used by the post
-- backfill (01_backfill_memories_permission.post.sql), because PostgreSQL rejects using a label in
-- the transaction that added it and the old build's Prisma client cannot read rows that use it.
-- ADD VALUE IF NOT EXISTS keeps the file safe if the label was already added out of band.
-- Labels added to existing enums cannot be removed (see down.sql).

DO $$
BEGIN
  IF to_regtype('public."ClientModule"') IS NULL THEN
    RAISE EXCEPTION 'memories_permission precondition failed: ClientModule enum is missing';
  END IF;

  -- Label guard: the enum must still contain the labels develop's schema expects (the set left by
  -- 202610031200_drop_legacy_work_items), so `memories` is appended after them (Prisma compares
  -- enum labels with schema.prisma).
  IF EXISTS (
    SELECT 1
      FROM unnest(ARRAY['documentation_items','access_management','api_catalog','audit',
                        'organization','skills','analytics','projects']) AS expected(label)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_enum e
        WHERE e.enumtypid = 'public."ClientModule"'::regtype AND e.enumlabel = expected.label)
  ) THEN
    RAISE EXCEPTION 'memories_permission label guard failed: ClientModule is missing expected labels';
  END IF;

  -- The retired labels must already be gone: 202610031200_drop_legacy_work_items (post) rebuilds
  -- ClientModule and refuses an unexpected label set, so appending `memories` before it ran would
  -- stall that post phase. Fail here, early, instead.
  IF EXISTS (
    SELECT 1 FROM pg_enum e
     WHERE e.enumtypid = 'public."ClientModule"'::regtype
       AND e.enumlabel = ANY (ARRAY['work_items', 'boards'])
  ) THEN
    RAISE EXCEPTION 'memories_permission label guard failed: ClientModule still has legacy labels work_items/boards (apply 202610031200_drop_legacy_work_items first)';
  END IF;
END
$$;

ALTER TYPE public."ClientModule" ADD VALUE IF NOT EXISTS 'memories';
