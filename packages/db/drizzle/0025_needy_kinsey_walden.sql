CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "model_pools" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"description" text,
	"input_credits_per_1m" bigint NOT NULL,
	"output_credits_per_1m" bigint NOT NULL,
	"margin_floor_bps" integer DEFAULT 1500 NOT NULL,
	"floor_enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 4 NOT NULL,
	"sticky_ttl_seconds" integer DEFAULT 1800 NOT NULL,
	"share_window_minutes" integer DEFAULT 60 NOT NULL,
	"share_min_sample" integer DEFAULT 20 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "model_pools_slug_unique" UNIQUE("slug"),
	CONSTRAINT "model_pools_slug_check" CHECK ("model_pools"."slug" ~ '^[a-z][a-z0-9-]{1,31}$')
);
--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "pool_id" uuid;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "pool_weight" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "pool_max_share_bps" integer;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "image_token_allowance" integer;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "pool_id" uuid;--> statement-breakpoint
ALTER TABLE "app_settings" ADD CONSTRAINT "app_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_pools" ADD CONSTRAINT "model_pools_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_pool_id_model_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."model_pools"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
INSERT INTO "app_settings" ("key", "value") VALUES
  ('idr_per_usd', '18100'::jsonb),
  ('cost_fx_rate', '18100'::jsonb)
ON CONFLICT DO NOTHING;