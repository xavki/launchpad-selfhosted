-- Fase 6b: activación de logs de contenedores ajenos o de la plataforma, y su registro. Generada con drizzle-kit.
CREATE TYPE "public"."service_log_action" AS ENUM('enabled', 'disabled');--> statement-breakpoint
CREATE TABLE "service_log_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"container_name" varchar(128) NOT NULL,
	"action" "service_log_action" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_log_optin" (
	"container_name" varchar(128) PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_log_optin_name_format" CHECK ("service_log_optin"."container_name" ~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$')
);
--> statement-breakpoint
CREATE INDEX "service_log_audit_created_idx" ON "service_log_audit" USING btree ("created_at" DESC NULLS LAST);