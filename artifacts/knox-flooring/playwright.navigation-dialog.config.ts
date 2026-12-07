import { defineConfig } from "@playwright/test";

// Native Page zoom must not inherit an emulated deviceScaleFactor. Individual
// responsive cases explicitly set320px; the native case owns a headed profile.
export default defineConfig({
  testDir: "./e2e",
  testMatch: "navigation-dialog-extended.spec.ts",
  timeout: 90_000,
  workers: 1,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:5197",
    channel: "msedge",
    trace: "retain-on-failure",
  },
  projects: [{ name: "desktop" }],
});
