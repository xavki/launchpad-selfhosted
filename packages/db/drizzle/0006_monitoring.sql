-- Fase 6: historial de alertas y silencio de alertas por proyecto. Generada con drizzle-kit.
CREATE TYPE "public"."alert_kind" AS ENUM('deploy_failed', 'container_down', 'restart_loop', 'test');--> statement-breakpoint
CREATE TABLE "alert" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"kind" "alert_kind" NOT NULL,
	"deployment_id" uuid,
	"message" text NOT NULL,
	"delivered" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "alerts_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "alert" ADD CONSTRAINT "alert_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert" ADD CONSTRAINT "alert_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_project_kind_created_idx" ON "alert" USING btree ("project_id","kind","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "alert_created_idx" ON "alert" USING btree ("created_at");