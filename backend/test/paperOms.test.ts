/**
 * The paper OMS: every legal transition is exercised and every illegal one is
 * refused, the kill switch is checked before every order (ahead of the risk
 * check), the audit log only grows, and nothing here can reach a broker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PaperOms, ORDER_TRANSITIONS, type OrderRequest, type OrderState } from '../src/oms/paperOms';

const req = (id: string, over: Partial<OrderRequest> = {}): OrderRequest =>
  ({ clientId: id, symbol: 'SPY', side: 'BUY', kind: 'LIMIT', qty: 3, price: 500, tag: 'entry:x', ...over });
const allow = () => [] as string[];

test('NEW → ACCEPTED → PARTIAL → PARTIAL → FILLED, each step in the audit log', () => {
  const oms = new PaperOms(allow);
  const s = oms.submit(req('a'), 1);
  assert.ok(s.ok && s.order.state === 'ACCEPTED');
  assert.equal((oms.fill('a', 1, 500, 2) as { ok: true; order: { state: OrderState } }).order.state, 'PARTIAL');
  assert.equal((oms.fill('a', 1, 500, 3) as { ok: true; order: { state: OrderState } }).order.state, 'PARTIAL');
  assert.equal((oms.fill('a', 1, 500, 4) as { ok: true; order: { state: OrderState } }).order.state, 'FILLED');
  const moves = oms.audit().filter((e) => e.type === 'TRANSITION').map((e) => e.type === 'TRANSITION' ? `${e.from}>${e.to}` : '');
  assert.deepEqual(moves, ['NEW>ACCEPTED', 'ACCEPTED>PARTIAL', 'PARTIAL>PARTIAL', 'PARTIAL>FILLED']);
});

test('NEW → REJECTED by the risk check; ACCEPTED → CANCELLED; PARTIAL → CANCELLED', () => {
  const oms = new PaperOms((r) => (r.clientId === 'bad' ? ['LIMIT_X'] : []));
  const r = oms.submit(req('bad'), 1);
  assert.ok(r.ok && r.order.state === 'REJECTED' && r.order.reason === 'LIMIT_X');
  oms.submit(req('c1'), 1);
  assert.equal((oms.cancel('c1', 2, 'user') as { ok: true; order: { state: OrderState } }).order.state, 'CANCELLED');
  oms.submit(req('c2'), 1);
  oms.fill('c2', 1, 500, 2);
  assert.equal((oms.cancel('c2', 3, 'user') as { ok: true; order: { state: OrderState } }).order.state, 'CANCELLED');
});

test('terminal orders do not move: a filled, cancelled or rejected order cannot fill or cancel', () => {
  const oms = new PaperOms((r) => (r.clientId === 'rej' ? ['NO'] : []));
  oms.submit(req('f', { qty: 1 }), 1); oms.fill('f', 1, 500, 2);
  oms.submit(req('c'), 1); oms.cancel('c', 2, 'x');
  oms.submit(req('rej'), 1);
  for (const id of ['f', 'c', 'rej']) {
    assert.equal(oms.fill(id, 1, 500, 3).ok, false, `${id} filled`);
    assert.equal(oms.cancel(id, 3, 'x').ok, false, `${id} cancelled`);
  }
  for (const s of ['FILLED', 'CANCELLED', 'REJECTED'] as OrderState[]) assert.deepEqual(ORDER_TRANSITIONS[s], []);
});

test('the transition table is exactly the documented one', () => {
  assert.deepEqual(ORDER_TRANSITIONS, {
    NEW: ['ACCEPTED', 'REJECTED'], ACCEPTED: ['PARTIAL', 'FILLED', 'CANCELLED'], PARTIAL: ['PARTIAL', 'FILLED', 'CANCELLED'],
    FILLED: [], CANCELLED: [], REJECTED: [],
  });
});

test('an overfill, a zero fill and a bad price are refused', () => {
  const oms = new PaperOms(allow);
  oms.submit(req('a'), 1);
  assert.equal(oms.fill('a', 4, 500, 2).ok, false);
  assert.equal(oms.fill('a', 0, 500, 2).ok, false);
  assert.equal(oms.fill('a', 1, Number.NaN, 2).ok, false);
  assert.equal(oms.order('a')?.filledQty, 0);
});

test('malformed orders and duplicate ids are refused before any state exists', () => {
  const oms = new PaperOms(allow);
  assert.equal(oms.submit(req('m', { kind: 'MARKET', price: 500 }), 1).ok, false);
  assert.equal(oms.submit(req('q', { qty: 1.5 }), 1).ok, false);
  assert.equal(oms.submit(req('p', { price: null }), 1).ok, false);
  assert.equal(oms.audit().length, 0);
  oms.submit(req('d'), 1);
  assert.equal(oms.submit(req('d'), 2).ok, false);
});

test('the kill switch is checked before every order, ahead of the risk check, and cancels working orders', () => {
  let riskCalls = 0;
  const oms = new PaperOms(() => { riskCalls++; return []; });
  oms.submit(req('w1'), 1);
  oms.submit(req('w2'), 1); oms.fill('w2', 1, 500, 2);
  oms.submit(req('done', { qty: 1 }), 1); oms.fill('done', 1, 500, 2);
  assert.equal(riskCalls, 3);
  const cancelled = oms.kill(5, 'operator');
  assert.deepEqual(cancelled.sort(), ['w1', 'w2']);
  assert.equal(oms.order('done')?.state, 'FILLED');
  assert.equal(oms.workingOrders().length, 0);
  for (let i = 0; i < 3; i++) {
    const r = oms.submit(req(`after${i}`), 6 + i);
    assert.ok(r.ok && r.order.state === 'REJECTED' && /KILL_SWITCH/.test(r.order.reason ?? ''));
  }
  assert.equal(riskCalls, 3, 'the risk check ran after the kill switch had refused');
  assert.equal(oms.isKilled, true);
});

test('the audit log only grows, its entries are frozen, and a returned copy cannot edit it', () => {
  const oms = new PaperOms(allow);
  oms.submit(req('a'), 1);
  const snap = oms.audit();
  assert.ok(Object.isFrozen(snap[0]));
  (snap as unknown as unknown[]).length = 0;
  assert.equal(oms.audit().length, 2);
  oms.fill('a', 1, 500, 2);
  const after = oms.audit();
  assert.deepEqual(after.slice(0, 2), oms.audit().slice(0, 2));
  assert.deepEqual(after.map((e) => e.seq), after.map((_, i) => i));
});

test('no code path reaches a broker: oms/ and backtest/ import nothing that can make a request', () => {
  const banned = /from ['"](axios|ws|http|https|node:http|node:https|net|node:net|socket\.io|@supabase\/[^'"]+|undici)['"]|\bfetch\(|XMLHttpRequest|WebSocket/;
  for (const dir of ['oms', 'backtest']) {
    const root = join(__dirname, '..', 'src', dir);
    for (const f of readdirSync(root)) {
      const text = readFileSync(join(root, f), 'utf8');
      assert.doesNotMatch(text, banned, `${dir}/${f} reaches for the network`);
      for (const m of text.matchAll(/from ['"](\.\.\/[^'"]+)['"]/g)) {
        assert.doesNotMatch(m[1]!, /ingestion|routes|persistence\/(supabase|memory)Store|server/, `${dir}/${f} imports ${m[1]}`);
      }
    }
  }
});

// ── Every transition, driven through the public API ─────────────────────────

const STATES: OrderState[] = ['NEW', 'ACCEPTED', 'PARTIAL', 'FILLED', 'CANCELLED', 'REJECTED'];

/** An OMS holding order `id` in `state` (qty 3), reached through the public API. */
function inState(state: Exclude<OrderState, 'NEW'>): PaperOms {
  const oms = new PaperOms((r) => (state === 'REJECTED' ? ['NO'] : []));
  oms.submit(req('o'), 1);
  if (state === 'PARTIAL') oms.fill('o', 1, 500, 2);
  if (state === 'FILLED') oms.fill('o', 3, 500, 2);
  if (state === 'CANCELLED') oms.cancel('o', 2, 'x');
  return oms;
}

