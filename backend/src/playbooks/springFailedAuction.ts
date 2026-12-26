/**
 * P-003 — Wyckoff spring / AMT failed auction, as a hypothesis.
 *
 * The rule is written in `research/hypotheses/P-003-spring-failed-auction.md`
 * and pinned by hash there; this file implements it and nothing else. It is a
 * pure, clock-free function over closed 1-minute bars. `docs/RESEARCH_2026-11-18.md`
 * found no peer-reviewed evidence of an edge for Wyckoff or AMT, and nothing
 * here is evidence of one: no real bar file has been run through it.
 *
 * For each COMPLETE session profile D (`structure/profile.ts`, shipped
 * parameters, `binSize` and the value-area basis supplied by the run) and the
 * next calendar session N:
 *   level  = D's VAL (LOW side → a spring, LONG) and D's VAH (HIGH side → an
 *            upthrust, SHORT), from `levelsFromProfiles`
 *   event  = `detectSweeps` (shipped `DEFAULT_PARAMS`) over N's regular-session
 *            bars; only a SWEEP_RECLAIM trades       → P3_TRADE at the reclaim close
 *   entry  = the close of the reclaim bar
 *   stop   = the sweep's extreme
 *   target = D's POC on the same basis
 *   exit   = the first later regular-session bar touching the stop or the
 *            target; no time exit is written, so an untouched trade stays
 *            open (nothing is said) until the bars decide it  → P3_OUTCOME
 *
 * Choices the file leaves open, each made in the unflattering direction:
 * - A bar touching both the stop and the target is P3_AMBIGUOUS, counted and
 *   never graded: a 1-minute bar does not say which came first.
 * - A bar that OPENS through the stop fills at its open; a bar that opens
 *   through the target fills at the target, never at the better open.
 * - A POC at or behind the entry is not a target: P3_UNMEASURABLE.
 * - Only regular-session bars are read. The profile is regular-session, the
 *   sweep must happen in session N, and a trade held overnight is graded at
 *   the next session's bars (a gap through the stop at the open is paid there).
 *
 * GAPs: a missing regular-session minute in N before a level's sweep resolves
 * makes that level P3_GAP (the first excursion may be in the missing minute),
 * and a missing minute from the entry to the exit makes the trade P3_GAP. Each
 * is known at the closedAt of the first bar after the missing instant, so a run
 * over a prefix of the bars equals the full run cut at the prefix's last close.
 * A date the calendar cannot answer for while a trade is open is a GAP too.
 *
 * Net R uses `research/costModel.ts` on the backtester's convention; the cost
 * model, the instrument's tick spec, `binSize` and the basis have no default.
 */
import { Bar } from '../market/bar';
import { marketDateOf, sessionOn } from '../flow-engine/calendar';
import { regularSessionInstants } from '../market/session';
import { MIN_PUBLISHABLE_SAMPLE } from '../persistence/types';
import { CostModel, CostInstrument, costModelRefusals, instrumentRefusals, costPricePerUnit } from '../research/costModel';
import { detectProfiles, levelsFromProfiles, SessionProfileEvent } from '../structure/profile';
import { detectSweeps, SweepEvent } from '../structure/sweep';
import { DEFAULT_PARAMS } from '../structure/params';

/** Bump on any change to what this file decides. */
export const SPRING_RULES_VERSION = 'spring-failed-auction-rules/1';
export const P003_HYPOTHESIS = 'research/hypotheses/P-003-spring-failed-auction.md';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** How far forward the next session is looked for. Longer than any market closure. */
const MAX_LOOKAHEAD_DAYS = 10;

export type Side = 'LONG' | 'SHORT';
export type ValueAreaBasis = 'VOLUME' | 'TPO';

interface TradeRef {
  date: string; profileDate: string; side: Side; level: 'VAL' | 'VAH'; levelPrice: number;
}
export type SpringEvent =
  | ({ kind: 'P3_TRADE'; knownAt: number; entry: number; stop: number; target: number } & TradeRef)
  | ({ kind: 'P3_OUTCOME'; knownAt: number; entry: number; stop: number; target: number; exit: number;
       exitReason: 'STOP' | 'TARGET'; riskPerUnit: number; costPerUnit: number; grossR: number; netR: number } & TradeRef)
  | ({ kind: 'P3_AMBIGUOUS'; knownAt: number; reason: string } & TradeRef)
  | ({ kind: 'P3_NO_RECLAIM'; knownAt: number; sweepKind: 'ACCEPTED_BEYOND' | 'WICK_NO_RECLAIM' } & TradeRef)
  | ({ kind: 'P3_UNMEASURABLE'; knownAt: number; reason: string } & TradeRef)
  | ({ kind: 'P3_GAP'; knownAt: number; reason: string } & TradeRef);

export interface SpringParams {
  /** Profile bin width. Required: no single width fits every instrument. */
  binSize: number;
  /** Which value area the levels and the POC come from. Required: the file does not name one. */
  basis: ValueAreaBasis;
  costs: CostModel;
  instrument: CostInstrument;
}

