ALTER TABLE "products" ADD COLUMN "barcode" text;
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_barcode_valid" CHECK ("products"."barcode" = btrim("products"."barcode") AND length("products"."barcode") BETWEEN 1 AND 512);
--> statement-breakpoint
CREATE UNIQUE INDEX "products_barcode_unique" ON "products" USING btree (lower("barcode")) WHERE "barcode" IS NOT NULL;
