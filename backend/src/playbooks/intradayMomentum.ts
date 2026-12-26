/**
 * P-002 — intraday momentum (Gao, Han, Li and Zhou, JFE 2018), as a hypothesis.
 *
 * The rule is written in `research/hypotheses/P-002-intraday-momentum.md` and
 * pinned by hash there; this file implements it and nothing else. It is a
 * pure, clock-free function over closed 1-minute bars. Nothing here is evidence
 * of an edge: no real bar file has been run through it.
 *
 * Per regular session D (the calendar decides the bounds; a half day closes at
 * 13:00, so its last half hour is 12:30–13:00):
 *   prevClose = close of the bar whose closedAt is the previous session's close
 *   r1        = close(bar closedAt open+30m) / prevClose − 1   → IM_SIGNAL at open+30m
 *   entry     = close(bar closedAt close−30m)
 *   exit      = close(bar closedAt close)                       → IM_OUTCOME at close
 *   gross     = side × (exit / entry − 1), in basis points; net = gross − cost
 *
 * A required bar that is absent is never filled. The session is UNMEASURABLE,
 * known at the closedAt of the first bar after the missing instant, so a run
 * over a prefix of the bars equals the full run cut at the prefix's last close.
 * The round-trip cost has no default.
 */
import { Bar } from '../market/bar';
import { sessionOn, marketDateOf } from '../flow-engine/calendar';
import { regularSessionInstants } from '../market/session';
import { MIN_PUBLISHABLE_SAMPLE } from '../persistence/types';

/** Bump on any change to what this file decides. Pinned in `playbookHypotheses.test.ts`. */
export const INTRADAY_MOMENTUM_RULES_VERSION = 'intraday-momentum-rules/1';
export const P002_HYPOTHESIS = 'research/hypotheses/P-002-intraday-momentum.md';

const HALF_HOUR_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
/** How far back the previous session is looked for. Longer than any market closure. */
const MAX_LOOKBACK_DAYS = 10;

export type Side = 'LONG' | 'SHORT';

export type IntradayMomentumEvent =
  | { kind: 'IM_SIGNAL'; date: string; knownAt: number; side: Side | 'NO_SIGNAL'; prevClose: number; firstHalfClose: number; r1: number }
  | { kind: 'IM_OUTCOME'; date: string; knownAt: number; side: Side; entry: number; exit: number;
      lastHalfReturnBp: number; grossBp: number; netBp: number; hit: boolean }
  | { kind: 'IM_UNMEASURABLE'; date: string; knownAt: number; reason: string };

export interface IntradayMomentumParams {
  /** Round-trip cost in basis points of the entry price. Required: no default. */
  costBpRoundTrip: number;
}

export function intradayMomentumRefusals(bars: readonly Bar[], p: Partial<IntradayMomentumParams>): string[] {
  const out: string[] = [];
  if (typeof p.costBpRoundTrip !== 'number' || !Number.isFinite(p.costBpRoundTrip) || p.costBpRoundTrip < 0) {
    out.push('costBpRoundTrip is required: a finite, non-negative round-trip cost in basis points (no default)');
  }
  const symbols = new Set(bars.map((b) => b.symbol));
  if (symbols.size > 1) out.push(`one symbol per run; got ${[...symbols].sort().join(', ')}`);
  if (bars.some((b) => b.tf !== '1m')) out.push('1-minute bars only');
  return out;
}

function previousSession(date: string): { ok: true; date: string } | { ok: false; reason: string } {
  let t = Date.parse(`${date}T12:00:00Z`);
  for (let i = 0; i < MAX_LOOKBACK_DAYS; i++) {
    t -= DAY_MS;
    const d = new Date(t).toISOString().slice(0, 10);
    const s = sessionOn(d);
    if (s.kind === 'REGULAR' || s.kind === 'EARLY_CLOSE') return { ok: true, date: d };
    if (s.kind === 'UNKNOWN') return { ok: false, reason: `the calendar cannot say whether ${d} had a session (${s.basis})` };
  }
  return { ok: false, reason: `no session in the ${MAX_LOOKBACK_DAYS} days before ${date}` };
}

/**
 * The events, in knownAt order. Throws on refusals, which callers check first
 * with `intradayMomentumRefusals`.
 */
