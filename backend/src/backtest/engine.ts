/**
 * EVENT-DRIVEN BACKTESTER (Phase 4) — imported bars, replayed one closed bar at
 * a time, through setup → pre-trade risk gates → the paper OMS
 * (`oms/paperOms.ts`), which is the order book paper trading will use too.
 *
 * **What it decides, and what it does not.** The setup engine decides which
 * ideas are ACTIONABLE (`setups/`, untuned, versioned). The risk gates can only
 * refuse an entry; nothing here creates, resizes or reprices a trade. The
 * exits are never put through the risk gates, because refusing a stop would
 * loosen risk.
 *
 * **Fill rule.** `config.fill` is required and chooses one of two (see
 * `FillSpec`): `NEXT_BAR`, the Phase 5 model in `oms/fillModel.ts` with R from
 * `oms/positions.ts`, or `LEVEL_TOUCH`, the rule `research/setupOutcome.ts`
 * grades by, so the two must agree on every idea the engine takes (tested):
 * - the entry fills at the idea's entry price (the trigger bar's close) at
 *   that bar's `closedAt`, which is the ACTIONABLE transition's `knownAt`;
 * - a stop and a target order are then working; each later bar of that symbol
 *   with `tOpen >= knownAt` is checked for a touch; the trigger bar is never
 *   read;
 * - one touched: that order fills at its own level and the other is cancelled;
 *   R is `+netR` at the target and `-1` at the stop (both net of the reward
 *   gate's round-trip cost); slippage past the stop is not modelled;
 * - both touched in one bar: both are cancelled and the trade is
 *   `AMBIGUOUS_SAME_BAR` with no R, because a 1-minute bar does not say which
 *   came first;
 * - bars run out: `OPEN`, no R.
 * One unit per trade; R is per unit.
 *
 * **Look-ahead.** Bars are processed in `closedAt` order. At a bar, the engine
 * reads that bar and ideas whose ACTIONABLE `knownAt` equals its close. Each
 * audit entry carries the instant it was made, and a prefix of the bars yields
 * exactly the batch audit log cut at the prefix's last close (tested).
 *
 * **Publication.** No net R, mean R, hit rate, Sharpe or PSR/DSR below
 * `MIN_PUBLISHABLE_SAMPLE` decided trades, globally and per walk-forward fold;
 * counts always. PBO needs several configurations and is reported as not
 * applicable for one run. Not evidence of an edge.
 *
 * **Holdout.** With a `plan`, every CSV must be one of the plan's analysis
 * datasets and a holdout file is refused by name. The holdout is read only
 * through `runHoldoutBacktest`, which requires a FROZEN plan and goes through
 * `readHoldoutOnce`'s one-read lock. Without a plan the run is EXPLORATORY and
 * says so: a file cannot be recognised as a holdout without the plan naming it.
 *
 * Deterministic: no clock, no randomness, no environment.
 */
import { createHash } from 'node:crypto';
import type { Bar } from '../market/bar';
import { importBarsCsv } from '../market/barImport';
import { marketDateOf } from '../market/civil';
import { evaluateSetups, EMPTY_LEDGER, type AttemptLedger, type SetupIdea } from '../setups';
import { SETUP_METHOD_VERSION, DEFAULT_SETUP_PARAMS } from '../setups/params';
import { MIN_PUBLISHABLE_SAMPLE } from '../persistence/types';
import { configRefusals, stableStringify, type ReplayConfig } from '../research/setupReplay';
import { costPricePerUnit } from '../research/costModel';
import { scoreWalkForward, walkForwardFolds, walkForwardRefusals, wilsonInterval, type WalkForwardSpec } from '../research/walkForward';
import { deflatedSharpe, probabilisticSharpe } from '../research/overfitting';
import { validatePreregistration, type Preregistration } from '../research/preregistration';
import { readHoldoutOnce } from '../research/holdoutLock';
import { PaperOms, PAPER_OMS_VERSION, type OrderRequest } from '../oms/paperOms';
import { nextBarFill, fillCostRefusals, FILL_MODEL_VERSION, type FillOrder } from '../oms/fillModel';
import { PositionLedger, POSITIONS_VERSION } from '../oms/positions';
import { dailyLockReasons } from '../oms/dailyLock';

