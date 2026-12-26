/**
 * P-003 spring / failed-auction detector, held to its frozen file: the prior
 * COMPLETE session's VAL (spring, LONG) or VAH (upthrust, SHORT) from
 * `structure/profile.ts`, a SWEEP_RECLAIM from `structure/sweep.ts` at its
 * shipped parameters in the next session, entry at the reclaim close, stop at
 * the sweep's extreme, target the prior POC; costs, bin size and basis with no
 * default; GAPs counted and never graded; no rate below MIN_PUBLISHABLE_SAMPLE;
 * and the prefix look-ahead guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bar } from '../src/market/bar';
import { regularSessionInstants } from '../src/market/session';
import { MIN_PUBLISHABLE_SAMPLE } from '../src/persistence/types';
import { detectProfiles, SessionProfileEvent } from '../src/structure/profile';
import {
  detectSpringFailedAuction, springRefusals, summariseSpringFailedAuction, SpringEvent, SPRING_RULES_VERSION,
} from '../src/playbooks/springFailedAuction';

type OHLC = { o: number; h: number; l: number; c: number };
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
const pt = (p: number, w = 0): OHLC => ({ o: p, h: p + w, l: p - w, c: p });
/** A profile day: prices walk 98..102 in half-dollar steps, with most time spent near 100. */
const profileDay = (i: number): OHLC => {
  const steps = [0, 0, 0, 1, -1, 0, 1, -1, 2, -2, 0, 3, -3, 4, -4];
  return pt(100 + steps[i % steps.length]! * 0.5, 0.05);
};
const BIN = 0.25;
const SPEC = { tickSize: 0.01, tickValue: 0.01, pointValue: 1 };
const P = { binSize: BIN, basis: 'TPO' as const, costs: { commissionPerUnit: 0, slippageTicks: 2 }, instrument: SPEC };
const P0 = { ...P, costs: { commissionPerUnit: 0, slippageTicks: 0 } };
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

const D = '2026-03-02', N = '2026-03-03';
const DAY_D = session(D, profileDay);
const VA = (() => {
  const prof = detectProfiles(DAY_D, { binSize: BIN }).find((e): e is SessionProfileEvent => e.kind === 'SESSION_PROFILE')!;
  assert.equal(prof.status, 'COMPLETE');
  return prof.tpo;
})();
const MID = (VA.val + VA.vah) / 2;
/** Session N sits at `MID` (tight wicks) except where `at` overrides a minute. */
const nDay = (at: Record<number, OHLC>, rest = MID) => (i: number): OHLC => at[i] ?? pt(rest, 0.02);
const of = <K extends SpringEvent['kind']>(ev: SpringEvent[], k: K) => ev.filter((e): e is Extract<SpringEvent, { kind: K }> => e.kind === k);

test('the fixture profile has a value area strictly inside its range and a POC inside it', () => {
  assert.ok(VA.val < VA.poc && VA.poc < VA.vah, JSON.stringify(VA));
  assert.ok(VA.val > 98 && VA.vah < 102);
});

test('binSize, basis, costs and the instrument have no default; the profile and sweep run at shipped parameters', () => {
  const bars = [...DAY_D, ...session(N, nDay({}))];
  const r = springRefusals(bars, {}).join(' | ');
  for (const m of [/cost model: not supplied/, /instrument: not supplied/, /binSize is required/, /basis is required/]) assert.match(r, m);
  assert.match(springRefusals(bars, { ...P, basis: 'VWAP' as never }).join(), /basis is required/);
  assert.match(springRefusals(bars, { ...P, valueAreaPct: 0.8 } as never).join(), /unknown parameter valueAreaPct/);
  assert.match(springRefusals([...bars, { ...bars[0]!, symbol: 'QQQ' }], P).join(), /one symbol/);
  assert.match(springRefusals([{ ...bars[0]!, tf: '5m' }], P).join(), /1-minute/);
  assert.throws(() => detectSpringFailedAuction(bars, {}), /no default/);
  assert.deepEqual(springRefusals(bars, P), []);
  assert.deepEqual(springRefusals(bars, { ...P, basis: 'VOLUME' }), []);
});

