/**
 * CBOE — VIX, Put/Call Ratio, daily options volume
 * No API key required — public endpoints
 * Docs: https://www.cboe.com/us/options/market_statistics/
 */
import axios from 'axios';
import { describeHttpError } from '../httpError';
import { numeric } from '../optionalNumber';
import { singleFlight } from '../singleFlight';

export interface CBOEData {
  /**
   * The VIX term structure, or `null` per tenor when Cboe did not answer.
   *
   * These were `number`, and a tenor that failed was written as 0. The boot
   * log then printed `VIX: 0.00` beside a put/call line that honestly said
   * `unavailable (HTTP 403 …)`, and `/api/macro/vix` published `vix: 0` — a
   * volatility index of zero, which no market has ever had, stated as a
   * reading. The put/call block was made nullable for exactly this; the VIX
   * half of the same object kept the old defect.
   */
  vix: number | null;
  vix9d: number | null;
  vix3m: number | null;
  vix6m: number | null;
  vix1y: number | null;
  /** Nasdaq-100 volatility. Cboe publishes it; the Yahoo path never fetched it. */
  vxn: number | null;
  /** Why one or more tenors are null, naming each. Absent when all six answered. */
  vixUnavailable?: string;
  /**
   * Put/call ratios and volumes, or `null` when the statistics endpoint did
   * not answer.
   *
   * Nullable rather than 0. Cboe's `options_volume.json` now returns HTTP 403,
   * `fetchPutCallRatios` swallowed it in a bare `catch` and returned `{}`, and
   * `fetchAll` filled every field with `?? 0` — so the terminal displayed an
   * equity put/call ratio of 0.00, coloured green for "bullish", sourced from
   * a request that was denied. A ratio of zero is a reading; absence is not,
   * and the two have to be tellable apart on the wire.
   */
  putCallRatioEquity: number | null;
  putCallRatioIndex: number | null;
  putCallRatioTotal: number | null;
  equityCallVolume: number | null;
  equityPutVolume: number | null;
  indexCallVolume: number | null;
  indexPutVolume: number | null;
  totalOptionsVolume: number | null;
  /** Why the put/call block is null. Absent when it is populated. */
  putCallUnavailable?: string;
  updatedAt: string;
  source: 'cboe';
}

let cboeData: CBOEData | null = null;
let onCBOEUpdate: ((d: CBOEData) => void) | null = null;

/**
 * Health of the last cycle, reported to /api/health via `onCBOEHealth`.
 *
 * Without it the source read `connected` for as long as `start()` had once
 * resolved — and `fetchAll` resolves whether or not anything answered, so a
 * deployment where every Cboe request was refused reported Cboe as working.
 * `ok` means at least one reading arrived; `degraded` means some did not.
 */
export interface CBOEHealth {
  ok: boolean;
  degraded?: boolean;
  reason?: string;
}
let onHealth: ((h: CBOEHealth) => void) | null = null;
export function onCBOEHealth(handler: (h: CBOEHealth) => void): void {
  onHealth = handler;
}

export function onCBOEData(handler: (d: CBOEData) => void): void {
  onCBOEUpdate = handler;
}
export function getCBOEData(): CBOEData | null { return cboeData; }

// CBOE JSON endpoints (no auth required), all on cdn.cboe.com.
//
// The delayed *quote* endpoint, not the historical chart. The chart JSON for
// _VIX is ~1.1MB of daily bars back to 1990 and its most recent row is the
// previous session's close; the quote is ~500 bytes and carries the current
// delayed print. Six of them is about 3KB per poll, which matters on a 512MB
// free-tier host.
const QUOTE_URL = (symbol: string) =>
  `https://cdn.cboe.com/api/global/delayed_quotes/quotes/${symbol}.json`;
const PCR_URL = 'https://cdn.cboe.com/data/us/options/market_statistics/options_volume.json';

/** Cboe index symbols, in the order the term structure is read. */
const VIX_SYMBOLS = {
  vix: '_VIX',
  vix9d: '_VIX9D',
  vix3m: '_VIX3M',
  vix6m: '_VIX6M',
  vix1y: '_VIX1Y',
  vxn: '_VXN',
} as const;

