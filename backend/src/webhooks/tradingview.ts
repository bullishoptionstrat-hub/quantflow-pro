/**
 * TradingView alert → trade-ticket prefill: the normalization adapter and the
 * inbox it writes to.
 *
 * A TradingView alert can POST its message to a webhook URL. It cannot set a
 * header, so the shared secret travels in the body; the route checks it before
 * anything else is read (`routes/tradingview.ts`). This module never sees an
 * unauthenticated body and never stores or returns the secret.
 *
 * **What an alert is allowed to become.** A prefill for the trade ticket and
 * nothing else: instrument, direction, entry, stop, one target, and an id. It
 * answers no gate, chooses no model, says nothing about liquidity, and carries
 * no budget, cost or slippage. The frontend applies it with the same
 * tighten-only rule as a replay idea (`frontend/lib/tvAlert.ts`), so a ticket
 * opened from an alert evaluates exactly as if the trader had typed the same
 * numbers. Nothing here places, routes or sizes an order.
 *
 * **The payload is versioned and strict.** Version 1 is the JSON object below,
 * written by the trader into the alert's message box. An unknown field, an
 * unknown version, a non-finite price or a price on the wrong side of entry is
 * refused by name rather than guessed at:
 *
 *   { "v": 1, "secret": "…", "symbol": "{{ticker}}", "side": "LONG",
 *     "entry": {{close}}, "stop": 5890.25, "target": 5912,
 *     "setup": "optional label", "alertId": "optional", "time": "{{timenow}}" }
 *
 * Prices may arrive as JSON numbers or as numeric strings, because a
 * TradingView placeholder is substituted as text and a trader may quote it.
 *
 * **Symbols.** `symbol` keeps what was sent (`rawSymbol`). The normalized form
 * drops an `EXCHANGE:` prefix and TradingView's continuous-contract suffix
 * (`MES1!` → `MES`), uppercased. Whether it names a ticket preset, and which
 * exact contract month, stay the frontend's and the trader's questions.
 *
 * **Deduplication.** An alert's id is the SHA-256 of its normalized content
 * plus its `alertId` and `time` when sent. The same id inside the window is a
 * DUPLICATE and changes nothing. Two firings with identical prices and no
 * `time` are therefore one alert for the window; sending `"time":
 * "{{timenow}}"` is what tells them apart. The inbox is process memory: a
 * restart empties it and forgets what it has seen.
 */
import { createHash } from 'node:crypto';

export const TV_ADAPTER_VERSION = 'tradingview-alert/1' as const;
export const TV_PAYLOAD_VERSION = 1 as const;
/** Inbox length and how long an id is remembered for deduplication. */
export const TV_INBOX_MAX = 200;
export const TV_DEDUP_WINDOW_MS = 24 * 60 * 60_000;
export const TV_DEDUP_MAX = 5_000;

export type TvSide = 'LONG' | 'SHORT';

export interface TvAlert {
  /** SHA-256 hex of the normalized content: the dedup key and the ticket's setup ID. */
  id: string;
  adapterVersion: typeof TV_ADAPTER_VERSION;
  /** When this server accepted it (ISO). Not the bar's time. */
  receivedAt: string;
  rawSymbol: string;
  /** Normalized; '' when nothing readable is left. */
  symbol: string;
  side: TvSide;
  entry: number;
  stop: number;
  target: number;
  setup: string | null;
  alertId: string | null;
  /** The alert's own `time` text, as sent. Not parsed and not trusted as a clock. */
  alertTime: string | null;
}

const ALLOWED = new Set(['v', 'secret', 'symbol', 'side', 'entry', 'stop', 'target', 'setup', 'alertId', 'time']);
const NUMERIC = /^\s*-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/;
const SYMBOL = /^[A-Z0-9.]{1,10}$/;

function price(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && NUMERIC.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function optText(v: unknown, max: number, name: string, r: string[]): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') { r.push(`${name}: must be text`); return null; }
  const t = v.trim();
  if (t.length > max) { r.push(`${name}: longer than ${max} characters`); return null; }
  return t === '' ? null : t;
}

/** `CME_MINI:MES1!` → `MES`; '' when what is left is not a plain symbol. */
export function normalizeSymbol(raw: string): string {
  const afterColon = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw;
  const s = afterColon.trim().toUpperCase().replace(/\d+!$/, '');
  return SYMBOL.test(s) ? s : '';
}

