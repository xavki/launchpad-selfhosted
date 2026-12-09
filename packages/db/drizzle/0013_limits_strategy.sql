CREATE TYPE "public"."deploy_strategy" AS ENUM('zero-downtime', 'recreate');--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "cpus" double precision;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "memory_mb" integer;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "deploy_strategy" "deploy_strategy";--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "runtime_config_version" integer;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "cpus" double precision;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "memory_mb" integer;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "deploy_strategy" "deploy_strategy" DEFAULT 'zero-downtime' NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "runtime_config_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_cpus_range" CHECK ("project"."cpus" BETWEEN 0.1 AND 4);--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_memory_mb_range" CHECK ("project"."memory_mb" BETWEEN 64 AND 8192);