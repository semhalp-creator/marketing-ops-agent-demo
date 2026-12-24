/**
 * Web UI server: `npm run ui` locally, `npm start` in production (Render).
 *
 * No framework on purpose: one Node process serving a static single-page app from public/ and a small
 * JSON API over the same core the CLI uses (runAgent, scorecard, store). Being a long-running process
 * means the JSON-file store works and agent runs have no serverless timeout.
 *
 * Chat streams progress (tool steps) as server-sent events, then sends the final answer in one piece:
 * the answer must pass the grounding check before anyone sees it, so its text is never streamed.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { z } from 'zod';
import { runAgent } from './core/agent/agent.ts';
import { DailyQuotaError, modelLabel, ModelConfigError } from './core/agent/model.ts';
import { describeCall } from './core/agent/progress.ts';
import { DIGEST_INSTRUCTIONS, digestData } from './core/analytics/digest.ts';
import { creativeScorecard } from './core/analytics/scorecard.ts';
import { config, ROOT } from './core/config.ts';
import { usageInsights } from './core/insights.ts';
import { getStore } from './core/store/index.ts';

const PORT = Number(process.env.PORT ?? 3000);
const PASSWORD = process.env.DEMO_PASSWORD ?? '';
/** Agent runs per IP per hour: protects the model quota on a public URL. */
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_HOUR ?? 40);

const PUBLIC = join(ROOT, 'public');
const STATIC: Record<string, string> = {
  '/vendor/marked.js': join(ROOT, 'node_modules/marked/lib/marked.umd.js'),
};
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

// ---------- helpers ----------

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 200_000) throw new HttpError(413, 'Request too large');
    chunks.push(c as Buffer);
  }
  const parsed = schema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => i.message).join('; '));
  return parsed.data;
}

function authorized(req: IncomingMessage): boolean {
  if (!PASSWORD) return true;
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const pass = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
  const want = Buffer.from(PASSWORD);
  return pass.length === want.length && timingSafeEqual(pass, want);
}

const hits = new Map<string, number[]>();
function rateLimited(req: IncomingMessage): boolean {
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').split(',')[0]!.trim();
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= RATE_LIMIT) return true;
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

function requesterOf(req: IncomingMessage): string {
  // The UI sends the name URI-encoded (headers can't carry "ş", "ğ", …).
  const raw = String(req.headers['x-user-name'] ?? '');
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {}
  const name = decoded.trim().slice(0, 40);
  return name || 'Anonymous';
}

// ---------- digest cache ----------

interface Digest {
  text: string;
  verified: boolean;
  model: string;
  generatedAt: string;
}
let digestCache: Digest | null = null;
let digestInFlight: Promise<Digest> | null = null;

function buildDigest(): Promise<Digest> {
  digestInFlight ??= runAgent([{ role: 'user', content: `${DIGEST_INSTRUCTIONS}\n\nDATA:\n${JSON.stringify(digestData())}` }], {
    requester: 'digest',
    tools: false,
    log: false, // not a team question; keeps usage stats honest
  })
    .then((r) => (digestCache = { text: r.text, verified: r.verification.ok, model: r.model, generatedAt: new Date().toISOString() }))
    .finally(() => (digestInFlight = null));
  return digestInFlight;
}

// ---------- API ----------

const ChatBody = z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(8000) })).min(1).max(30),
});

async function chat(req: IncomingMessage, res: ServerResponse) {
  if (rateLimited(req)) throw new HttpError(429, `Rate limit: ${RATE_LIMIT} questions per hour. Try again later.`);
  const { messages } = await readJson(req, ChatBody);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000); // keep proxies from closing idle streams
  try {
    const r = await runAgent(messages.slice(-12), {
      requester: requesterOf(req),
      onToolCall: (name, input) => send('step', { label: describeCall(name, input) }),
      onFallback: (from, to) => send('step', { label: `${from} hit its daily quota; switching to ${to}…` }),
    });
    send('final', {
      text: r.text,
      logId: r.logId,
      model: r.model,
      verified: r.verification.ok,
      repaired: r.repaired,
      escalationId: r.escalationId ?? null,
      latencySec: Math.round(r.latencyMs / 100) / 10,
      // Compact trace so follow-ups keep context without resending tool outputs.
      context: r.toolCalls.filter((c) => !c.error).map((c) => `${c.tool} ${JSON.stringify(c.input)}`),
    });
  } catch (e) {
    const msg =
      e instanceof DailyQuotaError
        ? `The model's daily quota is used up (${e.modelId}). Try again tomorrow or configure another model.`
        : e instanceof ModelConfigError
          ? e.message
          : `Something went wrong: ${e instanceof Error ? e.message : String(e)}`;
    send('error', { message: msg });
  } finally {
    clearInterval(ping);
    res.end();
  }
}

