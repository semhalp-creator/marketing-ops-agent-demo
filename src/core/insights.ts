/**
 * Usage insights from the question log, feedback and escalations: is the agent used, trusted,
 * and what can't it do yet? Shared by `./ask insights` and the web UI.
 */
import { getStore } from './store/index.ts';

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};

export function usageInsights() {
  const store = getStore();
  const logs = store.logs();
  // One rating per answer: the latest click counts (people change their mind or click twice).
  const feedback = [...new Map(store.feedback().map((f) => [f.logId, f])).values()];
  const escalations = store.escalations();
  const n = logs.length;
  const share = (k: number) => (n ? Math.round((k / n) * 100) : 0);

  const perDay = new Map<string, number>();
  for (const l of logs) perDay.set(l.at.slice(0, 10), (perDay.get(l.at.slice(0, 10)) ?? 0) + 1);
  const toolUse = new Map<string, number>();
  for (const l of logs) for (const t of new Set(l.tools)) toolUse.set(t, (toolUse.get(t) ?? 0) + 1);

  return {
    questions: n,
    verifiedFirstTryPct: share(logs.filter((l) => l.verified && !l.repaired).length),
    repairedPct: share(logs.filter((l) => l.repaired).length),
    unverifiedPct: share(logs.filter((l) => !l.verified).length),
    escalatedPct: share(logs.filter((l) => l.escalationId).length),
    openEscalations: escalations.filter((e) => e.status === 'open').length,
    medianLatencySec: Math.round(median(logs.map((l) => l.latencyMs)) / 100) / 10,
    thumbsUp: feedback.filter((f) => f.rating === 1).length,
    thumbsDown: feedback.filter((f) => f.rating === -1).length,
    perDay: [...perDay.entries()].map(([day, count]) => ({ day, count })),
    toolUse: [...toolUse.entries()].sort((a, b) => b[1] - a[1]).map(([tool, count]) => ({ tool, count })),
    downvoted: feedback
      .filter((f) => f.rating === -1)
      .map((f) => ({ logId: f.logId, question: logs.find((l) => l.id === f.logId)?.question ?? '', comment: f.comment ?? '' })),
    escalationReasons: escalations.slice(-10).reverse().map((e) => ({ id: e.id, question: e.question, reason: e.reason, status: e.status })),
    recent: logs.slice(-15).reverse().map((l) => ({ id: l.id, at: l.at, question: l.question, model: l.model, verified: l.verified, repaired: l.repaired, escalationId: l.escalationId ?? null, latencySec: Math.round(l.latencyMs / 100) / 10 })),
  };
}
