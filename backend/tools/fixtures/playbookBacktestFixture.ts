/**
 * Regenerates test/fixtures/playbookBacktest.json: what POST /api/setups/backtest
 * answers over the SYNTHETIC planted-episode files. Nothing here is a real
 * bar, and nothing is evidence of an edge. It is produced by running the real
 * route, never written by hand, and `playbookBacktestWire.test.ts` fails if this
 * output and the committed file differ.
 *
 * Five cases, so the page can be tested against every state it must render:
 * - `full`: NEXT_BAR with binding risk gates, so entries are refused by name;
 * - `notEntered`: NEXT_BAR on files cut at a trade's signal, so no bar opens after it;
 * - `open`: LEVEL_TOUCH on the same cut files, so the entry filled and nothing decided;
 * - `ambiguous`: LEVEL_TOUCH with one bar widened across the stop and the target;
 * - `refused`: the config with no `risk`, `fill` or `walkForward`, refused by name.
 *
 *   npx tsx tools/fixtures/playbookBacktestFixture.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import setupsRouter from '../../src/routes/setups';
import { stableStringify } from '../../src/research/setupReplay';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures', 'bars');
const read = (f: string): string => readFileSync(join(FIX, f), 'utf8');
const DAY = 86_400_000;

export const EPISODE_CSV = { SPY: read('EPISODE_SPY_1m.csv'), QQQ: read('EPISODE_QQQ_1m.csv') };
const base = JSON.parse(read('episodes.config.json'));
const walkForward = { startMs: Date.parse('2026-01-05T00:00:00Z'), endMs: Date.parse('2026-01-10T00:00:00Z'), trainMs: 2 * DAY, testMs: DAY, embargoMs: 0, mode: 'ANCHORED' };
const gated = { maxOpenPositions: 1, maxTradesPerDay: 3, dailyLossLimitR: 2 };
const permissive = { maxOpenPositions: 50, maxTradesPerDay: 50, dailyLossLimitR: 1000 };
const nextBar = { rule: 'NEXT_BAR', slippageTicks: 1, tickSize: 0.01 };
const levelTouch = { rule: 'LEVEL_TOUCH' };

export const fixtureConfig = (fill: object, risk: object) => ({ ...base, risk, fill, walkForward });

type Csv = Record<string, string>;
const cutBefore = (csv: Csv, at: number): Csv => Object.fromEntries(Object.entries(csv).map(([k, s]) => [k,
  s.split('\n').filter((l, i) => i === 0 || l === '' || Date.parse(l.split(',')[0]!) < at).join('\n')]));
/** Replace one bar (by its timestamp) so its range spans both levels. */
function widen(text: string, iso: string, lo: number, hi: number): string {
  return text.split('\n').map((line) => {
    if (!line.startsWith(iso)) return line;
    const [ts, o, , , c, v] = line.split(',');
    return [ts, o, hi.toFixed(2), lo.toFixed(2), c, v].join(',');
  }).join('\n');
}

async function post(port: number, body: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}/api/setups/backtest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}

export async function playbookBacktestFixtureText(): Promise<string> {
  const app = express();
  app.use('/api/setups', setupsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const full = await post(port, { config: fixtureConfig(nextBar, gated), csv: EPISODE_CSV });
    const probe = await post(port, { config: fixtureConfig(nextBar, permissive), csv: EPISODE_CSV });
    const first = probe.report.trades.find((t: any) => t.symbol === 'SPY' && t.r !== null);
    const cut = cutBefore(EPISODE_CSV, first.entryAt);
    const notEntered = await post(port, { config: fixtureConfig(nextBar, permissive), csv: cut });
    const open = await post(port, { config: fixtureConfig(levelTouch, permissive), csv: cut });
    const lo = Math.min(first.stop, first.target.price) - 1;
    const hi = Math.max(first.stop, first.target.price) + 1;
    const ambiguous = await post(port, { config: fixtureConfig(levelTouch, permissive), csv: { ...EPISODE_CSV, SPY: widen(EPISODE_CSV.SPY, new Date(first.entryAt).toISOString(), lo, hi) } });
    const refused = await post(port, { config: base, csv: EPISODE_CSV });
    return stableStringify({ full, notEntered, open, ambiguous, refused });
  } finally {
    server.close();
  }
}

if (require.main === module) void playbookBacktestFixtureText().then((t) => writeFileSync(join(__dirname, '..', '..', 'test', 'fixtures', 'playbookBacktest.json'), t));
