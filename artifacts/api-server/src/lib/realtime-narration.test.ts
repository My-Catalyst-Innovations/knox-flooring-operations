import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { generateRealtimeNarration, REALTIME_NARRATION_CACHE_VERSION, REALTIME_NARRATION_MODEL, REALTIME_NARRATION_VOICE,
  type RealtimeNarrationSocket, type RealtimeSocketFactory } from "./realtime-narration";

const FIXTURE_KEY = "SYNTHETIC-TRN04-ONLY-NOT-A-REAL-KEY";
const env = { OPENAI_API_KEY: FIXTURE_KEY, OPENAI_TTS_MODEL: REALTIME_NARRATION_MODEL, OPENAI_TTS_VOICE: REALTIME_NARRATION_VOICE };
const SCRIPT = "Use the dashboard to decide what's next.";
const TRANSCRIPT = "Use the Dashboard, to decide what’s next!";
const RESPONSE_ID = "resp_synthetic";
const ITEM_ID = "item_synthetic";
const SESSION_ID = "sess_synthetic";
const PCM = Buffer.alloc(24_000, 1);
const audio = { output: { voice: REALTIME_NARRATION_VOICE, format: { type: "audio/pcm", rate: 24_000 } } };
const updated = { type: "realtime", model: REALTIME_NARRATION_MODEL, id: SESSION_ID, output_modalities: ["audio"],
  tools: [], tool_choice: "none", audio: { ...audio, input: { turn_detection: null } } };

class FixtureSocket implements RealtimeNarrationSocket {
  readyState = 0;
  url: string;
  closeCount = 0;
  sent: Record<string, unknown>[] = [];
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: (event: unknown) => void) {
    const values = this.listeners.get(type) ?? new Set();
    values.add(listener);
    this.listeners.set(type, values);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) { this.listeners.get(type)?.delete(listener); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closeCount++; this.readyState = 3; this.emit("close", {}); }
  emit(type: string, value: unknown) { for (const listener of this.listeners.get(type) ?? []) listener(value); }
  open() { this.readyState = 1; this.emit("open", {}); }
  server(value: unknown) { this.emit("message", { data: JSON.stringify(value) }); }
  listenerCount() { return Array.from(this.listeners.values()).reduce((count, listeners) => count + listeners.size, 0); }
}

function fixture(timeoutMs = 1000) {
  const socket = new FixtureSocket(`wss://api.openai.com/v1/realtime?model=${REALTIME_NARRATION_MODEL}`);
  const factory = vi.fn<RealtimeSocketFactory>(() => socket);
  const result = generateRealtimeNarration(SCRIPT, { env, socketFactory: factory, timeoutMs });
  return { socket, factory, result };
}

function begin(socket: FixtureSocket) {
  socket.open();
  socket.server({ type: "session.created", session: { type: "realtime", model: REALTIME_NARRATION_MODEL, id: SESSION_ID } });
  socket.server({ type: "session.updated", session: updated });
  socket.server({ type: "response.created", response: { id: RESPONSE_ID, status: "in_progress" } });
  socket.server({ type: "response.output_item.added", response_id: RESPONSE_ID, output_index: 0, item: { id: ITEM_ID, role: "assistant", type: "message" } });
  part(socket, "response.content_part.added", { part: { type: "audio" } });
}

function part(socket: FixtureSocket, type: string, value: Record<string, unknown> = {}) {
  socket.server({ type, response_id: RESPONSE_ID, item_id: ITEM_ID, output_index: 0, content_index: 0, ...value });
}

function media(socket: FixtureSocket, bytes = PCM, transcript = TRANSCRIPT) {
  part(socket, "response.output_audio.delta", { delta: bytes.subarray(0, 7317).toString("base64") });
  part(socket, "response.output_audio.delta", { delta: bytes.subarray(7317).toString("base64") });
  part(socket, "response.output_audio.done");
  part(socket, "response.output_audio_transcript.delta", { delta: "Use the dashboard" });
  part(socket, "response.output_audio_transcript.done", { transcript });
}

function done(socket: FixtureSocket, overrides: Record<string, unknown> = {}, transcript = TRANSCRIPT) {
  socket.server({ type: "response.done", response: { id: RESPONSE_ID, status: "completed", conversation_id: null, output_modalities: ["audio"], audio,
    output: [{ id: ITEM_ID, type: "message", role: "assistant", status: "completed", content: [{ type: "output_audio", transcript }] }], ...overrides } });
}