export function springRefusals(bars: readonly Bar[], p: Partial<SpringParams>): string[] {
  const out = [...costModelRefusals(p.costs), ...instrumentRefusals(p.instrument)];
  if (typeof p.binSize !== 'number' || !Number.isFinite(p.binSize) || !(p.binSize > 0)) {
    out.push('binSize is required: a finite positive bin width (no default)');
  }
  if (p.basis !== 'VOLUME' && p.basis !== 'TPO') out.push("basis is required: 'VOLUME' or 'TPO' (no default)");
  const known = new Set(['binSize', 'basis', 'costs', 'instrument']);
  for (const k of Object.keys(p)) if (!known.has(k)) out.push(`unknown parameter ${k}: the profile and sweep run at their shipped parameters`);
  const symbols = [...new Set(bars.map((b) => b.symbol))].sort();
  if (symbols.length > 1) out.push(`one symbol per run; got ${symbols.join(', ')}`);
  if (bars.some((b) => b.tf !== '1m')) out.push('1-minute bars only');
  return out;
}

function nextSession(date: string): string | null {
  let t = Date.parse(`${date}T12:00:00Z`);
  for (let i = 0; i < MAX_LOOKAHEAD_DAYS; i++) {
    t += DAY_MS;
    const d = new Date(t).toISOString().slice(0, 10);
    const s = sessionOn(d);
    if (s.kind === 'REGULAR' || s.kind === 'EARLY_CLOSE') return d;
    if (s.kind === 'UNKNOWN') return null;
  }
  return null;
}

