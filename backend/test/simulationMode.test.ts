/**
 * SIMULATION_MODE: off by default, on only when asked (or forced by demo
 * mode), and nothing that generates `source: 'simulation'` data runs past the
 * gate. See src/ingestion/simulationMode.ts for why the default is off.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  resolveSimulationMode, SimulationModeError, DEFAULT_SIMULATION_MODE,
} from '../src/ingestion/simulationMode';

const SRC = join(__dirname, '..', 'src');
const INDEX = join(SRC, 'ingestion', 'index.ts');

function strip(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

/** The body of a top-level `function name(...)`, up to its closing brace. */
function bodyOf(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  const open = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
  }
  throw new Error(`unbalanced body for ${name}`);
}

test('unset is off — the default is the one that invents nothing', () => {
  assert.equal(DEFAULT_SIMULATION_MODE, 'off');
  const d = resolveSimulationMode({});
  assert.equal(d.mode, 'off');
  assert.equal(d.forcedByDemo, false);
  assert.match(d.reason, /SIMULATION_MODE=on/);
  assert.equal(resolveSimulationMode({ SIMULATION_MODE: '  ' }).mode, 'off');
});

test('"off" and "on" are honoured', () => {
  assert.equal(resolveSimulationMode({ SIMULATION_MODE: 'off' }).mode, 'off');
  const on = resolveSimulationMode({ SIMULATION_MODE: 'on' });
  assert.equal(on.mode, 'on');
  assert.equal(on.forcedByDemo, false);
});

test('a malformed value throws rather than landing on either branch', () => {
  for (const bad of ['ON', 'of', '1', 'true', 'yes', 'enabled']) {
    assert.throws(() => resolveSimulationMode({ SIMULATION_MODE: bad }), SimulationModeError, bad);
  }
});

test('DEMO_MODE=1 forces it on, and says so', () => {
  for (const env of [{ DEMO_MODE: '1' }, { DEMO_MODE: '1', SIMULATION_MODE: 'off' }]) {
    const d = resolveSimulationMode(env);
    assert.equal(d.mode, 'on');
    assert.equal(d.forcedByDemo, true);
    assert.match(d.reason, /DEMO_MODE=1 forces/);
  }
  // Only exactly "1" is demo mode, as everywhere else.
  assert.equal(resolveSimulationMode({ DEMO_MODE: 'true' }).mode, 'off');
  assert.equal(resolveSimulationMode({ DEMO_MODE: '0' }).mode, 'off');
});

test('every generator is behind the gate', () => {
  const src = strip(readFileSync(INDEX, 'utf8'));
  for (const name of ['startSimulationFeed', 'seedInitialData', 'addDarkPoolPrints']) {
    const body = bodyOf(src, name).trimStart();
    assert.ok(
      body.startsWith('if (!simulationEnabled())'),
      `${name} must open with the simulationEnabled() gate`,
    );
  }
  // The five-minute dark-pool refresh is not armed at all when off.
  assert.match(src, /if \(simulationEnabled\(\)\) setInterval\(addDarkPoolPrints/);
  // `simulatePrints` builds the prints; only gated functions may call it.
  const callers = [...src.matchAll(/function (\w+)\([^)]*\)[^{]*\{/g)]
    .map((m) => m[1]!)
    .filter((fn) => fn !== 'simulatePrints' && bodyOf(src, fn).includes('simulatePrints('));
  assert.deepEqual(callers.sort(), ['seedInitialData', 'startSimulationFeed']);
});

test("nothing outside the gated generators produces source: 'simulation'", () => {
  const files = (function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
  })(SRC);
  const producing = files.filter((f) => /source:\s*'simulation'/.test(strip(readFileSync(f, 'utf8'))));
  assert.deepEqual(producing, [INDEX]);
  const src = strip(readFileSync(INDEX, 'utf8'));
  const inside = ['simulatePrints', 'addDarkPoolPrints']
    .map((fn) => (bodyOf(src, fn).match(/source:\s*'simulation'/g) ?? []).length)
    .reduce((a, b) => a + b, 0);
  assert.equal(inside, (src.match(/source:\s*'simulation'/g) ?? []).length);
});

test('the Blueprint declares SIMULATION_MODE with the value "off"', () => {
  const yaml = readFileSync(join(__dirname, '..', '..', 'render.yaml'), 'utf8');
  assert.match(yaml, /- key: SIMULATION_MODE\n\s+value: "off"/);
});

/** Boot the module in a child so the module-level read sees a fresh env. */
function bootStatus(env: Record<string, string>) {
  const script =
    "const m = require('./src/ingestion/index');" +
    "process.stdout.write(JSON.stringify(m.getIngestionStatus().simulation));" +
    'process.exit(0);';
  const clean = { ...process.env };
  delete clean.SIMULATION_MODE;
  delete clean.DEMO_MODE;
  return spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: join(__dirname, '..'), env: { ...clean, ...env }, encoding: 'utf8', timeout: 60_000,
  });
}

test('/api/health reports the decision the process booted with', () => {
  const off = bootStatus({});
  assert.equal(off.status, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout).mode, 'off');
  const on = bootStatus({ SIMULATION_MODE: 'on' });
  assert.equal(on.status, 0, on.stderr);
  assert.equal(JSON.parse(on.stdout).mode, 'on');
});

test('a malformed SIMULATION_MODE stops the process at boot', () => {
  const bad = bootStatus({ SIMULATION_MODE: 'maybe' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /SIMULATION_MODE="maybe" is not valid/);
});

test('simulation reports a state even when the Tradier stream connects', () => {
  // startSimulationFeed runs only on Tradier's no-token and connect-failed
  // branches, so a connected stream left `simulation` unreported (Settings:
  // NOT REPORTED). The state is now written before any branch.
  const body = bodyOf(strip(readFileSync(INDEX, 'utf8')), 'startTradierIngestion').trimStart();
  assert.ok(
    body.startsWith("markSwitchedOff('simulation', simulationIdleReason(simulationDecision));"),
    'startTradierIngestion must report simulation before it branches on the token',
  );
  // And running clears the idle reason, so a connected source carries no error.
  const feed = bodyOf(strip(readFileSync(INDEX, 'utf8')), 'startSimulationFeed');
  assert.match(feed, /sources\['simulation'\] = 'connected';\s*delete sourceErrors\['simulation'\];/);
});

test('the idle reason says why: off names the setting, on names the Tradier condition', async () => {
  const { simulationIdleReason } = await import('../src/ingestion/index');
  const off = resolveSimulationMode({});
  assert.equal(off.mode, 'off');
  assert.equal(simulationIdleReason(off), off.reason);
  assert.ok(off.reason.length > 0);
  const on = resolveSimulationMode({ SIMULATION_MODE: 'on' });
  assert.equal(on.mode, 'on');
  const r = simulationIdleReason(on);
  assert.ok(r.startsWith(on.reason));
  assert.match(r, /only while the Tradier stream has no token or cannot connect/);
});
