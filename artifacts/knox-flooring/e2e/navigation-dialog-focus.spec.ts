import { expect, test, type Page } from "@playwright/test";

// Isolated native-browser regression fixtures. These do not claim real login,
// provider, warehouse, or deployed acceptance; all business writes are refused.
async function fixture(page: Page, role = "owner") {
  await page.route("**/api/**", async route => {
    if (route.request().method() !== "GET") return route.fulfill({ status: 405, json: { error: "Keyboard fixture prohibits business writes." } });
    const path = new URL(route.request().url()).pathname;
    const json = path === "/api/inventory/warehouses" ? [{id:"fixture-warehouse",name:"Fictional warehouse",active:true}] : path === "/api/auth/session" ? { user: { id: "keyboard-user", name: "Fictional keyboard tester", email: "keyboard@example.invalid", role, actualRole: role }, csrfToken: "fixture-only", workspaceScope: "keyboard-fixture" }
      : path === "/api/auth/profile" ? { id: "keyboard-user", name: "Fictional keyboard tester", email: "keyboard@example.invalid", phone: "", jobTitle: "", role }
        : path === "/api/work-guides/jobs" ? { jobs: [], hasMore: false }
          : path === "/api/settings" || path === "/api/workspace-brand" ? { companyName: "Fictional keyboard workspace" }
            : /^\/api\/demo\/(training\/)?status$/.test(path) ? { enabled: true, practice: { enabled: false, url: null }, lessons: [], missions: [], runs: [], pageGuides: [], preferences: { voiceEnabled: false, welcomeDismissed: true, captionsEnabled: true }, manifestVersion: "keyboard-fixture", narration: { provider: "Unavailable" } } : [];
    await route.fulfill({ json });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
}


test("Installer Back preserves the forward profile entry and selected navigation", async ({ page }) => {
  await fixture(page, "installer");
  await page.goto("/work-guides");
  await expect(page.getByRole("heading", { name: "My work", exact: true })).toBeVisible();
  const profile = page.getByRole("link", { name: "My profile", exact: true });
  await profile.click();
  await expect(page.getByRole("heading", { name: "My profile", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "My work", exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("heading", { name: "My profile", exact: true })).toBeVisible();
  await expect(profile).toHaveAttribute("aria-current", "page");
  await page.reload();
  await page.goBack();
  await expect(page.getByRole("link", { name: "My work", exact: true })).toHaveAttribute("aria-current", "page");
  await page.goForward();
  await expect(page.getByRole("heading", { name: "My profile", exact: true })).toBeVisible();
});

for (const form of [
  { route: "/tasks", opener: "New Task", title: "New Task", field: "Title" },
  { route: "/leads", opener: "New Lead", title: "Add New Lead", field: "Customer Name *" },
]) test(`${form.title} keyboard close, cancelled discard and confirmed discard restore focus`, async ({ page }) => {
  await fixture(page); await page.goto(form.route);
  const opener = page.getByRole("button", { name: form.opener, exact: true });
  await opener.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: form.title, exact: true });
  await expect(dialog).toBeVisible();
  for (let index = 0; index < 30; index++) {
    await page.keyboard.press(index % 2 ? "Shift+Tab" : "Tab");
    expect(await dialog.evaluate(e => e.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape"); await expect(dialog).toBeHidden(); await expect(opener).toBeFocused();
  await page.keyboard.press("Enter");
  await dialog.getByLabel(form.field, { exact: true }).fill("Fictional unsaved practice");
  page.once("dialog", prompt => prompt.dismiss());
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel(form.field, { exact: true })).toHaveValue("Fictional unsaved practice");
  page.once("dialog", prompt => prompt.accept());
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await cancel.focus(); await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden(); await expect(opener).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel(form.field, { exact: true })).toHaveValue("");
  await page.keyboard.press("Escape"); await expect(opener).toBeFocused();
});

test("camera denial leaves readable recovery and restores the scanner opener", async ({ page, context }) => {
  await fixture(page); await page.goto("/inventory/bins");
  const cdp = await context.newCDPSession(page);
  await cdp.send("Browser.setPermission", { permission: { name: "camera" }, setting: "denied", origin: new URL(page.url()).origin });
  const opener = page.getByRole("button", { name: "Scan with camera", exact: true });
  await opener.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Scan a label", exact: true });
  await expect(dialog.getByRole("alert")).toContainText("Camera access was not allowed");
  await expect(dialog.getByRole("button", { name: "Try camera again", exact: true })).toBeVisible();
  await page.keyboard.press("Escape"); await expect(dialog).toBeHidden(); await expect(opener).toBeFocused();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Cancel scan", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden(); await expect(opener).toBeFocused();
});
