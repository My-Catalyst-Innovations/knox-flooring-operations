import { expect, test } from "@playwright/test";

// Real browser controls/CSS with synthetic API responses. This is not a physical
// iPhone or deployed permission/data-persistence certification.
for (const width of [320, 390]) {
  test(`Installer training and field actions remain usable at ${width}px`, async ({ page }, testInfo) => {
    let dismissed = false;
    const writes: Array<{ path: string; body: any }> = [];
    const time: any[] = [];
    const requests: any[] = [];
    const guide = {
      job: { id: "assigned", jobNumber: "J-FIELD", customerName: "Fictional installation", status: "In Progress", address: "100 Test Way", city: "Knoxville", flooringType: "LVP", scopeOfWork: "Install approved living room flooring", rooms: [] },
      tasks: [{ id: "own-task", title: "Install living room", status: "Open", bookingId: "booking", startAt: "2026-12-07T14:00:00Z", endAt: "2026-12-07T18:00:00Z" }],
      bookings: [{ id: "booking", crewId: "crew", crewName: "Assigned crew", startAt: "2026-12-07T14:00:00Z", endAt: "2026-12-07T18:00:00Z" }],
      materials: [{ id: "material", name: "Fictional LVP", quantity: 30, unit: "box" }],
      installation: [], warehouse: null, orders: [], selectedOrderId: null, ownUpdates: [], checkedAt: "2026-12-07T14:00:00Z",
    };
    await page.route("**/api/**", async (route) => {
      const request = route.request(); const path = new URL(request.url()).pathname;
      if (request.method() !== "GET") {
        const body = request.postDataJSON(); writes.push({ path, body });
        if (path === "/api/demo/preferences") { dismissed = body.welcomeDismissed; await route.fulfill({ json: { welcomeDismissed: dismissed, voiceEnabled: false, captionsEnabled: true } }); return; }
        if (path === "/api/jobs/assigned/labor") time.push({ ...body, crew: "Assigned crew" });
        else if (path === "/api/tasks/own-task") guide.tasks[0].status = body.status;
        else if (path === "/api/jobs/assigned/completion-requests") requests.push({ id: "request", status: "Open" });
        else { await route.fulfill({ status: 405, json: { error: "Unsupported synthetic action" } }); return; }
        await route.fulfill({ json: body }); return;
      }
      const json = path === "/api/auth/session" ? { user: { id: "installer", name: "Fictional Installer", email: "fixture@example.invalid", role: "installer", actualRole: "installer" }, csrfToken: "fixture", workspaceScope: "layout" }
        : path === "/api/demo/training/status" ? { enabled: true, practice: { enabled: false, url: null }, missions: [], lessons: [{ key: "installer", name: "Installer Mission", role: "installer", minutes: 9, summary: "Record work and request review", steps: [{ id: "scope", title: "Review scope", explanation: "Read the work order first." }] }], pageGuides: [], runs: [], preferences: { welcomeDismissed: dismissed, captionsEnabled: true, voiceEnabled: false }, narration: { provider: "Unavailable" } }
        : path === "/api/work-guides/jobs" ? { jobs: [guide.job], hasMore: false, assignmentRequired: true }
        : path === "/api/work-guides/jobs/assigned" ? guide
        : path === "/api/jobs/assigned/labor" ? time
        : path === "/api/jobs/assigned/completion-requests" ? requests
        : path === "/api/workspace-brand" ? { companyName: "Fictional layout workspace" } : [];
      await route.fulfill({ json });
    });
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/work-guides?job=assigned");
    await page.getByRole("button", { name: "Not now" }).click();
    const launcher = page.getByRole("button", { name: "Training", exact: true });
    await launcher.click();
    await expect(page.getByRole("heading", { name: "Training Center" })).toBeVisible();
    await expect(page.getByText("Installer Mission", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(launcher).toBeFocused();
    await page.getByLabel("Performed crew hours").fill("3.5");
    await page.getByRole("button", { name: "Save labor", exact: true }).click();
    await expect(page.getByText("Labor entry saved.", { exact: true })).toBeVisible();
    expect(writes.find(({ path }) => path.endsWith("/labor"))?.body).toMatchObject({ bookingId: "booking", crewId: "crew", hours: 3.5 });
    await page.getByRole("button", { name: "Mark task Done" }).click();
    await expect(page.getByRole("button", { name: "Reopen task" })).toBeVisible();
    await page.getByLabel("Completion handoff summary").fill("Fictional work ready for review");
    for (const box of await page.getByRole("checkbox").all()) await box.check();
    await page.getByRole("button", { name: "Request completion", exact: true }).click();
    await expect(page.getByText("Completion requested — awaiting office review.", { exact: true })).toBeVisible();
    expect(writes.some(({ path }) => path.includes("transition"))).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("heading", { name: "Record your work" }).scrollIntoViewIfNeeded();
    await testInfo.attach("Installer field layout", { body: await page.screenshot(), contentType: "image/png" });
    await testInfo.attach("Synthetic action evidence", { body: JSON.stringify({ width, writes, boundary: "Browser layout/interaction only; synthetic HTTP responses, not physical iPhone or backend acceptance" }, null, 2), contentType: "application/json" });
  });
}