/** /4: walk-forward windows use only outcomes seen before each cutoff. */
export const BACKTEST_ENGINE_VERSION = 'backtest-engine/4';
export const FILL_RULES = ['LEVEL_TOUCH', 'NEXT_BAR'] as const;
export type FillRule = typeof FILL_RULES[number];

/**
 * How orders fill. Required; there is no default.
 * - `LEVEL_TOUCH`: the rule above, which `setupOutcome.ts` grades by.
 * - `NEXT_BAR`: `oms/fillModel.ts`. The entry is a MARKET order sent at the
 *   ACTIONABLE `knownAt` and filled at the open of the first bar of that
 *   symbol opening at or after it, plus slippage; the stop (STOP) and target
 *   (LIMIT) are working from that fill and are evaluated from the same bar,
 *   so a gap through the stop at the open fills at the open. Both filling in
 *   one bar is `AMBIGUOUS_SAME_BAR`, as before. R is the realized net of
 *   `oms/positions.ts` (fills at the model's prices, the round-trip cost as
 *   the exit fee) over the planned risk `|entry − stop| + round trip`, so
 *   slippage and gaps show as losses beyond −1R. Slippage here is charged on
 *   top of the round-trip cost; a cost figure that already includes slippage
 *   counts it twice, which errs toward a worse result.
 */
export type FillSpec = { rule: 'LEVEL_TOUCH' } | { rule: 'NEXT_BAR'; slippageTicks: number; tickSize: number };
const MINUTE = 60_000;

export interface RiskLimits {
  /** Positions open at once, across symbols. */
  maxOpenPositions: number;
  /** Entries per New York trading date. */
  maxTradesPerDay: number;
  /** Refuse entries once the day's realized R is at or below minus this. */
  dailyLossLimitR: number;
}

export interface BacktestConfig extends ReplayConfig {
  risk: RiskLimits;
  fill: FillSpec;
  walkForward: WalkForwardSpec;
  /** For the deflated Sharpe: the number of configurations tried and the variance of their Sharpe ratios. */
  trials?: { count: number; srVariance: number };
}

/** `NOT_ENTERED`: the entry order was sent and no bar opened after it (NEXT_BAR only). */
export type TradeState = 'TARGET_FIRST' | 'STOP_FIRST' | 'AMBIGUOUS_SAME_BAR' | 'OPEN' | 'NOT_ENTERED';

/** A fill as the engine saw it: `at` is when it happened, `seenAt` the close of the bar that showed it. */
export interface FillRecord { price: number; at: number; seenAt: number; gapped: boolean }

export interface Trade {
  symbol: string;
  ideaId: string;
  side: 'LONG' | 'SHORT';
  entryAt: number;
  entry: number;
  stop: number;
  target: { name: string; price: number };
  netR: number;
  /** The round-trip cost as a fraction of the risk the reward gate used. */
  costR: number;
  state: TradeState;
  r: number | null;
  decidedAt: number | null;
  barsRead: number;
  gapMinutes: number;
  /** The entry's fill; null while the entry order is working, and for NOT_ENTERED. */
  entryFill: FillRecord | null;
  /** The exit's fill; null unless the trade was decided at a level. */
  exitFill: FillRecord | null;
}

export interface Refusal { symbol: string; ideaId: string; at: number; reasons: string[] }

export type BacktestResult = { status: 'OK'; report: Record<string, unknown> } | { status: 'REFUSED'; reasons: string[] };

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export function riskRefusals(r: unknown): string[] {
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return ['config.risk: required (no default)'];
  const o = r as Record<string, unknown>;
  const out: string[] = [];
  for (const k of ['maxOpenPositions', 'maxTradesPerDay'] as const) {
    const v = o[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) out.push(`config.risk.${k}: a whole number >= 1 is required (no default)`);
  }
  const l = o.dailyLossLimitR;
  if (typeof l !== 'number' || !Number.isFinite(l) || l <= 0) out.push('config.risk.dailyLossLimitR: a finite positive number is required (no default)');
  return out;
}

export function fillSpecRefusals(f: unknown): string[] {
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return ['config.fill: required (no default): { rule: "LEVEL_TOUCH" } or { rule: "NEXT_BAR", slippageTicks, tickSize }'];
  const o = f as Record<string, unknown>;
  if (o.rule === 'LEVEL_TOUCH') return [];
  if (o.rule === 'NEXT_BAR') return fillCostRefusals({ slippageTicks: o.slippageTicks, tickSize: o.tickSize }).map((x) => `config.fill.${x}`);
  return [`config.fill.rule: one of ${FILL_RULES.join(', ')}`];
}

