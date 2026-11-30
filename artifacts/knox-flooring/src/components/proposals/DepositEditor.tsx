import { useEffect, useState } from "react";
import { proposalDepositError } from "@workspace/domain";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Proposal } from "@/lib/types";

export type DepositEditState = { dirty: boolean; busy: boolean };
export function DepositEditor({ proposal, disabled, onSave, onEditStateChange }: { proposal: Proposal; disabled: boolean; onSave: (patch: Partial<Proposal>) => Promise<unknown>; onEditStateChange?: (state: DepositEditState) => void }) {
  const [type,setType]=useState(proposal.depositType);
  const [value,setValue]=useState(String(proposal.depositValue));
  const [revision,setRevision]=useState(proposal.revision);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [dirty,setDirty]=useState(false);
  useEffect(()=>{ onEditStateChange?.({ dirty, busy }); },[dirty,busy,onEditStateChange]);
  useEffect(()=>{
    // Refetches may update an untouched editor, but cannot bless an older draft
    // with a newer revision or replace the estimator's unsaved changes.
    if (!dirty && !busy && (proposal.revision ?? 0) >= (revision ?? 0)) {
      setType(proposal.depositType);
      setValue(String(proposal.depositValue));
      setRevision(proposal.revision);
    }
  },[proposal.depositType,proposal.depositValue,proposal.revision,revision,dirty,busy]);
  const save=async()=>{
    const depositValue=type==="none"?0:Number(value);
    const invalid=proposalDepositError({depositType:type,depositValue,estimatedPrice:proposal.estimatedPrice});
    if(invalid || !value.trim() && type!=="none"){setError(invalid??"Enter a deposit value.");return;}
    setBusy(true);setError("");
    try{await onSave({depositType:type,depositValue,revision});setRevision((revision??0)+1);setDirty(false);}
    catch(cause){setError(cause instanceof Error?cause.message:"Deposit could not be saved. Your changes are still here.");}
    finally{setBusy(false);}
  };
  return <div className="space-y-3"><fieldset disabled={disabled||busy} className="grid gap-3 sm:grid-cols-3">
    <label className="space-y-1 text-sm">Deposit Type<select className="h-10 w-full rounded border bg-background px-3" value={type} onChange={e=>{setDirty(true);setType(e.target.value as Proposal["depositType"]);}}><option value="none">None</option><option value="percent">Percent of total</option><option value="amount">Fixed amount</option></select></label>
    <label className="space-y-1 text-sm">{type==="percent"?"Percent (%)":"Amount ($)"}<Input type="number" min={0} max={type==="percent"?100:proposal.estimatedPrice} step="0.01" disabled={type==="none"} value={value} onChange={e=>{setDirty(true);setValue(e.target.value);}} /></label>
    <div className="self-end"><Button type="button" onClick={save}>{busy?"Saving…":"Save deposit"}</Button></div>
  </fieldset><p className="text-sm text-muted-foreground">A requested deposit does not record a payment.</p>{error&&<p role="alert" className="text-sm text-destructive">{error}</p>}</div>;
}
