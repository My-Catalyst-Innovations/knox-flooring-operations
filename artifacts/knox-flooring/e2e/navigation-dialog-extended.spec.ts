import fs from "node:fs";
import path from "node:path";
import { chromium, expect, test, type Page, type Locator, type TestInfo } from "@playwright/test";
import { PAGE_GUIDES } from "../../api-server/src/lib/training";
test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus && !page.isClosed()) await info.attach("failed-dialog-viewport", { body: await page.screenshot(), contentType: "image/png" });
});

// Native UI evidence with explicit synthetic read-only fixtures. This is not
// provider/authentication UAT; approval is never dispatched or presented as live.
const task = { id: "keyboard-task", title: "Fictional saved keyboard task", description: "Saved description", status: "Open", allDay: false, startAt: "2026-12-07T15:00:00.000Z", endAt: "2026-12-07T15:30:00.000Z", assigneeId: null, relatedJobId: null, relatedLeadId: null };
const job = { id: "keyboard-job", jobNumber: "J-KEYBOARD", customerName: "Fictional keyboard customer", flooringType: "Carpet", estRevenue: 100, rooms: [], stageHistory: [], status: "Approved" };
const invoice = { id: "keyboard-invoice", invoiceNumber: "INV-KEYBOARD", jobId: job.id, jobNumber: job.jobNumber, customerName: job.customerName, status: "Draft", total: 100, balanceAmount: 100, depositAmount: 0, paidAmount: 0, refundedAmount: 0, lineItems: [{ id: "line", description: "Installation", category: "Labor", quantity: 1, unitPrice: 100 }], issueDate: "2026-12-07", dueDate: "2026-12-14", notes: "Saved invoice note" };
const exact = (name: string) => ({ name, exact: true });
type Evidence = { role: string; size: string; checks: string[]; requests: string[]; screenshots: string[]; native?: unknown };