export function backtestConfigRefusals(c: unknown): string[] {
  const out = configRefusals(c);
  if (c === null || typeof c !== 'object') return out;
  const o = c as Record<string, unknown>;
  out.push(...riskRefusals(o.risk));
  out.push(...fillSpecRefusals(o.fill));
  if (o.walkForward === null || typeof o.walkForward !== 'object') out.push('config.walkForward: a walk-forward spec is required (no default)');
  else out.push(...walkForwardRefusals(o.walkForward as WalkForwardSpec).map((x) => `config.walkForward: ${x}`));
  if (o.trials !== undefined) {
    const t = o.trials as Record<string, unknown> | null;
    if (t === null || typeof t !== 'object' || typeof t.count !== 'number' || !Number.isInteger(t.count) || t.count < 2
      || typeof t.srVariance !== 'number' || !Number.isFinite(t.srVariance) || t.srVariance < 0) {
      out.push('config.trials: count must be a whole number >= 2 and srVariance finite and non-negative');
    }
  }
  return out;
}

function roundTripOf(cfg: ReplayConfig): { ok: true; value: number; basis: Record<string, unknown> | null } | { ok: false; reasons: string[] } {
  if ('model' in cfg.costs) {
    const c = costPricePerUnit(cfg.costs.model, cfg.costs.instrument);
    if (!c.ok) return c;
    return { ok: true, value: c.value, basis: { rule: 'research/costModel', model: cfg.costs.model, instrument: cfg.costs.instrument, roundTripPerUnit: c.value } };
  }
  return { ok: true, value: cfg.costs.roundTripPerUnit, basis: null };
}

/** The same evaluation `runSetupReplay` makes: each symbol with the other as its pair, one ledger. */
function ideasFor(bars: Record<string, readonly Bar[]>, cfg: BacktestConfig, roundTripPerUnit: number) {
  let ledger: AttemptLedger = EMPTY_LEDGER;
  const ideas: SetupIdea[] = [];
  let structureMethodVersion: string | null = null;
  for (const [s, p] of [[cfg.symbols[0], cfg.symbols[1]], [cfg.symbols[1], cfg.symbols[0]]] as const) {
    const r = evaluateSetups(bars[s]!, { pair: bars[p]!, costs: { roundTripPerUnit }, ledger, ...(cfg.params !== undefined ? { params: cfg.params } : {}) });
    if (r.status !== 'OK') return { status: 'REFUSED' as const, reasons: r.reasons.map((x) => `${s}: ${x}`) };
    ledger = r.ledger;
    structureMethodVersion = r.structureMethodVersion;
    ideas.push(...r.ideas);
  }
  return { status: 'OK' as const, ideas, structureMethodVersion };
}

/**
 * Whether a decided trade counts as a stop-out for the daily lock: a loss, or
 * a bar that touched both the stop and the target. The ticket counts closed
 * losing trades (`frontend/lib/journal.ts` `stopOutsOn`); an AMBIGUOUS_SAME_BAR
 * trade touched its stop and the bar cannot say which level came first, so it
 * is counted. Assuming the target came first would only ever loosen the lock.
 */
export function isStopOut(t: Trade): boolean {
  return (t.r !== null && t.r < 0) || t.state === 'AMBIGUOUS_SAME_BAR';
}

/**
 * The pre-trade gates on an entry, as a pure function of what is known at
 * `at`: positions open now, entries already made on this New York date, R
 * realized on this date by trades decided at or before `at`, and stop-outs
 * decided on this date at or before `at`. Each can only refuse. Exits never
 * pass through here.
 *
 * The stop-out lock is the ticket's rule, run through `oms/dailyLock.ts`
 * (`STOP_OUT_LOCK`, held to the ticket by `omsDailyLock.test.ts`). Its loss
 * and attempt limits are passed as unwritten (null) because this engine
 * already enforces both in R with `dailyLossLimitR` and `maxTradesPerDay`;
 * passing them again would state the same refusal twice.
 */
