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
