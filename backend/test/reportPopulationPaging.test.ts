/**
 * A report over `signal_history` must account for the whole population, or
 * say it did not.
 *
 * External audit, 2026-12-31, reproduced: `trackRecord()` and `backtest()`
 * read the signal population in ONE request with no pagination. PostgREST
 * returns at most `max-rows` rows per request (Supabase ships 1,000) and
 * reports nothing about having stopped, so the chunked outcome reads after it
 * only ever covered the first page. With 2,000 graded signals — the first
 * 1,000 wins, the rest losses — a 5,000-row cap published 50% and a 1,000-row
 * cap published **100%**, under the same `nGraded` field a reader trusts.
 *
 * The fix pages by keyset (`signal_key`, the primary key) behind a fixed
 * `recorded_at` cutoff, pages the outcome reads by `id`, and reconciles the
 * rows it read against an independent exact count under the same filter. A
 * disagreement withholds every rate (`INCOMPLETE_POPULATION`) rather than
 * publishing a sample of an unknown part of the record.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseSignalStore } from '../src/persistence/supabaseStore';
import { GRADED_HORIZONS } from '../src/persistence/types';
import { postgrestStub, type Row } from './postgrestStub';

const START = Date.parse('2026-10-14T15:00:00Z');
const MIN = 60_000;

/** The diagnostic's fixture: 2,000 signals, one M15 outcome each, wins first. */
function fixture(n = 2_000) {
  const signal_history: Row[] = [];
  const signal_outcomes: Row[] = [];
  for (let i = 0; i < n; i++) {
    const key = i.toString(16).padStart(64, '0');
    const decision = new Date(START + i * 1000).toISOString();
    signal_history.push({
      signal_key: key, kind: 'SWEEP', underlying: 'SPY', side: 'BUY',
      total_premium: '100000', total_size: '100', score: '75', iso: false,
      decision_at: decision, recorded_at: decision,
      synthetic: false, decision_basis: 'OBSERVED', rights_class: 'PERMITTED',
    });
    signal_outcomes.push({
      id: i + 1, signal_key: key, horizon: 'M15', superseded_at: null,
      entry_mark_at: decision, exit_mark_at: new Date(Date.parse(decision) + 15 * MIN).toISOString(),
      label: i < n / 2 ? 'POSITIVE' : 'NEGATIVE',
      directional_return_at_horizon: i < n / 2 ? '0.01' : '-0.01',
    });
  }
  return { signal_history, signal_outcomes };
}

test('a historical 58-minute win cannot unlock either M15 report across pages', async () => {
  const db = fixture(30);
  db.signal_outcomes[0]!.exit_mark_at = new Date(START + 58 * MIN).toISOString();
  const store = new SupabaseSignalStore(postgrestStub(db, { maxRows: 7 }));
  for (const r of [await store.trackRecord(), await store.backtest({})]) {
    assert.equal(r.completeness.status, 'COMPLETE');
    assert.equal(r.completeness.outcomes, 30);
    assert.equal(r.completeness.graded, 29);
    const row = r.rows[0]!;
    assert.equal(row.nGraded, 29);
    assert.equal(row.nUngraded, 1);
    assert.equal(row.m15Window?.outside, 1);
    assert.equal(row.suppressionReason, 'INSUFFICIENT_SAMPLE');
    assert.equal(row.hitRate, undefined);
    assert.equal(row.medianDirectionalReturn, undefined);
    assert.match(r.notes.join(' '), /14–17 minutes.*1 outside/);
  }
});

