import { expect, test } from "@playwright/test";

// Real browser focus against the application shells, with synthetic HTTP only.
// No account creation, mission start, database or provider access is permitted.
for (const role of ["owner", "sales", "operations", "installer"]) {
  test(`${role}: first-use Explore and explicit Training both restore persistent keyboard focus`, async ({ page }, info) => {
    let dismissed = false;
    let missionStarts = 0;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/**", async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname.includes("/missions/")) missionStarts++;
      if (pathname === "/api/demo/preferences" && request.method() === "PUT") {
        dismissed = request.postDataJSON().welcomeDismissed === true;
        return route.fulfill({ json: { userId: "focus-fixture", voiceEnabled: false, captionsEnabled: true, welcomeDismissed: dismissed } });
      }
      if (request.method() !== "GET") return route.fulfill({ status: 405, json: { error: "Focus fixture does not permit business writes." } });
      const json = pathname === "/api/auth/session" ? { user: { id: "focus-fixture", name: "Fictional training tester", email: "focus@example.invalid", role, actualRole: role, previewRole: null }, csrfToken: "synthetic-only", workspaceScope: "focus-test" }
        : pathname === "/api/demo/status" || pathname === "/api/demo/training/status" ? { enabled: true, practice: { enabled: true, url: null }, lessons: [], missions: [{ key: role, name: "Fictional training mission", role, minutes: 1, summary: "Focus test only", steps: [] }], runs: [], pageGuides: [], preferences: { userId: "focus-fixture", voiceEnabled: false, captionsEnabled: true, welcomeDismissed: dismissed }, narration: { provider: "Unavailable" }, manifestVersion: "focus-fixture" }
          : pathname === "/api/metrics" ? { invoicedRevenue: 0, outstanding: 0 }
            : pathname === "/api/work-guides/jobs" ? { jobs: [], hasMore: false, assignmentRequired: false }
            : pathname === "/api/settings" || pathname === "/api/workspace-brand" ? { companyName: "Fictional focus workspace" } : [];
      await route.fulfill({ json });
    });
    await page.goto("/");
    const invitation = page.getByRole("dialog", { name: "Learn Catalyst Works", exact: true });
    await expect(invitation).toBeVisible();
    const explore = invitation.getByRole("button", { name: "Explore Training", exact: true });
    await explore.focus(); await page.keyboard.press("Enter");
    const center = page.getByRole("dialog", { name: "Training Center", exact: true });
    await expect(center).toBeVisible(); await expect(invitation).toBeHidden();
    const label = role === "installer" || info.project.name === "desktop" ? "Training" : "Open Training Center";
    const launcher = page.getByRole("button", { name: label, exact: true });
    await page.keyboard.press("Escape");
    await expect(center).toBeHidden(); await expect(launcher).toBeFocused();
    await page.keyboard.press("Enter"); await expect(center).toBeVisible();
    await center.getByRole("button", { name: "Close", exact: true }).focus(); await page.keyboard.press("Enter");
    await expect(center).toBeHidden(); await expect(launcher).toBeFocused();
    expect(dismissed).toBe(true); expect(missionStarts).toBe(0);
  });
}
