-- Collabo V3 notifications: starting rows, and rules the database itself enforces.
--
-- * Every existing Collabo gets the default notification settings (assignment, upcoming and overdue
--   on; whole-task completion off). Idempotent: Collabos that already have a row are left alone.
-- * The single platform row (the administrators' kill switch and the provider's last known state).
-- * Delivery attempts and consent records are append-only: rows can never be UPDATED or DELETED.
-- * A message's request body, once frozen for its first attempt, can never be changed. It may only
--   be erased (set to NULL) once the message is finished, which is how retention works. This is
--   what lets a retry reuse the same provider idempotency key with an identical request.
--
-- Reuses collabo_reject_update / collabo_reject_delete from migration 0003.

INSERT INTO "project_notification_settings" ("project_id")
SELECT p."id" FROM "projects" p
ON CONFLICT ("project_id") DO NOTHING;
--> statement-breakpoint

INSERT INTO "notification_platform" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint

CREATE TRIGGER "notification_attempts_no_update"
  BEFORE UPDATE ON "notification_attempts"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_update"();
--> statement-breakpoint

CREATE TRIGGER "notification_attempts_no_delete"
  BEFORE DELETE ON "notification_attempts"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_delete"();
--> statement-breakpoint

CREATE TRIGGER "member_whatsapp_consents_no_update"
  BEFORE UPDATE ON "member_whatsapp_consents"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_update"();
--> statement-breakpoint

CREATE TRIGGER "member_whatsapp_consents_no_delete"
  BEFORE DELETE ON "member_whatsapp_consents"
  FOR EACH ROW EXECUTE FUNCTION "collabo_reject_delete"();
--> statement-breakpoint

CREATE FUNCTION "collabo_job_payload_frozen"() RETURNS trigger AS $$
BEGIN
  IF OLD."payload_ciphertext" IS NOT NULL AND NEW."payload_ciphertext" IS NOT NULL
     AND NEW."payload_ciphertext" <> OLD."payload_ciphertext" THEN
    RAISE EXCEPTION 'the request body of a frozen message cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."payload_frozen_at" IS NOT NULL AND NEW."payload_frozen_at" IS DISTINCT FROM OLD."payload_frozen_at" THEN
    RAISE EXCEPTION 'the freeze time of a message cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."payload_ciphertext" IS NOT NULL AND NEW."payload_ciphertext" IS NULL
     AND OLD."status" NOT IN ('submitted', 'uncertain', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'the request body can only be erased once the message is finished'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER "notification_jobs_payload_frozen"
  BEFORE UPDATE ON "notification_jobs"
  FOR EACH ROW EXECUTE FUNCTION "collabo_job_payload_frozen"();