for (const cap of [100, 1_000, 5_000]) {
  test(`trackRecord reads every graded signal under a ${cap}-row server cap`, async () => {
    const store = new SupabaseSignalStore(postgrestStub(fixture(), { maxRows: cap }));
    const r = await store.trackRecord();
    const row = r.rows.find((x) => x.kind === 'SWEEP' && x.horizon === 'M15');
    assert.equal(row?.nGraded, 2_000, 'every graded outcome is counted, not the first page');
    assert.equal(row?.hitRate, 0.5);
    assert.equal(r.completeness.status, 'COMPLETE');
    assert.equal(r.completeness.scanned, 2_000);
    assert.equal(r.completeness.counted, 2_000);
    assert.equal(r.completeness.graded, 2_000);
  });

  test(`backtest reads every matched signal under a ${cap}-row server cap`, async () => {
    const store = new SupabaseSignalStore(postgrestStub(fixture(), { maxRows: cap }));
    const r = await store.backtest({});
    const row = r.rows.find((x) => x.kind === 'SWEEP' && x.horizon === 'M15');
    assert.equal(r.matched, 2_000);
    assert.equal(row?.nGraded, 2_000);
    assert.equal(row?.hitRate, 0.5);
    assert.equal(r.completeness.status, 'COMPLETE');
    assert.equal(r.completeness.scanned, 2_000);
  });
}

test('a row recorded after the report began is outside it, not half inside it', async () => {
  const db = fixture(40);
  const late = { ...db.signal_history[0]!, signal_key: 'f'.repeat(64), recorded_at: '2099-01-01T00:00:00.000Z' };
  db.signal_history.push(late);
  const r = await new SupabaseSignalStore(postgrestStub(db, { maxRows: 7 })).trackRecord();
  assert.equal(r.completeness.status, 'COMPLETE');
  assert.equal(r.completeness.scanned, 40);
  assert.ok(r.completeness.cutoff, 'the cutoff is published');
});

test('a scan that disagrees with the count withholds every rate', async () => {
  // The count answers 2,000; the data reads see only the first half of the
  // table, the way a request that silently stopped would.
  const db = fixture();
  const full = postgrestStub(db) as any;
  const half = postgrestStub({ ...db, signal_history: db.signal_history.slice(0, 1_000) }) as any;
  const lossy: any = {
    from: (t: string) => ({
      select: (cols: string, o?: { head?: boolean }) =>
        (o?.head ? full : half).from(t).select(cols, o),
    }),
  };
  const r = await new SupabaseSignalStore(lossy).trackRecord();
  assert.equal(r.completeness.status, 'INCOMPLETE');
  assert.equal(r.completeness.counted, 2_000);
  assert.ok(r.completeness.scanned < 2_000);
  for (const row of r.rows) {
    assert.equal(row.hitRate, undefined, 'no rate from part of the record');
    assert.equal(row.medianDirectionalReturn, undefined);
    assert.equal(row.suppressionReason, 'INCOMPLETE_POPULATION');
  }
  assert.ok(r.notes.some((n) => /withheld/i.test(n)));
});

test('recovery finds pending signals behind a fully graded page under a cap', async () => {
  // listUngraded took the oldest `limit * 4` rows in one request, which the
  // server caps at max-rows. Fully graded signals never leave the table, so
  // a day with more than a page of them hid every pending checkpoint after.
  const now = START + 2 * 86_400_000;
  const signal_history: Row[] = [];
  const signal_outcomes: Row[] = [];
  let id = 0;
  for (let i = 0; i < 1_500; i++) {
    const key = `a${i.toString(16).padStart(63, '0')}`;
    signal_history.push({ signal_key: key, decision_at: new Date(now - 20 * 3_600_000 + i * 1000).toISOString(),
      synthetic: false, ...rowFields() });
    for (const h of GRADED_HORIZONS) signal_outcomes.push({ id: ++id, signal_key: key, horizon: h, superseded_at: null });
  }
  for (let i = 0; i < 25; i++) {
    const key = `b${i.toString(16).padStart(63, '0')}`;
    signal_history.push({ signal_key: key, decision_at: new Date(now - 10 * MIN + i * 1000).toISOString(),
      synthetic: false, ...rowFields() });
  }
  const store = new SupabaseSignalStore(postgrestStub({ signal_history, signal_outcomes }, { maxRows: 1_000 }));
  const open = await store.listUngraded(500, now - 86_400_000 - 30 * MIN);
  assert.equal(open.length, 25);
  assert.ok(open.every((s) => s.signalKey.startsWith('b')));
});

