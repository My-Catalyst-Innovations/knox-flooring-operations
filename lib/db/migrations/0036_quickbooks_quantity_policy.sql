CREATE TABLE "quickbooks_company_quantity_policies" (
	"environment" text NOT NULL,
	"realm_id" text NOT NULL,
	"mode" text DEFAULT 'unreviewed' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"reviewed_by" text,
	"reviewed_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "quickbooks_quantity_policy_pk" PRIMARY KEY("environment","realm_id"),
	CONSTRAINT "quickbooks_quantity_policy_environment_check" CHECK ("quickbooks_company_quantity_policies"."environment" in ('sandbox', 'production')),
	CONSTRAINT "quickbooks_quantity_policy_mode_check" CHECK ("quickbooks_company_quantity_policies"."mode" in ('unreviewed', 'works_only', 'qbo_quantities')),
	CONSTRAINT "quickbooks_quantity_policy_revision_check" CHECK ("quickbooks_company_quantity_policies"."revision" >= 0),
	CONSTRAINT "quickbooks_quantity_policy_review_check" CHECK (("quickbooks_company_quantity_policies"."mode" = 'unreviewed' and "quickbooks_company_quantity_policies"."revision" = 0 and "quickbooks_company_quantity_policies"."reviewed_by" is null and "quickbooks_company_quantity_policies"."reviewed_at" is null) or ("quickbooks_company_quantity_policies"."mode" <> 'unreviewed' and "quickbooks_company_quantity_policies"."revision" > 0 and "quickbooks_company_quantity_policies"."reviewed_by" is not null and "quickbooks_company_quantity_policies"."reviewed_at" is not null))
);
