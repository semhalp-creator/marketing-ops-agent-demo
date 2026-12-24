/**
 * Persistence for what the team teaches the agent and what it hands off to the analyst.
 * One interface, one local JSON-file backend. A hosted deployment would add a Redis/Postgres backend
 * behind the same interface (see README "What we'd build next").
 */
import { FileStore } from './file.ts';

export interface Term {
  id: number;
  term: string;
  definition: string;
  author: string;
  createdAt: string;
}

export interface Example {
  id: number;
  question: string;
  answer: string;
  source: 'analyst';
  createdAt: string;
}

export interface Escalation {
  id: number;
  question: string;
  reason: string;
  agentDraft: string;
  status: 'open' | 'answered';
  requester: string;
  analystAnswer?: string;
  answeredAt?: string;
  createdAt: string;
}

export interface Feedback {
  id: number;
  logId: number;
  rating: 1 | -1;
  comment?: string;
  createdAt: string;
}

export interface LogEntry {
  id: number;
  at: string;
  question: string;
  model: string;
  tools: string[];
  steps: number;
  latencyMs: number;
  verified: boolean;
  repaired: boolean;
  escalationId?: number;
  error?: string;
}

export interface Store {
  terms(): Term[];
  addTerm(t: Omit<Term, 'id' | 'createdAt'>): Term;
  removeTerm(id: number): boolean;

  examples(): Example[];
  addExample(e: Omit<Example, 'id' | 'createdAt'>): Example;

  escalations(): Escalation[];
  escalation(id: number): Escalation | undefined;
  addEscalation(e: Omit<Escalation, 'id' | 'createdAt' | 'status'>): Escalation;
  answerEscalation(id: number, answer: string): Escalation;

  addFeedback(f: Omit<Feedback, 'id' | 'createdAt'>): Feedback;
  feedback(): Feedback[];

  log(entry: Omit<LogEntry, 'id' | 'at'>): LogEntry;
  logs(): LogEntry[];
}

let store: Store | undefined;

export function getStore(): Store {
  store ??= new FileStore();
  return store;
}

/** For tests: swap in an isolated store. */
export function setStore(s: Store): void {
  store = s;
}
