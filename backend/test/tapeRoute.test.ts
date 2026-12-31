/**
 * The tape listing: `TapeStore.days()` / `batchMetaFor()`, both stores, and
 * `GET /api/tape/days[/:date/batches]` behind requireAuth.
 *
 * Metadata only and fail closed: a store that cannot answer is a 502 naming
 * the failure, never an empty list; a count PostgREST sends unreadable is
 * refused, never read as zero; no payload is selected or returned.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  MemoryTapeStore, SupabaseTapeStore, TapeStore, encodeBatch, tapeRowOf, tapeDaysOf,
} from '../src/persistence/tape';
import type { RawPrint } from '../src/ingestion/flowEngineAdapter';
import { tapeRouter, isTradeDate } from '../src/routes/tape';

const T0 = Date.parse('2026-12-29T15:00:00Z');
function row(i: number, t: number) {
  const p: RawPrint = {
    id: `tradier-${t}-${i}`, ts: t, symbol: 'SPY', root: 'SPY', expiry: '2026-12-31', strike: 600, right: 'C', price: 1.25, size: 1 + i,
    exchange: 'C', bid: 1.2, ask: 1.3, quoteTs: t, source: 'tradier',
  };
  return tapeRowOf({ print: p, ts: t, receivedAt: t + 40 });
}
const batch = (date: string, t: number, n: number) => encodeBatch(date, Array.from({ length: n }, (_, i) => row(i, t + i * 1000)));

async function memoryStore(): Promise<MemoryTapeStore> {
  const s = new MemoryTapeStore();
  await s.insertBatch(batch('2026-12-30', T0 + 86_400_000 + 60_000, 4));
  await s.insertBatch(batch('2026-12-29', T0 + 60_000, 3));
  await s.insertBatch(batch('2026-12-29', T0, 2));
  return s;
}

test('days are per trade date, oldest first, summing the batch metadata', async () => {
  const s = await memoryStore();
  const days = await s.days();
  assert.deepEqual(days.map((d) => [d.tradeDate, d.batches, d.prints]), [['2026-12-29', 2, 5], ['2026-12-30', 1, 4]]);
  const d29 = days[0]!;
  const b29 = s.rows.filter((b) => b.trade_date === '2026-12-29');
  assert.equal(d29.payloadBytes, b29.reduce((n, b) => n + b.payload_bytes, 0));
  assert.equal(d29.rawBytes, b29.reduce((n, b) => n + b.raw_bytes, 0));
  assert.equal(d29.firstTradeAt, new Date(T0).toISOString());
  assert.equal(d29.lastTradeAt, new Date(T0 + 60_000 + 2_000).toISOString());
});

test('one date\'s batches come in trade-time order with no payload', async () => {
  const s = await memoryStore();
  const meta = await s.batchMetaFor('2026-12-29');
  assert.deepEqual(meta.map((m) => m.printCount), [2, 3]);
  for (const m of meta) {
    assert.ok(!('payload' in m));
    assert.match(m.sha256, /^[0-9a-f]{64}$/);
    assert.equal(m.format, 'tape-ndjson-gzip/1');
  }
  assert.deepEqual(await s.batchMetaFor('2026-12-31'), []);
});

/** A PostgREST double: records the columns asked for and answers the rows given. */
function fakeDb(tables: Record<string, Record<string, unknown>[]>, opts: { error?: string } = {}) {
  const seen: { table: string; select: string; range?: [number, number] }[] = [];
  const db = {
    from(table: string) {
      const q: any = { table, select: '', filters: [] as [string, unknown][] };
      const chain: any = {
        select(cols: string) { q.select = cols; return chain; },
        eq(c: string, v: unknown) { q.filters.push([c, v]); return chain; },
        order() { return chain; },
        range(a: number, b: number) { q.range = [a, b]; return chain; },
        then(ok: (v: unknown) => void, bad: (e: unknown) => void) {
          seen.push({ table, select: q.select, range: q.range });
          if (opts.error) return Promise.resolve({ data: null, error: { message: opts.error } }).then(ok, bad);
          let rows = tables[table] ?? [];
          for (const [c, v] of q.filters) rows = rows.filter((r) => r[c] === v);
          if (q.range) rows = rows.slice(q.range[0], q.range[1] + 1);
          return Promise.resolve({ data: rows, error: null }).then(ok, bad);
        },
      };
      return chain;
    },
  };
  return { db: db as any, seen };
}

test('the Supabase store reads the days view, and refuses a count it cannot read', async () => {
  const good = { trade_date: '2026-12-30', batches: 146, prints: '267432', payload_bytes: 5368210, raw_bytes: 58082255,
    first_trade_at: '2026-12-30T20:28:44.705+00:00', last_trade_at: '2026-12-30T21:56:53.057+00:00' };
  const { db, seen } = fakeDb({ tradier_tape_days: [good] });
  const days = await new SupabaseTapeStore(db).days();
  assert.deepEqual(days, [{ tradeDate: '2026-12-30', batches: 146, prints: 267432, payloadBytes: 5368210, rawBytes: 58082255,
    firstTradeAt: '2026-12-30T20:28:44.705Z', lastTradeAt: '2026-12-30T21:56:53.057Z' }]);
  assert.equal(seen[0]!.table, 'tradier_tape_days');
  for (const bad of [{ prints: null }, { payload_bytes: 'x' }, { batches: -1 }, { raw_bytes: 1.5 }, { first_trade_at: 'never' }]) {
    const { db: d2 } = fakeDb({ tradier_tape_days: [{ ...good, ...bad }] });
    await assert.rejects(new SupabaseTapeStore(d2).days(), /did not answer/, JSON.stringify(bad));
  }
});

