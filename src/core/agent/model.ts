/**
 * Gemini model setup. Model and key come from the environment (see .env.example).
 */
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import type { LanguageModel } from 'ai';
import { config } from '../config.ts';

export class ModelConfigError extends Error {}

/**
 * The provider's daily quota is used up. Retrying is pointless (the SDK would back off for minutes),
 * so this is thrown immediately and the agent switches to LLM_FALLBACK_MODEL if one is configured.
 */
export class DailyQuotaError extends Error {
  constructor(
    public modelId: string,
    message: string,
  ) {
    super(message);
  }
}

/** fetch wrapper that turns "N requests per day" 429s into a non-retryable DailyQuotaError. */
function quotaAwareFetch(modelId: string): typeof fetch {
  return async (input, init) => {
    const res = await fetch(input, init);
    if (res.status === 429) {
      const body = await res.clone().text();
      if (/per day/i.test(body)) {
        const msg = /"message"\s*:\s*"([^"]+)"/.exec(body)?.[1] ?? 'Daily request limit reached.';
        throw new DailyQuotaError(modelId, msg);
      }
    }
    return res;
  };
}

export function getModel(modelId: string = config.LLM_MODEL): LanguageModel {
  if (!config.GEMINI_API_KEY) throw new ModelConfigError('GEMINI_API_KEY is not set. Copy .env.example to .env and add a key (free at aistudio.google.com/apikey).');
  // @ai-sdk/google defaults to GOOGLE_GENERATIVE_AI_API_KEY; this project uses GEMINI_API_KEY.
  const google = createGoogleGenerativeAI({ apiKey: config.GEMINI_API_KEY, fetch: quotaAwareFetch(modelId) });
  // New AI Studio keys get 404 from :generateContent on every model; /v1beta/interactions works with
  // both old and new keys. GEMINI_API=generate_content switches back.
  return config.GEMINI_API === 'interactions' ? google.interactions(modelId) : google(modelId);
}

/** Model to switch to when the primary model's daily quota is exhausted (Gemini free tier). */
export function fallbackModelId(): string | undefined {
  const f = config.LLM_FALLBACK_MODEL;
  return f && f !== config.LLM_MODEL ? f : undefined;
}

export function modelLabel(modelId: string = config.LLM_MODEL): string {
  return `${modelId} (${config.GEMINI_API})`;
}

/** Provider-specific call options (reasoning depth for Gemini's Interactions API). */
export function providerOptions(): Record<string, Record<string, string>> | undefined {
  if (config.GEMINI_API === 'interactions') return { google: { thinkingLevel: config.LLM_THINKING } };
  return undefined;
}
