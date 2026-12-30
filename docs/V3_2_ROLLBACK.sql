-- Collabo V3.2 rollback: removes only what migrations 0010 and 0011 added (public enrollment and Managed
-- Collabos), leaving V3.1 and V3 as they were.
--
--   !! DESTRUCTIVE, AND NOT SAFE WITH MANAGED COLLABOS. This deletes every Managed member's personal access
--   !! code, every enrollment setting and link, the sign-up records and the access log, and it forgets which
--   !! Collabos are Managed. A Managed Collabo that exists when this runs becomes an ordinary Collaborative one
--   !! that nobody knows the shared code of, so it is unreachable until an administrator rotates its code.
--   !! Only run it if no Managed Collabo has been created, or you have accepted that. Prefer a Neon
--   !! point-in-time restore or the branch you took before upgrading.
--
-- You normally do NOT need it to roll the APPLICATION back: V3.1 code runs on this schema and simply ignores the
-- new tables (Managed Collabos then cannot be entered, which is the safe way for them to fail).
--
-- Run as ONE transaction against the database you want to revert:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/V3_2_ROLLBACK.sql
-- Afterwards `npm run db:migrate` (with V3.2 code) applies 0010 and 0011 again from scratch.

BEGIN;

-- V3.2: public enrollment and Managed Collabos (0010, 0011)
DROP TRIGGER IF EXISTS members_membership_limit ON members;
DROP FUNCTION IF EXISTS collabo_enforce_membership_limit();
DROP TRIGGER IF EXISTS projects_mode_is_fixed ON projects;
DROP FUNCTION IF EXISTS collabo_project_mode_is_fixed();
DROP TABLE IF EXISTS project_access_events;
DROP TABLE IF EXISTS enrollment_attempts;
DROP TABLE IF EXISTS member_credentials;
DROP TABLE IF EXISTS project_enrollment;
ALTER TABLE projects DROP COLUMN IF EXISTS mode;
DROP TYPE IF EXISTS enrollment_state;
DROP TYPE IF EXISTS project_mode;

-- Forget that 0010 and 0011 were applied (Drizzle picks pending migrations by their timestamp), so a later
-- `npm run db:migrate` runs them again. 1798635863898 is the timestamp of 0010_v32_enrollment_managed.
DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= 1798635863898;

COMMIT;
