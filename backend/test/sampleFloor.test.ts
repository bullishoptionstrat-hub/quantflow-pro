/**
 * One sample floor, on both sides of the wire.
 *
 * The backend withholds every rate below `MIN_PUBLISHABLE_SAMPLE` and sends
 * the floor with each summary (`minSample`). The frontend computes its own
 * journal rates against `MIN_SAMPLE` in `frontend/lib/journal.ts`. Nothing
 * held the two equal, so a change to one would leave pages publishing rates
 * the other side withholds. This holds them equal, and holds that no backend
 * source states a floor as a bare number instead of the constant.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MIN_PUBLISHABLE_SAMPLE } from '../src/persistence/types';

const SRC = join(__dirname, '../src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

test('the frontend journal floor equals the backend floor', () => {
  const src = readFileSync(join(__dirname, '../../frontend/lib/journal.ts'), 'utf8');
  const m = /export const MIN_SAMPLE = (\d+)\b/.exec(src);
  assert.ok(m, 'frontend/lib/journal.ts no longer declares MIN_SAMPLE as a number');
  assert.equal(Number(m[1]), MIN_PUBLISHABLE_SAMPLE);
});

test('no backend source gives a summary a literal minSample', () => {
  const found: string[] = [];
  for (const file of sources(SRC)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/\bminSample\s*:\s*\d/.test(line)) found.push(`${relative(SRC, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

test('MIN_PUBLISHABLE_SAMPLE is declared once', () => {
  const decl = sources(SRC).filter((f) => /export const MIN_PUBLISHABLE_SAMPLE\s*=/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(decl.map((f) => relative(SRC, f).replace(/\\/g, '/')), ['persistence/types.ts']);
});