const nextDate = (d: string) => new Date(Date.parse(`${d}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/**
 * The events, in knownAt order. Throws on refusals, which callers check first
 * with `springRefusals`.
 */
export function detectSpringFailedAuction(bars: readonly Bar[], p: Partial<SpringParams>): SpringEvent[] {
  const refusals = springRefusals(bars, p);
  if (refusals.length) throw new Error(refusals.join('; '));
  const costRes = costPricePerUnit(p.costs as CostModel, p.instrument as CostInstrument);
  if (!costRes.ok) throw new Error(costRes.reasons.join('; '));
  const cost = costRes.value;
  const basis = p.basis as ValueAreaBasis;
  if (bars.length === 0) return [];

  const byClose = new Map<number, Bar>();
  for (const b of bars) byClose.set(b.closedAt, b);
  const closes = [...byClose.keys()].sort((a, b) => a - b);
  const firstAfter = (t: number): number | null => {
    let lo = 0, hi = closes.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (closes[m]! <= t) lo = m + 1; else hi = m; }
    return lo < closes.length ? closes[lo]! : null;
  };
  const dated = bars.map((b) => ({ b, d: marketDateOf(b.tOpen) }));
  const lastDate = dated.reduce<string | null>((m, x) => (x.d !== null && (m === null || x.d > m) ? x.d : m), null);
  /** closedAt of the first bar dated on or after d. */
  const firstOnOrAfter = (d: string): number | null => {
    let best: number | null = null;
    for (const x of dated) if (x.d !== null && x.d >= d && (best === null || x.b.closedAt < best)) best = x.b.closedAt;
    return best;
  };

  const profiles = detectProfiles(bars, { binSize: p.binSize as number })
    .filter((e): e is SessionProfileEvent => e.kind === 'SESSION_PROFILE');
  const out: SpringEvent[] = [];

  for (const prof of profiles) {
    const va = basis === 'VOLUME' ? prof.volume : prof.tpo;
    if (va === null) continue; // `levelsFromProfiles` below yields nothing for an INCOMPLETE profile
    const N = nextSession(prof.sessionDate);
    if (N === null) continue; // the calendar cannot place the next session: nothing to measure
    const s = regularSessionInstants(N);
    if (!s.ok) continue;
    const rth = bars.filter((b) => b.tOpen >= s.open && b.closedAt <= s.close).sort((a, b) => a.closedAt - b.closedAt);
    if (rth.length === 0) continue;
    // The first regular-session minute of N that is missing, if a later bar shows it is missing.
    let missingAt: number | null = null;
    for (let t = s.open + MINUTE_MS; t <= s.close; t += MINUTE_MS) {
      if (!byClose.has(t)) { missingAt = t; break; }
    }
    const missingKnown = missingAt === null ? null : firstAfter(missingAt);

    for (const lv of levelsFromProfiles([prof], basis)) {
      const long = lv.side === 'LOW';
      const ref: TradeRef = {
        date: N, profileDate: prof.sessionDate, side: long ? 'LONG' : 'SHORT', level: long ? 'VAL' : 'VAH', levelPrice: lv.price,
      };
      const sw: SweepEvent | undefined = detectSweeps(rth, [lv], DEFAULT_PARAMS)[0];
      if (missingAt !== null && missingKnown !== null && (sw === undefined || sw.knownAt >= missingAt)) {
        out.push({ kind: 'P3_GAP', knownAt: missingKnown, ...ref,
          reason: `no bar closing at ${new Date(missingAt).toISOString()} in ${N}'s regular session, before the sweep of ${ref.level} resolved` });
        continue;
      }
      if (sw === undefined) continue;
      if (sw.kind !== 'SWEEP_RECLAIM') { out.push({ kind: 'P3_NO_RECLAIM', knownAt: sw.knownAt, sweepKind: sw.kind, ...ref }); continue; }

      const reclaim = byClose.get(sw.knownAt)!;
      const entry = reclaim.c, stop = sw.extreme, target = va.poc;
      const sign = long ? 1 : -1;
      if (!(sign * (target - entry) > 0)) {
        out.push({ kind: 'P3_UNMEASURABLE', knownAt: sw.knownAt, ...ref,
          reason: `the POC ${target} is at or behind the entry ${entry}: there is no target to reach` });
        continue;
      }
      out.push({ kind: 'P3_TRADE', knownAt: sw.knownAt, entry, stop, target, ...ref });
      const risk = sign * (entry - stop);
      const graded = gradeTrade();
      if (graded) out.push(graded);

      // Walks regular-session minutes after the reclaim until the stop or the target, a gap, or the data's end.
      function gradeTrade(): SpringEvent | null {
        for (let d: string = N!; lastDate !== null && d <= lastDate; d = nextDate(d)) {
          const day = sessionOn(d);
          if (day.kind === 'WEEKEND' || day.kind === 'HOLIDAY') continue;
          const ss = regularSessionInstants(d);
          if (day.kind === 'UNKNOWN' || !ss.ok) {
            const k = firstOnOrAfter(d);
            return k === null ? null : { kind: 'P3_GAP', knownAt: k, ...ref,
              reason: `the calendar cannot say whether ${d} had a session while the trade was open` };
          }
          for (let t = ss.open + MINUTE_MS; t <= ss.close; t += MINUTE_MS) {
            if (t <= sw!.knownAt) continue;
            const b = byClose.get(t);
            if (!b) {
              const k = firstAfter(t);
              return k === null ? null : { kind: 'P3_GAP', knownAt: k, ...ref,
                reason: `no bar closing at ${new Date(t).toISOString()} while the trade was open` };
            }
            const hitStop = long ? b.l <= stop : b.h >= stop;
            const hitTarget = long ? b.h >= target : b.l <= target;
            if (hitStop && hitTarget) {
              return { kind: 'P3_AMBIGUOUS', knownAt: b.closedAt, ...ref,
                reason: 'one bar touched both the stop and the target; a 1-minute bar does not say which came first' };
            }
            if (!hitStop && !hitTarget) continue;
            const exit = hitStop ? (long ? Math.min(b.o, stop) : Math.max(b.o, stop)) : target;
            const move = sign * (exit - entry);
            return { kind: 'P3_OUTCOME', knownAt: b.closedAt, entry, stop, target, exit, ...ref,
              exitReason: hitStop ? 'STOP' : 'TARGET', riskPerUnit: risk, costPerUnit: cost,
              grossR: move / risk, netR: (move - cost) / (risk + cost) };
          }
        }
        return null;
      }
    }
  }
  return out.sort((a, b) => a.knownAt - b.knownAt || a.kind.localeCompare(b.kind) || a.level.localeCompare(b.level));
}

export interface SpringSummary {
  rulesVersion: string;
  hypothesis: string;
  trades: number;
  noReclaim: number;
  ambiguous: number;
  gaps: number;
  unmeasurable: number;
  /** Graded trades (P3_OUTCOME). */
  measured: number;
  minSample: number;
  /** Share of graded trades with net R > 0; null below `minSample`. */
  netWinRate: number | null;
  netWinRateInterval: [number, number] | null;
  meanGrossR: number | null;
  meanNetR: number | null;
  suppressedReason: string | null;
}

export function summariseSpringFailedAuction(events: readonly SpringEvent[]): SpringSummary {
  const outcomes = events.filter((e): e is Extract<SpringEvent, { kind: 'P3_OUTCOME' }> => e.kind === 'P3_OUTCOME');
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
  const count = (k: SpringEvent['kind']) => events.filter((e) => e.kind === k).length;
  return {
    rulesVersion: SPRING_RULES_VERSION,
    hypothesis: P003_HYPOTHESIS,
    trades: count('P3_TRADE'), noReclaim: count('P3_NO_RECLAIM'), ambiguous: count('P3_AMBIGUOUS'),
    gaps: count('P3_GAP'), unmeasurable: count('P3_UNMEASURABLE'),
    measured: n, minSample: MIN_PUBLISHABLE_SAMPLE,
    netWinRate: rate, netWinRateInterval: interval, meanGrossR, meanNetR,
    suppressedReason: enough ? null : `n=${n} of ${MIN_PUBLISHABLE_SAMPLE} graded trades — no rate yet`,
  };
}
