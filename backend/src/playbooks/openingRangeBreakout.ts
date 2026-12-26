/**
 * P-001 — opening-range breakout (Zarattini and Aziz, SSRN 2023), as a hypothesis.
 *
 * The rule is written in `research/hypotheses/P-001-opening-range-breakout.md`
 * and pinned by hash there; this file implements it and nothing else. It is a
 * pure, clock-free function over closed 1-minute bars. Nothing here is evidence
 * of an edge: no real bar file has been run through it.
 *
 * Per regular session D (the calendar decides the bounds; a half day closes at
 * 13:00):
 *   opening range = the first five 1-minute bars (closedAt open+1m … open+5m),
 *                   aggregated to one 5-minute bar: o of the first, c of the
 *                   fifth, the max high and the min low
 *   side          = 5-minute close above its open LONG, below SHORT, equal no
 *                   trade                                    → ORB_SIGNAL at open+5m
 *   entry         = the open of the next 1-minute bar (09:35)
 *   stop          = the opposite end of the opening range; no target
 *   exit          = the first bar from the entry bar on that touches the stop,
 *                   else the close of the bar closing at the published close
 *                                                             → ORB_OUTCOME
 *
 * Two choices the file leaves open, both made in the unflattering direction:
 * - A stop touched by a bar that OPENS through it fills at that open, not at
 *   the stop (a gap is paid in full). Every other touch fills at the stop.
 * - An entry at or through its own stop has no positive risk, so R is not
 *   defined: the session is ORB_UNMEASURABLE rather than graded.
 *
 * Net R uses the shared cost model (`research/costModel.ts`), the convention
 * the backtester and `setupOutcome` use: (side × (exit − entry) − cost) /
 * (|entry − stop| + cost), so a stop at the stop is exactly −1R net. Gross R is
 * side × (exit − entry) / |entry − stop|. The cost and the instrument's tick
 * spec are supplied by the run; neither has a default.
 *
 * A missing minute anywhere from the open to the exit is never filled: the
 * session is ORB_GAP, known at the closedAt of the first bar after the missing
 * instant, so a run over a prefix of the bars equals the full run cut at the
 * prefix's last close. A missing minute after the exit changes nothing.
 */
import { Bar } from '../market/bar';
import { marketDateOf } from '../flow-engine/calendar';
import { regularSessionInstants } from '../market/session';
import { MIN_PUBLISHABLE_SAMPLE } from '../persistence/types';
import { CostModel, CostInstrument, costModelRefusals, instrumentRefusals, costPricePerUnit } from '../research/costModel';

/** Bump on any change to what this file decides. Pinned in `playbookHypotheses.test.ts`. */
export const OPENING_RANGE_RULES_VERSION = 'opening-range-breakout-rules/1';
export const P001_HYPOTHESIS = 'research/hypotheses/P-001-opening-range-breakout.md';
/** The file names its instruments; anything else is refused, not quietly run. */
export const P001_INSTRUMENTS: readonly string[] = ['SPY', 'QQQ'];

const MINUTE_MS = 60_000;
const RANGE_MINUTES = 5;

export type Side = 'LONG' | 'SHORT';

export type OpeningRangeEvent =
  | { kind: 'ORB_SIGNAL'; date: string; knownAt: number; side: Side | 'NO_TRADE';
      rangeOpen: number; rangeClose: number; rangeHigh: number; rangeLow: number }
  | { kind: 'ORB_OUTCOME'; date: string; knownAt: number; side: Side; entry: number; stop: number; exit: number;
      exitReason: 'STOP' | 'CLOSE'; riskPerUnit: number; costPerUnit: number; grossR: number; netR: number }
  | { kind: 'ORB_GAP'; date: string; knownAt: number; reason: string }
  | { kind: 'ORB_UNMEASURABLE'; date: string; knownAt: number; reason: string };

export interface OpeningRangeParams {
  /** Round-trip cost per unit. Required: no default. */
  costs: CostModel;
  /** The instrument's tick size, tick value and point value. Required: no default. */
  instrument: CostInstrument;
}

