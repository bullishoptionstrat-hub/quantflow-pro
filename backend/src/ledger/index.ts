/**
 * The ledger's store selection, the same rule as the signal history: Supabase
 * when it is configured, memory otherwise, and `/api/ledger` says which and
 * what that costs. A silent fallback would let an operator learn the ledger was
 * never durable at the moment they first go looking for it.
 *
 * No bar source exists on a live deployment yet (intraday bars are blocked on
 * the vendor host), so no grader runs here and the route says so. Levels can be
 * published; none can be graded until a `BarSource` is supplied.
 */
import { createClient } from '@supabase/supabase-js';
import { boundedFetch } from '../persistence/boundedFetch';
import { InMemoryLedgerStore } from './memoryStore';
import { SupabaseLedgerStore } from './supabaseStore';
import type { LedgerStore } from './types';

let store: LedgerStore | undefined;
let reason = '';

export function initLedgerStore(env: NodeJS.ProcessEnv = process.env): LedgerStore {
  if (store) return store;
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY) {
    store = new SupabaseLedgerStore(createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: boundedFetch() },
    }));
    reason = 'Supabase is configured; the ledger survives restarts if its key can write level_events (see history on /api/health for the key check).';
  } else {
    store = new InMemoryLedgerStore();
    reason = 'SUPABASE_URL / SUPABASE_SERVICE_KEY are not set, so the ledger is in-memory and is LOST on every restart.';
  }
  return store;
}

export function getLedgerStore(): LedgerStore | undefined { return store; }
export function describeLedgerStore(): { kind: LedgerStore['kind'] | null; reason: string } {
  return { kind: store?.kind ?? null, reason: store ? reason : 'The ledger store has not been initialised.' };
}

/** The bar feed the grader reads. None exists on a live deployment today. */
export const LIVE_BAR_SOURCE: null = null;
export const NO_BAR_SOURCE_REASON =
  'No intraday bar source is configured, so no level can be graded. Levels may be published; each waits as pending, and nothing is graded from a guess.';

export function __resetLedgerForTests(): void { store = undefined; reason = ''; }

export * from './types';
export { buildLevelEvent, levelInputRefusals } from './publish';
export { gradeLevel, LevelGrader, expectedMinutes, type BarSource } from './grade';
export { ledgerReport, killzoneOf, progressText } from './report';
