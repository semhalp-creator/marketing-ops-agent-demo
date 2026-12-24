/**
 * Environment configuration. Everything that can change between machines lives here,
 * parsed once with zod so the rest of the code can trust the types.
 */
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Repository root (this file lives in src/core/). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const envFile = resolve(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

const schema = z.object({
  LLM_MODEL: z.string().optional(),
  /** Used when LLM_MODEL's daily quota runs out (Gemini free tier). "none" disables. */
  LLM_FALLBACK_MODEL: z.string().optional(),
  /** Gemini only: which API surface to call. New AI Studio keys ("AQ.…") only work with interactions. */
  GEMINI_API: z.enum(['interactions', 'generate_content']).default('interactions'),
  /** Gemini (interactions) reasoning depth. The agent's hard work is in the tools, so low is enough and much faster. */
  LLM_THINKING: z.enum(['minimal', 'low', 'medium', 'high']).default('low'),
  GEMINI_API_KEY: z.string().optional(),
  TODAY: isoDate.default('2026-10-15'),
  DB_PATH: z.string().default('data/demo.db'),
  DATA_DIR: z.string().default('.data'),
});

// Treat empty strings from .env ("GEMINI_API_KEY=") as unset.
const raw = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
const parsed = schema.parse(raw);

const abs = (p: string) => (isAbsolute(p) ? p : resolve(ROOT, p));

export const config = {
  ...parsed,
  DB_PATH: abs(parsed.DB_PATH),
  DATA_DIR: abs(parsed.DATA_DIR),
  LLM_MODEL:
    parsed.LLM_MODEL ?? 'gemini-3.5-flash-lite',
  LLM_FALLBACK_MODEL:
    parsed.LLM_FALLBACK_MODEL === 'none'
      ? undefined
      : (parsed.LLM_FALLBACK_MODEL ?? 'gemini-3.1-flash-lite'),
};

export type Config = typeof config;