test('a spring below the prior VAL, reclaimed, is LONG: entry at the reclaim close, stop at the extreme, target the POC', () => {
  const s = regularSessionInstants(N); assert.ok(s.ok);
  const bars = [...DAY_D, ...session(N, nDay({
    30: { o: VA.val + 0.1, h: VA.val + 0.1, l: VA.val - 0.5, c: VA.val }, // wick, close exactly at the level
    31: { o: VA.val, h: VA.val + 0.06, l: VA.val - 0.3, c: VA.val + 0.05 }, // reclaimed on the next bar
    60: { o: VA.val + 0.1, h: VA.poc, l: VA.val + 0.1, c: VA.poc - 0.01 },
  }, VA.val + 0.1))];
  const ev = detectSpringFailedAuction(bars, P);
  const [t] = of(ev, 'P3_TRADE');
  assert.ok(t);
  assert.equal(t.side, 'LONG'); assert.equal(t.level, 'VAL'); assert.equal(t.profileDate, D); assert.equal(t.date, N);
  assert.equal(t.knownAt, s.open + 32 * 60_000, 'known at the reclaim bar’s close');
  assert.ok(close(t.entry, VA.val + 0.05)); assert.ok(close(t.stop, VA.val - 0.5)); assert.equal(t.target, VA.poc);
  const [o] = of(ev, 'P3_OUTCOME');
  assert.ok(o);
  assert.equal(o.exitReason, 'TARGET'); assert.equal(o.exit, VA.poc); assert.equal(o.knownAt, s.open + 61 * 60_000);
  const risk = 0.55, move = VA.poc - (VA.val + 0.05);
  assert.ok(close(o.riskPerUnit, risk)); assert.ok(close(o.costPerUnit, 0.02));
  assert.ok(close(o.grossR, move / risk)); assert.ok(close(o.netR, (move - 0.02) / (risk + 0.02)));
});

test('an upthrust above the prior VAH is SHORT; a stop touch is −1R net and a gap through the stop is paid at the open', () => {
  const up = (after: OHLC) => [...DAY_D, ...session(N, nDay({
    20: { o: VA.vah - 0.1, h: VA.vah + 0.4, l: VA.vah - 0.1, c: VA.vah - 0.05 },
    50: after,
  }, VA.vah - 0.1))];
  const stopTouch = detectSpringFailedAuction(up({ o: VA.vah - 0.1, h: VA.vah + 0.4, l: VA.vah - 0.1, c: VA.vah }), P);
  const [t] = of(stopTouch, 'P3_TRADE');
  assert.ok(t && t.side === 'SHORT' && t.level === 'VAH' && close(t.stop, VA.vah + 0.4) && t.target === VA.poc);
  const [o] = of(stopTouch, 'P3_OUTCOME');
  assert.ok(o && o.exitReason === 'STOP' && close(o.exit, VA.vah + 0.4) && close(o.netR, -1) && close(o.grossR, -1));
  const gapped = of(detectSpringFailedAuction(up(pt(VA.vah + 1)), P0), 'P3_OUTCOME')[0]!;
  assert.ok(close(gapped.exit, VA.vah + 1), 'a bar opening through the stop fills at its open');
  assert.ok(close(gapped.grossR, -(VA.vah + 1 - (VA.vah - 0.05)) / 0.45));
  // A bar opening through the target fills at the target, not the better open.
  const tgtGap = of(detectSpringFailedAuction(up(pt(VA.poc - 1)), P0), 'P3_OUTCOME')[0]!;
  assert.equal(tgtGap.exitReason, 'TARGET'); assert.equal(tgtGap.exit, VA.poc);
});

