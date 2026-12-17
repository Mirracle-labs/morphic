ALTER TABLE "model_pools" ADD COLUMN "cached_input_credits_per_1m" bigint;--> statement-breakpoint
ALTER TABLE "model_provider_pool" ADD COLUMN "cost_cached_input_per_1m" integer;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "cached_input_credits_per_1m" bigint;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "provider_cost_cached_input_per_1m" bigint;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "cached_tokens" integer DEFAULT 0 NOT NULL;