export function detectIntradayMomentum(bars: readonly Bar[], p: Partial<IntradayMomentumParams>): IntradayMomentumEvent[] {
  const refusals = intradayMomentumRefusals(bars, p);
  if (refusals.length) throw new Error(refusals.join('; '));
  const cost = p.costBpRoundTrip as number;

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

  const out: IntradayMomentumEvent[] = [];
  for (const date of dates) {
    const s = regularSessionInstants(date);
    if (!s.ok) continue; // weekend or holiday bars, or a date past coverage: no session to measure
    const firstBarOfDay = bars.filter((b) => marketDateOf(b.tOpen) === date).reduce((m, b) => Math.min(m, b.closedAt), Infinity);
    const unmeasurable = (reason: string, missingAt: number) => {
      const k = firstAfter(missingAt);
      if (k !== null) out.push({ kind: 'IM_UNMEASURABLE', date, knownAt: k, reason });
    };

    const prev = previousSession(date);
    if (!prev.ok) { out.push({ kind: 'IM_UNMEASURABLE', date, knownAt: firstBarOfDay, reason: prev.reason }); continue; }
    const ps = regularSessionInstants(prev.date);
    if (!ps.ok) { out.push({ kind: 'IM_UNMEASURABLE', date, knownAt: firstBarOfDay, reason: ps.why }); continue; }
    const prevBar = byClose.get(ps.close);
    if (!prevBar) { out.push({ kind: 'IM_UNMEASURABLE', date, knownAt: firstBarOfDay, reason: `no bar closing at the previous session's close (${prev.date})` }); continue; }

    const firstHalfAt = s.open + HALF_HOUR_MS;
    const firstHalf = byClose.get(firstHalfAt);
    if (!firstHalf) { unmeasurable('no bar closing at open + 30 minutes', firstHalfAt); continue; }
    const r1 = firstHalf.c / prevBar.c - 1;
    const side: Side | 'NO_SIGNAL' = r1 > 0 ? 'LONG' : r1 < 0 ? 'SHORT' : 'NO_SIGNAL';
    out.push({ kind: 'IM_SIGNAL', date, knownAt: firstHalfAt, side, prevClose: prevBar.c, firstHalfClose: firstHalf.c, r1 });
    if (side === 'NO_SIGNAL') continue;

    const entryAt = s.close - HALF_HOUR_MS;
    const entryBar = byClose.get(entryAt);
    if (!entryBar) { unmeasurable('no bar closing at close − 30 minutes', entryAt); continue; }
    const exitBar = byClose.get(s.close);
    if (!exitBar) { unmeasurable('no bar closing at the published close', s.close); continue; }
    const lastHalfReturnBp = (exitBar.c / entryBar.c - 1) * 10_000;
    const sign = side === 'LONG' ? 1 : -1;
    const grossBp = sign * lastHalfReturnBp;
    out.push({
      kind: 'IM_OUTCOME', date, knownAt: s.close, side, entry: entryBar.c, exit: exitBar.c,
      lastHalfReturnBp, grossBp, netBp: grossBp - cost, hit: grossBp > 0,
    });
  }
  return out.sort((a, b) => a.knownAt - b.knownAt || a.kind.localeCompare(b.kind));
}

export interface IntradayMomentumSummary {
  rulesVersion: string;
  hypothesis: string;
  signals: number;
  noSignal: number;
  unmeasurable: number;
  measured: number;
  minSample: number;
  /** Null below `minSample` measured sessions. */
  hitRate: number | null;
  /** Wilson 95% interval for the hit rate; null below `minSample`. */
  hitRateInterval: [number, number] | null;
  /** Null below `minSample`. */
  meanNetBp: number | null;
  suppressedReason: string | null;
}

export function summariseIntradayMomentum(events: readonly IntradayMomentumEvent[]): IntradayMomentumSummary {
  const outcomes = events.filter((e): e is Extract<IntradayMomentumEvent, { kind: 'IM_OUTCOME' }> => e.kind === 'IM_OUTCOME');
  const n = outcomes.length;
  const enough = n >= MIN_PUBLISHABLE_SAMPLE;
  let hitRate: number | null = null, interval: [number, number] | null = null, meanNetBp: number | null = null;
  if (enough) {
    const hits = outcomes.filter((o) => o.hit).length;
    hitRate = hits / n;
    const z = 1.96, z2 = z * z;
    const centre = (hitRate + z2 / (2 * n)) / (1 + z2 / n);
    const half = (z * Math.sqrt((hitRate * (1 - hitRate)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
    interval = [centre - half, centre + half];
    meanNetBp = outcomes.reduce((s, o) => s + o.netBp, 0) / n;
  }
  return {
    rulesVersion: INTRADAY_MOMENTUM_RULES_VERSION,
    hypothesis: P002_HYPOTHESIS,
    signals: events.filter((e) => e.kind === 'IM_SIGNAL' && e.side !== 'NO_SIGNAL').length,
    noSignal: events.filter((e) => e.kind === 'IM_SIGNAL' && e.side === 'NO_SIGNAL').length,
    unmeasurable: events.filter((e) => e.kind === 'IM_UNMEASURABLE').length,
    measured: n,
    minSample: MIN_PUBLISHABLE_SAMPLE,
    hitRate, hitRateInterval: interval, meanNetBp,
    suppressedReason: enough ? null : `n=${n} of ${MIN_PUBLISHABLE_SAMPLE} measured sessions — no rate yet`,
  };
}
