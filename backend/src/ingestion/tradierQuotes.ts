/**
 * Tradier REST quotes for underlyings — a candidate second mark source for the
 * grader, registered only once it has actually returned a dated price.
 *
 * `markSources.ts` records the rule this file is built around: *a vendor path
 * that has never returned a price is not a fallback; it is a check with
 * nothing to check.* So this module does two separate things, and only the
 * first is unconditional:
 *
 *   1. It asks `GET /v1/markets/quotes` for the watched underlyings, once a
 *      minute, single-flight, and caches each symbol's `last` with Tradier's
 *      own `trade_date` stamp. A row with no usable price, or no usable stamp,
 *      is refused and counted — a price this process cannot date is not a mark.
 *   2. It latches the first instant a dated price was parsed. Until that latch
 *      is set, `markSources.ts` does not register Tradier at all; after it, the
 *      registry ranks Tradier (PERMITTED for PERSIST in PRIVATE_RESEARCH) above
 *      Twelve Data (UNVERIFIED). The latch is per process: a restart starts
 *      unregistered again and has to observe a price again.
 *
 * Field semantics are Tradier's documented shape (`quotes.quote` an object for
 * one symbol, an array for several; `last` a price; `trade_date` epoch ms),
 * read from the documentation by search, not measured here. `/api/health`
 * publishes what was observed, so the first live poll is the check.
 */
import { singleFlight } from './singleFlight';
import { describeHttpError } from './httpError';

export type TradierQuoteGet = (path: string, params: Record<string, string>) => Promise<unknown>;

export const TRADIER_QUOTE_POLL_MS = 60_000;

export interface TradierQuoteHealth {
  /** NOT_STARTED: no poll yet. WAITING: polled, no dated price yet. OBSERVED: at least one. ERROR: last poll failed. */
  state: 'NOT_STARTED' | 'WAITING' | 'OBSERVED' | 'ERROR';
  /** When this process first parsed a dated price from Tradier, or null. */
  firstObservedAt: number | null;
  lastPollAt: number | null;
  /** Symbols priced by the last successful poll. */
  priced: string[];
  /** Rows refused by the last successful poll, with the reason. */
  refused: Record<string, string>;
  polls: number;
  failures: number;
  lastError: string | null;
}

const cache = new Map<string, { price: number; asOf: number }>();
let health: TradierQuoteHealth = blankHealth();

function blankHealth(): TradierQuoteHealth {
  return { state: 'NOT_STARTED', firstObservedAt: null, lastPollAt: null, priced: [], refused: {},
    polls: 0, failures: 0, lastError: null };
}

/** Tradier sends epoch ms; a value below 1e12 is read as seconds. Anything else is no stamp. */
function stampOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * Parse one `/v1/markets/quotes` body. Pure: a row is priced only with a
 * finite positive `last` and a usable `trade_date`; everything else is named.
 */
export function parseTradierQuotes(body: unknown): {
  priced: Map<string, { price: number; asOf: number }>; refused: Record<string, string>;
} {
  const priced = new Map<string, { price: number; asOf: number }>();
  const refused: Record<string, string> = {};
  const q = (body as { quotes?: { quote?: unknown; unmatched_symbols?: { symbol?: unknown } } } | null)?.quotes;
  const raw = q?.quote;
  const rows: unknown[] = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  for (const r of rows) {
    const row = r as { symbol?: unknown; last?: unknown; trade_date?: unknown };
    const symbol = typeof row?.symbol === 'string' ? row.symbol.toUpperCase() : '';
    if (!symbol) { refused['(no symbol)'] = 'a row without a symbol'; continue; }
    const price = typeof row.last === 'number' ? row.last : NaN;
    if (!Number.isFinite(price) || price <= 0) { refused[symbol] = 'no positive last price'; continue; }
    const asOf = stampOf(row.trade_date);
    if (asOf === null) { refused[symbol] = 'no usable trade_date: a price this process cannot date is not a mark'; continue; }
    priced.set(symbol, { price, asOf });
  }
  const unmatched = q?.unmatched_symbols?.symbol;
  for (const s of Array.isArray(unmatched) ? unmatched : unmatched !== undefined ? [unmatched] : []) {
    if (typeof s === 'string') refused[s.toUpperCase()] = 'unmatched symbol';
  }
  return { priced, refused };
}

/** Fold one poll's body into the cache and the observation latch. */
export function ingestTradierQuotes(body: unknown, now: number): void {
  const { priced, refused } = parseTradierQuotes(body);
  for (const [s, v] of priced) cache.set(s, v);
  health.polls += 1;
  health.lastPollAt = now;
  health.priced = [...priced.keys()].sort();
  health.refused = refused;
  health.lastError = null;
  if (priced.size > 0 && health.firstObservedAt === null) health.firstObservedAt = now;
  health.state = health.firstObservedAt !== null ? 'OBSERVED' : 'WAITING';
}

export function noteTradierQuoteFailure(err: unknown, now: number): void {
  health.failures += 1;
  health.lastPollAt = now;
  health.lastError = describeHttpError(err);
  health.state = 'ERROR';
}

/** Whether this process has ever parsed a dated price from Tradier. The registry's gate. */
export function tradierQuoteObserved(): boolean {
  return health.firstObservedAt !== null;
}

/** The cached price and its vendor stamp, or null. */
export function getTradierMark(symbol: string): { price: number; asOf: number } | null {
  return cache.get(symbol.toUpperCase()) ?? null;
}

export function tradierQuoteHealth(): TradierQuoteHealth {
  return { ...health, priced: [...health.priced], refused: { ...health.refused } };
}

/** Test seam only. */
export function resetTradierQuotesForTest(): void {
  cache.clear();
  health = blankHealth();
}

/** Poll once a minute, single-flight, releasing the event loop. Returns the timer. */
export function startTradierQuotes(get: TradierQuoteGet, symbols: readonly string[]): ReturnType<typeof setInterval> {
  const cycle = singleFlight('tradier_quotes', async () => {
    try {
      ingestTradierQuotes(await get('/v1/markets/quotes', { symbols: symbols.join(',') }), Date.now());
    } catch (err) {
      noteTradierQuoteFailure(err, Date.now());
    }
  });
  void cycle();
  return setInterval(() => { void cycle(); }, TRADIER_QUOTE_POLL_MS).unref();
}
