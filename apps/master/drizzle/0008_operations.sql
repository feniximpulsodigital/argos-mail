CREATE TYPE "public"."rollout_item_status" AS ENUM('pending', 'updating', 'succeeded', 'rolled_back', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."rollout_status" AS ENUM('running', 'completed', 'halted');--> statement-breakpoint
CREATE TABLE "engine_rollout_items" (
	"rollout_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"previous_image" text NOT NULL,
	"target_image" text NOT NULL,
	"target_version" text,
	"status" "rollout_item_status" DEFAULT 'pending' NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "engine_rollout_items_rollout_id_tenant_id_pk" PRIMARY KEY("rollout_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "engine_rollouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"version_id" uuid,
	"status" "rollout_status" DEFAULT 'running' NOT NULL,
	"halt_reason" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "engine_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"image" text NOT NULL,
	"notes" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "engine_versions_version_unique" UNIQUE("version")
);
--> statement-breakpoint
ALTER TABLE "servers" ADD COLUMN "public_ipv4" text;--> statement-breakpoint
ALTER TABLE "engine_rollout_items" ADD CONSTRAINT "engine_rollout_items_rollout_id_engine_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."engine_rollouts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "engine_rollout_items" ADD CONSTRAINT "engine_rollout_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "engine_rollouts" ADD CONSTRAINT "engine_rollouts_version_id_engine_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."engine_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "engine_rollout_items_tenant_idx" ON "engine_rollout_items" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "engine_rollouts_created_idx" ON "engine_rollouts" USING btree ("created_at");