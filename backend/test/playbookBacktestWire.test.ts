/**
 * POST /api/setups/backtest, driven over HTTP against the real router.
 *
 * The route must be `runBacktest` with no plan and nothing else: the same bytes
 * as the engine for the fixture, every report EXPLORATORY, every missing
 * convention refused by name, a `plan` field refused (the holdout is CLI-only),
 * the replay's body cap, and the recorded fixture the frontend will render held
 * to what the route answers today, with every state the page must draw.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import setupsRouter, { SETUP_REPLAY_MAX_BYTES } from '../src/routes/setups';
import { runBacktest } from '../src/backtest/engine';
import { stableStringify } from '../src/research/setupReplay';
import { playbookBacktestFixtureText, EPISODE_CSV as csv, fixtureConfig } from '../tools/fixtures/playbookBacktestFixture';

const config = fixtureConfig({ rule: 'NEXT_BAR', slippageTicks: 1, tickSize: 0.01 }, { maxOpenPositions: 1, maxTradesPerDay: 3, dailyLossLimitR: 2 });

async function post(body: string): Promise<{ status: number; json: any }> {
  const app = express();
  app.use('/api/setups', setupsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/setups/backtest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    return { status: res.status, json: await res.json() };
  } finally { server.close(); }
}

test('the route answers exactly what runBacktest answers, and the report is EXPLORATORY', async () => {
  const r = await post(JSON.stringify({ config, csv }));
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'OK');
  assert.equal(r.json.report.mode, 'EXPLORATORY');
  assert.equal(stableStringify(r.json), stableStringify(runBacktest({ config, csv })));
});

test('a missing risk, fill or walk-forward spec is refused by name, never defaulted', async () => {
  for (const [key, prefix] of [['risk', 'config.risk'], ['fill', 'config.fill'], ['walkForward', 'config.walkForward']] as const) {
    const { [key]: _drop, ...rest } = config;
    const r = await post(JSON.stringify({ config: rest, csv }));
    assert.equal(r.status, 400, key);
    assert.equal(r.json.status, 'REFUSED');
    assert.ok(r.json.reasons.some((x: string) => x.startsWith(prefix)), `${key}: ${r.json.reasons}`);
  }
});

test('a plan is refused by name: the route cannot run a plan or reach the holdout', async () => {
  const r = await post(JSON.stringify({ config, csv, plan: { id: 'H-TEST' } }));
  assert.equal(r.status, 400);
  assert.deepEqual(r.json.reasons, ['body.plan: unknown field']);
});

test('a body over the replay cap is refused with 413 and a named reason', async () => {
  const r = await post(JSON.stringify({ config, csv: { SPY: 'x'.repeat(SETUP_REPLAY_MAX_BYTES + 1), QQQ: csv.QQQ } }));
  assert.equal(r.status, 413);
  assert.match(r.json.reasons[0], /larger than/);
});

test('the recorded fixture is what the route answers today', async () => {
  const recorded = readFileSync(join(__dirname, 'fixtures', 'playbookBacktest.json'), 'utf8');
  assert.equal(recorded, await playbookBacktestFixtureText());
});

test('the fixture holds every state the page must render', () => {
  const f = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'playbookBacktest.json'), 'utf8'));
  const states = (k: string) => new Set(f[k].report.trades.map((t: { state: string }) => t.state));
  assert.ok(states('full').has('TARGET_FIRST') && states('full').has('STOP_FIRST'));
  assert.ok(f.full.report.refusedEntries.length > 0, 'the gated run refuses no entry');
  assert.ok(states('notEntered').has('NOT_ENTERED'));
  assert.ok(states('open').has('OPEN'));
  assert.ok(states('ambiguous').has('AMBIGUOUS_SAME_BAR'));
  for (const k of ['full', 'notEntered', 'open', 'ambiguous']) assert.equal(f[k].report.mode, 'EXPLORATORY', k);
  assert.equal(f.refused.status, 'REFUSED');
  for (const p of ['config.risk', 'config.fill', 'config.walkForward']) assert.ok(f.refused.reasons.some((x: string) => x.startsWith(p)), p);
});
