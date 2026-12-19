/**
 * TradingView alert -> typed idea, adapter `tradingview/v1`.
 *
 * A Pine alert's message is whatever JSON the trader typed into the alert box,
 * with `{{ticker}}`, `{{close}}` and friends substituted. So every field arrives
 * as the trader's text, and the adapter's job is to refuse what it cannot read
 * rather than guess: an unknown field, an unknown symbol, a price that is not a
 * positive finite number, or a stop or target on the wrong side of the entry is
 * refused **by name**. An optional field the alert did not carry is `null`,
 * never `0`: a stop of zero is a claim, and nobody made it.
 *
 * What comes out is an *idea*, not an order and not a gate answer. Nothing in
 * this directory imports the OMS, the backtester, the recorder or any vendor
 * path (`tradingviewWebhook.test.ts` scans for it), and the frontend can only
 * use an idea to fill empty ticket fields.
 *
 * Accepted body (all strings are the trader's own text):
 *   secret     required, checked by the route, never stored
 *   ticker     required: `ES1!`, `CME_MINI:ES1!`, `ESZ2026`, `AMEX:SPY` ...
 *   signal | direction   required: buy/long or sell/short (both may be sent if they agree)
 *   entry, stop          optional prices
 *   tp | targets         optional: one price, or a list of up to 5 (not both)
 *   timeframe            optional: `{{interval}}` (1, 15, 60, 1D, D, W, M ...)
 *   time                 optional: bar time, ISO-8601 UTC or epoch ms (`{{time}}`)
 *   alertId              optional: the trader's id for this firing
 *   message              optional: free text, at most 500 characters
 *   schema               optional: when present, must be `tradingview/v1`
 */
import { createHash } from 'node:crypto';

export const TRADINGVIEW_ADAPTER = 'tradingview/v1' as const;

/**
 * The symbols an alert may name: the trade ticket's contract-spec presets, and
 * nothing else. `tradingviewWebhook.test.ts` holds this list to
 * `frontend/lib/contractSpecs.ts`, because the backend cannot import it.
 * Longest first, so `MES` is tried before `ES`.
 */
export const TRADINGVIEW_SYMBOLS = ['MES', 'MNQ', 'MGC', 'SIL', 'SPY', 'QQQ', 'ES', 'NQ', 'GC', 'SI'] as const;
const FUTURES = new Set(['MES', 'MNQ', 'MGC', 'SIL', 'ES', 'NQ', 'GC', 'SI']);

export const MAX_TARGETS = 5;
export const MAX_MESSAGE_CHARS = 500;

const KNOWN = new Set(['secret', 'schema', 'ticker', 'signal', 'direction', 'entry', 'stop', 'tp', 'targets', 'timeframe', 'time', 'alertId', 'message']);

export type Side = 'LONG' | 'SHORT';

export interface TradingViewIdea {
  adapter: typeof TRADINGVIEW_ADAPTER;
  source: 'TRADINGVIEW_WEBHOOK';
  /** sha256 of the normalized content (everything below except `alertId`). */
  contentHash: string;
  alertId: string | null;
  /** The preset the ticker resolved to. */
  symbol: string;
  /** The ticker exactly as the alert sent it, upper-cased. */
  rawTicker: string;
  side: Side;
  entry: number | null;
  stop: number | null;
  /** In the order sent; empty when the alert carried none. */
  targets: number[];
  timeframe: string | null;
  /** The bar's time as the alert stated it, epoch ms; null when not sent. */
  barTime: number | null;
  message: string | null;
}

export type NormalizeResult = { ok: true; idea: TradingViewIdea } | { ok: false; reasons: string[] };

