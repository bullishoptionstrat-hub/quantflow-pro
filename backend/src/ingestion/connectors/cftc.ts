/**
 * CFTC Commitments of Traders — Traders in Financial Futures, futures only.
 * Keyless, from the CFTC's own Public Reporting Environment.
 *
 * Rights: `CFTC_COT` in provenance/rights.ts. The publisher's own words
 * (cftc.gov/WebPolicy, read 2026-12-03): "Government information at the CFTC
 * website is in the public domain. Public domain information may be freely
 * distributed and copied, but it is requested that in any subsequent use the
 * CFTC be given appropriate acknowledgement." The macro page names the CFTC.
 *
 * The report is weekly. `reportDate` is the Tuesday the positions are as of,
 * not the day it was released, and is published as such. A market with no row
 * or an unreadable open interest is absent, never a zero position.
 */
import axios from 'axios';
import { describeHttpError } from '../httpError';
import { numeric } from '../optionalNumber';
import { singleFlight } from '../singleFlight';

export const CFTC_TFF_URL = 'https://publicreporting.cftc.gov/resource/gpe5-46if.json';

/** CFTC contract market codes, confirmed against the API on 2026-12-03. */
export const COT_MARKETS: Readonly<Record<string, string>> = {
  '13874A': 'E-mini S&P 500',
  '209742': 'Nasdaq mini',
  '1170E1': 'VIX futures',
};

export interface CotPosition { long: number | null; short: number | null }

export interface CotReport {
  code: string;
  market: string;
  /** YYYY-MM-DD: the Tuesday the positions are as of. */
  reportDate: string;
  openInterest: number;
  dealer: CotPosition;
  assetManager: CotPosition;
  leveragedFunds: CotPosition;
  source: 'cftc';
}

export interface CftcHealth { ok: boolean; degraded?: boolean; reason?: string }

const reports = new Map<string, CotReport>();
let onHealth: ((h: CftcHealth) => void) | null = null;

export function onCftcHealth(h: (x: CftcHealth) => void): void { onHealth = h; }
export function getCotReports(): CotReport[] {
  return Object.keys(COT_MARKETS).flatMap((c) => reports.get(c) ?? []);
}

/** One API row to a report, or null when it is not one. */
export function parseCotRow(row: Record<string, unknown>): CotReport | null {
  const code = typeof row.cftc_contract_market_code === 'string' ? row.cftc_contract_market_code : '';
  const market = COT_MARKETS[code];
  const date = typeof row.report_date_as_yyyy_mm_dd === 'string'
    ? row.report_date_as_yyyy_mm_dd.slice(0, 10) : '';
  const oi = numeric(row.open_interest_all);
  if (!market || !/^\d{4}-\d{2}-\d{2}$/.test(date) || oi === null || !(oi > 0)) return null;
  const pos = (l: string, s: string): CotPosition => ({ long: numeric(row[l]), short: numeric(row[s]) });
  return {
    code, market, reportDate: date, openInterest: oi,
    dealer: pos('dealer_positions_long_all', 'dealer_positions_short_all'),
    assetManager: pos('asset_mgr_positions_long', 'asset_mgr_positions_short'),
    leveragedFunds: pos('lev_money_positions_long', 'lev_money_positions_short'),
    source: 'cftc',
  };
}

/** Latest report per market from a body ordered newest first. */
export function latestByMarket(body: unknown): CotReport[] {
  if (!Array.isArray(body)) return [];
  const out = new Map<string, CotReport>();
  for (const row of body) {
    const r = row && typeof row === 'object' ? parseCotRow(row as Record<string, unknown>) : null;
    if (r && (!out.has(r.code) || out.get(r.code)!.reportDate < r.reportDate)) out.set(r.code, r);
  }
  return [...out.values()];
}

async function fetchCot(): Promise<void> {
  try {
    const codes = Object.keys(COT_MARKETS).map((c) => `'${c}'`).join(',');
    const { data } = await axios.get(CFTC_TFF_URL, {
      params: {
        $where: `cftc_contract_market_code in(${codes})`,
        $order: 'report_date_as_yyyy_mm_dd DESC',
        $limit: 12,
      },
      timeout: 20_000,
    });
    const got = latestByMarket(data);
    for (const r of got) reports.set(r.code, r);
    const missing = Object.keys(COT_MARKETS).filter((c) => !got.some((r) => r.code === c));
    if (got.length === 0) {
      onHealth?.({ ok: false, reason: 'CFTC returned no readable Traders in Financial Futures rows.' });
    } else if (missing.length > 0) {
      onHealth?.({ ok: true, degraded: true, reason: `No readable row for ${missing.map((c) => COT_MARKETS[c]).join(', ')}.` });
    } else {
      onHealth?.({ ok: true });
    }
  } catch (err) {
    const reason = describeHttpError(err);
    console.warn('[cftc] fetch error:', reason);
    onHealth?.({ ok: false, reason });
  }
}

export async function startCftc(): Promise<void> {
  await fetchCot();
  setInterval(singleFlight('cftc', fetchCot), 6 * 60 * 60_000).unref();
  console.log('[cftc] Started — Traders in Financial Futures, every 6h');
}
