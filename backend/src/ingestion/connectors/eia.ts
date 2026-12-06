/**
 * U.S. Energy Information Administration (api.eia.gov, API v2). Free key.
 *
 * Rights: `EIA_OPEN_DATA` in provenance/rights.ts, quoting eia.gov's copyright
 * and reuse page as recorded in docs/FREE_DATA_SOURCES.md (read 2026-12-03).
 *
 * Four series, one request each:
 *   WCESTUS1  weekly U.S. ending crude oil stocks excluding SPR (thousand barrels)
 *   RWTC      WTI Cushing spot, daily ($/bbl)
 *   RBRTE     Brent spot, daily ($/bbl)
 *   RNGWHHD   Henry Hub natural gas spot, daily ($/MMBtu)
 *
 * The response shape and these series ids are from EIA's API v2 documentation.
 * No body has been recorded from the live API here: the host is refused by
 * this container's network policy, so the fixture in test/fixtures/free is
 * constructed from that documented shape, not captured.
 *
 * A row with no readable value is not a reading: that series is left out, and
 * the cycle reports it. Nothing is published as zero.
 */
import axios from 'axios';
import { describeHttpError } from '../httpError';
import { numeric } from '../optionalNumber';
import { singleFlight } from '../singleFlight';
import { isShuttingDown } from '../../lifecycle';

export const EIA_BASE = 'https://api.eia.gov/v2';

export interface EiaSeriesDef {
  id: string;
  route: string;
  frequency: 'weekly' | 'daily';
  label: string;
}

export const EIA_SERIES: readonly EiaSeriesDef[] = [
  { id: 'WCESTUS1', route: 'petroleum/stoc/wstk', frequency: 'weekly', label: 'U.S. crude oil stocks ex-SPR' },
  { id: 'RWTC', route: 'petroleum/pri/spt', frequency: 'daily', label: 'WTI Cushing spot' },
  { id: 'RBRTE', route: 'petroleum/pri/spt', frequency: 'daily', label: 'Brent spot' },
  { id: 'RNGWHHD', route: 'natural-gas/pri/fut', frequency: 'daily', label: 'Henry Hub natural gas spot' },
];

export interface EiaReading {
  seriesId: string;
  label: string;
  /** The vendor's own period (YYYY-MM-DD): the week or day the value is for. */
  period: string;
  value: number;
  /** The previous period's value, or null when EIA sent none readable. */
  previousValue: number | null;
  units: string | null;
  frequency: 'weekly' | 'daily';
  source: 'eia';
  fetchedAt: string;
}

export interface EiaHealth { ok: boolean; degraded?: boolean; reason?: string }

const latest = new Map<string, EiaReading>();
let onHealth: ((h: EiaHealth) => void) | null = null;

export function onEiaHealth(h: (x: EiaHealth) => void): void { onHealth = h; }
export function getEiaReadings(): EiaReading[] {
  return EIA_SERIES.map((s) => latest.get(s.id)).filter((r): r is EiaReading => !!r);
}

/** Parse one API v2 body for one series. Returns a reason for anything not a reading. */
export function parseEiaSeries(body: unknown, def: EiaSeriesDef, fetchedAt: string):
  { reading: EiaReading } | { reason: string } {
  const b = body as { error?: unknown; response?: { data?: unknown[] } } | null;
  if (b && typeof b.error === 'string') return { reason: `EIA ${def.id}: ${b.error}` };
  const rows = (b?.response?.data ?? []).filter(
    (r): r is Record<string, unknown> => !!r && typeof r === 'object' && (r as Record<string, unknown>).series === def.id,
  );
  // Newest first, whatever order EIA returned.
  rows.sort((a, c) => String(c.period ?? '').localeCompare(String(a.period ?? '')));
  const row = rows[0];
  if (!row) return { reason: `EIA returned no rows for ${def.id}.` };
  const period = typeof row.period === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.period) ? row.period : null;
  if (!period) return { reason: `EIA ${def.id} row has no readable period.` };
  const value = numeric(row.value);
  if (value === null || !(value > 0)) return { reason: `EIA ${def.id} row has no readable value.` };
  const prev = rows[1] ? numeric(rows[1].value) : null;
  return {
    reading: {
      seriesId: def.id,
      label: def.label,
      period,
      value,
      previousValue: prev !== null && prev > 0 ? prev : null,
      units: typeof row.units === 'string' && row.units ? row.units : null,
      frequency: def.frequency,
      source: 'eia',
      fetchedAt,
    },
  };
}

async function fetchSeries(def: EiaSeriesDef, key: string): Promise<EiaReading | string> {
  try {
    const { data } = await axios.get(`${EIA_BASE}/${def.route}/data/`, {
      params: {
        api_key: key,
        frequency: def.frequency,
        'data[0]': 'value',
        'facets[series][]': def.id,
        'sort[0][column]': 'period',
        'sort[0][direction]': 'desc',
        length: 2,
      },
      timeout: 20_000,
    });
    const r = parseEiaSeries(data, def, new Date().toISOString());
    return 'reason' in r ? r.reason : r.reading;
  } catch (err) {
    return `EIA ${def.id}: ${describeHttpError(err)}`;
  }
}

async function fetchAll(): Promise<void> {
  if (isShuttingDown()) return;
  const key = (process.env.EIA_API_KEY ?? '').trim();
  if (!key) { onHealth?.({ ok: false, reason: 'EIA_API_KEY is not set.' }); return; }
  const failures: string[] = [];
  for (const def of EIA_SERIES) {
    if (isShuttingDown()) return;
    const r = await fetchSeries(def, key);
    if (typeof r === 'string') failures.push(r);
    else latest.set(def.id, r);
  }
  if (failures.length === 0) onHealth?.({ ok: true });
  else if (failures.length < EIA_SERIES.length) onHealth?.({ ok: true, degraded: true, reason: failures.join(' · ') });
  else {
    console.warn('[eia] every series failed:', failures[0]);
    onHealth?.({ ok: false, reason: failures.join(' · ') });
  }
}

export async function startEia(): Promise<void> {
  if (!(process.env.EIA_API_KEY ?? '').trim()) {
    console.log('[eia] No key — skipped');
    return;
  }
  await fetchAll();
  // EIA publishes daily prices and weekly stocks; every six hours is ample.
  setInterval(singleFlight('eia', fetchAll), 6 * 60 * 60_000).unref();
  console.log('[eia] Started — crude stocks, WTI, Brent, Henry Hub; every 6h');
}