const PRICE_TEXT = /^\d{1,12}(\.\d{1,12})?$/;
const ALERT_ID = /^[A-Za-z0-9_.:\-]{1,128}$/;
const TIMEFRAME = /^(\d{1,4}[SDWM]?|[SDWM])$/;
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?Z$/;
const TICKER = /^(?:[A-Z0-9_]{1,20}:)?([A-Z0-9.!]{1,20})$/;
const MIN_TIME = Date.UTC(2000, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

/** A positive finite price, or the reason it is not one. Absent is `null`. */
function price(field: string, v: unknown, reasons: string[]): number | null {
  if (v === undefined || v === null) return null;
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && PRICE_TEXT.test(v.trim())) n = Number(v.trim());
  else { reasons.push(`${field}: must be a positive number`); return null; }
  if (!Number.isFinite(n) || !(n > 0)) { reasons.push(`${field}: must be a positive finite number`); return null; }
  return n;
}

function sideOf(field: string, v: unknown, reasons: string[]): Side | null | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') { reasons.push(`${field}: must be buy, long, sell or short`); return null; }
  const s = v.trim().toLowerCase();
  if (s === 'buy' || s === 'long') return 'LONG';
  if (s === 'sell' || s === 'short') return 'SHORT';
  reasons.push(`${field}: "${v.slice(0, 20)}" is not an entry direction (buy, long, sell or short)`);
  return null;
}

/** Resolve a TradingView ticker to a preset symbol, or null. */
export function resolveSymbol(ticker: string): string | null {
  const m = TICKER.exec(ticker.trim().toUpperCase());
  if (!m) return null;
  let t = m[1];
  // `ES1!`, `ES2!`: TradingView's continuous contracts.
  t = t.replace(/[12]!$/, '');
  for (const s of TRADINGVIEW_SYMBOLS) {
    if (t === s) return s;
    // `ESZ2026`, `ESZ26`: one futures contract month.
    if (FUTURES.has(s) && t.startsWith(s) && /^[FGHJKMNQUVXZ]\d{2}(\d{2})?$/.test(t.slice(s.length))) return s;
  }
  return null;
}

function barTimeOf(v: unknown, reasons: string[]): number | null {
  if (v === undefined || v === null) return null;
  let ms: number;
  if (typeof v === 'number') ms = v;
  else if (typeof v === 'string') {
    const m = ISO_UTC.exec(v.trim());
    if (!m) { reasons.push('time: must be an ISO-8601 UTC time (YYYY-MM-DDTHH:MM:SSZ) or epoch milliseconds'); return null; }
    ms = Date.parse(v.trim());
    // Date.parse rolls 2026-02-30 into March; an impossible instant is refused, not repaired.
    const d = new Date(ms);
    // An hour past 23 or a minute past 59 is NaN, except 24:00, which rolls the date and is caught here too.
    if (!Number.isFinite(ms) || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() + 1 !== +m[2] || d.getUTCDate() !== +m[3]) { reasons.push('time: not a real calendar instant'); return null; }
  } else { reasons.push('time: must be an ISO-8601 UTC time or epoch milliseconds'); return null; }
  if (!Number.isInteger(ms) || ms < MIN_TIME || ms >= MAX_TIME) { reasons.push('time: must be epoch milliseconds between 2000 and 2100'); return null; }
  return ms;
}

function optionalText(field: string, v: unknown, re: RegExp | null, max: number, reasons: string[]): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') { reasons.push(`${field}: must be text`); return null; }
  const t = v.trim();
  if (t === '') return null;
  if (t.length > max || (re && !re.test(t))) { reasons.push(`${field}: unreadable`); return null; }
  return t;
}

/** Canonical content of an idea, for its hash. Key order is fixed here. */
function canonical(i: Omit<TradingViewIdea, 'contentHash'>): string {
  return JSON.stringify([i.adapter, i.symbol, i.rawTicker, i.side, i.entry, i.stop, i.targets, i.timeframe, i.barTime, i.message]);
}

/**
 * Normalize a parsed alert body. `secret` is accepted as a field here (the
 * route has already checked it) and never copied onto the idea.
 */
