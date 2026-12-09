-- Fase 4: webhooks de GitHub y rollback. Generada con drizzle-kit y revisada a mano.
-- ADD VALUE en deployment_trigger es seguro aquí: ningún default, CHECK ni índice de esta tanda usa
-- 'webhook' ni 'rollback' (Postgres no permite usar un valor añadido en la misma transacción).
-- Al final se rellenan type y healthcheck_path de los deploys existentes con los del proyecto, la mejor
-- aproximación disponible (antes no se guardaban por deploy).
CREATE TYPE "public"."webhook_outcome" AS ENUM('processing', 'ping', 'queued', 'coalesced', 'ignored_event', 'ignored_ref', 'ignored_deleted', 'repo_mismatch', 'auto_deploy_off', 'project_stopped', 'invalid_payload', 'queue_unavailable');--> statement-breakpoint
ALTER TYPE "public"."deployment_trigger" ADD VALUE 'webhook';--> statement-breakpoint
ALTER TYPE "public"."deployment_trigger" ADD VALUE 'rollback';--> statement-breakpoint
CREATE TABLE "webhook_delivery" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"event" varchar(64) NOT NULL,
	"ref" varchar(1024),
	"after_sha" varchar(40),
	"outcome" "webhook_outcome" DEFAULT 'processing' NOT NULL,
	"deployment_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_delivery_id_format" CHECK ("webhook_delivery"."id" ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
);
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "type" "project_type";--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "healthcheck_path" varchar(255);--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "source_deployment_id" uuid;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "webhook_after_sha" varchar(40);--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "webhook_secret_enc" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "webhook_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "auto_deploy" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "redeploy_requested" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhook_delivery_project_received_idx" ON "webhook_delivery" USING btree ("project_id","received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "webhook_delivery_received_idx" ON "webhook_delivery" USING btree ("received_at");--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_source_deployment_id_deployment_id_fk" FOREIGN KEY ("source_deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "deployment" SET "type" = "project"."type", "healthcheck_path" = "project"."healthcheck_path" FROM "project" WHERE "deployment"."project_id" = "project"."id" AND "deployment"."type" IS NULL;
