import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  provider: "OpenAI fallback" as "OpenAI fallback" | "ElevenLabs" | "Unavailable",
  model: "test-model",
  generateAudio: vi.fn(),
}));
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ DEMO_MODE: "false", QUICKBOOKS_ENVIRONMENT: "sandbox" }) }));
vi.mock("@workspace/db", () => ({
  quickbooksConnectionsTable: {},
  db: { select: () => ({ from: () => ({ limit: async () => [] }) }) },
}));
vi.mock("../lib/openai", () => ({
  hasOpenAI: () => true,
  getOpenAIModel: () => "configured-test-model",
  getOpenAIUsageToday: async () => ({ successfulRequests: 7, limit: 100, inputTokens: 20, outputTokens: 10, remaining: 93 }),
}));
vi.mock("../lib/tutorial-narration", () => ({
  getTutorialNarrationStatus: () => ({ provider: fixture.provider, voice: "test-voice", model: fixture.model }),
  openAINarrationCacheIdentity: (model: string) => model === "gpt-realtime-2.1-mini" ? "openai-realtime-pcm24k-mono16-script-v1" : "",
  generateTutorialNarration: fixture.generateAudio,
}));
vi.mock("../lib/outlook-calendar", () => ({ outlookCalendarStatus: async () => ({ status: "disconnected", configured: false, pending: [] }) }));
vi.mock("../lib/comms", () => ({
  availableCommunicationProviders: () => ({ email: false }),
  emailDeliveryCapability: () => ({ mode: "capture" }),
  smsDeliveryCapability: () => ({ mode: "capture", provider: null, detail: "Device sharing is available." }),
}));

import router from "./integration-health";
const app = express().use(router);
beforeEach(() => { fixture.provider = "OpenAI fallback"; fixture.model = "test-model"; vi.clearAllMocks(); });

describe("truthful narration readiness", () => {
  it.each(["OpenAI fallback", "ElevenLabs"] as const)("reports %s configuration without claiming successful playback", async provider => {
    fixture.provider = provider;
    const { body } = await request(app).get("/integrations/health").expect(200);
    const voice = body.integrations.find((item: { key: string }) => item.key === "tutorial_voice");
    expect(voice.status).toBe("Configured");
    expect(voice.detail).toMatch(/configured/i);
    expect(voice.detail).toMatch(/play.*guide.*check|play.*guide.*verify/i);
    expect(fixture.generateAudio).not.toHaveBeenCalled();
  });

  it("keeps an absent narration provider disconnected even when Responses requests have succeeded", async () => {
    fixture.provider = "Unavailable";
    const { body } = await request(app).get("/integrations/health").expect(200);
    expect(body.integrations.find((item: { key: string }) => item.key === "tutorial_voice").status).toBe("Disconnected");
    expect(fixture.generateAudio).not.toHaveBeenCalled();
  });

  it("identifies an explicitly configured Realtime narrator without claiming it has played successfully", async () => {
    fixture.model = "gpt-realtime-2.1-mini";
    const { body } = await request(app).get("/integrations/health").expect(200);
    const voice = body.integrations.find((item: { key: string }) => item.key === "tutorial_voice");
    expect(voice.status).toBe("Configured");
    expect(voice.detail).toContain("OpenAI Realtime backup narrator configured");
    expect(fixture.generateAudio).not.toHaveBeenCalled();
  });
});
