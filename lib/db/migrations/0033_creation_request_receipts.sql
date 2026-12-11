CREATE TABLE "creation_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_key" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"operation" text NOT NULL,
	"request_key" text NOT NULL,
	"payload_hash" text NOT NULL,
	"resource_id" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "creation_requests_scope_key_unique" ON "creation_requests" USING btree ("workspace_key","actor_user_id","operation","request_key");