/**
 * The Phase 5 fill model wired into the Phase 4 backtester (`fill.rule:
 * 'NEXT_BAR'`), on the planted-episode fixture:
 * - the entry fills at the first bar opening at or after the ACTIONABLE
 *   `knownAt`, never on the trigger bar, at its open plus slippage;
 * - a gap through the stop fills at the open and shows as a loss beyond -1R;
 * - slippage only ever makes a decided trade worse;
 * - R is the position ledger's realized net over the planned risk, checked
 *   against arithmetic done here;
 * - the prefix look-ahead guard, the gates-only-refuse rule and the
 *   no-default config hold for this rule as they do for LEVEL_TOUCH.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importBarsCsv } from '../src/market/barImport';
import type { Bar } from '../src/market/bar';
import { runBacktest, simulate, backtestConfigRefusals, type Trade, type BacktestConfig } from '../src/backtest/engine';
import { stableStringify } from '../src/research/setupReplay';

const FIX = join(__dirname, 'fixtures', 'bars');
const read = (f: string) => readFileSync(join(FIX, f), 'utf8');
const base = JSON.parse(read('episodes.config.json'));
const CSV = { SPY: read('EPISODE_SPY_1m.csv'), QQQ: read('EPISODE_QQQ_1m.csv') };
const DAY = 86_400_000;
const MIN = 60_000;
const TICK = 0.01;
const permissive = { maxOpenPositions: 50, maxTradesPerDay: 50, dailyLossLimitR: 1000 };
const wf = { startMs: Date.parse('2026-01-05T00:00:00Z'), endMs: Date.parse('2026-01-10T00:00:00Z'), trainMs: 2 * DAY, testMs: DAY, embargoMs: 0, mode: 'ANCHORED' };
const nb = (slippageTicks: number) => ({ rule: 'NEXT_BAR', slippageTicks, tickSize: TICK });
const cfg = (fill: object, risk: object = permissive) => ({ ...base, risk, fill, walkForward: wf });

type Report = { trades: Trade[]; refusedEntries: { reasons: string[]; ideaId: string }[]; audit: { at: number; type: string; clientId?: string; to?: string }[]; [k: string]: unknown };
function ok(r: ReturnType<typeof runBacktest>): Report {
  assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 2000));
  return (r as unknown as { report: Report }).report;
}
function bars(text: string, symbol: string): Bar[] {
  const d = importBarsCsv(text, { symbol, timestampMarks: 'OPEN', source: 'USER_IMPORT' });
  assert.equal(d.status, 'OK');
  return (d as { bars: Bar[] }).bars;
}
const RT = 0.02; // the fixture's round-trip cost per unit
const decided = (t: Trade) => t.state === 'TARGET_FIRST' || t.state === 'STOP_FIRST';

test('a NEXT_BAR rerun is byte-identical, and the fixture decides trades both ways', () => {
  const a = stableStringify(runBacktest({ config: cfg(nb(1)), csv: CSV }));
  const b = stableStringify(runBacktest({ config: JSON.parse(JSON.stringify(cfg(nb(1)))), csv: { ...CSV } }));
  assert.equal(a, b);
  const rep = ok(runBacktest({ config: cfg(nb(1)), csv: CSV }));
  assert.ok(rep.trades.some((t) => t.state === 'TARGET_FIRST') && rep.trades.some((t) => t.state === 'STOP_FIRST'));
  assert.equal(rep.fillRule, 'NEXT_BAR');
  assert.deepEqual(rep.fill, { ...nb(1), fillModelVersion: 'fill-model/1', positionsVersion: 'positions/1' });
  assert.match(String(rep.scope), /NEXT_BAR/);
});

test('the entry fills at the first bar opening at or after the signal, never the trigger bar, at its open plus slippage', () => {
  const rep = ok(runBacktest({ config: cfg(nb(2)), csv: CSV }));
  const all = { SPY: bars(CSV.SPY, 'SPY'), QQQ: bars(CSV.QQQ, 'QQQ') } as Record<string, Bar[]>;
  let n = 0;
  for (const t of rep.trades) {
    if (t.entryFill === null) continue;
    const trigger = all[t.symbol]!.find((b) => b.closedAt === t.entryAt)!;
    const next = all[t.symbol]!.find((b) => b.tOpen >= t.entryAt)!;
    assert.ok(next.tOpen > trigger.tOpen, 'the entry read the trigger bar');
    assert.equal(t.entryFill.at, next.tOpen);
    assert.equal(t.entryFill.seenAt, next.closedAt);
    const want = t.side === 'LONG' ? next.o + 2 * TICK : next.o - 2 * TICK;
    assert.ok(Math.abs(t.entryFill.price - want) < 1e-9, `${t.ideaId}: entry ${t.entryFill.price}, expected ${want}`);
    n++;
  }
  assert.ok(n >= 5);
});

test('R is the realized net of the fills over the planned risk, and exits fill on the right side of their levels', () => {
  const rep = ok(runBacktest({ config: cfg(nb(2)), csv: CSV }));
  for (const t of rep.trades.filter(decided)) {
    const dir = t.side === 'LONG' ? 1 : -1;
    const want = ((t.exitFill!.price - t.entryFill!.price) * dir - RT) / (Math.abs(t.entry - t.stop) + RT);
    assert.ok(Math.abs((t.r as number) - want) < 1e-12, `${t.ideaId}: r ${t.r}, expected ${want}`);
    assert.ok(t.exitFill!.at >= t.entryFill!.at);
    assert.equal(t.exitFill!.seenAt, t.decidedAt, 'the exit was seen at a different close from the one that decided it');
    if (t.state === 'STOP_FIRST') assert.ok(dir * (t.exitFill!.price - (t.stop - dir * 2 * TICK)) <= 1e-9, 'a stop filled better than its trigger less slippage');
    else assert.ok(dir * (t.exitFill!.price - t.target.price) >= -1e-9, 'a target filled worse than its limit');
  }
});

test('slippage only makes a decided trade worse', () => {
  const zero = ok(runBacktest({ config: cfg(nb(0)), csv: CSV })).trades;
  const slip = ok(runBacktest({ config: cfg(nb(3)), csv: CSV })).trades;
  let compared = 0;
  for (const s of slip.filter(decided)) {
    const z = zero.find((x) => x.ideaId === s.ideaId)!;
    if (z.state !== s.state || z.decidedAt !== s.decidedAt) continue;
    assert.ok((s.r as number) < (z.r as number), `${s.ideaId}: r ${s.r} with slippage, ${z.r} without`);
    compared++;
  }
  assert.ok(compared >= 3, 'too few trades to compare');
});

/** Rewrite one CSV row by timestamp. */
function setRow(csv: string, iso: string, o: number, h: number, l: number, c: number): string {
  return csv.split('\n').map((line) => {
    if (!line.startsWith(iso)) return line;
    const v = line.split(',')[5];
    return [iso, o.toFixed(2), h.toFixed(2), l.toFixed(2), c.toFixed(2), v].join(',');
  }).join('\n');
}
const isoOf = (csv: string, ms: number) => csv.split('\n').find((l) => Date.parse(l.split(',')[0]!) === ms)!.split(',')[0]!;

