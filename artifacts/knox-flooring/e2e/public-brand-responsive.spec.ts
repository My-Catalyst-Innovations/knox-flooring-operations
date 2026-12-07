import { expect, test } from "@playwright/test";

const company = { companyName: "Knoxville Flooring Center", companyLogoUrl: "/kfc-logo.png", customerAccentColor: "#6C00F5", phone: "", email: "", website: "", address: "" };
const quote = { id: "quote", revision: 1, shareToken: "token", customerName: "Fictional Client", projectLocation: "Knoxville", flooringType: "LVP", roomList: [], lineItems: [], totalSqFt: 120, scopeOfWork: "Fictional room installation for layout review", estimatedPrice: 1200, expectedTimeline: "After approval", materialAssumptions: "Reviewed materials", exclusions: "", warrantyNote: "", depositType: "none", depositValue: 0, depositAmount: 0, paymentTerms: "", status: "Sent", signature: "", company };
const invoice = { id: "invoice", invoiceNumber: "I-FIXTURE", customerName: "Fictional Client", status: "Sent", total: 1200, subtotal: 1200, tax: 0, taxAmount: 0, discountAmount: 0, depositAmount: 0, paidAmount: 0, balanceAmount: 1200, dueDate: "2026-12-20", createdAt: "2026-12-07", lineItems: [], notes: "" };
const job = { id: "job", jobNumber: "J-FIXTURE", customerName: "Fictional Client", address: "100 Test Way", city: "Knoxville", flooringType: "LVP", squareFootage: 120, crewAssigned: "Fictional crew", status: "Scheduled", stageHistory: [], photos: [], invoices: [invoice], quote, company };

for (const width of [320, 1280]) for (const [surface, url] of [["quote", "/q/token"], ["portal", "/p/token"], ["print-quote", "/p/token/print/quote"], ["print-invoice", "/p/token/print/invoice/invoice"]]) {
  test(`${surface} branding is readable without overflow at ${width}px`, async ({ page }, testInfo) => {
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== "GET") { await route.fulfill({ status: 405, json: { error: "Read-only synthetic fixture" } }); return; }
      if (path === "/api/auth/session") { await route.fulfill({ status: 401, json: { error: "Authentication required" } }); return; }
      await route.fulfill({ json: path === "/api/public/quotes/token" ? quote : path === "/api/public/jobs/token" ? job : {} });
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url);
    const logo = page.getByRole("img", { name: "Knoxville Flooring Center logo" });
    await expect(logo).toBeVisible();
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(370);
    const bounds = (await logo.boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(200);
    expect(bounds.height).toBeGreaterThan(60);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await testInfo.attach(`${surface}-${width}`, { body: await page.screenshot(), contentType: "image/png" });
    await testInfo.attach("Brand geometry", { body: JSON.stringify({ surface, width, logo: bounds, boundary: "Native Edge/CSS with synthetic read-only API data; not live business or physical phone verification" }), contentType: "application/json" });
  });
}
