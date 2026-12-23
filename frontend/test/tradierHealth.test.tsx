/**
 * The Tradier fields on `/api/health` — entitlement, universe, coverage, the
 * validator and the recorder's hold count — rendered read-only on Settings,
 * and a banner on /flow while the validator holds Tradier signals out of the
 * record. Nothing is computed: each value is the backend's, and a field the
 * backend did not send is "not published", never a zero or a guess.
 */
import { expect, test, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { readTradierHealth, tradierHeld, failingChecks } from '@/lib/tradierHealth'

const check = (name: string, pass: boolean) => ({ name, pass, observed: pass ? 'ok' : '42.0%', required: '>= 80.0%' })

/** Shaped like `getIngestionStatus()` and `getSignalHistoryStatus()` on a live Tradier boot. */
function liveBody(over: { recording?: string; state?: string; held?: Record<string, number> | undefined; checks?: unknown[] } = {}) {
  return {
    ingestion: {
      sources: { tradier: 'connected' }, sourceErrors: {}, sourceNotes: {},
      entitlement: { tradier: { source: 'tradier', state: 'entitled', detail: 'HTTP 200', checkedAt: '2026-12-18T14:31:00.000Z' } },
      tradierUniverse: {
        rule: { expirationsPerUnderlying: 2, strikeBand: 0.05, maxPerUnderlying: 100 },
        builtAt: Date.parse('2026-12-18T14:30:00.000Z'), contracts: 940,
        perUnderlying: { SPY: 100, QQQ: 100 }, failures: { MSTR: 'no chain' }, unreadableRows: 3,
      },
      tradierLive: {
        state: over.state ?? 'FAILING', recording: over.recording ?? 'HELD', printsSeen: 500,
        checks: over.checks ?? [check('universe', true), check('quoted', false), check('timely', true)],
        universe: { contracts: 940, problems: [] }, basis: 'Judged on the last 500 prints.',
      },
      tradierCoverage: { rule: {}, problems: [], statement: 'Observes only SPY, QQQ; ...' },
      printActivity: { tradier: { accepted: 1234, lastAcceptedAt: '2026-12-18T14:35:00.000Z' } },
    },
    history: { recorder: { heldBySource: 'held' in over ? over.held : { tradier: 77 } } },
  }
}

// ── the parser ─────────────────────────────────────────────────────────────

test('every published field passes through unchanged', () => {
  const t = readTradierHealth(liveBody())
  expect(t.state).toBe('connected')
  expect(t.entitlement).toEqual({ state: 'entitled', detail: 'HTTP 200', checkedAt: '2026-12-18T14:31:00.000Z' })
  expect(t.universe?.contracts).toBe(940)
  expect(t.universe?.perUnderlying).toEqual({ SPY: 100, QQQ: 100 })
  expect(t.universe?.failures).toEqual({ MSTR: 'no chain' })
  expect(t.universe?.unreadableRows).toBe(3)
  expect(t.universe?.rule).toEqual({ expirationsPerUnderlying: 2, strikeBand: 0.05, maxPerUnderlying: 100 })
  expect(t.coverage?.statement).toBe('Observes only SPY, QQQ; ...')
  expect(t.validation?.state).toBe('FAILING')
  expect(t.validation?.recording).toBe('HELD')
  expect(t.validation?.printsSeen).toBe(500)
  expect(t.validation?.basis).toBe('Judged on the last 500 prints.')
  expect(failingChecks(t.validation!).map((c) => c.name)).toEqual(['quoted'])
  expect(t.activity).toEqual({ accepted: 1234, lastAcceptedAt: '2026-12-18T14:35:00.000Z' })
  expect(t.heldSignals).toBe(77)
})

test('an absent field is null, never a default', () => {
  const t = readTradierHealth({ ingestion: { sources: {} } })
  expect(t).toEqual({ state: null, entitlement: null, universe: null, coverage: null, validation: null, activity: null, heldSignals: null })
  expect(readTradierHealth(null).validation).toBeNull()
  expect(readTradierHealth('nonsense').state).toBeNull()
})

test('an unreadable verdict is not published, not read as admitted or held', () => {
  for (const recording of ['held', 'ADMIT', 1]) {
    expect(readTradierHealth(liveBody({ recording: recording as any })).validation).toBeNull()
  }
  const missing = liveBody()
  delete (missing.ingestion.tradierLive as any).recording
  expect(readTradierHealth(missing).validation).toBeNull()
  expect(readTradierHealth(liveBody({ state: 'GOOD' })).validation).toBeNull()
})

test('a check of the wrong shape is dropped, not passed', () => {
  const t = readTradierHealth(liveBody({ checks: [check('quoted', false), { name: 'x', pass: 'no' }, null, 'bad'] }))
  expect(t.validation?.checks.map((c) => c.name)).toEqual(['quoted'])
})

test('held count: a published map without a Tradier key is a real zero; no map is unpublished', () => {
  expect(readTradierHealth(liveBody({ held: {} })).heldSignals).toBe(0)
  expect(readTradierHealth(liveBody({ held: undefined })).heldSignals).toBeNull()
  expect(readTradierHealth(liveBody({ held: { tradier: Number.NaN } as any })).heldSignals).toBe(0)
})

test('non-finite numbers are not published', () => {
  const b = liveBody()
  ;(b.ingestion.tradierUniverse as any).contracts = Infinity
  ;(b.ingestion.tradierLive as any).printsSeen = '500'
  const t = readTradierHealth(b)
  expect(t.universe?.contracts).toBeNull()
  expect(t.validation?.printsSeen).toBeNull()
})

test('held means held and started: NOT_STARTED with nothing held is not a hold', () => {
  expect(tradierHeld(readTradierHealth(liveBody()))).toBe(true)
  expect(tradierHeld(readTradierHealth(liveBody({ state: 'AWAITING_DATA' })))).toBe(true)
  expect(tradierHeld(readTradierHealth(liveBody({ state: 'NOT_STARTED', held: { tradier: 0 } })))).toBe(false)
  expect(tradierHeld(readTradierHealth(liveBody({ state: 'NOT_STARTED', held: undefined })))).toBe(false)
  expect(tradierHeld(readTradierHealth(liveBody({ state: 'NOT_STARTED', held: { tradier: 2 } })))).toBe(true)
  expect(tradierHeld(readTradierHealth(liveBody({ state: 'VALIDATED', recording: 'ADMITTED' })))).toBe(false)
  expect(tradierHeld(readTradierHealth({}))).toBe(false)
})

// ── Settings ───────────────────────────────────────────────────────────────

function mockApi(health: unknown, ok = true) {
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async () => (ok ? { ok: true, status: 200, json: async () => health } : Promise.reject(new Error('down')))),
  }))
}
beforeEach(() => vi.resetModules())
afterEach(() => vi.clearAllMocks())

