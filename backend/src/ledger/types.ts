/**
 * THE LEVEL LEDGER — types and the frozen method (`research/hypotheses/L-001-level-ledger.md`).
 *
 * A level is recorded when it is published, before anything after it is seen,
 * and graded later from closed bars that opened at or after its `knownAt`.
 * Only derived data is stored: the label, the touch and break instants, the
 * window and its coverage. Raw bars are never persisted.
 */
import { createHash } from 'node:crypto';

/** Bump on any change to a definition. A change after outcomes were viewed is L-002. */
export const LEDGER_RULES_VERSION = 'level-ledger-rules/1';

/** Fixed in L-001. `levelLedger.test.ts` requires each value to appear in the hypothesis file. */
export const LEDGER_PARAMS = Object.freeze({
  windowMinutes: 60,
  touchTicks: 2,
  breakTicks: 10,
  barMinutes: 1,
});

export const LEDGER_METHOD_VERSION = `${LEDGER_RULES_VERSION}:${createHash('sha256')
  .update(JSON.stringify({ rules: LEDGER_RULES_VERSION, params: Object.entries(LEDGER_PARAMS).sort() }))
  .digest('hex').slice(0, 16)}`;

export const LEVEL_TYPES = ['CALL_WALL', 'PUT_WALL', 'CALL_WALL_0DTE', 'PUT_WALL_0DTE', 'PDH', 'PDL', 'SWEEP_RECLAIM', 'SMT'] as const;
export type LevelType = (typeof LEVEL_TYPES)[number];

export type LevelSide = 'RESISTANCE' | 'SUPPORT';

export interface LevelEvent {
  /** SHA-256 of the canonical content below. The same level published twice is one row. */
  id: string;
  symbol: string;
  levelType: LevelType;
  price: number;
  side: LevelSide;
  /** The price the side was judged against at `knownAt`. */
  refPrice: number;
  tickSize: number;
  /** Epoch ms: the close (or chain time) that made the level knowable. */
  knownAt: number;
  windowMinutes: number;
  methodVersion: string;
  /** Which feed produced the level, e.g. `cboe_options` or `USER_IMPORT`. */
  source: string;
  /** The DISPLAY/PERSIST class of that source as registered. Never PROHIBITED. */
  rightsClass: 'PERMITTED' | 'UNVERIFIED';
}

export type OutcomeLabel = 'HELD' | 'BROKE' | 'UNTESTED' | 'GAP';

export interface LevelOutcome {
  eventId: string;
  label: OutcomeLabel;
  /** Close of the first touching bar; null when untouched or a gap preceded any touch. */
  touchAt: number | null;
  /** Close of the breaking bar; non-null only for BROKE. */
  breakAt: number | null;
  windowStart: number;
  windowEnd: number;
  /** Regular-session minutes the window expected. */
  barsExpected: number;
  barsSeen: number;
  missingMinutes: number;
  /** Required for GAP; why it could not be graded. */
  reason: string | null;
  /** Which bar feed the grade read. */
  barSource: string;
  methodVersion: string;
  gradedAt: number;
}

export function eventIdOf(c: Omit<LevelEvent, 'id'>): string {
  const canonical = JSON.stringify([
    c.symbol, c.levelType, c.price, c.side, c.refPrice, c.tickSize, c.knownAt,
    c.windowMinutes, c.methodVersion, c.source, c.rightsClass,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/** What every ledger store does. Both stores are held to the same answers by the pg suite. */
export interface LedgerStore {
  readonly kind: 'memory' | 'supabase';
  /** Insert if absent. Content is the id, so a duplicate is the same level. */
  publish(e: LevelEvent): Promise<'inserted' | 'duplicate'>;
  /** Events with no outcome whose `knownAt` is at or after `sinceMs`, oldest first. */
  listUngraded(sinceMs: number, limit: number): Promise<LevelEvent[]>;
  /** Write-once. A second outcome for the same event is refused, never overwritten. */
  writeOutcome(o: LevelOutcome): Promise<'inserted' | 'duplicate'>;
  listEvents(): Promise<LevelEvent[]>;
  listOutcomes(): Promise<LevelOutcome[]>;
}
