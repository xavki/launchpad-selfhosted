-- Fase 6: estado 'discarded' para los pushes que el worker descarta a propósito. Generada con drizzle-kit.
ALTER TYPE "public"."deployment_status" ADD VALUE 'discarded';