/** The columns `fromRow` reads, so a `select('*')` row maps cleanly. */
function rowFields(): Row {
  return {
    content_hash: 'h', engine_id: 'e', kind: 'SWEEP', underlying: 'SPY', side: 'BUY',
    total_premium: '1', total_size: '1', iso: false, score: '1', score_breakdown: {}, legs: [],
    spread_guess: null, first_event_at: '2026-10-14T15:00:00.000Z', last_event_at: '2026-10-14T15:00:00.000Z',
    decision_basis: 'OBSERVED', latency_ms: 0, source: 'tradier', dataset_id: 'TRADIER_STREAM',
    rights_class: 'PERMITTED', recorded_at: '2026-10-14T15:00:00.000Z',
  };
}

test('outcome reads page too: three horizons per signal under a 100-row cap', async () => {
  // A key chunk holds ~90 signals; at three live outcomes each, one request
  // is ~270 rows, which any cap under that truncated without a word.
  const db = fixture(200);
  let id = db.signal_outcomes.length;
  for (const s of db.signal_history) {
    for (const h of ['H1', 'D1']) {
      db.signal_outcomes.push({ ...db.signal_outcomes[0]!, id: ++id, signal_key: s.signal_key, horizon: h });
    }
  }
  const r = await new SupabaseSignalStore(postgrestStub(db, { maxRows: 100 })).trackRecord();
  for (const h of ['M15', 'H1', 'D1']) {
    assert.equal(r.rows.find((x) => x.horizon === h)?.nGraded, 200, `${h} counts every outcome`);
  }
  assert.equal(r.completeness.outcomes, 600);
});

test('a scan whose cursor does not advance fails loudly instead of looping', async () => {
  // A server that ignored the keyset filter would hand back the same page
  // forever; the scan refuses rather than spinning or double-counting.
  const page = fixture(3).signal_history;
  const b: any = {
    select: () => b, eq: () => b, neq: () => b, lte: () => b, gt: () => b, order: () => b, limit: () => b,
    then: (res: (r: unknown) => unknown) => Promise.resolve({ data: page, count: 3, error: null }).then(res),
  };
  const store = new SupabaseSignalStore({ from: () => b } as any);
  await assert.rejects(() => store.trackRecord(), /did not advance/);
});

test('backtest reconciles the SQL scan, not the in-process match, against the count', async () => {
  // The kind filter is applied after the read, so the count and the scan
  // agree on 2,000 and the match is the 1,000 sweeps; comparing the match to
  // the count would withhold an honest report.
  const db = fixture();
  db.signal_history.forEach((s, i) => { if (i % 2) s.kind = 'BLOCK'; });
  const r = await new SupabaseSignalStore(postgrestStub(db, { maxRows: 1_000 })).backtest({ kinds: ['sweep'] });
  assert.equal(r.completeness.status, 'COMPLETE');
  assert.equal(r.completeness.scanned, 2_000);
  assert.equal(r.matched, 1_000);
  assert.ok(r.rows.every((x) => x.hitRate !== undefined));
});

test('backtest leaves out a row recorded after it began', async () => {
  const db = fixture(40);
  db.signal_history.push({ ...db.signal_history[0]!, signal_key: 'f'.repeat(64), recorded_at: '2099-01-01T00:00:00.000Z' });
  const r = await new SupabaseSignalStore(postgrestStub(db, { maxRows: 7 })).backtest({});
  assert.equal(r.matched, 40);
  assert.equal(r.completeness.counted, 40);
});

test('recovery offers the oldest pending signals first when it has to choose', async () => {
  // Keys sort in the opposite order to decision time, so a scan order leaking
  // into the result would hand recovery the newest instead.
  const now = START + 86_400_000;
  const signal_history = ['a', 'b', 'c'].map((k, i) => ({
    signal_key: k, decision_at: new Date(now - (i + 1) * MIN).toISOString(), synthetic: false, ...rowFields(),
  }));
  const store = new SupabaseSignalStore(postgrestStub({ signal_history, signal_outcomes: [] }, { maxRows: 1 }));
  const open = await store.listUngraded(2, now - 86_400_000);
  assert.deepEqual(open.map((s) => s.signalKey), ['c', 'b']);
});
