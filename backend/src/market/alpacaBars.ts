/**
 * ALPACA 1-MINUTE BARS → the CSV `market/barImport.ts` accepts.
 *
 * The playbooks and the setup replay run on user-imported bars because the
 * live bar feed is blocked. This module turns Alpaca's historical stock-bars
 * endpoint into exactly that file format, so a trader with a free Alpaca
 * account can produce SPY/QQQ minutes without hand-exporting them. It is used
 * by one CLI (`npm run research:alpaca-bars`) and nothing else: no route, no
 * connector, no poller, and nothing it returns is written to the database.
 *
 * **What the file asserts and what it does not.**
 * - The timestamp convention is `OPEN`. Alpaca's `t` is the start of the bar:
 *   its own FAQ shows a daily bar stamped `T04:00:00Z`, which is midnight in
 *   New York, and minute bars at `T09:00:00Z` (05:00 ET, premarket). That is a
 *   reading of the vendor's documentation, recorded as such in the manifest,
 *   not a measurement against a live response (the host is refused here).
 * - The feed is stated, never defaulted. `iex` is one exchange's prints, a
 *   few percent of consolidated volume, so its bars are not SIP bars: highs,
 *   lows and volume differ and minutes with no IEX trade are absent. A bar
 *   file that does not say which feed made it cannot be compared with another.
 * - Prices are `adjustment=raw`, as traded. Adjusting for splits and dividends
 *   is a choice about the research question and is not made silently here.
 * - Nothing is filled. A minute Alpaca did not return is absent from the CSV,
 *   and the importer's own gap report says so.
 *
 * **Keys go in headers, never in a URL or a log.** `alpacaCredentials` returns
 * the two header values; every string this module produces for a person is
 * passed through `redactSecrets`, and the credential values themselves are
 * scrubbed by name before anything is printed.
 */
import { redactSecrets } from '../ingestion/httpError';
import { parseZonedTimestamp } from './barImport';

export const ALPACA_DATA_HOST = 'data.alpaca.markets';
/** The `source` string the rights registry knows this dataset by. */
export const ALPACA_SOURCE = 'alpaca';
/** Alpaca documents 10,000 as the page maximum for historical bars. */
export const ALPACA_PAGE_LIMIT = 10_000;
/**
 * Pages per symbol before the fetch stops and says so. 10,000 one-minute bars
 * a page is roughly ten sessions of extended-hours minutes, so 400 pages is
 * years — a bound against a pagination token that never ends, not a quota.
 */
export const ALPACA_MAX_PAGES = 400;

export type AlpacaFeed = 'iex' | 'sip';
export const ALPACA_FEEDS: readonly AlpacaFeed[] = ['iex', 'sip'];

export interface AlpacaCredentials { keyId: string; secret: string }

/** Header values, or the reason there are none. Never reads anything but the two names. */
export function alpacaCredentials(env: NodeJS.ProcessEnv): AlpacaCredentials | { missing: string[] } {
  const keyId = (env.ALPACA_KEY ?? '').trim();
  const secret = (env.ALPACA_SECRET ?? '').trim();
  const missing = [keyId ? null : 'ALPACA_KEY', secret ? null : 'ALPACA_SECRET'].filter((x): x is string => x !== null);
  return missing.length > 0 ? { missing } : { keyId, secret };
}

export function alpacaHeaders(c: AlpacaCredentials): Record<string, string> {
  return { 'APCA-API-KEY-ID': c.keyId, 'APCA-API-SECRET-KEY': c.secret, Accept: 'application/json' };
}

export interface AlpacaRequest {
  symbol: string;
  /** ISO-8601 with a zone; Alpaca reads both bounds inclusively. */
  start: string;
  end: string;
  feed: AlpacaFeed;
}

const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;

/** Reasons a request is refused before anything is sent. */
export function alpacaRequestRefusals(r: Partial<AlpacaRequest>): string[] {
  const out: string[] = [];
  if (typeof r.symbol !== 'string' || !SYMBOL.test(r.symbol)) out.push(`symbol ${JSON.stringify(r.symbol)} is not a ticker`);
  if (r.feed === undefined) out.push('feed is required (iex or sip): it decides which prints the bars are built from, so it has no default');
  else if (!ALPACA_FEEDS.includes(r.feed)) out.push(`feed ${JSON.stringify(r.feed)} is neither iex nor sip`);
  const s = typeof r.start === 'string' ? parseZonedTimestamp(r.start) : 'start is required';
  const e = typeof r.end === 'string' ? parseZonedTimestamp(r.end) : 'end is required';
  if (typeof s === 'string') out.push(`start: ${s}`);
  if (typeof e === 'string') out.push(`end: ${e}`);
  if (typeof s === 'number' && typeof e === 'number' && !(e > s)) out.push('end must be after start');
  return out;
}

export function alpacaBarsUrl(r: AlpacaRequest, pageToken: string | null): string {
  const q = new URLSearchParams({
    timeframe: '1Min',
    start: r.start,
    end: r.end,
    feed: r.feed,
    adjustment: 'raw',
    sort: 'asc',
    limit: String(ALPACA_PAGE_LIMIT),
  });
  if (pageToken !== null) q.set('page_token', pageToken);
  return `https://${ALPACA_DATA_HOST}/v2/stocks/${encodeURIComponent(r.symbol)}/bars?${q.toString()}`;
}

/** One bar as Alpaca sent it. Volume the vendor did not send is null, never 0. */
export interface AlpacaBar { t: string; o: number; h: number; l: number; c: number; v: number | null }