async function fixture(page: Page, role: string, e: Evidence) {
  let previews = 0;
  await page.route("**/api/**", async route => {
    const request = route.request(), pathname = new URL(request.url()).pathname;
    if (request.method() !== "GET") {
      e.requests.push(`${request.method()} ${pathname}`);
      if (pathname === "/api/quickbooks/queue/keyboard-review/accounting/preview") {
        if (++previews === 1) return route.fulfill({ status: 422, json: { error: "Fictional review fixture: confirm the mapped accounting values and retry." } });
        return route.fulfill({ json: { fingerprint: "fixture-only", realmId: "fixture-realm", environment: "sandbox", discount: 0, tax: 0, deposit: 0, total: 100, balance: 100,
          attempt: { document: { DocNumber: invoice.invoiceNumber, Line: Array.from({ length: 12 }, (_, index) => ({ DetailType: "SalesItemLineDetail", Amount: index ? 0 : 100, Description: `Fictional review line ${index + 1}`, SalesItemLineDetail: { ItemRef: { value: "fixture-item" }, Qty: 1, UnitPrice: index ? 0 : 100 } })) } }, evidence: { customer: { Id: "fixture-customer", DisplayName: job.customerName } } } });
      }
      return route.fulfill({ status: 405, json: { error: "This isolated UI fixture refuses writes and exports." } });
    }
    const json = pathname === "/api/auth/session" ? { user: { id: `keyboard-${role}`, name: `Fictional ${role}`, email: `${role}@example.invalid`, role, actualRole: role }, csrfToken: "fixture-only", workspaceScope: "keyboard-isolated" }
      : pathname === "/api/demo/status" || pathname === "/api/demo/training/status" ? { enabled: true, practice: { enabled: false, url: null }, lessons: [], missions: [], runs: [], pageGuides: PAGE_GUIDES.filter(guide => guide.role.includes(role as any)), preferences: { voiceEnabled: false, captionsEnabled: true, welcomeDismissed: true }, manifestVersion: "keyboard-fixture", narration: { provider: "Unavailable" } }
        : pathname === "/api/settings" || pathname === "/api/workspace-brand" ? { companyName: "Fictional isolated keyboard fixture" }
          : pathname === "/api/tasks" ? [task] : pathname === "/api/invoices" ? [invoice] : pathname === "/api/jobs" ? [job]
            : pathname === "/api/record-history" ? { events: [] }
              : pathname === "/api/work-guides/jobs" ? { jobs: [], hasMore: false, assignmentRequired: false }
                : pathname === `/api/quickbooks/invoices/${invoice.id}/accounting` ? { invoiceNumber: invoice.invoiceNumber, customerName: job.customerName, enabled: true, connected: true, company: "Fictional UI fixture (no provider)", environment: "sandbox", queue: [{ id: "keyboard-review", status: "pending_approval", action: "create", warnings: [], lastError: null, updatedAt: "2026-12-07T12:00:00Z" }] }
                  : pathname === "/api/quickbooks/queue/keyboard-review/accounting" ? { invoiceNumber: invoice.invoiceNumber, company: "Fictional UI fixture (no provider)", environment: "sandbox", tax: 0, discount: 0, deposit: 0, paid: 0, lines: invoice.lineItems } : [];
    await route.fulfill({ json });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
}
async function usable(control: Locator) {
  await control.focus(); await expect(control).toBeFocused(); await expect(control).toBeInViewport();
  const geometry = await control.evaluate(element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, top: r.top, width: innerWidth, height: innerHeight }; });
  expect(geometry.left).toBeGreaterThanOrEqual(-1); expect(geometry.right).toBeLessThanOrEqual(geometry.width + 1);
  expect(geometry.top).toBeGreaterThanOrEqual(-1); expect(geometry.bottom).toBeLessThanOrEqual(geometry.height + 1);
}
async function keyboardReach(page: Page, control: Locator) {
  for (let index = 0; index < 100; index++) {
    if (await control.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Control could not be reached using Tab");
}
async function picture(page: Page, info: TestInfo, e: Evidence, label: string) {
  const name = `${e.role}-${e.size}-${label}.png`; const file = info.outputPath(name);
  // Capture the actual native viewport surface so desktop Page zoom is retained.
  if (e.size === "native200") {
    const cdp = await page.context().newCDPSession(page);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: false }); await cdp.detach();
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
  } else await page.screenshot({ path: file });
  await info.attach(name, { path: file, contentType: "image/png" }); e.screenshots.push(name);
}
async function exercise(page: Page, info: TestInfo, e: Evidence) {
  if (e.role === "installer") {
    await page.goto("/work-guides"); const opener = page.getByRole("button", exact("Training"));
    await opener.focus(); await page.keyboard.press("Enter"); const dialog = page.getByRole("dialog", exact("Training Center")); await expect(dialog).toBeVisible();
    await usable(dialog.getByRole("button", exact("Close"))); await page.keyboard.press("Escape"); await expect(opener).toBeFocused();
    e.checks.push("Installer Training dialog opens and closes from keyboard with focus restored; office dialogs remain outside role scope");
    return;
  }
  await page.goto("/tasks?date=2026-12-07&view=agenda");
  const taskOpener = page.getByRole("button", { name: new RegExp(task.title) }); await taskOpener.focus(); await page.keyboard.press("Enter");
  const edit = page.getByRole("dialog", exact("Edit Task")); await expect(edit).toBeVisible();
  await expect(edit.getByLabel("Description", { exact: true })).toHaveValue(task.description);
  await edit.getByLabel("Description", { exact: true }).fill("Fictional unsaved change");
  page.once("dialog", prompt => prompt.dismiss()); await page.keyboard.press("Escape"); await expect(edit).toBeVisible();
  await expect(edit.getByLabel("Description", { exact: true })).toHaveValue("Fictional unsaved change");
  const assignee = edit.getByRole("combobox", exact("Assignee")); await usable(assignee); await page.keyboard.press("Enter"); await expect(page.getByRole("listbox")).toBeVisible(); await page.keyboard.press("Escape"); await expect(assignee).toBeFocused();
  await usable(edit.getByRole("button", exact("Save Changes"))); await usable(edit.getByRole("button", exact("Cancel")));
  await picture(page, info, e, "edit-bottom-actions");
  page.once("dialog", prompt => prompt.accept()); await page.keyboard.press("Enter"); await expect(edit).toBeHidden(); await expect(taskOpener).toBeFocused();
  await page.keyboard.press("Enter"); await expect(edit.getByLabel("Description", { exact: true })).toHaveValue(task.description); await page.keyboard.press("Escape"); await expect(taskOpener).toBeFocused();
  e.checks.push("Saved Task edit opens with persisted values; dirty Escape rejected preserves edits; dropdown and bottom actions usable; confirmed Cancel discards without write and restores exact row");

  const guide = PAGE_GUIDES.find(item => item.route === "/tasks")!;
  const guideOpener = page.getByRole("button", exact(`Open ${guide.name} page guide`)); await guideOpener.focus(); await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", exact(`${guide.name} Page Guide`)); await expect(panel).toBeVisible();
  const create = page.getByRole("button", exact("New Task")); await keyboardReach(page, create); await page.keyboard.press("Enter");
  const newTask = page.getByRole("dialog", exact("New Task")); await expect(newTask).toBeVisible(); await expect(panel).toBeHidden();
  const add = newTask.getByRole("button", exact("Add Task")); await usable(add); await page.keyboard.press("Enter");
  const title = newTask.getByLabel("Title", { exact: true }); await expect(title).toBeFocused();
  const validity = await title.evaluate((input: HTMLInputElement) => ({ required: input.required, valid: input.validity.valid, message: input.validationMessage, labels: [...input.labels!].map(label => label.textContent) }));
  expect(validity.required).toBe(true); expect(validity.valid).toBe(false); expect(validity.message.length).toBeGreaterThan(0); expect(validity.labels).toContain("Title");
  await picture(page, info, e, "required-title-training-yield");
  await page.keyboard.press("Escape"); await expect(newTask).toBeHidden(); await expect(panel).toBeVisible();
  await usable(panel.getByRole("button", exact("Close guide"))); await page.keyboard.press("Enter"); await expect(panel).toBeHidden(); await expect(guideOpener).toBeFocused();
  e.checks.push("Real registered Page Guide allows Tab/Enter to New Task, yields overlay/focus to form and resumes after Escape; native required Title validation focuses labelled field; closing guide returns focus");

  if (e.role === "owner") {
    await page.goto("/invoices");
    const invoiceOpener = page.getByRole("button", { name: /^(Open invoice|INV-KEYBOARD)$/ }).filter({ visible: true });
    await invoiceOpener.focus(); await page.keyboard.press("Enter"); const invoiceDialog = page.getByRole("dialog", exact("Edit Invoice"));
    await expect(invoiceDialog.getByLabel("Notes", { exact: true })).toHaveValue(invoice.notes);
    await invoiceDialog.getByLabel("Notes", { exact: true }).fill("Unsaved invoice note");
    await usable(invoiceDialog.getByRole("button", exact("Cancel"))); await picture(page, info, e, "invoice-edit-bottom-actions"); page.once("dialog", prompt => prompt.accept()); await page.keyboard.press("Enter"); await expect(invoiceOpener).toBeFocused();
    e.checks.push("Owner saved invoice edit and confirmed Cancel preserve source and restore opener");
    const accounting = page.getByRole("button", exact(`QuickBooks accounting for ${invoice.invoiceNumber}`)); await accounting.focus(); await page.keyboard.press("Enter");
    const approval = page.getByRole("dialog", exact("Invoice accounting review")); await expect(approval).toBeVisible();
    await approval.getByRole("button", exact("Review invoice accounting")).focus(); await page.keyboard.press("Enter");
    await approval.getByRole("button", exact("Preview accounting")).focus(); await page.keyboard.press("Enter");
    const error = approval.getByRole("alert"); await error.scrollIntoViewIfNeeded(); await expect(error).toBeInViewport(); await expect(error).toContainText("Fictional review fixture");
    await approval.getByRole("button", exact("Preview accounting")).focus(); await page.keyboard.press("Enter");
    const approve = approval.getByRole("button", exact("Approve invoice export")); await expect(approve).toBeDisabled();
    const confirmation = approval.getByRole("checkbox", exact("I approve creating this invoice in the QuickBooks sandbox.")); await usable(confirmation); await page.keyboard.press("Space"); await expect(approve).toBeEnabled(); await usable(approve);
    await picture(page, info, e, "approval-bottom-actions");
    // Stop before Enter on approval; no synthetic or real export is performed.
    await page.keyboard.press("Escape"); await expect(approval).toBeHidden(); await expect(accounting).toBeFocused();
    await page.keyboard.press("Enter"); await expect(approval.getByRole("button", exact("Review invoice accounting"))).toBeVisible(); await page.keyboard.press("Escape");
    e.checks.push("Owner approval-review long content, written recoverable error, keyboard checkbox and guarded approval action reachable; Escape cancels/reset review and no approval request sent (synthetic UI only)");
  }
  expect(e.requests.every(request => request === "POST /api/quickbooks/queue/keyboard-review/accounting/preview")).toBe(true);
  expect(e.requests.some(request => request.includes("/approve") || request.includes("/missions/") || request.includes("/audio/"))).toBe(false);
}

