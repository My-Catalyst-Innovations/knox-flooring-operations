import { expect, test } from "@playwright/test";

// Native browser focus/keyboard evidence against the application page. HTTP
// fixtures prohibit business writes; this is not authentication or billing UAT.
const job = { id: "focus-job", jobNumber: "J-FOCUS", customerName: "Fictional keyboard customer", flooringType: "Carpet", estRevenue: 100, rooms: [], stageHistory: [], status: "Approved" };
const invoice = { id: "focus-invoice", invoiceNumber: "INV-FOCUS", jobId: job.id, jobNumber: job.jobNumber, customerName: job.customerName, status: "Draft", total: 100, balanceAmount: 100, depositAmount: 0, paidAmount: 0, refundedAmount: 0, lineItems: [{ id: "line", description: "Installation", category: "Labor", quantity: 1, unitPrice: 100 }], issueDate: "2026-12-07", dueDate: "2026-12-14", notes: "" };
test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async route => {
    if (route.request().method() !== "GET") return route.fulfill({ status: 405, json: { error: "Keyboard fixture does not permit business writes." } });
    const path = new URL(route.request().url()).pathname;
    const json = path === "/api/auth/session" ? { user: { id: "focus-owner", name: "Fictional keyboard tester", email: "focus@example.invalid", role: "owner", actualRole: "owner" }, csrfToken: "focus-only", workspaceScope: "focus-test" }
      : path === "/api/invoices" ? [invoice] : path === "/api/jobs" ? [job]
        : path === "/api/settings" || path === "/api/workspace-brand" ? { companyName: "Fictional keyboard workspace" }
          : path === "/api/demo/status" ? { enabled: true, practice: { enabled: false, url: null }, lessons: [], missions: [], runs: [], pageGuides: [], preferences: { voiceEnabled: false, welcomeDismissed: true, captionsEnabled: true }, manifestVersion: "focus-test", narration: { provider: "Unavailable" } } : [];
    await route.fulfill({ json });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
});
test("New Invoice traps keyboard focus and restores its opener after Escape and keyboard Cancel", async ({ page }) => {
  await page.goto("/invoices");
  const trigger = page.getByRole("button", { name: "New Invoice", exact: true });
  await trigger.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "New Invoice" });
  await expect(dialog).toBeVisible();
  for (let step = 0; step < 18; step++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape"); await expect(dialog).toBeHidden(); await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter"); await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden(); await expect(trigger).toBeFocused();
});
test("a dirty invoice stays open when discard is rejected and restores its exact opener after confirmation", async ({ page }, info) => {
  await page.goto("/invoices");
  const trigger = info.project.name === "mobile" ? page.getByRole("button", { name: "Open invoice", exact: true }) : page.getByRole("button", { name: "INV-FOCUS", exact: true });
  await trigger.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Notes", { exact: true }).fill("Keep this unsaved draft");
  page.once("dialog", async prompt => { expect(prompt.type()).toBe("confirm"); await prompt.dismiss(); });
  await page.keyboard.press("Escape"); await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Notes", { exact: true })).toHaveValue("Keep this unsaved draft");
  expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  page.once("dialog", async prompt => prompt.accept());
  await dialog.getByRole("button", { name: "Cancel", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden(); await expect(trigger).toBeFocused();
});
test("URL-created invoice returns to New Invoice instead of the document body", async ({ page }) => {
  await page.goto("/invoices?create=1");
  const dialog = page.getByRole("dialog", { name: "New Invoice" }); await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape"); await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "New Invoice", exact: true })).toBeFocused();
});
