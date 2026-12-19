import { workspaceEnvironment, workspaceScopeKey } from "@workspace/db/workspace";
import { createHash } from "node:crypto";
import type { Request, RequestHandler } from "express";
import { isUsableNarrationAudio, NarrationLocalError, narrationFailureMetadata, narrationFailureMessage, openAINarrationCacheIdentity, openAINarrationOutputFormat, safeNarrationFallbackCode, type TutorialNarrationResult, type TutorialNarrationStatus, type NarrationFailureMetadata } from "./tutorial-narration";

export type CachedTrainingAudio = {
  scriptHash: string;
  stepId: string;
  manifestVersion: string;
  model: string;
  voice: string;
  contentType: string;
  audioBase64: string;
};

type AudioDependencies = {
  manifestVersion: string;
  findScript: (stepId: string) => string | undefined;
  getStatus: (env: NodeJS.ProcessEnv) => TutorialNarrationStatus;
  generate: (script: string, options: { env: NodeJS.ProcessEnv }) => Promise<TutorialNarrationResult>;
  readCache: (hash: string) => Promise<CachedTrainingAudio | undefined>;
  writeCache: (audio: CachedTrainingAudio, replaceInvalid?: CachedTrainingAudio) => Promise<void>;
  auditGenerated: (req: Request, stepId: string, details: Record<string, unknown>) => Promise<void>;
  auditFailed?: (req: Request, stepId: string, details: NarrationFailureMetadata) => Promise<void>;
  env?: () => NodeJS.ProcessEnv;
};

const settingsFingerprint = (env: NodeJS.ProcessEnv) => [env.ELEVENLABS_VOICE_STABILITY, env.ELEVENLABS_VOICE_SIMILARITY, env.ELEVENLABS_VOICE_STYLE, env.ELEVENLABS_VOICE_SPEED].join(":");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function audioHash(manifestVersion: string, script: string, status: { provider: string; model: string; voice: string; voiceId?: string; outputFormat?: string }, env: NodeJS.ProcessEnv) {
  const elevenLabs = status.provider === "ElevenLabs";
  return hash(JSON.stringify([
    manifestVersion, status.provider, status.model, status.voice,
    status.voiceId || (elevenLabs ? env.ELEVENLABS_VOICE_ID?.trim() || status.voice : status.voice),
    status.outputFormat || (elevenLabs ? env.ELEVENLABS_OUTPUT_FORMAT?.trim() || "mp3_44100_128" : openAINarrationOutputFormat(status.model)),
    elevenLabs ? settingsFingerprint(env) : openAINarrationCacheIdentity(status.model),
    script,
  ]));
}

// Reasons come from the provider's fixed public messages, never its raw error body.
function fallbackDetails(result: TutorialNarrationResult): Pick<TutorialNarrationResult, "fallbackReason" | "fallbackCode" | "fallbackStatus"> {
  if (!result.fallbackReason) return {};
  return {
    fallbackReason: result.fallbackReason.replace(/[^\x20-\x7E]/g, " ").slice(0, 300),
    ...(safeNarrationFallbackCode(result.fallbackCode) ? { fallbackCode: safeNarrationFallbackCode(result.fallbackCode) } : {}),
    ...(Number.isInteger(result.fallbackStatus) && result.fallbackStatus! >= 100 && result.fallbackStatus! <= 599 ? { fallbackStatus: result.fallbackStatus } : {}),
  };
}

async function localNarrationOperation<T>(code: "voice_cache_unavailable" | "voice_audit_unavailable", work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch { throw new NarrationLocalError(code); }
}

