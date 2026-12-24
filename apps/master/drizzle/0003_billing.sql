CREATE TABLE "asaas_events" (
	"id" text PRIMARY KEY NOT NULL,
	"event" text NOT NULL,
	"payload" jsonb NOT NULL,
	"source" text DEFAULT 'webhook' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "billing_credits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"remaining_cents" bigint NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"asaas_invoice_id" text NOT NULL,
	"asaas_payment_id" text,
	"status" text NOT NULL,
	"value_cents" bigint,
	"number" text,
	"pdf_url" text,
	"xml_url" text,
	"status_description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_asaasInvoiceId_unique" UNIQUE("asaas_invoice_id")
);
--> statement-breakpoint
CREATE TABLE "overage_charges" (
	"tenant_id" uuid NOT NULL,
	"month" text NOT NULL,
	"emails_sent" integer NOT NULL,
	"emails_over" integer NOT NULL,
	"contacts_peak" integer NOT NULL,
	"contacts_over" integer NOT NULL,
	"amount_cents" bigint NOT NULL,
	"asaas_payment_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "overage_charges_tenant_id_month_pk" PRIMARY KEY("tenant_id","month")
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"asaas_payment_id" text NOT NULL,
	"asaas_subscription_id" text,
	"kind" text NOT NULL,
	"value_cents" bigint NOT NULL,
	"credit_applied_cents" bigint DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"due_date" date NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"invoice_url" text,
	"bank_slip_url" text,
	"paid_on" date,
	"deleted" boolean DEFAULT false NOT NULL,
	"reminders_sent" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_asaasPaymentId_unique" UNIQUE("asaas_payment_id")
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"asaas_environment" text DEFAULT 'sandbox' NOT NULL,
	"asaas_api_key_enc" text,
	"asaas_webhook_id" text,
	"asaas_webhook_token_enc" text,
	"fiscal" jsonb,
	"billing" jsonb DEFAULT '{"stop_engine_after_days":30,"min_charge_cents":500,"upgrade_due_days":3,"manual_first_due_days":3,"courtesy_default_end_action":"suspend"}'::jsonb NOT NULL,
	"costs" jsonb DEFAULT '{"send_cost_usd_micros_per_thousand":200000,"usd_brl_cents":580,"infra_cost_cents_per_silo":0,"payment_fee_bp":0,"payment_fee_fixed_cents":0,"tax_bp":0}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_settings_singleton" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"asaas_subscription_id" text NOT NULL,
	"cycle" "billing_cycle" NOT NULL,
	"value_cents" bigint NOT NULL,
	"status" text NOT NULL,
	"invoice_settings_configured" boolean DEFAULT false NOT NULL,
	"canceled_by_us" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_asaasSubscriptionId_unique" UNIQUE("asaas_subscription_id")
);
--> statement-breakpoint
CREATE TABLE "usage_daily" (
	"tenant_id" uuid NOT NULL,
	"date" date NOT NULL,
	"emails_sent" integer NOT NULL,
	"contacts_total" integer NOT NULL,
	"workspaces" integer NOT NULL,
	"members" integer NOT NULL,
	"bounces" integer NOT NULL,
	"complaints" integer NOT NULL,
	"ai_assistant_requests" integer NOT NULL,
	"mcp_tool_calls" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_daily_tenant_id_date_pk" PRIMARY KEY("tenant_id","date")
);
--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "engine_suspended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "silos" ADD COLUMN "engine_stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "asaas_customer_id" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "grace_until" date;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "suspension_cause" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "discount_cycles_used" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "checkout_token_hash" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "cart_reminders_sent" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "last_dunning_reminder_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_credits" ADD CONSTRAINT "billing_credits_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overage_charges" ADD CONSTRAINT "overage_charges_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_daily" ADD CONSTRAINT "usage_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asaas_events_pending_idx" ON "asaas_events" USING btree ("received_at") WHERE processed_at is null;--> statement-breakpoint
CREATE INDEX "billing_credits_tenant_idx" ON "billing_credits" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "invoices_tenant_idx" ON "invoices" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "payments_tenant_idx" ON "payments" USING btree ("tenant_id","due_date");--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status","due_date");--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_active_tenant_uq" ON "subscriptions" USING btree ("tenant_id") WHERE status = 'active';--> statement-breakpoint
-- Linha única de configuração da plataforma (editada pelo painel).
INSERT INTO "platform_settings" ("id") VALUES (1) ON CONFLICT DO NOTHING;
