CREATE TYPE "public"."project_type" AS ENUM('unknown', 'dockerfile', 'node', 'static', 'python');--> statement-breakpoint
CREATE TABLE "admin_user" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"username" varchar(64) NOT NULL,
	"password_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_user_singleton" CHECK ("admin_user"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(63) NOT NULL,
	"repo_url" text NOT NULL,
	"branch" varchar(255) DEFAULT 'main' NOT NULL,
	"subdomain" varchar(63) NOT NULL,
	"port" integer DEFAULT 3000 NOT NULL,
	"type" "project_type" DEFAULT 'unknown' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_name_unique" UNIQUE("name"),
	CONSTRAINT "project_subdomain_unique" UNIQUE("subdomain"),
	CONSTRAINT "project_name_format" CHECK ("project"."name" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
	CONSTRAINT "project_subdomain_format" CHECK ("project"."subdomain" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
	CONSTRAINT "project_port_range" CHECK ("project"."port" BETWEEN 1 AND 65535),
	CONSTRAINT "project_repo_url_github" CHECK ("project"."repo_url" LIKE 'https://github.com/%')
);
--> statement-breakpoint
CREATE TABLE "session" (
	"token_hash" varchar(64) PRIMARY KEY NOT NULL,
	"admin_user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_admin_user_id_admin_user_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."admin_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_created_at_idx" ON "project" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "session_expires_at_idx" ON "session" USING btree ("expires_at");