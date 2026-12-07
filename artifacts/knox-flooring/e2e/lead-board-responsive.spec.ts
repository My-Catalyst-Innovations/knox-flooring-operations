import { expect, test } from "@playwright/test";

// A real browser/layout regression with synthetic HTTP responses. This checks
// responsive controls, not server authorization or saved warehouse/business data.
const lead = {
  id: "responsive-lead", revision: 1, customerName: "Fictional mobile lead",
  phone: "", email: "", address: "", city: "Knoxville", flooringInterest: "Hardwood",
  estimatedValue: 500, source: "Referral", stage: "New", salesperson: "",
  activityLog: [], notes: "", createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") {
      await route.fulfill({ status: 405, json: { error: "This layout fixture does not permit business writes." } });
      return;
    }
    const json = path === "/api/auth/session"
      ? { user: { id: "layout-owner", name: "Fictional layout tester", email: "layout@example.test", role: "owner", actualRole: "owner" }, csrfToken: "layout-only", workspaceScope: "layout-test" }
      : path === "/api/leads" ? [lead, { ...lead, id: "responsive-lost-lead", customerName: "Fictional lost lead", stage: "Lost" }]
        : path === "/api/settings" || path === "/api/workspace-brand" ? { companyName: "Fictional layout workspace" }
          : path === "/api/demo/status" ? { enabled: true, practice: { enabled: false, url: null }, lessons: [], missions: [], runs: [], pageGuides: [], preferences: { voiceEnabled: false, welcomeDismissed: true, captionsEnabled: true }, manifestVersion: "layout-test", narration: { provider: "Unavailable" } }
            : [];
    await route.fulfill({ json });
  });
});

for (const [width, boardWidth] of [[320], [390], [1280], [320, 257]]) {
  test(`Lost stage fits and keyboard navigation reaches both ends at ${width}px${boardWidth ? ` with a ${boardWidth}px board` : ""}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/leads?view=board");
    const board = page.getByRole("region", { name: "Lead pipeline stages" });
    await expect(board).toBeVisible();
    // Match the original failed container measurement independently of the
    // headless browser's different scrollbar width.
    if (boardWidth) await board.evaluate((element, value) => { element.style.width = `${value}px`; }, boardWidth);
    await board.focus();
    await page.keyboard.press("End");
    await expect.poll(() => board.evaluate((element) => element.scrollLeft + element.clientWidth >= element.scrollWidth - 1)).toBe(true);
    const lost = page.getByRole("group", { name: "Lost stage" });
    const boardBox = (await board.boundingBox())!;
    const lostBox = (await lost.boundingBox())!;
    expect(lostBox.width).toBeLessThanOrEqual(boardBox.width);
    expect(lostBox.x).toBeGreaterThanOrEqual(boardBox.x - 1);
    expect(lostBox.x + lostBox.width).toBeLessThanOrEqual(boardBox.x + boardBox.width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(lost.getByRole("link", { name: "Fictional lost lead" })).toBeVisible();
    await testInfo.attach("Lost stage geometry", { body: JSON.stringify({ viewport: { width, height: 844 }, constrainedBoardWidth: boardWidth, board: boardBox, lost: lostBox, boundary: "Browser layout with synthetic API responses; no backend acceptance" }, null, 2), contentType: "application/json" });
    await testInfo.attach("Lost stage screenshot", { body: await page.screenshot(), contentType: "image/png" });

    await board.focus();
    await page.keyboard.press("Home");
    await expect.poll(() => board.evaluate((element) => element.scrollLeft)).toBe(0);
    const firstBox = (await page.getByRole("group", { name: "New stage" }).boundingBox())!;
    expect(firstBox.x).toBeGreaterThanOrEqual(boardBox.x - 1);
    expect(firstBox.x + firstBox.width).toBeLessThanOrEqual(boardBox.x + boardBox.width + 1);
    await page.getByRole("button", { name: "Scroll lead stages right" }).click();
    await expect.poll(() => board.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Scroll lead stages left" }).click();
    await expect.poll(() => board.evaluate((element) => element.scrollLeft)).toBe(0);
  });
}
