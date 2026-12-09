-- Fase 3: ejecución de contenedores. Migración escrita a mano a partir de la de drizzle-kit.
--
-- 1. El migrador de drizzle aplica TODAS las migraciones pendientes en UNA transacción, y Postgres no
--    permite usar en la misma transacción un valor añadido con ALTER TYPE ... ADD VALUE (el índice
--    parcial de abajo usa 'starting' y 'running'). Por eso el enum se recrea: tipo nuevo, conversión
--    de la columna vía text y borrado del viejo. Todo es transaccional.
-- 2. `port` es NOT NULL: los deploys existentes toman el puerto actual de su proyecto.
CREATE TYPE "public"."health_check_kind" AS ENUM('generated', 'image', 'http-probe', 'liveness');--> statement-breakpoint
DROP INDEX "deployment_one_active_per_project";--> statement-breakpoint
ALTER TYPE "public"."deployment_status" RENAME TO "deployment_status_old";--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('queued', 'building', 'built', 'failed', 'starting', 'running', 'stopped');--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "status" SET DATA TYPE "public"."deployment_status" USING "status"::text::"public"."deployment_status";--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "status" SET DEFAULT 'queued';--> statement-breakpoint
DROP TYPE "public"."deployment_status_old";--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "port" integer;--> statement-breakpoint
UPDATE "deployment" SET "port" = "project"."port" FROM "project" WHERE "deployment"."project_id" = "project"."id";--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "port" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "container_name" varchar(63);--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "health_check" "health_check_kind";--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "running_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "healthcheck_path" varchar(255) DEFAULT '/' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "deployment_one_running_per_project" ON "deployment" USING btree ("project_id") WHERE "deployment"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "deployment_one_active_per_project" ON "deployment" USING btree ("project_id") WHERE "deployment"."status" IN ('queued', 'building', 'starting');--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_port_range" CHECK ("deployment"."port" BETWEEN 1 AND 65535);--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_subdomain_not_reserved" CHECK ("project"."subdomain" NOT IN ('www', 'api', 'admin', 'launchpad', 'mail', 'caddy'));--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_healthcheck_path_format" CHECK ("project"."healthcheck_path" ~ '^/[A-Za-z0-9._~/%?=&-]{0,254}$');