test('a gap through the stop fills at the open and is a loss beyond -1R even with no slippage', () => {
  const t0 = ok(runBacktest({ config: cfg(nb(0)), csv: CSV })).trades.find((t) => decided(t) && t.barsRead >= 3)!;
  assert.ok(t0, 'the fixture has a trade that lasts three bars');
  const sym = t0.symbol as 'SPY' | 'QQQ';
  const dir = t0.side === 'LONG' ? 1 : -1;
  const gapAt = t0.entryFill!.at + MIN;
  const p = t0.stop - dir * 0.5;
  const csv = { ...CSV, [sym]: setRow(CSV[sym], isoOf(CSV[sym], gapAt), p, Math.max(p, p - dir * 0.1), Math.min(p, p - dir * 0.1), p - dir * 0.1) };
  const t = ok(runBacktest({ config: cfg(nb(0)), csv })).trades.find((x) => x.ideaId === t0.ideaId)!;
  assert.equal(t.state, 'STOP_FIRST');
  assert.equal(t.exitFill!.gapped, true);
  assert.ok(Math.abs(t.exitFill!.price - p) < 1e-9, 'the gapped stop did not fill at the open');
  assert.ok((t.r as number) < -1, `r ${t.r} is not beyond -1R`);
  // LEVEL_TOUCH on the same bars books the plan's -1R: the difference is the point of the fill model.
  const lt = ok(runBacktest({ config: cfg({ rule: 'LEVEL_TOUCH' }), csv })).trades.find((x) => x.ideaId === t0.ideaId)!;
  assert.equal(lt.r, -1);
});

