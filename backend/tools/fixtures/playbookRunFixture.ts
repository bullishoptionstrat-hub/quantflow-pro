/**
 * Regenerates test/fixtures/playbookRun.json: what POST /api/setups/playbooks
 * answers over the SYNTHETIC planted-episode files. Nothing here is a real bar
 * and nothing is evidence of an edge; every summary is far below the floor, so
 * no rate appears. It is produced by running the real route, never written by
 * hand, and `playbookRun.test.ts` fails if this output and the committed file
 * differ.
 *
 * Three cases, so the page can be tested against every state it must render:
 * - `ok`: all three playbooks over SPY and QQQ;
 * - `cellRefused`: P-001 over SPY and a file labelled IWM (the synthetic QQQ
 *   walk under another label — the symbols are labels only), so the IWM cell
 *   is refused by the detector's own registration rule while the run is OK;
 * - `refused`: the config with no costs for P-001, refused by name.
 *
 *   npx tsx tools/fixtures/playbookRunFixture.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import setupsRouter from '../../src/routes/setups';
import { stableStringify } from '../../src/research/setupReplay';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures', 'bars');
const read = (f: string): string => readFileSync(join(FIX, f), 'utf8');

export const EPISODE_CSV = { SPY: read('EPISODE_SPY_1m.csv'), QQQ: read('EPISODE_QQQ_1m.csv') };
const equity = { tickSize: 0.01, tickValue: 0.01, pointValue: 1 };
const costs = { commissionPerUnit: 0.005, slippageTicks: 1 };

export const PLAYBOOK_FIXTURE_CONFIG = {
  symbols: ['SPY', 'QQQ'],
  timestampMarks: 'OPEN',
  instruments: { SPY: equity, QQQ: equity },
  playbooks: {
    'P-001': { costs },
    'P-002': { costBpRoundTrip: 2 },
    'P-003': { costs, basis: 'TPO', binSize: { SPY: 0.05, QQQ: 0.05 } },
  },
};

export const CELL_REFUSED_CONFIG = {
  symbols: ['SPY', 'IWM'],
  timestampMarks: 'OPEN',
  instruments: { SPY: equity, IWM: equity },
  playbooks: { 'P-001': { costs } },
};

async function post(port: number, body: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}/api/setups/playbooks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return res.json();
}

/** The fixture text, from the real route. Requires BUSINESS_MODE unset or PRIVATE_RESEARCH. */
export async function playbookRunFixtureText(): Promise<string> {
  const app = express();
  app.use('/api/setups', setupsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const ok = await post(port, { config: PLAYBOOK_FIXTURE_CONFIG, csv: EPISODE_CSV });
    const cellRefused = await post(port, { config: CELL_REFUSED_CONFIG, csv: { SPY: EPISODE_CSV.SPY, IWM: EPISODE_CSV.QQQ } });
    const { 'P-001': _drop, ...rest } = PLAYBOOK_FIXTURE_CONFIG.playbooks;
    const refused = await post(port, { config: { ...PLAYBOOK_FIXTURE_CONFIG, playbooks: { ...rest, 'P-001': {} } }, csv: EPISODE_CSV });
    return stableStringify({
      _note: 'SYNTHETIC planted-episode bars through POST /api/setups/playbooks. Not market data; not evidence of an edge. Regenerate with npx tsx tools/fixtures/playbookRunFixture.ts.',
      ok, cellRefused, refused,
    });
  } finally { server.close(); }
}

if (require.main === module) {
  playbookRunFixtureText().then((t) => writeFileSync(join(__dirname, '..', '..', 'test', 'fixtures', 'playbookRun.json'), t));
}