test('a bar touching both the stop and the target is ambiguous, counted and not graded', () => {
  const bars = [...DAY_D, ...session(N, nDay({
    30: { o: VA.val + 0.1, h: VA.val + 0.1, l: VA.val - 0.5, c: VA.val + 0.05 },
    45: { o: VA.val + 0.1, h: VA.poc + 0.1, l: VA.val - 0.6, c: VA.val },
  }, VA.val + 0.1))];
  const ev = detectSpringFailedAuction(bars, P);
  assert.equal(of(ev, 'P3_OUTCOME').length, 0);
  assert.equal(of(ev, 'P3_AMBIGUOUS').length, 1);
  assert.equal(summariseSpringFailedAuction(ev).ambiguous, 1);
});

test('acceptance beyond the level is not a spring, and a POC behind the entry is no target', () => {
  const accepted = detectSpringFailedAuction([...DAY_D, ...session(N, nDay({
    30: { o: VA.val + 0.1, h: VA.val + 0.1, l: VA.val - 0.5, c: VA.val - 0.3 },
  }, VA.val - 0.3))], P);
  const [nr] = of(accepted, 'P3_NO_RECLAIM');
  assert.ok(nr && nr.sweepKind === 'ACCEPTED_BEYOND');
  assert.equal(of(accepted, 'P3_TRADE').length, 0);
  // Reclaim closes above the POC: the target is behind the entry.
  const behind = detectSpringFailedAuction([...DAY_D, ...session(N, nDay({
    30: { o: VA.val + 0.1, h: VA.poc + 0.2, l: VA.val - 0.5, c: VA.poc + 0.1 },
  }, VA.val + 0.1))], P);
  const [u] = of(behind, 'P3_UNMEASURABLE');
  assert.ok(u && /at or behind the entry/.test(u.reason));
  assert.equal(of(behind, 'P3_TRADE').length, 0);
});

test('an INCOMPLETE prior profile publishes no level, and only the next session is read', () => {
  const spring = { 30: { o: VA.val + 0.1, h: VA.val + 0.1, l: VA.val - 0.5, c: VA.val + 0.05 } };
  const incomplete = [...session(D, profileDay, [100]), ...session(N, nDay(spring, VA.val + 0.1))];
  assert.equal(of(detectSpringFailedAuction(incomplete, P), 'P3_TRADE').filter((t) => t.profileDate === D).length, 0);
  // N stays inside; the day after N sweeps D's VAL: that is not D's spring.
  const later = [...DAY_D, ...session(N, nDay({})), ...session('2026-03-04', nDay(spring, VA.val + 0.1))];
  assert.equal(of(detectSpringFailedAuction(later, P), 'P3_TRADE').filter((t) => t.profileDate === D).length, 0);
});

test('a missing minute before the sweep resolves is a GAP; one while the trade is open is a GAP; one after the exit is nothing', () => {
  const s = regularSessionInstants(N); assert.ok(s.ok);
  const spring = { 30: { o: VA.val + 0.1, h: VA.val + 0.1, l: VA.val - 0.5, c: VA.val + 0.05 }, 60: pt(VA.poc) };
  const before = detectSpringFailedAuction([...DAY_D, ...session(N, nDay(spring, VA.val + 0.1), [10])], P);
  const g1 = of(before, 'P3_GAP').filter((g) => g.level === 'VAL');
  assert.equal(g1.length, 1); assert.equal(g1[0]!.knownAt, s.open + 12 * 60_000);
  assert.equal(of(before, 'P3_TRADE').length, 0);
  const during = detectSpringFailedAuction([...DAY_D, ...session(N, nDay(spring, VA.val + 0.1), [45])], P);
  assert.equal(of(during, 'P3_TRADE').length, 1);
  assert.equal(of(during, 'P3_OUTCOME').length, 0);
  assert.equal(of(during, 'P3_GAP').filter((g) => g.level === 'VAL')[0]!.knownAt, s.open + 47 * 60_000);
  const after = detectSpringFailedAuction([...DAY_D, ...session(N, nDay(spring, VA.val + 0.1), [100])], P);
  assert.equal(of(after, 'P3_OUTCOME').length, 1);
  assert.equal(of(after, 'P3_GAP').filter((g) => g.level === 'VAL').length, 0);
});