describe("bounded OpenAI Realtime training narration", () => {
  it("uses one fixed authenticated session and one text-only response, then wraps exact PCM as WAV", async () => {
    const { socket, factory, result } = fixture();
    begin(socket);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith(`wss://api.openai.com/v1/realtime?model=${REALTIME_NARRATION_MODEL}`, { headers: { Authorization: `Bearer ${FIXTURE_KEY}` } });
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent[0]).toMatchObject({ type: "session.update", session: { type: "realtime", tools: [], tool_choice: "none", output_modalities: ["audio"], audio: { ...audio, input: { turn_detection: null } } } });
    expect(socket.sent[1]).toMatchObject({ type: "response.create", response: { conversation: "none", output_modalities: ["audio"], audio, tools: [], tool_choice: "none",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: SCRIPT }] }] } });
    expect(JSON.stringify(socket.sent)).not.toContain(FIXTURE_KEY);
    media(socket);
    part(socket, "response.content_part.done", { part: { type: "output_audio", transcript: TRANSCRIPT } });
    socket.server({ type: "response.output_item.done", response_id: RESPONSE_ID, output_index: 0, item: { id: ITEM_ID, role: "assistant", type: "message", status: "completed" } });
    done(socket);
    const value = await result;
    expect(value).toMatchObject({ provider: "OpenAI", model: REALTIME_NARRATION_MODEL, voice: "marin", voiceId: "marin", contentType: "audio/wav", outputFormat: "wav" });
    expect(REALTIME_NARRATION_CACHE_VERSION).toBe("openai-realtime-pcm24k-mono16-script-v1");
    expect(value.audio.subarray(0, 4).toString()).toBe("RIFF");
    expect(value.audio.readUInt32LE(4)).toBe(36 + PCM.length);
    expect(value.audio.subarray(8, 16).toString()).toBe("WAVEfmt ");
    expect(value.audio.readUInt16LE(20)).toBe(1);
    expect(value.audio.readUInt16LE(22)).toBe(1);
    expect(value.audio.readUInt32LE(24)).toBe(24_000);
    expect(value.audio.readUInt32LE(28)).toBe(48_000);
    expect(value.audio.readUInt16LE(32)).toBe(2);
    expect(value.audio.readUInt16LE(34)).toBe(16);
    expect(value.audio.subarray(36, 40).toString()).toBe("data");
    expect(value.audio.readUInt32LE(40)).toBe(PCM.length);
    expect(value.audio.subarray(44)).toEqual(PCM);
    expect(socket.closeCount).toBe(1);
    expect(socket.listenerCount()).toBe(0);
    done(socket); // No late reply can publish another audio result.
    expect(socket.sent).toHaveLength(2);
    expect(socket.closeCount).toBe(1);
  });

  it.each([
    ["streamed paraphrase", "Welcome, let's look at what's next."],
    ["extra words", `${SCRIPT} Thank you!`],
    ["missing words", "Use the dashboard."],
  ])("rejects %s even when PCM arrived", async (_label, wrong) => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(socket); media(socket, PCM, wrong); done(socket);
    await rejected;
    expect(socket.closeCount).toBe(1);
  });

  it("rejects mismatch in the final completed reply despite an earlier exact transcript", async () => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(socket); media(socket); done(socket, {}, "A different final script.");
    await rejected;
    expect(socket.closeCount).toBe(1);
  });

  it("allows optional metadata omissions in documented events while still confirming exact voice and PCM", async () => {
    const { socket, result } = fixture();
    socket.open();
    socket.server({ type: "session.created", session: { type: "realtime", id: SESSION_ID } });
    socket.server({ type: "session.updated", session: { type: "realtime", id: SESSION_ID, audio: { output: { voice: "marin" } } } });
    socket.server({ type: "response.created", response: { id: RESPONSE_ID, audio: { output: { format: { type: "audio/pcm" } } } } });
    part(socket, "response.content_part.added", { part: { type: "audio" } });
    media(socket);
    done(socket, { conversation_id: undefined, audio: undefined, output_modalities: undefined });
    expect((await result).audio.subarray(44)).toEqual(PCM);
    expect(socket.closeCount).toBe(1);
  });

  it("refuses a different reported model and never sends the script", async () => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "request_rejected" });
    socket.open();
    socket.server({ type: "session.created", session: { type: "realtime", model: "gpt-realtime-2.1", id: SESSION_ID } });
    await rejected;
    expect(socket.sent).toHaveLength(0);
  });

  it.each(["failed", "incomplete", "cancelled"])("rejects a %s response even after both media completion events", async status => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "request_rejected" });
    begin(socket); media(socket); done(socket, { status });
    await rejected;
    expect(socket.closeCount).toBe(1);
  });

  it.each([
    { response_id: "resp_wrong" }, { item_id: "item_other" }, { output_index: 1 }, { content_index: 1 }, { delta: "not-base64!" },
  ])("rejects misplaced or invalid audio delta %j", async override => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(socket); part(socket, "response.output_audio.delta", { delta: PCM.toString("base64"), ...override });
    await rejected;
    expect(socket.closeCount).toBe(1);
  });

  it("rejects over-duration output and oversized events rather than retaining them", async () => {
    const duration = fixture();
    const violation = expect(duration.result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(duration.socket);
    const chunk = Buffer.alloc(120_000, 2).toString("base64");
    for (let i = 0; i < 25; i++) part(duration.socket, "response.output_audio.delta", { delta: chunk });
    await violation;
    expect(duration.socket.closeCount).toBe(1);
    const event = fixture();
    const oversized = expect(event.result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(event.socket); part(event.socket, "response.output_audio.delta", { delta: "A".repeat(262_144) });
    await oversized;
    expect(event.socket.closeCount).toBe(1);
  });

  it.each([Buffer.alloc(24_000), Buffer.alloc(24_001, 1), Buffer.alloc(8_000, 1)])("rejects silent, misaligned or implausibly short PCM", async bytes => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(socket); media(socket, bytes); done(socket);
    await rejected;
    expect(socket.closeCount).toBe(1);
  });

  it("requires a complete matching response, exact voice and no conversation or extra response", async () => {
    const missing = fixture();
    const missingAudioDone = expect(missing.result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(missing.socket);
    part(missing.socket, "response.output_audio.delta", { delta: PCM.toString("base64") });
    part(missing.socket, "response.output_audio_transcript.done", { transcript: TRANSCRIPT });
    done(missing.socket);
    await missingAudioDone;
    const wrongVoice = fixture();
    const wrong = expect(wrongVoice.result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(wrongVoice.socket); media(wrongVoice.socket);
    done(wrongVoice.socket, { audio: { output: { ...audio.output, voice: "alloy" } } });
    await wrong;
    const conversation = fixture();
    const stored = expect(conversation.result).rejects.toMatchObject({ kind: "audio_invalid" });
    begin(conversation.socket); media(conversation.socket); done(conversation.socket, { conversation_id: "conv_unexpected" });
    await stored;
    const duplicate = fixture();
    const twice = expect(duplicate.result).rejects.toMatchObject({ kind: "request_rejected" });
    begin(duplicate.socket);
    duplicate.socket.server({ type: "response.created", response: { id: "another_response", status: "in_progress" } });
    await twice;
    expect(duplicate.socket.sent).toHaveLength(2);
  });

  it.each(["response.function_call_arguments.delta", "response.output_text.delta", "input_audio_buffer.speech_started"])("does not accept unexpected %s events", async type => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "request_rejected" });
    begin(socket); part(socket, type, { delta: "ignored" });
    await rejected;
    expect(socket.sent).toHaveLength(2);
    expect(socket.closeCount).toBe(1);
  });

  it("does not send the registered script before the server confirms the restricted session", async () => {
    const { socket, result } = fixture();
    const rejected = expect(result).rejects.toMatchObject({ kind: "request_rejected" });
    socket.open();
    socket.server({ type: "session.created", session: { type: "realtime", model: REALTIME_NARRATION_MODEL, id: SESSION_ID } });
    socket.server({ type: "session.updated", session: { ...updated, tools: [{ name: "unexpected" }] } });
    await rejected;
    expect(socket.sent).toHaveLength(1);
    expect(JSON.stringify(socket.sent)).not.toContain(SCRIPT);
    expect(socket.closeCount).toBe(1);
  });

  it.each([
    ["insufficient_permissions", 403, "scope_denied"], ["invalid_api_key", 401, "access_denied"], ["rate_limit_exceeded", 429, "busy"],
    ["server_error", 503, "unavailable"], ["unknown_private_code", 400, "request_rejected"],
  ])("keeps provider error %s fixed and private", async (code, status, kind) => {
    const { socket, result } = fixture();
    const rejected = result.catch(error => error as Error);
    socket.open(); socket.server({ type: "error", error: { code, status, message: `Untrusted provider details ${FIXTURE_KEY}` } });
    const error = await rejected;
    expect(error).toMatchObject({ kind, status });
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error)).not.toContain(FIXTURE_KEY);
    expect((error as Error).message).not.toContain("Untrusted");
    expect(socket.closeCount).toBe(1);
  });

  it("does not connect for a different model, voice, blank script or malformed key", async () => {
    const factory = vi.fn<RealtimeSocketFactory>();
    for (const configured of [{ ...env, OPENAI_TTS_MODEL: "gpt-4o-mini-tts" }, { ...env, OPENAI_TTS_VOICE: "alloy" }, { ...env, OPENAI_API_KEY: "" }])
      await expect(generateRealtimeNarration(SCRIPT, { env: configured, socketFactory: factory })).rejects.toBeInstanceOf(Error);
    await expect(generateRealtimeNarration(" ", { env, socketFactory: factory })).rejects.toMatchObject({ kind: "request_rejected" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("closes and removes listeners on deadline or premature disconnection", async () => {
    const timeout = fixture(10);
    await expect(timeout.result).rejects.toMatchObject({ kind: "timeout" });
    expect(timeout.socket.closeCount).toBe(1);
    expect(timeout.socket.listenerCount()).toBe(0);
    const failure = fixture();
    const rejected = expect(failure.result).rejects.toMatchObject({ kind: "connection_failed" });
    failure.socket.open(); failure.socket.emit("error", { error: new Error(`private ${FIXTURE_KEY}`) });
    await rejected;
    expect(failure.socket.closeCount).toBe(1);
    expect(failure.socket.listenerCount()).toBe(0);
  });

  it("uses the built-in Node WebSocket handshake header and rejects a redirect on loopback", async () => {
    // No live provider call. Exercise the runtime's same server-specific header
    // extension, and verify that an HTTP redirect cannot send it elsewhere.
    const server = createServer();
    const connections = new Set<Socket>();
    server.on("connection", socket => { connections.add(socket); socket.once("close", () => connections.delete(socket)); });
    const paths: string[] = [];
    let exactHeader = false;
    server.on("upgrade", (request, socket) => {
      paths.push(request.url ?? "");
      exactHeader = exactHeader || request.headers.authorization === `Bearer ${FIXTURE_KEY}`;
      if (request.url === "/redirect") {
        const address = server.address();
        if (address && typeof address !== "string") socket.end(`HTTP/1.1 302 Found\r\nLocation: ws://127.0.0.1:${address.port}/elsewhere\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      const accept = createHash("sha1").update(String(request.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.end();
    });
    const Socket = globalThis.WebSocket as unknown as new (address: string, options: { headers: { Authorization: string } }) => RealtimeNarrationSocket;
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Fixture listener unavailable");
    const connect = (pathname: string) => new Promise<boolean>((resolve, reject) => {
      const socket = new Socket(`ws://127.0.0.1:${address.port}${pathname}`, { headers: { Authorization: `Bearer ${FIXTURE_KEY}` } });
      const timer = setTimeout(() => { socket.close(); reject(Error("Fixture handshake timeout")); }, 2000);
      socket.addEventListener("open", () => { clearTimeout(timer); socket.close(); resolve(true); });
      socket.addEventListener("error", () => { clearTimeout(timer); socket.close(); resolve(false); });
    });
    try {
      expect(await connect("/allowed")).toBe(true);
      expect(exactHeader).toBe(true);
      expect(await connect("/redirect")).toBe(false);
      expect(paths).toEqual(["/allowed", "/redirect"]);
    } finally {
      for (const socket of connections) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
