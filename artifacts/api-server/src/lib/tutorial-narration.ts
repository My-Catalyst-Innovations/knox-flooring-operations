import { workspaceEnvironment } from "@workspace/db/workspace";
import { generateRealtimeNarration, REALTIME_NARRATION_CACHE_VERSION, REALTIME_NARRATION_MODEL, RealtimeNarrationError, type RealtimeNarrationErrorKind } from "./realtime-narration";
type FetchLike = typeof fetch;

type ElevenLabsVoice = {
  voice_id?: string;
  name?: string;
};

export type TutorialNarrationResult = {
  audio: Buffer;
  contentType: string;
  provider: "ElevenLabs" | "OpenAI";
  model: string;
  voice: string;
  voiceId?: string;
  outputFormat?: string;
  fallbackReason?: string;
  fallbackCode?: string;
  fallbackStatus?: number;
};

export type TutorialNarrationStatus = {
  provider: "ElevenLabs" | "OpenAI fallback" | "Unavailable";
  voice: string;
  model: string;
};

const DEFAULT_ELEVENLABS_MODEL = "eleven_multilingual_v2";
const DEFAULT_ELEVENLABS_VOICE = "Liam - Energetic, Social Media Creator";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini-tts";
const DEFAULT_OPENAI_VOICE = "marin";

class NarrationProviderError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterMs = 0, readonly provider: "ElevenLabs" | "OpenAI" = "ElevenLabs") {
    super(`${provider} narration failed (${status}, ${code})`);
  }
}

type NarrationProvider = "ElevenLabs" | "OpenAI";
class NarrationTransportError extends Error {
  constructor(readonly provider: NarrationProvider, readonly timedOut: boolean) { super("Voice service transport failed"); }
}

export class NarrationLocalError extends Error {
  constructor(readonly code: "voice_audio_invalid" | "voice_cache_unavailable" | "voice_audit_unavailable", readonly provider?: NarrationProvider) { super(code); }
}

export type NarrationFailureMetadata = {
  code: "voice_access_denied" | "voice_scope_denied" | "voice_busy" | "voice_request_rejected" | "voice_timeout" | "voice_connection_failed" | "voice_audio_invalid" | "voice_cache_unavailable" | "voice_audit_unavailable" | "voice_unavailable";
  provider?: "ElevenLabs" | "OpenAI";
  status?: number;
};

const realtimeFailureCodes: Record<RealtimeNarrationErrorKind, NarrationFailureMetadata["code"]> = {
  scope_denied: "voice_scope_denied", access_denied: "voice_access_denied", busy: "voice_busy", request_rejected: "voice_request_rejected",
  timeout: "voice_timeout", connection_failed: "voice_connection_failed", audio_invalid: "voice_audio_invalid", unavailable: "voice_unavailable",
};

// Classify only our own typed provider error, never a diagnostic message or body.
export function narrationFailureMetadata(error: unknown): NarrationFailureMetadata {
  if (error instanceof RealtimeNarrationError) {
    return { code: realtimeFailureCodes[error.kind], provider: "OpenAI", ...(typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? { status: error.status } : {}) };
  }
  if (error instanceof NarrationLocalError) return { code: error.code, ...(error.provider ? { provider: error.provider } : {}) };
  if (error instanceof NarrationTransportError) return { code: error.timedOut ? "voice_timeout" : "voice_connection_failed", provider: error.provider };
  if (error instanceof NarrationProviderError) return {
    provider: error.provider, status: error.status,
    code: error.provider === "OpenAI" && ["insufficient_permissions", "insufficient_scope", "missing_scope"].includes(error.code) ? "voice_scope_denied"
      : error.status === 401 || error.status === 403 ? "voice_access_denied"
      : error.status === 402 || error.status === 429 ? "voice_busy"
        : error.status >= 400 && error.status < 500 ? "voice_request_rejected" : "voice_unavailable",
  };
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) return { code: "voice_timeout" };
  return { code: "voice_unavailable" };
}