export function normalizeTradingViewAlert(body: unknown): NormalizeResult {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reasons: ['body: a JSON object is required'] };
  const b = body as Record<string, unknown>;
  const reasons: string[] = [];
  for (const k of Object.keys(b)) if (!KNOWN.has(k)) reasons.push(`${k.slice(0, 40)}: unknown field`);

  if (b.schema !== undefined && b.schema !== TRADINGVIEW_ADAPTER) reasons.push(`schema: only ${TRADINGVIEW_ADAPTER} is understood`);

  let symbol: string | null = null;
  let rawTicker = '';
  if (typeof b.ticker !== 'string' || b.ticker.trim() === '') reasons.push('ticker: required');
  else {
    rawTicker = b.ticker.trim().toUpperCase().slice(0, 42);
    symbol = resolveSymbol(b.ticker);
    if (symbol === null) reasons.push(`ticker: "${rawTicker}" is not a known symbol (${[...TRADINGVIEW_SYMBOLS].sort().join(', ')})`);
  }

  const s1 = sideOf('signal', b.signal, reasons);
  const s2 = sideOf('direction', b.direction, reasons);
  let side: Side | null = null;
  if (s1 === undefined && s2 === undefined) reasons.push('signal: required (or direction)');
  else if (s1 !== undefined && s2 !== undefined && s1 !== null && s2 !== null && s1 !== s2) reasons.push('signal: disagrees with direction');
  else side = (s1 ?? s2) ?? null;

  const entry = price('entry', b.entry, reasons);
  const stop = price('stop', b.stop, reasons);

  let targets: number[] = [];
  if (b.tp !== undefined && b.tp !== null && b.targets !== undefined && b.targets !== null) reasons.push('tp: send tp or targets, not both');
  else if (b.targets !== undefined && b.targets !== null) {
    if (!Array.isArray(b.targets)) reasons.push('targets: must be a list of prices');
    else if (b.targets.length > MAX_TARGETS) reasons.push(`targets: at most ${MAX_TARGETS}`);
    else b.targets.forEach((t, i) => { const p = price(`targets[${i}]`, t, reasons); if (p === null && (t === null || t === undefined)) reasons.push(`targets[${i}]: required`); if (p !== null) targets.push(p); });
  } else {
    const p = price('tp', b.tp, reasons);
    if (p !== null) targets = [p];
  }

  const timeframe = optionalText('timeframe', b.timeframe, TIMEFRAME, 8, reasons);
  const barTime = barTimeOf(b.time, reasons);
  const alertId = optionalText('alertId', b.alertId, ALERT_ID, 128, reasons);
  let message: string | null = null;
  if (b.message !== undefined && b.message !== null) {
    if (typeof b.message !== 'string') reasons.push('message: must be text');
    else if (b.message.length > MAX_MESSAGE_CHARS) reasons.push(`message: at most ${MAX_MESSAGE_CHARS} characters`);
    else message = b.message.trim() === '' ? null : b.message.trim();
  }

  // Geometry: what each price must be on the side of, for the stated direction.
  if (side !== null) {
    const below = (a: number, c: number) => (side === 'LONG' ? a < c : a > c);
    const word = side === 'LONG' ? 'below' : 'above';
    const opposite = side === 'LONG' ? 'above' : 'below';
    if (entry !== null && stop !== null && !below(stop, entry)) reasons.push(`stop: must be ${word} the entry for a ${side}`);
    const ref = entry ?? stop;
    const refName = entry !== null ? 'entry' : 'stop';
    if (ref !== null) targets.forEach((t, i) => { if (!below(ref, t)) reasons.push(`${b.targets ? `targets[${i}]` : 'tp'}: must be ${opposite} the ${refName} for a ${side}`); });
  }

  if (reasons.length > 0 || symbol === null || side === null) return { ok: false, reasons: reasons.length ? reasons : ['body: unreadable'] };
  const base: Omit<TradingViewIdea, 'contentHash'> = {
    adapter: TRADINGVIEW_ADAPTER, source: 'TRADINGVIEW_WEBHOOK',
    alertId, symbol, rawTicker, side, entry, stop, targets, timeframe, barTime, message,
  };
  return { ok: true, idea: { ...base, contentHash: createHash('sha256').update(canonical(base)).digest('hex') } };
}
