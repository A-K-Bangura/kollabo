-- Collabo V3.1 rollback: removes only what migration 0009 added (project resources), leaving V3 as it was.
--
--   !! DESTRUCTIVE. This deletes every saved resource link in every Collabo. Nothing else is touched:
--   !! tasks, members, ownership and messaging all stay exactly as they are. Prefer a Neon point-in-time
--   !! restore or the branch you took before upgrading when you can.
--
-- You normally do NOT need it to roll the APPLICATION back: V3 code runs unchanged on this schema, it simply
-- never looks at the extra table. Run it only to revert the schema on purpose.
--
-- Run as ONE transaction against the database you want to revert:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/V3_1_ROLLBACK.sql
-- Afterwards `npm run db:migrate` (with V3.1 code) applies 0009 again from scratch.

BEGIN;

-- Migrations are forgotten by timestamp, so rolling back 0009 while 0010 and 0011 are applied would leave their
-- objects behind but forget they exist. Undo V3.2 first.
DO $$
BEGIN
  IF to_regclass('public.project_enrollment') IS NOT NULL THEN
    RAISE EXCEPTION 'V3.2 is applied: run docs/V3_2_ROLLBACK.sql first';
  END IF;
END $$;

DROP TABLE IF EXISTS project_resources;

-- Forget that 0009 was applied (Drizzle picks pending migrations by their timestamp), so a later
-- `npm run db:migrate` runs it again. 1798533822799 is the timestamp of 0009_v31_resources.
DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= 1798533822799;

COMMIT;
