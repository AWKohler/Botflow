-- Hackathon mode: events run by the platform admin (docs/features/hackathon.md).
-- New tables only; nothing existing is altered. Idempotent; safe on a live
-- database and with older code still serving (it never reads these tables).
-- Run with scripts/migrate-hackathons.mjs BEFORE the code that reads them deploys.

CREATE TABLE IF NOT EXISTS "hackathons" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "tagline" text,
  "brief" text,
  "join_code" text NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "duration_minutes" integer DEFAULT 180 NOT NULL,
  "started_at" timestamp,
  "ends_at" timestamp,
  "paused_remaining_ms" bigint,
  "joins_open" boolean DEFAULT true NOT NULL,
  "max_participants" integer,
  "settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "awards" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "announcement" jsonb,
  "relay_url" text,
  "relay_secret_enc" text,
  "created_by" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "hackathons_join_code_unique" ON "hackathons" USING btree ("join_code");
CREATE INDEX IF NOT EXISTS "hackathons_status_idx" ON "hackathons" USING btree ("status");

CREATE TABLE IF NOT EXISTS "hackathon_participants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "display_name" text,
  "status" text DEFAULT 'active' NOT NULL,
  "budget_usd" text,
  "joined_at" timestamp DEFAULT now() NOT NULL,
  "submitted_project_id" uuid REFERENCES "projects"("id") ON DELETE SET NULL,
  "submitted_at" timestamp,
  "submission_note" text
);
CREATE UNIQUE INDEX IF NOT EXISTS "hackathon_participants_hackathon_user_unique" ON "hackathon_participants" USING btree ("hackathon_id", "user_id");
CREATE INDEX IF NOT EXISTS "hackathon_participants_user_id_idx" ON "hackathon_participants" USING btree ("user_id");

CREATE TABLE IF NOT EXISTS "hackathon_projects" (
  "project_id" uuid PRIMARY KEY NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "hackathon_projects_hackathon_user_idx" ON "hackathon_projects" USING btree ("hackathon_id", "user_id");

CREATE TABLE IF NOT EXISTS "hackathon_models" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "label" text NOT NULL,
  "glyph" text,
  "description" text,
  "enabled" boolean DEFAULT true NOT NULL,
  "sort_order" integer DEFAULT 0 NOT NULL,
  "harness" text NOT NULL,
  "source" text NOT NULL,
  "base_model_id" text,
  "api_model_id" text NOT NULL,
  "effort" text,
  "endpoint_base_url" text,
  "endpoint_api_key_enc" text,
  "via_relay" boolean DEFAULT false NOT NULL,
  "context_tokens" integer,
  "supports_images" boolean DEFAULT true NOT NULL,
  "price_input" text,
  "price_cached_input" text,
  "price_output" text,
  "budget_usd" text,
  "per_user_budget_usd" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "hackathon_models_hackathon_idx" ON "hackathon_models" USING btree ("hackathon_id", "sort_order");

CREATE TABLE IF NOT EXISTS "hackathon_usage" (
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "model_id" text NOT NULL,
  "model_label" text NOT NULL,
  "funding" text NOT NULL,
  "requests" integer DEFAULT 0 NOT NULL,
  "tokens_in" bigint DEFAULT 0 NOT NULL,
  "tokens_out" bigint DEFAULT 0 NOT NULL,
  "cached_tokens_read" bigint DEFAULT 0 NOT NULL,
  "cached_tokens_write" bigint DEFAULT 0 NOT NULL,
  "cost_micros" bigint DEFAULT 0 NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "hackathon_usage_hackathon_id_user_id_model_id_funding_pk" PRIMARY KEY ("hackathon_id", "user_id", "model_id", "funding")
);

CREATE TABLE IF NOT EXISTS "hackathon_usage_buckets" (
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "bucket" bigint NOT NULL,
  "funding" text NOT NULL,
  "requests" integer DEFAULT 0 NOT NULL,
  "tokens" bigint DEFAULT 0 NOT NULL,
  "cost_micros" bigint DEFAULT 0 NOT NULL,
  CONSTRAINT "hackathon_usage_buckets_hackathon_id_bucket_funding_pk" PRIMARY KEY ("hackathon_id", "bucket", "funding")
);

CREATE TABLE IF NOT EXISTS "hackathon_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "user_id" text,
  "type" text NOT NULL,
  "data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "hackathon_events_hackathon_created_idx" ON "hackathon_events" USING btree ("hackathon_id", "created_at");

CREATE TABLE IF NOT EXISTS "hackathon_scores" (
  "hackathon_id" uuid NOT NULL REFERENCES "hackathons"("id") ON DELETE CASCADE,
  "participant_id" uuid NOT NULL REFERENCES "hackathon_participants"("id") ON DELETE CASCADE,
  "criterion_id" text NOT NULL,
  "judge" text DEFAULT 'Judge' NOT NULL,
  "score" text NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "hackathon_scores_participant_id_criterion_id_judge_pk" PRIMARY KEY ("participant_id", "criterion_id", "judge")
);
CREATE INDEX IF NOT EXISTS "hackathon_scores_hackathon_idx" ON "hackathon_scores" USING btree ("hackathon_id");

CREATE TABLE IF NOT EXISTS "service_credentials" (
  "principal" text PRIMARY KEY NOT NULL,
  "data" text NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
