/**
 * The ledger's published aggregates. One pure function, shared by both stores,
 * so there is no second copy of the arithmetic to drift.
 *
 * n is HELD + BROKE. UNTESTED, GAP and pending are counted and shown, and are
 * excluded from the rate. No rate and no interval below `MIN_PUBLISHABLE_SAMPLE`.
 */
import { minutesEt } from '../market/civil';
import { MIN_PUBLISHABLE_SAMPLE } from '../persistence/types';
import { wilsonInterval } from '../research/walkForward';
import { LevelEvent, LevelOutcome } from './types';

export type Killzone = 'NY_AM' | 'NY_LUNCH' | 'NY_PM' | 'OUTSIDE_RTH';

export function killzoneOf(knownAt: number): Killzone {
  const m = minutesEt(knownAt);
  if (m === null) return 'OUTSIDE_RTH';
  if (m >= 570 && m < 720) return 'NY_AM';
  if (m >= 720 && m < 810) return 'NY_LUNCH';
  if (m >= 810 && m < 960) return 'NY_PM';
  return 'OUTSIDE_RTH';
}

export interface LedgerRow {
  levelType: string;
  symbol: string;
  windowMinutes: number;
  killzone: Killzone;
  methodVersion: string;
  published: number;
  pending: number;
  held: number;
  broke: number;
  untested: number;
  gaps: number;
  missingMinutes: number;
  n: number;
  minSample: number;
  holdRate: number | null;
  wilson95: { low: number; high: number } | null;
  /** Null when a rate is published; otherwise why not, with the progress toward it. */
  suppressed: string | null;
}

export interface LedgerMiss {
  eventId: string;
  symbol: string;
  levelType: string;
  price: number;
  side: string;
  knownAt: number;
  breakAt: number;
}

export interface LedgerReport {
  rows: LedgerRow[];
  recentMisses: LedgerMiss[];
  totals: { published: number; graded: number; pending: number; gaps: number };
  minSample: number;
}

export const progressText = (n: number, min = MIN_PUBLISHABLE_SAMPLE) => `n=${n} of ${min} — no rate yet`;

export function ledgerReport(events: readonly LevelEvent[], outcomes: readonly LevelOutcome[], misses = 10): LedgerReport {
  const byEvent = new Map(outcomes.map((o) => [o.eventId, o]));
  const rows = new Map<string, LedgerRow>();
  const missList: LedgerMiss[] = [];
  let graded = 0, pending = 0, gaps = 0;
  for (const e of events) {
    const kz = killzoneOf(e.knownAt);
    const key = [e.levelType, e.symbol, e.windowMinutes, kz, e.methodVersion].join('|');
    let row = rows.get(key);
    if (row === undefined) {
      row = {
        levelType: e.levelType, symbol: e.symbol, windowMinutes: e.windowMinutes, killzone: kz, methodVersion: e.methodVersion,
        published: 0, pending: 0, held: 0, broke: 0, untested: 0, gaps: 0, missingMinutes: 0,
        n: 0, minSample: MIN_PUBLISHABLE_SAMPLE, holdRate: null, wilson95: null, suppressed: null,
      };
      rows.set(key, row);
    }
    row.published++;
    const o = byEvent.get(e.id);
    if (o === undefined) { row.pending++; pending++; continue; }
    graded++;
    row.missingMinutes += o.missingMinutes;
    if (o.label === 'HELD') row.held++;
    else if (o.label === 'BROKE') {
      row.broke++;
      if (o.breakAt !== null) missList.push({ eventId: e.id, symbol: e.symbol, levelType: e.levelType, price: e.price, side: e.side, knownAt: e.knownAt, breakAt: o.breakAt });
    } else if (o.label === 'UNTESTED') row.untested++;
    else { row.gaps++; gaps++; }
  }
  for (const row of rows.values()) {
    row.n = row.held + row.broke;
    if (row.n >= MIN_PUBLISHABLE_SAMPLE) {
      row.holdRate = row.held / row.n;
      row.wilson95 = wilsonInterval(row.held, row.n);
    } else {
      row.suppressed = `INSUFFICIENT_SAMPLE: ${progressText(row.n)}`;
    }
  }
  missList.sort((a, b) => b.breakAt - a.breakAt || (a.eventId < b.eventId ? -1 : 1));
  const sorted = [...rows.values()].sort((a, b) =>
    a.symbol.localeCompare(b.symbol) || a.levelType.localeCompare(b.levelType) || a.killzone.localeCompare(b.killzone) || a.methodVersion.localeCompare(b.methodVersion));
  return {
    rows: sorted,
    recentMisses: missList.slice(0, misses),
    totals: { published: events.length, graded, pending, gaps },
    minSample: MIN_PUBLISHABLE_SAMPLE,
  };
}
