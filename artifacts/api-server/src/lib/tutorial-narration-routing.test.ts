import { describe, expect, it, vi, beforeEach } from "vitest";

const adapter = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("./realtime-narration", async (original) => ({
  ...await original<typeof import("./realtime-narration")>(),
  generateRealtimeNarration: adapter.generate,
}));

import { REALTIME_NARRATION_MODEL, RealtimeNarrationError } from "./realtime-narration";
import { generateTutorialNarration, getTutorialNarrationStatus, narrationFailureMetadata } from "./tutorial-narration";

const text = "Review the approved guide text.";
const realtime = { audio: Buffer.from("synthetic WAV fixture"), contentType: "audio/wav", provider: "OpenAI" as const, model: REALTIME_NARRATION_MODEL, voice: "marin", voiceId: "marin", outputFormat: "wav" };

beforeEach(() => { adapter.generate.mockReset().mockResolvedValue(realtime); });

describe("explicit OpenAI narration transport selection", () => {
  it("preserves the existing Speech endpoint and MP3 identity unless Realtime is explicitly configured", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }));
    const env = { OPENAI_API_KEY: "synthetic-key", TUTORIAL_TTS_PROVIDER: "openai" };
    const result = await generateTutorialNarration(text, { env, fetchImpl: fetchImpl as typeof fetch });
    expect(result).toMatchObject({ model: "gpt-4o-mini-tts", voice: "marin", outputFormat: "mp3", contentType: "audio/mpeg" });
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.openai.com/v1/audio/speech");
    expect(adapter.generate).not.toHaveBeenCalled();
  });

  it("routes an explicitly configured Realtime model to the separate WAV adapter only", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("Speech transport must not be called"));
    const env = { OPENAI_API_KEY: "synthetic-key", TUTORIAL_TTS_PROVIDER: "openai", OPENAI_TTS_MODEL: REALTIME_NARRATION_MODEL, OPENAI_TTS_VOICE: "marin" };
    expect(getTutorialNarrationStatus(env)).toMatchObject({ provider: "OpenAI fallback", model: REALTIME_NARRATION_MODEL, voice: "marin" });
    const result = await generateTutorialNarration(text, { env, fetchImpl: fetchImpl as typeof fetch });
    expect(result).toEqual(realtime);
    expect(adapter.generate).toHaveBeenCalledExactlyOnceWith(text, { env });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves the primary ElevenLabs selection and uses the configured Realtime fallback without a Speech request", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ detail: { status: "payment_required" } }), { status: 402 }));
    const env = { OPENAI_API_KEY: "synthetic-key", ELEVENLABS_API_KEY: "synthetic-elevenlabs", ELEVENLABS_VOICE_ID: "selected-voice", OPENAI_TTS_MODEL: REALTIME_NARRATION_MODEL };
    const result = await generateTutorialNarration(text, { env, fetchImpl: fetchImpl as typeof fetch });
    expect(result).toMatchObject({ provider: "OpenAI", model: REALTIME_NARRATION_MODEL, outputFormat: "wav", fallbackStatus: 402 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toContain("api.elevenlabs.io");
    expect(adapter.generate).toHaveBeenCalledExactlyOnceWith(text, { env });
  });

  it("does not silently fall back to Speech when the approved Realtime adapter refuses access", async () => {
    const fetchImpl = vi.fn();
    const denied = new RealtimeNarrationError("scope_denied", 401);
    adapter.generate.mockRejectedValueOnce(denied);
    const env = { OPENAI_API_KEY: "synthetic-key", OPENAI_TTS_MODEL: REALTIME_NARRATION_MODEL };
    await expect(generateTutorialNarration(text, { env, fetchImpl: fetchImpl as typeof fetch })).rejects.toBe(denied);
    expect(narrationFailureMetadata(denied)).toEqual({ provider: "OpenAI", status: 401, code: "voice_scope_denied" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