test('an entry no bar opened after is NOT_ENTERED with no R; a bar filling both exits is AMBIGUOUS with no R', () => {
  const t0 = ok(runBacktest({ config: cfg(nb(1)), csv: CSV })).trades.find((t) => t.symbol === 'SPY' && decided(t))!;
  const cut = (s: string) => s.split('\n').filter((l, i) => i === 0 || l === '' || Date.parse(l.split(',')[0]!) < t0.entryAt).join('\n');
  const short = ok(runBacktest({ config: cfg(nb(1)), csv: { SPY: cut(CSV.SPY), QQQ: cut(CSV.QQQ) } }));
  const n = short.trades.find((x) => x.ideaId === t0.ideaId)!;
  assert.deepEqual([n.state, n.r, n.entryFill, n.exitFill, n.decidedAt], ['NOT_ENTERED', null, null, null, null]);
  assert.equal((short.summary as { byState: Record<string, number> }).byState.NOT_ENTERED >= 1, true);
  const lt = ok(runBacktest({ config: cfg({ rule: 'LEVEL_TOUCH' }), csv: { SPY: cut(CSV.SPY), QQQ: cut(CSV.QQQ) } })).trades.find((x) => x.ideaId === t0.ideaId)!;
  assert.equal(lt.state, 'OPEN', 'LEVEL_TOUCH has filled at the trigger close, so it is OPEN, not NOT_ENTERED');

  const iso = isoOf(CSV.SPY, t0.entryFill!.at);
  const row = CSV.SPY.split('\n').find((l) => l.startsWith(iso))!.split(',').map(Number);
  const lo = Math.min(t0.stop, t0.target.price) - 1;
  const hi = Math.max(t0.stop, t0.target.price) + 1;
  const amb = ok(runBacktest({ config: cfg(nb(1)), csv: { ...CSV, SPY: setRow(CSV.SPY, iso, row[1]!, hi, lo, row[4]!) } })).trades.find((x) => x.ideaId === t0.ideaId)!;
  assert.equal(amb.state, 'AMBIGUOUS_SAME_BAR');
  assert.equal(amb.r, null);
  assert.equal(amb.exitFill, null);
});

test('look-ahead guard under NEXT_BAR: every bar prefix gives the batch audit log and trades cut at that close', () => {
  const spy = bars(CSV.SPY, 'SPY');
  const qqq = bars(CSV.QQQ, 'QQQ');
  const c = cfg(nb(1)) as BacktestConfig;
  const batch = simulate({ SPY: spy, QQQ: qqq }, c, RT);
  assert.equal(batch.status, 'OK');
  if (batch.status !== 'OK') return;
  const cuts = new Set<number>([30, 400, 777, 1200, spy.length - 1]);
  for (const t of batch.trades) {
    const e = spy.findIndex((b) => b.closedAt === t.entryAt);
    for (const d of [-1, 0, 1, 2, 7]) if (e + d > 0 && e + d < spy.length) cuts.add(e + d);
  }
  for (const n of cuts) {
    const T = spy[n - 1]!.closedAt;
    const pre = simulate({ SPY: spy.slice(0, n), QQQ: qqq.filter((b) => b.closedAt <= T) }, c, RT);
    assert.equal(pre.status, 'OK');
    if (pre.status !== 'OK') return;
    assert.deepEqual(pre.audit, batch.audit.filter((a) => a.at <= T), `prefix ${n}: the audit log differs`);
    const asKnown = (ts: Trade[]) => ts.filter((t) => t.entryAt <= T).map((t) => ({
      ideaId: t.ideaId,
      entryFill: t.entryFill !== null && t.entryFill.seenAt <= T ? t.entryFill : null,
      state: t.decidedAt !== null && t.decidedAt <= T ? t.state : 'OPEN',
      r: t.decidedAt !== null && t.decidedAt <= T ? t.r : null,
    }));
    // A NOT_ENTERED trade has no decidedAt, so it reads OPEN here: at the cut, its entry is still working.
    assert.deepEqual(asKnown(pre.trades), asKnown(batch.trades), `prefix ${n}: a trade saw something the batch knew only later`);
  }
});

