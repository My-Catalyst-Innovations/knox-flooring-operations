import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createTrainingAudioHandler } from "./training-audio-handler";
import { generateTutorialNarration } from "./tutorial-narration";

function fixture(generate: () => ReturnType<typeof generateTutorialNarration>) {
  const auditGenerated = vi.fn(async () => {}), auditFailed = vi.fn(async (_req: unknown, _stepId: string, _details: unknown) => {}), writeCache = vi.fn(async () => {}), warn = vi.fn();
  const app = express();
  app.use((req, _res, next) => {
    req.auth = { userId: "owner", email: "owner@example.invalid", name: "Synthetic Owner", role: "owner", actualRole: "owner", previewRole: null, csrfToken: "fixture" };
    req.log = { warn } as unknown as typeof req.log; next();
  });
  app.get("/audio/:stepId", createTrainingAudioHandler({
    manifestVersion: "failure-regression", findScript: id => id === "welcome" ? "Approved guide text." : undefined,
    getStatus: () => ({ provider: "OpenAI fallback", model: "gpt-4o-mini-tts", voice: "marin" }),
    env: () => ({}), generate, readCache: async () => undefined, writeCache, auditGenerated, auditFailed,
  }));
  return { app, auditGenerated, auditFailed, writeCache, warn };
}

describe("safe actionable narration failures", () => {
  it.each([401, 403])("distinguishes provider access rejection %s without exposing its response", async status => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { message: "PRIVATE-PROVIDER-BODY fixture-key-not-real" } }), { status }));
    const f = fixture(() => generateTutorialNarration("Approved guide text.", { fetchImpl: fetchImpl as typeof fetch, env: { TUTORIAL_TTS_PROVIDER: "openai", OPENAI_API_KEY: "fixture-key-not-real" } }));
    const response = await request(f.app).get("/audio/welcome").expect(503);
    expect(response.body.code).toBe("voice_access_denied");
    expect(response.body.error).toMatch(/access.*attention/i);
    expect(JSON.stringify([response.body, f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toMatch(/PRIVATE-PROVIDER-BODY|fixture-key-not-real|Approved guide text/);
    expect(f.auditFailed).toHaveBeenCalledTimes(1);
    expect(f.auditFailed.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "OpenAI", status, code: "voice_access_denied" })]));
    expect(f.auditGenerated).not.toHaveBeenCalled(); expect(f.writeCache).not.toHaveBeenCalled(); expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats arbitrary internal diagnostics as unknown rather than forwarding or parsing their message", async () => {
    const f = fixture(async () => { throw new Error("403 PRIVATE-DATABASE-URL fixture-key-not-real"); });
    const response = await request(f.app).get("/audio/welcome").expect(503);
    expect(response.body.code).toBe("voice_unavailable");
    expect(JSON.stringify([response.body, f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toMatch(/PRIVATE-DATABASE|fixture-key|403/);
    expect(f.auditGenerated).not.toHaveBeenCalled(); expect(f.writeCache).not.toHaveBeenCalled();
  });

  it("records one failure for coalesced requests and allows a later Replay to succeed", async () => {
    let fail = true;
    const generate = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 25)); if (fail) throw new Error("private diagnostic"); return { provider: "OpenAI" as const, model: "gpt-4o-mini-tts", voice: "marin", voiceId: "marin", outputFormat: "mp3", audio: Buffer.from("test audio"), contentType: "audio/mpeg" }; });
    const f = fixture(generate);
    await Promise.all(Array.from({ length: 3 }, () => request(f.app).get("/audio/welcome").expect(503)));
    expect(generate).toHaveBeenCalledTimes(1); expect(f.auditFailed).toHaveBeenCalledTimes(1); expect(f.writeCache).not.toHaveBeenCalled();
    fail = false;
    await request(f.app).get("/audio/welcome").expect(200);
    expect(generate).toHaveBeenCalledTimes(2); expect(f.auditGenerated).toHaveBeenCalledTimes(1); expect(f.writeCache).toHaveBeenCalledTimes(1);
  });
});
