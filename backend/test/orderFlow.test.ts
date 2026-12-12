/**
 * Order-flow proxies (`src/structure/orderFlow.ts`): hand-worked delta, CVD and
 * VWAP values, the null rules, the calendar's session reset (DST and a half
 * day), the summary read off `profile.ts`, the prefix look-ahead guard, and the
 * rules-version pin.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bar } from '../src/market/bar';
import {
  ORDER_FLOW_RULES_VERSION, OrderFlowEvent, closeLocationDelta, detectOrderFlow,
  orderFlowMethodVersionOf, orderFlowParamRefusals, resolveOrderFlowParams, tickRuleDelta,
} from '../src/structure/orderFlow';
import { detectProfiles } from '../src/structure/profile';
import { assertPrefixStable, bar, closedBy, et, randomWalks } from './structureFixtures';
import { stripComments } from './zeroDefaults';

const P = { binSize: 1 };
const close = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-9;
const bars = (es: OrderFlowEvent[]) => es.filter((e): e is Extract<OrderFlowEvent, { kind: 'ORDER_FLOW_BAR' }> => e.kind === 'ORDER_FLOW_BAR');
const withV = (b: Bar, v: number | null): Bar => ({ ...b, v });

test('delta proxies: hand-worked values, and null rather than zero where undefined', () => {
  assert.equal(tickRuleDelta({ c: 11, v: 50 }, 10), 50);
  assert.equal(tickRuleDelta({ c: 9, v: 50 }, 10), -50);
  assert.equal(tickRuleDelta({ c: 10, v: 50 }, 10), 0, 'an unchanged close is a computed zero');
  assert.equal(tickRuleDelta({ c: 10, v: 50 }, null), null, 'no previous close');
  assert.equal(tickRuleDelta({ c: 11, v: null }, 10), null, 'no volume');
  assert.equal(closeLocationDelta({ h: 12, l: 8, c: 11, v: 100 }), 50); // ((3) - (1)) / 4
  assert.equal(closeLocationDelta({ h: 12, l: 8, c: 8, v: 100 }), -100);
  assert.equal(closeLocationDelta({ h: 10, l: 10, c: 10, v: 100 }), null, 'no range');
  assert.equal(closeLocationDelta({ h: 12, l: 8, c: 11, v: null }), null);
});

function day(date = '2026-11-17'): Bar[] {
  const t0 = et(date, 9, 30);
  return [
    withV(bar('SPY', '15m', t0, 10, 12, 8, 11), 100),
    withV(bar('SPY', '15m', t0 + 900_000, 11, 14, 10, 13), 300),
    withV(bar('SPY', '15m', t0 + 1_800_000, 13, 13, 9, 9), 200),
  ];
}

test('CVD and VWAP over a hand-worked session', () => {
  const es = bars(detectOrderFlow(day(), P));
  assert.equal(es.length, 3);
  // TICK_RULE: first bar has no previous close; then +300, then -200.
  assert.deepEqual(es.map((e) => e.delta.tickRule), [null, 300, -200]);
  assert.deepEqual(es.map((e) => e.cvd.tickRule), [null, 300, 100]);
  // CLOSE_LOCATION: 100*(3-1)/4 = 50; 300*(3-1)/4 = 150; 200*(0-4)/4 = -200.
  assert.deepEqual(es.map((e) => e.delta.closeLocation), [50, 150, -200]);
  assert.deepEqual(es.map((e) => e.cvd.closeLocation), [50, 200, 0]);
  // tp = 31/3, 37/3, 31/3; vwap after 2 = (100*31/3 + 300*37/3)/400.
  const tps = [31 / 3, 37 / 3, 31 / 3], vs = [100, 300, 200];
  for (let i = 0; i < 3; i++) {
    const sv = vs.slice(0, i + 1).reduce((a, b) => a + b, 0);
    const vw = vs.slice(0, i + 1).reduce((a, v, k) => a + v * tps[k], 0) / sv;
    const sd = Math.sqrt(vs.slice(0, i + 1).reduce((a, v, k) => a + v * (tps[k] - vw) ** 2, 0) / sv);
    assert.ok(close(es[i].vwap, vw), `vwap ${i}`);
    assert.ok(close(es[i].sigma, sd), `sigma ${i}`);
    assert.deepEqual(es[i].bands?.map((b) => b.multiple), [1, 2]);
    assert.ok(close(es[i].bands![1].upper, vw + 2 * sd) && close(es[i].bands![0].lower, vw - sd));
  }
  for (const e of es) { assert.equal(e.proxy, 'OHLCV_PROXY'); assert.equal(e.knownAt, e.evidence[0].closedAt); }
});

test('a missing volume nulls the CVD and VWAP for the rest of the session, and the next session resets', () => {
  const a = day('2026-11-17');
  a[1] = withV(a[1], null);
  const b = day('2026-11-18');
  const es = bars(detectOrderFlow([...a, ...b], P));
  assert.deepEqual(es.slice(0, 3).map((e) => e.cvd.closeLocation), [50, null, null]);
  assert.deepEqual(es.slice(0, 3).map((e) => e.cvd.tickRule), [null, null, null]);
  assert.deepEqual(es.slice(0, 3).map((e) => e.vwap === null), [false, true, true]);
  assert.equal(es[2].bands, null);
  assert.deepEqual(es.slice(3).map((e) => e.cvd.closeLocation), [50, 200, 0], 'next day resets');
  assert.deepEqual(es.slice(3).map((e) => e.cvd.tickRule), [null, 300, 100], 'previous close does not cross sessions');
});

test('two clean sessions: the second is computed as if it were alone', () => {
  const one = bars(detectOrderFlow(day('2026-11-18'), P));
  const first = day('2026-11-17');
  first[2] = { ...first[2], c: 12 }; // so the first session's CVD does not end at zero
  const two = bars(detectOrderFlow([...first, ...day('2026-11-18')], P)).slice(3);
  assert.deepEqual(two.map((e) => [e.cvd, e.vwap, e.sigma]), one.map((e) => [e.cvd, e.vwap, e.sigma]));
});

test('band multiples are published in ascending order', () => {
  assert.deepEqual(bars(detectOrderFlow(day(), { binSize: 1, bandMultiples: [2, 1] }))[2].bands!.map((b) => b.multiple), [1, 2]);
});

test('a zero-range bar nulls the close-location CVD but not the tick rule', () => {
  const a = day();
  a[1] = { ...a[1], h: 13, l: 13, o: 13, c: 13 };
  const es = bars(detectOrderFlow(a, P));
  assert.deepEqual(es.map((e) => e.cvd.closeLocation), [50, null, null]);
  assert.deepEqual(es.map((e) => e.cvd.tickRule), [null, 300, 100]);
});

test('session bounds come from the calendar: outside RTH ignored, DST and a half day honoured', () => {
  // Pre-market and after-close bars are not in the session.
  const pre = withV(bar('SPY', '15m', et('2026-11-17', 9, 0), 1, 2, 0.5, 1.5), 999);
  const post = withV(bar('SPY', '15m', et('2026-11-17', 16, 0), 1, 2, 0.5, 1.5), 999);
  assert.equal(bars(detectOrderFlow([pre, ...day(), post], P)).length, 3);
  // Summer (EDT) and winter (EST) opens are both 09:30 New York.
  assert.equal(bars(detectOrderFlow(day('2026-07-14'), P)).length, 3);
  // Day after Thanksgiving closes at 13:00: a 13:00 bar is outside.
  const half = withV(bar('SPY', '15m', et('2026-11-27', 13, 0), 1, 2, 0.5, 1.5), 5);
  const last = withV(bar('SPY', '15m', et('2026-11-27', 12, 45), 1, 2, 0.5, 1.5), 5);
  assert.equal(bars(detectOrderFlow([last, half], P)).length, 1);
  // A holiday yields nothing; past coverage is unmeasurable, never assumed.
  assert.equal(detectOrderFlow([withV(bar('SPY', '15m', et('2026-11-26', 10, 0), 1, 2, 0.5, 1.5), 5)], P).length, 0);
  const far = detectOrderFlow([withV(bar('SPY', '15m', et('2028-01-03', 10, 0), 1, 2, 0.5, 1.5), 5)], P);
  assert.deepEqual(far.map((e) => e.kind), ['ORDER_FLOW_UNMEASURABLE']);
});

test('the session summary reads profile.ts and places the VWAP against the volume value area', () => {
  const [a] = randomWalks({ symbols: ['SPY'], tf: '15m', dates: ['2026-11-17'], seed: 3, starts: [580] });
  const es = detectOrderFlow(a, { binSize: 0.1 });
  const s = es.filter((e) => e.kind === 'ORDER_FLOW_SESSION');
  assert.equal(s.length, 1);
  const prof = detectProfiles(a, { binSize: 0.1 }).find((e) => e.kind === 'SESSION_PROFILE');
  assert.ok(prof && prof.kind === 'SESSION_PROFILE' && prof.volume);
  const sum = s[0] as Extract<OrderFlowEvent, { kind: 'ORDER_FLOW_SESSION' }>;
  assert.equal(sum.knownAt, prof.knownAt);
  assert.equal(sum.profileId, prof.id);
  const last = bars(es).at(-1)!;
  assert.equal(sum.lastVwap, last.vwap);
  const v = sum.lastVwap as number;
  const want = v > prof.volume.vah ? 'ABOVE_VAH' : v < prof.volume.val ? 'BELOW_VAL' : 'INSIDE';
  assert.equal(sum.vwapVsValue, want);
  // A missing volume anywhere leaves no volume value area, so no placement.
  const holed = a.map((b, i) => (i === 5 ? withV(b, null) : b));
  const h = detectOrderFlow(holed, { binSize: 0.1 }).find((e) => e.kind === 'ORDER_FLOW_SESSION') as typeof sum;
  assert.equal(h.vwapVsValue, null);
  // An INCOMPLETE session is not placed either.
  const missing = a.filter((_, i) => i !== 7);
  const m = detectOrderFlow(missing, { binSize: 0.1 }).find((e) => e.kind === 'ORDER_FLOW_SESSION') as typeof sum;
  assert.equal(m.vwapVsValue, null);
});

test('placement boundaries: above VAH, inside, below VAL', () => {
  // A flat session: the VWAP sits inside the value area.
  const t0 = et('2026-11-17', 9, 30);
  const flat: Bar[] = [];
  for (let i = 0; i < 26; i++) flat.push(withV(bar('SPY', '15m', t0 + i * 900_000, 10, 10.5, 9.5, 10), 100));
  const s = detectOrderFlow(flat, P).find((e) => e.kind === 'ORDER_FLOW_SESSION') as Extract<OrderFlowEvent, { kind: 'ORDER_FLOW_SESSION' }>;
  assert.equal(s.vwapVsValue, 'INSIDE');
  // Heavy volume at a high price late, value area dominated by early low-price bars.
  const skew: Bar[] = [];
  for (let i = 0; i < 25; i++) skew.push(withV(bar('SPY', '15m', t0 + i * 900_000, 10, 10.4, 10, 10.2), 100));
  skew.push(withV(bar('SPY', '15m', t0 + 25 * 900_000, 30, 30.4, 30, 30.2), 1000));
  const up = detectOrderFlow(skew, P).find((e) => e.kind === 'ORDER_FLOW_SESSION') as typeof s;
  assert.equal(up.vwapVsValue, 'ABOVE_VAH');
  const down = skew.map((b) => (b.h > 20 ? { ...b, o: 1, h: 1.4, l: 1, c: 1.2 } : b));
  const dn = detectOrderFlow(down, P).find((e) => e.kind === 'ORDER_FLOW_SESSION') as typeof s;
  assert.equal(dn.vwapVsValue, 'BELOW_VAL');
});

// ── Look-ahead ───────────────────────────────────────────────────────────────

const exercised = { kinds: new Set<string>(), nullVwap: 0, nullTickCvd: 0, liveCvd: 0 };

for (const seed of [1, 42, 2026]) {
  for (const tf of ['5m', '15m'] as const) {
    test(`look-ahead: seed ${seed} ${tf}, Thanksgiving week, missing bars and volume, DST, the coverage edge`, () => {
      const dates = ['2026-10-30', '2026-11-02', '2026-11-25', '2026-11-26', '2026-11-27', '2027-12-31', '2028-01-03'];
      const [a] = randomWalks({ symbols: ['SPY'], tf, dates, seed, starts: [580], dropProb: 0.03 });
      const series = a.map((b, i) => (i % 89 === 40 ? { ...b, v: null } : b));
      const batch = assertPrefixStable(`orderflow/${seed}/${tf}`, series.map((b) => b.closedAt),
        (t) => detectOrderFlow(closedBy(series, t), { binSize: 0.1 }));
      for (const e of batch) {
        exercised.kinds.add(e.kind);
        if (e.kind === 'ORDER_FLOW_BAR') {
          if (e.vwap === null) exercised.nullVwap++;
          if (e.cvd.tickRule === null) exercised.nullTickCvd++;
          else exercised.liveCvd++;
        }
      }
    });
  }
}

test('the walks reached every event kind, null and live values', () => {
  assert.deepEqual([...exercised.kinds].sort(), ['ORDER_FLOW_BAR', 'ORDER_FLOW_SESSION', 'ORDER_FLOW_UNMEASURABLE']);
  assert.ok(exercised.nullVwap > 0 && exercised.nullTickCvd > 0 && exercised.liveCvd > 0);
});

// ── Parameters and version ───────────────────────────────────────────────────

test('binSize has no default, and bad parameters are refused rather than repaired', () => {
  assert.throws(() => resolveOrderFlowParams({}), /binSize/);
  const r = (o: object) => orderFlowParamRefusals({ bandMultiples: [1, 2], binSize: 1, ...o });
  assert.deepEqual(r({}), []);
  assert.equal(r({ binSize: 0 }).length, 1);
  assert.equal(r({ bandMultiples: [] }).length, 1);
  assert.equal(r({ bandMultiples: [1, -1] }).length, 1);
  assert.equal(r({ bandMultiples: [1, NaN] }).length, 1);
  assert.equal(r({ bandMultiples: [1, 1] }).length, 1);
  assert.ok(r({ bogus: 1 }).some((x) => /unknown parameter bogus/.test(x)));
  assert.deepEqual(resolveOrderFlowParams({ binSize: 1 }).bandMultiples, [1, 2]);
});

test('every parameter is in the method version', () => {
  const base = resolveOrderFlowParams({ binSize: 1 });
  const v0 = orderFlowMethodVersionOf(base);
  assert.match(v0, /^order-flow-rules\/1:[0-9a-f]{16}$/);
  assert.notEqual(orderFlowMethodVersionOf({ ...base, binSize: 2 }), v0);
  assert.notEqual(orderFlowMethodVersionOf({ ...base, bandMultiples: [1, 3] }), v0);
});

const PIN = {
  rulesVersion: 'order-flow-rules/1',
  sourceSha256: '9a1c8d134a8d9f17a303fd2582abd365509db4f1a665fa04147b544d73475f12',
};

test('the order-flow rules are pinned to ORDER_FLOW_RULES_VERSION', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'structure', 'orderFlow.ts'), 'utf8');
  const now = createHash('sha256').update(stripComments(src).replace(/\s+/g, ' ').trim()).digest('hex');
  assert.equal(ORDER_FLOW_RULES_VERSION, PIN.rulesVersion);
  assert.equal(now, PIN.sourceSha256,
    `orderFlow.ts changed (hash ${now}) while ORDER_FLOW_RULES_VERSION is still ${PIN.rulesVersion}: bump it and record the new hash`);
});

test('the module is clock-free and never calls a proxy flow "buy" or "sell" volume', () => {
  const src = stripComments(readFileSync(join(__dirname, '..', 'src', 'structure', 'orderFlow.ts'), 'utf8'));
  assert.ok(!/Date\.now|new Date\(\s*\)|Math\.random|process\./.test(src));
  assert.ok(!/buyVolume|sellVolume|aggressor|buying|selling/i.test(src));
});
