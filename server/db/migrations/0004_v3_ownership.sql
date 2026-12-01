CREATE TYPE "public"."ownership_event" AS ENUM('created', 'legacy_assigned', 'admin_assigned', 'setup_granted', 'credential_set', 'credential_reset', 'transfer_started', 'transfer_cancelled', 'transfer_expired', 'transfer_accepted', 'owner_locked', 'proof_issued', 'secret_changed');--> statement-breakpoint
CREATE TYPE "public"."ownership_state" AS ENUM('established', 'setup_required', 'unresolved');--> statement-breakpoint
CREATE TYPE "public"."setup_grant_purpose" AS ENUM('initial_setup', 'pin_reset', 'admin_assignment');--> statement-breakpoint
CREATE TYPE "public"."setup_grant_status" AS ENUM('pending', 'used', 'revoked', 'expired');--> statement-breakpoint
CREATE TYPE "public"."transfer_status" AS ENUM('pending', 'accepted', 'cancelled', 'expired');--> statement-breakpoint
CREATE TABLE "owner_proof_uses" (
	"nonce" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "owner_setup_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"purpose" "setup_grant_purpose" NOT NULL,
	"status" "setup_grant_status" DEFAULT 'pending' NOT NULL,
	"secret_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"issued_by_admin_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "owner_setup_grants_used_consistent" CHECK (("owner_setup_grants"."status" = 'used') = ("owner_setup_grants"."used_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "ownership_history" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ownership_history_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" uuid NOT NULL,
	"event" "ownership_event" NOT NULL,
	"from_member_id" uuid,
	"to_member_id" uuid,
	"from_name" text,
	"to_name" text,
	"actor_type" text NOT NULL,
	"actor_member_id" uuid,
	"actor_admin_id" text,
	"actor_name" text,
	"reason" text,
	"transfer_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ownership_history_actor_type" CHECK ("ownership_history"."actor_type" in ('member', 'admin', 'system'))
);
--> statement-breakpoint
CREATE TABLE "ownership_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"initiator_member_id" uuid NOT NULL,
	"recipient_member_id" uuid NOT NULL,
	"initiator_name" text NOT NULL,
	"recipient_name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"status" "transfer_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"initiating_owner_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_admin_id" text,
	CONSTRAINT "ownership_transfers_not_self" CHECK ("ownership_transfers"."initiator_member_id" <> "ownership_transfers"."recipient_member_id"),
	CONSTRAINT "ownership_transfers_resolved_consistent" CHECK (("ownership_transfers"."status" = 'pending') = ("ownership_transfers"."resolved_at" is null))
);
--> statement-breakpoint
CREATE TABLE "project_owner_credentials" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"member_id" uuid NOT NULL,
	"credential_hash" text NOT NULL,
	"set_at_version" integer NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"lock_level" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "owner_member_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "ownership_state" "ownership_state" DEFAULT 'unresolved' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "owner_credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "timezone" text DEFAULT 'Africa/Freetown' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "notifications_paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "schedule_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "owner_proof_uses" ADD CONSTRAINT "owner_proof_uses_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_setup_grants" ADD CONSTRAINT "owner_setup_grants_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_setup_grants" ADD CONSTRAINT "owner_setup_grants_issued_by_admin_id_admin_users_id_fk" FOREIGN KEY ("issued_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_setup_grants" ADD CONSTRAINT "owner_setup_grants_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_history" ADD CONSTRAINT "ownership_history_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_history" ADD CONSTRAINT "ownership_history_actor_admin_id_admin_users_id_fk" FOREIGN KEY ("actor_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_history" ADD CONSTRAINT "ownership_history_transfer_id_ownership_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."ownership_transfers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_history" ADD CONSTRAINT "ownership_history_from_fk" FOREIGN KEY ("from_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_history" ADD CONSTRAINT "ownership_history_to_fk" FOREIGN KEY ("to_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_transfers" ADD CONSTRAINT "ownership_transfers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_transfers" ADD CONSTRAINT "ownership_transfers_resolved_by_admin_id_admin_users_id_fk" FOREIGN KEY ("resolved_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_transfers" ADD CONSTRAINT "ownership_transfers_initiator_fk" FOREIGN KEY ("initiator_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ownership_transfers" ADD CONSTRAINT "ownership_transfers_recipient_fk" FOREIGN KEY ("recipient_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_owner_credentials" ADD CONSTRAINT "project_owner_credentials_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_owner_credentials" ADD CONSTRAINT "owner_credentials_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "owner_proof_uses_expires_idx" ON "owner_proof_uses" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_setup_grants_one_pending" ON "owner_setup_grants" USING btree ("project_id") WHERE "owner_setup_grants"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "ownership_history_project_idx" ON "ownership_history" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ownership_transfers_one_pending" ON "ownership_transfers" USING btree ("project_id") WHERE "ownership_transfers"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "ownership_transfers_project_idx" ON "ownership_transfers" USING btree ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_member_fk" FOREIGN KEY ("owner_member_id","id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_ownership_consistent" CHECK (("projects"."ownership_state" = 'unresolved') = ("projects"."owner_member_id" is null));