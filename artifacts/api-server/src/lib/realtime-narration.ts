import type { TutorialNarrationResult } from "./tutorial-narration";

export const REALTIME_NARRATION_MODEL = "gpt-realtime-2.1-mini";
export const REALTIME_NARRATION_VOICE = "marin";
export const REALTIME_NARRATION_CACHE_VERSION = "openai-realtime-pcm24k-mono16-script-v1";

const ENDPOINT = `wss://api.openai.com/v1/realtime?model=${REALTIME_NARRATION_MODEL}`;
const INSTRUCTIONS = "Read the supplied training script aloud exactly as written, without adding, omitting, or paraphrasing words. Speak like a warm, upbeat young male teacher, with patient, natural, confident phrasing and a relaxed pace. Speak only the script.";
const SAMPLE_RATE = 24_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const MAX_AUDIO_BYTES = 60 * BYTES_PER_SECOND;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_EVENTS = 4096;
const MAX_TOTAL_EVENT_BYTES = 6 * 1024 * 1024;

export type RealtimeNarrationErrorKind =
  | "access_denied" | "scope_denied" | "busy" | "request_rejected"
  | "timeout" | "connection_failed" | "audio_invalid" | "unavailable";

export class RealtimeNarrationError extends Error {
  constructor(readonly kind: RealtimeNarrationErrorKind, readonly status?: number) {
    super(`Realtime narration failed (${kind})`);
    this.name = "RealtimeNarrationError";
  }
}

type SocketEvent = "open" | "message" | "error" | "close";
type SocketListener = (event: unknown) => void;
export type RealtimeNarrationSocket = {
  readonly readyState: number;
  readonly url: string;
  addEventListener(type: SocketEvent, listener: SocketListener): void;
  removeEventListener(type: SocketEvent, listener: SocketListener): void;
  send(data: string): void;
  close(code?: number): void;
};

export type RealtimeSocketFactory = (url: string, options: { headers: { Authorization: string } }) => RealtimeNarrationSocket;

type JsonObject = Record<string, unknown>;
const asObject = (value: unknown): JsonObject => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const one = (value: unknown): unknown => Array.isArray(value) && value.length === 1 ? value[0] : undefined;
const audioModalityAllowed = (value: unknown) => value === undefined || one(value) === "audio";
const modelAllowed = (value: unknown) => value === undefined || value === REALTIME_NARRATION_MODEL;
const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

function readAudioConfiguration(value: unknown) {
  const output = asObject(asObject(value).output);
  const format = asObject(output.format);
  return {
    allowed: (output.voice === undefined || output.voice === REALTIME_NARRATION_VOICE) &&
      (format.type === undefined || format.type === "audio/pcm") && (format.rate === undefined || format.rate === SAMPLE_RATE),
    voiceConfirmed: output.voice === REALTIME_NARRATION_VOICE,
    // The API documents that audio/pcm has only one supported sample rate.
    pcmConfirmed: format.type === "audio/pcm" || format.rate === SAMPLE_RATE,
  };
}

function normalizeTranscript(text: string) {
  return (text.normalize("NFKC").toLowerCase().replace(/[’‘]/g, "'").match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? []).join(" ");
}

function providerFailure(value: unknown): RealtimeNarrationError {
  const error = asObject(value);
  const code = error.code;
  const type = error.type;
  const status = typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : undefined;
  if (code === "insufficient_permissions" || code === "insufficient_scope" || code === "missing_scope") return new RealtimeNarrationError("scope_denied", status);
  if (status === 401 || status === 403 || code === "invalid_api_key" || code === "permission_denied" || code === "authentication_error" || type === "authentication_error")
    return new RealtimeNarrationError("access_denied", status);
  if (status === 429 || code === "rate_limit_exceeded" || code === "insufficient_quota") return new RealtimeNarrationError("busy", status);
  if ((status !== undefined && status >= 500) || type === "server_error" || code === "server_error") return new RealtimeNarrationError("unavailable", status);
  return new RealtimeNarrationError("request_rejected", status);
}

function nativeSocketFactory(url: string, options: { headers: { Authorization: string } }): RealtimeNarrationSocket {
  const proxyEnabled = process.env.NODE_USE_ENV_PROXY !== undefined && process.env.NODE_USE_ENV_PROXY !== "0";
  const proxyFlag = process.execArgv.some(value => value.startsWith("--use-env-proxy")) || /(?:^|\s)--use-env-proxy(?:\s|=|$)/.test(process.env.NODE_OPTIONS ?? "");
  const tls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (url !== ENDPOINT || proxyEnabled || proxyFlag || (tls !== undefined && tls !== "1") || typeof globalThis.WebSocket !== "function")
    throw new RealtimeNarrationError("connection_failed");
  // Node's server WebSocket (bundled undici) accepts explicit handshake headers.
  // Its WebSocket handshake rejects redirects. No key is placed in a URL or
  // transmitted to the browser. The transport uses Node's verified TLS defaults.
  const Socket = globalThis.WebSocket as unknown as new (target: string, init: typeof options) => RealtimeNarrationSocket;
  return new Socket(url, options);
}