test('under NEXT_BAR, gates only refuse, a working entry counts as open, and exits are never refused', () => {
  const all = ok(runBacktest({ config: cfg(nb(1)), csv: CSV })).trades;
  for (const risk of [{ ...permissive, maxOpenPositions: 1 }, { ...permissive, maxTradesPerDay: 1 }, { ...permissive, dailyLossLimitR: 1 }]) {
    const rep = ok(runBacktest({ config: cfg(nb(1), risk), csv: CSV }));
    for (const t of rep.trades) assert.deepEqual(t, all.find((a) => a.ideaId === t.ideaId), 'a gate changed a trade');
    assert.equal(rep.trades.length + rep.refusedEntries.length, all.length);
    const exits = rep.audit.filter((a) => a.type === 'TRANSITION' && /:(stop|target)$/.test(a.clientId ?? '') && a.to === 'REJECTED');
    assert.equal(exits.length, 0, 'an exit order was refused');
  }
  const one = ok(runBacktest({ config: cfg(nb(1), { ...permissive, maxOpenPositions: 1 }), csv: CSV }));
  const end = (t: Trade) => t.decidedAt ?? Number.POSITIVE_INFINITY;
  for (const a of one.trades) for (const b of one.trades) {
    if (a !== b && a.entryAt <= b.entryAt) assert.ok(end(a) <= b.entryAt, `${b.ideaId} was sent while ${a.ideaId} was working or open`);
  }
  // The fixture fires several ideas on one bar close: the first entry is still a working order
  // (it fills at the next open), and it alone must hold the one slot.
  const atOnce = all.filter((t) => all.some((u) => u !== t && u.entryAt === t.entryAt));
  assert.ok(atOnce.length >= 2, 'the fixture has simultaneous ideas');
  assert.ok(one.refusedEntries.some((r) => atOnce.some((t) => t.ideaId === r.ideaId) && /MAX_OPEN_POSITIONS: 1 open/.test(r.reasons.join())),
    'a second entry was accepted while the first was still a working order');
});

test('the fill spec is required and NEXT_BAR has no default slippage or tick size', () => {
  const c = { ...base, risk: permissive, walkForward: wf };
  assert.match(backtestConfigRefusals(c).join(), /config\.fill: required/);
  assert.match(backtestConfigRefusals({ ...c, fill: { rule: 'NEXT_BAR', tickSize: TICK } }).join(), /config\.fill\.slippageTicks/);
  assert.match(backtestConfigRefusals({ ...c, fill: { rule: 'NEXT_BAR', slippageTicks: 1 } }).join(), /config\.fill\.tickSize/);
  assert.match(backtestConfigRefusals({ ...c, fill: { rule: 'NEXT_BAR', slippageTicks: -1, tickSize: TICK } }).join(), /slippageTicks/);
  assert.match(backtestConfigRefusals({ ...c, fill: { rule: 'MIDPOINT' } }).join(), /config\.fill\.rule/);
  assert.deepEqual(backtestConfigRefusals({ ...c, fill: nb(0) }), []);
  assert.deepEqual(backtestConfigRefusals({ ...c, fill: { rule: 'LEVEL_TOUCH' } }), []);
  assert.equal(runBacktest({ config: c, csv: CSV }).status, 'REFUSED');
});
