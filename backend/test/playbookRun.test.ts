/**
 * The playbook runner (`research/playbookRun.ts`), its route and its CLI.
 *
 * The runner is a harness: every cell must be the playbook's own detector and
 * summary, unchanged, so the first test rebuilds each cell from the detectors
 * directly. The rest hold what the harness itself adds: no defaults, a cell
 * refused without refusing the run, no pooling, the Alpaca manifest checked
 * byte for byte and classified for DISPLAY in the running mode, the route equal
 * to the function, the CLI's --dir path, and the recorded fixture equal to what
 * the route answers today.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import type { AddressInfo } from 'node:net';
import setupsRouter from '../src/routes/setups';
import { runPlaybooks, playbookRunConfigRefusals, manifestRefusals, MAX_PLAYBOOK_SYMBOLS } from '../src/research/playbookRun';
import { stableStringify } from '../src/research/setupReplay';
import { importBarsCsv, BarDataset } from '../src/market/barImport';
import { detectOpeningRangeBreakout, summariseOpeningRangeBreakout } from '../src/playbooks/openingRangeBreakout';
import { detectIntradayMomentum, summariseIntradayMomentum } from '../src/playbooks/intradayMomentum';
import { detectSpringFailedAuction, summariseSpringFailedAuction } from '../src/playbooks/springFailedAuction';
import { MIN_PUBLISHABLE_SAMPLE } from '../src/persistence/types';
import { EPISODE_CSV as csv, PLAYBOOK_FIXTURE_CONFIG as config, playbookRunFixtureText } from '../tools/fixtures/playbookRunFixture';

const MODE = 'PRIVATE_RESEARCH' as const;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ok = (r: ReturnType<typeof runPlaybooks>) => { assert.equal(r.status, 'OK', JSON.stringify(r)); return (r as any).report; };
const refused = (r: ReturnType<typeof runPlaybooks>) => { assert.equal(r.status, 'REFUSED'); return (r as any).reasons as string[]; };
const bars = (s: 'SPY' | 'QQQ') => (importBarsCsv(csv[s], { symbol: s, timestampMarks: 'OPEN', source: 'USER_IMPORT' }) as BarDataset).bars;

/** A manifest shaped like research:alpaca-bars output, CONSTRUCTED here for the test; never recorded as a fixture. */
const manifestFor = (files: Record<string, string>) => ({
  tool: 'alpaca-bars/1', dataset: 'ALPACA_BARS', feed: 'iex', adjustment: 'raw', timeframe: '1Min', timestampMarks: 'OPEN',
  requested: { start: '2026-01-05', end: '2026-01-10' },
  files: Object.entries(files).map(([symbol, text]) => ({ symbol, status: 'OK', file: `${symbol}.csv`, sha256: sha(text) })),
});

test('every cell is the playbook\'s own detector and summary, unchanged', () => {
  const report = ok(runPlaybooks({ config, csv }, MODE));
  const pb = Object.fromEntries(report.playbooks.map((p: any) => [p.id, p]));
  for (const s of ['SPY', 'QQQ'] as const) {
    const inst = config.instruments[s];
    const e1 = detectOpeningRangeBreakout(bars(s), { costs: config.playbooks['P-001'].costs, instrument: inst });
    const c1 = pb['P-001'].cells.find((c: any) => c.symbol === s);
    assert.deepEqual(c1.events, clone(e1));
    assert.deepEqual(c1.summary, clone(summariseOpeningRangeBreakout(e1, s)));
    const e2 = detectIntradayMomentum(bars(s), config.playbooks['P-002']);
    const c2 = pb['P-002'].cells.find((c: any) => c.symbol === s);
    assert.deepEqual(c2.events, clone(e2));
    assert.deepEqual(c2.summary, clone(summariseIntradayMomentum(e2)));
    const p3 = config.playbooks['P-003'];
    const e3 = detectSpringFailedAuction(bars(s), { costs: p3.costs, basis: p3.basis as 'TPO', binSize: p3.binSize[s], instrument: inst });
    const c3 = pb['P-003'].cells.find((c: any) => c.symbol === s);
    assert.deepEqual(c3.events, clone(e3));
    assert.deepEqual(c3.summary, clone(summariseSpringFailedAuction(e3)));
    for (const c of [c1, c2, c3]) {
      const byKind: Record<string, number> = {};
      for (const e of c.events) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
      assert.deepEqual(c.counts, byKind);
    }
  }
});

