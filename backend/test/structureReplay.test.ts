/**
 * The read-only structure replay (/structure): the CLI and the route are one
 * function, nothing has a default, nothing is invented, and a prefix of the
 * file never learns something the whole file had not yet made knowable.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import setupsRouter from '../src/routes/setups';
import { runStructureReplay } from '../src/research/structureReplay';
import { stableStringify } from '../src/research/setupReplay';
import { structureFixtureInput, structureFixtureText } from '../tools/fixtures/structureFixture';

const FIX = join(__dirname, 'fixtures');
const input = structureFixtureInput();
const config = input.config as Record<string, unknown>;

async function post(body: unknown): Promise<{ status: number; json: any }> {
  const app = express();
  app.use('/api/setups', setupsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/setups/structure`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  } finally { server.close(); }
}

test('the committed fixture is what the engine produces today', () => {
  assert.equal(readFileSync(join(FIX, 'structureReplay.json'), 'utf8'), structureFixtureText());
});

test('the route returns exactly what the CLI function returns', async () => {
  const r = await post(input);
  assert.equal(r.status, 200);
  assert.equal(stableStringify(r.json), stableStringify(runStructureReplay(input)));
});

test('the same input gives byte-identical output', () => {
  assert.equal(stableStringify(runStructureReplay(input)), stableStringify(runStructureReplay(input)));
});

test('the timestamp convention has no default', async () => {
  const { timestampMarks: _t, ...noMarks } = config;
  const r = await post({ config: noMarks, csv: input.csv });
  assert.equal(r.status, 400);
  assert.ok(r.json.reasons.some((x: string) => x.startsWith('config.timestampMarks')));
});

test('a missing file, an unnamed file, a pair equal to the symbol and an unknown field are each refused by name', () => {
  const a = runStructureReplay({ config, csv: { SPY: input.csv.SPY! } });
  assert.deepEqual(a.status === 'REFUSED' && a.reasons, ['csv: no file supplied for QQQ']);
  const b = runStructureReplay({ config: { symbol: 'SPY', timestampMarks: 'OPEN' }, csv: input.csv });
  assert.ok(b.status === 'REFUSED' && b.reasons.includes('csv.QQQ: not named in config'));
  const c = runStructureReplay({ config: { symbol: 'SPY', pairSymbol: 'SPY', timestampMarks: 'OPEN' }, csv: { SPY: input.csv.SPY! } });
  assert.ok(c.status === 'REFUSED' && c.reasons.includes('config.pairSymbol: must differ from config.symbol'));
  const d = runStructureReplay({ config: { ...config, costs: 1 }, csv: input.csv });
  assert.ok(d.status === 'REFUSED' && d.reasons.includes('config.costs: unknown field'));
  const e = runStructureReplay({ config: { ...config, params: { swingStrength: 0 } }, csv: input.csv });
  assert.equal(e.status, 'REFUSED');
});

test('without a pair there is no SMT event, and the report says SMT was not computed', () => {
  const r = runStructureReplay({ config: { symbol: 'SPY', timestampMarks: 'OPEN' }, csv: { SPY: input.csv.SPY! } });
  assert.equal(r.status, 'OK');
  const rep = (r as any).report;
  assert.equal(rep.pairSymbol, null);
  assert.ok(!rep.events.some((e: any) => e.kind.startsWith('SMT')));
  assert.ok(rep.notComputed.some((n: any) => n.name === 'SMT' && n.status === 'UNMEASURABLE'));
  const withPair = (runStructureReplay(input) as any).report;
  assert.ok(withPair.events.some((e: any) => e.kind === 'SMT_DIVERGENCE'));
  assert.ok(!withPair.notComputed.some((n: any) => n.name === 'SMT'));
});

test('every event is knowable from its own citations, and counts match the events', () => {
  const rep = (runStructureReplay(input) as any).report;
  assert.ok(rep.events.length > 0);
  for (const e of rep.events) {
    assert.ok(e.knownAt <= rep.asOf);
    for (const b of e.evidence) assert.ok(e.knownAt >= b.closedAt, `${e.id} cites a bar closing after it`);
  }
  const byKind: Record<string, number> = {};
  for (const e of rep.events) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  assert.deepEqual(rep.counts.byKind, byKind);
  assert.equal(rep.counts.events, rep.events.length);
  assert.match(rep.scope, /untuned, versioned hypothesis/);
});

test('a prefix of the files reports exactly the whole run cut at the prefix close', () => {
  const full = (runStructureReplay(input) as any).report;
  const cut = (t: string, n: number) => t.split('\n').slice(0, n + 1).join('\n') + '\n';
  for (const n of [60, 200]) {
    const pre = (runStructureReplay({ config, csv: { SPY: cut(input.csv.SPY!, n), QQQ: cut(input.csv.QQQ!, n) } }) as any).report;
    const expect = full.events.filter((e: any) => e.knownAt <= pre.asOf);
    assert.deepEqual(pre.events.map((e: any) => e.id).sort(), expect.map((e: any) => e.id).sort(), `prefix ${n}`);
  }
});

// ── The order-flow overlay ──────────────────────────────────────────────────

test('the overlay is computed only on request, and the report says when it was not', () => {
  const { overlay: _o, ...noOverlay } = config;
  const r = runStructureReplay({ config: noOverlay, csv: input.csv }) as any;
  assert.equal(r.status, 'OK');
  assert.equal(r.report.overlay, null);
  assert.ok(r.report.notComputed.some((n: any) => n.name === 'ORDER_FLOW_OVERLAY' && n.status === 'UNMEASURABLE'));
  const full = (runStructureReplay(input) as any).report;
  assert.ok(full.overlay !== null);
  assert.ok(!full.notComputed.some((n: any) => n.name === 'ORDER_FLOW_OVERLAY'));
});

test('a requested overlay without a bin size is refused by name; nothing is defaulted', async () => {
  const r = await post({ config: { ...config, overlay: {} }, csv: input.csv });
  assert.equal(r.status, 400);
  assert.ok(r.json.reasons.some((x: string) => x.startsWith('config.overlay.binSize: required')));
  for (const bad of [0, -0.1, 'x', null, Number.POSITIVE_INFINITY]) {
    const b = runStructureReplay({ config: { ...config, overlay: { binSize: bad } }, csv: input.csv });
    assert.equal(b.status, 'REFUSED', `binSize ${String(bad)}`);
  }
  const c = runStructureReplay({ config: { ...config, overlay: { binSize: 0.1, colour: 'red' } }, csv: input.csv });
  assert.ok(c.status === 'REFUSED' && c.reasons.includes('config.overlay.colour: unknown field'));
  const d = runStructureReplay({ config: { ...config, overlay: { binSize: 0.1, bandMultiples: [] } }, csv: input.csv });
  assert.equal(d.status, 'REFUSED');
  const e = runStructureReplay({ config: { ...config, overlay: 'yes' }, csv: input.csv });
  assert.ok(e.status === 'REFUSED' && e.reasons.includes('config.overlay: must be an object when present'));
});

test('the overlay states its proxy nature, its versions and the bin size it used', () => {
  const o = (runStructureReplay(input) as any).report.overlay;
  assert.equal(o.proxy, 'OHLCV_PROXY');
  assert.equal(o.binSize, 0.1);
  assert.deepEqual(o.bandMultiples, [1, 2]);
  assert.match(o.orderFlowMethodVersion, /^order-flow-rules\/1:/);
  assert.match(o.profileMethodVersion, /^profile-rules\/1:/);
  assert.match(o.scope, /no aggressor/);
  const custom = (runStructureReplay({ config: { ...config, overlay: { binSize: 0.1, bandMultiples: [1.5] } }, csv: input.csv }) as any).report.overlay;
  assert.deepEqual(custom.bandMultiples, [1.5]);
  assert.notEqual(custom.orderFlowMethodVersion, o.orderFlowMethodVersion);
  const withBands = custom.orderFlow.find((e: any) => e.kind === 'ORDER_FLOW_BAR' && e.bands !== null);
  assert.deepEqual(withBands.bands.map((b: any) => b.multiple), [1.5]);
  assert.ok(o.orderFlow.length > 0 && o.profile.length > 0);
  for (const e of o.orderFlow) if (e.kind !== 'ORDER_FLOW_UNMEASURABLE') assert.equal(e.proxy, 'OHLCV_PROXY');
  assert.ok(o.profile.some((e: any) => e.kind === 'SESSION_PROFILE'));
  assert.ok(o.profile.some((e: any) => e.kind === 'INITIAL_BALANCE'));
  for (const e of [...o.orderFlow, ...o.profile]) for (const b of e.evidence) assert.ok(e.knownAt >= b.closedAt, `${e.id} cites a later bar`);
});

test('a prefix of the file reports exactly the whole overlay cut at the prefix close', () => {
  const full = (runStructureReplay(input) as any).report.overlay;
  const cut = (t: string, n: number) => t.split('\n').slice(0, n + 1).join('\n') + '\n';
  for (const n of [30, 61, 200, 389]) {
    const pre = (runStructureReplay({ config, csv: { SPY: cut(input.csv.SPY!, n), QQQ: cut(input.csv.QQQ!, n) } }) as any).report;
    for (const k of ['orderFlow', 'profile'] as const) {
      const expect = full[k].filter((e: any) => e.knownAt <= pre.asOf);
      assert.equal(stableStringify(pre.overlay[k]), stableStringify(expect), `prefix ${n} ${k}`);
    }
  }
});
