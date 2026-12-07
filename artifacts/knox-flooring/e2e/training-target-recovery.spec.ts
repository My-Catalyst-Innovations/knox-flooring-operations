import { expect, test } from "@playwright/test";
import { TRAINING_MISSIONS } from "../../api-server/src/lib/training";

// Real application layout and pointer hit testing; API fixtures never save data.
// Actual hosted acceptance is performed separately with normal role accounts.
for (const width of [320, 390]) {
  test(`${width}px Sales training target remains tappable below the sticky header after recovery`, async ({ page }) => {
    const mission = TRAINING_MISSIONS.find(item => item.key === "sales")!;
    const writes: string[] = [];
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/**", async route => {
      const request = route.request(); const path = new URL(request.url()).pathname;
      if (request.method() !== "GET") {
        writes.push(path);
        return route.fulfill({ status: 405, json: { error: "This fixture never saves business data." } });
      }
      let json: unknown = [];
      if (path === "/api/auth/session") json = { user: { id: "training-tester", name: "Fictional training tester", email: "training@example.invalid", role: "sales", actualRole: "sales" }, csrfToken: "synthetic-only", workspaceScope: "training-test" };
      else if (path === "/api/demo/status") json = {
        enabled: true, practice: { enabled: true, url: null }, lessons: [], missions: [mission], pageGuides: [], manifestVersion: "target-test",
        preferences: { voiceEnabled: false, captionsEnabled: true, welcomeDismissed: true }, narration: { provider: "Unavailable" },
        runs: [{ id: "fictional-run", userId: "training-tester", missionKey: "sales", manifestVersion: "target-test", status: "active", currentStep: 0, voiceEnabled: false, checkpoints: [], startedAt: "2026-12-07T12:00:00Z", updatedAt: "2026-12-07T12:00:00Z" }],
      };
      else if (path === "/api/settings" || path === "/api/workspace-brand") json = { companyName: "Fictional training workspace" };
      else if (path === "/api/leads") json = Array.from({ length: 16 }, (_, index) => ({ id: `fictional-lead-${index}`, customerName: `Fictional lead ${index}`, phone: "", email: "", stage: "New Lead", source: "Website", flooringType: "LVP", estimatedValue: 0, notes: "", createdAt: "2026-12-07T12:00:00Z" }));
      else if (path === "/api/record-history") json = { events: [] };
      await route.fulfill({ json });
    });
    await page.goto("/leads");
    const panel = page.getByRole("dialog", { name: "Capture the opportunity", exact: true });
    await expect(panel).toBeVisible();
    const target = page.locator('[data-training-id="leads-new"]');
    const targetReceivesPointer = () => target.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return hit === element || element.contains(hit);
    });
    // A correct spotlight rectangle is insufficient if the header covers it.
    await expect.poll(targetReceivesPointer).toBe(true);
    await target.evaluate(element => { element.style.display = "none"; });
    const retry = panel.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible({ timeout: 12_000 });
    await retry.click();
    await target.evaluate(element => { element.style.removeProperty("display"); });
    await expect(retry).toBeHidden();
    await expect.poll(targetReceivesPointer).toBe(true);
    const point = await target.evaluate(element => { const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; });
    // Use the current coordinates: locator.click could auto-scroll and conceal the bug.
    await page.mouse.click(point.x, point.y);
    const businessDialog = page.locator('[role="dialog"][data-state="open"]');
    await expect(businessDialog).toBeVisible();
    await expect(panel).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(businessDialog).toBeHidden();
    await expect(panel).toBeVisible();
    expect(writes).toEqual([]);
  });
}