export function openingRangeRefusals(bars: readonly Bar[], p: Partial<OpeningRangeParams>): string[] {
  const out = [...costModelRefusals(p.costs), ...instrumentRefusals(p.instrument)];
  const symbols = [...new Set(bars.map((b) => b.symbol))].sort();
  if (symbols.length > 1) out.push(`one symbol per run; got ${symbols.join(', ')}`);
  for (const s of symbols) {
    if (!P001_INSTRUMENTS.includes(s)) out.push(`P-001 is registered for ${P001_INSTRUMENTS.join(' and ')} only; got ${s}`);
  }
  if (bars.some((b) => b.tf !== '1m')) out.push('1-minute bars only');
  return out;
}

/**
 * The events, in knownAt order. Throws on refusals, which callers check first
 * with `openingRangeRefusals`.
 */
export function detectOpeningRangeBreakout(bars: readonly Bar[], p: Partial<OpeningRangeParams>): OpeningRangeEvent[] {
  const refusals = openingRangeRefusals(bars, p);
  if (refusals.length) throw new Error(refusals.join('; '));
  const costRes = costPricePerUnit(p.costs as CostModel, p.instrument as CostInstrument);
  if (!costRes.ok) throw new Error(costRes.reasons.join('; '));
  const cost = costRes.value;

  const byClose = new Map<number, Bar>();
  for (const b of bars) byClose.set(b.closedAt, b);
  const closes = [...byClose.keys()].sort((a, b) => a - b);
  /** closedAt of the first bar strictly after t, or null when the data stops first. */
  const firstAfter = (t: number): number | null => {
    let lo = 0, hi = closes.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (closes[m]! <= t) lo = m + 1; else hi = m; }
    return lo < closes.length ? closes[lo]! : null;
  };
  const dates = [...new Set(bars.map((b) => marketDateOf(b.tOpen)).filter((d): d is string => d !== null))].sort();

  const out: OpeningRangeEvent[] = [];
  for (const date of dates) {
    const s = regularSessionInstants(date);
    if (!s.ok) continue; // weekend or holiday bars, or a date past coverage: no session to measure
    const minutes = (s.close - s.open) / MINUTE_MS;
    const at = (i: number) => s.open + (i + 1) * MINUTE_MS; // closedAt of minute i
    const gap = (i: number) => {
      const k = firstAfter(at(i));
      if (k !== null) out.push({ kind: 'ORB_GAP', date, knownAt: k, reason: `no bar closing at ${new Date(at(i)).toISOString()} (minute ${i + 1} of the session), before the exit` });
    };

    const range: Bar[] = [];
    let missing = -1;
    for (let i = 0; i < RANGE_MINUTES; i++) {
      const b = byClose.get(at(i));
      if (!b) { missing = i; break; }
      range.push(b);
    }
    if (missing >= 0) { gap(missing); continue; }
    const rangeOpen = range[0]!.o;
    const rangeClose = range[RANGE_MINUTES - 1]!.c;
    const rangeHigh = Math.max(...range.map((b) => b.h));
    const rangeLow = Math.min(...range.map((b) => b.l));
    const side: Side | 'NO_TRADE' = rangeClose > rangeOpen ? 'LONG' : rangeClose < rangeOpen ? 'SHORT' : 'NO_TRADE';
    out.push({ kind: 'ORB_SIGNAL', date, knownAt: at(RANGE_MINUTES - 1), side, rangeOpen, rangeClose, rangeHigh, rangeLow });
    if (side === 'NO_TRADE') continue;

    const entryBar = byClose.get(at(RANGE_MINUTES));
    if (!entryBar) { gap(RANGE_MINUTES); continue; }
    const entry = entryBar.o;
    const stop = side === 'LONG' ? rangeLow : rangeHigh;
    const sign = side === 'LONG' ? 1 : -1;
    const risk = sign * (entry - stop);
    if (!(risk > 0)) {
      out.push({ kind: 'ORB_UNMEASURABLE', date, knownAt: entryBar.closedAt,
        reason: `entry ${entry} is at or through its stop ${stop}: the risk is not positive, so R is not defined` });
      continue;
    }

    let decided = false;
    for (let i = RANGE_MINUTES; i < minutes; i++) {
      const b = byClose.get(at(i));
      if (!b) { gap(i); decided = true; break; }
      const touched = side === 'LONG' ? b.l <= stop : b.h >= stop;
      const last = i === minutes - 1;
      if (!touched && !last) continue;
      const exit = touched ? (side === 'LONG' ? Math.min(b.o, stop) : Math.max(b.o, stop)) : b.c;
      const move = sign * (exit - entry);
      out.push({
        kind: 'ORB_OUTCOME', date, knownAt: b.closedAt, side, entry, stop, exit,
        exitReason: touched ? 'STOP' : 'CLOSE', riskPerUnit: risk, costPerUnit: cost,
        grossR: move / risk, netR: (move - cost) / (risk + cost),
      });
      decided = true;
      break;
    }
    if (!decided) throw new Error(`unreachable: session ${date} had no exit bar`);
  }
  return out.sort((a, b) => a.knownAt - b.knownAt || a.kind.localeCompare(b.kind));
}

