CREATE TYPE "public"."external_route_action" AS ENUM('created', 'updated', 'deleted');--> statement-breakpoint
CREATE TABLE "external_network" (
	"name" varchar(40) PRIMARY KEY NOT NULL,
	"subnet" varchar(18),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_network_subnet_unique" UNIQUE("subnet"),
	CONSTRAINT "external_network_name_format" CHECK ("external_network"."name" ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$')
);
--> statement-breakpoint
CREATE TABLE "external_route" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subdomain" varchar(63) NOT NULL,
	"network" varchar(40) NOT NULL,
	"upstream_host" varchar(128) NOT NULL,
	"upstream_port" integer NOT NULL,
	"applied_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_route_subdomain_unique" UNIQUE("subdomain"),
	CONSTRAINT "external_route_subdomain_format" CHECK ("external_route"."subdomain" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
	CONSTRAINT "external_route_subdomain_not_reserved" CHECK ("external_route"."subdomain" NOT IN ('www', 'api', 'admin', 'launchpad', 'mail', 'caddy')),
	CONSTRAINT "external_route_upstream_host_format" CHECK ("external_route"."upstream_host" ~ '^[a-z0-9]([a-z0-9_.-]{0,126}[a-z0-9])?$' AND "external_route"."upstream_host" !~ '^[0-9.]+$'),
	CONSTRAINT "external_route_upstream_port_range" CHECK ("external_route"."upstream_port" BETWEEN 1 AND 65535)
);
--> statement-breakpoint
CREATE TABLE "external_route_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"route_id" uuid NOT NULL,
	"subdomain" varchar(63) NOT NULL,
	"action" "external_route_action" NOT NULL,
	"detail" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_route" ADD CONSTRAINT "external_route_network_external_network_name_fk" FOREIGN KEY ("network") REFERENCES "public"."external_network"("name") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_route_audit_created_idx" ON "external_route_audit" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "external_route_audit_route_idx" ON "external_route_audit" USING btree ("route_id");