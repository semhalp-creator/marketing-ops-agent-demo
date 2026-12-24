/**
 * Read-only access to the warehouse (a single SQLite file).
 * node:sqlite is synchronous; the DB is tiny, so every query returns in a few ms.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { config } from './config.ts';

let db: DatabaseSync | undefined;

export function getDb(): DatabaseSync {
  db ??= new DatabaseSync(config.DB_PATH, { readOnly: true });
  return db;
}

export function queryAll<T = Record<string, unknown>>(sql: string, params: SQLInputValue[] = []): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

export function queryOne<T = Record<string, unknown>>(sql: string, params: SQLInputValue[] = []): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

let range: { min: string; max: string } | undefined;

/** First and last date present in ads_daily. */
export function dataRange(): { min: string; max: string } {
  range ??= queryOne<{ min: string; max: string }>('SELECT MIN(date) AS min, MAX(date) AS max FROM ads_daily')!;
  return range;
}