test('the Supabase store lists one date\'s batches without selecting the payload, paging by 1000', async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => ({
    trade_date: '2026-12-30', first_trade_at: new Date(T0 + i).toISOString(), last_trade_at: new Date(T0 + i + 1).toISOString(),
    print_count: 2, raw_bytes: 100, payload_bytes: 40, sha256: i.toString(16).padStart(64, '0'), format: 'tape-ndjson-gzip/1', payload: '\\x00',
  }));
  const { db, seen } = fakeDb({ tradier_tape_batches: rows });
  const meta = await new SupabaseTapeStore(db).batchMetaFor('2026-12-30');
  assert.equal(meta.length, 1001);
  assert.equal(seen.length, 2);
  for (const s of seen) assert.doesNotMatch(s.select, /payload,|payload$|\*/, s.select);
  assert.ok(!('payload' in meta[0]!));
});

async function get(store: TapeStore | null, path: string): Promise<{ status: number; json: any }> {
  const app = express();
  app.use('/api/tape', tapeRouter(() => store));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/tape${path}`);
    return { status: res.status, json: await res.json() };
  } finally { server.close(); }
}

test('the route answers what the store holds', async () => {
  const s = await memoryStore();
  const d = await get(s, '/days');
  assert.equal(d.status, 200);
  assert.deepEqual(d.json, { status: 'OK', store: 'memory', days: await s.days() });
  const b = await get(s, '/days/2026-12-29/batches');
  assert.equal(b.status, 200);
  assert.equal(b.json.tradeDate, '2026-12-29');
  assert.deepEqual(b.json.batches, await s.batchMetaFor('2026-12-29'));
});

test('no store is a 503 that says so, and a store that fails is a 502 naming it, scrubbed — never an empty list', async () => {
  const none = await get(null, '/days');
  assert.equal(none.status, 503);
  assert.equal(none.json.status, 'UNAVAILABLE');
  assert.ok(!('days' in none.json));
  const key = 'sk_live_' + 'abcdef0123456789abcdef0123';
  const broken: TapeStore = {
    kind: 'supabase', insertBatch: async () => {}, usage: async () => ({ batches: 0, prints: 0, payloadBytes: 0 }),
    batchesFor: async () => [], days: async () => { throw new Error(`fetch failed https://x?apikey=${key}`); },
    batchMetaFor: async () => { throw new Error('boom'); },
  };
  const f = await get(broken, '/days');
  assert.equal(f.status, 502);
  assert.match(f.json.reason, /did not answer/);
  assert.ok(!f.json.reason.includes(key), f.json.reason);
  assert.ok(!('days' in f.json));
  assert.equal((await get(broken, '/days/2026-12-30/batches')).status, 502);
});

test('a date that is not a calendar date is refused, not rolled over', async () => {
  for (const bad of ['2026-02-30', '2026-13-01', 'today', '2026-1-5']) {
    assert.equal(isTradeDate(bad), false, bad);
    const r = await get(new MemoryTapeStore(), `/days/${bad}/batches`);
    assert.equal(r.status, 400, bad);
  }
  assert.equal(isTradeDate('2028-02-29'), true);
});

test('the route is behind requireAuth, never the demo tier, and the view is migrated with its grants revoked', () => {
  const server = readFileSync(join(__dirname, '..', 'src', 'server.ts'), 'utf8');
  assert.match(server, /app\.use\('\/api\/tape', requireAuth, tapeRouterDefault\)/);
  assert.doesNotMatch(server, /'\/api\/tape'[^\n]*requireAuthOrDemo/);
  const sql = readFileSync(join(__dirname, '..', '..', 'supabase', 'migrations', '20261231120000_tradier_tape_days.sql'), 'utf8');
  assert.match(sql, /create or replace view public\.tradier_tape_days\s+with \(security_invoker = true\)/);
  assert.match(sql, /revoke all on public\.tradier_tape_days from anon, authenticated/);
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /\bpayload\b(?!_bytes)/);
});

test('tapeDaysOf is the view in TS: the memory and Supabase stores agree on one batch set', async () => {
  const s = await memoryStore();
  const meta = (await Promise.all(['2026-12-29', '2026-12-30'].map((d) => s.batchMetaFor(d)))).flat();
  assert.deepEqual(tapeDaysOf(meta), await s.days());
  // The SQL view groups by trade_date with count/sum/min/max; the TS does the same.
  const sql = readFileSync(join(__dirname, '..', '..', 'supabase', 'migrations', '20261231120000_tradier_tape_days.sql'), 'utf8');
  for (const term of ['count(*)', 'sum(print_count)', 'sum(payload_bytes)', 'sum(raw_bytes)', 'min(first_trade_at)', 'max(last_trade_at)', 'group by trade_date']) {
    assert.ok(sql.includes(term), term);
  }
});
