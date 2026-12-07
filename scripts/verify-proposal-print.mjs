// Isolated browser/PDF regression. Uses fictional in-memory documents, a
// loopback-only server and a new headless profile. No app database or providers.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const apiRequire = createRequire(path.join(root, "artifacts/api-server/package.json"));
const uiRequire = createRequire(path.join(root, "artifacts/knox-flooring/package.json"));
const { build } = apiRequire("esbuild");
const { chromium } = uiRequire("@playwright/test");
const pdfjs = await import(pathToFileURL(uiRequire.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href);
const output = path.resolve(process.env.PROPOSAL_PRINT_EVIDENCE ?? path.join(root, "test-results/proposal-print"));
await mkdir(output, { recursive: true });
const company = { companyName: "Fictional Flooring Center", phone: "865-555-0101", email: "quotes@example.invalid", companyLogoUrl: "/print-brand.svg" };
const base = {
  id: "PRIVATE-PROPOSAL-ID", customerName: "Selected Fictional Customer", revision: 7,
  projectLocation: "100 Practice Way, Knoxville, TN", flooringType: "Tile", totalSqFt: 120,
  roomList: [{ id: "room", name: "Selected living room", length: 12, width: 10 }],
  lineItems: [{ id: "item", name: "SELECTED-ITEM-01 Fictional porcelain", sku: "TEST-001", unit: "box", quantity: 2, unitPrice: 80 }],
  scopeOfWork: "Install the selected flooring. Protect the work area and review completion with the customer.", estimatedPrice: 2500,
  depositType: "percent", depositValue: 25, paymentTerms: "Net 30 after the final invoice.", expectedTimeline: "One installation day after materials arrive.",
  materialAssumptions: "Reviewed fictional product and measurements.", exclusions: "Unrelated repair work.", warrantyNote: "Reviewed installation warranty terms.",
  shareToken: "SECRET-SHARE-TOKEN", signature: "", status: "Draft", createdAt: "2026-12-07T12:00:00Z",
  estimateSnapshot: { totalCost: 1500, targetMarginPercent: 40, internalNotes: "INTERNAL-ESTIMATOR-NOTE" },
};
const short = structuredClone(base);
const long = { ...structuredClone(base), customerName: "Selected Long Fictional Customer", status: "Accepted", signature: "Fictional Signer", acceptedAt: "2026-12-07T15:00:00Z",
  scopeOfWork: "BEGIN-SELECTED-SCOPE\n" + Array.from({ length: 8 }, (_, index) => `Scope ${index + 1}: protect adjoining rooms, confirm the reviewed flooring layout, and complete the installation with the customer-approved transitions.`).join("\n") + "\nEND-SELECTED-SCOPE",
  lineItems: Array.from({ length: 38 }, (_, index) => ({ id: `item-${index}`, name: `SELECTED-ITEM-${String(index + 1).padStart(2, "0")} Fictional flooring, reviewed finish and installation area`, sku: `TEST-${String(index + 1).padStart(3, "0")}`, unit: "box", quantity: 2, unitPrice: 80, lineTotal: 160 })),
};
const fixtures = { short, long };
const source = path.join(root, "artifacts/knox-flooring/src/components/proposals/proposal-print.tsx");
const bundle = await build({ stdin: { contents: `import { openProposalPrint } from ${JSON.stringify(source)};
const fixtures=${JSON.stringify(fixtures)},company=${JSON.stringify(company)};
for(const key of Object.keys(fixtures)) document.querySelector('#'+key).addEventListener('click',()=>openProposalPrint(fixtures[key],company));`, resolveDir: root, loader: "tsx" }, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent" });
const requests = [];
const server = createServer((req, res) => {
  requests.push({ method: req.method, path: req.url });
  if (req.url === "/fixture.js") { res.setHeader("Content-Type", "application/javascript"); res.end(bundle.outputFiles[0].text); }
  else if (req.url === "/print-brand.svg") { res.setHeader("Content-Type", "image/svg+xml"); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="700" height="120"><rect width="700" height="120" fill="#07142f"/><text x="20" y="82" font-family="Arial" font-size="56" fill="white">FICTIONAL FLOORING</text></svg>'); }
  else { res.setHeader("Content-Type", "text/html"); res.end('<!doctype html><html><body><h1>UNRELATED-CUSTOMER-DO-NOT-PRINT</h1><p>$999,999.00 INTERNAL-OFFICE-NOTES</p><button id="short">Print short selected proposal</button><button id="long">Print long selected proposal</button><script src="/fixture.js"></script></body></html>'); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined) });
const results = [];
try {
  const context = await browser.newContext();
  // Suppress only the operating-system print dialog in this isolated test;
  // Page.printToPDF below still executes Chromium's real print layout engine.
  await context.addInitScript(() => { window.print = () => { document.documentElement.dataset.printRequested = "true"; }; });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  for (const key of ["short", "long"]) {
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: `Print ${key} selected proposal` }).click();
    const popup = await popupPromise;
    await popup.waitForLoadState("load");
    await popup.locator(".company-logo").evaluate(image => image.decode());
    assert.equal(await popup.evaluate(() => window.opener === null), true);
    assert.equal(await popup.locator(".proposal-document").count(), 1);
    assert.equal(await popup.locator("[role=dialog]").count(), 0);
    const html = await popup.content();
    for (const secret of ["UNRELATED-CUSTOMER-DO-NOT-PRINT", "999,999.00", "INTERNAL-OFFICE-NOTES", "SECRET-SHARE-TOKEN", "INTERNAL-ESTIMATOR-NOTE", "PRIVATE-PROPOSAL-ID", "targetMarginPercent", "totalCost"]) assert.ok(!html.includes(secret), `${key}: private content in print HTML: ${secret}`);
    await popup.setViewportSize({ width: 390, height: 844 });
    assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${key}: narrow preview overflow`);
    await popup.screenshot({ path: path.join(output, `${key}-mobile-preview.png`), fullPage: false });
    await popup.setViewportSize({ width: 1100, height: 900 });
    const pdfPath = path.join(output, `${key}-proposal.pdf`);
    await popup.pdf({ path: pdfPath, printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false });
    const pdfTask = pdfjs.getDocument({ data: new Uint8Array(await readFile(pdfPath)), useSystemFonts: true });
    const pdf = await pdfTask.promise;
    const pageTexts = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const pdfPage = await pdf.getPage(pageNumber); const content = await pdfPage.getTextContent();
      pageTexts.push(content.items.filter(item => "str" in item).map(item => item.str).join(" "));
    }
    const text = pageTexts.join("\n");
    await writeFile(path.join(output, `${key}-extracted.txt`), text);
    for (const secret of ["UNRELATED-CUSTOMER-DO-NOT-PRINT", "999,999.00", "INTERNAL-OFFICE-NOTES", "SECRET-SHARE-TOKEN", "INTERNAL-ESTIMATOR-NOTE", "PRIVATE-PROPOSAL-ID"]) assert.ok(!text.includes(secret), `${key}: private PDF text ${secret}`);
    for (const expected of [fixtures[key].customerName, "100 Practice Way", "$2,500.00", "$625.00", "$1,875.00", "Payment terms", "Warranty"]) assert.ok(text.includes(expected), `${key}: missing ${expected}`);
    assert.equal((text.match(/Flooring proposal/g) ?? []).length, 1, `${key}: duplicated proposal header`);
    for (let index = 1; index <= fixtures[key].lineItems.length; index++) {
      const marker = `SELECTED-ITEM-${String(index).padStart(2, "0")}`;
      assert.equal(text.split(marker).length - 1, 1, `${key}: missing or repeated ${marker}`);
    }
    if (key === "short") { assert.equal(pdf.numPages, 1); assert.ok(text.includes("Draft proposal")); }
    else { assert.ok(pdf.numPages >= 3); assert.ok(text.includes("Fictional Signer")); assert.ok(text.includes("END-SELECTED-SCOPE")); assert.ok(!text.includes("Draft proposal")); }
    results.push({ case: key, pages: pdf.numPages, extractedCharacters: text.length, selectedItemCount: fixtures[key].lineItems.length, privacyChecks: "passed", desktopPdf: pdfPath, mobileOverflow: false });
    await pdfTask.destroy(); await popup.close();
  }
  assert.ok(requests.every(row => row.method === "GET"));
  const evidence = { testedAt: new Date().toISOString(), browser: browser.version(), environment: "Isolated local headless browser, fictional documents; no app database or provider mutation. OS print dialog intercepted; actual Chromium print-to-PDF and PDF extraction executed.", results, requests, visualInspection: "pending rendered-page review" };
  await writeFile(path.join(output, "proposal-print-results.json"), JSON.stringify(evidence, null, 2));
  process.stdout.write(JSON.stringify(evidence, null, 2));
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
