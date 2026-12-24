CREATE TABLE "price_migrations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"plan_id" uuid NOT NULL,
	"to_price_version_id" uuid NOT NULL,
	"notice_days" integer NOT NULL,
	"effective_on" date NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"notified_count" integer DEFAULT 0 NOT NULL,
	"applied_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"canceled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "price_migrations" ADD CONSTRAINT "price_migrations_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_migrations" ADD CONSTRAINT "price_migrations_to_price_version_id_plan_price_versions_id_fk" FOREIGN KEY ("to_price_version_id") REFERENCES "public"."plan_price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "price_migrations_status_idx" ON "price_migrations" USING btree ("status","effective_on");