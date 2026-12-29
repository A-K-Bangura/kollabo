CREATE TABLE "project_resources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"title" text NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"created_by_member_id" uuid,
	"created_by_admin_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_member_id" uuid,
	"updated_by_admin_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_resources_created_by_actor" CHECK (("project_resources"."created_by_member_id" is not null) <> ("project_resources"."created_by_admin_id" is not null)),
	CONSTRAINT "project_resources_updated_by_actor" CHECK (("project_resources"."updated_by_member_id" is not null) <> ("project_resources"."updated_by_admin_id" is not null)),
	CONSTRAINT "project_resources_title_present" CHECK (char_length(btrim("project_resources"."title")) > 0),
	CONSTRAINT "project_resources_url_http" CHECK ("project_resources"."url" ~* '^https?://[^[:space:]]+$' and char_length("project_resources"."url") <= 2048)
);
--> statement-breakpoint
ALTER TABLE "project_resources" ADD CONSTRAINT "project_resources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resources" ADD CONSTRAINT "project_resources_created_by_admin_id_admin_users_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resources" ADD CONSTRAINT "project_resources_updated_by_admin_id_admin_users_id_fk" FOREIGN KEY ("updated_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resources" ADD CONSTRAINT "project_resources_created_by_fk" FOREIGN KEY ("created_by_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resources" ADD CONSTRAINT "project_resources_updated_by_fk" FOREIGN KEY ("updated_by_member_id","project_id") REFERENCES "public"."members"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_resources_project_created_idx" ON "project_resources" USING btree ("project_id","created_at");