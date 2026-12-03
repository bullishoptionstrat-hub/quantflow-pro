/**
 * The Settings page lists every connector the backend knows, including ones
 * that never started. Before this, it listed only the sources that had written
 * a status — so a connector that returned early without reporting was simply
 * absent, and the page could not name the variable that would turn it on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  connectorRegistry, CONNECTOR_CREDENTIALS, ENABLING_VARIABLES, getIngestionStatus,
} from '../src/ingestion/index';
import { classifySource } from '../src/provenance/rights';

test('every credentialed connector is listed with the variables that enable it', () => {
  const byName = new Map(connectorRegistry().map((c) => [c.source, c]));
  for (const [name, vars] of Object.entries(CONNECTOR_CREDENTIALS)) {
    const c = byName.get(name);
    assert.ok(c, `${name} missing from the registry`);
    assert.deepEqual([...c.envVars], [...vars], name);
  }
  assert.deepEqual([...byName.get('tradier')!.envVars], ['TRADIER_TOKEN']);
  assert.deepEqual([...byName.get('cboe')!.envVars], [], 'keyless sources list no variable');
});

test('the simulator is listed with the switches that turn it on', () => {
  const sim = connectorRegistry().find((c) => c.source === 'simulation');
  assert.ok(sim);
  assert.deepEqual([...sim.envVars], [...ENABLING_VARIABLES.simulation!]);
  assert.deepEqual([...sim.envVars], ['SIMULATION_MODE', 'DEMO_MODE']);
});

test('a connector that has reported nothing reads not_reported, not a guess', () => {
  // Nothing has started in this process, so no source has written a status.
  for (const c of connectorRegistry()) assert.equal(c.state, 'not_reported', c.source);
});

test('rights come from the registry, per capability, in the running mode', () => {
  for (const c of connectorRegistry()) {
    assert.equal(c.display, classifySource(c.source, 'DISPLAY', c.mode as never).rightsClass, c.source);
    assert.equal(c.persist, classifySource(c.source, 'PERSIST', c.mode as never).rightsClass, c.source);
  }
  const yahoo = connectorRegistry().find((c) => c.source === 'yahoo')!;
  assert.equal(yahoo.display, 'PROHIBITED');
  assert.equal(yahoo.datasetId, 'YAHOO_QUOTES');
  const fred = connectorRegistry().find((c) => c.source === 'fred')!;
  assert.equal(fred.datasetId, null, 'unregistered sources say so rather than borrowing a dataset');
  assert.equal(fred.persist, 'UNKNOWN_DATASET');
});

test('the list rides on /api/health and carries names, never values', () => {
  const status = getIngestionStatus();
  assert.deepEqual(status.connectors, connectorRegistry());
  const json = JSON.stringify(status.connectors);
  for (const c of status.connectors) {
    for (const v of c.envVars) assert.match(v, /^[A-Z][A-Z0-9_]*$/);
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 12 && /KEY|TOKEN|SECRET|PASS/.test(k)) assert.ok(!json.includes(v), `${k} value leaked`);
  }
});
