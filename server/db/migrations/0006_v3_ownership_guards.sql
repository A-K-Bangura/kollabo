-- Collabo V3 ownership guards: rules the database itself enforces, whatever the application does.
--
-- * ownership_history is an immutable log: rows can never be UPDATED, DELETED or TRUNCATED.
-- * A Collabo's owner must be an ACTIVE member of THAT Collabo (the composite foreign key already
--   ties them to the same Collabo; this adds "active").
-- * The owner can never be deactivated while they still own the Collabo. Ownership has to be
--   transferred (or an administrator has to reassign it) first.
--
-- Runs after the backfill on purpose: the backfill assigns owners and writes history.
-- Reuses collabo_reject_update / collabo_reject_delete from migration 0003.

CREATE TRIGGER "ownership_history_no_update"
  BEFORE UPDATE ON "ownership_history"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_update"();
--> statement-breakpoint

CREATE TRIGGER "ownership_history_no_delete"
  BEFORE DELETE ON "ownership_history"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_delete"();
--> statement-breakpoint

CREATE TRIGGER "ownership_history_no_truncate"
  BEFORE TRUNCATE ON "ownership_history"
  FOR EACH STATEMENT EXECUTE FUNCTION "collabo_reject_delete"();
--> statement-breakpoint

CREATE FUNCTION "collabo_owner_must_be_active_member"() RETURNS trigger AS $$
BEGIN
  IF NEW."owner_member_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "members"
    WHERE "id" = NEW."owner_member_id" AND "project_id" = NEW."id" AND "is_active"
  ) THEN
    RAISE EXCEPTION 'the owner of a Collabo must be one of its active members'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "projects_owner_must_be_active_member"
  BEFORE INSERT OR UPDATE OF "owner_member_id" ON "projects"
  FOR EACH ROW EXECUTE FUNCTION "collabo_owner_must_be_active_member"();
--> statement-breakpoint

CREATE FUNCTION "collabo_owner_must_stay_active"() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "projects" WHERE "owner_member_id" = NEW."id") THEN
    RAISE EXCEPTION 'the owner of a Collabo cannot be deactivated: transfer ownership first'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "members_owner_must_stay_active"
  BEFORE UPDATE OF "is_active" ON "members"
  FOR EACH ROW WHEN (OLD."is_active" AND NOT NEW."is_active")
  EXECUTE FUNCTION "collabo_owner_must_stay_active"();
