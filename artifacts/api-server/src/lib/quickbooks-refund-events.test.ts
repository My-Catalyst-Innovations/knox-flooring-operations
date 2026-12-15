import { expect, it } from "vitest";
import { quickBooksWebhookChanges, quickBooksWebhookEntries } from "./quickbooks-webhooks";

it("retains an independently created refund receipt from a legacy signed-notification payload", () => {
  const payload = { eventNotifications: [{ realmId: "777", dataChangeEvent: { entities: [{ name: "RefundReceipt", id: "9001", operation: "Create" }] } }] };
  const entries = quickBooksWebhookEntries(payload, Buffer.from(JSON.stringify(payload)), "777");
  expect(entries).toHaveLength(1);
  expect(quickBooksWebhookChanges(entries[0].payload, "777")).toEqual([{ entity: "RefundReceipt", id: "9001", deleted: false }]);
});

it("retains standalone credit-memo and refund CloudEvents, without accepting another company", () => {
  const event = (type: string, id: string, realm = "777") => ({ specversion: "1.0", id: "event-" + id, source: "qbo", type, intuitaccountid: realm, intuitentityid: id });
  const payload = [event("qbo.refundreceipt.created.v1", "9001"), event("qbo.creditmemo.deleted.v1", "9002"), event("qbo.refundreceipt.updated.v1", "9003", "888")];
  const entries = quickBooksWebhookEntries(payload, Buffer.from(JSON.stringify(payload)), "777");
  expect(entries).toHaveLength(2);
  expect(entries.flatMap(entry => quickBooksWebhookChanges(entry.payload, "777"))).toEqual([{ entity: "RefundReceipt", id: "9001", deleted: false }, { entity: "CreditMemo", id: "9002", deleted: true }]);
});