export function narrationFailureMessage(code: NarrationFailureMetadata["code"]): string {
  if (code === "voice_access_denied") return "Voice narration access needs attention. Captions remain available. Ask your administrator to check the voice provider access.";
  if (code === "voice_scope_denied") return "The configured voice service key needs narration permission. Captions remain available. Ask your administrator to check provider access.";
  if (code === "voice_busy") return "The voice service cannot accept this request right now. Captions remain available; try Replay later.";
  if (code === "voice_request_rejected") return "The voice service could not use the configured voice settings. Captions remain available; ask your administrator to check voice setup.";
  if (code === "voice_timeout") return "The voice service took too long to respond. Captions remain available; try Replay again.";
  if (code === "voice_connection_failed") return "The voice service could not be reached. Captions remain available; try Replay again.";
  if (code === "voice_audio_invalid") return "The voice service did not return usable audio. Captions remain available; try Replay again.";
  if (code === "voice_cache_unavailable") return "Narration storage is temporarily unavailable. Captions remain available; try Replay again.";
  if (code === "voice_audit_unavailable") return "The narration request could not be recorded. Captions remain available; try Replay again.";
  return "Voice narration is temporarily unavailable. Continue with the visible captions and try Replay shortly.";
}

const safeProviderCodes = new Set([
  "too_many_concurrent_requests", "payment_required", "quota_exceeded", "insufficient_quota", "credits_exhausted",
  "credit_balance_insufficient", "voice_not_found", "service_unavailable", "invalid_voice", "rate_limit_exceeded",
  "insufficient_permissions", "insufficient_scope", "missing_scope",
]);
export function safeNarrationFallbackCode(code: unknown): string | undefined {
  if (typeof code !== "string") return undefined;
  return safeProviderCodes.has(code) || ["timeout", "connection_error", "invalid_audio"].includes(code) || /^http_[1-5]\d\d$/.test(code) ? code : undefined;
}

// Keep current-step generation and prefetch within the account's concurrency allowance.
let elevenLabsQueue: Promise<unknown> = Promise.resolve();
function withElevenLabsSlot<T>(work: () => Promise<T>): Promise<T> {
  const pending = elevenLabsQueue.then(work);
  elevenLabsQueue = pending.catch(() => undefined);
  return pending;
}

async function providerError(response: Response, provider: NarrationProvider = "ElevenLabs") {
  const payload = await response.json().catch(() => null) as { detail?: { status?: unknown }; error?: { code?: unknown } } | null;
  const rawCode = payload?.detail?.status ?? payload?.error?.code;
  // Never put provider response bodies, submitted text, or credentials into logs/headers.
  const code = typeof rawCode === "string" && safeProviderCodes.has(rawCode) ? rawCode : `http_${response.status}`;
  const retryAfter = response.headers.get("retry-after");
  const seconds = retryAfter === null ? 0 : Number(retryAfter);
  const retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter!) - Date.now()) || 0;
  return new NarrationProviderError(response.status, code, retryAfterMs, provider);
}

function fallbackDetails(error: unknown) {
  const status = error instanceof NarrationProviderError ? error.status : undefined;
  const code = error instanceof NarrationProviderError ? error.code : error instanceof NarrationLocalError && error.code === "voice_audio_invalid" ? "invalid_audio"
    : error instanceof NarrationTransportError && error.timedOut || error instanceof Error && /timeout|abort/i.test(error.name) ? "timeout" : "connection_error";
  let reason = "ElevenLabs could not be reached. Playing the backup voice; Replay tries ElevenLabs again.";
  if (status === 401 || status === 403) reason = "ElevenLabs access needs attention. Playing the backup voice until access is restored.";
  else if (status === 402 || /quota|credit|payment/.test(code)) reason = "ElevenLabs plan or credits need attention. Playing the backup voice until the account is ready.";
  else if (status === 429) reason = "ElevenLabs is busy. Playing the backup voice; Replay tries ElevenLabs again.";
  else if (status && status >= 500) reason = "ElevenLabs is temporarily unavailable. Playing the backup voice; Replay tries ElevenLabs again.";
  else if (status && status >= 400) reason = "ElevenLabs could not use the configured voice. Playing the backup voice; the voice settings need attention.";
  else if (code === "invalid_audio") reason = "ElevenLabs did not return usable audio. Playing the backup voice; Replay tries ElevenLabs again.";
  return { fallbackReason: reason, fallbackCode: code, fallbackStatus: status };
}

function transportFailure(provider: NarrationProvider, error: unknown) {
  return new NarrationTransportError(provider, error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name));
}

async function requestNarration(fetchImpl: FetchLike, provider: NarrationProvider, url: string | URL, init: RequestInit) {
  try { return await fetchImpl(url, init); }
  catch (error) { throw transportFailure(provider, error); }
}