test('the next session skips a holiday, a half day ends at 13:00, and an open trade is graded at the next open', () => {
  const D2 = '2026-11-25', N2 = '2026-11-27', N3 = '2026-11-30';
  const s2 = regularSessionInstants(N2); assert.ok(s2.ok);
  assert.equal((s2.close - s2.open) / 60_000, 210);
  const day = session(D2, profileDay);
  const va = detectProfiles(day, { binSize: BIN }).find((e): e is SessionProfileEvent => e.kind === 'SESSION_PROFILE')!.tpo;
  const bars = [
    ...day,
    ...session(N2, (i) => (i === 200 ? { o: va.val + 0.1, h: va.val + 0.1, l: va.val - 0.5, c: va.val + 0.05 } : pt(va.val + 0.1, 0.02))),
    ...session(N3, (i) => (i === 0 ? pt(va.val - 1) : pt(va.val - 1))),
  ];
  const ev = detectSpringFailedAuction(bars, P0);
  const [t] = of(ev, 'P3_TRADE');
  assert.ok(t && t.date === N2 && t.profileDate === D2);
  const [o] = of(ev, 'P3_OUTCOME');
  const s3 = regularSessionInstants(N3); assert.ok(s3.ok);
  assert.ok(o && o.exitReason === 'STOP' && close(o.exit, va.val - 1), 'the overnight gap through the stop is paid at the open');
  assert.equal(o.knownAt, s3.open + 60_000);
});

test('look-ahead guard: every prefix equals the full run cut at the prefix’s last close', () => {
  const bars = [
    ...DAY_D,
    ...session(N, nDay({
      30: { o: VA.val + 0.1, h: VA.val + 0.1, l: VA.val - 0.5, c: VA.val },
      31: { o: VA.val, h: VA.val + 0.06, l: VA.val - 0.3, c: VA.val + 0.05 },
      300: { o: VA.val + 0.1, h: VA.poc, l: VA.val + 0.1, c: VA.poc },
    }, VA.val + 0.1)),
    ...session('2026-03-04', (i) => (i === 5 ? { o: 101, h: 104, l: 101, c: 101 } : pt(101, 0.02)), [90]),
    ...session('2026-03-05', profileDay),
  ];
  const full = detectSpringFailedAuction(bars, P);
  assert.ok(of(full, 'P3_OUTCOME').length >= 1 && of(full, 'P3_GAP').length >= 1, full.map((e) => e.kind).join());
  for (let k = DAY_D.length - 3; k <= bars.length; k += 9) {
    const prefix = bars.slice(0, k);
    const cut = prefix[prefix.length - 1]!.closedAt;
    assert.deepEqual(detectSpringFailedAuction(prefix, P), full.filter((e) => e.knownAt <= cut), `prefix of ${k} bars`);
  }
});

test('no rate, mean or interval below MIN_PUBLISHABLE_SAMPLE graded trades', () => {
  const ref = { date: 'd', profileDate: 'p', side: 'LONG' as const, level: 'VAL' as const, levelPrice: 1 };
  const o = (netR: number, i: number): SpringEvent => ({
    kind: 'P3_OUTCOME', knownAt: i, entry: 1, stop: 0, target: 2, exit: 2, exitReason: 'TARGET',
    riskPerUnit: 1, costPerUnit: 0, grossR: netR + 0.1, netR, ...ref,
  });
  const few = summariseSpringFailedAuction(Array.from({ length: MIN_PUBLISHABLE_SAMPLE - 1 }, (_, i) => o(1, i)));
  assert.equal(few.netWinRate, null); assert.equal(few.meanNetR, null); assert.equal(few.meanGrossR, null); assert.equal(few.netWinRateInterval, null);
  assert.equal(few.suppressedReason, `n=${MIN_PUBLISHABLE_SAMPLE - 1} of ${MIN_PUBLISHABLE_SAMPLE} graded trades — no rate yet`);
  const enough = summariseSpringFailedAuction(Array.from({ length: 30 }, (_, i) => o(i < 18 ? 1 : i < 20 ? 0 : -1, i)));
  assert.equal(enough.netWinRate, 0.6);
  assert.ok(enough.netWinRateInterval && Math.abs(enough.netWinRateInterval[0] - 0.4232) < 1e-3);
  assert.ok(close(enough.meanNetR!, 8 / 30)); assert.ok(close(enough.meanGrossR!, 8 / 30 + 0.1));
  assert.equal(enough.rulesVersion, SPRING_RULES_VERSION);
});

