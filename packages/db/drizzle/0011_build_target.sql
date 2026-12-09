ALTER TABLE "deployment" ADD COLUMN "build_target" varchar(64);--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "build_target" varchar(64);--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_build_target_format" CHECK ("project"."build_target" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');