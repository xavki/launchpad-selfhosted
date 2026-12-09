CREATE TYPE "public"."db_flavor" AS ENUM('postgres', 'pgvector');--> statement-breakpoint
ALTER TABLE "managed_database" ADD COLUMN "flavor" "db_flavor" DEFAULT 'postgres' NOT NULL;