test('Settings renders the Tradier panel from the backend fields', async () => {
  mockApi(liveBody())
  const Page = (await import('@/app/settings/page')).default
  render(<Page />)
  await waitFor(() => expect(screen.getByTestId('tradier-panel')).toBeTruthy())
  expect(screen.getByTestId('tradier-entitlement').textContent).toBe('entitled')
  expect(screen.getByTestId('tradier-recording').textContent).toMatch(/HELD out of the record/)
  expect(screen.getByTestId('tradier-validation').textContent).toBe('FAILING')
  expect(screen.getByTestId('tradier-failing').textContent).toMatch(/quoted: observed 42\.0%, required >= 80\.0%/)
  expect(screen.getByTestId('tradier-failing').textContent).not.toMatch(/timely/)
  expect(screen.getByTestId('tradier-held-count').textContent).toMatch(/77/)
  expect(screen.getByTestId('tradier-universe').textContent).toBe('940 contracts')
  expect(screen.getByTestId('tradier-coverage').textContent).toBe('Observes only SPY, QQQ; ...')
  expect(screen.getByTestId('tradier-activity').textContent).toMatch(/1,234 accepted · last Dec 18, 09:35 ET/)
  const panel = screen.getByTestId('tradier-panel').textContent ?? ''
  expect(panel).toMatch(/SPY 100 · QQQ 100/)
  expect(panel).toMatch(/MSTR: no chain/)
  expect(panel).toMatch(/3 chain rows unreadable/)
})

test('a validated feed reads ADMITTED and lists no failing checks', async () => {
  mockApi(liveBody({ state: 'VALIDATED', recording: 'ADMITTED', checks: [check('quoted', true)] }))
  const Page = (await import('@/app/settings/page')).default
  render(<Page />)
  await waitFor(() => expect(screen.getByTestId('tradier-panel')).toBeTruthy())
  expect(screen.getByTestId('tradier-recording').textContent).toMatch(/ADMITTED to the record/)
  expect(screen.queryByTestId('tradier-failing')).toBeNull()
})

