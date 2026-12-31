/**
 * The /tape page. Two backend answers: `/api/health`'s `tape` block (the
 * recorder's state and stored bytes against the cap) and `GET /api/tape/days`
 * (what the store holds, requireAuth). Every unanswered question is named; a
 * field not sent is never drawn as zero; nothing is computed but division.
 *
 * The day row below is the production project's real `tradier_tape_days` row
 * for 2026-12-30, read on 2026-12-31 (metadata only).
 */
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bytesPerPrint, capUse, fmtBytes, readListing, readTapeHealth, type TapeHealth } from '@/lib/tape'

const DAY = { tradeDate: '2026-12-30', batches: 146, prints: 267432, payloadBytes: 5368210, rawBytes: 58082255, firstTradeAt: '2026-12-30T20:28:44.705Z', lastTradeAt: '2026-12-30T21:56:53.057Z' }
const TAPE: TapeHealth = {
  state: 'RECORDING', reason: 'Recording Tradier prints that pass the adapter seam.', source: 'tradier', datasetId: 'TRADIER_STREAM', mode: 'PRIVATE_RESEARCH',
  store: 'supabase', format: 'tape-ndjson-gzip/1', recorded: { batches: 3, prints: 900 }, stored: { batches: 146, prints: 267432, payloadBytes: 5368210 },
  capBytes: 150_000_000, bytesPerPrint: 20.1, buffered: 12, held: 0, refusedRights: 0, refusedCap: 0, dropped: 0, writeFailures: 0,
  lastWriteAt: '2026-12-30T21:57:00.000Z', lastError: null,
}

describe('reading', () => {
  test('the tape block: absent, null and present are three different answers', () => {
    expect(readTapeHealth({ status: 'ok' })).toEqual({ kind: 'not-published' })
    expect(readTapeHealth({ tape: null })).toEqual({ kind: 'not-started' })
    expect(readTapeHealth({ tape: TAPE })).toEqual({ kind: 'ok', tape: TAPE })
    expect(readTapeHealth(null)).toEqual({ kind: 'not-published' })
  })

  test('cap use is measured only when both the cap and the stored size were published', () => {
    expect(capUse(TAPE)).toEqual({ kind: 'measured', usedBytes: 5368210, capBytes: 150_000_000, fraction: 5368210 / 150_000_000 })
    expect(capUse({ ...TAPE, stored: null })).toEqual({ kind: 'unmeasured', why: 'the stored tape size has not been read' })
    expect(capUse({ ...TAPE, capBytes: null }).kind).toBe('unmeasured')
    expect(capUse({ ...TAPE, capBytes: 0 }).kind).toBe('unmeasured')
    expect(capUse({ ...TAPE, stored: { batches: 0, prints: 0, payloadBytes: Number.NaN } }).kind).toBe('unmeasured')
    expect(capUse({ ...TAPE, stored: { batches: 0, prints: 0, payloadBytes: 0 } })).toMatchObject({ kind: 'measured', usedBytes: 0 })
  })

  test('a listing reads OK, a stated unavailability, a refusal, a session refusal and anything else as unreachable', () => {
    expect(readListing(200, { status: 'OK', store: 'supabase', days: [DAY] }, 'days')).toEqual({ kind: 'ok', store: 'supabase', items: [DAY] })
    expect(readListing(503, { status: 'UNAVAILABLE', reason: 'No tape store' }, 'days')).toEqual({ kind: 'unavailable', reason: 'No tape store' })
    expect(readListing(502, { status: 'UNAVAILABLE', reason: 'did not answer' }, 'days').kind).toBe('unavailable')
    expect(readListing(400, { status: 'REFUSED', reasons: ['date: bad'] }, 'batches')).toEqual({ kind: 'refused', reason: 'date: bad' })
    expect(readListing(401, {}, 'days')).toEqual({ kind: 'unauthorized' })
    expect(readListing(200, { status: 'OK' }, 'days')).toEqual({ kind: 'unreachable' })
    expect(readListing(200, { status: 'OK', days: [] }, 'batches')).toEqual({ kind: 'unreachable' })
    expect(readListing(500, null, 'days')).toEqual({ kind: 'unreachable' })
  })

  test('bytes and bytes per print', () => {
    expect(fmtBytes(512)).toBe('512 B')
    expect(fmtBytes(5368210)).toBe('5.1 MiB')
    expect(fmtBytes(150_000_000)).toBe('143.1 MiB')
    expect(bytesPerPrint(DAY)).toBeCloseTo(20.07, 2)
    expect(bytesPerPrint({ payloadBytes: 10, prints: 0 })).toBeNull()
  })
})

let calls: string[] = []
function mockApi(routes: Record<string, { status: number; body: unknown } | 'throw'>) {
  calls = []
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async (path: string) => {
      calls.push(path)
      const r = routes[path]
      if (r === undefined || r === 'throw') throw new Error('network')
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body }
    }),
  }))
}
beforeEach(() => { vi.resetModules() })
afterEach(() => vi.doUnmock('@/lib/apiFetch'))

