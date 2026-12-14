import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ policy: null as any, connection: null as any, locked: false, events: [] as string[] }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { getTableName } = await import("drizzle-orm");
  const select = () => ({ from: (table: any) => ({ where: async () => getTableName(table) === "quickbooks_connections" ? state.connection ? [state.connection] : [] : state.policy ? [state.policy] : [] }) });
  const db: any = { select, transaction: async (action: any) => {
    let owns = false;
    const tx = { select, execute: async () => {
      if (state.locked && !owns) return { rows: [{ locked: false }] };
      owns = true; state.locked = true; state.events.push("locked"); return { rows: [{ locked: true }] };
    } };
    try { return await action(tx); } finally { if (owns) { state.locked = false; state.events.push("released"); } }
  } };
  return { ...schema, db };
});
import { assertQuantityPolicyItem, guardQuantityPolicyWrite, quantityWriteKind, readQuantityPolicy, reviewedQuantityPolicy, withQuantityPolicyLock } from "./quickbooks-quantity-policy";

const company = { id: "connection-a", realmId: "123", environment: "sandbox", status: "connected" };
const approval = (mode: "works_only" | "qbo_quantities" = "works_only", revision = 1) => ({ connectionId: company.id, realmId: company.realmId, environment: "sandbox", mode, revision });
const line = (id = "17") => ({ DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: id }, Qty: 4, UnitPrice: 5 } });
const init = (document: any = { Line: [line()] }) => ({ method: "POST", body: JSON.stringify(document) });
const item = (Type: string = "NonInventory") => ({ Item: { Id: "17", Active: true, Type } });
function read(Type = "NonInventory", previous?: any) { return vi.fn(async (path: string) => { state.events.push("provider_read"); expect(state.locked).toBe(false); return path.startsWith("/item/") ? item(Type) : { Invoice: previous }; }); }
function send() { return vi.fn(async () => { state.events.push("provider_post"); expect(state.locked).toBe(true); return { accepted: true }; }); }
beforeEach(() => { state.policy = { ...approval(), reviewedAt: "2026-12-14" }; state.connection = { ...company }; state.locked = false; state.events = []; });

