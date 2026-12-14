import { useEffect, useRef, useState } from "react";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export type QuantityMode = "unreviewed" | "works_only" | "qbo_quantities";
export type QuickBooksQuantityPolicy = {
  connectionId: string;
  realmId: string;
  environment: string;
  mode: QuantityMode;
  revision: number;
  reviewedAt: string | null;
  mappings: { productId: string; sku: string; name: string; itemId: string; itemType: string | null; active: boolean; compatibleWithWorksOnly: boolean }[];
  inventoryMappings: number;
  unverifiedMappings: number;
};

export function quickBooksItemQuantityEffect(type?: string | null) {
  if (type === "Inventory") return "Tracks quantities in QuickBooks";
  if (type === "NonInventory" || type === "Service") return "Not tracked in QuickBooks";
  return "Quantity effect unverified";
}

export function quickBooksItemTypeLabel(type?: string | null) {
  return type === "NonInventory" ? "Non-inventory" : type || "Type unverified";
}

const endpoint = "/api/quickbooks/quantity-policy";

export function QuickBooksQuantityPolicySettings({ realmId, environment, refreshKey, onChanged }: {
  realmId: string;
  environment: string;
  refreshKey: number;
  onChanged: (policy: QuickBooksQuantityPolicy | undefined) => void;
}) {
  const [policy, setPolicy] = useState<QuickBooksQuantityPolicy>();
  const [choice, setChoice] = useState<"works_only" | "qbo_quantities">("works_only");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const current = useRef<QuickBooksQuantityPolicy | undefined>(undefined);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const request = useRef(0);

  function verify(data: QuickBooksQuantityPolicy) {
    if (!data || data.realmId !== realmId || data.environment !== environment || !data.connectionId || !["unreviewed", "works_only", "qbo_quantities"].includes(data.mode) || !Array.isArray(data.mappings)) {
      throw new Error("The connected QuickBooks company changed or its stock tracking setting could not be verified. Refresh the setting before continuing.");
    }
    return data;
  }

  async function load() {
    const id = ++request.current;
    setLoading(true);
    setError("");
    setFeedback("");
    changed.current(undefined);
    try {
      const data = verify(await customFetch<QuickBooksQuantityPolicy>(endpoint, { responseType: "json" }));
      if (id !== request.current) return;
      if (!current.current || current.current.connectionId !== data.connectionId) setChoice(data.mode === "qbo_quantities" ? "qbo_quantities" : "works_only");
      current.current = data;
      setPolicy(data);
      changed.current(data);
    } catch (failure) {
      if (id !== request.current) return;
      setPolicy(undefined);
      current.current = undefined;
      setError(failure instanceof Error ? failure.message : "Could not load the company's stock tracking setting.");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
  }, [realmId, environment, refreshKey]);

  async function save() {
    if (!policy || saving || loading) return;
    const id = request.current;
    setSaving(true);
    setError("");
    setFeedback("");
    try {
      const data = verify(await customFetch<QuickBooksQuantityPolicy>(endpoint, {
        method: "PUT",
        body: JSON.stringify({ connectionId: policy.connectionId, mode: choice, expectedRevision: policy.revision }),
        responseType: "json",
      }));
      if (id !== request.current) return;
      if (data.connectionId !== policy.connectionId || data.mode !== choice || data.revision <= policy.revision) throw new Error("The saved stock tracking setting could not be verified. Refresh the setting before continuing.");
      current.current = data;
      setPolicy(data);
      changed.current(data);
      setFeedback(`Saved: Track inventory quantities in QuickBooks is ${data.mode === "qbo_quantities" ? "On" : "Off"} for this company.`);
    } catch (failure) {
      if (id !== request.current) return;
      // A changed policy must be read again before quantity tools can be used.
      changed.current(undefined);
      setPolicy(undefined);
      current.current = undefined;
      setError(failure instanceof Error ? failure.message : "Could not save the company's stock tracking setting.");
    } finally {
      setSaving(false);
    }
  }

  const conflicts = policy?.mappings.filter((mapping) => !mapping.compatibleWithWorksOnly) ?? [];
  const offBlocked = choice === "works_only" && conflicts.length > 0;
  const unchanged = policy?.mode === choice;

  return <Card>
    <CardHeader>
      <CardTitle>Track inventory quantities in QuickBooks</CardTitle>
      <CardDescription>This choice applies to the connected company. Works continues to track physical stock, warehouse movements, reservations, receipts, issues, and returns with either choice.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-3">
      {loading && <p role="status" className="text-sm">Loading this company's setting…</p>}
      {!loading && policy && <>
        {policy.mode === "unreviewed" && <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">This company has no reviewed quantity choice. Off is a draft suggestion. Review the item links and save your choice before using QuickBooks inventory tools or sending affected product lines.</p>}
        <fieldset disabled={saving || loading} className="space-y-2">
          <legend className="mb-2 text-sm font-medium">Company quantity choice</legend>
          <label className="flex items-start gap-2 rounded-md border p-3 text-sm"><input type="radio" name="quickbooks-quantity-policy" value="works_only" checked={choice === "works_only"} onChange={() => { setChoice("works_only"); setFeedback(""); }} /><span><span className="font-medium">Off — track physical stock in Works</span><span className="mt-1 block text-muted-foreground">Use approved links to QuickBooks Non-inventory or Service items for product accounting. QuickBooks does not keep an on-hand stock count for these items. QuickBooks stock comparisons, Inventory item setup, and quantity adjustments are unavailable.</span></span></label>
          <label className="flex items-start gap-2 rounded-md border p-3 text-sm"><input type="radio" name="quickbooks-quantity-policy" value="qbo_quantities" checked={choice === "qbo_quantities"} onChange={() => { setChoice("qbo_quantities"); setFeedback(""); }} /><span><span className="font-medium">On — also track quantities in QuickBooks</span><span className="mt-1 block text-muted-foreground">Approved Inventory item links can change QuickBooks stock counts. Non-inventory and Service items do not track a stock count. Available stock tools keep their review and approval steps; availability depends on this connected company.</span></span></label>
        </fieldset>
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm" aria-label="Stock tracking preview">
          <p className="font-medium">{unchanged ? "Current saved choice" : "Before saving this choice"}: {choice === "works_only" ? "Off" : "On"}</p>
          {choice === "works_only" ? <p>{offBlocked ? `${conflicts.length} existing product link(s) must be reviewed before Off can be saved.` : "The approved product links are compatible with Off. Unlinked products still need an approved Non-inventory or Service link before sending product lines to QuickBooks."}</p> : <p>Inventory item links keep their QuickBooks stock tracking behavior. Saving On does not create, convert, or relink items. It does not change which stock tools are available for this company.</p>}
          {offBlocked && <p>Use Import &amp; reconcile on this page to choose an existing active Non-inventory or Service item for each affected product. If the item is not suggested, use Link by item ID. Set up any missing item in QuickBooks first; this page does not create those items. Then refresh this setting.</p>}
          {policy.mappings.length > 0 && <details open={offBlocked}>
            <summary className="cursor-pointer font-medium">Review {policy.mappings.length} existing product link(s)</summary>
            <ul className="mt-2 space-y-2">{policy.mappings.map((mapping) => <li key={mapping.productId} className="rounded-md border bg-background p-2">
              <p className="font-medium">{mapping.sku || mapping.name} · {mapping.name}</p>
              <p>QuickBooks item {mapping.itemId} · {quickBooksItemTypeLabel(mapping.itemType)}{!mapping.active && " · Inactive or unverified"} · {quickBooksItemQuantityEffect(mapping.itemType)}</p>
              {choice === "works_only" && !mapping.compatibleWithWorksOnly && <p className="text-amber-700">Review required before Off can be saved.</p>}
              <a href={`/inventory?q=${encodeURIComponent(mapping.sku || mapping.name)}`} target="_blank" rel="noopener noreferrer" className="inline-block text-primary underline">Open Works product (new tab)</a>
            </li>)}</ul>
          </details>}
        </div>
        {policy.mode === "works_only" && <p className="text-sm">Saved Off: Works physical stock remains active. QuickBooks quantity reconciliation and adjustments are not applicable to this company.</p>}
        <Button type="button" disabled={saving || loading || unchanged || offBlocked} onClick={() => void save()}>{saving ? "Saving company choice…" : "Save company quantity choice"}</Button>
      </>}
      {error && <><p role="alert" className="text-sm text-destructive">{error}</p><p className="text-sm">QuickBooks inventory tools remain paused until this company's saved choice is verified. Refresh the setting and review the current choice before continuing.</p></>}
      {!loading && <Button type="button" variant="outline" disabled={saving} onClick={() => void load()}>Refresh setting</Button>}
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
    </CardContent>
  </Card>;
}
