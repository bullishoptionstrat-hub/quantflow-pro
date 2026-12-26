/**
 * P-001 opening-range breakout detector, held to its frozen file: the 5-minute
 * range and direction, entry at the 09:35 open, the stop at the range's other
 * end, exit at the published close (13:00 on a half day), a touched stop as
 * the stop (a gap through it paid at the open), net R through the shared cost
 * model with no default, a missing minute before the exit as a GAP that is
 * never graded, no rate below MIN_PUBLISHABLE_SAMPLE, and the prefix guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bar } from '../src/market/bar';
import { regularSessionInstants } from '../src/market/session';
import { MIN_PUBLISHABLE_SAMPLE } from '../src/persistence/types';
import {
  detectOpeningRangeBreakout, openingRangeRefusals, summariseOpeningRangeBreakout,
  OpeningRangeEvent, OPENING_RANGE_RULES_VERSION,
} from '../src/playbooks/openingRangeBreakout';

type OHLC = { o: number; h: number; l: number; c: number };
/** Regular-session 1-minute bars; bar(i, n) gives minute i's prices. */
function session(date: string, bar: (i: number, n: number) => OHLC, skip: number[] = [], symbol = 'SPY'): Bar[] {
  const s = regularSessionInstants(date);
  if (!s.ok) throw new Error(`no session on ${date}`);
  const n = (s.close - s.open) / 60_000;
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    if (skip.includes(i)) continue;
    const tOpen = s.open + i * 60_000;
    out.push({ symbol, tf: '1m', tOpen, closedAt: tOpen + 60_000, ...bar(i, n), v: 1000, source: 'test' });
  }
  return out;
}
const pt = (p: number): OHLC => ({ o: p, h: p, l: p, c: p });
/**
 * Range minutes 0..4: open 100, high 101, low 99, close `rangeClose`.
 * Then every bar sits at `drift(i)` (o=h=l=c), the last bar closing at `last`.
 */
function shaped(rangeClose: number, drift: (i: number) => number, last?: number) {
  return (i: number, n: number): OHLC => {
    if (i === 0) return { o: 100, h: 100.5, l: 99.5, c: 100 };
    if (i === 1) return { o: 100, h: 101, l: 100, c: 100.5 };
    if (i === 2) return { o: 100.5, h: 100.5, l: 99, c: 99.5 };
    if (i === 3) return pt(100);
    if (i === 4) return { o: 100, h: 100, l: 100, c: rangeClose };
    if (i === n - 1 && last !== undefined) return pt(last);
    return pt(drift(i));
  };
}
const SPEC = { tickSize: 0.01, tickValue: 0.01, pointValue: 1 };
const P = { costs: { commissionPerUnit: 0, slippageTicks: 2 }, instrument: SPEC }; // 0.02 per share round trip
const P0 = { costs: { commissionPerUnit: 0, slippageTicks: 0 }, instrument: SPEC };
const outcome = (ev: OpeningRangeEvent[]) => ev.find((e): e is Extract<OpeningRangeEvent, { kind: 'ORB_OUTCOME' }> => e.kind === 'ORB_OUTCOME');
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test('costs and the instrument have no default; SPY or QQQ 1-minute bars only, one symbol per run', () => {
  const bars = session('2026-03-02', shaped(100.2, () => 100.2));
  assert.match(openingRangeRefusals(bars, {}).join(), /cost model: not supplied; there is no default/);
  assert.match(openingRangeRefusals(bars, { costs: P.costs }).join(), /instrument: not supplied/);
  assert.match(openingRangeRefusals(bars, { costs: { commissionPerUnit: 0 } as never, instrument: SPEC }).join(), /slippageTicks/);
  assert.throws(() => detectOpeningRangeBreakout(bars, {}), /no default/);
  assert.match(openingRangeRefusals(session('2026-03-02', shaped(100.2, () => 100.2), [], 'IWM'), P).join(), /SPY and QQQ only; got IWM/);
  assert.match(openingRangeRefusals([...bars, { ...bars[0]!, symbol: 'QQQ' }], P).join(), /one symbol/);
  assert.match(openingRangeRefusals([{ ...bars[0]!, tf: '5m' }], P).join(), /1-minute/);
  assert.deepEqual(openingRangeRefusals(bars, P0), []);
  assert.deepEqual(openingRangeRefusals(session('2026-03-02', shaped(100.2, () => 100.2), [], 'QQQ'), P0), []);
});