export function entryGateRefusals(trades: readonly Trade[], openCount: number, lim: RiskLimits, at: number): string[] {
  const out: string[] = [];
  const day = marketDateOf(at);
  if (day === null) return ['TRADING_DATE_UNREADABLE: the entry instant has no New York date'];
  if (openCount >= lim.maxOpenPositions) out.push(`MAX_OPEN_POSITIONS: ${openCount} open, limit ${lim.maxOpenPositions}`);
  const today = trades.filter((t) => marketDateOf(t.entryAt) === day).length;
  if (today >= lim.maxTradesPerDay) out.push(`MAX_TRADES_PER_DAY: ${today} today, limit ${lim.maxTradesPerDay}`);
  let realized = 0;
  let stopOuts = 0;
  for (const t of trades) {
    if (t.decidedAt === null || t.decidedAt > at || marketDateOf(t.decidedAt) !== day) continue;
    if (t.r !== null) realized += t.r;
    if (isStopOut(t)) stopOuts += 1;
  }
  if (realized <= -lim.dailyLossLimitR) out.push(`DAILY_LOSS_LIMIT: realized ${realized.toFixed(4)}R today, limit -${lim.dailyLossLimitR}R`);
  out.push(...dailyLockReasons({ stopOuts, realizedLoss: null, attempts: today }, { lossLimit: null, maxAttempts: null }));
  return out;
}

interface Open {
  trade: Trade;
  entryId: string;
  stopId: string;
  targetId: string;
  prevOpen: number | null;
  /** NEXT_BAR: when the exits started working (the entry's fill instant). */
  exitsFrom: number | null;
}

