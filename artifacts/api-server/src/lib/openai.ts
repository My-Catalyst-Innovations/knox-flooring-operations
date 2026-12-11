import { workspaceEnvironment } from "@workspace/db/workspace";
import { createHash } from "node:crypto";
import { aiRequestAuditsTable, db } from "@workspace/db";

type StructuredResponseOptions<T> = {
  parse: (value: unknown) => T;
  schemaName: string;
  schema: Record<string, unknown>;
  instructions: string;
  input: unknown;
  promptCacheKey: string;
  safetyIdentifier: string;
  maxOutputTokens?: number;
};

export type OpenAIUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
};

export class InvalidStructuredResponseError extends Error {
  constructor(readonly usage: OpenAIUsage, readonly model: string) {
    super("OpenAI returned unusable advice. Review the rule-based guidance or try again.");
    this.name = "InvalidStructuredResponseError";
  }
}

const tokenCount = (value: unknown) => {
  const count = Number(value ?? 0);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
};

export const hasOpenAI = () => Boolean(workspaceEnvironment().OPENAI_API_KEY);
export const getOpenAIModel = () => workspaceEnvironment().OPENAI_ESTIMATOR_MODEL ?? "gpt-5.5";

export async function getOpenAIUsageToday() {
  const today = new Date().toISOString().slice(0, 10);
  const rows = (await db.select().from(aiRequestAuditsTable)).filter((row) => row.createdAt.startsWith(today));
  const successfulRequests = rows.filter((row) => row.status === "success").length;
  const limit = Math.max(1, Number(workspaceEnvironment().OPENAI_DAILY_REQUEST_LIMIT ?? 100) || 100);
  return {
    successfulRequests,
    attempts: rows.length,
    inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
    outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
    limit,
    remaining: Math.max(0, limit - successfulRequests),
  };
}

function outputText(payload: any) {
  if (typeof payload?.output_text === "string" && payload.output_text) return payload.output_text;
  for (const item of payload?.output ?? []) {
    for (const content of item?.content ?? []) {
      if (content?.type === "output_text" && typeof content.text === "string") return content.text;
    }
  }
  throw new Error("OpenAI returned no structured output");
}

export async function createStructuredResponse<T>(options: StructuredResponseOptions<T>): Promise<{ value: T; model: string; usage: OpenAIUsage }> {
  if (!workspaceEnvironment().OPENAI_API_KEY) throw new Error("OpenAI is not configured");
  const model = getOpenAIModel();
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${workspaceEnvironment().OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      store: false,
      max_output_tokens: options.maxOutputTokens ?? 1800,
      reasoning: { effort: "low" },
      prompt_cache_key: options.promptCacheKey,
      safety_identifier: createHash("sha256").update(options.safetyIdentifier).digest("hex").slice(0, 32),
      instructions: options.instructions,
      input: JSON.stringify(options.input),
      text: {
        verbosity: "low",
        format: {
          type: "json_schema",
          name: options.schemaName,
          strict: true,
          schema: options.schema,
        },
      },
    }),
  });
  const payload: any = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`OpenAI returned ${response.status}`);
  const responseModel = typeof payload?.model === "string" && payload.model.trim() ? payload.model : model;
  const usage: OpenAIUsage = {
    inputTokens: tokenCount(payload?.usage?.input_tokens),
    outputTokens: tokenCount(payload?.usage?.output_tokens),
    cachedInputTokens: tokenCount(payload?.usage?.input_tokens_details?.cached_tokens),
  };
  try {
    if (payload?.status && payload.status !== "completed") throw new Error("Incomplete response");
    // A strict schema in the request does not validate received JSON. Both
    // consumers must parse and ground it before they can audit live success.
    const value = options.parse(JSON.parse(outputText(payload)));
    return { value, model: responseModel, usage };
  } catch {
    // Retain billed usage while keeping rejected content/diagnostics private.
    throw new InvalidStructuredResponseError(usage, responseModel);
  }
}