function outputAudio() {
  return { output: { voice: REALTIME_NARRATION_VOICE, format: { type: "audio/pcm", rate: SAMPLE_RATE } } };
}

function wave(chunks: Buffer[], audioBytes: number) {
  if (audioBytes < BYTES_PER_SECOND / 4 || audioBytes > MAX_AUDIO_BYTES || audioBytes % 2 !== 0 || !chunks.some(chunk => chunk.some(byte => byte !== 0)))
    throw new RealtimeNarrationError("audio_invalid");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + audioBytes, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(audioBytes, 40);
  return Buffer.concat([header, ...chunks], header.length + audioBytes);
}

export async function generateRealtimeNarration(
  text: string,
  options: { env: Readonly<NodeJS.ProcessEnv>; socketFactory?: RealtimeSocketFactory; timeoutMs?: number },
): Promise<TutorialNarrationResult> {
  const apiKey = options.env.OPENAI_API_KEY?.trim() ?? "";
  const model = options.env.OPENAI_TTS_MODEL?.trim();
  const voice = options.env.OPENAI_TTS_VOICE?.trim() || REALTIME_NARRATION_VOICE;
  const deadline = options.timeoutMs ?? 30_000;
  const normalizedScript = normalizeTranscript(text);
  if (!/^[\x21-\x7e]{20,16384}$/.test(apiKey)) throw new RealtimeNarrationError("access_denied");
  if (model !== REALTIME_NARRATION_MODEL || voice !== REALTIME_NARRATION_VOICE || !normalizedScript || text.length > 2048 ||
      !Number.isInteger(deadline) || deadline < 1 || deadline > 60_000) throw new RealtimeNarrationError("request_rejected");

  return await new Promise<TutorialNarrationResult>((resolve, reject) => {
    let socket: RealtimeNarrationSocket;
    try {
      socket = (options.socketFactory ?? nativeSocketFactory)(ENDPOINT, { headers: { Authorization: `Bearer ${apiKey}` } });
    } catch (error) {
      reject(error instanceof RealtimeNarrationError ? error : new RealtimeNarrationError("connection_failed"));
      return;
    }

    let settled = false;
    let phase: "connecting" | "session" | "updating" | "requested" | "responding" = "connecting";
    let sessionId: string | undefined, responseId: string | undefined, itemId: string | undefined;
    let voiceConfirmed = false, pcmConfirmed = false;
    let events = 0, totalEventBytes = 0, audioBytes = 0;
    const chunks: Buffer[] = [];
    let audioDone = false, transcriptDone: string | undefined;
    const timer = setTimeout(() => fail("timeout"), deadline);

    function finish(error?: RealtimeNarrationError, result?: TutorialNarrationResult) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      try {
        if (socket.readyState < 2) socket.close(1000);
      } catch {
        reject(error ?? new RealtimeNarrationError("connection_failed"));
        return;
      }
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new RealtimeNarrationError("unavailable"));
    }
    function fail(kind: RealtimeNarrationErrorKind) { finish(new RealtimeNarrationError(kind)); }
    function send(value: JsonObject) { socket.send(JSON.stringify(value)); }

    function onOpen() {
      if (phase !== "connecting" || socket.readyState !== 1 || socket.url !== ENDPOINT) { fail("connection_failed"); return; }
      phase = "session";
    }
    function onError() { fail("connection_failed"); }
    function onClose() { fail("connection_failed"); }

    function sameItem(event: JsonObject, content: boolean) {
      if (phase !== "responding" || event.response_id !== responseId || event.output_index !== 0 || (content && event.content_index !== 0)) return false;
      const id = content ? event.item_id : asObject(event.item).id;
      if (!identifier(id) || (itemId && itemId !== id)) return false;
      itemId = id;
      return true;
    }

    function onMessage(message: unknown) {
      if (settled) return;
      try {
        const data = asObject(message).data;
        if (typeof data !== "string" || Buffer.byteLength(data) > MAX_EVENT_BYTES || ++events > MAX_EVENTS ||
            (totalEventBytes += Buffer.byteLength(data)) > MAX_TOTAL_EVENT_BYTES) { fail("audio_invalid"); return; }
        const event = asObject(JSON.parse(data));
        const type = event.type;
        if (type === "error") { finish(providerFailure(event.error)); return; }
        if (type === "session.created") {
          const session = asObject(event.session);
          if (phase !== "session" || session.type !== "realtime" || !modelAllowed(session.model) || !identifier(session.id)) { fail("request_rejected"); return; }
          sessionId = session.id;
          phase = "updating";
          send({ type: "session.update", session: { type: "realtime", instructions: INSTRUCTIONS, output_modalities: ["audio"], tools: [], tool_choice: "none",
            audio: { input: { turn_detection: null }, ...outputAudio() } } });
          return;
        }
        if (type === "session.updated") {
          const session = asObject(event.session);
          const input = asObject(asObject(session.audio).input);
          const configuration = readAudioConfiguration(session.audio);
          if (phase !== "updating" || session.id !== sessionId || session.type !== "realtime" || !modelAllowed(session.model) ||
              !audioModalityAllowed(session.output_modalities) || !configuration.allowed || (input.turn_detection !== undefined && input.turn_detection !== null) ||
              (session.tools !== undefined && (!Array.isArray(session.tools) || session.tools.length !== 0)) ||
              (session.tool_choice !== undefined && session.tool_choice !== "none")) { fail("request_rejected"); return; }
          voiceConfirmed = configuration.voiceConfirmed;
          pcmConfirmed = configuration.pcmConfirmed;
          phase = "requested";
          send({ type: "response.create", response: { conversation: "none", instructions: INSTRUCTIONS, output_modalities: ["audio"], audio: outputAudio(),
            tools: [], tool_choice: "none", max_output_tokens: 2048,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] } });
          return;
        }
        if (type === "response.created") {
          const response = asObject(event.response);
          const configuration = readAudioConfiguration(response.audio);
          if (phase !== "requested" || !identifier(response.id) || (response.status !== undefined && response.status !== "in_progress") ||
              !configuration.allowed || !audioModalityAllowed(response.output_modalities) || (response.conversation_id !== undefined && response.conversation_id !== null)) { fail("request_rejected"); return; }
          voiceConfirmed ||= configuration.voiceConfirmed;
          pcmConfirmed ||= configuration.pcmConfirmed;
          responseId = response.id;
          phase = "responding";
          return;
        }
        if (type === "response.output_item.added" || type === "response.output_item.done") {
          const item = asObject(event.item);
          if (!sameItem(event, false) || item.type !== "message" || item.role !== "assistant") fail("request_rejected");
          return;
        }
        if (type === "response.content_part.added" || type === "response.content_part.done") {
          // The content-part lifecycle schema uses "audio", whereas the final
          // response's item uses "output_audio". Both lifecycle names are safe.
          const partType = asObject(event.part).type;
          if (!sameItem(event, true) || (partType !== "audio" && partType !== "output_audio")) fail("request_rejected");
          return;
        }
        if (type === "response.output_audio.delta") {
          if (!sameItem(event, true) || audioDone || typeof event.delta !== "string" || !event.delta) { fail("audio_invalid"); return; }
          const pcm = Buffer.from(event.delta, "base64");
          if (!pcm.length || pcm.toString("base64") !== event.delta || (audioBytes += pcm.length) > MAX_AUDIO_BYTES) { fail("audio_invalid"); return; }
          chunks.push(pcm);
          return;
        }
        if (type === "response.output_audio.done") {
          if (!sameItem(event, true) || audioDone) { fail("audio_invalid"); return; }
          audioDone = true;
          return;
        }
        if (type === "response.output_audio_transcript.delta") {
          if (!sameItem(event, true) || transcriptDone !== undefined || typeof event.delta !== "string") fail("audio_invalid");
          return;
        }
        if (type === "response.output_audio_transcript.done") {
          if (!sameItem(event, true) || transcriptDone !== undefined || typeof event.transcript !== "string" || event.transcript.length > 8192) { fail("audio_invalid"); return; }
          transcriptDone = normalizeTranscript(event.transcript);
          if (transcriptDone !== normalizedScript) fail("audio_invalid");
          return;
        }
        if (type === "response.done") {
          const response = asObject(event.response);
          if (phase !== "responding" || response.id !== responseId) { fail("request_rejected"); return; }
          if (response.status !== "completed") { finish(providerFailure(asObject(response.status_details).error)); return; }
          const item = asObject(one(response.output));
          const content = asObject(one(item.content));
          const configuration = readAudioConfiguration(response.audio);
          if (!audioDone || transcriptDone !== normalizedScript || !itemId || item.id !== itemId || item.type !== "message" || item.role !== "assistant" || (item.status !== undefined && item.status !== "completed") ||
              content.type !== "output_audio" || typeof content.transcript !== "string" || content.transcript.length > 8192 || normalizeTranscript(content.transcript) !== normalizedScript ||
              (response.conversation_id !== undefined && response.conversation_id !== null) || !audioModalityAllowed(response.output_modalities) || !configuration.allowed ||
              !(voiceConfirmed || configuration.voiceConfirmed) || !(pcmConfirmed || configuration.pcmConfirmed)) { fail("audio_invalid"); return; }
          finish(undefined, { audio: wave(chunks, audioBytes), contentType: "audio/wav", provider: "OpenAI", model: REALTIME_NARRATION_MODEL,
            voice: REALTIME_NARRATION_VOICE, voiceId: REALTIME_NARRATION_VOICE, outputFormat: "wav" });
          return;
        }
        // No tools, arbitrary additional responses, text output or microphone
        // input are part of this one registered script. Ignore only unrelated
        // session metadata events; reject unexpected response/input events.
        if (typeof type !== "string" || type.startsWith("response.") || type.startsWith("input_audio_buffer.")) fail("request_rejected");
      } catch (error) {
        finish(error instanceof RealtimeNarrationError ? error : new RealtimeNarrationError("connection_failed"));
      }
    }

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}