/** The bar-by-bar core. Exported for the look-ahead guard, which runs it on prefixes. */
export function simulate(bars: Record<string, readonly Bar[]>, cfg: BacktestConfig, roundTripPerUnit: number) {
  const ev = ideasFor(bars, cfg, roundTripPerUnit);
  if (ev.status !== 'OK') return ev;
  const fill = cfg.fill;

  const entries = new Map<string, SetupIdea[]>();
  for (const i of ev.ideas) {
    const t = i.history.find((h) => h.state === 'ACTIONABLE');
    if (t === undefined || i.entry === null || i.target === null || i.netR === null) continue;
    const key = `${i.symbol}|${t.knownAt}`;
    entries.set(key, [...(entries.get(key) ?? []), i]);
  }
  for (const list of entries.values()) list.sort((a, b) => (a.ideaId < b.ideaId ? -1 : a.ideaId > b.ideaId ? 1 : 0));

  const timeline = cfg.symbols.flatMap((s) => bars[s]!.map((b) => b))
    .sort((a, b) => a.closedAt - b.closedAt || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

  const trades: Trade[] = [];
  const refusals: Refusal[] = [];
  const open = new Map<string, Open>();
  const lim = cfg.risk;

  // A working entry counts as open: it is exposure the trader has asked for.
  const riskCheck = (req: OrderRequest, at: number): string[] =>
    req.tag.startsWith('entry:') ? entryGateRefusals(trades, open.size, lim, at) : [];
  const oms = new PaperOms(riskCheck);

  const close = (o: Open, state: TradeState, r: number | null, at: number) => {
    o.trade.state = state;
    o.trade.r = r;
    o.trade.decidedAt = at;
    open.delete(o.trade.ideaId);
  };

  const submitExits = (o: Open, at: number) => {
    const t = o.trade;
    const exitSide = t.side === 'LONG' ? 'SELL' : 'BUY';
    oms.submit({ clientId: o.stopId, symbol: t.symbol, side: exitSide, kind: 'STOP', qty: 1, price: t.stop, tag: `exit:${t.ideaId}` }, at);
    oms.submit({ clientId: o.targetId, symbol: t.symbol, side: exitSide, kind: 'LIMIT', qty: 1, price: t.target.price, tag: `exit:${t.ideaId}` }, at);
  };

  /** LEVEL_TOUCH exits: the level touched, R from the plan. */
  const touchExits = (o: Open, b: Bar) => {
    const t = o.trade;
    const long = t.side === 'LONG';
    const hitT = long ? b.h >= t.target.price : b.l <= t.target.price;
    const hitS = long ? b.l <= t.stop : b.h >= t.stop;
    if (hitT && hitS) {
      oms.cancel(o.stopId, b.closedAt, 'AMBIGUOUS_SAME_BAR');
      oms.cancel(o.targetId, b.closedAt, 'AMBIGUOUS_SAME_BAR');
      close(o, 'AMBIGUOUS_SAME_BAR', null, b.closedAt);
    } else if (hitT) {
      oms.fill(o.targetId, 1, t.target.price, b.closedAt);
      oms.cancel(o.stopId, b.closedAt, 'OCO: target filled');
      t.exitFill = { price: t.target.price, at: b.closedAt, seenAt: b.closedAt, gapped: false };
      close(o, 'TARGET_FIRST', t.netR, b.closedAt);
    } else if (hitS) {
      oms.fill(o.stopId, 1, t.stop, b.closedAt);
      oms.cancel(o.targetId, b.closedAt, 'OCO: stop filled');
      t.exitFill = { price: t.stop, at: b.closedAt, seenAt: b.closedAt, gapped: false };
      close(o, 'STOP_FIRST', -1, b.closedAt);
    }
  };

  /** NEXT_BAR exits: each working exit asked of `fillModel` against this one bar. */
  const modelExits = (o: Open, b: Bar): string[] | null => {
    if (fill.rule !== 'NEXT_BAR') return null;
    const t = o.trade;
    const long = t.side === 'LONG';
    const costs = { slippageTicks: fill.slippageTicks, tickSize: fill.tickSize };
    const exitSide = long ? 'SELL' : 'BUY';
    const ask = (kind: 'STOP' | 'LIMIT', price: number) =>
      nextBarFill({ side: exitSide, kind, price, submittedAt: o.exitsFrom! } satisfies FillOrder, [b], costs);
    const s = ask('STOP', t.stop);
    const g = ask('LIMIT', t.target.price);
    if (s.status === 'REFUSED') return s.reasons;
    if (g.status === 'REFUSED') return g.reasons;
    if (s.status === 'FILLED' && g.status === 'FILLED') {
      oms.cancel(o.stopId, b.closedAt, 'AMBIGUOUS_SAME_BAR');
      oms.cancel(o.targetId, b.closedAt, 'AMBIGUOUS_SAME_BAR');
      close(o, 'AMBIGUOUS_SAME_BAR', null, b.closedAt);
      return null;
    }
    const hit = s.status === 'FILLED' ? { f: s, id: o.stopId, other: o.targetId, state: 'STOP_FIRST' as const }
      : g.status === 'FILLED' ? { f: g, id: o.targetId, other: o.stopId, state: 'TARGET_FIRST' as const } : null;
    if (hit === null) return null;
    oms.fill(hit.id, 1, hit.f.price, b.closedAt);
    oms.cancel(hit.other, b.closedAt, `OCO: ${hit.state === 'STOP_FIRST' ? 'stop' : 'target'} filled`);
    t.exitFill = { price: hit.f.price, at: hit.f.barTOpen, seenAt: b.closedAt, gapped: hit.f.gapped };
    const ledger = new PositionLedger(1);
    const e = t.entryFill!;
    const bad = [
      ...ledger.apply({ symbol: t.symbol, side: long ? 'BUY' : 'SELL', qty: 1, price: e.price, at: e.at, fee: 0 }),
      ...ledger.apply({ symbol: t.symbol, side: exitSide, qty: 1, price: hit.f.price, at: hit.f.barTOpen, fee: roundTripPerUnit }),
    ];
    if (bad.length > 0) return bad.map((x) => `${t.ideaId}: ${x}`);
    const risk = Math.abs(t.entry - t.stop) + roundTripPerUnit;
    close(o, hit.state, ledger.summary(risk).rMultiple, b.closedAt);
    return null;
  };

  for (const b of timeline) {
    for (const o of [...open.values()]) {
      const t = o.trade;
      // Exits are checked before this bar's entries are placed, so a trade's
      // trigger bar is never read for it; every later bar has tOpen >= entryAt.
      if (t.symbol !== b.symbol) continue;
      if (fill.rule === 'NEXT_BAR' && t.entryFill === null) {
        const f = nextBarFill({ side: t.side === 'LONG' ? 'BUY' : 'SELL', kind: 'MARKET', price: null, submittedAt: t.entryAt },
          [b], { slippageTicks: fill.slippageTicks, tickSize: fill.tickSize });
        if (f.status === 'REFUSED') return { status: 'REFUSED' as const, reasons: f.reasons.map((x) => `${t.symbol}: ${x}`) };
        if (f.status !== 'FILLED') continue;
        oms.fill(o.entryId, 1, f.price, b.closedAt);
        t.entryFill = { price: f.price, at: f.barTOpen, seenAt: b.closedAt, gapped: f.gapped };
        o.exitsFrom = f.barTOpen;
        submitExits(o, b.closedAt);
      }
      t.gapMinutes += o.prevOpen !== null ? Math.max(0, (b.tOpen - o.prevOpen) / MINUTE - 1) : Math.max(0, (b.tOpen - t.entryAt) / MINUTE);
      o.prevOpen = b.tOpen;
      t.barsRead++;
      if (fill.rule === 'LEVEL_TOUCH') touchExits(o, b);
      else {
        const bad = modelExits(o, b);
        if (bad !== null) return { status: 'REFUSED' as const, reasons: bad };
      }
    }

    for (const i of entries.get(`${b.symbol}|${b.closedAt}`) ?? []) {
      const at = b.closedAt;
      const long = i.side === 'LONG';
      const entryId = `${i.symbol}:${i.ideaId}:entry`;
      const sub = oms.submit({ clientId: entryId, symbol: i.symbol, side: long ? 'BUY' : 'SELL', kind: 'MARKET', qty: 1, price: null, tag: `entry:${i.ideaId}` }, at);
      if (!sub.ok || sub.order.state !== 'ACCEPTED') {
        refusals.push({ symbol: i.symbol, ideaId: i.ideaId, at, reasons: sub.ok ? [sub.order.reason ?? 'REJECTED'] : sub.reasons });
        continue;
      }
      const risk = Math.abs(i.entry! - i.invalidation) + roundTripPerUnit;
      const trade: Trade = {
        symbol: i.symbol, ideaId: i.ideaId, side: i.side, entryAt: at, entry: i.entry!, stop: i.invalidation,
        target: i.target!, netR: i.netR!, costR: roundTripPerUnit / risk,
        state: 'OPEN', r: null, decidedAt: null, barsRead: 0, gapMinutes: 0, entryFill: null, exitFill: null,
      };
      trades.push(trade);
      const o: Open = { trade, entryId, stopId: `${i.symbol}:${i.ideaId}:stop`, targetId: `${i.symbol}:${i.ideaId}:target`, prevOpen: null, exitsFrom: null };
      open.set(i.ideaId, o);
      if (fill.rule === 'LEVEL_TOUCH') {
        oms.fill(entryId, 1, i.entry!, at);
        trade.entryFill = { price: i.entry!, at, seenAt: at, gapped: false };
        // Exits go in after the position is on the book, so a gate that wrongly
        // applied to them would see it and refuse them (tested).
        submitExits(o, at);
      }
      // NEXT_BAR: the MARKET entry stays working until a bar opens at or after `at`.
    }
  }

  for (const o of open.values()) if (o.trade.entryFill === null) o.trade.state = 'NOT_ENTERED';

  return { status: 'OK' as const, trades, refusals, audit: oms.audit(), structureMethodVersion: ev.structureMethodVersion };
}

function moments(xs: readonly number[]) {
  const n = xs.length;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const m2 = xs.reduce((a, x) => a + (x - mean) ** 2, 0) / n;
  const m3 = xs.reduce((a, x) => a + (x - mean) ** 3, 0) / n;
  const m4 = xs.reduce((a, x) => a + (x - mean) ** 4, 0) / n;
  const sd = Math.sqrt((m2 * n) / (n - 1));
  return { mean, sd, skew: m2 > 0 ? m3 / m2 ** 1.5 : 0, kurtosis: m2 > 0 ? m4 / (m2 * m2) : 3 };
}

const suppressedReason = (decided: number) => `INSUFFICIENT_SAMPLE: ${decided} decided trades, ${MIN_PUBLISHABLE_SAMPLE} required`;

export function summariseTrades(trades: readonly Pick<Trade, 'state' | 'r'>[]) {
  const byState: Record<TradeState, number> = { TARGET_FIRST: 0, STOP_FIRST: 0, AMBIGUOUS_SAME_BAR: 0, OPEN: 0, NOT_ENTERED: 0 };
  for (const t of trades) byState[t.state]++;
  const decided = byState.TARGET_FIRST + byState.STOP_FIRST;
  if (decided < MIN_PUBLISHABLE_SAMPLE) {
    return { byState, decided, minSample: MIN_PUBLISHABLE_SAMPLE, netR: null, meanR: null, hitRate: null, wilson95: null, suppressed: suppressedReason(decided) };
  }
  let net = 0;
  for (const t of trades) if (t.r !== null) net += t.r;
  return {
    byState, decided, minSample: MIN_PUBLISHABLE_SAMPLE, netR: net, meanR: net / decided,
    hitRate: byState.TARGET_FIRST / decided, wilson95: wilsonInterval(byState.TARGET_FIRST, decided), suppressed: null,
  };
}

function overfittingSection(trades: readonly Trade[], trials: BacktestConfig['trials']) {
  const rs = trades.filter((t) => t.r !== null).map((t) => t.r as number);
  const pbo = { status: 'NOT_APPLICABLE', reason: 'PBO compares several configurations; one backtest is one configuration. Run it over a pre-registered grid.' };
  if (rs.length < MIN_PUBLISHABLE_SAMPLE) return { pbo, psr: null, dsr: null, suppressed: suppressedReason(rs.length) };
  const m = moments(rs);
  if (!(m.sd > 0)) return { pbo, psr: null, dsr: null, suppressed: 'per-trade R has no dispersion; a Sharpe ratio is undefined' };
  const input = { sr: m.mean / m.sd, T: rs.length, skew: m.skew, kurtosis: m.kurtosis };
  const psr = probabilisticSharpe(input, 0);
  const dsr = trials === undefined
    ? { status: 'NOT_COMPUTED', reason: 'config.trials not given: the deflated Sharpe needs the number of configurations tried' }
    : deflatedSharpe(input, trials.count, trials.srVariance);
  return { pbo, perTradeSharpe: input, psr, dsr, suppressed: null };
}

export function walkForwardSection(trades: readonly Trade[], spec: WalkForwardSpec) {
  // For NEXT_BAR a bar can open in the window and only reveal its fill
  // afterwards. Project that entry to the same state as a replay cut there.
  const rows = trades.map(({ entryAt, entryFill, decidedAt, state, r }) => ({
    entryAt, entrySeenAt: entryFill?.seenAt, decidedAt, state, r,
  }));
  return {
    spec,
    ...scoreWalkForward(rows, walkForwardFolds(spec), (t, end) => ({
      ...t, decidedAt: null, r: null,
      state: t.state === 'NOT_ENTERED' || (t.entrySeenAt !== undefined && t.entrySeenAt >= end)
        ? 'NOT_ENTERED' as const : 'OPEN' as const,
    }), (sample) => summariseTrades(sample)),
    note: 'Entry time assigns each trade. Each window uses outcomes observed strictly before its end. ' +
      'Later decisions are counted for audit only. The pooled test sample uses each test entry once. Nothing is fitted per fold.',
  };
}

export interface BacktestInput { config: unknown; csv: Record<string, string>; plan?: unknown; nowMs?: number }

function planRefusals(plan: unknown, nowMs: number | undefined, csv: Record<string, string>): string[] {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return ['nowMs: a finite instant is required to check a plan'];
  const v = validatePreregistration(plan, nowMs);
  if (v.status !== 'VALID') return v.reasons.map((r) => `plan: ${r}`);
  const p = plan as Preregistration;
  const analysis = new Set(p.datasets.map((d) => d.sha256));
  const holdout = new Map(p.holdout.map((d) => [d.sha256, d.id]));
  const out: string[] = [];
  for (const [name, text] of Object.entries(csv)) {
    const h = sha(text);
    if (holdout.has(h)) out.push(`csv ${name}: is holdout dataset ${holdout.get(h)}; the holdout is read only by runHoldoutBacktest under a FROZEN plan`);
    else if (!analysis.has(h)) out.push(`csv ${name}: sha256 ${h} is not an analysis dataset of ${p.id}`);
  }
  return out;
}

function run(input: BacktestInput, mode: 'EXPLORATORY' | 'PLAN_ANALYSIS' | 'HOLDOUT'): BacktestResult {
  const reasons = backtestConfigRefusals(input.config);
  if (reasons.length > 0) return { status: 'REFUSED', reasons };
  const cfg = input.config as BacktestConfig;
  const rt = roundTripOf(cfg);
  if (!rt.ok) return { status: 'REFUSED', reasons: rt.reasons };
  const bars: Record<string, Bar[]> = {};
  const datasets: Record<string, unknown>[] = [];
  for (const s of cfg.symbols) {
    const text = input.csv[s];
    if (text === undefined) { reasons.push(`csv: no file supplied for ${s}`); continue; }
    const d = importBarsCsv(text, { symbol: s, timestampMarks: cfg.timestampMarks, source: 'USER_IMPORT' });
    if (d.status !== 'OK') { reasons.push(...d.reasons.map((x) => `${s}: ${x}`)); continue; }
    bars[s] = d.bars;
    datasets.push({ symbol: s, contentId: d.contentId, provenance: d.provenance, coverage: d.coverage, gaps: d.gaps, rejected: d.rejected });
  }
  if (reasons.length > 0) return { status: 'REFUSED', reasons };
  const sim = simulate(bars, cfg, rt.value);
  if (sim.status !== 'OK') return sim;
  const decided = sim.trades.filter((t) => t.r !== null);
  return {
    status: 'OK',
    report: {
      kind: 'BACKTEST',
      mode,
      version: BACKTEST_ENGINE_VERSION,
      omsVersion: PAPER_OMS_VERSION,
      fillRule: cfg.fill.rule,
      fill: cfg.fill.rule === 'NEXT_BAR'
        ? { ...cfg.fill, fillModelVersion: FILL_MODEL_VERSION, positionsVersion: POSITIONS_VERSION }
        : { ...cfg.fill },
      scope: cfg.fill.rule === 'LEVEL_TOUCH'
        ? 'One unit per ACTIONABLE idea the risk gates admitted, filled by LEVEL_TOUCH: entry at the trigger close, exit at the level touched first. A bar touching both levels is AMBIGUOUS and carries no R. Slippage past the stop is not modelled. Untuned, versioned definitions; not evidence of an edge.'
        : 'One unit per ACTIONABLE idea the risk gates admitted, filled by NEXT_BAR (oms/fillModel.ts): entry at the next bar\'s open plus slippage, stop at the worse of trigger and open, target at the better of limit and open (a touch counts as a fill, which is optimistic). A bar filling both exits is AMBIGUOUS and carries no R. R is realized net over the planned risk, so slippage and gaps show beyond -1R; slippage is charged on top of the round-trip cost. An entry no bar opened after is NOT_ENTERED. Untuned, versioned definitions; not evidence of an edge.',
      configHash: sha(stableStringify(input.config)),
      setupMethodVersion: SETUP_METHOD_VERSION,
      structureMethodVersion: sim.structureMethodVersion,
      paramsInForce: { ...DEFAULT_SETUP_PARAMS, ...(cfg.params ?? {}) },
      risk: cfg.risk,
      datasets,
      costs: {
        roundTripPerUnit: rt.value,
        basis: rt.basis,
        totalCostRDecided: decided.reduce((a, t) => a + t.costR, 0),
        note: 'R is net of the round-trip cost; costR is that cost as a share of the risk the reward gate used.',
      },
      summary: summariseTrades(sim.trades),
      walkForward: walkForwardSection(sim.trades, cfg.walkForward),
      overfitting: overfittingSection(sim.trades, cfg.trials),
      trades: sim.trades,
      refusedEntries: sim.refusals,
      audit: sim.audit,
    },
  };
}

/** A backtest on analysis data. With a plan, only the plan's analysis datasets are accepted. */
export function runBacktest(input: BacktestInput): BacktestResult {
  if (input.plan === undefined) return run(input, 'EXPLORATORY');
  const pr = planRefusals(input.plan, input.nowMs, input.csv);
  if (pr.length > 0) return { status: 'REFUSED', reasons: pr };
  return run(input, 'PLAN_ANALYSIS');
}

/** The holdout: a FROZEN plan, and each file read once through `readHoldoutOnce`'s lock. */
export function runHoldoutBacktest(input: { config: unknown; csv: Record<string, string>; plan: unknown; nowMs: number; lockDir: string }): BacktestResult {
  const pre = backtestConfigRefusals(input.config);
  if (pre.length > 0) return { status: 'REFUSED', reasons: pre };
  const csv: Record<string, string> = {};
  for (const [name, text] of Object.entries(input.csv)) {
    const r = readHoldoutOnce({ plan: input.plan, text, lockDir: input.lockDir, nowMs: input.nowMs });
    if (r.status !== 'READ') return { status: 'REFUSED', reasons: r.reasons.map((x) => `csv ${name}: ${x}`) };
    csv[name] = r.text;
  }
  return run({ config: input.config, csv }, 'HOLDOUT');
}
