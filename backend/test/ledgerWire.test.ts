/**
 * The ledger's wire: the recorded fixture is what the route produces today, and
 * every field the frontend declares is one the route publishes. One-directional
 * on purpose — the backend may publish what the page does not read yet; the
 * reverse is always a defect, and a recorded fixture alone cannot see it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerFixtureText } from '../tools/fixtures/ledgerFixture';

const FIXTURE = join(__dirname, 'fixtures', 'ledger.json');
const FRONTEND = join(__dirname, '..', '..', 'frontend', 'lib', 'ledger.ts');

function fields(name: string): string[] {
  const src = readFileSync(FRONTEND, 'utf8');
  const at = src.indexOf(`export interface ${name} {`);
  assert.ok(at >= 0, `${name} is declared in frontend/lib/ledger.ts`);
  let depth = 0, i = src.indexOf('{', at), body = '';
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}') depth--;
    if (depth === 1 && src[i] !== '{') body += src[i];
    if (depth === 0) break;
  }
  return [...body.matchAll(/^\s*(\w+)\??:/gm)].map((m) => m[1]!);
}

test('the committed ledger fixture is what the route answers today', async () => {
  assert.equal(readFileSync(FIXTURE, 'utf8'), await ledgerFixtureText());
});

test('every field the frontend declares is one the route publishes', () => {
  const r = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  for (const f of fields('LedgerResponse')) assert.ok(f in r, `LedgerResponse.${f} is not published`);
  for (const row of r.rows) for (const f of fields('LedgerRow')) assert.ok(f in row, `LedgerRow.${f} is not published`);
  assert.ok(r.recentMisses.length > 0);
  for (const m of r.recentMisses) for (const f of fields('LedgerMiss')) assert.ok(f in m, `LedgerMiss.${f} is not published`);
  assert.ok(fields('LedgerRow').length >= 15, 'the parser read the interface');
});

test('the fixture exercises a published rate and a row below the floor', () => {
  const r = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.ok(r.rows.some((x: any) => x.n >= 30 && x.holdRate !== null && x.wilson95 !== null));
  assert.ok(r.rows.some((x: any) => x.n < 30 && x.holdRate === null && x.suppressed !== null));
});