test('results are per symbol and never pooled; nothing below the floor publishes a rate', () => {
  const report = ok(runPlaybooks({ config, csv }, MODE));
  assert.equal(report.minSample, MIN_PUBLISHABLE_SAMPLE);
  for (const p of report.playbooks) {
    assert.deepEqual(Object.keys(p).sort(), ['cells', 'hypothesis', 'id', 'params', 'registeredFor', 'requested', 'rulesVersion']);
    assert.deepEqual(p.cells.map((c: any) => c.symbol), ['SPY', 'QQQ']);
    for (const c of p.cells) {
      assert.ok(c.summary.measured < MIN_PUBLISHABLE_SAMPLE);
      for (const k of ['hitRate', 'hitRateInterval', 'meanNetBp', 'netWinRate', 'netWinRateInterval', 'meanGrossR', 'meanNetR']) {
        if (k in c.summary) assert.equal(c.summary[k], null, `${p.id} ${c.symbol} ${k}`);
      }
      assert.match(c.summary.suppressedReason, /no rate yet/);
    }
  }
  assert.match(report.scope, /not a trading rule/);
  assert.match(report.scope, /Nothing here is evidence of an edge/);
});

test('an unrequested playbook is listed and not run', () => {
  const c = clone(config) as any;
  delete c.playbooks['P-003'];
  const report = ok(runPlaybooks({ config: c, csv }, MODE));
  const p3 = report.playbooks.find((p: any) => p.id === 'P-003');
  assert.equal(p3.requested, false);
  assert.deepEqual(p3.cells, []);
  assert.equal(p3.params, null);
});

test('nothing has a default: each missing input is refused by name', () => {
  const cases: [string, (c: any) => void, RegExp][] = [
    ['timestampMarks', (c) => delete c.timestampMarks, /^config\.timestampMarks:/],
    ['symbols', (c) => delete c.symbols, /^config\.symbols:/],
    ['no playbook', (c) => { c.playbooks = {}; }, /name at least one/],
    ['P-001 costs', (c) => delete c.playbooks['P-001'].costs, /^config\.playbooks\.P-001\.costs:/],
    ['P-001 slippage', (c) => delete c.playbooks['P-001'].costs.slippageTicks, /^config\.playbooks\.P-001\.costs:/],
    ['P-002 cost', (c) => delete c.playbooks['P-002'].costBpRoundTrip, /^config\.playbooks\.P-002: costBpRoundTrip/],
    ['P-003 costs', (c) => delete c.playbooks['P-003'].costs, /^config\.playbooks\.P-003\.costs:/],
    ['P-003 basis', (c) => delete c.playbooks['P-003'].basis, /^config\.playbooks\.P-003\.basis:/],
    ['P-003 binSize', (c) => delete c.playbooks['P-003'].binSize, /^config\.playbooks\.P-003\.binSize:/],
    ['P-003 binSize for one symbol', (c) => delete c.playbooks['P-003'].binSize.QQQ, /^config\.playbooks\.P-003\.binSize\.QQQ:/],
    ['instruments', (c) => delete c.instruments, /^config\.instruments: required/],
    ['instrument for one symbol', (c) => delete c.instruments.QQQ, /^config\.instruments\.QQQ:/],
    ['tick value', (c) => delete c.instruments.SPY.tickValue, /^config\.instruments\.SPY:/],
  ];
  for (const [name, mutate, re] of cases) {
    const c = clone(config);
    mutate(c);
    const reasons = refused(runPlaybooks({ config: c, csv }, MODE));
    assert.ok(reasons.some((r) => re.test(r)), `${name}: ${reasons.join(' | ')}`);
  }
});

test('P-002 alone needs no instrument spec', () => {
  const c = { symbols: ['SPY'], timestampMarks: 'OPEN', playbooks: { 'P-002': { costBpRoundTrip: 0 } } };
  assert.deepEqual(playbookRunConfigRefusals(c), []);
  ok(runPlaybooks({ config: c, csv: { SPY: csv.SPY } }, MODE));
});

test('unknown fields, duplicate symbols, too many symbols and stray files are refused', () => {
  const c1 = clone(config) as any; c1.extra = 1;
  assert.ok(playbookRunConfigRefusals(c1).includes('config.extra: unknown field'));
  const c2 = clone(config) as any; c2.playbooks['P-004'] = {};
  assert.ok(playbookRunConfigRefusals(c2).includes('config.playbooks.P-004: unknown field'));
  const c3 = clone(config) as any; c3.playbooks['P-003'].lookback = 5;
  assert.ok(playbookRunConfigRefusals(c3).includes('config.playbooks.P-003.lookback: unknown field'));
  const c4 = clone(config) as any; c4.symbols = ['SPY', 'SPY'];
  assert.ok(playbookRunConfigRefusals(c4).some((r) => /listed twice/.test(r)));
  const c5 = clone(config) as any; c5.symbols = Array.from({ length: MAX_PLAYBOOK_SYMBOLS + 1 }, (_, i) => `S${i}`);
  assert.ok(playbookRunConfigRefusals(c5).some((r) => /at most/.test(r)));
  const c6 = clone(config) as any; c6.instruments.IWM = c6.instruments.SPY;
  assert.ok(playbookRunConfigRefusals(c6).includes('config.instruments.IWM: not in config.symbols'));
  assert.ok(refused(runPlaybooks({ config, csv: { ...csv, IWM: csv.SPY } }, MODE)).includes('csv.IWM: not named in config.symbols'));
  assert.ok(refused(runPlaybooks({ config, csv: { SPY: csv.SPY } }, MODE)).includes('csv: no file supplied for QQQ'));
});