async function view() {
  const { TapeView } = await import('@/components/tape/TapeView')
  render(<TapeView />)
}

describe('page', () => {
  test('recorder state, stored bytes against the cap, and one row per stored day', async () => {
    mockApi({
      '/api/health': { status: 200, body: { tape: TAPE } },
      '/api/tape/days': { status: 200, body: { status: 'OK', store: 'supabase', days: [DAY] } },
      '/api/tape/days/2026-12-30/batches': { status: 200, body: { status: 'OK', store: 'supabase', tradeDate: '2026-12-30', batches: [
        { tradeDate: '2026-12-30', firstTradeAt: DAY.firstTradeAt, lastTradeAt: '2026-12-30T20:29:44.705Z', printCount: 1800, rawBytes: 400000, payloadBytes: 36000, sha256: 'a'.repeat(64), format: 'tape-ndjson-gzip/1' },
      ] } },
    })
    await view()
    await waitFor(() => expect(screen.getByTestId('tape-days')).toBeTruthy())
    expect(screen.getByTestId('recorder-state').textContent).toBe('RECORDING')
    expect(screen.getByTestId('cap-use').textContent).toBe('STORED 5.1 MiB of 143.1 MiB cap · 3.6% used')
    expect(screen.getByRole('meter', { name: 'Stored tape against its cap' })).toBeTruthy()
    const row = screen.getByTestId('tape-day').textContent!
    expect(row).toMatch(/2026-12-30/)
    expect(row).toMatch(/267,432/)
    expect(row).toMatch(/15:28:44 ET/)
    fireEvent.click(screen.getByRole('button', { name: 'Batches for 2026-12-30' }))
    await waitFor(() => expect(screen.getByTestId('tape-batches')).toBeTruthy())
    expect(screen.getByTestId('tape-batch').textContent).toMatch(/1,800/)
    expect(calls).toContain('/api/tape/days/2026-12-30/batches')
  })

  test('a stored size not read is said, not drawn as zero', async () => {
    mockApi({
      '/api/health': { status: 200, body: { tape: { ...TAPE, state: 'REFUSED_USAGE_UNKNOWN', stored: null } } },
      '/api/tape/days': { status: 200, body: { status: 'OK', store: 'supabase', days: [] } },
    })
    await view()
    await waitFor(() => expect(screen.getByTestId('tape-no-days')).toBeTruthy())
    expect(screen.getByTestId('cap-use').textContent).toBe('Cap use not measured: the stored tape size has not been read')
    expect(screen.queryByRole('meter')).toBeNull()
    expect(document.body.textContent).toMatch(/stored: not read/)
  })

  test('each unanswered question is named: no recorder, no store, no session, no backend', async () => {
    mockApi({
      '/api/health': { status: 200, body: { tape: null } },
      '/api/tape/days': { status: 503, body: { status: 'UNAVAILABLE', reason: 'No tape store: the recorder has not started' } },
    })
    await view()
    await waitFor(() => expect(screen.getByTestId('tape-unavailable')).toBeTruthy())
    expect(screen.getByTestId('recorder-not-started')).toBeTruthy()
    expect(screen.getByTestId('tape-unavailable').textContent).toMatch(/No tape store/)
    expect(screen.queryByTestId('tape-no-days')).toBeNull()
  })

  test('a refused session and a silent backend are not "no tape"', async () => {
    mockApi({ '/api/health': 'throw', '/api/tape/days': { status: 401, body: {} } })
    await view()
    await waitFor(() => expect(screen.getByTestId('tape-unauthorized')).toBeTruthy())
    expect(screen.getByTestId('recorder-unreachable')).toBeTruthy()
    expect(screen.queryByTestId('tape-no-days')).toBeNull()
  })

  test('an older backend with no tape block is said so', async () => {
    mockApi({ '/api/health': { status: 200, body: { status: 'ok' } }, '/api/tape/days': 'throw' })
    await view()
    await waitFor(() => expect(screen.getByTestId('tape-unreachable')).toBeTruthy())
    expect(screen.getByTestId('recorder-not-published')).toBeTruthy()
  })
})

test('the page is gated by the middleware and listed in the nav', () => {
  const mw = readFileSync(join(__dirname, '..', 'middleware.ts'), 'utf8')
  expect(mw).toMatch(/'\/tape\/:path\*'/)
  const nav = readFileSync(join(__dirname, '..', 'lib', 'nav.ts'), 'utf8')
  expect(nav).toMatch(/href: '\/tape'/)
})

test('the backend publishes every TapeHealth field the page declares', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'backend', 'src', 'persistence', 'tape.ts'), 'utf8')
  const block = /export interface TapeStatus \{([\s\S]*?)\n\}/.exec(src)![1]!
  const backend = new Set(Array.from(block.matchAll(/^  (\w+):/gm), (m) => m[1]))
  for (const k of Object.keys(TAPE)) expect(backend.has(k), k).toBe(true)
  const days = /export interface TapeDay \{([\s\S]*?)\n\}/.exec(src)![1]!
  for (const k of Object.keys(DAY)) expect(days.includes(`${k}:`), k).toBe(true)
})