test('a 5-minute bar closing up is LONG: entry at the 09:35 open, stop at the range low, exit at the close', () => {
  const bars = session('2026-03-03', shaped(100.2, () => 100.3, 102.3));
  const ev = detectOpeningRangeBreakout(bars, P);
  const s = regularSessionInstants('2026-03-03'); assert.ok(s.ok);
  const sig = ev[0]!;
  assert.ok(sig.kind === 'ORB_SIGNAL');
  assert.equal(sig.side, 'LONG');
  assert.equal(sig.knownAt, s.open + 5 * 60_000, 'the signal is known at 09:35');
  assert.deepEqual([sig.rangeOpen, sig.rangeClose, sig.rangeHigh, sig.rangeLow], [100, 100.2, 101, 99]);
  const o = outcome(ev)!;
  assert.equal(o.entry, 100.3, 'the open of the 09:35 bar');
  assert.equal(o.stop, 99);
  assert.equal(o.exit, 102.3); assert.equal(o.exitReason, 'CLOSE');
  assert.equal(o.knownAt, s.close);
  assert.ok(close(o.riskPerUnit, 1.3)); assert.ok(close(o.costPerUnit, 0.02));
  assert.ok(close(o.grossR, 2 / 1.3));
  assert.ok(close(o.netR, (2 - 0.02) / (1.3 + 0.02)));
});

test('a 5-minute bar closing down is SHORT with the stop at the range high; equal is no trade', () => {
  const ev = detectOpeningRangeBreakout(session('2026-03-03', shaped(99.8, () => 99.7, 98.7)), P0);
  const o = outcome(ev)!;
  assert.equal(o.side, 'SHORT'); assert.equal(o.stop, 101); assert.equal(o.entry, 99.7);
  assert.ok(close(o.grossR, 1 / 1.3)); assert.ok(close(o.netR, o.grossR), 'zero cost: net equals gross');
  const flat = detectOpeningRangeBreakout(session('2026-03-03', shaped(100, () => 100)), P0);
  assert.equal(flat.length, 1);
  assert.ok(flat[0]!.kind === 'ORB_SIGNAL' && flat[0]!.side === 'NO_TRADE');
});

test('a bar touching the stop is the stop: exactly −1R net, known at that bar; later bars do not matter', () => {
  const s = regularSessionInstants('2026-03-03'); assert.ok(s.ok);
  // Minute 40 trades down to 99 exactly, then the session rallies.
  const bars = session('2026-03-03', (i, n) => (i === 40 ? { o: 100, h: 100, l: 99, c: 99.5 } : shaped(100.2, () => 100.3, 105)(i, n)), [100]);
  const o = outcome(detectOpeningRangeBreakout(bars, P))!;
  assert.equal(o.exitReason, 'STOP'); assert.equal(o.exit, 99);
  assert.equal(o.knownAt, s.open + 41 * 60_000);
  assert.ok(close(o.netR, -1)); assert.ok(close(o.grossR, -1));
  assert.equal(detectOpeningRangeBreakout(bars, P).filter((e) => e.kind === 'ORB_GAP').length, 0, 'a missing minute after the exit changes nothing');
  // SHORT: a high touching the range high.
  const sh = session('2026-03-03', (i, n) => (i === 7 ? { o: 99.9, h: 101, l: 99.9, c: 100 } : shaped(99.8, () => 99.7)(i, n)));
  const os = outcome(detectOpeningRangeBreakout(sh, P0))!;
  assert.equal(os.exitReason, 'STOP'); assert.equal(os.exit, 101); assert.ok(close(os.netR, -1));
});

test('the entry bar itself can stop out, and a bar opening through the stop is paid at its open', () => {
  const entryStop = session('2026-03-03', (i, n) => (i === 5 ? { o: 100.3, h: 100.3, l: 98.9, c: 99 } : shaped(100.2, () => 100.3)(i, n)));
  const a = outcome(detectOpeningRangeBreakout(entryStop, P0))!;
  assert.equal(a.exitReason, 'STOP'); assert.equal(a.exit, 99);
  const gapThrough = session('2026-03-03', (i, n) => (i === 30 ? pt(98) : shaped(100.2, () => 100.3)(i, n)));
  const b = outcome(detectOpeningRangeBreakout(gapThrough, P0))!;
  assert.equal(b.exit, 98, 'a gap through the stop fills at the open, not the stop');
  assert.ok(close(b.grossR, -2.3 / 1.3));
  const shortGap = session('2026-03-03', (i, n) => (i === 30 ? pt(102) : shaped(99.8, () => 99.7)(i, n)));
  assert.equal(outcome(detectOpeningRangeBreakout(shortGap, P0))!.exit, 102);
});