export interface OpeningRangeSummary {
  rulesVersion: string;
  hypothesis: string;
  symbol: string | null;
  signals: number;
  noTrade: number;
  gaps: number;
  unmeasurable: number;
  /** Graded sessions (ORB_OUTCOME). */
  measured: number;
  minSample: number;
  /** Share of graded sessions with net R > 0; null below `minSample`. */
  netWinRate: number | null;
  /** Wilson 95% interval for `netWinRate`; null below `minSample`. */
  netWinRateInterval: [number, number] | null;
  /** Null below `minSample`. */
  meanGrossR: number | null;
  /** Null below `minSample`. */
  meanNetR: number | null;
  suppressedReason: string | null;
}

export function summariseOpeningRangeBreakout(events: readonly OpeningRangeEvent[], symbol: string | null = null): OpeningRangeSummary {
  const outcomes = events.filter((e): e is Extract<OpeningRangeEvent, { kind: 'ORB_OUTCOME' }> => e.kind === 'ORB_OUTCOME');
  const n = outcomes.length;
  const enough = n >= MIN_PUBLISHABLE_SAMPLE;
  let rate: number | null = null, interval: [number, number] | null = null;
  let meanGrossR: number | null = null, meanNetR: number | null = null;
  if (enough) {
    rate = outcomes.filter((o) => o.netR > 0).length / n;
    const z = 1.96, z2 = z * z;
    const centre = (rate + z2 / (2 * n)) / (1 + z2 / n);
    const half = (z * Math.sqrt((rate * (1 - rate)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
    interval = [centre - half, centre + half];
    meanGrossR = outcomes.reduce((s, o) => s + o.grossR, 0) / n;
    meanNetR = outcomes.reduce((s, o) => s + o.netR, 0) / n;
  }
  return {
    rulesVersion: OPENING_RANGE_RULES_VERSION,
    hypothesis: P001_HYPOTHESIS,
    symbol,
    signals: events.filter((e) => e.kind === 'ORB_SIGNAL' && e.side !== 'NO_TRADE').length,
    noTrade: events.filter((e) => e.kind === 'ORB_SIGNAL' && e.side === 'NO_TRADE').length,
    gaps: events.filter((e) => e.kind === 'ORB_GAP').length,
    unmeasurable: events.filter((e) => e.kind === 'ORB_UNMEASURABLE').length,
    measured: n,
    minSample: MIN_PUBLISHABLE_SAMPLE,
    netWinRate: rate, netWinRateInterval: interval, meanGrossR, meanNetR,
    suppressedReason: enough ? null : `n=${n} of ${MIN_PUBLISHABLE_SAMPLE} graded sessions — no rate yet`,
  };
}
