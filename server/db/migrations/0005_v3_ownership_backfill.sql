-- Collabo V3 ownership backfill (hand-written, idempotent, non-destructive).
--
-- Drizzle applies every pending migration inside ONE transaction, so a failure here also rolls
-- back the schema migration before it: the database is never left half-upgraded.
--
-- It only fills the new owner columns and INSERTs history. It never deletes or rewrites any V2
-- data, and it never guesses.
--
-- WHO OWNS AN EXISTING COLLABO
-- V2 recorded no creator (`projects` has no created_by). The only creator that can be PROVEN is
-- the sole member of a one-member Collabo: a Collabo is always created with its creator as a
-- member, and members are never hard-deleted, so one member row in total can only be them.
-- Those Collabos get that member as owner in `setup_required`: there is an owner but no secret yet,
-- so owner-only actions stay blocked until a platform administrator authorises a single-use setup.
-- Every other existing Collabo stays `unresolved` (the column default) and waits in the
-- administrators' resolution queue. Nothing is inferred from task activity, names or join order,
-- and nobody can claim ownership with the project code alone.

WITH sole_member AS (
  SELECT p."id" AS project_id, m."id" AS member_id, m."name" AS member_name
  FROM "projects" p
  JOIN "members" m ON m."project_id" = p."id"
  WHERE p."ownership_state" = 'unresolved'
    AND p."owner_member_id" IS NULL
    AND m."is_active"
    AND (SELECT count(*) FROM "members" any_member WHERE any_member."project_id" = p."id") = 1
),
assigned AS (
  UPDATE "projects" p
  SET "owner_member_id" = s.member_id, "ownership_state" = 'setup_required'
  FROM sole_member s
  WHERE p."id" = s.project_id
  RETURNING p."id" AS project_id, s.member_id, s.member_name
)
INSERT INTO "ownership_history" (
  "project_id", "event", "to_member_id", "to_name", "actor_type", "reason"
)
SELECT
  project_id, 'legacy_assigned', member_id, member_name, 'system',
  'Only member of this Collabo when ownership was introduced, so necessarily its creator. Owner secret not yet set.'
FROM assigned;