/** Why the geometry is unusable, or null. Same rule as the ticket's replay link. */
export function geometryProblem(side: TvSide, entry: number, stop: number, target: number): string | null {
  if (side === 'LONG' && !(stop < entry && entry < target)) return 'a LONG alert needs stop < entry < target';
  if (side === 'SHORT' && !(target < entry && entry < stop)) return 'a SHORT alert needs target < entry < stop';
  return null;
}

export type Normalized =
  | { ok: true; alert: Omit<TvAlert, 'receivedAt'> }
  | { ok: false; refusals: string[] };

/**
 * Version 1 of the payload → the normalized alert, or every reason it is
 * refused. The secret is checked by the route and ignored here.
 */
export function normalizeTradingViewAlert(body: unknown): Normalized {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, refusals: ['body: a JSON object is required'] };
  }
  const b = body as Record<string, unknown>;
  const r: string[] = [];
  for (const k of Object.keys(b)) if (!ALLOWED.has(k)) r.push(`${k}: unknown field`);
  if (b.v !== TV_PAYLOAD_VERSION) r.push(`v: must be ${TV_PAYLOAD_VERSION} (this adapter is ${TV_ADAPTER_VERSION})`);
  const rawSymbol = typeof b.symbol === 'string' ? b.symbol.trim() : '';
  if (rawSymbol === '' || rawSymbol.length > 40) r.push('symbol: required, at most 40 characters');
  const side = b.side === 'LONG' || b.side === 'SHORT' ? b.side : null;
  if (side === null) r.push('side: must be LONG or SHORT');
  const entry = price(b.entry), stop = price(b.stop), target = price(b.target);
  if (entry === null) r.push('entry: a finite number is required');
  if (stop === null) r.push('stop: a finite number is required');
  if (target === null) r.push('target: a finite number is required');
  const setup = optText(b.setup, 60, 'setup', r);
  const alertId = optText(b.alertId, 100, 'alertId', r);
  const alertTime = optText(b.time, 40, 'time', r);
  if (side !== null && entry !== null && stop !== null && target !== null) {
    if (!(entry > 0 && stop > 0 && target > 0)) r.push('prices: entry, stop and target must be above zero');
    const g = geometryProblem(side, entry, stop, target);
    if (g) r.push(`prices: ${g}`);
  }
  if (r.length > 0) return { ok: false, refusals: r };
  const symbol = normalizeSymbol(rawSymbol);
  const id = createHash('sha256').update(JSON.stringify([
    TV_ADAPTER_VERSION, rawSymbol, side, entry, stop, target, setup, alertId, alertTime,
  ])).digest('hex');
  return {
    ok: true,
    alert: {
      id, adapterVersion: TV_ADAPTER_VERSION, rawSymbol, symbol, side: side!,
      entry: entry!, stop: stop!, target: target!, setup, alertId, alertTime,
    },
  };
}

export type ReceiveResult =
  | { status: 'ACCEPTED'; alert: TvAlert }
  | { status: 'DUPLICATE'; id: string }
  | { status: 'REFUSED'; refusals: string[] };

/** Recent accepted alerts and the ids seen inside the dedup window. Process memory only. */
export class TradingViewInbox {
  private alerts: TvAlert[] = [];
  private seen = new Map<string, number>();
  readonly counts = { accepted: 0, duplicates: 0, refused: 0 };

  receive(body: unknown, now: number): ReceiveResult {
    const n = normalizeTradingViewAlert(body);
    if (!n.ok) { this.counts.refused++; return { status: 'REFUSED', refusals: n.refusals }; }
    this.expire(now);
    if (this.seen.has(n.alert.id)) { this.counts.duplicates++; return { status: 'DUPLICATE', id: n.alert.id }; }
    this.seen.set(n.alert.id, now);
    while (this.seen.size > TV_DEDUP_MAX) this.seen.delete(this.seen.keys().next().value as string);
    const alert: TvAlert = { ...n.alert, receivedAt: new Date(now).toISOString() };
    this.alerts.unshift(alert);
    if (this.alerts.length > TV_INBOX_MAX) this.alerts.length = TV_INBOX_MAX;
    this.counts.accepted++;
    return { status: 'ACCEPTED', alert };
  }

  /** Newest first. */
  list(): TvAlert[] { return this.alerts.slice(); }

  private expire(now: number): void {
    for (const [id, at] of this.seen) {
      if (now - at < TV_DEDUP_WINDOW_MS) break;
      this.seen.delete(id);
    }
  }
}