test('an entry at or through its own stop has no risk and is not graded', () => {
  const bars = session('2026-03-03', (i, n) => (i === 5 ? pt(99) : shaped(100.2, () => 100.3)(i, n)));
  const ev = detectOpeningRangeBreakout(bars, P0);
  assert.equal(outcome(ev), undefined);
  const u = ev.find((e) => e.kind === 'ORB_UNMEASURABLE');
  assert.ok(u && u.kind === 'ORB_UNMEASURABLE' && /risk is not positive/.test(u.reason));
  const s = regularSessionInstants('2026-03-03'); assert.ok(s.ok);
  assert.equal(u.knownAt, s.open + 6 * 60_000);
});

test('a half day exits at the published 13:00 close', () => {
  const s = regularSessionInstants('2026-11-27'); assert.ok(s.ok);
  assert.equal((s.close - s.open) / 60_000, 210, 'the calendar publishes 13:00 for 2026-11-27');
  const o = outcome(detectOpeningRangeBreakout(session('2026-11-27', shaped(100.2, () => 100.3, 100.8)), P0))!;
  assert.equal(o.knownAt, s.close); assert.equal(o.exit, 100.8); assert.equal(o.exitReason, 'CLOSE');
});

test('weekend, holiday and uncovered dates are not sessions; each session trades once', () => {
  const thu = session('2026-11-25', shaped(100.2, () => 100.3));
  const holiday = thu.map((b) => ({ ...b, tOpen: b.tOpen + 86_400_000, closedAt: b.closedAt + 86_400_000 })); // 2026-11-26
  assert.deepEqual(detectOpeningRangeBreakout(holiday, P0), []);
  const uncovered = thu.map((b) => ({ ...b, tOpen: b.tOpen + 2 * 365 * 86_400_000, closedAt: b.closedAt + 2 * 365 * 86_400_000 }));
  assert.deepEqual(detectOpeningRangeBreakout(uncovered, P0), []);
  const two = [...session('2026-03-02', shaped(100.2, () => 100.3)), ...session('2026-03-03', shaped(99.8, () => 99.7))];
  const out = detectOpeningRangeBreakout(two, P0).filter((e) => e.kind === 'ORB_OUTCOME');
  assert.deepEqual(out.map((e) => `${e.date}:${e.kind === 'ORB_OUTCOME' && e.side}`), ['2026-03-02:LONG', '2026-03-03:SHORT']);
});

test('a missing minute before the exit is a GAP, never filled and never graded', () => {
  const s = regularSessionInstants('2026-03-03'); assert.ok(s.ok);
  for (const m of [0, 4, 5, 200]) {
    const ev = detectOpeningRangeBreakout([...session('2026-03-03', shaped(100.2, () => 100.3), [m]), ...session('2026-03-04', shaped(100, () => 100))], P0)
      .filter((e) => e.date === '2026-03-03');
    assert.equal(outcome(ev), undefined, `missing minute ${m}`);
    const g = ev.find((e) => e.kind === 'ORB_GAP');
    assert.ok(g, `minute ${m} is a GAP`);
    assert.equal(g.knownAt, s.open + (m + 2) * 60_000, 'known at the next bar');
  }
  // The data stops at the missing minute: nothing is said yet.
  const cut = session('2026-03-03', shaped(100.2, () => 100.3)).slice(0, 100);
  assert.deepEqual(detectOpeningRangeBreakout(cut, P0).map((e) => e.kind), ['ORB_SIGNAL']);
  // The last minute missing, with a later session in the data: a GAP known at the next day's first bar.
  const noClose = [...session('2026-03-03', shaped(100.2, () => 100.3)).slice(0, -1), ...session('2026-03-04', shaped(100, () => 100))];
  const g = detectOpeningRangeBreakout(noClose, P0).find((e) => e.kind === 'ORB_GAP' && e.date === '2026-03-03');
  const s4 = regularSessionInstants('2026-03-04'); assert.ok(s4.ok);
  assert.ok(g && g.knownAt === s4.open + 60_000);
});

test('look-ahead guard: every prefix equals the full run cut at the prefix’s last close', () => {
  const bars = [
    ...session('2026-03-02', shaped(100.2, () => 100.3, 101)),
    ...session('2026-03-03', (i, n) => (i === 40 ? { o: 100, h: 100, l: 98.5, c: 99 } : shaped(100.2, () => 100.3)(i, n))),
    ...session('2026-03-04', shaped(99.8, () => 99.7), [3, 250]),
    ...session('2026-03-05', shaped(100, () => 100)),
    ...session('2026-03-06', shaped(99.8, () => 99.7), [200]),
    ...session('2026-03-09', (i, n) => (i === 5 ? pt(101.5) : shaped(99.8, () => 99.7)(i, n))),
  ];
  const full = detectOpeningRangeBreakout(bars, P);
  assert.ok(full.some((e) => e.kind === 'ORB_GAP') && full.some((e) => e.kind === 'ORB_OUTCOME') && full.some((e) => e.kind === 'ORB_UNMEASURABLE'));
  for (let k = 1; k <= bars.length; k += 5) {
    const prefix = bars.slice(0, k);
    const cut = prefix[prefix.length - 1]!.closedAt;
    assert.deepEqual(detectOpeningRangeBreakout(prefix, P), full.filter((e) => e.knownAt <= cut), `prefix of ${k} bars`);
  }
});