test('a playbook refused for one symbol refuses that cell, not the run', () => {
  const c = { ...clone(config), symbols: ['SPY', 'IWM'], instruments: { SPY: config.instruments.SPY, IWM: config.instruments.SPY },
    playbooks: { 'P-001': config.playbooks['P-001'], 'P-002': config.playbooks['P-002'] } };
  const report = ok(runPlaybooks({ config: c, csv: { SPY: csv.SPY, IWM: csv.QQQ } }, MODE));
  const p1 = report.playbooks.find((p: any) => p.id === 'P-001');
  assert.deepEqual(p1.cells.map((x: any) => [x.symbol, x.status]), [['SPY', 'OK'], ['IWM', 'REFUSED']]);
  assert.deepEqual(p1.cells[1].reasons, ['P-001 is registered for SPY and QQQ only; got IWM']);
  const p2 = report.playbooks.find((p: any) => p.id === 'P-002');
  assert.deepEqual(p2.cells.map((x: any) => x.status), ['OK', 'OK']);
});

test('an Alpaca manifest must vouch for every file byte for byte, and its class is printed', () => {
  const m = manifestFor(csv);
  const report = ok(runPlaybooks({ config: { ...config, manifest: m }, csv }, MODE));
  assert.equal(report.manifest.dataset, 'ALPACA_BARS');
  assert.equal(report.manifest.rights.rightsClass, 'UNVERIFIED');
  assert.equal(report.manifest.rights.mode, 'PRIVATE_RESEARCH');
  assert.deepEqual(report.manifest.files.map((f: any) => [f.symbol, f.matches]), [['SPY', true], ['QQQ', true]]);
  // With no manifest the run still goes, and says it had none.
  assert.equal(ok(runPlaybooks({ config, csv }, MODE)).manifest, null);
});

test('a manifest is refused when it does not describe these files', () => {
  const cases: [string, (m: any) => void, RegExp][] = [
    ['edited file', (m) => { m.files[0].sha256 = sha('different'); }, /SPY does not match the manifest/],
    ['failed symbol', (m) => { m.files[1].status = 'FAILED'; }, /QQQ is "FAILED"/],
    ['missing symbol', (m) => { m.files.pop(); }, /QQQ is listed 0 times/],
    ['listed twice', (m) => { m.files.push({ ...m.files[0] }); }, /SPY is listed 2 times/],
    ['convention', (m) => { m.timestampMarks = 'CLOSE'; }, /manifest says "CLOSE", the config says OPEN/],
    ['timeframe', (m) => { m.timeframe = '5Min'; }, /^config\.manifest\.timeframe:/],
    ['other tool', (m) => { m.tool = 'other/1'; }, /^config\.manifest\.tool:/],
    ['unregistered dataset', (m) => { m.dataset = 'NOT_A_DATASET'; }, /not in the rights registry/],
    ['no dataset', (m) => { delete m.dataset; }, /^config\.manifest\.dataset: missing/],
  ];
  for (const [name, mutate, re] of cases) {
    const m = manifestFor(csv);
    mutate(m);
    const reasons = refused(runPlaybooks({ config: { ...config, manifest: m }, csv }, MODE));
    assert.ok(reasons.some((r) => re.test(r)), `${name}: ${reasons.join(' | ')}`);
  }
  assert.ok(refused(runPlaybooks({ config: { ...config, manifest: [] }, csv }, MODE))[0]!.startsWith('config.manifest:'));
});

test('a manifest for a dataset PROHIBITED for display in the running mode is refused', () => {
  const reasons = refused(runPlaybooks({ config: { ...config, manifest: manifestFor(csv) }, csv }, 'PUBLIC_COMMERCIAL'));
  assert.ok(reasons.some((r) => /^config\.manifest\.dataset: .*prohibited in PUBLIC_COMMERCIAL/.test(r)), reasons.join(' | '));
  const direct = manifestRefusals(manifestFor(csv), { symbols: ['SPY', 'QQQ'], timestampMarks: 'OPEN' }, csv, 'PUBLIC_COMMERCIAL');
  assert.equal(direct.check, null);
});

