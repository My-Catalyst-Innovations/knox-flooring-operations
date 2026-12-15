CREATE TABLE "quickbooks_refund_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"source_version_id" text NOT NULL,
	"source_revision" integer NOT NULL,
	"invoice_id" text NOT NULL,
	"invoice_edit_version" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"reviewed_by" text NOT NULL,
	"reviewed_at" text NOT NULL,
	"request_key" text NOT NULL,
	"request_fingerprint" text NOT NULL,
	"review_evidence" jsonb NOT NULL,
	CONSTRAINT "qbo_refund_review_amount_check" CHECK (("quickbooks_refund_reviews"."decision" = 'associate' and "quickbooks_refund_reviews"."amount_cents" > 0 and "quickbooks_refund_reviews"."amount_cents" <= 9007199254740991) or ("quickbooks_refund_reviews"."decision" = 'revoke' and "quickbooks_refund_reviews"."amount_cents" = 0)),
	CONSTRAINT "qbo_refund_review_reason_check" CHECK (length(trim("quickbooks_refund_reviews"."reason")) between 10 and 2000)
);
--> statement-breakpoint
CREATE TABLE "quickbooks_settlement_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"realm_id" text NOT NULL,
	"entity_type" text NOT NULL,
	"provider_id" text NOT NULL,
	"current_version_id" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "qbo_settlement_source_scope_check" CHECK ("quickbooks_settlement_sources"."environment" in ('sandbox','production') and "quickbooks_settlement_sources"."realm_id" ~ '^[0-9]{1,30}$' and "quickbooks_settlement_sources"."provider_id" ~ '^[0-9]{1,30}$' and "quickbooks_settlement_sources"."entity_type" in ('RefundReceipt','CreditMemo')),
	CONSTRAINT "qbo_settlement_source_revision_check" CHECK ("quickbooks_settlement_sources"."revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "quickbooks_settlement_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"sync_token" text,
	"source_modified_at" text,
	"connection_id" text NOT NULL,
	"customer_id" text,
	"currency" text,
	"total_cents" bigint NOT NULL,
	"transaction_date" text,
	"reference" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"financial_evidence" jsonb NOT NULL,
	"observed_at" text NOT NULL,
	"observation" text NOT NULL,
	CONSTRAINT "qbo_settlement_version_money_check" CHECK ("quickbooks_settlement_versions"."total_cents" >= 0 and "quickbooks_settlement_versions"."total_cents" <= 9007199254740991),
	CONSTRAINT "qbo_settlement_version_status_check" CHECK ("quickbooks_settlement_versions"."status" in ('recorded','zero','voided','deleted','needs_review')),
	CONSTRAINT "qbo_settlement_version_currency_check" CHECK ("quickbooks_settlement_versions"."currency" is null or "quickbooks_settlement_versions"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "quickbooks_connections" ADD COLUMN "last_settlement_cdc_at" text;--> statement-breakpoint
ALTER TABLE "quickbooks_refund_reviews" ADD CONSTRAINT "quickbooks_refund_reviews_source_id_quickbooks_settlement_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."quickbooks_settlement_sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quickbooks_refund_reviews" ADD CONSTRAINT "quickbooks_refund_reviews_source_version_id_quickbooks_settlement_versions_id_fk" FOREIGN KEY ("source_version_id") REFERENCES "public"."quickbooks_settlement_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quickbooks_refund_reviews" ADD CONSTRAINT "quickbooks_refund_reviews_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quickbooks_settlement_versions" ADD CONSTRAINT "quickbooks_settlement_versions_source_id_quickbooks_settlement_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."quickbooks_settlement_sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "qbo_refund_review_request_unique" ON "quickbooks_refund_reviews" USING btree ("request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "qbo_refund_review_revision_unique" ON "quickbooks_refund_reviews" USING btree ("source_id","source_revision");--> statement-breakpoint
CREATE INDEX "qbo_refund_review_invoice_idx" ON "quickbooks_refund_reviews" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qbo_settlement_source_scope_unique" ON "quickbooks_settlement_sources" USING btree ("environment","realm_id","entity_type","provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qbo_settlement_version_unique" ON "quickbooks_settlement_versions" USING btree ("source_id","fingerprint");--> statement-breakpoint
CREATE INDEX "qbo_settlement_version_source_idx" ON "quickbooks_settlement_versions" USING btree ("source_id");
--> statement-breakpoint
CREATE FUNCTION "catalyst_immutable_qbo_settlement_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Accounting source versions and review receipts are immutable; append a new decision' USING ERRCODE = '23514'; END $$;
--> statement-breakpoint
CREATE TRIGGER "qbo_settlement_versions_immutable" BEFORE UPDATE OR DELETE ON "quickbooks_settlement_versions" FOR EACH ROW EXECUTE FUNCTION "catalyst_immutable_qbo_settlement_evidence"();
--> statement-breakpoint
CREATE TRIGGER "qbo_refund_reviews_immutable" BEFORE UPDATE OR DELETE ON "quickbooks_refund_reviews" FOR EACH ROW EXECUTE FUNCTION "catalyst_immutable_qbo_settlement_evidence"();