export function createTrainingAudioHandler(dependencies: AudioDependencies): RequestHandler {
  // Prefetch, Replay and concurrent tabs share generation, persistence and its audit.
  // Entries exist only while work is in progress; a backup never blocks recovery.
  const inFlight = new Map<string, Promise<TutorialNarrationResult>>();

  return async (req, res) => {
    // Persistent caching belongs in PostgreSQL. Browser caching on this stable URL
    // would pin the backup voice after a temporary provider error or voice change.
    res.setHeader("Cache-Control", "private, no-store");
    if (!req.auth?.userId) { res.status(401).json({ error: "Authentication required" }); return; }
    const stepId = String(req.params.stepId);
    const script = dependencies.findScript(stepId);
    if (script === undefined) { res.status(404).json({ error: "Narration script not found" }); return; }
    const env = { ...(dependencies.env?.() ?? workspaceEnvironment()) };
    const status = dependencies.getStatus(env);
    if (status.provider === "Unavailable") { res.status(503).json({ error: "Voice narration is unavailable. Captions remain available." }); return; }
    const provider = status.provider === "OpenAI fallback" ? "OpenAI" : status.provider;
    const desired = { ...status, provider };
    const desiredHash = audioHash(dependencies.manifestVersion, script, desired, env);

    try {
      const flightKey = JSON.stringify([workspaceScopeKey(), desiredHash]);
      let pending = inFlight.get(flightKey);
      if (!pending) {
        pending = (async () => {
          const desiredCache = await localNarrationOperation("voice_cache_unavailable", () => dependencies.readCache(desiredHash));
          const realtimeCache = provider === "OpenAI" && Boolean(openAINarrationCacheIdentity(status.model));
          const validCache = (row: CachedTrainingAudio | undefined) => row && isUsableNarrationAudio(Buffer.from(row.audioBase64, "base64"), row.contentType)
            && (!realtimeCache || row.model === `OpenAI:${status.model}` && row.voice === status.voice && row.contentType.split(";")[0].trim().toLowerCase() === "audio/wav");
          const invalidDesired = desiredCache && !validCache(desiredCache) ? desiredCache : undefined;
          let cached = validCache(desiredCache) ? desiredCache : undefined;
          if (!cached && provider === "OpenAI" && !openAINarrationCacheIdentity(status.model)) {
            // Old OpenAI entries already identify the actual voice and fixed MP3
            // output. ElevenLabs legacy entries lack voice IDs, so cannot be reused.
            const legacyHash = hash(`${dependencies.manifestVersion}\n${provider}\n${status.model}\n${status.voice}\n${settingsFingerprint(env)}\n${script}`);
            const legacy = await localNarrationOperation("voice_cache_unavailable", () => dependencies.readCache(legacyHash));
            if (validCache(legacy)) cached = legacy;
          }
          if (cached) {
            const audio = Buffer.from(cached.audioBase64, "base64");
            return {
              audio, contentType: cached.contentType,
              provider: cached.model.startsWith("ElevenLabs:") ? "ElevenLabs" as const : "OpenAI" as const,
              model: cached.model.replace(/^(ElevenLabs|OpenAI):/, ""), voice: cached.voice,
            };
          }

          const started = Date.now();
          const generated = await dependencies.generate(script, { env });
          const generatedRealtime = generated.provider === "OpenAI" && Boolean(openAINarrationCacheIdentity(generated.model));
          if (!isUsableNarrationAudio(generated.audio, generated.contentType) || generatedRealtime && (generated.outputFormat !== "wav" || generated.contentType.split(";")[0].trim().toLowerCase() !== "audio/wav"))
            throw new NarrationLocalError("voice_audio_invalid", generated.provider);
          const fallback = fallbackDetails(generated);
          // A fallback has its own provider identity. It must never be found as a
          // successful result for the desired ElevenLabs voice on the next Replay.
          const expectedVoiceId = env.ELEVENLABS_VOICE_ID?.trim();
          const expectedOutput = provider === "ElevenLabs" ? env.ELEVENLABS_OUTPUT_FORMAT?.trim() || "mp3_44100_128" : openAINarrationOutputFormat(status.model);
          const matchesRequested = generated.provider === provider && generated.model === status.model && generated.voice === status.voice
            && (provider !== "ElevenLabs" || !expectedVoiceId || generated.voiceId === expectedVoiceId)
            && generated.outputFormat === expectedOutput;
          const actualHash = matchesRequested
            ? desiredHash
            : audioHash(dependencies.manifestVersion, script, generated, env);
          const cacheRecord = {
            scriptHash: actualHash, stepId, manifestVersion: dependencies.manifestVersion,
            model: `${generated.provider}:${generated.model}`, voice: generated.voice,
            contentType: generated.contentType, audioBase64: generated.audio.toString("base64"),
          };
          if (fallback.fallbackReason) req.log?.warn({ stepId, ...fallback }, "Training narration used backup provider");
          // A generation whose required audit could not be saved must not
          // appear as an already successful cached response on Replay.
          await localNarrationOperation("voice_audit_unavailable", () => dependencies.auditGenerated(req, stepId, {
            provider: generated.provider, model: generated.model, voice: generated.voice,
            latencyMs: Date.now() - started, ...fallback,
          }));
          await localNarrationOperation("voice_cache_unavailable", () => invalidDesired?.scriptHash === actualHash
            ? dependencies.writeCache(cacheRecord, invalidDesired) : dependencies.writeCache(cacheRecord));
          return { ...generated, ...fallback };
        })().catch(async (error: unknown) => {
          const details = narrationFailureMetadata(error);
          try { await dependencies.auditFailed?.(req, stepId, details); }
          catch { req.log?.warn({ stepId }, "Training narration failure audit unavailable"); }
          throw error;
        });
        inFlight.set(flightKey, pending);
        // Register both settlements without creating an unhandled rejected promise.
        void pending.then(() => inFlight.delete(flightKey), () => inFlight.delete(flightKey));
      }
      const audio = await pending;
      res.setHeader("X-AI-Generated-Voice", "true");
      res.setHeader("X-Narration-Provider", audio.provider);
      res.setHeader("X-Narration-Voice", audio.voice);
      res.setHeader("X-Narration-Model", audio.model);
      if (audio.fallbackReason) res.setHeader("X-Narration-Fallback-Reason", audio.fallbackReason);
      res.type(audio.contentType).send(audio.audio);
    } catch (error) {
      const details = narrationFailureMetadata(error);
      req.log?.warn({ stepId, ...details }, "Training narration generation failed");
      res.status(503).json({ error: narrationFailureMessage(details.code), code: details.code });
    }
  };
}
