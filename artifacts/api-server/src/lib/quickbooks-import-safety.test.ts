import {beforeEach,describe,expect,it,vi} from "vitest";
import { createHash } from "node:crypto";
import { invoiceDeletedWarning } from "./quickbooks-payment-evidence";
const mocks=vi.hoisted(()=>({connection:{} as any,link:{} as any,invoice:{} as any,atTransaction:()=>{},updates:[] as any[],locks:vi.fn(),receipts:[] as any[],remote:{} as any,hasReceipt:false}));
vi.mock("@workspace/db/workspace",()=>({workspaceEnvironment:()=>process.env,workspaceScopeKey:()=>"test"}));
vi.mock("@workspace/db",async()=>{
  const schema=await import("../../../../lib/db/src/schema/index");const {getTableName}=await import("drizzle-orm");const {PgDialect}=await import("drizzle-orm/pg-core");const dialect=new PgDialect();
  const rows=(table:any)=>{const name=getTableName(table);return name==="invoices"?[structuredClone(mocks.invoice)]:name==="quickbooks_connections"?[structuredClone(mocks.connection)]:name==="quickbooks_entity_mappings"?[structuredClone(mocks.link)]:name==="audit_events"&&mocks.hasReceipt?[{id:"retained"}]:[];};
  const db:any={select:()=>({from:(table:any)=>({where:()=>({limit:async()=>rows(table),for:async()=>rows(table)})})}),execute:mocks.locks,
    update:(table:any)=>({set:(values:any)=>({where:(condition:any)=>{
      const name=getTableName(table),params=dialect.sqlToQuery(condition).params;
      const ok=name!=="invoices"||params[1]===mocks.invoice.updatedAt;
      return {
        returning:async()=>{if(!ok)return [];mocks.updates.push({name,values});return [{id:"invoice1"}];},
        then:(resolve:any)=>{if(ok)mocks.updates.push({name,values});return Promise.resolve().then(resolve);},
      };
    }})}),
  };db.transaction=async(fn:any)=>{mocks.atTransaction();return fn(db);};return {...schema,db};
});
vi.mock("./auth",()=>({audit:vi.fn((...args)=>mocks.receipts.push(args))}));
vi.mock("./quickbooks",async importOriginal=>({...await importOriginal<any>(),qboRequest:async(path:string)=>{
  if(path==="/invoice/71")return {Invoice:mocks.remote};
  if(path==="/payment/82")return {Payment:{Id:"82",TxnDate:"2026-11-19",PaymentRefNum:"TEST-82",TotalAmt:80,Line:[{Amount:80,LinkedTxn:[{TxnType:"Invoice",TxnId:"71"}]}]}};
  throw Error("Unexpected fixture read");
}}));
import {importInvoice} from "./quickbooks-worker";
describe("in-flight QuickBooks invoice imports",()=>{
  beforeEach(()=>{mocks.connection={id:"connection-a",realmId:"123",environment:"sandbox",status:"connected"};mocks.link={id:"link1",entityType:"invoice",localId:"invoice1",quickbooksId:"71",realmId:"123",environment:"sandbox",status:"linked"};mocks.invoice={id:"invoice1",updatedAt:"2026-11-22",total:100,balanceAmount:100,paidAmount:0,paidAt:null,paymentReference:"",depositAmount:0,refundedAmount:0,status:"Sent",dueDate:"2026-12-22"};mocks.remote={Id:"71",TotalAmt:100,Balance:20,SyncToken:"2",LinkedTxn:[{TxnType:"Payment",TxnId:"82"}]};mocks.atTransaction=()=>{};mocks.updates=[];mocks.receipts=[];mocks.hasReceipt=false;mocks.locks.mockReset();});
  it("updates payment, mapping and audit together using the provider date and reference",async()=>{
    await importInvoice("71",structuredClone(mocks.connection));
    expect(mocks.locks).toHaveBeenCalledOnce();
    expect(mocks.updates.map(row=>row.name)).toEqual(["invoices","quickbooks_entity_mappings"]);
    expect(mocks.updates[0].values).toMatchObject({paidAmount:80,balanceAmount:20,paidAt:"2026-11-19",paymentReference:"TEST-82"});
    expect(mocks.updates[0].values).not.toHaveProperty("total");
    expect(mocks.receipts[0][0]).toBe("quickbooks.invoice_payment_imported");
    expect(mocks.receipts[0][1].details.payments).toEqual([{id:"82",amountCents:8000,date:"2026-11-19",reference:"TEST-82"}]);
  });
  it("rejects a connection that changed while the remote invoice was loading",async()=>{mocks.atTransaction=()=>{mocks.connection.status="disconnected";};await expect(importInvoice("71",structuredClone(mocks.connection))).rejects.toThrow(/company changed/);expect(mocks.updates).toEqual([]);});
  it("preserves a concurrent local invoice edit",async()=>{mocks.atTransaction=()=>{mocks.invoice.updatedAt="2026-11-23";};await expect(importInvoice("71",structuredClone(mocks.connection))).rejects.toThrow(/local invoice changed/);expect(mocks.updates).toEqual([]);});
  it("rejects an invoice relinked while its previous remote result was loading",async()=>{mocks.atTransaction=()=>{mocks.link.quickbooksId="different";};await expect(importInvoice("71",structuredClone(mocks.connection))).rejects.toThrow(/mapping changed/);expect(mocks.updates).toEqual([]);});
  it("does not rewrite or audit an already applied provider payment replay", async()=>{
    Object.assign(mocks.invoice,{status:"Partial",paidAmount:80,balanceAmount:20,paidAt:"2026-11-19",paymentReference:"TEST-82"});
    mocks.hasReceipt=true;
    mocks.link.syncToken="2";
    mocks.link.fingerprint=createHash("sha256").update(JSON.stringify(mocks.remote)).digest("hex");
    await importInvoice("71",structuredClone(mocks.connection));
    expect(mocks.updates).toEqual([]);
    expect(mocks.receipts).toEqual([]);
  });
  it("backfills missing verified payment history without rewriting an already correct invoice", async()=>{
    Object.assign(mocks.invoice,{status:"Partial",paidAmount:80,balanceAmount:20,paidAt:"2026-11-19",paymentReference:"TEST-82"});
    await importInvoice("71",structuredClone(mocks.connection));
    expect(mocks.updates.map(row=>row.name)).toEqual(["quickbooks_entity_mappings"]);
    expect(mocks.updates[0].values).not.toHaveProperty("lastSyncedAt");
    expect(mocks.receipts[0][1].details).toMatchObject({evidenceFingerprint:expect.any(String),payments:[{id:"82",amountCents:8000}]});
  });
  it("does not backfill evidence when an initially identical invoice changed during the provider read", async()=>{
    Object.assign(mocks.invoice,{status:"Partial",paidAmount:80,balanceAmount:20,paidAt:"2026-11-19",paymentReference:"TEST-82"});
    mocks.atTransaction=()=>{mocks.invoice.updatedAt="2026-11-23";};
    await expect(importInvoice("71",structuredClone(mocks.connection))).rejects.toThrow(/local invoice changed/);
    expect(mocks.updates).toEqual([]);
    expect(mocks.receipts).toEqual([]);
  });
  it("preserves a deletion notice that arrived after the invoice request began", async()=>{
    mocks.atTransaction=()=>{mocks.link.lastError=invoiceDeletedWarning;};
    await importInvoice("71",structuredClone(mocks.connection));
    expect(mocks.updates).toEqual([]);
    expect(mocks.receipts).toEqual([]);
  });
  it("cannot apply a provider response with a version older than the retained invoice link", async()=>{
    mocks.link.syncToken="3";
    await importInvoice("71",structuredClone(mocks.connection));
    expect(mocks.updates).toEqual([]);
    expect(mocks.receipts).toEqual([]);
  });
  it("preserves the whole local invoice when cash allocation cannot prove the provider balance", async()=>{
    mocks.remote.Balance=25;
    await importInvoice("71",structuredClone(mocks.connection));
    expect(mocks.updates).toEqual([{name:"quickbooks_entity_mappings",values:expect.objectContaining({lastError:expect.stringContaining("could not be reconciled")})}]);
    expect(mocks.receipts[0][0]).toBe("quickbooks.invoice_outcome_needs_review");
  });
  it("retains a deleted invoice and records its company-scoped review without a provider read", async()=>{
    mocks.remote.Id="unexpected";
    await importInvoice("71",structuredClone(mocks.connection),{deleted:true});
    expect(mocks.updates).toEqual([{name:"quickbooks_entity_mappings",values:expect.objectContaining({lastError:expect.stringContaining("was deleted")})}]);
    expect(mocks.receipts[0][1].details).toMatchObject({quickbooksId:"71",realmId:"123",environment:"sandbox"});
  });
});
