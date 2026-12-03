/**
 * ORDER-FLOW PROXIES over imported OHLCV bars: per-bar delta proxies, session
 * cumulative delta (CVD), session VWAP with standard-deviation bands, and a
 * session summary that places the VWAP against the volume profile's value area
 * (computed by `profile.ts`, not re-derived here).
 *
 * **These are OHLCV proxies, never aggressor flow.** A bar carries no record of
 * which side initiated any trade, so nothing here is "buying" or "selling"
 * volume. Every event says so in `proxy: 'OHLCV_PROXY'`, and the delta methods
 * are named for the arithmetic they do. No parameter is tuned and nothing here
 * has a measured predictive value.
 *
 * Definitions (`order-flow-rules/1`):
 *
 *   Session. As `profile.ts`: bounds from `regularSessionInstants(D)` (DST and
 *   13:00 half days come from the calendar); RTH bars have `tOpen >= open` and
 *   `closedAt <= close`. WEEKEND/HOLIDAY → nothing. A date the calendar cannot
 *   answer for (past `COVERAGE`) → ORDER_FLOW_UNMEASURABLE, known at the first
 *   bar dated D. Every accumulator resets at the session open.
 *
 *   Delta proxies, per RTH bar, both null when `v` is null:
 *     TICK_RULE      = v × sign(c − previous RTH close in the same session).
 *                      The session's first bar has no previous close → null.
 *     CLOSE_LOCATION = v × ((c − l) − (h − c)) / (h − l). h = l → null (the
 *                      location is undefined, not zero).
 *
 *   CVD, per method: the running sum of that method's delta from the session's
 *   first RTH bar. Null from the first bar whose delta is null to the end of
 *   the session — a sum missing terms is not the same quantity. TICK_RULE's CVD
 *   is null on the session's first bar and starts at its successor: that bar
 *   has no previous close by definition, so it is not a missing term.
 *
 *   VWAP. Typical price tp = (h + l + c) / 3. VWAP = Σ v·tp / Σ v over RTH bars
 *   so far; σ = sqrt(Σ v·(tp − VWAP)² / Σ v) with the current VWAP. Null from
 *   the first bar with `v` null to the end of the session, and while Σ v = 0.
 *   Bands: VWAP ± m·σ for each m in `bandMultiples`.
 *
 *   Session summary. Known with the session's SESSION_PROFILE (the same bar).
 *   `vwapVsValue`: ABOVE_VAH / INSIDE / BELOW_VAL from the last VWAP and the
 *   VOLUME value area; null when either is null or the profile is INCOMPLETE.
 */
import { createHash } from 'node:crypto';
import { Bar } from '../market/bar';
import { marketDateOf } from '../market/civil';
import { regularSessionInstants } from '../market/session';
import { sessionOn } from '../flow-engine/calendar';
import { EventBase, refOf, requireSeries } from './types';
import { ProfileParams, detectProfiles } from './profile';

/** Bump on any change to what this file computes. `orderFlow.test.ts` pins the source. */
export const ORDER_FLOW_RULES_VERSION = 'order-flow-rules/1';

export interface OrderFlowParams {
  /** σ multiples for the VWAP bands. Choice: [1, 2] (convention). Untuned. */
  bandMultiples: number[];
  /** Passed to `detectProfiles` for the session summary. Required: no default fits every instrument. */
  binSize: number;
}

export const DEFAULT_ORDER_FLOW_PARAMS: Readonly<Omit<OrderFlowParams, 'binSize'>> = Object.freeze({
  bandMultiples: [1, 2],
});

export function orderFlowParamRefusals(p: Partial<OrderFlowParams>): string[] {
  const r: string[] = [];
  if (typeof p.binSize !== 'number' || !Number.isFinite(p.binSize) || !(p.binSize > 0)) {
    r.push(`binSize must be a positive finite number, got ${p.binSize}`);
  }
  const m = p.bandMultiples;
  if (!Array.isArray(m) || m.length === 0 || m.some((x) => typeof x !== 'number' || !Number.isFinite(x) || !(x > 0))) {
    r.push(`bandMultiples must be a non-empty list of positive finite numbers, got ${JSON.stringify(m)}`);
  } else if (new Set(m).size !== m.length) {
    r.push('bandMultiples must not repeat a value');
  }
  const known = new Set(['bandMultiples', 'binSize']);
  for (const k of Object.keys(p)) if (!known.has(k)) r.push(`unknown parameter ${k}`);
  return r;
}

