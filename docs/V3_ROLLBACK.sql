-- Collabo V3 rollback: removes everything migrations 0004-0011 added, leaving the V2 schema.
-- (0010-0011 are V3.2's enrollment and Managed Collabos, and 0009 is V3.1's resources: rolling back past V3 takes them
-- with it. To undo only the newer releases and keep V3, use docs/V3_2_ROLLBACK.sql and docs/V3_1_ROLLBACK.sql.)
-- (0009 is V3.1's project resources: rolling back past V3 takes it with it. To undo ONLY V3.1 and keep V3,
-- use docs/V3_1_ROLLBACK.sql instead.)
--
--   !! DESTRUCTIVE. This deletes V3-only data: owner credentials, ownership history and transfers,
--   !! WhatsApp contacts and consent records, phone checks, notification settings, the outbox and
--   !! its attempts, and V3.1's project resources (links). V2 data (projects, members, tasks, assignees, notes, activity, admin audit) is
--   !! untouched. Prefer a Neon point-in-time restore or the branch you took before upgrading when
--   !! you can; use this only to revert the schema on purpose.
--
-- You normally do NOT need it to roll the APPLICATION back: V2 code runs unchanged on the V3 schema
-- (it ignores the new columns and tables). The one visible difference is the trigger that refuses to
-- deactivate an owner, which V2 code does not know about; if you must run V2 code against the V3
-- schema and need to remove an owner, drop that one trigger (see the end of this file).
--
-- Run as ONE transaction against the database you want to revert:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/V3_ROLLBACK.sql
-- Afterwards `npm run db:migrate` (with V3 code) re-applies 0004-0011 from scratch.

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

-- Project resources (0009, V3.1)
DROP TABLE IF EXISTS project_resources;

-- Messaging (0007, 0008)
DROP TRIGGER IF EXISTS notification_jobs_payload_frozen ON notification_jobs;
DROP FUNCTION IF EXISTS collabo_job_payload_frozen();
DROP TABLE IF EXISTS notification_attempts;
DROP TABLE IF EXISTS notification_jobs;
DROP TABLE IF EXISTS notification_platform;
DROP TABLE IF EXISTS project_notification_settings;
DROP TABLE IF EXISTS member_whatsapp_consents;
DROP TABLE IF EXISTS member_phone_verifications;
DROP TABLE IF EXISTS member_whatsapp_contacts;

-- Ownership (0004, 0005, 0006)
DROP TRIGGER IF EXISTS members_owner_must_stay_active ON members;
DROP TRIGGER IF EXISTS projects_owner_must_be_active_member ON projects;
DROP FUNCTION IF EXISTS collabo_owner_must_stay_active();
DROP FUNCTION IF EXISTS collabo_owner_must_be_active_member();
DROP TABLE IF EXISTS owner_proof_uses;
DROP TABLE IF EXISTS ownership_history;
DROP TABLE IF EXISTS ownership_transfers;
DROP TABLE IF EXISTS owner_setup_grants;
DROP TABLE IF EXISTS project_owner_credentials;

ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_ownership_consistent;
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_owner_member_fk;
ALTER TABLE projects
  DROP COLUMN IF EXISTS owner_member_id,
  DROP COLUMN IF EXISTS ownership_state,
  DROP COLUMN IF EXISTS owner_credential_version,
  DROP COLUMN IF EXISTS timezone,
  DROP COLUMN IF EXISTS notifications_paused_at;
ALTER TABLE tasks DROP COLUMN IF EXISTS schedule_revision;

DROP TYPE IF EXISTS notification_event;
DROP TYPE IF EXISTS notification_job_status;
DROP TYPE IF EXISTS provider_message_status;
DROP TYPE IF EXISTS verification_purpose;
DROP TYPE IF EXISTS verification_status;
DROP TYPE IF EXISTS contact_event;
DROP TYPE IF EXISTS provider_health;
DROP TYPE IF EXISTS ownership_event;
DROP TYPE IF EXISTS ownership_state;
DROP TYPE IF EXISTS setup_grant_purpose;
DROP TYPE IF EXISTS setup_grant_status;
DROP TYPE IF EXISTS transfer_status;

-- Forget that 0004-0011 were applied (Drizzle picks pending migrations by their timestamp), so a later
-- `npm run db:migrate` runs them again. 1796145070255 is the timestamp of 0004_v3_ownership.
DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= 1796145070255;

COMMIT;

-- Only if V2 application code must run against the V3 schema AND needs to deactivate an owner:
--   DROP TRIGGER members_owner_must_stay_active ON members;