type VixKey = keyof typeof VIX_SYMBOLS;
interface VixTerms {
  values: Record<VixKey, number | null>;
  /** Per failed tenor, the reason. Empty when every tenor answered. */
  failures: Partial<Record<VixKey, string>>;
}

/**
 * The VIX term structure, from Cboe.
 *
 * This used to be `fetchVIXYahoo`, and it fetched all five tenors from Yahoo's
 * chart API — the one publisher the rights registry classifies PROHIBITED for
 * display in *both* business modes, quoting Yahoo's own terms. The connector
 * gate refuses `startYahoo`, but this path is inside `startCBOE` and reached
 * Yahoo anyway, five requests every five minutes, under a dataset id that
 * records `cdn.cboe.com` as its host. A gate keyed on connector names cannot
 * see a connector that dials a prohibited host, which is why
 * `test/prohibitedHosts.test.ts` now reads the hosts out of the registry and
 * checks them against the code (comments stripped — a comment issues no
 * requests, and the note you are reading has to be allowed to exist).
 *
 * Cboe publishes every one of these tenors itself, plus VXN, which the Yahoo
 * path never fetched at all. There was nothing to trade away.
 *
 * A tenor that fails, or answers without a positive finite price, is `null`
 * with its reason recorded. It used to be 0 behind a bare `catch`, which is
 * why the production log could print `VIX: 0.00` and say nothing about why.
 */
async function fetchVixTerms(): Promise<VixTerms> {
  const entries = Object.entries(VIX_SYMBOLS) as [VixKey, string][];
  const values = {} as Record<VixKey, number | null>;
  const failures: Partial<Record<VixKey, string>> = {};

  await Promise.all(entries.map(async ([key, symbol]) => {
    try {
      const { data } = await axios.get(QUOTE_URL(symbol), { timeout: 8000 });
      const px = Number(data?.data?.current_price);
      if (Number.isFinite(px) && px > 0) {
        values[key] = px;
      } else {
        values[key] = null;
        failures[key] = `${symbol}.json carried no positive current_price`;
      }
    } catch (err) {
      values[key] = null;
      failures[key] = describeHttpError(err);
    }
  }));

  return { values, failures };
}

/**
 * One line per failed tenor would repeat the same 403 six times; group the
 * tenors that failed for the same reason.
 */
function summariseFailures(failures: Partial<Record<VixKey, string>>): string | undefined {
  const byReason = new Map<string, string[]>();
  for (const key of Object.keys(VIX_SYMBOLS) as VixKey[]) {
    const reason = failures[key];
    if (reason === undefined) continue;
    byReason.set(reason, [...(byReason.get(reason) ?? []), key]);
  }
  if (byReason.size === 0) return undefined;
  return [...byReason].map(([reason, keys]) => `${keys.join(', ')}: ${reason}`).join('; ');
}

/** A reading, or the word "unavailable" with its reason. Never `0.00` for "no answer". */
function reading(v: number | null, why: string | undefined): string {
  return v != null ? v.toFixed(2) : `unavailable (${why ?? 'no reason recorded'})`;
}

/** The status line `fetchAll` logs. Exported so the wording is testable. */
export function describeCBOE(d: CBOEData): string {
  return `[cboe] Updated — VIX: ${reading(d.vix, d.vixUnavailable)} | ` +
    `P/C Ratio: ${reading(d.putCallRatioTotal, d.putCallUnavailable)}`;
}

/** What this cycle means for /api/health. Exported for the tests. */
export function cboeHealthOf(d: CBOEData): CBOEHealth {
  const vixValues = (Object.keys(VIX_SYMBOLS) as VixKey[]).map((k) => d[k]);
  const anyVix = vixValues.some((v) => v != null);
  const allVix = vixValues.every((v) => v != null);
  const pcr = d.putCallRatioTotal != null;
  const problems = [
    d.vixUnavailable ? `VIX tenors unavailable — ${d.vixUnavailable}` : null,
    d.putCallUnavailable ? `put/call unavailable — ${d.putCallUnavailable}` : null,
  ].filter((p): p is string => p !== null).join(' | ');

  if (!anyVix && !pcr) return { ok: false, reason: problems || 'Cboe returned nothing usable.' };
  if (allVix && pcr) return { ok: true };
  return { ok: true, degraded: true, reason: problems };
}

