/**
 * U.S. Treasury FiscalData — Debt to the Penny. Keyless.
 *
 * Rights: `TREASURY_FISCALDATA` in provenance/rights.ts. The publisher's own
 * words (fiscaldata.treasury.gov/about-us, read 2026-12-03): "The data on this
 * site is available to copy, adapt, redistribute, or otherwise use for
 * non-commercial and commercial purposes."
 *
 * The dataset updates once per business day, so the poll is hourly. A row with
 * no readable total is not a reading: it is not cached, and the cycle reports
 * the failure rather than publishing a zero debt.
 */
import axios from 'axios';
import { describeHttpError } from '../httpError';
import { numeric } from '../optionalNumber';
import { singleFlight } from '../singleFlight';

export const TREASURY_URL =
  'https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny';

export interface TreasuryDebt {
  /** The date the figures are as of (YYYY-MM-DD), the vendor's own field. */
  recordDate: string;
  totalPublicDebt: number;
  debtHeldByPublic: number | null;
  intragovernmentalHoldings: number | null;
  source: 'treasury';
  fetchedAt: string;
}

export interface TreasuryHealth { ok: boolean; reason?: string }

let latest: TreasuryDebt | null = null;
let onHealth: ((h: TreasuryHealth) => void) | null = null;

export function onTreasuryHealth(h: (x: TreasuryHealth) => void): void { onHealth = h; }
export function getTreasuryDebt(): TreasuryDebt | null { return latest; }

/** Parse one API body. Returns null, with a reason, for anything not a reading. */
export function parseDebtToPenny(body: unknown, fetchedAt: string):
  { debt: TreasuryDebt } | { reason: string } {
  const row = (body as { data?: unknown[] } | null)?.data?.[0] as Record<string, unknown> | undefined;
  if (!row) return { reason: 'Treasury returned no rows for Debt to the Penny.' };
  const recordDate = typeof row.record_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.record_date)
    ? row.record_date : null;
  const total = numeric(row.tot_pub_debt_out_amt);
  if (!recordDate) return { reason: 'Treasury row has no readable record_date.' };
  if (total === null || !(total > 0)) return { reason: 'Treasury row has no readable total public debt.' };
  return {
    debt: {
      recordDate,
      totalPublicDebt: total,
      debtHeldByPublic: numeric(row.debt_held_public_amt),
      intragovernmentalHoldings: numeric(row.intragov_hold_amt),
      source: 'treasury',
      fetchedAt,
    },
  };
}

async function fetchDebt(): Promise<void> {
  try {
    const { data } = await axios.get(TREASURY_URL, {
      params: { sort: '-record_date', 'page[size]': 1 },
      timeout: 15_000,
    });
    const r = parseDebtToPenny(data, new Date().toISOString());
    if ('reason' in r) { onHealth?.({ ok: false, reason: r.reason }); return; }
    latest = r.debt;
    onHealth?.({ ok: true });
  } catch (err) {
    const reason = describeHttpError(err);
    console.warn('[treasury] fetch error:', reason);
    onHealth?.({ ok: false, reason });
  }
}

export async function startTreasury(): Promise<void> {
  await fetchDebt();
  setInterval(singleFlight('treasury', fetchDebt), 60 * 60_000).unref();
  console.log('[treasury] Started — Debt to the Penny, hourly');
}
