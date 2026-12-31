/**
 * A batch that committed and lost its acknowledgement is recorded once.
 *
 * External audit, 2026-12-31, reproduced: the database commits the insert,
 * the reply is lost (a timeout after commit), and every retry re-encodes the
 * same rows to the same SHA-256 and hits `tradier_tape_batches_sha256`'s
 * unique index. The batch stayed in the retry queue forever: four write
 * failures, zero acknowledged batches, the prints counted as `buffered` and
 * one oldest-first eviction away from `dropped` — while they were already
 * stored. That is the grader's `writesReconciled` finding, in the tape.
 *
 * After a failed insert the recorder now asks the store for the batch by its
 * hash and accepts it only if the stored count, size and format match. A
 * lookup that fails, or a store that cannot answer, leaves it queued: an
 * unanswered question is not evidence the row exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryTapeStore, TapeRecorder, TAPE_DEFAULT_MAX_BYTES, type TapeBatch, type TapeStore,
} from '../src/persistence/tape';
import { timesaleToPrint } from '../src/ingestion/tradierStream';
import type { AcceptedPrint } from '../src/ingestion/flowEngineAdapter';
import { resetLifecycleForTests } from '../src/lifecycle';

const start = Date.parse('2026-10-14T15:00:00Z');
const contract = { symbol: 'SPXW261016C05500000', underlying: 'SPX', root: 'SPXW', strike: 5500, right: 'C' as const, expiry: '2026-10-16' };
const out = timesaleToPrint({
  type: 'timesale', symbol: contract.symbol, exch: 'C', bid: '12.10', ask: '12.40', last: '12.40', size: '25',
  date: start, flag: '', cancel: false, correction: false, session: 'normal', seq: 123,
}, new Map([[contract.symbol, contract]]));
assert.ok('print' in out);
const accepted: AcceptedPrint = { ts: out.print.ts!, receivedAt: out.print.ts! + 250, print: out.print };

const recorder = (db: TapeStore) => new TapeRecorder(db, {
  mode: 'PRIVATE_RESEARCH', isHeld: () => false, maxBytes: 150_000_000, now: () => start + 500,
});

/** The diagnostic's store: commits, then loses the reply; a second insert of the hash is refused. */
function lostAckStore(lookup: 'answers' | 'fails' | 'absent' | 'conflict') {
  const commits = new Map<string, TapeBatch>();
  const db: TapeStore = {
    kind: 'supabase',
    usage: async () => ({ batches: commits.size, prints: commits.size,
      payloadBytes: [...commits.values()].reduce((n, b) => n + b.payload_bytes, 0) }),
    batchesFor: async () => [...commits.values()],
    insertBatch: async (b) => {
      if (commits.has(b.sha256)) throw new Error('duplicate key value violates unique constraint "tradier_tape_batches_sha256"');
      commits.set(b.sha256, b);
      throw new Error('timeout after commit');
    },
  };
  if (lookup !== 'absent') {
    db.findBatch = async (sha) => {
      if (lookup === 'fails') throw new Error('lookup timed out');
      const b = commits.get(sha);
      if (!b) return null;
      const stored = { sha256: b.sha256, print_count: b.print_count, payload_bytes: b.payload_bytes, format: b.format };
      return lookup === 'conflict' ? { ...stored, print_count: b.print_count + 1 } : stored;
    };
  }
  return { db, commits };
}

test('the diagnostic: a committed batch whose acknowledgement was lost counts once and leaves the queue', async () => {
  resetLifecycleForTests();
  const { db, commits } = lostAckStore('answers');
  const rec = recorder(db);
  await rec.init();
  rec.observe(accepted);
  await rec.flush();
  for (let i = 0; i < 3; i++) await rec.tick();
  const r = rec.status();
  assert.deepEqual(
    { committed: commits.size, acknowledged: r.recorded.batches, buffered: r.buffered, reconciled: r.writesReconciled },
    { committed: 1, acknowledged: 1, buffered: 0, reconciled: 1 },
  );
  assert.equal(r.writeFailures, 1, 'the lost reply is still a failure, and only one');
  assert.deepEqual(r.stored, { batches: 1, prints: 1, payloadBytes: [...commits.values()][0]!.payload_bytes });
});

test('a lookup that fails leaves the batch queued rather than assuming it landed', async () => {
  resetLifecycleForTests();
  const { db } = lostAckStore('fails');
  const rec = recorder(db);
  await rec.init();
  rec.observe(accepted);
  await rec.flush();
  const r = rec.status();
  assert.equal(r.recorded.batches, 0);
  assert.equal(r.buffered, 1);
  assert.equal(r.writesReconciled, 0);
});

test('a store that cannot answer the question leaves the batch queued', async () => {
  resetLifecycleForTests();
  const { db } = lostAckStore('absent');
  const rec = recorder(db);
  await rec.init();
  rec.observe(accepted);
  await rec.flush();
  assert.equal(rec.status().buffered, 1);
  assert.equal(rec.status().recorded.batches, 0);
});

test('a stored batch with the hash but a different count is a conflict, not an acknowledgement', async () => {
  resetLifecycleForTests();
  const { db } = lostAckStore('conflict');
  const rec = recorder(db);
  await rec.init();
  rec.observe(accepted);
  await rec.flush();
  const r = rec.status();
  assert.equal(r.recorded.batches, 0, 'a mismatched row is not this batch');
  assert.equal(r.reconcileConflicts, 1);
  assert.equal(r.buffered, 0, 'retrying cannot succeed against the unique hash, so it is not queued');
  assert.equal(r.dropped, 1, 'and its prints are counted, never silently gone');
  assert.match(r.lastError ?? '', /already stored with a different/);
});

test('both stores answer by hash', async () => {
  const m = new MemoryTapeStore();
  const b = (await import('../src/persistence/tape')).encodeBatch('2026-10-14', [
    (await import('../src/persistence/tape')).tapeRowOf(accepted),
  ]);
  assert.equal(await m.findBatch(b.sha256), null);
  await m.insertBatch(b);
  assert.deepEqual(await m.findBatch(b.sha256),
    { sha256: b.sha256, print_count: 1, payload_bytes: b.payload_bytes, format: b.format });
  void TAPE_DEFAULT_MAX_BYTES;
});

test('the Supabase store reads the hash lookup in the wire\'s own shapes', async () => {
  const { SupabaseTapeStore } = await import('../src/persistence/tape');
  const reply = (r: unknown) => {
    const b: any = { select: () => b, eq: () => b, maybeSingle: async () => r };
    return { from: () => b } as any;
  };
  const row = { sha256: 'a'.repeat(64), print_count: '3', payload_bytes: '210', format: 'tape-ndjson-gzip/1' };
  assert.deepEqual(await new SupabaseTapeStore(reply({ data: row, error: null })).findBatch('a'.repeat(64)),
    { sha256: 'a'.repeat(64), print_count: 3, payload_bytes: 210, format: 'tape-ndjson-gzip/1' },
    'bigint columns can arrive as strings; compared as strings, 3 would never equal 3');
  assert.equal(await new SupabaseTapeStore(reply({ data: null, error: null })).findBatch('b'), null);
  await assert.rejects(() => new SupabaseTapeStore(reply({ data: null, error: { message: 'boom' } })).findBatch('c'), /tape lookup: boom/);
});
