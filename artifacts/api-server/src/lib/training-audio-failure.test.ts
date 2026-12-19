import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createTrainingAudioHandler, type CachedTrainingAudio } from "./training-audio-handler";
import { generateTutorialNarration } from "./tutorial-narration";

function fixture(generate: () => ReturnType<typeof generateTutorialNarration>) {
  const auditGenerated = vi.fn(async () => {}), auditFailed = vi.fn(async (_req: unknown, _stepId: string, _details: unknown) => {}), writeCache = vi.fn(async () => {}), warn = vi.fn();
  const readCache = vi.fn<() => Promise<CachedTrainingAudio | undefined>>(async () => undefined);
  const app = express();
  app.use((req, _res, next) => {
    req.auth = { userId: "owner", email: "owner@example.invalid", name: "Synthetic Owner", role: "owner", actualRole: "owner", previewRole: null, csrfToken: "fixture" };
    req.log = { warn } as unknown as typeof req.log; next();
  });
  app.get("/audio/:stepId", createTrainingAudioHandler({
    manifestVersion: "failure-regression", findScript: id => id === "welcome" ? "Approved guide text." : undefined,
    getStatus: () => ({ provider: "OpenAI fallback", model: "gpt-4o-mini-tts", voice: "marin" }),
    env: () => ({}), generate, readCache, writeCache, auditGenerated, auditFailed,
  }));
  return { app, auditGenerated, auditFailed, readCache, writeCache, warn };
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

  it("distinguishes a fixed provider permission code from generic credential rejection without exposing the provider message", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { code: "insufficient_permissions", message: "PRIVATE-PROVIDER-BODY" } }), { status: 401 }));
    const f = fixture(() => generateTutorialNarration("Approved guide text.", { fetchImpl: fetchImpl as typeof fetch, env: { OPENAI_API_KEY: "fixture-key-not-real" } }));
    const response = await request(f.app).get("/audio/welcome").expect(503);
    expect(response.body.code).toBe("voice_scope_denied");
    expect(response.body.error).toMatch(/key needs narration permission/i);
    expect(f.auditFailed.mock.calls[0][2]).toMatchObject({ provider: "OpenAI", status: 401, code: "voice_scope_denied" });
    expect(JSON.stringify([response.body, f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toContain("PRIVATE-PROVIDER-BODY");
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

  it.each([[429, "voice_busy"], [500, "voice_unavailable"]] as const)("classifies provider response %s as %s without forwarding private metadata", async (status, code) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { code: "PRIVATE_PROVIDER_CODE", message: "PRIVATE-PROVIDER-BODY" } }), { status }));
    const f = fixture(() => generateTutorialNarration("Approved guide text.", { fetchImpl: fetchImpl as typeof fetch, env: { OPENAI_API_KEY: "fixture-key-not-real" } }));
    const response = await request(f.app).get("/audio/welcome").expect(503);
    expect(response.body.code).toBe(code);
    expect(JSON.stringify([response.body, f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toMatch(/PRIVATE_PROVIDER_CODE|PRIVATE-PROVIDER-BODY/);
    expect(f.auditGenerated).not.toHaveBeenCalled(); expect(f.writeCache).not.toHaveBeenCalled();
  });

  it.each([[new TypeError("PRIVATE-NETWORK-ADDRESS"), "voice_connection_failed"], [Object.assign(new Error("PRIVATE-NETWORK-ADDRESS"), { name: "TimeoutError" }), "voice_timeout"]] as const)("classifies a provider transport failure without forwarding private diagnostics (%s)", async (error, code) => {
    const fetchImpl = vi.fn().mockRejectedValue(error);
    const f = fixture(() => generateTutorialNarration("Approved guide text.", { fetchImpl: fetchImpl as typeof fetch, env: { OPENAI_API_KEY: "fixture-key-not-real" } }));
    const response = await request(f.app).get("/audio/welcome").expect(503);
    expect(response.body.code).toBe(code);
    expect(f.auditFailed.mock.calls[0][2]).toMatchObject({ provider: "OpenAI", code });
    expect(JSON.stringify([response.body, f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toContain("PRIVATE-NETWORK-ADDRESS");
    expect(f.writeCache).not.toHaveBeenCalled(); expect(f.auditGenerated).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", () => new Response(new Uint8Array(), { headers: { "content-type": "audio/mpeg" } })],
    ["JSON MIME", () => new Response(JSON.stringify({ error: "PRIVATE-RESPONSE" }), { headers: { "content-type": "application/json" } })],
    ["mislabelled JSON", () => new Response(JSON.stringify({ error: "PRIVATE-RESPONSE" }), { headers: { "content-type": "audio/mpeg" } })],
    ["truncated JSON", () => new Response('{"error":"PRIVATE-RESPONSE', { headers: { "content-type": "audio/mpeg" } })],
    ["mislabelled HTML", () => new Response("<!DOCTYPE html><html>PRIVATE-RESPONSE</html>", { headers: { "content-type": "audio/mpeg" } })],
  ] as const)("does not store or audit a successful generation for %s and recovers on Replay", async (_label, malformed) => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(malformed()).mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }));
    const f = fixture(() => generateTutorialNarration("Approved guide text.", { fetchImpl: fetchImpl as typeof fetch, env: { OPENAI_API_KEY: "fixture-key-not-real" } }));
    const first = await request(f.app).get("/audio/welcome").expect(503);
    expect(first.body.code).toBe("voice_audio_invalid");
    expect(f.auditGenerated).not.toHaveBeenCalled(); expect(f.writeCache).not.toHaveBeenCalled();
    expect(JSON.stringify([first.body, f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toContain("PRIVATE-RESPONSE");
    await request(f.app).get("/audio/welcome").expect(200);
    expect(f.auditFailed).toHaveBeenCalledTimes(1); expect(f.auditGenerated).toHaveBeenCalledTimes(1); expect(f.writeCache).toHaveBeenCalledTimes(1);
  });

  it("distinguishes cache and generation-audit failures and leaves a failed audit uncached", async () => {
    const audio = { provider: "OpenAI" as const, model: "gpt-4o-mini-tts", voice: "marin", voiceId: "marin", outputFormat: "mp3", audio: Buffer.from("synthetic audio"), contentType: "audio/mpeg" };
    const generate = vi.fn(async () => audio);
    const f = fixture(generate);
    f.readCache.mockRejectedValueOnce(new Error("PRIVATE STORAGE"));
    expect((await request(f.app).get("/audio/welcome").expect(503)).body.code).toBe("voice_cache_unavailable");
    expect(generate).not.toHaveBeenCalled();
    f.auditGenerated.mockRejectedValueOnce(new Error("PRIVATE AUDIT"));
    expect((await request(f.app).get("/audio/welcome").expect(503)).body.code).toBe("voice_audit_unavailable");
    expect(f.writeCache).not.toHaveBeenCalled();
    await request(f.app).get("/audio/welcome").expect(200);
    expect(f.writeCache).toHaveBeenCalledTimes(1);
    expect(f.auditFailed).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([f.warn.mock.calls, f.auditFailed.mock.calls.map(call => call[2])])).not.toMatch(/PRIVATE STORAGE|PRIVATE AUDIT/);
  });
});
