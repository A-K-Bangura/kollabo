CREATE TYPE "public"."contact_event" AS ENUM('verified_consented', 'number_changed', 'opted_out', 'opted_in_again', 'removed', 'admin_cleared');--> statement-breakpoint
CREATE TYPE "public"."notification_job_status" AS ENUM('queued', 'leased', 'submitted', 'uncertain', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."notification_event" AS ENUM('assignment', 'upcoming', 'overdue', 'completion', 'verification_otp');--> statement-breakpoint
CREATE TYPE "public"."provider_health" AS ENUM('ok', 'auth_failed', 'plan_expired', 'channel_disconnected', 'quota_exhausted', 'misconfigured');--> statement-breakpoint
CREATE TYPE "public"."provider_message_status" AS ENUM('processing', 'accepted', 'delivered', 'read', 'failed', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."verification_purpose" AS ENUM('enroll', 'authorise_change', 'reenable', 'remove');--> statement-breakpoint
CREATE TYPE "public"."verification_status" AS ENUM('pending', 'verified', 'expired', 'cancelled');--> statement-breakpoint
CREATE TABLE "member_phone_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"purpose" "verification_purpose" NOT NULL,
	"status" "verification_status" DEFAULT 'pending' NOT NULL,
	"phone_ciphertext" text NOT NULL,
	"phone_hash" text NOT NULL,
	"phone_masked" text NOT NULL,
	"next_phone_ciphertext" text,
	"next_phone_hash" text,
	"next_phone_masked" text,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"resends" integer DEFAULT 0 NOT NULL,
	"last_sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deliverable" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "member_phone_verifications_resolved_consistent" CHECK (("member_phone_verifications"."status" = 'pending') = ("member_phone_verifications"."resolved_at" is null))
);
--> statement-breakpoint
CREATE TABLE "member_whatsapp_consents" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "member_whatsapp_consents_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"event" "contact_event" NOT NULL,
	"consent_version" text,
	"phone_masked" text,
	"actor_type" "actor_type" DEFAULT 'member' NOT NULL,
	"actor_admin_id" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member_whatsapp_contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"phone_ciphertext" text NOT NULL,
	"phone_hash" text NOT NULL,
	"phone_masked" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"consent_version" text NOT NULL,
	"consent_text" text NOT NULL,
	"consented_at" timestamp with time zone NOT NULL,
	"opted_out_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_whatsapp_contacts_member_unique" UNIQUE("project_id","member_id"),
	CONSTRAINT "member_whatsapp_contacts_phone_unique" UNIQUE("project_id","phone_hash")
);
--> statement-breakpoint
CREATE TABLE "notification_attempts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "notification_attempts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"job_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"http_status" integer,
	"outcome" text NOT NULL,
	"provider_status" "provider_message_status",
	"error_code" text,
	"request_id" text,
	"retry_after_seconds" integer,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_attempts_kind" CHECK ("notification_attempts"."kind" in ('send', 'status_check'))
);
--> statement-breakpoint
CREATE TABLE "notification_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"task_id" uuid,
	"verification_id" uuid,
	"event" "notification_event" NOT NULL,
	"schedule_revision" integer DEFAULT 0 NOT NULL,
	"target_date" date,
	"dedupe_key" text NOT NULL,
	"settings_version" integer DEFAULT 0 NOT NULL,
	"status" "notification_job_status" DEFAULT 'queued' NOT NULL,
	"provider_status" "provider_message_status",
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 6 NOT NULL,
	"maybe_sent" boolean DEFAULT false NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"payload_ciphertext" text,
	"payload_hash" text,
	"payload_frozen_at" timestamp with time zone,
	"destination_masked" text,
	"provider_message_id" text,
	"provider_request_id" text,
	"provider_failure_code" text,
	"last_error_code" text,
	"cancellation_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"last_status_check_at" timestamp with time zone,
	CONSTRAINT "notification_jobs_dedupe_key_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "notification_jobs_attempts_range" CHECK ("notification_jobs"."attempts" >= 0 and "notification_jobs"."attempts" <= "notification_jobs"."max_attempts" + 3)
);
--> statement-breakpoint
CREATE TABLE "notification_platform" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_reason" text,
	"paused_by_admin_id" text,
	"provider_health" "provider_health" DEFAULT 'ok' NOT NULL,
	"provider_health_since" timestamp with time zone,
	"last_error_code" text,
	"last_request_id" text,
	"last_success_at" timestamp with time zone,
	"last_daily_run_at" timestamp with time zone,
	"last_daily_run_summary" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_platform_singleton" CHECK ("notification_platform"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "project_notification_settings" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"assignment_enabled" boolean DEFAULT true NOT NULL,
	"upcoming_enabled" boolean DEFAULT true NOT NULL,
	"overdue_enabled" boolean DEFAULT true NOT NULL,
	"completion_enabled" boolean DEFAULT false NOT NULL,
	"config_version" integer DEFAULT 1 NOT NULL,
	"updated_by_member_id" uuid,
	"updated_by_admin_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "member_phone_verifications" ADD CONSTRAINT "member_phone_verifications_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_phone_verifications" ADD CONSTRAINT "member_phone_verifications_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_whatsapp_consents" ADD CONSTRAINT "member_whatsapp_consents_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_whatsapp_consents" ADD CONSTRAINT "member_whatsapp_consents_actor_admin_id_admin_users_id_fk" FOREIGN KEY ("actor_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_whatsapp_consents" ADD CONSTRAINT "member_whatsapp_consents_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_whatsapp_contacts" ADD CONSTRAINT "member_whatsapp_contacts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_whatsapp_contacts" ADD CONSTRAINT "member_whatsapp_contacts_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_attempts" ADD CONSTRAINT "notification_attempts_job_id_notification_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."notification_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD CONSTRAINT "notification_jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD CONSTRAINT "notification_jobs_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_platform" ADD CONSTRAINT "notification_platform_paused_by_admin_id_admin_users_id_fk" FOREIGN KEY ("paused_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_notification_settings" ADD CONSTRAINT "project_notification_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_notification_settings" ADD CONSTRAINT "project_notification_settings_updated_by_admin_id_admin_users_id_fk" FOREIGN KEY ("updated_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "member_phone_verifications_one_pending" ON "member_phone_verifications" USING btree ("project_id","member_id") WHERE "member_phone_verifications"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "member_phone_verifications_expires_idx" ON "member_phone_verifications" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "member_whatsapp_consents_member_idx" ON "member_whatsapp_consents" USING btree ("project_id","member_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_attempts_job_idx" ON "notification_attempts" USING btree ("job_id","id");--> statement-breakpoint
CREATE INDEX "notification_jobs_claim_idx" ON "notification_jobs" USING btree ("next_attempt_at") WHERE "notification_jobs"."status" in ('queued', 'leased');--> statement-breakpoint
CREATE INDEX "notification_jobs_task_idx" ON "notification_jobs" USING btree ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "notification_jobs_member_idx" ON "notification_jobs" USING btree ("project_id","member_id","status");--> statement-breakpoint
CREATE INDEX "notification_jobs_status_idx" ON "notification_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "notification_jobs_provider_idx" ON "notification_jobs" USING btree ("last_status_check_at") WHERE "notification_jobs"."status" = 'submitted' and "notification_jobs"."provider_message_id" is not null;