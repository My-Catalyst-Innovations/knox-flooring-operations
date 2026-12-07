import fs from "node:fs";
import path from "node:path";
import { chromium, expect, test } from "@playwright/test";
import { TRAINING_MISSIONS } from "../../api-server/src/lib/training";

test.use({ viewport: null, deviceScaleFactor: undefined });

function removeOwnedProfile(profile: string, parent: string) {
  if (!fs.existsSync(profile)) return;
  const resolved = fs.realpathSync(profile);
  expect(path.dirname(resolved)).toBe(parent);
  expect(path.basename(resolved).startsWith(".native-zoom-")).toBe(true);
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

test("Installer search stays clickable at native Edge200% zoom with captions and all guide controls", async ({}, testInfo) => {
  test.skip(process.platform !== "win32" || testInfo.project.name !== "desktop", "Native Edge settings verification requires the Windows desktop project.");
  test.setTimeout(90_000);
  // Keep Chromium's owned profile path short enough for Windows cache files.
  const profileParent = fs.realpathSync(path.resolve(testInfo.project.testDir, "../../.."));
  const profile = fs.mkdtempSync(path.join(profileParent, ".native-zoom-"));
  const context = await chromium.launchPersistentContext(profile, { channel: "msedge", headless: false, viewport: null, deviceScaleFactor: undefined, reducedMotion: "reduce", args: ["--window-size=1440,1050", "--no-first-run"] })
    .catch(error => { removeOwnedProfile(profile, profileParent); throw error; });
  const mission = TRAINING_MISSIONS.find(item => item.key === "installer")!;
  const step = mission.steps[0];
  const mutations: string[] = [];
  const queries: string[] = [];
  let zoomChanged = false;
  const page = await context.newPage();
  const settings = await context.newPage();
  try {
    await page.route("**/api/**", async route => {
      const request = route.request(); const url = new URL(request.url());
      if (request.method() !== "GET") { mutations.push(url.pathname); return route.fulfill({ status: 405, json: { error: "No business writes in the layout fixture." } }); }
      let json: unknown = [];
      if (url.pathname === "/api/auth/session") json = { user: { id: "fictional-installer", name: "Fictional Installer Training Layout Verification", email: "installer@example.invalid", role: "installer", actualRole: "installer" }, csrfToken: "synthetic-only", workspaceScope: "training-layout" };
      else if (url.pathname === "/api/workspace-brand") json = { companyName: "Fictional training workspace" };
      else if (url.pathname === "/api/demo/training/status") json = {
        enabled: true, practice: { enabled: true, url: null }, lessons: [], missions: [mission], pageGuides: [], manifestVersion: "layout-test",
        preferences: { voiceEnabled: false, captionsEnabled: true, welcomeDismissed: true }, narration: { provider: "Unavailable" },
        runs: [{ id: "fictional-layout-run", userId: "fictional-installer", missionKey: "installer", manifestVersion: "layout-test", status: "active", currentStep: 0, voiceEnabled: false, checkpoints: [], startedAt: "2026-12-07T12:00:00Z", updatedAt: "2026-12-07T12:00:00Z" }],
      };
      else if (url.pathname === "/api/work-guides/jobs") { queries.push(url.searchParams.get("q") ?? ""); json = { jobs: [], hasMore: false, assignmentRequired: false }; }
      await route.fulfill({ json });
    });
    await page.goto(new URL("/work-guides", String(testInfo.project.use.baseURL ?? "http://127.0.0.1:8080")).href);
    const panel = page.getByRole("dialog", { name: step.title, exact: true });
    await expect(panel).toBeVisible();
    const metrics = () => page.evaluate(() => ({ dpr: devicePixelRatio, innerWidth, innerHeight, outerWidth, outerHeight, visualScale: visualViewport!.scale }));
    const before = await metrics();
    expect(before.innerHeight).toBeGreaterThan(600);
    expect(await panel.evaluate(element => parseFloat(getComputedStyle(element).maxHeight))).toBeCloseTo(before.innerHeight - 24, 0);
    await settings.goto("edge://settings/appearance");
    await settings.getByRole("button", { name: "Page zoom", exact: true }).click();
    await settings.getByLabel("Page zoom 100%", { exact: true }).click();
    await settings.getByText("200%", { exact: true }).click(); zoomChanged = true;
    await expect(settings.getByLabel("Page zoom 200%", { exact: true })).toBeVisible();
    await page.bringToFront(); await page.reload(); await expect(panel).toBeVisible();
    const after = await metrics();
    expect(after.dpr / before.dpr).toBeCloseTo(2, 2);
    expect(after.innerWidth / before.innerWidth).toBeCloseTo(0.5, 2);
    expect(after.innerHeight).toBeLessThanOrEqual(600);
    expect(after.outerWidth).toBe(before.outerWidth);
    expect(after.visualScale).toBe(1);
    await page.mouse.move(100, Math.min(300, after.innerHeight - 20));
    await page.mouse.wheel(0, 380);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const search = page.getByRole("button", { name: "Search jobs", exact: true });
    const pointer = () => search.evaluate(element => {
      const rect = element.getBoundingClientRect(); const x = rect.x + rect.width / 2; const y = rect.y + rect.height / 2;
      const top = document.elementFromPoint(x, y);
      return { x, y, top: rect.top, bottom: rect.bottom, receivesPointer: top === element || element.contains(top) };
    });
    await expect.poll(async () => (await pointer()).receivesPointer).toBe(true);
    const position = await pointer();
    const panelRect = await panel.boundingBox();
    expect(position.top).toBeGreaterThanOrEqual(0);
    expect(position.bottom).toBeLessThan(panelRect!.y);
    await page.getByRole("textbox", { name: "Find a job", exact: true }).fill("fictional-layout-search");
    // A raw pointer click must work; locator.click could conceal obstruction by scrolling.
    await page.mouse.click(position.x, position.y);
    await expect.poll(() => queries).toContain("fictional-layout-search");
    await expect(panel).toBeVisible();
    for (const text of [step.explanation, step.instruction]) {
      const caption = panel.getByText(text, { exact: true });
      await caption.scrollIntoViewIfNeeded(); await expect(caption).toBeInViewport();
    }
    for (const name of ["Turn on narration", "Pause", "Restart", "Skip", "Next", "Exit training"]) {
      const button = panel.getByRole("button", { name, exact: true });
      await button.focus(); await expect(button).toBeFocused(); await expect(button).toBeInViewport();
    }
    await expect(panel.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
    expect(mutations).toEqual([]);
    const evidencePath = testInfo.outputPath("native-zoom-and-pointer.json");
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
    fs.writeFileSync(evidencePath, JSON.stringify({ before, after, pointer: position, panel: panelRect, queries }, null, 2));
    await testInfo.attach("native-zoom-and-pointer", { path: evidencePath, contentType: "application/json" });
  } finally {
    try {
      if (zoomChanged) {
        await settings.bringToFront(); await settings.getByLabel("Page zoom 200%", { exact: true }).click();
        await settings.getByText("100%", { exact: true }).click();
        await expect(settings.getByLabel("Page zoom 100%", { exact: true })).toBeVisible();
      }
    } finally {
      await context.close();
      removeOwnedProfile(profile, profileParent);
    }
  }
});
