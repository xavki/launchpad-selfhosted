CREATE TYPE "public"."deployment_status" AS ENUM('queued', 'building', 'built', 'failed');--> statement-breakpoint
CREATE TYPE "public"."deployment_trigger" AS ENUM('manual');--> statement-breakpoint
CREATE TABLE "deployment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"status" "deployment_status" DEFAULT 'queued' NOT NULL,
	"trigger" "deployment_trigger" DEFAULT 'manual' NOT NULL,
	"branch" varchar(255) NOT NULL,
	"commit_sha" varchar(64),
	"commit_message" text,
	"image_tag" text,
	"error" text,
	"log" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deployment_project_created_at_idx" ON "deployment" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "deployment_one_active_per_project" ON "deployment" USING btree ("project_id") WHERE "deployment"."status" IN ('queued', 'building');