const transitionsAfter = (oms: PaperOms, from: number) =>
  oms.audit().slice(from).flatMap((e) => (e.type === 'TRANSITION' ? [`${e.from}>${e.to}`] : []));

test('every (from, to) pair: the transitions the API can produce are exactly the table', () => {
  const observed = new Set<string>();
  // From NEW: submit decides, by the risk check or the kill switch.
  for (const check of [allow, () => ['NO']]) {
    const oms = new PaperOms(check);
    oms.submit(req('o'), 1);
    for (const t of transitionsAfter(oms, 0)) observed.add(t);
  }
  const killed = new PaperOms(allow);
  killed.kill(1, 'stop');
  killed.submit(req('o'), 2);
  for (const t of transitionsAfter(killed, 0)) observed.add(t);
  // From every other state: each action the API offers.
  const actions: [string, (o: PaperOms) => unknown][] = [
    ['fill one', (o) => o.fill('o', 1, 501, 5)],
    ['fill the rest', (o) => o.fill('o', (o.order('o')?.remainingQty ?? 0), 501, 5)],
    ['overfill', (o) => o.fill('o', 4, 501, 5)],
    ['cancel', (o) => o.cancel('o', 5, 'user')],
    ['kill', (o) => o.kill(5, 'stop')],
  ];
  for (const s of STATES.filter((x): x is Exclude<OrderState, 'NEW'> => x !== 'NEW')) {
    for (const [name, act] of actions) {
      const oms = inState(s);
      assert.equal(oms.order('o')?.state, s, `setup reached ${s}`);
      const before = oms.audit().length;
      act(oms);
      const moved = transitionsAfter(oms, before);
      assert.ok(moved.length <= 1, `${s} / ${name}: one action, at most one transition`);
      for (const t of moved) {
        assert.ok(t.startsWith(`${s}>`), `${s} / ${name} produced ${t}`);
        observed.add(t);
      }
      if (moved.length === 0) assert.equal(oms.order('o')?.state, s, `${s} / ${name}: no transition, no state change`);
    }
  }
  const table = new Set(STATES.flatMap((f) => ORDER_TRANSITIONS[f].map((t) => `${f}>${t}`)));
  assert.deepEqual([...observed].sort(), [...table].sort());
  // And the complement: every pair outside the table is one the API never produced.
  for (const f of STATES) for (const t of STATES) {
    if (!table.has(`${f}>${t}`)) assert.ok(!observed.has(`${f}>${t}`), `${f}>${t} was produced`);
  }
});

