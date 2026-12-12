/**
 * Every page states the sample floor from one place.
 *
 * Journal rates are computed here against `MIN_SAMPLE` (`lib/journal.ts`);
 * server rates arrive with their own `minSample`, and
 * `backend/test/sampleFloor.test.ts` holds the two equal. A floor typed as a
 * bare 30 (in copy, or in a comparison) would stay 30 if the floor moved,
 * and a page would then say one thing while computing another. This scans
 * code and rendered text, not comments, for a hard-coded floor.
 */
import { describe, expect, test } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { MIN_SAMPLE } from '@/lib/journal'

const ROOT = join(__dirname, '..')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(p) ? [p] : []
  })
}

/** Blank out comments, keeping line numbers. A `//` after a quote or colon (a URL) is kept. */
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** Phrasings of a floor: "below 30", "n<30", "n=30", "measured >= 30", and the like. */
const FLOOR_LITERAL = [
  /\b(?:below|under|fewer than|at least|of|reaches?)\s+30\b/i,
  /\bn\s*(?:<|&lt;|≥|>=|=)\s*\{?30\b/,
  /(?:measured|decided|graded|sample|\bn|count|length)\s*(?:<|<=|>=|>)\s*30\b/,
]

export function floorLiterals(src: string): number[] {
  const hits: number[] = []
  stripComments(src).split('\n').forEach((line, i) => {
    if (FLOOR_LITERAL.some((r) => r.test(line))) hits.push(i + 1)
  })
  return hits
}

describe('the sample floor', () => {
  test('is 30 here, the number the backend withholds below', () => {
    expect(MIN_SAMPLE).toBe(30)
  })

  test('no page, component or lib file hard-codes it', () => {
    const found = ['lib', 'components', 'app'].flatMap((d) => walk(join(ROOT, d))).flatMap((f) =>
      floorLiterals(readFileSync(f, 'utf8')).map((line) => `${relative(ROOT, f).replace(/\\/g, '/')}:${line}`))
    expect(found).toEqual([])
  })

  test('the scan catches each phrasing, and skips comments and unrelated 30s', () => {
    for (const bad of [
      '<p>Rates are withheld below 30 decided trades.</p>',
      "const t = 'no rate below n=30'",
      '<span>SUPPRESSED (n&lt;30)</span>',
      'if (s.measured >= 30) rate = w / n',
      'const ok = trades.length < 30',
    ]) expect(floorLiterals(bad), bad).toEqual([1])
    for (const fine of [
      '// rates are withheld below 30 trades',
      '/* no rate below n=30 */',
      'if (v >= 30) return HIGH_VOL',
      'const ivTerm = iv < 30 ? 15 : 5',
      '<p>no rate below n={MIN_SAMPLE}</p>',
      "const url = 'https://example.com/a' // below 30",
    ]) expect(floorLiterals(fine), fine).toEqual([])
  })
})
