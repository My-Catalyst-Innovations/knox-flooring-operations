import { afterEach, expect, it, vi } from "vitest";
import { openProposalPrint, proposalPrintHtml } from "./proposal-print";
import type { Proposal } from "@/lib/types";

const quote = {
  id: "private-id", revision: 7, customerName: "Selected fictional customer", projectLocation: "100 Practice Way", flooringType: "Tile", status: "Draft",
  roomList: [{ id: "room", name: "Main room", length: 12, width: 10 }], totalSqFt: 120,
  lineItems: [{ id: "line", name: "Selected product", sku: "TEST-001", unit: "box", quantity: 2, unitPrice: 80 }],
  estimatedPrice: 2500, depositType: "percent", depositValue: 25, paymentTerms: "Net 30", scopeOfWork: "Install the selected product.",
  expectedTimeline: "One day", materialAssumptions: "Reviewed materials", exclusions: "Unrelated work", warrantyNote: "Reviewed warranty", signature: "",
  shareToken: "SECRET-SHARE-TOKEN", estimateSnapshot: { targetMarginPercent: 40, totalCost: 1500, notes: "INTERNAL-COST-NOTES" },
} as unknown as Proposal;
const company = { companyName: "Fictional Flooring", companyLogoUrl: "https://example.invalid/logo.png", phone: "865-555-0101" };
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); document.body.innerHTML = ""; });

it("includes the current office address in isolated proposal print, escaped with line wrapping, and omits blank addresses", () => {
  const address = 'Office <img src=x onerror="alert(1)">\nSuite 2, Knoxville';
  const html = proposalPrintHtml(quote, { ...company, companyLogoUrl: null, address });
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const office = parsed.querySelector('[aria-label="Company office address"]');
  expect(office?.textContent).toBe(address);
  expect(office?.getAttribute("style")).toContain("white-space:pre-line");
  expect(office?.getAttribute("style")).toContain("overflow-wrap:anywhere");
  expect(parsed.querySelector("img,script")).toBeNull();
  expect(proposalPrintHtml(quote, { ...company, address: "  " })).not.toContain('aria-label="Company office address"');
});

it("renders only explicit selected customer fields and preserves stored totals without leaking private snapshot data", () => {
  const before = JSON.stringify(quote);
  document.body.textContent = "UNRELATED-CUSTOMER $999,999.00";
  const html = proposalPrintHtml(quote, company);
  expect(html).toContain("Selected fictional customer"); expect(html).toContain("$2,500.00"); expect(html).toContain("$625.00"); expect(html).toContain("$1,875.00");
  expect(html).toContain("Draft proposal"); expect(html).toContain("Requested deposit");
  for (const privateValue of ["SECRET-SHARE-TOKEN", "INTERNAL-COST-NOTES", "targetMarginPercent", "totalCost", "UNRELATED-CUSTOMER", "$999,999.00", "private-id"]) expect(html).not.toContain(privateValue);
  expect(JSON.stringify(quote)).toBe(before);
});
it("escapes injected HTML and rejects script logo URLs", () => {
  const html = proposalPrintHtml({ ...quote, customerName: '<script>alert("x")</script>', scopeOfWork: '<img src=x onerror="alert(1)">' }, { ...company, companyLogoUrl: "javascript:alert(1)" });
  const parsed = new DOMParser().parseFromString(html, "text/html");
  expect(parsed.querySelector("script")).toBeNull(); expect(parsed.querySelector("img")).toBeNull();
  expect(parsed.querySelector(".customer-name")?.textContent).toBe('<script>alert("x")</script>');
});
it("uses the accepted signature and saved quoted amounts without recalculating financial snapshots", () => {
  const html = proposalPrintHtml({ ...quote, status: "Accepted", signature: "Fictional signer", acceptedAt: "2026-12-07T15:00:00Z", lineItems: [{ ...quote.lineItems[0], quantity: 110, unitPrice: 2.23081818, lineTotal: 245.39 }] }, company);
  expect(html).toContain("$245.39"); expect(html).toContain("$2,500.00"); expect(html).toContain("Fictional signer"); expect(html).toContain("Eastern"); expect(html).not.toContain("Draft proposal");
});
it("opens an isolated print document with no app list or controls and retains a manual print option", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div>UNRELATED-CUSTOMER $999,999.00</div>';
  const printDocument = document.implementation.createHTMLDocument("Preview");
  const print = vi.fn(), focus = vi.fn();
  const preview = { document: printDocument, opener: window, closed: false, print, focus } as unknown as Window;
  vi.spyOn(window, "open").mockReturnValue(preview);
  expect(openProposalPrint(quote, { companyName: "Fictional Flooring" })).toBe(preview);
  await vi.runAllTimersAsync();
  expect(preview.opener).toBeNull(); expect(printDocument.body.textContent).toContain("Selected fictional customer");
  expect(printDocument.body.textContent).not.toContain("UNRELATED-CUSTOMER"); expect(printDocument.querySelector("[role=dialog]")).toBeNull();
  expect(print).toHaveBeenCalledOnce(); printDocument.getElementById("print-proposal")!.click(); expect(print).toHaveBeenCalledTimes(2);
});
it("reports a blocked popup instead of printing the entire application", () => {
  vi.spyOn(window, "open").mockReturnValue(null); const currentPrint = vi.spyOn(window, "print").mockImplementation(() => {});
  expect(() => openProposalPrint(quote, company)).toThrow("Allow a pop-up"); expect(currentPrint).not.toHaveBeenCalled();
});
