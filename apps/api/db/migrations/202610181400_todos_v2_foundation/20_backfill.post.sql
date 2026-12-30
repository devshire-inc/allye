-- allye:no-transaction
-- allye:statement-timeout=30min
-- 202610181400_todos_v2_foundation / 20_backfill.post.sql: phase post (after the new build is healthy).
-- ALY-144.2 (BR-03, BR-04, BR-08, D-04, D-05, AC-08, AC-14, NFR-02): fills the new columns of legacy rows.
-- ONE USER PER TRANSACTION: the file is no-transaction on purpose; the DO block COMMITs after each user
-- (allowed because the statement runs outside an explicit transaction). Each user's work holds
-- pg_advisory_xact_lock(hashtextextended(user_id, 0)), the same lock the new build takes when it creates a
-- todo (cap + append position), so a todo created while the backfill runs keeps its position and the legacy
-- rows are numbered after the owner's current maximum.
-- Guarded updates (only NULL targets), so a re-run, or a run that arrives late, changes nothing it already
-- did. Legacy columns (due_date, completed_at, status, priority, updated_at) are never written.
--
--  * scheduled_for (D-04): from due_date, which the web app wrote as local midnight and the MCP as naive UTC.
--    An instant that can be a local midnight (zero seconds, minutes 0, 15, 30 or 45) maps through
--    ((due_date) + 12 hours)::date (minute :15 is the midnight of the +05:45 and +12:45 zones), exact for offsets UTC-11:59 .. UTC+12:00 (UTC-12 maps one day late,
--    documented); any other instant uses its UTC date; NULL stays NULL.
--  * closed_at (D-05): completed -> completed_at (updated_at when completed_at is NULL); cancelled -> updated_at.
--  * position (BR-08): owner's maximum + n * step in the legacy order (priority desc by enum declaration
--    order, due_date asc NULL last, created_at desc, id). step is 65536, lowered only for an owner whose
--    row count would not fit below 2,000,000,000.

DO $$
DECLARE
  user_ids text[];
  uid text;
  base_pos bigint;
  pending_rows bigint;
  step bigint;
BEGIN
  SELECT array_agg(DISTINCT user_id) INTO user_ids
    FROM public.todo_items
   WHERE (scheduled_for IS NULL AND due_date IS NOT NULL)
      OR (closed_at IS NULL AND status IN ('completed', 'cancelled'))
      OR position IS NULL;

  IF user_ids IS NULL THEN
    RETURN;
  END IF;

  FOREACH uid IN ARRAY user_ids LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(uid, 0));

    UPDATE public.todo_items
       SET scheduled_for = CASE
             WHEN date_part('second', due_date) = 0 AND date_part('minute', due_date) IN (0, 15, 30, 45)
               THEN (due_date + interval '12 hours')::date
             ELSE due_date::date
           END
     WHERE user_id = uid AND scheduled_for IS NULL AND due_date IS NOT NULL;

    UPDATE public.todo_items
       SET closed_at = CASE WHEN status = 'completed' THEN COALESCE(completed_at, updated_at) ELSE updated_at END
     WHERE user_id = uid AND closed_at IS NULL AND status IN ('completed', 'cancelled');

    SELECT COALESCE(max(position), 0), count(*) FILTER (WHERE position IS NULL)
      INTO base_pos, pending_rows
      FROM public.todo_items
     WHERE user_id = uid;

    IF pending_rows > 0 THEN
      step := GREATEST(1, LEAST(65536, (2000000000 - base_pos) / (pending_rows + 1)));
      UPDATE public.todo_items t
         SET position = (base_pos + ranked.rn * step)::integer
        FROM (
          SELECT id, row_number() OVER (ORDER BY priority DESC, due_date ASC NULLS LAST, created_at DESC, id) AS rn
            FROM public.todo_items
           WHERE user_id = uid AND position IS NULL
        ) ranked
       WHERE t.id = ranked.id AND t.user_id = uid AND t.position IS NULL;
    END IF;

    COMMIT;
  END LOOP;
END
$$;