for (const role of ["owner", "sales", "operations", "installer"]) test(`320px ${role}: edits, approval review and keyboard training interaction`, async ({ page }, info) => {
  test.setTimeout(90_000); await page.setViewportSize({ width: 320, height: 844 });
  const evidence: Evidence = { role, size: "320px", checks: [], requests: [], screenshots: [] };
  try { await fixture(page, role, evidence); await exercise(page, info, evidence); }
  finally { await info.attach("case-evidence", { body: JSON.stringify(evidence, null, 2), contentType: "application/json" }); }
});

test("Actual native Edge200%: role-specific edit, approval and training dialogs", async ({}, info) => {
  test.skip(process.platform !== "win32" || info.project.use.deviceScaleFactor !== undefined, "Use playwright.navigation-dialog.config.ts on Windows without device-scale emulation for native Page zoom.");
  test.setTimeout(180_000);
  const parent = fs.realpathSync(path.resolve(info.project.testDir, "../../.."));
  const profile = fs.mkdtempSync(path.join(parent, ".native-nav08-"));
  const removeProfile = () => {
    const resolved = fs.realpathSync(profile); expect(path.dirname(resolved)).toBe(parent); expect(path.basename(resolved).startsWith(".native-nav08-")).toBe(true);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  };
  const context = await chromium.launchPersistentContext(profile, { channel: "msedge", headless: false, viewport: null, deviceScaleFactor: undefined, reducedMotion: "reduce", args: ["--window-size=1440,1050", "--no-first-run"] }).catch(error => { removeProfile(); throw error; });
  const settings = await context.newPage(); let zoomChanged = false;
  try {
    const calibration = await context.newPage(); await calibration.goto(String(info.project.use.baseURL)); const before = await calibration.evaluate(() => ({ dpr: devicePixelRatio, width: innerWidth, outerWidth, scale: visualViewport!.scale })); await calibration.close();
    await settings.goto("edge://settings/appearance"); await settings.getByRole("button", exact("Page zoom")).click(); await settings.getByLabel("Page zoom 100%", { exact: true }).click(); await settings.getByText("200%", { exact: true }).click(); zoomChanged = true;
    for (const role of ["owner", "sales", "operations", "installer"]) {
      const page = await context.newPage();
      const evidence: Evidence = { role, size: "native200", checks: [], requests: [], screenshots: [] };
      // Persistent contexts do not inherit Playwright's per-test baseURL.
      const navigate = page.goto.bind(page); page.goto = ((url: string, options?: any) => navigate(new URL(url, String(info.project.use.baseURL)).href, options)) as typeof page.goto;
      try {
        await fixture(page, role, evidence); await page.goto(role === "installer" ? "/work-guides" : "/tasks"); await page.bringToFront();
        const after = await page.evaluate(() => ({ dpr: devicePixelRatio, width: innerWidth, outerWidth, scale: visualViewport!.scale }));
        expect(after.dpr / before.dpr).toBeCloseTo(2, 2); expect(after.width / before.width).toBeCloseTo(0.5, 2); expect(after.outerWidth).toBe(before.outerWidth); expect(after.scale).toBe(1); evidence.native = { before, after };
        await exercise(page, info, evidence);
      } finally { await info.attach(`${role}-native200-evidence`, { body: JSON.stringify(evidence, null, 2), contentType: "application/json" }); await page.close(); }
    }
  } finally {
    if (zoomChanged) { await settings.getByLabel("Page zoom 200%", { exact: true }).click(); await settings.getByText("100%", { exact: true }).click(); }
    await context.close();
    // Only this test-created disposable profile can be removed.
    removeProfile();
  }
});