test('the detector reuses the profile and sweep detectors at shipped parameters and the shared cost model', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'playbooks', 'springFailedAuction.ts'), 'utf8');
  for (const m of [/from '\.\.\/structure\/profile'/, /from '\.\.\/structure\/sweep'/, /detectSweeps\(rth, \[lv\], DEFAULT_PARAMS\)/, /from '\.\.\/research\/costModel'/, /P-003-spring-failed-auction\.md/]) {
    assert.match(src, m);
  }
});

test('a reclaim closing exactly at the POC has no target; the levels and the POC come from the basis the run names', () => {
  const atPoc = detectSpringFailedAuction([...DAY_D, ...session(N, nDay({
    30: { o: VA.val + 0.1, h: VA.poc, l: VA.val - 0.5, c: VA.poc },
  }, VA.val + 0.1))], P);
  assert.equal(of(atPoc, 'P3_UNMEASURABLE').length, 1);
  assert.equal(of(atPoc, 'P3_TRADE').length, 0);
  // Volume concentrated at 101.5 moves the volume value area away from the TPO one.
  const heavy = DAY_D.map((b) => ({ ...b, v: b.c === 101.5 ? 200_000 : 1000 }));
  const prof = detectProfiles(heavy, { binSize: BIN }).find((e): e is SessionProfileEvent => e.kind === 'SESSION_PROFILE')!;
  assert.ok(prof.volume && prof.volume.val !== prof.tpo.val, 'the fixture separates the two bases');
  const run = (basis: 'VOLUME' | 'TPO') => (detectSpringFailedAuction([...heavy, ...session(N, nDay({}), [10])], { ...P, basis }));
  assert.deepEqual([...new Set(run('VOLUME').map((g) => g.levelPrice))].sort(), [prof.volume!.val, prof.volume!.vah].sort());
  assert.deepEqual([...new Set(run('TPO').map((g) => g.levelPrice))].sort(), [prof.tpo.val, prof.tpo.vah].sort());
  // A VOLUME-basis spring targets the volume POC, not the TPO one.
  const v = prof.volume!;
  const springV = detectSpringFailedAuction([...heavy, ...session(N, nDay({
    30: { o: v.poc, h: v.poc, l: v.val - 0.4, c: v.val },
    31: { o: v.val, h: v.val + 0.06, l: v.val - 0.1, c: v.val + 0.05 },
  }, v.poc))], { ...P, basis: 'VOLUME' });
  const [tv] = of(springV, 'P3_TRADE');
  assert.ok(tv && tv.level === 'VAL' && tv.target === v.poc && v.poc !== prof.tpo.poc, JSON.stringify(springV.map((e) => e.kind)));
});

test('the detector imports no connector, store, route or clock: it is a function over the bars it is given', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'playbooks', 'springFailedAuction.ts'), 'utf8');
  const specs = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]!).sort();
  assert.deepEqual(specs, [
    '../flow-engine/calendar', '../market/bar', '../market/session', '../persistence/types',
    '../research/costModel', '../structure/params', '../structure/profile', '../structure/sweep',
  ]);
  assert.doesNotMatch(src, /Date\.now\(|new Date\(\)/);
});
