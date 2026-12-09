-- Fase 7: PostgreSQL gestionado por proyecto (BD, copias de seguridad y registro de operaciones) y dos
-- tipos de alerta nuevos (BD caída, copia fallida). Solo añade tipos, tablas y valores de enum.
CREATE TYPE "public"."db_backup_kind" AS ENUM('scheduled', 'manual', 'pre_restore', 'pre_import', 'pre_upgrade', 'final');--> statement-breakpoint
CREATE TYPE "public"."db_backup_status" AS ENUM('queued', 'running', 'ok', 'failed');--> statement-breakpoint
CREATE TYPE "public"."db_event_kind" AS ENUM('created', 'create_failed', 'deleted', 'delete_failed', 'backup_failed', 'restored', 'restore_failed', 'imported', 'import_failed', 'downloaded', 'upgraded', 'upgrade_failed', 'password_rotated', 'injection_changed');--> statement-breakpoint
CREATE TYPE "public"."managed_db_operation" AS ENUM('backup', 'restore', 'import', 'upgrade', 'rotate');--> statement-breakpoint
CREATE TYPE "public"."managed_db_status" AS ENUM('creating', 'ready', 'failed', 'deleting');--> statement-breakpoint
ALTER TYPE "public"."alert_kind" ADD VALUE 'db_down';--> statement-breakpoint
ALTER TYPE "public"."alert_kind" ADD VALUE 'backup_failed';--> statement-breakpoint
CREATE TABLE "database_backup" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"project_name" varchar(63) NOT NULL,
	"kind" "db_backup_kind" NOT NULL,
	"status" "db_backup_status" DEFAULT 'queued' NOT NULL,
	"size_bytes" bigint,
	"sha256" varchar(64),
	"pg_version" varchar(32),
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "database_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"project_name" varchar(63) NOT NULL,
	"kind" "db_event_kind" NOT NULL,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "managed_database" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"status" "managed_db_status" DEFAULT 'creating' NOT NULL,
	"operation" "managed_db_operation",
	"error" text,
	"image" text NOT NULL,
	"pg_version" varchar(32),
	"app_password_enc" text NOT NULL,
	"inject" boolean DEFAULT true NOT NULL,
	"env_name" varchar(128) DEFAULT 'DATABASE_URL' NOT NULL,
	"cpus" double precision NOT NULL,
	"memory_mb" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "managed_db_env_name_format" CHECK ("managed_database"."env_name" ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
	CONSTRAINT "managed_db_env_name_not_reserved" CHECK (upper("managed_database"."env_name") NOT IN ('PORT', 'HOSTNAME', 'PATH', 'HOME') AND upper("managed_database"."env_name") !~ '^(LD_|LAUNCHPAD_|LP_)')
);
--> statement-breakpoint
ALTER TABLE "database_backup" ADD CONSTRAINT "database_backup_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_event" ADD CONSTRAINT "database_event_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "managed_database" ADD CONSTRAINT "managed_database_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "database_backup_project_created_idx" ON "database_backup" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "database_backup_expires_idx" ON "database_backup" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "database_event_project_created_idx" ON "database_event" USING btree ("project_id","created_at" DESC NULLS LAST);