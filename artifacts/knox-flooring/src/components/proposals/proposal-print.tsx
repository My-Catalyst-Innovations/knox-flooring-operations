import { renderToStaticMarkup } from "react-dom/server";
import type { Proposal } from "@/lib/types";
import { CompanyOfficeAddress } from "@/components/layout/CompanyOfficeAddress";

export type ProposalPrintCompany = {
  companyName: string;
  companyLogoUrl?: string | null;
  phone?: string;
  email?: string;
  website?: string;
  address?: string;
};

// Only explicitly listed customer-document fields are rendered. Never clone the
// application DOM, a proposal-list container, or serialize an estimate snapshot:
// those can contain other customers and internal costs or margins.
export function ProposalPrintDocument({ proposal, company }: { proposal: Proposal; company: ProposalPrintCompany }) {
  const money = (value: number) => value.toLocaleString("en-US", { style: "currency", currency: "USD" });
  const quantity = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 8 });
  const deposit = proposal.depositType === "percent" ? Math.round(proposal.estimatedPrice * proposal.depositValue) / 100 : proposal.depositType === "amount" ? proposal.depositValue : 0;
  const logo = safeLogo(company.companyLogoUrl) ?? (company.companyName === "Knoxville Flooring Center" ? "/kfc-logo.png" : null);
  return <article className="proposal-document">
    <header className="document-header">
      <div className="company">
        {logo && <img className="company-logo" src={logo} alt={`${company.companyName} logo`} />}
        <div className="company-name">{company.companyName || "Your company"}</div>
        <CompanyOfficeAddress address={company.address} />
        {company.phone && <div>{company.phone}</div>}
        {company.email && <div>{company.email}</div>}
        {company.website && <div>{company.website}</div>}
      </div>
      <div className="document-identity"><h1>Flooring proposal</h1><p className="document-status">{proposal.status}{proposal.revision ? ` · Revision ${proposal.revision}` : ""}</p></div>
    </header>
    <section className="customer-details" aria-label="Customer and project">
      <div><h2>Prepared for</h2><p className="customer-name">{proposal.customerName}</p><p>{proposal.projectLocation}</p></div>
      <div><h2>Project</h2><p>{proposal.flooringType}</p><p>{quantity(proposal.totalSqFt)} sq ft</p></div>
    </section>
    {proposal.scopeOfWork && <section><h2>Scope of work</h2><p className="preserve-lines">{proposal.scopeOfWork}</p></section>}
    {proposal.roomList.length > 0 && <section><h2>Rooms and areas</h2><table className="rooms"><thead><tr><th scope="col">Room</th><th scope="col">Dimensions</th><th scope="col" className="number">Area</th></tr></thead><tbody>{proposal.roomList.map(room => <tr key={room.id}><td>{room.name}</td><td>{quantity(room.length)} × {quantity(room.width)} ft</td><td className="number">{quantity(room.length * room.width)} sq ft</td></tr>)}</tbody></table></section>}
    {proposal.lineItems.length > 0 && <section><h2>Quoted items</h2><table className="quoted-items"><colgroup><col className="description-column" /><col className="quantity-column" /><col className="price-column" /><col className="amount-column" /></colgroup><thead><tr><th scope="col">Description</th><th scope="col" className="number">Quantity</th><th scope="col" className="number">Unit price</th><th scope="col" className="number">Amount</th></tr></thead><tbody>{proposal.lineItems.map(item => <tr key={item.id}><td><strong>{item.name}</strong>{item.sku && <div className="muted">SKU {item.sku}</div>}</td><td className="number">{quantity(item.quantity)} {item.unit}</td><td className="number">{item.lineTotal === undefined ? money(item.unitPrice) : "Quoted amount"}</td><td className="number">{money(item.lineTotal ?? item.quantity * item.unitPrice)}</td></tr>)}</tbody></table></section>}
    <section className="totals" aria-label="Proposal totals"><div className="total-row grand-total"><strong>Total investment</strong><strong>{money(proposal.estimatedPrice)}</strong></div>{deposit > 0 && <><div className="total-row"><span>Requested deposit</span><span>{money(deposit)}</span></div><div className="total-row"><span>Balance after requested deposit</span><span>{money(proposal.estimatedPrice - deposit)}</span></div><p className="muted">A requested deposit is not a recorded payment.</p></>}</section>
    <div className="terms">{([
      ["Payment terms", proposal.paymentTerms], ["Expected timeline", proposal.expectedTimeline],
      ["Material assumptions", proposal.materialAssumptions], ["Exclusions", proposal.exclusions], ["Warranty", proposal.warrantyNote],
    ] as const).filter(([, value]) => Boolean(value)).map(([heading, value]) => <section key={heading}><h2>{heading}</h2><p className="preserve-lines">{value}</p></section>)}</div>
    {proposal.status === "Accepted" && <section className="signature"><h2>Accepted proposal</h2><p>Signed by {proposal.signature || "Customer"}</p>{proposal.acceptedAt && <p>{new Date(proposal.acceptedAt).toLocaleString("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "America/New_York" })} Eastern</p>}</section>}
    {proposal.status === "Draft" && <p className="draft-note">Draft proposal. Customer acceptance has not been recorded.</p>}
  </article>;
}

function safeLogo(value?: string | null): string | null {
  if (!value) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try { return new URL(value).protocol === "https:" ? value : null; } catch { return null; }
}

export const proposalPrintStyles = `
@page { size: Letter; margin: 0.55in 0.55in 0.65in; @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 9pt Arial,sans-serif; color: #526071; } }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #eef2f7; color: #172033; font: 10pt/1.45 Arial,Helvetica,sans-serif; }
body { padding: 24px; }
.print-controls { max-width: 7.4in; margin: 0 auto 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.print-controls button { padding: 11px 18px; border: 0; border-radius: 6px; background: #07142f; color: white; font: 600 14px Arial,sans-serif; cursor: pointer; min-height: 44px; }
.print-controls button:focus-visible { outline: 3px solid #28a8f7; outline-offset: 3px; }
.proposal-document { max-width: 7.4in; margin: 0 auto; padding: 28px; background: white; }
.document-header { display: flex; justify-content: space-between; gap: 24px; border-top: 5px solid #6c00f5; border-bottom: 1px solid #ced6e1; padding: 16px 0; break-inside: avoid; }
.company { flex: 1 1 55%; min-width: 0; overflow-wrap: anywhere; font-size: 9pt; }
.company-logo { display: block; width: auto; height: auto; max-width: 2.5in; max-height: 0.8in; object-fit: contain; margin-bottom: 8px; }
.company-name { font-size: 15pt; font-weight: bold; margin-bottom: 5px; }
.document-identity { flex: 0 1 40%; text-align: right; }
h1 { font-size: 18pt; line-height: 1.2; margin: 0 0 10px; }
.document-status { font-weight: bold; font-size: 10pt; }
section { margin-top: 14px; }
h2 { margin: 0 0 5px; font-size: 11pt; color: #07142f; break-after: avoid; }
p { margin: 4px 0 0; overflow-wrap: anywhere; orphans: 3; widows: 3; }
.customer-details { display: grid; grid-template-columns: 3fr 2fr; gap: 24px; break-inside: avoid; }
.customer-name { font-size: 12pt; font-weight: bold; }
.preserve-lines { white-space: pre-line; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 9pt; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
th, td { padding: 8px 7px; border-bottom: 1px solid #d7dfe9; vertical-align: top; overflow-wrap: anywhere; }
th { text-align: left; background: #f3f5f8; font-size: 8.5pt; }
.number { text-align: right; }
.description-column { width: 43%; }.quantity-column { width: 19%; }.price-column { width: 18%; }.amount-column { width: 20%; }
.muted { color: #526071; font-size: 8.5pt; }
.totals { margin-left: auto; max-width: 4in; border-top: 2px solid #07142f; padding-top: 7px; break-inside: avoid; }
.total-row { display: flex; justify-content: space-between; gap: 15px; padding: 5px 0; }
.total-row > :last-child { white-space: nowrap; }
.grand-total { font-size: 13pt; }
.terms { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 24px; margin-top: 14px; }
.terms section { margin-top: 0; break-inside: avoid; }
.signature { border-top: 1px solid #ced6e1; padding-top: 14px; break-inside: avoid; }
.draft-note { margin-top: 12px; padding-top: 8px; border-top: 1px solid #ced6e1; font-size: 9pt; }
@media screen and (max-width: 600px) { body { padding: 12px; }.proposal-document { padding: 16px; }.document-header { flex-wrap: wrap; gap: 12px; }.document-identity { text-align: left; flex-basis: 100%; }.customer-details, .terms { grid-template-columns: 1fr; gap: 12px; } }
@media print { html,body { background: white; padding: 0; }.print-controls { display: none !important; }.proposal-document { max-width: none; padding: 0; margin: 0; }.document-header { flex-wrap: nowrap; }.document-identity { text-align: right; flex-basis: 40%; }.customer-details { grid-template-columns: 3fr 2fr; } }
`;

export function proposalPrintHtml(proposal: Proposal, company: ProposalPrintCompany): string {
  // React escapes every user-supplied text/attribute; the only raw style text is
  // this registered static stylesheet. No quote tokens or app state are copied.
  const body = renderToStaticMarkup(<><div className="print-controls"><button type="button" id="print-proposal">Print / Save as PDF</button><span id="print-status" role="status">Review the selected proposal, then print or save it.</span></div><ProposalPrintDocument proposal={proposal} company={company} /></>);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Flooring proposal</title><style>${proposalPrintStyles}</style></head><body>${body}</body></html>`;
}

export function openProposalPrint(proposal: Proposal, company: ProposalPrintCompany): Window {
  const preview = window.open("", "_blank");
  if (!preview) throw new Error("Allow a pop-up for this site, then select Print / PDF again. No proposal was changed.");
  preview.opener = null;
  preview.document.open();
  preview.document.write(proposalPrintHtml(proposal, company));
  preview.document.close();
  const print = () => {
    try { preview.focus(); preview.print(); }
    catch { const status = preview.document.getElementById("print-status"); if (status) status.textContent = "Printing did not open. Use your browser's Print or Share menu to save this proposal."; }
  };
  preview.document.getElementById("print-proposal")?.addEventListener("click", print);
  // Keep the preview open: Safari may block automatic print after async image
  // loading, and the explicit button/browser Share flow must remain usable.
  const images = Array.from(preview.document.images).map(image => image.complete ? Promise.resolve() : new Promise<void>(resolve => { image.addEventListener("load", () => resolve(), { once: true }); image.addEventListener("error", () => resolve(), { once: true }); }));
  const fonts = preview.document.fonts?.ready ?? Promise.resolve();
  void Promise.race([Promise.all([...images, fonts]), new Promise(resolve => window.setTimeout(resolve, 5000))]).then(() => { if (!preview.closed) print(); });
  return preview;
}
