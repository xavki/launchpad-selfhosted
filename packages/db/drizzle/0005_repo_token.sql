-- Fase 5b: token de GitHub cifrado para clonar repos privados. Generada con drizzle-kit.
ALTER TABLE "project" ADD COLUMN "repo_token_enc" text;