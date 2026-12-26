/**
 * Phase 3 playbooks: the three frozen hypotheses (P-001..P-003) are pinned and
 * registered, and the P-002 intraday-momentum detector follows its file —
 * including the half-day close, the calendar's weekend/holiday skip, the
 * never-fill rule for a missing bar, the n >= 30 floor and the look-ahead
 * (prefix) guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bar } from '../src/market/bar';
import { regularSessionInstants } from '../src/market/session';
import {
  detectIntradayMomentum, intradayMomentumRefusals, summariseIntradayMomentum,
  INTRADAY_MOMENTUM_RULES_VERSION, IntradayMomentumEvent,
} from '../src/playbooks/intradayMomentum';

const ROOT = join(__dirname, '..', '..');
const HYP = join(ROOT, 'research', 'hypotheses');
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

const PINS: Record<string, string> = {
  'P-001-opening-range-breakout.md': '5a62883705cf8bc44ea13c80b202ec3bfbc8c2bff3bebf333c65d68d9e473470',
  'P-002-intraday-momentum.md': '08bc01e8d999d77cf781269e197605871ef20d5db3c6b40c6ee9167ddca6edf6',
  'P-003-spring-failed-auction.md': 'a8a811d3ef121a6c6ec94ab54e3192a3761557ec10df8099dd9573e8c9888c9c',
};

test('P-001..P-003 are pinned by hash and registered in the search ledger', () => {
  const ledger = readFileSync(join(ROOT, 'research', 'SEARCH_LEDGER.csv'), 'utf8').split('\n');
  for (const [file, pin] of Object.entries(PINS)) {
    assert.equal(sha(join(HYP, file)), pin,
      `${file} changed. Before any outcome is viewed, update this pin in the same diff; after, register a v2 instead.`);
    const id = file.slice(0, 5);
    assert.ok(ledger.some((l) => l.startsWith(`${id},v1,`)), `${id} v1 has a search-ledger row`);
    assert.match(readFileSync(join(HYP, file), 'utf8'), /FROZEN \/ UNTESTED/);
  }
  assert.ok(readFileSync(join(HYP, 'P-002-intraday-momentum.md'), 'utf8').includes(INTRADAY_MOMENTUM_RULES_VERSION),
    'P-002 names the rules version the detector implements');
});

// ---- fixtures --------------------------------------------------------------

/** Regular-session 1-minute bars for a date; price(i) gives each close (i = minute index from the open). */
function session(date: string, price: (i: number, n: number) => number, skip: number[] = []): Bar[] {
  const s = regularSessionInstants(date);
  if (!s.ok) throw new Error(`no session on ${date}`);
  const n = (s.close - s.open) / 60_000;
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    if (skip.includes(i)) continue;
    const c = price(i, n);
    const tOpen = s.open + i * 60_000;
    out.push({ symbol: 'SPY', tf: '1m', tOpen, closedAt: tOpen + 60_000, o: c, h: c, l: c, c, v: 1000, source: 'test' });
  }
  return out;
}
const flat = (p: number) => () => p;
/** First 30 bars at `a`, last 30 bars ramp from `entry` (bar n-31) to `exit` (bar n-1); middle at `a`. */
function shaped(a: number, entry: number, exit: number) {
  return (i: number, n: number) => (i === n - 31 ? entry : i === n - 1 ? exit : i >= n - 30 ? entry : a);
}
const P = { costBpRoundTrip: 2 };
const kinds = (ev: IntradayMomentumEvent[]) => ev.map((e) => `${e.date}:${e.kind}${'side' in e ? ':' + e.side : ''}`);

// ---- refusals --------------------------------------------------------------

test('the cost has no default, and one symbol of 1-minute bars per run', () => {
  const bars = session('2026-03-02', flat(100));
  assert.match(intradayMomentumRefusals(bars, {}).join(), /costBpRoundTrip is required/);
  assert.throws(() => detectIntradayMomentum(bars, {}), /costBpRoundTrip/);
  assert.match(intradayMomentumRefusals(bars, { costBpRoundTrip: -1 }).join(), /non-negative/);
  assert.match(intradayMomentumRefusals([...bars, { ...bars[0]!, symbol: 'QQQ' }], P).join(), /one symbol/);
  assert.match(intradayMomentumRefusals([{ ...bars[0]!, tf: '5m' }], P).join(), /1-minute/);
  assert.deepEqual(intradayMomentumRefusals(bars, { costBpRoundTrip: 0 }), []);
});

// ---- the rule ----------------------------------------------------------------

