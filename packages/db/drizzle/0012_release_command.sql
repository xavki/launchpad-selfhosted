CREATE TYPE "public"."release_status" AS ENUM('succeeded', 'failed', 'timeout');--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "release_target" varchar(64);--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "release_command" jsonb;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "release_status" "release_status";--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "release_exit_code" integer;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "release_duration_ms" integer;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "release_target" varchar(64);--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "release_command" jsonb;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "release_timeout_seconds" integer DEFAULT 300 NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_release_target_format" CHECK ("project"."release_target" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_release_command_array" CHECK (jsonb_typeof("project"."release_command") = 'array' AND jsonb_array_length("project"."release_command") BETWEEN 1 AND 32);--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_release_timeout_range" CHECK ("project"."release_timeout_seconds" BETWEEN 10 AND 1800);