export function isUsableNarrationAudio(audio: Buffer, contentType: string) {
  if (!audio.length || !/^audio\/[a-z0-9.+-]+$/i.test(contentType.split(";")[0].trim())) return false;
  const prefix = audio.subarray(0, 256).toString("utf8").trimStart();
  if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<\?xml\b)/i.test(prefix)) return false;
  if (prefix.startsWith("{") || prefix.startsWith("[")) {
    // Reject clearly mislabelled JSON, including a truncated JSON object,
    // without imposing a file signature on all supported audio formats.
    try { JSON.parse(audio.toString("utf8")); return false; }
    catch { if (/^(?:\{\s*"[^"\r\n]+"\s*:|\[\s*\{\s*")/.test(prefix)) return false; }
  }
  return true;
}

async function readNarrationAudio(response: Response, provider: NarrationProvider) {
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "audio/mpeg";
  if (!/^audio\/[a-z0-9.+-]+$/i.test(contentType)) throw new NarrationLocalError("voice_audio_invalid", provider);
  let audio: Buffer;
  try { audio = Buffer.from(await response.arrayBuffer()); }
  catch (error) { throw transportFailure(provider, error); }
  if (!isUsableNarrationAudio(audio, contentType)) throw new NarrationLocalError("voice_audio_invalid", provider);
  return { audio, contentType };
}

function value(env: NodeJS.ProcessEnv, key: string) {
  return env[key]?.trim() ?? "";
}

