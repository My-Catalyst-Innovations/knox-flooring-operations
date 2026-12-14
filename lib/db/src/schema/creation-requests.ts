import { pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";

// Retained even if the created record is later deleted: retrying a lost response
// must never silently recreate it. Each workspace already has its own database.
export const creationRequestsTable = pgTable("creation_requests", {
  id: text("id").primaryKey(),
  workspaceKey: text("workspace_key").notNull(),
  actorUserId: text("actor_user_id").notNull(),
  operation: text("operation").notNull(),
  requestKey: text("request_key").notNull(),
  payloadHash: text("payload_hash").notNull(),
  resourceId: text("resource_id").notNull(),
  createdAt: text("created_at").notNull(),
}, table => [uniqueIndex("creation_requests_scope_key_unique").on(table.workspaceKey, table.actorUserId, table.operation, table.requestKey)]);
