/**
 * The grader: L-001's rule, applied after the fact to closed 1-minute bars.
 *
 * Pure and clock-free. Reads only bars that opened at or after `knownAt` and
 * closed by the window's end — never the bar that made the level knowable.
 * Waits until the bar source's data reaches the window's end. A missing
 * expected minute makes the outcome a GAP unless a break preceded it; a gap is
 * recorded, never dropped and never graded.
 */
import { Bar } from '../market/bar';
import { marketDateOf } from '../market/civil';
import { regularSessionInstants } from '../market/session';
import { LEDGER_PARAMS, LevelEvent, LevelOutcome, LedgerStore } from './types';

const MIN = 60_000;

/** A feed of closed bars. `asOf` is the close of the newest bar it holds for the symbol. */
export interface BarSource {
  readonly name: string;
  read(symbol: string, fromMs: number, toMs: number): { bars: readonly Bar[]; asOf: number } | null;
}

/**
 * Bar opens the window expects: regular-session minutes from the calendar.
 * This is the look-ahead guard: the first expected open is `knownAt` rounded
 * UP to the minute, so the bar that made the level knowable — and any bar
 * before it — is never read, and the last expected bar closes by the window end.
 */
export function expectedMinutes(knownAt: number, windowEnd: number): { opens: number[]; reason: string | null } {
  const first = Math.ceil(knownAt / MIN) * MIN;
  const opens: number[] = [];
  const dates = new Set<string>();
  for (let t = first; t + MIN <= windowEnd; t += MIN) {
    const d = marketDateOf(t);
    if (d === null) return { opens: [], reason: `the market date of ${new Date(t).toISOString()} cannot be read` };
    dates.add(d);
    const s = regularSessionInstants(d);
    if (!s.ok) {
      if (s.unknown) return { opens: [], reason: `the calendar cannot answer for ${d}: ${s.why}` };
      continue;
    }
    if (t >= s.open && t + MIN <= s.close) opens.push(t);
  }
  if (opens.length === 0) return { opens, reason: `no regular-session minute falls in the window (${[...dates].join(', ')})` };
  return { opens, reason: null };
}

export function gradeLevel(e: LevelEvent, bars: readonly Bar[], dataAsOf: number, barSource: string, gradedAt: number): LevelOutcome | 'PENDING' {
  const windowStart = e.knownAt;
  const windowEnd = e.knownAt + e.windowMinutes * MIN;
  if (dataAsOf < windowEnd) return 'PENDING';

  const base = {
    eventId: e.id, windowStart, windowEnd, barSource, methodVersion: e.methodVersion, gradedAt,
  };
  const exp = expectedMinutes(windowStart, windowEnd);
  if (exp.reason !== null) {
    return { ...base, label: 'GAP', touchAt: null, breakAt: null, barsExpected: 0, barsSeen: 0, missingMinutes: 0, reason: exp.reason };
  }

  const byOpen = new Map<number, Bar>();
  for (const b of bars) {
    if (b.symbol !== e.symbol || b.tf !== '1m' || b.closedAt !== b.tOpen + MIN) continue;
    byOpen.set(b.tOpen, b);
  }

  const touchTol = LEDGER_PARAMS.touchTicks * e.tickSize;
  const breakDist = LEDGER_PARAMS.breakTicks * e.tickSize;
  let touchAt: number | null = null;
  let breakAt: number | null = null;
  let seen = 0, missing = 0, gapFirst = false;
  for (const t of exp.opens) {
    const b = byOpen.get(t);
    if (b === undefined) {
      missing++;
      gapFirst = gapFirst || breakAt === null;
      continue;
    }
    seen++;
    if (gapFirst || breakAt !== null) continue;
    const touched = e.side === 'RESISTANCE' ? b.h >= e.price - touchTol : b.l <= e.price + touchTol;
    const broke = e.side === 'RESISTANCE' ? b.c >= e.price + breakDist : b.c <= e.price - breakDist;
    if (touched && touchAt === null) touchAt = b.closedAt;
    if (broke) breakAt = b.closedAt;
  }

  const counts = { barsExpected: exp.opens.length, barsSeen: seen, missingMinutes: missing };
  if (breakAt !== null) return { ...base, ...counts, label: 'BROKE', touchAt, breakAt, reason: null };
  if (missing > 0) {
    return { ...base, ...counts, label: 'GAP', touchAt, breakAt: null, reason: `${missing} of ${exp.opens.length} expected minutes have no bar from ${barSource}` };
  }
  return { ...base, ...counts, label: touchAt !== null ? 'HELD' : 'UNTESTED', touchAt, breakAt: null, reason: null };
}

export interface GradeTickReport { examined: number; graded: number; pending: number; unreadable: number; writeFailures: number }

/**
 * Grades whatever has come due. Events older than `lookbackMs` are not asked
 * about; events with no data at all are counted as unreadable, not graded.
 */
export class LevelGrader {
  private inFlight = false;
  constructor(private readonly store: LedgerStore, private readonly source: BarSource, private readonly lookbackMs: number) {}

  async tick(now: number): Promise<GradeTickReport | null> {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      const r: GradeTickReport = { examined: 0, graded: 0, pending: 0, unreadable: 0, writeFailures: 0 };
      for (const e of await this.store.listUngraded(now - this.lookbackMs, 500)) {
        r.examined++;
        const end = e.knownAt + e.windowMinutes * MIN;
        const data = this.source.read(e.symbol, e.knownAt, end);
        if (data === null) { r.unreadable++; continue; }
        const o = gradeLevel(e, data.bars, data.asOf, this.source.name, now);
        if (o === 'PENDING') { r.pending++; continue; }
        try { await this.store.writeOutcome(o); r.graded++; } catch { r.writeFailures++; }
      }
      return r;
    } finally {
      this.inFlight = false;
    }
  }
}
