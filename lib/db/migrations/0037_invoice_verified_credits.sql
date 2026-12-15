ALTER TABLE "invoices" ADD COLUMN "credited_amount" real DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_credited_amount_check" CHECK ("invoices"."credited_amount" >= 0 and "invoices"."credited_amount" < 'Infinity'::real);
