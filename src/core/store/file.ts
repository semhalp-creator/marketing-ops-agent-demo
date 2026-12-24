/**
 * Local JSON-file store (.data/store.json + .data/log.jsonl). Synchronous and simple on purpose:
 * one user at a time on a laptop. Writes go to a temp file and are renamed, so a crash never leaves
 * half-written JSON.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.ts';
import type { Escalation, Example, Feedback, LogEntry, Store, Term } from './index.ts';

interface Data {
  terms: Term[];
  examples: Example[];
  escalations: Escalation[];
  feedback: Feedback[];
  seq: number;
}

const empty = (): Data => ({ terms: [], examples: [], escalations: [], feedback: [], seq: 0 });

export class FileStore implements Store {
  private file: string;
  private logFile: string;

  constructor(private dir: string = config.DATA_DIR) {
    this.file = join(dir, 'store.json');
    this.logFile = join(dir, 'log.jsonl');
  }

  private read(): Data {
    if (!existsSync(this.file)) return empty();
    return { ...empty(), ...(JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Data>) };
  }

  private write(d: Data): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(d, null, 2));
    renameSync(tmp, this.file);
  }

  private mutate<T>(fn: (d: Data, nextId: () => number) => T): T {
    const d = this.read();
    const out = fn(d, () => ++d.seq);
    this.write(d);
    return out;
  }

  private now() {
    return new Date().toISOString();
  }

  terms() {
    return this.read().terms;
  }
  addTerm(t: Omit<Term, 'id' | 'createdAt'>) {
    return this.mutate((d, id) => {
      // Re-teaching a term replaces the old definition.
      d.terms = d.terms.filter((x) => x.term.toLowerCase() !== t.term.toLowerCase());
      const term = { ...t, id: id(), createdAt: this.now() };
      d.terms.push(term);
      return term;
    });
  }
  removeTerm(id: number) {
    return this.mutate((d) => {
      const before = d.terms.length;
      d.terms = d.terms.filter((t) => t.id !== id);
      return d.terms.length < before;
    });
  }

  examples() {
    return this.read().examples;
  }
  addExample(e: Omit<Example, 'id' | 'createdAt'>) {
    return this.mutate((d, id) => {
      const ex = { ...e, id: id(), createdAt: this.now() };
      d.examples.push(ex);
      return ex;
    });
  }

  escalations() {
    return this.read().escalations;
  }
  escalation(id: number) {
    return this.read().escalations.find((e) => e.id === id);
  }
  addEscalation(e: Omit<Escalation, 'id' | 'createdAt' | 'status'>) {
    return this.mutate((d, id) => {
      const esc: Escalation = { ...e, id: id(), status: 'open', createdAt: this.now() };
      d.escalations.push(esc);
      return esc;
    });
  }
  answerEscalation(id: number, answer: string) {
    return this.mutate((d) => {
      const e = d.escalations.find((x) => x.id === id);
      if (!e) throw new Error(`No escalation #${id}.`);
      e.status = 'answered';
      e.analystAnswer = answer;
      e.answeredAt = this.now();
      return e;
    });
  }

  addFeedback(f: Omit<Feedback, 'id' | 'createdAt'>) {
    return this.mutate((d, id) => {
      const fb = { ...f, id: id(), createdAt: this.now() };
      d.feedback.push(fb);
      return fb;
    });
  }
  feedback() {
    return this.read().feedback;
  }

  log(entry: Omit<LogEntry, 'id' | 'at'>): LogEntry {
    mkdirSync(this.dir, { recursive: true });
    const id = this.logs().length + 1;
    const e = { id, at: this.now(), ...entry };
    appendFileSync(this.logFile, JSON.stringify(e) + '\n');
    return e;
  }
  logs(): LogEntry[] {
    if (!existsSync(this.logFile)) return [];
    return readFileSync(this.logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LogEntry);
  }
}
