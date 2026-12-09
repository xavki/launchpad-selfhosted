-- Fase 5: variables de entorno por proyecto. Generada con drizzle-kit y revisada a mano.
-- ADD VALUE 'env' es seguro aquí: nada de esta migración usa el valor nuevo (mismo patrón que la 0003).
-- Al final, los deploys que ya tenían imagen quedan con la versión 0 de las variables (no existían).
CREATE TYPE "public"."env_var_scope" AS ENUM('runtime', 'build');--> statement-breakpoint
ALTER TYPE "public"."deployment_trigger" ADD VALUE 'env';--> statement-breakpoint
CREATE TABLE "project_env_var" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(128) NOT NULL,
	"scope" "env_var_scope" NOT NULL,
	"value_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_env_var_name_format" CHECK ("project_env_var"."name" ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
	CONSTRAINT "project_env_var_name_not_reserved" CHECK (upper("project_env_var"."name") NOT IN ('PORT', 'HOSTNAME', 'PATH', 'HOME') AND upper("project_env_var"."name") !~ '^(LD_|LAUNCHPAD_|LP_)'),
	CONSTRAINT "project_env_var_build_name_not_reserved" CHECK ("project_env_var"."scope" <> 'build' OR (upper("project_env_var"."name") NOT IN ('TMPDIR', 'TEMP', 'TMP', 'LANG', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA') AND upper("project_env_var"."name") !~ '^(DOCKER_|BUILDKIT_|BUILDX_)'))
);
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "env_runtime_version" integer;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "env_build_version" integer;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "env_runtime_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "env_build_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_env_var" ADD CONSTRAINT "project_env_var_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_env_var_project_name_unique" ON "project_env_var" USING btree ("project_id","name");--> statement-breakpoint
UPDATE "deployment" SET "env_runtime_version" = 0, "env_build_version" = 0 WHERE "image_tag" IS NOT NULL;