test('each missing field has its own empty state on Settings', async () => {
  mockApi({ ingestion: { sources: { tradier: 'disabled' }, sourceErrors: {}, sourceNotes: {} } })
  const Page = (await import('@/app/settings/page')).default
  render(<Page />)
  await waitFor(() => expect(screen.getByTestId('tradier-panel')).toBeTruthy())
  const panel = screen.getByTestId('tradier-panel').textContent ?? ''
  expect(panel).toMatch(/no probe result published/)
  expect(panel).toMatch(/validator state not published by this backend/)
  expect(panel).toMatch(/no universe built yet/)
  expect(panel).toMatch(/coverage not published by this backend/)
  expect(panel).toMatch(/no Tradier print has passed the seam/)
  expect(panel).not.toMatch(/\b0 contracts|\b0 accepted/)
})

// ── /flow banner ───────────────────────────────────────────────────────────

test('the /flow banner shows while held, with the state and failing checks', async () => {
  const { TradierHeldBanner } = await import('@/components/flow/TradierHeldBanner')
  render(<TradierHeldBanner initial={liveBody()} />)
  const b = screen.getByTestId('tradier-held-banner').textContent ?? ''
  expect(b).toMatch(/TRADIER HELD · FAILING · failing: quoted/)
  expect(b).toMatch(/77 signals held/)
})

test('awaiting data says so, with the prints judged', async () => {
  const { TradierHeldBanner } = await import('@/components/flow/TradierHeldBanner')
  render(<TradierHeldBanner initial={liveBody({ state: 'AWAITING_DATA', checks: [] })} />)
  expect(screen.getByTestId('tradier-held-banner').textContent).toMatch(/AWAITING_DATA · awaiting data \(500 prints judged\)/)
})

test('no banner when admitted, not started, or unpublished', async () => {
  const { TradierHeldBanner } = await import('@/components/flow/TradierHeldBanner')
  for (const body of [liveBody({ state: 'VALIDATED', recording: 'ADMITTED' }), liveBody({ state: 'NOT_STARTED', held: {} }), {}]) {
    const { unmount } = render(<TradierHeldBanner initial={body} />)
    expect(screen.queryByTestId('tradier-held-banner')).toBeNull()
    unmount()
  }
})

test('the banner polls /api/health and renders nothing when it is unreachable', async () => {
  mockApi(liveBody())
  let { TradierHeldBanner } = await import('@/components/flow/TradierHeldBanner')
  const { unmount } = render(<TradierHeldBanner />)
  await waitFor(() => expect(screen.getByTestId('tradier-held-banner')).toBeTruthy())
  unmount()
  vi.resetModules()
  mockApi(null, false)
  ;({ TradierHeldBanner } = await import('@/components/flow/TradierHeldBanner'))
  render(<TradierHeldBanner />)
  await new Promise((r) => setTimeout(r, 20))
  expect(screen.queryByTestId('tradier-held-banner')).toBeNull()
})

test('/flow mounts the banner', () => {
  const src = readFileSync(resolve(__dirname, '../app/flow/page.tsx'), 'utf8')
  expect(src).toMatch(/<TradierHeldBanner \/>/)
})

// ── the wire contract ──────────────────────────────────────────────────────

test('the backend publishes every field this reader reads, under these names', () => {
  const be = (p: string) => readFileSync(resolve(__dirname, '../../backend/src', p), 'utf8')
  const index = be('ingestion/index.ts')
  for (const k of ['entitlement: getEntitlement()', 'tradierUniverse: tradierUniverseReport', 'tradierLive: tradierValidator.report()', 'tradierCoverage: {', 'statement: coverageStatement(']) {
    expect(index, k).toContain(k)
  }
  const stream = be('ingestion/tradierStream.ts')
  expect(stream).toContain("export type ValidationState = 'NOT_STARTED' | 'AWAITING_DATA' | 'VALIDATED' | 'FAILING'")
  expect(stream).toContain("recording: 'ADMITTED' | 'HELD'")
  for (const k of ['printsSeen: number', 'checks: ValidationCheck[]', 'perUnderlying: Record<string, number>', 'failures: Record<string, string>', 'unreadableRows: number', 'builtAt: number', 'contracts: number']) {
    expect(stream, k).toContain(k)
  }
  expect(be('persistence/recorder.ts')).toContain('heldBySource: Record<string, number>')
})