test('a first half hour up is LONG, graded on the last half hour, net of the supplied cost', () => {
  const bars = [...session('2026-03-02', flat(100)), ...session('2026-03-03', shaped(101, 102, 103.02))];
  const ev = detectIntradayMomentum(bars, P);
  const day1 = ev.filter((e) => e.date === '2026-03-02');
  assert.equal(day1[0]!.kind, 'IM_UNMEASURABLE', 'the first day has no previous close in the data');
  const sig = ev.find((e) => e.kind === 'IM_SIGNAL' && e.date === '2026-03-03')!;
  assert.equal(sig.kind === 'IM_SIGNAL' && sig.side, 'LONG');
  assert.equal(sig.kind === 'IM_SIGNAL' && sig.prevClose, 100);
  const s = regularSessionInstants('2026-03-03'); assert.ok(s.ok);
  assert.equal(sig.knownAt, s.open + 30 * 60_000, 'the signal is known at open + 30 minutes');
  const out = ev.find((e) => e.kind === 'IM_OUTCOME')!;
  assert.ok(out.kind === 'IM_OUTCOME');
  assert.equal(out.knownAt, s.close);
  assert.equal(out.entry, 102); assert.equal(out.exit, 103.02);
  assert.ok(Math.abs(out.grossBp - 100) < 1e-9);
  assert.ok(Math.abs(out.netBp - 98) < 1e-9);
  assert.equal(out.hit, true);
});

test('a first half hour down is SHORT; unchanged is NO_SIGNAL with no outcome', () => {
  const bars = [...session('2026-03-02', flat(100)), ...session('2026-03-03', shaped(99, 99, 98)), ...session('2026-03-04', shaped(98, 98, 97))];
  const ev = detectIntradayMomentum(bars, P);
  const out = ev.filter((e) => e.kind === 'IM_OUTCOME');
  assert.equal(out.length, 1);
  assert.ok(out[0]!.kind === 'IM_OUTCOME' && out[0]!.side === 'SHORT' && out[0]!.grossBp > 0 && out[0]!.hit);
  const nos = ev.find((e) => e.kind === 'IM_SIGNAL' && e.date === '2026-03-04');
  assert.ok(nos && nos.kind === 'IM_SIGNAL' && nos.side === 'NO_SIGNAL', 'close 98 to a 10:00 close of 98 is no signal');
});

test('a half day closes at 13:00, so its last half hour is 12:30–13:00', () => {
  const bars = [...session('2026-11-25', flat(100)), ...session('2026-11-27', shaped(101, 102, 101))];
  const s = regularSessionInstants('2026-11-27'); assert.ok(s.ok);
  assert.equal((s.close - s.open) / 60_000, 210, 'the calendar publishes 13:00 for 2026-11-27');
  const out = detectIntradayMomentum(bars, P).find((e) => e.kind === 'IM_OUTCOME')!;
  assert.ok(out.kind === 'IM_OUTCOME');
  assert.equal(out.knownAt, s.close);
  assert.equal(out.hit, false, 'a LONG signal and a falling last half hour is a miss');
});

test('Monday reads Friday’s close and a day after a holiday reads the session before it', () => {
  const mon = detectIntradayMomentum([...session('2026-03-06', flat(100)), ...session('2026-03-09', shaped(99, 99, 99))], P)
    .find((e) => e.kind === 'IM_SIGNAL');
  assert.ok(mon && mon.kind === 'IM_SIGNAL' && mon.prevClose === 100 && mon.side === 'SHORT');
  // 2026-11-26 is Thanksgiving: the 27th reads the 25th.
  const fri = detectIntradayMomentum([...session('2026-11-25', flat(100)), ...session('2026-11-27', flat(100.5))], P)
    .find((e) => e.kind === 'IM_SIGNAL');
  assert.ok(fri && fri.kind === 'IM_SIGNAL' && fri.prevClose === 100 && fri.side === 'LONG');
});