interface PutCallValues {
  putCallRatioEquity: number;
  putCallRatioIndex: number;
  putCallRatioTotal: number;
  // Nullable, unlike the three ratios above. A missing ratio fails the whole
  // block, because a put/call read is the point of this endpoint; a missing
  // volume is one absent reading and must not take the ratios down with it.
  // It must not become a 0 either — `?? 0` here published an equity call
  // volume of zero from a row that carried none, inside an `ok: true` block,
  // which is this file's own header defect surviving five fields to the right
  // of where it was fixed.
  equityCallVolume: number | null;
  equityPutVolume: number | null;
  indexCallVolume: number | null;
  indexPutVolume: number | null;
  totalOptionsVolume: number | null;
}

/** Either the block or the reason there isn't one. Never a silent `{}`. */
type PutCallBlock =
  | { ok: true; values: PutCallValues }
  | { ok: false; reason: string };

async function fetchPutCallRatios(): Promise<PutCallBlock> {
  try {
    const { data } = await axios.get(PCR_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 8000,
    });

    const today = data?.data?.[0];
    if (!today) {
      return { ok: false, reason: 'options_volume.json returned no rows.' };
    }

    // Each field parsed on its own terms. The outer failure was handled, but
    // a *present* row missing a field fell to `parseFloat(undefined ?? 0)` —
    // which is 0 — inside an `ok: true` block. That is the defect this file's
    // own header describes, surviving at field granularity: a put/call ratio
    // of 0.00, coloured green, from a response that simply did not carry one.
    const ratios = {
      putCallRatioEquity: numeric(today.equity_put_call_ratio),
      putCallRatioIndex: numeric(today.index_put_call_ratio),
      putCallRatioTotal: numeric(today.total_put_call_ratio),
    };
    const missing = Object.entries(ratios)
      .filter(([, v]) => v === null)
      .map(([k]) => k);
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `options_volume.json carried no ${missing.join(', ')}.`,
      };
    }

    return { ok: true, values: {
      putCallRatioEquity: ratios.putCallRatioEquity!,
      putCallRatioIndex: ratios.putCallRatioIndex!,
      putCallRatioTotal: ratios.putCallRatioTotal!,
      equityCallVolume: numeric(today.equity_call_volume),
      equityPutVolume: numeric(today.equity_put_volume),
      indexCallVolume: numeric(today.index_call_volume),
      indexPutVolume: numeric(today.index_put_volume),
      totalOptionsVolume: numeric(today.total_volume),
    } };
  } catch (err: any) {
    // Reported, not swallowed. This is currently a 403, and for a long time it
    // was rendered as a put/call ratio of 0.00.
    return { ok: false, reason: describeHttpError(err) };
  }
}

async function fetchAll(): Promise<void> {
  try {
    const [vixData, pcr] = await Promise.all([
      fetchVixTerms(),
      fetchPutCallRatios(),
    ]);

    const vixUnavailable = summariseFailures(vixData.failures);
    cboeData = {
      ...vixData.values,
      ...(vixUnavailable ? { vixUnavailable } : {}),
      ...(pcr.ok
        ? pcr.values
        : {
            putCallRatioEquity: null, putCallRatioIndex: null, putCallRatioTotal: null,
            equityCallVolume: null, equityPutVolume: null, indexCallVolume: null,
            indexPutVolume: null, totalOptionsVolume: null,
            putCallUnavailable: pcr.reason,
          }),
      updatedAt: new Date().toISOString(),
      source: 'cboe',
    };

    onCBOEUpdate?.(cboeData);
    const health = cboeHealthOf(cboeData);
    onHealth?.(health);
    (health.ok && !health.degraded ? console.log : console.error)(describeCBOE(cboeData));
  } catch (err: any) {
    onHealth?.({ ok: false, reason: describeHttpError(err) });
    console.error('[cboe] fetch error:', err.message);
  }
}

export async function startCBOE(): Promise<void> {
  await fetchAll();
  // See the note in stooq.ts: the listener keeps the server alive, not this.
  setInterval(singleFlight('cboe', fetchAll), 5 * 60_000).unref(); // every 5 min
  console.log('[cboe] Started — VIX + put/call ratios (no key required)');
}