test('PARTIAL: filled, remaining and the weighted average fill price; null before any fill', () => {
  const oms = new PaperOms(allow);
  const s = oms.submit(req('a', { qty: 4 }), 1);
  assert.ok(s.ok);
  assert.equal(s.order.avgFillPrice, null);
  assert.equal(s.order.remainingQty, 4);
  oms.fill('a', 1, 100, 2);
  let o = oms.order('a')!;
  assert.deepEqual([o.state, o.filledQty, o.remainingQty, o.avgFillPrice], ['PARTIAL', 1, 3, 100]);
  oms.fill('a', 2, 103, 3);
  o = oms.order('a')!;
  assert.deepEqual([o.state, o.filledQty, o.remainingQty], ['PARTIAL', 3, 1]);
  assert.ok(Math.abs((o.avgFillPrice as number) - 102) < 1e-12);
  oms.fill('a', 1, 106, 4);
  o = oms.order('a')!;
  assert.deepEqual([o.state, o.filledQty, o.remainingQty], ['FILLED', 4, 0]);
  assert.ok(Math.abs((o.avgFillPrice as number) - 103) < 1e-12);
  const fills = oms.audit().filter((e) => e.type === 'FILL').reduce((a, e) => a + (e.type === 'FILL' ? e.qty : 0), 0);
  assert.equal(fills, o.filledQty, 'the audit fills sum to the filled quantity');
});

test('a cancelled or killed PARTIAL keeps what filled; an unfilled order keeps a null average', () => {
  for (const end of ['cancel', 'kill'] as const) {
    const oms = new PaperOms(allow);
    oms.submit(req('a', { qty: 3 }), 1);
    oms.fill('a', 2, 250, 2);
    if (end === 'cancel') oms.cancel('a', 3, 'user'); else oms.kill(3, 'stop');
    const o = oms.order('a')!;
    assert.deepEqual([o.state, o.filledQty, o.remainingQty, o.avgFillPrice], ['CANCELLED', 2, 1, 250], end);
    assert.equal(oms.fill('a', 1, 250, 4).ok, false, `${end}: a cancelled PARTIAL does not fill again`);
  }
  const oms = new PaperOms((r) => (r.clientId === 'r' ? ['NO'] : []));
  oms.submit(req('r'), 1);
  oms.submit(req('c'), 1);
  oms.cancel('c', 2, 'x');
  for (const id of ['r', 'c']) assert.deepEqual([oms.order(id)?.filledQty, oms.order(id)?.avgFillPrice, oms.order(id)?.remainingQty], [0, null, 3]);
});

test('a refused fill leaves the order exactly as it was', () => {
  const oms = new PaperOms(allow);
  oms.submit(req('a', { qty: 3 }), 1);
  oms.fill('a', 1, 200, 2);
  const before = JSON.stringify(oms.order('a'));
  const n = oms.audit().length;
  assert.equal(oms.fill('a', 3, 200, 3).ok, false);
  assert.equal(oms.fill('a', 1, 0, 3).ok, false);
  assert.equal(oms.fill('a', 1, NaN, 3).ok, false);
  assert.equal(JSON.stringify(oms.order('a')), before);
  assert.equal(oms.audit().length, n);
});