export class OrderFlowParamsError extends Error {
  constructor(public readonly reasons: string[]) {
    super(`order-flow parameters refused: ${reasons.join('; ')}`);
  }
}

export function resolveOrderFlowParams(p: Partial<OrderFlowParams>): OrderFlowParams {
  const full = { ...DEFAULT_ORDER_FLOW_PARAMS, ...p } as OrderFlowParams;
  const reasons = orderFlowParamRefusals(full);
  if (reasons.length > 0) throw new OrderFlowParamsError(reasons);
  return { binSize: full.binSize, bandMultiples: [...full.bandMultiples].sort((a, b) => a - b) };
}

export function orderFlowMethodVersionOf(p: OrderFlowParams): string {
  const canonical = JSON.stringify({ rules: ORDER_FLOW_RULES_VERSION, bandMultiples: p.bandMultiples, binSize: p.binSize });
  return `${ORDER_FLOW_RULES_VERSION}:${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
}

// ── Pure per-bar arithmetic ─────────────────────────────────────────────────

/** v × sign(c − prevClose); null without a volume or a previous close. */
export function tickRuleDelta(b: Pick<Bar, 'c' | 'v'>, prevClose: number | null): number | null {
  if (b.v === null || prevClose === null) return null;
  return b.v * Math.sign(b.c - prevClose);
}

/** v × ((c − l) − (h − c)) / (h − l); null without a volume or a range. */
export function closeLocationDelta(b: Pick<Bar, 'h' | 'l' | 'c' | 'v'>): number | null {
  if (b.v === null || !(b.h > b.l)) return null;
  return (b.v * ((b.c - b.l) - (b.h - b.c))) / (b.h - b.l);
}

// ── Events ──────────────────────────────────────────────────────────────────

export interface VwapBand { multiple: number; upper: number; lower: number }

export interface OrderFlowBarEvent extends EventBase {
  kind: 'ORDER_FLOW_BAR';
  proxy: 'OHLCV_PROXY';
  sessionDate: string;
  delta: { tickRule: number | null; closeLocation: number | null };
  cvd: { tickRule: number | null; closeLocation: number | null };
  vwap: number | null;
  sigma: number | null;
  bands: VwapBand[] | null;
}

export interface OrderFlowSessionEvent extends EventBase {
  kind: 'ORDER_FLOW_SESSION';
  proxy: 'OHLCV_PROXY';
  sessionDate: string;
  lastVwap: number | null;
  cvd: { tickRule: number | null; closeLocation: number | null };
  vwapVsValue: 'ABOVE_VAH' | 'INSIDE' | 'BELOW_VAL' | null;
  /** The SESSION_PROFILE this summary read. */
  profileId: string;
}

export interface OrderFlowUnmeasurableEvent extends EventBase {
  kind: 'ORDER_FLOW_UNMEASURABLE';
  sessionDate: string;
  reason: string;
}

export type OrderFlowEvent = OrderFlowBarEvent | OrderFlowSessionEvent | OrderFlowUnmeasurableEvent;

export function detectOrderFlow(bars: readonly Bar[], overrides: Partial<OrderFlowParams>): OrderFlowEvent[] {
  requireSeries(bars);
  const params = resolveOrderFlowParams(overrides);
  const methodVersion = orderFlowMethodVersionOf(params);
  const out: OrderFlowEvent[] = [];
  if (bars.length === 0) return out;
  const { symbol, tf } = bars[0];

  const lastByDate = new Map<string, { vwap: number | null; cvd: OrderFlowBarEvent['cvd'] }>();
  const seenDates = new Set<string>();

  // Running state for the current session.
  let date: string | null = null;
  let prevClose: number | null = null;
  let cvdTick: number | null = null, cvdTickStarted = false, cvdTickBroken = false;
  let cvdLoc: number | null = null, cvdLocBroken = false;
  let sv = 0, svp = 0, svpp = 0, vwapBroken = false;

  for (const b of bars) {
    const d = marketDateOf(b.tOpen);
    if (d === null) continue;
    if (!seenDates.has(d)) {
      seenDates.add(d);
      const kind = sessionOn(d).kind;
      const bounds = regularSessionInstants(d);
      if (kind === 'UNKNOWN' || (!bounds.ok && kind !== 'WEEKEND' && kind !== 'HOLIDAY')) {
        out.push({
          id: `ORDER_FLOW_UNMEASURABLE:${symbol}:${tf}:${d}`,
          kind: 'ORDER_FLOW_UNMEASURABLE', symbol, tf,
          knownAt: b.closedAt, methodVersion, evidence: [refOf(b)],
          sessionDate: d, reason: bounds.ok ? sessionOn(d).basis : bounds.why,
        });
      }
    }
    const bounds = regularSessionInstants(d);
    if (!bounds.ok) continue;
    if (!(b.tOpen >= bounds.open && b.closedAt <= bounds.close)) continue;

    if (d !== date) {
      date = d;
      prevClose = null;
      cvdTick = null; cvdTickStarted = false; cvdTickBroken = false;
      cvdLoc = 0; cvdLocBroken = false;
      sv = 0; svp = 0; svpp = 0; vwapBroken = false;
    }

    const tick = tickRuleDelta(b, prevClose);
    const loc = closeLocationDelta(b);
    // TICK_RULE: the session's first bar has no previous close by definition.
    if (prevClose === null) {
      // no term: the sum starts at the next bar
    } else if (tick === null) {
      cvdTickBroken = true; cvdTick = null;
    } else {
      cvdTick = (cvdTickStarted ? (cvdTick as number) : 0) + tick;
      cvdTickStarted = true;
    }
    if (cvdLocBroken || loc === null) { cvdLocBroken = true; cvdLoc = null; } else cvdLoc = (cvdLoc as number) + loc;
    prevClose = b.c;

    let vwap: number | null = null, sigma: number | null = null;
    if (b.v === null) vwapBroken = true;
    if (!vwapBroken) {
      const tp = (b.h + b.l + b.c) / 3;
      sv += b.v as number; svp += (b.v as number) * tp; svpp += (b.v as number) * tp * tp;
      if (sv > 0) {
        vwap = svp / sv;
        sigma = Math.sqrt(Math.max(0, svpp / sv - vwap * vwap));
      }
    }
    const cvd = { tickRule: cvdTickStarted && !cvdTickBroken ? cvdTick : null, closeLocation: cvdLocBroken ? null : cvdLoc };
    out.push({
      id: `ORDER_FLOW_BAR:${symbol}:${tf}:${b.tOpen}`,
      kind: 'ORDER_FLOW_BAR', proxy: 'OHLCV_PROXY', symbol, tf,
      knownAt: b.closedAt, methodVersion, evidence: [refOf(b)],
      sessionDate: d,
      delta: { tickRule: tick, closeLocation: loc },
      cvd,
      vwap, sigma,
      bands: vwap === null || sigma === null ? null
        : params.bandMultiples.map((m) => ({ multiple: m, upper: vwap as number + m * (sigma as number), lower: (vwap as number) - m * (sigma as number) })),
    });
    lastByDate.set(d, { vwap, cvd });
  }

  // Session summaries, known with the profile that resolves the session.
  const profiles = detectProfiles(bars, { binSize: params.binSize });
  for (const p of profiles) {
    if (p.kind !== 'SESSION_PROFILE') continue;
    const last = lastByDate.get(p.sessionDate);
    if (last === undefined) continue;
    const va = p.status === 'COMPLETE' ? p.volume : null;
    const v = last.vwap;
    out.push({
      id: `ORDER_FLOW_SESSION:${symbol}:${tf}:${p.sessionDate}`,
      kind: 'ORDER_FLOW_SESSION', proxy: 'OHLCV_PROXY', symbol, tf,
      knownAt: p.knownAt, methodVersion, evidence: p.evidence,
      sessionDate: p.sessionDate,
      lastVwap: v,
      cvd: last.cvd,
      vwapVsValue: v === null || va === null ? null : v > va.vah ? 'ABOVE_VAH' : v < va.val ? 'BELOW_VAL' : 'INSIDE',
      profileId: p.id,
    });
  }
  return out;
}

/** Re-exported so a caller names the profile parameters it shares. */
export type { ProfileParams };