const routes: { method: string; path: RegExp; handler: (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => Promise<void> | void }[] = [
  { method: 'POST', path: /^\/api\/chat$/, handler: chat },
  {
    method: 'GET',
    path: /^\/api\/meta$/,
    handler: (_q, res) => json(res, 200, { model: modelLabel(), fallback: config.LLM_FALLBACK_MODEL ?? null, today: config.TODAY }),
  },
  {
    method: 'POST',
    path: /^\/api\/feedback$/,
    handler: async (req, res) => {
      const b = await readJson(req, z.object({ logId: z.number().int(), rating: z.union([z.literal(1), z.literal(-1)]), comment: z.string().max(1000).optional() }));
      json(res, 200, getStore().addFeedback(b));
    },
  },
  { method: 'GET', path: /^\/api\/scorecard$/, handler: (_q, res) => json(res, 200, creativeScorecard({ includeIncumbents: true })) },
  // The digest is generated on request (no model call just for opening the page) and then kept in
  // memory: the data changes once a day, so later viewers see it instantly.
  { method: 'GET', path: /^\/api\/digest$/, handler: (_q, res) => json(res, 200, { digest: digestCache, generating: Boolean(digestInFlight) }) },
  {
    method: 'POST',
    path: /^\/api\/digest$/,
    handler: async (req, res) => {
      if (rateLimited(req)) throw new HttpError(429, 'Rate limit reached.');
      json(res, 200, { digest: await buildDigest() });
    },
  },
  { method: 'GET', path: /^\/api\/escalations$/, handler: (_q, res) => json(res, 200, getStore().escalations().slice().reverse()) },
  {
    method: 'GET',
    path: /^\/api\/escalations\/(\d+)$/,
    handler: (_q, res, m) => {
      const e = getStore().escalation(Number(m[1]));
      if (!e) throw new HttpError(404, 'No such ticket');
      json(res, 200, e);
    },
  },
  {
    method: 'POST',
    path: /^\/api\/escalations\/(\d+)\/answer$/,
    handler: async (req, res, m) => {
      const b = await readJson(req, z.object({ answer: z.string().min(1).max(8000), saveExample: z.boolean().optional() }));
      const store = getStore();
      const e = store.answerEscalation(Number(m[1]), b.answer);
      if (b.saveExample) store.addExample({ question: e.question, answer: b.answer, source: 'analyst' });
      json(res, 200, e);
    },
  },
  { method: 'GET', path: /^\/api\/terms$/, handler: (_q, res) => json(res, 200, { terms: getStore().terms(), examples: getStore().examples() }) },
  {
    method: 'DELETE',
    path: /^\/api\/terms\/(\d+)$/,
    handler: (_q, res, m) => json(res, 200, { removed: getStore().removeTerm(Number(m[1])) }),
  },
  { method: 'GET', path: /^\/api\/insights$/, handler: (_q, res) => json(res, 200, usageInsights()) },
];

// ---------- static files ----------

async function serveStatic(pathname: string, res: ServerResponse) {
  const file = STATIC[pathname] ?? join(PUBLIC, normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!STATIC[pathname] && !file.startsWith(PUBLIC)) throw new HttpError(404, 'Not found');
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    // Single-page app: unknown non-API paths get the shell.
    const body = await readFile(join(PUBLIC, 'index.html'));
    res.writeHead(200, { 'Content-Type': TYPES['.html']! });
    res.end(body);
  }
}

// ---------- server ----------

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Marketing Ops Agent", charset="UTF-8"' });
      return res.end('Password required');
    }
    if (url.pathname.startsWith('/api/')) {
      const route = routes.find((r) => r.method === req.method && r.path.test(url.pathname));
      if (!route) throw new HttpError(404, 'Not found');
      return await route.handler(req, res, url.pathname.match(route.path)!);
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    return await serveStatic(url.pathname, res);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (!res.headersSent) json(res, status, { error: e instanceof Error ? e.message : String(e) });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`Marketing Ops Agent UI on http://localhost:${PORT} · model ${modelLabel()}${PASSWORD ? ' · password protected' : ''}`);
});