test('no rate, mean or interval below MIN_PUBLISHABLE_SAMPLE graded sessions', () => {
  const o = (netR: number, i: number): OpeningRangeEvent => ({
    kind: 'ORB_OUTCOME', date: `d${i}`, knownAt: i, side: 'LONG', entry: 1, stop: 0, exit: 1,
    exitReason: 'CLOSE', riskPerUnit: 1, costPerUnit: 0, grossR: netR + 0.1, netR,
  });
  const gaps: OpeningRangeEvent[] = Array.from({ length: 40 }, (_, i) => ({ kind: 'ORB_GAP', date: `g${i}`, knownAt: i, reason: 'x' }));
  const few = summariseOpeningRangeBreakout([...gaps, ...Array.from({ length: MIN_PUBLISHABLE_SAMPLE - 1 }, (_, i) => o(1, i))], 'SPY');
  assert.equal(few.netWinRate, null); assert.equal(few.netWinRateInterval, null);
  assert.equal(few.meanNetR, null); assert.equal(few.meanGrossR, null);
  assert.equal(few.gaps, 40, 'gaps are counted, not graded');
  assert.equal(few.suppressedReason, `n=${MIN_PUBLISHABLE_SAMPLE - 1} of ${MIN_PUBLISHABLE_SAMPLE} graded sessions — no rate yet`);
  const enough = summariseOpeningRangeBreakout(Array.from({ length: 30 }, (_, i) => o(i < 18 ? 1 : i < 20 ? 0 : -1, i)));
  assert.equal(MIN_PUBLISHABLE_SAMPLE, 30);
  assert.equal(enough.netWinRate, 0.6, 'a net R of exactly 0 is not a win');
  assert.ok(enough.netWinRateInterval && Math.abs(enough.netWinRateInterval[0] - 0.4232) < 1e-3 && Math.abs(enough.netWinRateInterval[1] - 0.7541) < 1e-3);
  assert.ok(close(enough.meanNetR!, 8 / 30)); assert.ok(close(enough.meanGrossR!, 8 / 30 + 0.1));
  assert.equal(enough.suppressedReason, null);
  assert.equal(enough.rulesVersion, OPENING_RANGE_RULES_VERSION);
});

test('the detector reads its costs only through the shared cost model, and names the frozen file', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'playbooks', 'openingRangeBreakout.ts'), 'utf8');
  assert.match(src, /from '\.\.\/research\/costModel'/);
  assert.match(src, /research\/hypotheses\/P-001-opening-range-breakout\.md/);
  assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /\?\?\s*\d/, 'no defaulted number');
});

test('every one of the five range bars counts, the 5-minute open is the first bar’s open, and the close exit reads the last close', () => {
  // The low is on the first bar, the high on the fifth, and the first bar's open differs from every other open.
  const range: OHLC[] = [
    { o: 100.05, h: 100.1, l: 98.8, c: 99.9 },
    { o: 99.9, h: 100.2, l: 99.9, c: 100.0 },
    { o: 100.0, h: 100.3, l: 100.0, c: 100.1 },
    { o: 100.1, h: 100.4, l: 100.1, c: 100.06 },
    { o: 100.06, h: 101.4, l: 100.0, c: 100.04 },
  ];
  const bars = session('2026-03-03', (i, n) => (i < 5 ? range[i]! : i === n - 1 ? { o: 100.5, h: 101.2, l: 100.4, c: 101 } : pt(100.3)));
  const ev = detectOpeningRangeBreakout(bars, P0);
  const sig = ev[0]!;
  assert.ok(sig.kind === 'ORB_SIGNAL');
  assert.deepEqual([sig.rangeOpen, sig.rangeHigh, sig.rangeLow, sig.rangeClose], [100.05, 101.4, 98.8, 100.04]);
  assert.equal(sig.side, 'SHORT', '100.04 below the first bar’s open of 100.05 (but above the second’s)');
  const o = outcome(ev)!;
  assert.equal(o.stop, 101.4); assert.equal(o.exitReason, 'CLOSE'); assert.equal(o.exit, 101, 'the close, not the open, of the last bar');
});