function numberSetting(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) {
  const raw = value(env, key);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function hasElevenLabs(env: NodeJS.ProcessEnv) {
  return Boolean(value(env, "ELEVENLABS_API_KEY"));
}

function hasOpenAI(env: NodeJS.ProcessEnv) {
  return Boolean(value(env, "OPENAI_API_KEY"));
}

export function getTutorialNarrationStatus(env: NodeJS.ProcessEnv = workspaceEnvironment()): TutorialNarrationStatus {
  const preferred = value(env, "TUTORIAL_TTS_PROVIDER").toLowerCase() || "elevenlabs";
  if ((preferred === "elevenlabs" && hasElevenLabs(env)) || (!hasOpenAI(env) && hasElevenLabs(env))) {
    return {
      provider: "ElevenLabs",
      voice: value(env, "ELEVENLABS_VOICE_NAME") || (value(env, "ELEVENLABS_VOICE_ID") ? "Configured teaching voice" : DEFAULT_ELEVENLABS_VOICE),
      model: value(env, "ELEVENLABS_TTS_MODEL") || DEFAULT_ELEVENLABS_MODEL,
    };
  }
  if (hasOpenAI(env)) {
    return {
      provider: "OpenAI fallback",
      voice: value(env, "OPENAI_TTS_VOICE") || DEFAULT_OPENAI_VOICE,
      model: value(env, "OPENAI_TTS_MODEL") || DEFAULT_OPENAI_MODEL,
    };
  }
  return { provider: "Unavailable", voice: "Captions only", model: "none" };
}

export function openAINarrationOutputFormat(model: string) {
  return model === REALTIME_NARRATION_MODEL ? "wav" : "mp3";
}

export function openAINarrationCacheIdentity(model: string) {
  return model === REALTIME_NARRATION_MODEL ? REALTIME_NARRATION_CACHE_VERSION : "";
}

async function resolveElevenLabsVoice(fetchImpl: FetchLike, env: NodeJS.ProcessEnv) {
  const configuredId = value(env, "ELEVENLABS_VOICE_ID");
  const configuredName = value(env, "ELEVENLABS_VOICE_NAME") || DEFAULT_ELEVENLABS_VOICE;
  if (configuredId) return { id: configuredId, name: configuredName || "Configured teaching voice" };

  const search = new URL("https://api.elevenlabs.io/v2/voices");
  search.searchParams.set("search", configuredName);
  search.searchParams.set("page_size", "20");
  const response = await requestNarration(fetchImpl, "ElevenLabs", search, {
    headers: { "xi-api-key": value(env, "ELEVENLABS_API_KEY"), Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await providerError(response);
  const payload = await response.json() as { voices?: ElevenLabsVoice[] };
  const voices = payload.voices ?? [];
  const voice = voices.find((item) => item.name?.toLowerCase() === configuredName.toLowerCase());
  if (!voice?.voice_id) throw new NarrationProviderError(404, "voice_not_found");
  return { id: voice.voice_id, name: voice.name || configuredName };
}

async function generateWithElevenLabs(text: string, fetchImpl: FetchLike, env: NodeJS.ProcessEnv): Promise<TutorialNarrationResult> {
  const apiKey = value(env, "ELEVENLABS_API_KEY");
  if (!apiKey) throw new Error("ElevenLabs is not configured");
  const voice = await resolveElevenLabsVoice(fetchImpl, env);
  const model = value(env, "ELEVENLABS_TTS_MODEL") || DEFAULT_ELEVENLABS_MODEL;
  const outputFormat = value(env, "ELEVENLABS_OUTPUT_FORMAT") || "mp3_44100_128";
  const endpoint = new URL(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice.id)}`);
  endpoint.searchParams.set("output_format", outputFormat);
  const response = await requestNarration(fetchImpl, "ElevenLabs", endpoint, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
    body: JSON.stringify({
      text,
      model_id: model,
      voice_settings: {
        stability: numberSetting(env, "ELEVENLABS_VOICE_STABILITY", 0.48, 0, 1),
        similarity_boost: numberSetting(env, "ELEVENLABS_VOICE_SIMILARITY", 0.78, 0, 1),
        style: numberSetting(env, "ELEVENLABS_VOICE_STYLE", 0.32, 0, 1),
        use_speaker_boost: true,
        speed: numberSetting(env, "ELEVENLABS_VOICE_SPEED", 0.96, 0.7, 1.2),
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw await providerError(response);
  return {
    ...await readNarrationAudio(response, "ElevenLabs"),
    provider: "ElevenLabs",
    model,
    voice: voice.name,
    voiceId: voice.id,
    outputFormat,
  };
}

async function generateWithOpenAI(text: string, fetchImpl: FetchLike, env: NodeJS.ProcessEnv): Promise<TutorialNarrationResult> {
  const apiKey = value(env, "OPENAI_API_KEY");
  if (!apiKey) throw new Error("OpenAI narration fallback is not configured");
  const model = value(env, "OPENAI_TTS_MODEL") || DEFAULT_OPENAI_MODEL;
  // Realtime is an explicit model choice. An unavailable Realtime request
  // never silently retries the old Speech endpoint under broader permissions.
  if (model === REALTIME_NARRATION_MODEL) return generateRealtimeNarration(text, { env });
  const voice = value(env, "OPENAI_TTS_VOICE") || DEFAULT_OPENAI_VOICE;
  const response = await requestNarration(fetchImpl, "OpenAI", "https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      instructions: "Speak like a warm, upbeat young male teacher. Sound patient, natural, inviting, confident, and conversational. Use a relaxed pace and clear phrasing for a professional flooring-team training session.",
      response_format: "mp3",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw await providerError(response, "OpenAI");
  return { ...await readNarrationAudio(response, "OpenAI"), provider: "OpenAI", model, voice, voiceId: voice, outputFormat: "mp3" };
}

export async function generateTutorialNarration(
  text: string,
  options: { fetchImpl?: FetchLike; env?: NodeJS.ProcessEnv; waitImpl?: (ms: number) => Promise<void> } = {},
): Promise<TutorialNarrationResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? workspaceEnvironment();
  const preferred = value(env, "TUTORIAL_TTS_PROVIDER").toLowerCase() || "elevenlabs";
  const wait = options.waitImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const generateElevenLabs = () => withElevenLabsSlot(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await generateWithElevenLabs(text, fetchImpl, env);
      } catch (error) {
        const retryable = error instanceof NarrationProviderError
          ? (error.status === 429 || error.status >= 500) && !/quota|credit|payment/.test(error.code) && error.retryAfterMs <= 5000
          : error instanceof NarrationTransportError || error instanceof Error && (error instanceof TypeError || /timeout|abort/i.test(error.name));
        if (!retryable || attempt >= 2) throw error;
        const backoff = 500 * 2 ** attempt + Math.floor(Math.random() * 200);
        await wait(Math.max(backoff, error instanceof NarrationProviderError ? error.retryAfterMs : 0));
      }
    }
  });

  if ((preferred === "elevenlabs" && hasElevenLabs(env)) || (!hasOpenAI(env) && hasElevenLabs(env))) {
    try {
      return await generateElevenLabs();
    } catch (error) {
      if (!hasOpenAI(env)) throw error;
      return { ...await generateWithOpenAI(text, fetchImpl, env), ...fallbackDetails(error) };
    }
  }
  if (hasOpenAI(env)) return generateWithOpenAI(text, fetchImpl, env);
  if (hasElevenLabs(env)) return generateElevenLabs();
  throw new Error("No tutorial narration provider is configured");
}