describe("company quantity policy dispatch", () => {
  it("keeps legacy missing choices unreviewed and read-only recovery usable", async () => {
    state.policy = null;
    expect(await readQuantityPolicy(company)).toMatchObject({ mode: "unreviewed", revision: 0 });
    await expect(reviewedQuantityPolicy(company)).rejects.toMatchObject({ status: 409 });
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), undefined, read(), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
    const get = vi.fn(async () => ({ Invoice: { Id: "99" } }));
    expect(await guardQuantityPolicyWrite(company, "/invoice/99", {}, undefined, read(), get)).toEqual({ Invoice: { Id: "99" } });
  });
  it.each(["NonInventory", "Service"])("exports %s financial quantities while Works manages physical stock", async Type => {
    const body = init(); const post = send();
    await guardQuantityPolicyWrite(company, "/invoice?requestid=retained", body, approval(), read(Type), post);
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(body.body)).toEqual({ Line: [line()] });
  });
  it.each(["NonInventory", "Service"])("keeps %s supplier-bill quantities financial while Works tracks stock", async Type => {
    const document = { VendorRef: { value: "9" }, Line: [{ DetailType: "ItemBasedExpenseLineDetail", Amount: 20, ItemBasedExpenseLineDetail: { ItemRef: { value: "17" }, Qty: 4, UnitPrice: 5 } }] };
    const body = init(document); const post = send();
    await guardQuantityPolicyWrite(company, "/bill?requestid=retained", body, approval(), read(Type), post);
    expect(post).toHaveBeenCalledOnce(); expect(JSON.parse(body.body)).toEqual(document);
  });
  it("blocks an Inventory supplier-bill item while Works alone tracks stock", async () => {
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/bill", init({ Line: [{ ItemBasedExpenseLineDetail: { ItemRef: { value: "17" }, Qty: 4 } }] }), approval(), read("Inventory"), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it.each(["Inventory", "Category", "Group", ""])("refuses %s under Works-only without changing the item", async Type => {
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), approval(), read(Type), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it.each(["Inventory", "NonInventory", "Service"])("retains reviewed QBO mode support for %s", async Type => {
    state.policy = { ...approval("qbo_quantities"), reviewedAt: "today" };
    const post = send(); await guardQuantityPolicyWrite(company, "/invoice", init(), approval("qbo_quantities"), read(Type), post);
    expect(post).toHaveBeenCalledOnce();
  });
  it.each([false, undefined])("requires a positively active mapped item (%s)", Active => {
    expect(() => assertQuantityPolicyItem(approval(), { Id: "17", Type: "NonInventory", Active }, "17")).toThrow();
  });
  it.each(["NonInventory", "Inventory"])("keeps category mappings Service-only after type drift to %s", async Type => {
    state.policy = { ...approval("qbo_quantities"), reviewedAt: "today" };
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), approval("qbo_quantities"), read(Type), post, ["17"])).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it("invalidates old approvals after A to B to A, including unchanged documents", async () => {
    state.policy = { ...approval("works_only", 3), reviewedAt: "today" };
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), approval("works_only", 1), read(), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it.each([{ realmId: "456" }, { environment: "production" }, { connectionId: "reconnected" }, { extra: true }])("refuses mismatched or nonexact approval %j", async change => {
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), { ...approval(), ...change }, read(), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it("refuses a reconnect completed between the provider item read and final dispatch", async () => {
    const readItem = read(); const post = send();
    const switched = async (path: string) => { const result = await readItem(path); state.connection = { ...company, id: "other", realmId: "456" }; return result; };
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), approval(), switched, post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it("checks the final revision after provider reads and uses no nested pool reads under locks", async () => {
    const post = send();
    const changed = async () => { state.policy = { ...approval("works_only", 2), reviewedAt: "today" }; return item(); };
    await expect(guardQuantityPolicyWrite(company, "/invoice", init(), approval(), changed, post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it("prevents a concurrent policy save through the direct POST, then releases its lock", async () => {
    let release!: () => void; let entered!: () => void;
    const barrier = new Promise<void>(resolve => { entered = resolve; });
    const pending = guardQuantityPolicyWrite(company, "/invoice", init(), approval(), read(), async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return true; });
    await barrier;
    await expect(withQuantityPolicyLock(company, async () => true)).rejects.toMatchObject({ status: 409 });
    release(); await pending;
    expect(await withQuantityPolicyLock(company, async () => true)).toBe(true);
  });
  it("does not reverse an earlier Inventory invoice when Works-only replacement lines are NonInventory", async () => {
    const post = send();
    const provider = vi.fn(async path => path === "/invoice/99" ? { Invoice: { Id: "99", Line: [line("18")] } } : path === "/item/18" ? { Item: { Id: "18", Active: true, Type: "Inventory" } } : item());
    await expect(guardQuantityPolicyWrite(company, "/invoice?operation=delete", init({ Id: "99", Line: [line()] }), approval(), provider, post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it("refuses unverified grouped historical quantity effects", async () => {
    const post = send();
    await expect(guardQuantityPolicyWrite(company, "/invoice", init({ Id: "99", Line: [line()] }), approval(), read("NonInventory", { Id: "99", Line: [{ DetailType: "GroupLineDetail", GroupLineDetail: { Line: [line()] } }] }), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it.each(["item", "inventoryadjustment"])("blocks explicit %s writes while off", async kind => {
    const post = send(); await expect(guardQuantityPolicyWrite(company, `/${kind}`, init({ Type: "Inventory", QtyOnHand: 0 }), approval(), read(), post)).rejects.toMatchObject({ status: 409 });
    expect(post).not.toHaveBeenCalled();
  });
  it.each(["item", "inventoryadjustment"])("retains explicit reviewed %s writes while On", async kind => {
    state.policy = { ...approval("qbo_quantities"), reviewedAt: "today" };
    const post = send();
    const document = kind === "item" ? { Type: "Inventory", TrackQtyOnHand: true, QtyOnHand: 0 } : { Line: [{ ItemAdjustmentLineDetail: { ItemRef: { value: "17" }, QtyDiff: 2 } }] };
    await guardQuantityPolicyWrite(company, `/${kind}?requestid=retained`, init(document), approval("qbo_quantities"), read("Inventory"), post);
    expect(post).toHaveBeenCalledOnce();
  });
  it("leaves an account-only new expense bill usable without a quantity choice", async () => {
    state.policy = null; const post = vi.fn(async () => true);
    expect(await guardQuantityPolicyWrite(company, "/bill", init({ Line: [{ DetailType: "AccountBasedExpenseLineDetail", Amount: 5 }] }), undefined, read(), post)).toBe(true);
  });
  it.each(["/invoice/99", "/invoice/", "/%69nvoice", "/Item"])("refuses noncanonical mutation path %s", path => {
    expect(() => quantityWriteKind(path, init())).toThrow();
  });
  it("refuses alternate mutation verbs but permits ordinary customer operations", () => {
    expect(() => quantityWriteKind("/item/17", { method: "DELETE" })).toThrow();
    expect(quantityWriteKind("/customer", init())).toBeNull();
  });
});
