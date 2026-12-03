/**
 * Phase 5 fill model and position ledger: next-bar only, worse-of stops,
 * better-of limits, slippage against the order, refusals by name; P&L, fees
 * null-not-zero, R from stated risk, and no network imports.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nextBarFill, fillCostRefusals, type FillOrder } from '../src/oms/fillModel';
import { PositionLedger } from '../src/oms/positions';
import type { Bar } from '../src/market/bar';

const bar = (tOpen: number, o: number, h: number, l: number, c: number): Bar =>
  ({ symbol: 'SPY', tf: '1m', tOpen, closedAt: tOpen + 60_000, o, h, l, c, volume: null } as unknown as Bar);
const costs = { slippageTicks: 2, tickSize: 0.01 };
const ord = (o: Partial<FillOrder>): FillOrder => ({ side: 'BUY', kind: 'MARKET', price: null, submittedAt: 60_000, ...o });

test('MARKET fills at the next bar open plus slippage, never on a bar opened before submission', () => {
  const bars = [bar(0, 99, 101, 98, 100), bar(60_000, 100, 102, 99, 101)];
  const r = nextBarFill(ord({}), bars, costs);
  assert.deepEqual(r, { status: 'FILLED', price: 100.02, barTOpen: 60_000, knownAt: 60_000, gapped: false });
  const s = nextBarFill(ord({ side: 'SELL', submittedAt: 30_000 }), bars, costs);
  assert.ok(s.status === 'FILLED' && Math.abs(s.price - 99.98) < 1e-9 && s.barTOpen === 60_000);
});

test('STOP fills at the worse of trigger and open; a gap fills at the open', () => {
  const touch = nextBarFill(ord({ kind: 'STOP', side: 'SELL', price: 99 }), [bar(60_000, 100, 101, 98.5, 99)], costs);
  assert.ok(touch.status === 'FILLED' && Math.abs(touch.price - 98.98) < 1e-9 && !touch.gapped && touch.knownAt === 120_000);
  const gap = nextBarFill(ord({ kind: 'STOP', side: 'SELL', price: 99 }), [bar(60_000, 97, 98, 96, 97)], costs);
  assert.ok(gap.status === 'FILLED' && Math.abs(gap.price - 96.98) < 1e-9 && gap.gapped);
  const buyGap = nextBarFill(ord({ kind: 'STOP', side: 'BUY', price: 101 }), [bar(60_000, 103, 104, 102, 103)], costs);
  assert.ok(buyGap.status === 'FILLED' && Math.abs(buyGap.price - 103.02) < 1e-9);
  const buyTouch = nextBarFill(ord({ kind: 'STOP', side: 'BUY', price: 101 }), [bar(60_000, 100, 101, 99, 100)], costs);
  assert.ok(buyTouch.status === 'FILLED' && Math.abs(buyTouch.price - 101.02) < 1e-9);
});

test('LIMIT fills at the better of limit and open, with no slippage', () => {
  const t = nextBarFill(ord({ kind: 'LIMIT', price: 99 }), [bar(60_000, 100, 100.5, 98, 99)], costs);
  assert.ok(t.status === 'FILLED' && t.price === 99 && !t.gapped);
  const g = nextBarFill(ord({ kind: 'LIMIT', price: 99 }), [bar(60_000, 97, 98, 96, 97)], costs);
  assert.ok(g.status === 'FILLED' && g.price === 97 && g.gapped);
  const s = nextBarFill(ord({ kind: 'LIMIT', side: 'SELL', price: 101 }), [bar(60_000, 102, 103, 101.5, 102)], costs);
  assert.ok(s.status === 'FILLED' && s.price === 102);
  const sTouch = nextBarFill(ord({ kind: 'LIMIT', side: 'SELL', price: 101 }), [bar(60_000, 100, 101, 99, 100)], costs);
  assert.ok(sTouch.status === 'FILLED' && sTouch.price === 101);
});

test('an untouched order does not fill; a bad bar or missing cost is refused by name', () => {
  assert.deepEqual(nextBarFill(ord({ kind: 'LIMIT', price: 90 }), [bar(60_000, 100, 101, 99, 100)], costs), { status: 'NOT_FILLED' });
  assert.equal(nextBarFill(ord({ kind: 'STOP', price: 110 }), [bar(60_000, 100, 101, 99, 100)], costs).status, 'NOT_FILLED');
  const r = nextBarFill(ord({}), [bar(60_000, 100, 99, 101, 100)], costs);
  assert.equal(r.status, 'REFUSED');
  assert.equal(nextBarFill(ord({}), [bar(60_000, NaN, 101, 99, 100)], costs).status, 'REFUSED');
  assert.equal(nextBarFill(ord({}), [bar(60_000, 1, 2, 0, 1)], costs).status, 'REFUSED');
  assert.equal(nextBarFill(ord({}), [bar(120_000, 100, 101, 99, 100), bar(60_000, 100, 101, 99, 100)], costs).status, 'FILLED');
  assert.equal(nextBarFill(ord({ kind: 'LIMIT', price: 1 }), [bar(120_000, 100, 101, 99, 100), bar(60_000, 100, 101, 99, 100)], costs).status, 'REFUSED');
  assert.ok(fillCostRefusals(undefined)[0].includes('no default'));
  assert.equal(nextBarFill(ord({}), [], { slippageTicks: -1, tickSize: 0.01 }).status, 'REFUSED');
  assert.equal(nextBarFill(ord({ price: 5 }), [], costs).status, 'REFUSED');
  assert.equal(nextBarFill(ord({ kind: 'STOP', price: null }), [], costs).status, 'REFUSED');
  assert.equal(nextBarFill(ord({ submittedAt: NaN }), [], costs).status, 'REFUSED');
});

test('ledger: average price, realized gross, flip through flat, fees null-not-zero, R', () => {
  const L = new PositionLedger(50);
  assert.deepEqual(L.apply({ symbol: 'ES', side: 'BUY', qty: 1, price: 100, at: 1, fee: 2 }), []);
  L.apply({ symbol: 'ES', side: 'BUY', qty: 1, price: 102, at: 2, fee: 2 });
  assert.deepEqual(L.summary(null).positions, [{ symbol: 'ES', qty: 2, avgPrice: 101 }]);
  L.apply({ symbol: 'ES', side: 'SELL', qty: 3, price: 104, at: 3, fee: 3 });
  let s = L.summary(100);
  assert.equal(s.realizedGross, 300);
  assert.equal(s.fees, 7);
  assert.equal(s.realizedNet, 293);
  assert.equal(s.rMultiple, 2.93);
  assert.deepEqual(s.positions, [{ symbol: 'ES', qty: -1, avgPrice: 104 }]);
  L.apply({ symbol: 'ES', side: 'BUY', qty: 1, price: 106, at: 4, fee: null });
  s = L.summary(100);
  assert.equal(s.realizedGross, 200);
  assert.equal(s.fees, null);
  assert.equal(s.realizedNet, null);
  assert.equal(s.rMultiple, null);
  assert.deepEqual(s.positions, [{ symbol: 'ES', qty: 0, avgPrice: null }]);
  assert.equal(new PositionLedger(1).summary(0).rMultiple, null);
});

test('ledger refuses bad and out-of-order fills; constructor refuses a bad point value', () => {
  const L = new PositionLedger(1);
  L.apply({ symbol: 'X', side: 'BUY', qty: 1, price: 10, at: 5, fee: 0 });
  assert.ok(L.apply({ symbol: 'X', side: 'SELL', qty: 1, price: 11, at: 4, fee: 0 })[0].includes('time order'));
  assert.ok(L.apply({ symbol: 'X', side: 'SELL', qty: 0, price: 11, at: 6, fee: 0 }).length > 0);
  assert.ok(L.apply({ symbol: 'X', side: 'SELL', qty: 1, price: Infinity, at: 6, fee: 0 }).length > 0);
  assert.ok(L.apply({ symbol: 'X', side: 'SELL', qty: 1, price: 11, at: 6, fee: -1 }).length > 0);
  assert.equal(L.summary(null).realizedGross, 0);
  assert.throws(() => new PositionLedger(0));
});

test('the fill model and ledger import nothing that can reach a network', () => {
  for (const f of ['fillModel.ts', 'positions.ts']) {
    const src = readFileSync(join(__dirname, '../src/oms', f), 'utf8');
    for (const m of src.matchAll(/from\s+'([^']+)'/g)) assert.ok(m[1].startsWith('.'), `${f} imports ${m[1]}`);
    assert.doesNotMatch(src, /fetch\(|require\(|WebSocket|http/);
  }
});