export interface AlpacaPage { bars: AlpacaBar[]; nextPageToken: string | null; rejected: { index: number; reasons: string[] }[] }

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * Parse one page of `GET /v2/stocks/{symbol}/bars`. A body that is not that
 * shape is refused whole; a bar inside it that is not a bar is rejected by
 * index and left out, never repaired. The CSV importer re-checks every row,
 * so this is the first of two refusals, not the only one.
 */
export function parseAlpacaBarsPage(body: unknown, symbol: string): AlpacaPage | { refused: string[] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { refused: ['body is not a JSON object'] };
  const b = body as Record<string, unknown>;
  const refused: string[] = [];
  if (typeof b.message === 'string' && !('bars' in b)) refused.push(`vendor answered with a message: ${redactSecrets(b.message)}`);
  if (b.symbol !== undefined && b.symbol !== symbol) refused.push(`body is for ${JSON.stringify(b.symbol)}, not ${symbol}`);
  // An empty range comes back as `bars: null`, not `[]`.
  if (!(b.bars === null || Array.isArray(b.bars))) refused.push('bars is neither an array nor null');
  const tok = b.next_page_token;
  if (!(tok === null || tok === undefined || (typeof tok === 'string' && tok.length > 0))) refused.push('next_page_token is not a string or null');
  if (refused.length > 0) return { refused };

  const bars: AlpacaBar[] = [];
  const rejected: AlpacaPage['rejected'] = [];
  ((b.bars as unknown[] | null) ?? []).forEach((raw, index) => {
    const reasons: string[] = [];
    const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    if (typeof r.t !== 'string' || typeof parseZonedTimestamp(r.t) !== 'number') reasons.push(`t ${JSON.stringify(r.t)} is not a zoned timestamp`);
    for (const k of ['o', 'h', 'l', 'c'] as const) if (!finite(r[k])) reasons.push(`${k} is not a finite number`);
    if (r.v !== undefined && r.v !== null && !(finite(r.v) && (r.v as number) >= 0)) reasons.push('v is not a non-negative number');
    if (reasons.length > 0) { rejected.push({ index, reasons }); return; }
    bars.push({
      t: r.t as string, o: r.o as number, h: r.h as number, l: r.l as number, c: r.c as number,
      v: finite(r.v) ? r.v : null,
    });
  });
  return { bars, nextPageToken: typeof tok === 'string' ? tok : null, rejected };
}

/** The CSV `importBarsCsv` reads with `timestampMarks: 'OPEN'`. A null volume is an empty cell. */
export function alpacaBarsToCsv(bars: readonly AlpacaBar[]): string {
  const rows = bars.map((x) => [x.t, x.o, x.h, x.l, x.c, x.v === null ? '' : x.v].join(','));
  return ['timestamp,open,high,low,close,volume', ...rows].join('\n') + '\n';
}

export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number; text(): Promise<string> }>;

export interface AlpacaFetchResult {
  symbol: string;
  status: 'OK' | 'FAILED';
  bars: AlpacaBar[];
  pages: number;
  /** Bars the vendor sent that were not bars, by page and index. */
  rejected: { page: number; index: number; reasons: string[] }[];
  /** Why the fetch stopped early. Null when every page arrived. */
  failure: string | null;
}

/** Remove the credential values themselves, then anything credential-shaped. */
export function scrub(text: string, c: AlpacaCredentials): string {
  let t = text;
  for (const v of [c.keyId, c.secret]) if (v.length >= 4) t = t.split(v).join('[redacted]');
  return redactSecrets(t);
}

/**
 * Every page for one symbol, in order. A failure part-way keeps the pages
 * already received and says where it stopped: a partial file is labelled
 * FAILED and the CLI does not write it as though it were complete.
 */
export async function fetchAlpacaBars(r: AlpacaRequest, c: AlpacaCredentials, fetchImpl: FetchLike): Promise<AlpacaFetchResult> {
  const out: AlpacaFetchResult = { symbol: r.symbol, status: 'OK', bars: [], pages: 0, rejected: [], failure: null };
  let token: string | null = null;
  const seen = new Set<string>();
  do {
    if (out.pages >= ALPACA_MAX_PAGES) return { ...out, status: 'FAILED', failure: `stopped after ${ALPACA_MAX_PAGES} pages; narrow the range` };
    let status: number, text: string;
    try {
      const res = await fetchImpl(alpacaBarsUrl(r, token), { headers: alpacaHeaders(c) });
      status = res.status;
      text = await res.text();
    } catch (err) {
      const msg = err instanceof Error ? (err.message || (err as { code?: string }).code || err.name) : String(err);
      return { ...out, status: 'FAILED', failure: scrub(`no response: ${msg || 'no response'}`, c) };
    }
    if (status !== 200) return { ...out, status: 'FAILED', failure: scrub(`HTTP ${status} — ${text.slice(0, 300)}`, c) };
    let body: unknown;
    try { body = JSON.parse(text); } catch { return { ...out, status: 'FAILED', failure: 'response was not JSON' }; }
    const page = parseAlpacaBarsPage(body, r.symbol);
    if ('refused' in page) return { ...out, status: 'FAILED', failure: scrub(page.refused.join('; '), c) };
    out.pages++;
    out.bars.push(...page.bars);
    for (const x of page.rejected) out.rejected.push({ page: out.pages, ...x });
    token = page.nextPageToken;
    if (token !== null) {
      if (seen.has(token)) return { ...out, status: 'FAILED', failure: 'the vendor repeated a page token' };
      seen.add(token);
    }
  } while (token !== null);
  return out;
}
