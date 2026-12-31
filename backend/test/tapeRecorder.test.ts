/**
 * The raw Tradier tape: what is recorded, what is refused and why, how it is
 * stored, and that an exported day imports through Event Model V2.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MemoryTapeStore, TapeBatch, TapeRecorder, TapeStore, TAPE_FLUSH_MS, TAPE_FLUSH_PRINTS, decodeBatch, encodeBatch,
  tapeMaxBytes, tapeRowOf, TAPE_DEFAULT_MAX_BYTES, byteaToBuffer,
} from '../src/persistence/tape';
import type { AcceptedPrint, RawPrint } from '../src/ingestion/flowEngineAdapter';
import { createIngestor } from '../src/ingestion/flowEngineAdapter';
import { exportTapeDay } from '../src/events/tapeExport';
import { parseTapeLines, recordedTapeSource } from '../src/events/tapeSource';
import { importHistorical } from '../src/events/importGate';
import { resetLifecycleForTests, pendingWrites } from '../src/lifecycle';

// 2026-12-28 (Mon) 15:00Z = 10:00 ET.
const T0 = Date.parse('2026-12-28T15:00:00Z');

function print(i: number, over: Partial<RawPrint> = {}): RawPrint {
  return {
    id: `tradier-SPY261231C00600000-${T0 + i * 1000}-${i}`, ts: T0 + i * 1000, symbol: 'SPY', root: 'SPY',
    expiry: '2026-12-31', strike: 600 + (i % 7), right: i % 2 ? 'C' : 'P', price: 1.25 + (i % 13) / 100, size: 1 + (i % 9),
    exchange: 'C', bid: 1.2 + (i % 13) / 100, ask: 1.3 + (i % 13) / 100, quoteTs: T0 + i * 1000, source: 'tradier', ...over,
  };
}
const accepted = (p: RawPrint): AcceptedPrint => ({ print: p, ts: p.ts!, receivedAt: p.ts! + 40 });

function recorder(store: TapeStore | null, o: Partial<{ held: boolean; mode: 'PRIVATE_RESEARCH' | 'PUBLIC_COMMERCIAL'; max: number | null; now: () => number }> = {}) {
  return new TapeRecorder(store, {
    mode: o.mode ?? 'PRIVATE_RESEARCH', maxBytes: o.max === undefined ? TAPE_DEFAULT_MAX_BYTES : o.max,
    isHeld: () => o.held ?? false, now: o.now ?? (() => T0),
  });
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test('a tape row keeps the quote and its own stamp, and an absent side is null, not 0', () => {
  const r = tapeRowOf(accepted(print(1)));
  assert.equal(r.b, 1.21); assert.equal(r.a, 1.31); assert.equal(r.qt, T0 + 1000);
  assert.equal(r.r, 'SPY'); assert.equal(r.e, '2026-12-31'); assert.equal(r.c, 'C');
  assert.equal(r.t, T0 + 1000); assert.equal(r.rt, T0 + 1040); assert.equal(r.src, 'tradier');
  const half = tapeRowOf(accepted(print(2, { bid: undefined, quoteTs: undefined })));
  assert.equal(half.b, null); assert.equal(half.qt, null); assert.equal(half.a, 1.32);
  assert.equal(tapeRowOf({ print: print(3), ts: T0, receivedAt: undefined }).rt, null);
});

test('a batch round-trips, and a changed payload or count is refused', () => {
  const rows = [1, 2, 3].map((i) => tapeRowOf(accepted(print(i))));
  const b = encodeBatch('2026-12-28', rows);
  assert.deepEqual(decodeBatch(b), rows);
  assert.equal(b.print_count, 3);
  assert.equal(b.payload.length, b.payload_bytes);
  assert.equal(b.first_trade_at, new Date(T0 + 1000).toISOString());
  assert.equal(b.last_trade_at, new Date(T0 + 3000).toISOString());
  const tampered = Buffer.from(b.payload); tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decodeBatch({ ...b, payload: tampered }), /hash mismatch/);
  assert.throws(() => decodeBatch({ ...b, print_count: 4 }), /holds 3 prints/);
  assert.throws(() => decodeBatch({ ...b, format: 'other' }), /unknown tape format/);
  assert.deepEqual(byteaToBuffer(`\\x${b.payload.toString('hex')}`), b.payload);
});

test('records Tradier prints in batches once usage is known; ignores other sources and synthetic prints', async () => {
  resetLifecycleForTests();
  const store = new MemoryTapeStore();
  let now = T0;
  const rec = recorder(store, { now: () => now });
  assert.equal(rec.status().state, 'STARTING');
  rec.observe(accepted(print(0)));
  assert.equal(rec.status().held, 1, 'nothing is buffered before the cap can be measured');
  await rec.init();
  assert.equal(rec.status().state, 'RECORDING');
  rec.observe(accepted(print(1, { source: 'polygon' })));
  rec.observe(accepted(print(2, { synthetic: true })));
  rec.observe(accepted(print(3, { replay: true })));
  for (let i = 0; i < TAPE_FLUSH_PRINTS; i++) rec.observe(accepted(print(10 + i)));
  await settle();
  assert.equal(store.rows.length, 1, 'a full buffer is written as one batch');
  assert.equal(store.rows[0]!.print_count, TAPE_FLUSH_PRINTS);
  rec.observe(accepted(print(9000)));
  await rec.tick(); assert.equal(store.rows.length, 1, 'not yet old enough');
  now += TAPE_FLUSH_MS;
  await rec.tick(); assert.equal(store.rows.length, 2);
  const s = rec.status();
  assert.equal(s.recorded.prints, TAPE_FLUSH_PRINTS + 1);
  assert.equal(s.stored!.prints, TAPE_FLUSH_PRINTS + 1);
  assert.ok(s.lastWriteAt !== null && s.bytesPerPrint! > 0);
});

test('a new ET trade date starts a new batch', async () => {
  resetLifecycleForTests();
  const store = new MemoryTapeStore();
  const rec = recorder(store); await rec.init();
  rec.observe(accepted(print(1)));
  const next = Date.parse('2026-12-29T15:00:00Z');
  rec.observe({ print: print(2, { ts: next, quoteTs: next }), ts: next, receivedAt: next });
  await rec.flush(); await settle();
  assert.deepEqual(store.rows.map((b) => [b.trade_date, b.print_count]), [['2026-12-28', 1], ['2026-12-29', 1]]);
});

test('held by the validator: displayed, counted, never recorded', async () => {
  resetLifecycleForTests();
  const store = new MemoryTapeStore();
  const rec = recorder(store, { held: true }); await rec.init();
  for (let i = 0; i < 5; i++) rec.observe(accepted(print(i)));
  await rec.flush(); await settle();
  assert.equal(store.rows.length, 0);
  assert.equal(rec.status().state, 'HELD');
  assert.equal(rec.status().held, 5);
});

test('rights: anything short of PERMITTED for PERSIST records nothing', async () => {
  resetLifecycleForTests();
  const store = new MemoryTapeStore();
  const rec = recorder(store, { mode: 'PUBLIC_COMMERCIAL' }); await rec.init();
  rec.observe(accepted(print(1)));
  await rec.flush();
  assert.equal(store.rows.length, 0);
  assert.equal(rec.status().state, 'REFUSED_RIGHTS');
  assert.equal(rec.status().refusedRights, 1);
});

test('no durable store, a malformed cap, or an unreadable usage: nothing is written and the state says why', async () => {
  resetLifecycleForTests();
  assert.equal(recorder(null).status().state, 'DISABLED_NO_STORE');
  assert.equal(tapeMaxBytes({}), TAPE_DEFAULT_MAX_BYTES);
  assert.equal(tapeMaxBytes({ TAPE_MAX_BYTES: '1000' }), 1000);
  for (const bad of ['0', '-5', '1.5', 'lots']) assert.equal(tapeMaxBytes({ TAPE_MAX_BYTES: bad }), null, bad);
  assert.equal(recorder(new MemoryTapeStore(), { max: null }).status().state, 'DISABLED_CONFIG');

  const broken: TapeStore = { kind: 'supabase', insertBatch: async () => { throw new Error('no'); },
    usage: async () => { throw new Error('relation "tradier_tape_usage" does not exist'); }, batchesFor: async () => [],
    days: async () => [], batchMetaFor: async () => [] };
  const rec = recorder(broken); await rec.init();
  rec.observe(accepted(print(1)));
  assert.equal(rec.status().state, 'REFUSED_USAGE_UNKNOWN');
  assert.equal(rec.status().buffered, 0);
  assert.match(rec.status().lastError!, /tradier_tape_usage/);
});

test('the size cap refuses writes loudly instead of filling the database', async () => {
  resetLifecycleForTests();
  const store = new MemoryTapeStore();
  const rec = recorder(store, { max: 600 }); await rec.init();
  for (let i = 0; i < 400; i++) rec.observe(accepted(print(i)));
  await rec.flush(); await settle();
  assert.equal(store.rows.length, 0, 'a batch that would pass the cap is not written');
  const s = rec.status();
  assert.equal(s.state, 'REFUSED_SIZE_CAP');
  assert.equal(s.refusedCap, 400);
  assert.match(s.reason, /TAPE_MAX_BYTES/);
  rec.observe(accepted(print(500)));
  assert.equal(rec.status().refusedCap, 401, 'later prints are counted as refused, not buffered');
  assert.equal(rec.status().buffered, 0);
});

test('a failed write is retried whole on the next tick and never merged into a newer date', async () => {
  resetLifecycleForTests();
  const ok = new MemoryTapeStore();
  let fail = true;
  const flaky: TapeStore = { kind: 'supabase', usage: () => ok.usage(), batchesFor: (d) => ok.batchesFor(d), days: () => ok.days(), batchMetaFor: (d) => ok.batchMetaFor(d),
    insertBatch: async (b: TapeBatch) => { if (fail) throw new Error('timeout'); await ok.insertBatch(b); } };
  const rec = recorder(flaky); await rec.init();
  rec.observe(accepted(print(1))); rec.observe(accepted(print(2)));
  await rec.flush(); await settle();
  assert.equal(rec.status().writeFailures, 1);
  assert.equal(rec.status().buffered, 2);
  const next = Date.parse('2026-12-29T15:00:00Z');
  rec.observe({ print: print(3, { ts: next, quoteTs: next }), ts: next, receivedAt: next });
  fail = false;
  await rec.tick(); await rec.flush(); await settle();
  assert.deepEqual(ok.rows.map((b) => [b.trade_date, b.print_count]).sort(), [['2026-12-28', 2], ['2026-12-29', 1]]);
});

test('every write is registered with the shutdown drain', async () => {
  resetLifecycleForTests();
  let release!: () => void;
  const slow: TapeStore = { kind: 'supabase', usage: async () => ({ batches: 0, prints: 0, payloadBytes: 0 }), batchesFor: async () => [], days: async () => [], batchMetaFor: async () => [],
    insertBatch: () => new Promise<void>((r) => { release = r; }) };
  const rec = recorder(slow); await rec.init();
  rec.observe(accepted(print(1)));
  const p = rec.flush();
  await settle();
  assert.equal(pendingWrites(), 1);
  release(); await p;
  assert.equal(pendingWrites(), 0);
});

test('the adapter tells print observers about accepted prints only', () => {
  const ing = createIngestor({ now: () => T0 + 10_000 });
  const seen: AcceptedPrint[] = [];
  ing.onAcceptedPrint((a) => seen.push(a));
  ing.onAcceptedPrint(() => { throw new Error('an observer that throws must not break ingest'); });
  ing.ingestPrint(print(1));
  ing.ingestPrint(print(2, { expiry: '20261231' }));
  ing.ingestPrint(print(3, { price: 0 }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.ts, T0 + 1000);
  assert.equal(seen[0]!.receivedAt, T0 + 10_000);
  assert.equal(ing.printActivity().tradier!.accepted, 1, 'the same prints printActivity counts');
});

test('an exported day de-duplicates, orders by trade time, and imports through Event Model V2', async () => {
  resetLifecycleForTests();
  const store = new MemoryTapeStore();
  // Ids sort in the opposite order to trade time, so ordering by id would show.
  const ids: Record<number, string> = { 1: 'tradier-z', 2: 'tradier-y', 3: 'tradier-x', 4: 'tradier-w' };
  const rows = [3, 1, 2].map((i) => tapeRowOf(accepted(print(i, { id: ids[i] }))));
  await store.insertBatch(encodeBatch('2026-12-28', rows.slice(0, 2)));
  await store.insertBatch(encodeBatch('2026-12-28', [rows[1]!, rows[2]!, tapeRowOf(accepted(print(4, { id: ids[4], bid: undefined })))]));
  const exp = await exportTapeDay(store, '2026-12-28');
  assert.equal(exp.status, 'OK');
  if (exp.status !== 'OK') return;
  assert.equal(exp.prints, 4); assert.equal(exp.duplicates, 1); assert.equal(exp.quotes, 3);
  const lines = parseTapeLines(exp.text);
  const tradeTimes = lines.filter((l) => l.type === 'trade').map((l) => l.record.eventTime);
  assert.deepEqual(tradeTimes, [...tradeTimes].sort((a, b) => a - b));

  const src = recordedTapeSource(lines);
  assert.equal(src.capabilities().saleConditions.status, 'MISSING');
  assert.equal(src.capabilities().quoteStrictlyBeforeTrade.status, 'MISSING');
  const rep = await importHistorical(src, { underlying: 'SPY', from: '2026-12-28', to: '2026-12-28' }, { allowedLatenessMs: 1_000 });
  assert.equal(rep.rejected.length, 0);
  assert.equal(rep.tradeRecords, 4);
  assert.equal(rep.synthetic, 0);
  assert.equal(rep.tradeQuotes!.total, 4);
  assert.equal(rep.tradeQuotes!.withoutQuote, 1);
  assert.equal(rep.tradeQuotes!.strictlyBefore, 0, 'the pairing is UNKNOWN, never claimed strictly-before');

  const bad = { ...store.rows[0]!, sha256: '0'.repeat(64) };
  const failing = await exportTapeDay({ ...store, kind: 'memory', insertBatch: async () => {}, usage: () => store.usage(), batchesFor: async () => [bad], days: async () => [], batchMetaFor: async () => [] }, '2026-12-28');
  assert.equal(failing.status, 'FAILED');
});

test('storage estimate: compressed bytes per print on a realistic tape', () => {
  const rows = Array.from({ length: TAPE_FLUSH_PRINTS }, (_, i) => tapeRowOf(accepted(print(i * 37 % 4000, {
    id: `tradier-SPY261231${i % 2 ? 'C' : 'P'}00${600 + (i % 30)}000-${T0 + i * 830}-${100000 + i * 13}`,
    strike: 580 + (i % 40), price: Math.round((0.05 + ((i * 7919) % 2000) / 100) * 100) / 100,
    exchange: 'ABCIMNPQWXZ'[i % 11], ts: T0 + i * 830 + (i * 97) % 500,
  }))));
  const b = encodeBatch('2026-12-28', rows);
  const perPrint = b.payload_bytes / rows.length;
  // Recorded in the PR and in CLAUDE.md; the bound fails if the format bloats.
  assert.ok(perPrint < 80, `${perPrint.toFixed(1)} bytes/print`);
  assert.ok(b.raw_bytes / b.payload_bytes > 3, 'gzip earns its keep on this shape');
  console.log(`# tape estimate: ${perPrint.toFixed(1)} B/print compressed, ${(b.raw_bytes / rows.length).toFixed(0)} B/print raw`);
});

test('wiring: the seam feeds the recorder, the hold rule is the recorder\'s, health shows it, shutdown flushes it', () => {
  const src = (f: string) => readFileSync(join(__dirname, '..', 'src', f), 'utf8');
  const idx = src('ingestion/index.ts');
  assert.match(idx, /onAcceptedPrint\(\(a\) => tape\.observe\(a\)\)/);
  assert.match(idx, /isHeld: \(\) => heldSources\(\)\.has\('tradier'\)/);
  assert.match(idx, /setInterval\(singleFlight\('tape:flush'/);
  assert.match(src('routes/health.ts'), /tape: getTapeStatus\(\)/);
  const server = src('server.ts');
  assert.ok(server.indexOf('flushTapeAtShutdown()') < server.indexOf('return drainWrites(ms)'));
  const tape = src('persistence/tape.ts');
  assert.match(tape, /return trackWrite\(this\.write\(date, rows\)\)/);
  assert.doesNotMatch(tape, /\?\? 0\b/);
});
