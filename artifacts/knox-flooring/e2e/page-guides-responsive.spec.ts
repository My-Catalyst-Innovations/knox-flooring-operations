import { expect, test } from "@playwright/test";
import { PAGE_GUIDES } from "../../api-server/src/lib/training";

test.describe.configure({ mode: "parallel" });

// Actual application routes/CSS and registered captions, synthetic read-only API.
// This verifies UI guide coverage; server authorization and hosted acceptance are separate.
const customer = { id: "guide-customer", name: "Fictional guide customer", active: true, revision: 1, email: "", phone: "", city: "", notes: "" };
for (const width of [320, 390, 1280]) {
  for (const guide of PAGE_GUIDES) {
    test(`${width}px ${guide.key}: direct link has visible page target, captions and focus return`, async ({ page }) => {
      const role = guide.key === "installer-work" ? "installer" : "owner";
      const routePath = guide.key === "messages" ? "/communications" : guide.route.replace(":customerId", customer.id);
      const missionWrites: string[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.route("**/api/**", async route => {
        const request = route.request(); const path = new URL(request.url()).pathname;
        if (path.includes("/missions/") || path.includes("/demo/audio/")) missionWrites.push(path);
        if (request.method() !== "GET") return route.fulfill({ status: 405, json: { error: "Guide fixture does not permit business writes." } });
        let json: unknown = [];
        if (path === "/api/auth/session") json = { user: { id: "guide-tester", name: "Fictional guide tester", email: "guide@example.invalid", role, actualRole: role }, csrfToken: "synthetic-only", workspaceScope: "guide-test" };
        else if (path === "/api/demo/status" || path === "/api/demo/training/status") json = { enabled: true, practice: { enabled: false, url: null }, lessons: [], missions: [], runs: [], pageGuides: PAGE_GUIDES.filter(item => item.role.includes(role)), preferences: { voiceEnabled: false, captionsEnabled: true, welcomeDismissed: true }, manifestVersion: "guide-test", narration: { provider: "Unavailable" } };
        else if (path === "/api/settings" || path === "/api/workspace-brand") json = { companyName: "Fictional guide workspace" };
        else if (path === "/api/work-guides/jobs") json = { jobs: [], hasMore: false, assignmentRequired: false };
        else if (path === "/api/customers") json = [customer];
        else if (path === "/api/inventory/physical-pieces") json = { pieces: [], hasMore: false };
        else if (path.startsWith("/api/customer-imports/provenance/")) json = { records: [], hasMore: false, effectiveCustomerId: customer.id };
        else if (path === "/api/suppliers") json = { suppliers: [], hasMore: false };
        else if (path === "/api/legacy-history") json = { records: [], hasMore: false };
        else if (path === "/api/metrics/stagnant-inventory") json = { asOfDate: "2026-12-07", windows: [], records: [], unknownMovementLocations: 0 };
        else if (path === "/api/metrics") json = { invoicedRevenue: 0, outstanding: 0, soldRevenue: 0, jobsSold: 0, completedRevenue: 0, sourceJobIds: [], asOfDate: "2026-12-07", invoiceAging: [], inventoryActivity: [], completionTimeliness: { committed: { onTime: 0, late: 0 }, estimated: { onTime: 0, late: 0 }, unknown: 0 }, installationReadiness: { ready: 0, materialsNeedAttention: 0, needsCrew: 0, through: "2026-12-21" }, materialUsageReport: { rows: [], comparableJobs: 0, unknownJobs: 0 }, stockAudit: { checked: 0, matched: 0, waste: [], wasteByJob: [] }, sourceRecords: { invoices: [], completions: [], installations: [], postedCounts: [] } };
        else if (path === "/api/company-setup/readiness") json = { checkedAt: "2026-12-07T12:00:00Z", steps: [], setupStepsCompleted: 0, setupStepCount: 0, configurationExportAvailable: false, clientProductionAcceptanceComplete: false };
        else if (path === "/api/record-history") json = { events: [] };
        else if (path === "/api/quickbooks/status") json = { configured: false, demoAvailable: false, connection: { connected: false, status: "disconnected", readinessStatus: "pending" } };
        else if (path === "/api/calendar/outlook/status") json = { configured: false, status: "not_configured", accountName: null, mailConnected: false, mailboxEmail: null, calendar: null, pending: [] };
        else if (path === "/api/integrations/health") json = { generatedAt: "2026-12-07T12:00:00Z", environment: "demo", demoMode: true, communicationMode: "capture", items: [] };
        await route.fulfill({ json });
      });
      await page.goto(routePath);
      const trigger = page.getByRole("button", { name: `Open ${guide.name} page guide`, exact: true });
      await expect(trigger).toBeVisible();
      // A navigation item in the hidden sidebar cannot satisfy page coverage.
      await expect.poll(() => page.locator(`[data-training-id="${guide.target}"]`).evaluateAll(elements => elements.some(element => {
        const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
        return !element.closest('nav[aria-label="Main navigation"]') && rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      }))).toBe(true);
      await trigger.focus(); await page.keyboard.press("Enter");
      const panel = page.getByRole("dialog", { name: `${guide.name} Page Guide`, exact: true });
      await expect(panel).toBeVisible(); await expect(panel.getByText(guide.summary, { exact: true })).toBeVisible();
      await expect(page.locator('[aria-hidden="true"].ring-4')).toBeVisible();
      await expect(page.getByText("The page highlight is unavailable.", { exact: false })).toHaveCount(0);
      await panel.getByRole("button", { name: "Close guide", exact: true }).focus(); await page.keyboard.press("Enter");
      await expect(panel).toBeHidden(); await expect(trigger).toBeFocused();
      expect(missionWrites).toEqual([]); expect(pageErrors).toEqual([]);
    });
  }
}
