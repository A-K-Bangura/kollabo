-- Collabo V3.2 guards: rules the database itself enforces, whatever the application does.
--
-- * A Collabo's mode (collaborative / managed) never changes after it is created.
-- * A Collabo with a membership limit can never have more ACTIVE members than that limit, even if some
--   code path forgot to check. Simultaneous joins take turns on the Collabo's enrollment row, so two
--   requests for the last place cannot both succeed.
-- * project_access_events is an immutable log: rows can never be UPDATED, DELETED or TRUNCATED.
--
-- Reuses collabo_reject_update / collabo_reject_delete from migration 0003.

CREATE FUNCTION "collabo_project_mode_is_fixed"() RETURNS trigger AS $$
BEGIN
  IF NEW."mode" IS DISTINCT FROM OLD."mode" THEN
    RAISE EXCEPTION 'a Collabo''s mode cannot be changed after it is created'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "projects_mode_is_fixed"
  BEFORE UPDATE OF "mode" ON "projects"
  FOR EACH ROW EXECUTE FUNCTION "collabo_project_mode_is_fixed"();
--> statement-breakpoint

CREATE FUNCTION "collabo_enforce_membership_limit"() RETURNS trigger AS $$
DECLARE
  cap integer;
  seats integer;
BEGIN
  -- Only a member BECOMING active takes a seat (a new active row, or a removed member coming back).
  IF NEW."is_active" IS NOT TRUE THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."is_active" IS TRUE THEN
    RETURN NEW;
  END IF;

  -- Lock the Collabo's enrollment row so simultaneous joins are counted one after the other.
  SELECT "membership_limit" INTO cap
  FROM "project_enrollment"
  WHERE "project_id" = NEW."project_id"
  FOR UPDATE;
  IF cap IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT count(*) INTO seats
  FROM "members"
  WHERE "project_id" = NEW."project_id" AND "is_active" AND "id" <> NEW."id";
  IF seats >= cap THEN
    RAISE EXCEPTION 'COLLABO_MEMBERSHIP_LIMIT'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "members_membership_limit"
  BEFORE INSERT OR UPDATE OF "is_active" ON "members"
  FOR EACH ROW EXECUTE FUNCTION "collabo_enforce_membership_limit"();
--> statement-breakpoint

CREATE TRIGGER "project_access_events_no_update"
  BEFORE UPDATE ON "project_access_events"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_update"();
--> statement-breakpoint

CREATE TRIGGER "project_access_events_no_delete"
  BEFORE DELETE ON "project_access_events"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_delete"();
--> statement-breakpoint

CREATE TRIGGER "project_access_events_no_truncate"
  BEFORE TRUNCATE ON "project_access_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "collabo_reject_delete"();