test('a missing required bar is never filled: the session is UNMEASURABLE, known at the next bar', () => {
  const bars = [...session('2026-03-02', flat(100)), ...session('2026-03-03', flat(101), [29])];
  const ev = detectIntradayMomentum(bars, P).filter((e) => e.date === '2026-03-03');
  assert.deepEqual(kinds(ev), ['2026-03-03:IM_UNMEASURABLE']);
  const s = regularSessionInstants('2026-03-03'); assert.ok(s.ok);
  assert.equal(ev[0]!.knownAt, s.open + 31 * 60_000);
  // The exit bar missing: a signal, then UNMEASURABLE only if a later bar exists.
  const noExit = [...session('2026-03-02', flat(100)), ...session('2026-03-03', flat(101)).slice(0, -1)];
  assert.deepEqual(kinds(detectIntradayMomentum(noExit, P).filter((e) => e.date === '2026-03-03')), ['2026-03-03:IM_SIGNAL:LONG']);
  // A missing previous close is said, not guessed.
  const noPrev = [...session('2026-03-02', flat(100)).slice(0, -1), ...session('2026-03-03', flat(101))];
  const np = detectIntradayMomentum(noPrev, P).filter((e) => e.date === '2026-03-03');
  assert.equal(np[0]!.kind, 'IM_UNMEASURABLE');
  assert.match(np[0]!.kind === 'IM_UNMEASURABLE' ? np[0]!.reason : '', /previous session's close/);
});

test('a date the calendar cannot answer for is not measured', () => {
  const bars = [...session('2026-12-31', flat(100))];
  const shifted = bars.map((b) => ({ ...b, tOpen: b.tOpen + 365 * 86_400_000 * 2, closedAt: b.closedAt + 365 * 86_400_000 * 2 }));
  assert.deepEqual(detectIntradayMomentum(shifted, P), []);
});

test('look-ahead guard: every prefix equals the full run cut at the prefix’s last close', () => {
  const bars = [
    ...session('2026-03-02', flat(100)),
    ...session('2026-03-03', shaped(101, 102, 101.5)),
    ...session('2026-03-04', flat(100), [29, 200]),
    ...session('2026-03-05', shaped(99, 98, 97)),
  ];
  const full = detectIntradayMomentum(bars, P);
  for (let k = 1; k <= bars.length; k += 7) {
    const prefix = bars.slice(0, k);
    const cut = prefix[prefix.length - 1]!.closedAt;
    assert.deepEqual(detectIntradayMomentum(prefix, P), full.filter((e) => e.knownAt <= cut), `prefix of ${k} bars`);
  }
});

test('no rate below 30 measured sessions; a Wilson interval at 30', () => {
  const out = (hit: boolean, i: number): IntradayMomentumEvent => ({
    kind: 'IM_OUTCOME', date: `d${i}`, knownAt: i, side: 'LONG', entry: 1, exit: 1,
    lastHalfReturnBp: hit ? 1 : -1, grossBp: hit ? 1 : -1, netBp: hit ? 0 : -2, hit,
  });
  const few = summariseIntradayMomentum(Array.from({ length: 29 }, (_, i) => out(true, i)));
  assert.equal(few.hitRate, null); assert.equal(few.meanNetBp, null); assert.equal(few.hitRateInterval, null);
  assert.equal(few.suppressedReason, 'n=29 of 30 measured sessions — no rate yet');
  const enough = summariseIntradayMomentum(Array.from({ length: 30 }, (_, i) => out(i < 18, i)));
  assert.equal(enough.hitRate, 0.6);
  assert.ok(enough.hitRateInterval && enough.hitRateInterval[0] < 0.6 && enough.hitRateInterval[1] > 0.6);
  assert.ok(Math.abs(enough.hitRateInterval[0] - 0.4232) < 1e-3 && Math.abs(enough.hitRateInterval[1] - 0.7541) < 1e-3);
  assert.ok(Math.abs(enough.meanNetBp! - (-24 / 30)) < 1e-9);
  assert.equal(enough.suppressedReason, null);
});

test('the day after a half day reads the 13:00 close; the first covered date cannot see behind the calendar', () => {
  const after = detectIntradayMomentum([...session('2026-11-27', flat(100)), ...session('2026-11-30', flat(99))], P)
    .find((e) => e.date === '2026-11-30');
  assert.ok(after && after.kind === 'IM_SIGNAL' && after.prevClose === 100 && after.side === 'SHORT');
  const first = detectIntradayMomentum(session('2026-01-02', flat(100)), P);
  assert.equal(first.length, 1);
  assert.ok(first[0]!.kind === 'IM_UNMEASURABLE');
  assert.match(first[0]!.reason, /calendar cannot say whether 2025-12-31/);
});

test('an unchanged last half hour is not a hit', () => {
  const out = detectIntradayMomentum([...session('2026-03-02', flat(100)), ...session('2026-03-03', shaped(101, 102, 102))], P)
    .find((e) => e.kind === 'IM_OUTCOME');
  assert.ok(out && out.kind === 'IM_OUTCOME' && out.grossBp === 0 && out.hit === false);
});
