import { useState } from "react";
import { useAuth } from "@/contexts/auth";
import { useOperation } from "@/lib/operations";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type AuditEvent={ id:string; actor:string|null; action:string; entityType:string; entityId:string; createdAt:string; details:{beforeRevision?:number;afterRevision?:number;beforeUpdatedAt?:string;afterUpdatedAt?:string;from?:string;to?:string;changes?:Record<string,{before:unknown;after:unknown}>} };
const display=(value:unknown) => typeof value === "string" ? value : JSON.stringify(value);

export function RecordHistory() {
  const {user}=useAuth();
  // Mount the query only for an owner; persona preview never receives the data.
  if (user?.role !== "owner") return null;
  return <OwnerRecordHistory />;
}
function OwnerRecordHistory() {
  const [entityType,setEntityType]=useState("");
  const [idInput,setIdInput]=useState("");
  const [entityId,setEntityId]=useState("");
  const params=new URLSearchParams(); if(entityType)params.set("entityType",entityType); if(entityId)params.set("entityId",entityId);
  const history=useOperation<{events:AuditEvent[]}>(`/record-history?${params}`, ["owner"]);
  return <Card><CardHeader><CardTitle>Record change history</CardTitle><CardDescription>The latest 50 saved job, proposal and invoice changes, including who saved each version. Rejected conflicting edits do not overwrite this history.</CardDescription></CardHeader><CardContent className="space-y-4">
    <form className="flex flex-wrap items-end gap-3" onSubmit={event=>{event.preventDefault();setEntityId(idInput.trim());}}>
      <label className="space-y-1 text-sm">Record type<select className="block h-10 rounded-md border bg-background px-3" value={entityType} onChange={event=>setEntityType(event.target.value)}><option value="">All record types</option><option value="job">Jobs</option><option value="proposal">Proposals</option><option value="invoice">Invoices</option></select></label>
      <label className="space-y-1 text-sm">Record ID (optional)<Input value={idInput} onChange={event=>setIdInput(event.target.value)} placeholder="ID from the record address" /></label><Button type="submit" variant="outline">Filter history</Button><Button type="button" variant="outline" disabled={history.isFetching} onClick={()=>history.refetch()}>Refresh history</Button>
    </form>
    {history.isError ? <p role="alert" className="text-destructive">History could not load. Refresh to retry; saved records are unchanged.</p> : history.isLoading ? <p role="status">Loading saved changes…</p> : !history.data?.events.length ? <p>No recorded edits match these filters.</p> : <ol className="space-y-3">{history.data.events.map(event=><li key={event.id} className="rounded-lg border p-3"><p className="text-sm font-medium">{event.actor || "Former account"} · {event.action.replaceAll("."," ")}</p><p className="text-xs text-muted-foreground">{new Date(event.createdAt).toLocaleString("en-US",{timeZone:"America/New_York"})} Eastern · {event.entityType} {event.entityId}</p>{event.details.beforeRevision != null && <p className="text-xs">Version {event.details.beforeRevision} → {event.details.afterRevision}</p>}{event.details.beforeUpdatedAt && <p className="break-all text-xs">Saved version {event.details.beforeUpdatedAt} → {event.details.afterUpdatedAt}</p>}{event.details.from && <p className="text-sm">{event.details.from} → {event.details.to}</p>}{event.details.changes && <details className="mt-2"><summary className="cursor-pointer text-sm">View changed fields</summary><dl className="mt-2 space-y-2">{Object.entries(event.details.changes).map(([field,change])=><div key={field} className="min-w-0 text-xs"><dt className="font-semibold">{field}</dt><dd className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">Before: {display(change.before)}<br/>After: {display(change.after)}</dd></div>)}</dl></details>}</li>)}</ol>}
  </CardContent></Card>;
}
