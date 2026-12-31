/**
 * A PostgREST-shaped client for store tests, with the one property the older
 * per-file stubs did not have: a SERVER ROW CAP.
 *
 * PostgREST answers at most `max-rows` rows per request whatever `limit` or
 * `range` the client asked for, and it says nothing about having stopped:
 * the reply is a plain array, shorter than the table. Supabase ships that
 * setting at 1,000. A stub that returns every row hides exactly the defect a
 * report over a growing table has to be tested for — which is how
 * `trackRecord()` and `backtest()` read the first page of `signal_history`
 * and published it as the population (external audit, 2026-12-31).
 *
 * Filters, multi-column ordering, `limit`/`range` and exact counts behave as
 * PostgREST does for the shapes the stores use. Timestamps compare as
 * instants, numbers as numbers, everything else as strings. A filter or
 * method the stores start using that this stub does not know throws, rather
 * than being ignored — an ignored filter is how a stub passes for the wrong
 * reason.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export type Row = Record<string, unknown>;

export interface StubOptions {
  /** PostgREST `max-rows`: the most rows one request can return. */
  maxRows?: number;
  /** Called with every data reply, for tests that count what was read. */
  onRead?: (table: string, rows: Row[]) => void;
}

const ISO = /^\d{4}-\d{2}-\d{2}T/;

function cmp(a: unknown, b: unknown): number {
  if (typeof a === 'number' || typeof b === 'number') return Number(a) - Number(b);
  if (typeof a === 'string' && typeof b === 'string' && ISO.test(a) && ISO.test(b)) {
    return Date.parse(a) - Date.parse(b);
  }
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function postgrestStub(tables: Record<string, Row[]>, opts: StubOptions = {}): SupabaseClient {
  const cap = opts.maxRows ?? Infinity;
  const make = (table: string) => {
    const source = tables[table];
    if (!source) throw new Error(`postgrestStub: no table ${table}`);
    const filters: ((r: Row) => boolean)[] = [];
    const orders: { col: string; asc: boolean }[] = [];
    let head = false;
    let counting = false;
    let lo = 0;
    let hi = Infinity;
    const b: any = {
      select: (_cols: string, o?: { count?: string; head?: boolean }) => {
        head = o?.head === true;
        counting = o?.count === 'exact';
        return b;
      },
      eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return b; },
      neq: (k: string, v: unknown) => { filters.push((r) => r[k] !== v); return b; },
      is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return b; },
      in: (k: string, vs: unknown[]) => { const s = new Set(vs); filters.push((r) => s.has(r[k])); return b; },
      gt: (k: string, v: unknown) => { filters.push((r) => cmp(r[k], v) > 0); return b; },
      gte: (k: string, v: unknown) => { filters.push((r) => cmp(r[k], v) >= 0); return b; },
      lt: (k: string, v: unknown) => { filters.push((r) => cmp(r[k], v) < 0); return b; },
      lte: (k: string, v: unknown) => { filters.push((r) => cmp(r[k], v) <= 0); return b; },
      order: (col: string, o?: { ascending?: boolean }) => { orders.push({ col, asc: o?.ascending !== false }); return b; },
      limit: (n: number) => { hi = lo + n; return b; },
      range: (a: number, z: number) => { lo = a; hi = z + 1; return b; },
      then: (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        let rows = source.filter((r) => filters.every((f) => f(r)));
        if (orders.length > 0) {
          rows = [...rows].sort((x, y) => {
            for (const o of orders) {
              const c = cmp(x[o.col], y[o.col]);
              if (c !== 0) return o.asc ? c : -c;
            }
            return 0;
          });
        }
        const count = counting ? rows.length : null;
        const data = head ? null : rows.slice(lo, Math.min(hi, lo + cap));
        if (data) opts.onRead?.(table, data);
        return Promise.resolve({ data, count, error: null }).then(resolve, reject);
      },
    };
    return new Proxy(b, {
      get(t, p) {
        if (p in t) return t[p];
        if (typeof p === 'string' && p !== 'catch' && p !== 'finally') {
          throw new Error(`postgrestStub: ${p}() is not implemented — add it rather than ignore it`);
        }
        return undefined;
      },
    });
  };
  return { from: (t: string) => make(t) } as unknown as SupabaseClient;
}