async function post(body: unknown): Promise<{ status: number; json: any }> {
  const app = express();
  app.use('/api/setups', setupsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/setups/playbooks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  } finally { server.close(); }
}

test('the route answers exactly what runPlaybooks answers, and refuses with 400', async () => {
  const r = await post({ config, csv });
  assert.equal(r.status, 200);
  assert.equal(stableStringify(r.json), stableStringify(runPlaybooks({ config, csv }, MODE)));
  const bad = await post({ config: { ...config, timestampMarks: undefined }, csv });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.status, 'REFUSED');
  const extra = await post({ config, csv, plan: {} });
  assert.deepEqual(extra.json.reasons, ['body.plan: unknown field']);
});

test('the route is mounted on requireAuth like the rest of /api/setups, never the demo tier', () => {
  const server = readFileSync(join(__dirname, '..', 'src', 'server.ts'), 'utf8');
  assert.match(server, /app\.use\('\/api\/setups', rateLimiter\([^)]*\), requireAuth, setupsRouter\)/);
  const src = readFileSync(join(__dirname, '..', 'src', 'research', 'playbookRun.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(src, /Date\.now|new Date\(|Math\.random|process\.env|persistence\/(store|supabase|memory)|getStore/);
});

test('the recorded fixture is what the route answers today', async () => {
  const committed = readFileSync(join(__dirname, 'fixtures', 'playbookRun.json'), 'utf8');
  assert.equal(await playbookRunFixtureText(), committed);
  const f = JSON.parse(committed);
  assert.equal(f.ok.status, 'OK');
  assert.equal(f.refused.status, 'REFUSED');
  assert.ok(f.cellRefused.report.playbooks[0].cells.some((c: any) => c.status === 'REFUSED'));
});

test('the CLI reads research:alpaca-bars output with --dir and checks it against its manifest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-'));
  try {
    writeFileSync(join(dir, 'SPY.csv'), csv.SPY);
    writeFileSync(join(dir, 'QQQ.csv'), csv.QQQ);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifestFor(csv)));
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
    const tool = join(__dirname, '..', 'tools', 'research', 'playbooks.ts');
    const env = { ...process.env, BUSINESS_MODE: 'PRIVATE_RESEARCH' };
    const run = () => execFileSync(process.execPath, ['--import', 'tsx', tool, '--config', join(dir, 'config.json'), '--dir', dir], { env, cwd: join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const out = JSON.parse(run());
    assert.equal(out.status, 'OK');
    assert.equal(out.report.manifest.files.length, 2);
    writeFileSync(join(dir, 'QQQ.csv'), csv.QQQ + '\n');
    let failed: any = null;
    try { run(); } catch (e) { failed = e; }
    assert.ok(failed, 'an edited file must fail the run');
    assert.equal(failed.status, 1);
    assert.match(failed.stdout.toString(), /QQQ does not match the manifest/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the route classifies a manifest in the server\'s business mode', async () => {
  const saved = process.env.BUSINESS_MODE;
  process.env.BUSINESS_MODE = 'PUBLIC_COMMERCIAL';
  try {
    const r = await post({ config: { ...config, manifest: manifestFor(csv) }, csv });
    assert.equal(r.status, 400);
    assert.ok(r.json.reasons.some((x: string) => /prohibited in PUBLIC_COMMERCIAL/.test(x)), r.json.reasons.join(' | '));
  } finally {
    if (saved === undefined) delete process.env.BUSINESS_MODE; else process.env.BUSINESS_MODE = saved;
  }
});

test('every field the frontend declares on the report is one the backend publishes', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'frontend', 'lib', 'playbookRun.ts'), 'utf8');
  const block = /export interface PlaybookRunReport \{([\s\S]*?)\n\}/.exec(src)![1]!;
  const declared = [...block.matchAll(/^  (\w+):/gm)].map((m) => m[1]!);
  assert.ok(declared.length >= 8, declared.join(','));
  const report = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'playbookRun.json'), 'utf8')).ok.report;
  for (const k of declared) assert.ok(k in report, `frontend declares ${k}; the backend does not publish it`);
  const pw = /export interface PlaybookWire \{([\s\S]*?)\n\}/.exec(src)![1]!;
  for (const k of [...pw.matchAll(/^  (\w+):/gm)].map((m) => m[1]!)) assert.ok(k in report.playbooks[0], `PlaybookWire.${k}`);
});
