CREATE TABLE "sending_domains" (
	"id" uuid PRIMARY KEY NOT NULL,
	"domain" text NOT NULL,
	"tenant_id" uuid NOT NULL,
	"mail_from_domain" text NOT NULL,
	"dkim_status" text DEFAULT 'pending' NOT NULL,
	"mail_from_status" text DEFAULT 'pending' NOT NULL,
	"verified_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "ses_region" text;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "ses_tenant_name" text;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "ses_configuration_set" text;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "sns_topic_arn" text;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "ses_credentials_enc" text;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "sending_paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "sending_pause_reason" text;--> statement-breakpoint
ALTER TABLE "sending_domains" ADD CONSTRAINT "sending_domains_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sending_domains_domain_idx" ON "sending_domains" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "sending_domains_tenant_idx" ON "sending_domains" USING btree ("tenant_id");