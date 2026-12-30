CREATE TYPE "public"."enrollment_state" AS ENUM('disabled', 'open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."project_mode" AS ENUM('collaborative', 'managed');--> statement-breakpoint
CREATE TABLE "enrollment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"secret_hash" text NOT NULL,
	"name_key" text NOT NULL,
	"sealed_credential" text,
	"sealed_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enrollment_attempts_attempt_unique" UNIQUE("project_id","attempt_id")
);
--> statement-breakpoint
CREATE TABLE "member_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "member_credentials_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "member_credentials_member_unique" UNIQUE("project_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "project_access_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_access_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_member_id" uuid,
	"actor_admin_id" text,
	"subject_member_id" uuid,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_enrollment" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"state" "enrollment_state" DEFAULT 'disabled' NOT NULL,
	"closed_reason" text,
	"link_key" text,
	"membership_limit" integer,
	"title" text,
	"description" text,
	"guidelines" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_enrollment_link_key_unique" UNIQUE("link_key"),
	CONSTRAINT "project_enrollment_limit_positive" CHECK ("project_enrollment"."membership_limit" is null or "project_enrollment"."membership_limit" > 0),
	CONSTRAINT "project_enrollment_closed_reason" CHECK (("project_enrollment"."state" = 'closed') = ("project_enrollment"."closed_reason" is not null)),
	CONSTRAINT "project_enrollment_link_present" CHECK (("project_enrollment"."state" = 'disabled') = ("project_enrollment"."link_key" is null))
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "mode" "project_mode" DEFAULT 'collaborative' NOT NULL;--> statement-breakpoint
ALTER TABLE "enrollment_attempts" ADD CONSTRAINT "enrollment_attempts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollment_attempts" ADD CONSTRAINT "enrollment_attempts_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_credentials" ADD CONSTRAINT "member_credentials_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_credentials" ADD CONSTRAINT "member_credentials_member_fk" FOREIGN KEY ("member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_access_events" ADD CONSTRAINT "project_access_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_access_events" ADD CONSTRAINT "project_access_events_actor_admin_id_admin_users_id_fk" FOREIGN KEY ("actor_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_access_events" ADD CONSTRAINT "project_access_events_actor_fk" FOREIGN KEY ("actor_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_access_events" ADD CONSTRAINT "project_access_events_subject_fk" FOREIGN KEY ("subject_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_enrollment" ADD CONSTRAINT "project_enrollment_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enrollment_attempts_sealed_idx" ON "enrollment_attempts" USING btree ("sealed_expires_at");--> statement-breakpoint
CREATE INDEX "project_access_events_project_idx" ON "project_access_events" USING btree ("project_id","created_at");