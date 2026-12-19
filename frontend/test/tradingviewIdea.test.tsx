/**
 * TradingView alert -> trade ticket.
 *
 * Same rule as a replay idea: tighten-only. An alert may fill fields the
 * trader could have typed, only where empty and only with values it sent, and
 * nothing it fills can pass a gate the trader has not passed. The generated
 * block holds that over a few hundred random tickets.
 */
import { describe, expect, test, vi, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  ANSWERED_GATES, MODELS, SESSION_PROFILES, evaluateTicket, ticketRecord, visibleGates,
  type Answer, type AnsweredGateId, type ModelId, type SessionProfileId, type TicketInput, type TicketOrigin,
} from '@/lib/tradeTicket'
import { specFor } from '@/lib/contractSpecs'
import { ticketSummary } from '@/lib/ticketSummary'
import {
  readRecent, readTvIdea, tvGeometryProblem, tvPrefill, tvPrefillNote, withTvPrefill,
  type TvIdeaWire, type TvPrefill,
} from '@/lib/tradingviewIdea'
import type { MarketSession } from '@/lib/marketSession'

const CLOCK = vi.hoisted(() => ({
  session: {
    state: 'OPEN', date: '2026-11-09', nowMinutesEt: 600, openMinutesEt: 570, closeMinutesEt: 960,
    basis: 'test', source: 'test', readAt: '2026-11-06', coverage: { from: '2026-01-01', to: '2027-12-31' },
  } as unknown,
}))
vi.mock('@/lib/marketSession', async (orig) => ({
  ...(await orig<typeof import('@/lib/marketSession')>()),
  useMarketSession: () => ({ panel: { status: 'ok', data: CLOCK.session as MarketSession }, sources: { status: 'loading' } }),
}))
const API = vi.hoisted(() => ({ recent: { status: 200, body: {} as unknown } }))
vi.mock('@/lib/apiFetch', () => ({
  apiFetch: vi.fn(async (path: string) => {
    if (path === '/api/webhook/tradingview/recent') return { ok: API.recent.status < 400, status: API.recent.status, json: async () => API.recent.body }
    return { ok: false, status: 503, json: async () => ({}) }
  }),
}))

const HASH = 'c'.repeat(63) + 'd'

function wire(o: Partial<TvIdeaWire> = {}): TvIdeaWire {
  return {
    adapter: 'tradingview/v1', source: 'TRADINGVIEW_WEBHOOK', contentHash: HASH, alertId: 'fire-1',
    symbol: 'SPY', rawTicker: 'AMEX:SPY', side: 'LONG', entry: 590, stop: 589, targets: [593, 595],
    timeframe: '5', barTime: 1767624000000, message: null, receivedAt: 1767624060000, ...o,
  }
}
const prefill = (o: Partial<TvIdeaWire> = {}): TvPrefill => {
  const p = tvPrefill(wire(o))
  if ('reason' in p) throw new Error(p.reason)
  return p
}

describe('reading the list', () => {
  test('a well-formed idea is read; a malformed one is dropped and counted', () => {
    expect(readTvIdea(wire())).toEqual(wire())
    for (const bad of [
      { adapter: 'tradingview/v2' }, { contentHash: 'x' }, { side: 'FLAT' }, { entry: 0 }, { entry: Infinity }, { stop: 'NaN' },
      { targets: [593, -1] }, { targets: null }, { alertId: 5 }, { receivedAt: null }, { barTime: 'today' }, { source: 'OTHER' },
    ]) expect(readTvIdea({ ...wire(), ...bad })).toBeNull()
    expect(readRecent({ ideas: [wire(), { ...wire(), side: 'FLAT' }, 'x'] })).toEqual({ ideas: [wire()], dropped: 2 })
    expect(readRecent(null)).toEqual({ ideas: [], dropped: 0 })
    expect(readRecent({ ideas: 'no' })).toEqual({ ideas: [], dropped: 0 })
  })
})

describe('the prefill', () => {
  test('carries what was sent, the first target only, and a TV- setup ID from the content hash', () => {
    expect(prefill()).toMatchObject({ setupId: `TV-${HASH.slice(0, 16)}`, symbol: 'SPY', side: 'LONG', entry: 590, stop: 589, target: 593, moreTargets: [595] })
    expect(tvPrefillNote(prefill())).toMatch(/Further targets 595 were not filled/)
    expect(tvPrefillNote(prefill())).toMatch(/not an order and answers no gate/)
  })
  test('absent prices stay absent, and the note names them', () => {
    const p = prefill({ entry: null, stop: null, targets: [] })
    expect([p.entry, p.stop, p.target]).toEqual([null, null, null])
    expect(tvPrefillNote(p)).toMatch(/sent no entry, stop, target/)
  })
  test('a symbol that is not a preset fills no instrument', () => {
    const p = prefill({ symbol: 'IWM', rawTicker: 'AMEX:IWM' })
    expect(p.symbol).toBe('')
    expect(tvPrefillNote(p)).toMatch(/AMEX:IWM is not a preset/)
  })
  test.each([
    ['stop above a LONG entry', { stop: 591 }, /stop < entry < target/],
    ['target below a LONG entry', { targets: [588] }, /stop < entry < target/],
    ['no target, stop above entry', { targets: [], stop: 591 }, /stop on the far side/],
    ['no stop, target below entry', { stop: null, targets: [588] }, /target beyond its entry/],
    ['no entry, target below stop', { entry: null, targets: [588] }, /target beyond its stop/],
    ['SHORT with LONG geometry', { side: 'SHORT' }, /target < entry < stop/],
  ])('%s is refused', (_n, o, re) => {
    const r = tvPrefill(wire(o as Partial<TvIdeaWire>))
    expect('reason' in r && r.reason).toMatch(re)
  })
  test('geometry with one price checks nothing it cannot', () => {
    expect(tvGeometryProblem('LONG', 590, null, null)).toBeNull()
    expect(tvGeometryProblem('SHORT', null, 591, 587)).toBeNull()
  })
})

// ---- generated tickets ------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}

function genTicket(r: () => number): TicketInput {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
  const maybe = <T,>(v: T): T | null => (r() < 0.5 ? v : null)
  const symbol = pick(['', 'SPY', 'QQQ', 'ES', 'MES'])
  const spec = symbol === '' ? null : (() => { const s = specFor(symbol)!; return { tickSize: s.tickSize, tickValue: s.tickValue, unit: s.unit, micro: s.micro } })()
  const answers: Partial<Record<AnsweredGateId, Answer>> = {}
  for (const g of ANSWERED_GATES) {
    const x = r()
    if (x < 0.45) answers[g.id] = 'PASS'
    else if (x < 0.6) answers[g.id] = 'FAIL'
  }
  const text = () => (r() < 0.7 ? 'x' : '')
  return {
    symbol, spec, contract: symbol === 'ES' ? 'ESZ6' : '',
    side: pick([null, 'LONG', 'SHORT'] as const),
    setupId: pick(['', '', 'MY-ID']),
    model: pick([null, ...Object.keys(MODELS)] as (ModelId | null)[]),
    sessionProfile: pick([null, ...Object.keys(SESSION_PROFILES)] as (SessionProfileId | null)[]),
    alsoRequire: { candle23: r() < 0.2, cisd: r() < 0.2 },
    answers,
    narrative: { htfContext: text(), poi: text(), liquidityEvent: text(), invalidation: text(), cancelCondition: text(), managementPlan: text(), screenshot: text() },
    entry: maybe(590 + Math.round(r() * 4)), stop: maybe(586 + Math.round(r() * 2)),
    targets: r() < 0.5 ? [] : [{ price: 600, kind: pick([null, 'INTERNAL', 'EXTERNAL'] as const) }],
    riskBudget: maybe(1000), costPerUnit: maybe(0.02), slippageTicks: maybe(1), minR: pick([2, 3]),
    clock: pick([null, { state: 'OPEN', nowMinutesEt: 600, closeMinutesEt: 960 }] as const),
    journal: pick([null, { priorAttempts: 0, stopOutsToday: 0 }, { priorAttempts: 1, stopOutsToday: 0 }, { priorAttempts: 0, stopOutsToday: 2 }]),
    plan: pick([null, { status: 'WRITTEN', date: '2026-11-09', missing: [], lossLimit: null, maxAttempts: null, windows: [], day: null }] as const),
  } as TicketInput
}

function genPrefill(r: () => number): TvPrefill {
  const sym = ['SPY', 'QQQ', 'ES', 'IWM'][Math.floor(r() * 4)]
  const long = r() < 0.5
  const have = () => r() < 0.7
  const entry = have() ? 590 : null
  const stop = have() ? (long ? 589 : 591) : null
  const targets = have() ? (long ? [593, 597] : [587]) : []
  return prefill({ symbol: sym, rawTicker: sym, side: long ? 'LONG' : 'SHORT', entry, stop, targets })
}

describe('tighten-only, over generated tickets', () => {
  const r = rng(20261219)
  const cases = Array.from({ length: 500 }, () => ({ input: genTicket(r), p: genPrefill(r) }))
  const untouched = ['answers', 'model', 'sessionProfile', 'alsoRequire', 'narrative', 'riskBudget', 'costPerUnit', 'slippageTicks', 'minR', 'clock', 'journal', 'plan', 'contract'] as const

  test('the prefill touches only the fields a trader could type, only where empty, only with what was sent', () => {
    for (const { input, p } of cases) {
      const after = withTvPrefill(input, p)
      for (const k of untouched) expect(after[k]).toEqual(input[k])
      if (input.side !== null) expect(after.side).toBe(input.side)
      if (input.setupId !== '') expect(after.setupId).toBe(input.setupId)
      if (input.entry !== null) expect(after.entry).toBe(input.entry)
      if (input.stop !== null) expect(after.stop).toBe(input.stop)
      if (input.targets.length) expect(after.targets).toEqual(input.targets)
      if (input.symbol !== '') expect(after.symbol).toBe(input.symbol)
      // What the alert did not send stays empty.
      if (input.entry === null && p.entry === null) expect(after.entry).toBeNull()
      if (input.stop === null && p.stop === null) expect(after.stop).toBeNull()
      if (!input.targets.length && p.target === null) expect(after.targets).toEqual([])
      expect(after.targets.every((t) => input.targets.includes(t) || t.kind === null)).toBe(true)
      expect(after.targets.length).toBeLessThanOrEqual(Math.max(1, input.targets.length))
    }
  })

  test('no gate goes to PASS that was not PASS, no TRADER gate changes, and no blocker is lost', () => {
    let filled = 0
    for (const { input, p } of cases) {
      const before = evaluateTicket(input), after = evaluateTicket(withTvPrefill(input, p))
      if (JSON.stringify(withTvPrefill(input, p)) !== JSON.stringify(input)) filled++
      const status = (res: typeof before, src?: string) => Object.fromEntries(res.gates.filter((g) => !src || g.source === src).map((g) => [g.id, g.status]))
      const b = status(before, 'TRADER'), a = status(after, 'TRADER')
      for (const [id, st] of Object.entries(b)) expect(a[id]).toBe(st)
      // Every gate shown before keeps its status, except reward, which is
      // computed from prices; it may change only as typing those prices would.
      const ball = status(before), aall = status(after)
      for (const [id, st] of Object.entries(ball)) if (id !== 'reward' && st !== 'PASS') expect(aall[id]).not.toBe('PASS')
      for (const blk of before.blockers.filter((x) => x.code !== 'REWARD_UNDER_2R')) {
        expect(after.blockers.map((x) => x.code)).toContain(blk.code)
      }
      if (before.state === 'BLOCKED' && before.blockers.some((x) => x.code !== 'REWARD_UNDER_2R')) expect(after.state).toBe('BLOCKED')
    }
    expect(filled).toBeGreaterThan(0)
  })

  test('the prefill is the same as typing those numbers by hand', () => {
    for (const { input, p } of cases) {
      const typed: TicketInput = {
        ...input,
        symbol: input.symbol === '' && p.symbol !== '' ? p.symbol : input.symbol,
        spec: input.symbol === '' && p.symbol !== '' ? (() => { const s = specFor(p.symbol)!; return { tickSize: s.tickSize, tickValue: s.tickValue, unit: s.unit, micro: s.micro } })() : input.spec,
        side: input.side ?? p.side,
        setupId: input.setupId || p.setupId,
        entry: input.entry ?? p.entry,
        stop: input.stop ?? p.stop,
        targets: input.targets.length ? input.targets : p.target === null ? [] : [{ price: p.target, kind: null }],
      }
      expect(evaluateTicket(withTvPrefill(input, p))).toEqual(evaluateTicket(typed))
    }
  })

  test('approval after the prefill needs every required gate the trader answers to be the trader\'s PASS', () => {
    for (const { input, p } of cases) {
      const filled = withTvPrefill(input, p)
      const res = evaluateTicket(filled)
      if (res.state !== 'APPROVED_TRADE') continue
      for (const { def, required } of visibleGates(filled)) if (required) expect(filled.answers[def.id]).toBe('PASS')
    }
  })

  test('an alert already attempted in the journal fails firstAttempt by its setup ID', () => {
    const base = withTvPrefill(genTicket(rng(11)), prefill())
    const res = evaluateTicket({ ...base, setupId: prefill().setupId, answers: { ...base.answers, firstAttempt: 'PASS' }, journal: { priorAttempts: 1, stopOutsToday: 0 } })
    const g = res.gates.find((x) => x.id === 'firstAttempt')!
    expect(g.status).toBe('FAIL')
    expect(res.state).toBe('BLOCKED')
  })

  test('the record carries the origin as an annotation, and the gates do not read it', () => {
    const p = prefill()
    const input = withTvPrefill(genTicket(rng(13)), p)
    const res = evaluateTicket(input)
    const origin: TicketOrigin = { kind: 'TRADINGVIEW_ALERT', adapter: 'tradingview/v1', contentHash: p.contentHash, alertId: p.alertId, receivedAt: p.receivedAt }
    const withO = ticketRecord(input, res, 't', 'S', origin), without = ticketRecord(input, res, 't', 'S')
    expect(withO.origin).toEqual(origin)
    expect({ ...withO, origin: null }).toEqual(without)
    expect(ticketSummary(withO)).toMatch(/origin: TradingView alert cccccccccccccccc \(fire-1\)/)
  })
})

// ---- the page ---------------------------------------------------------------

describe('the ticket page loading a received alert', () => {
  afterEach(() => { API.recent = { status: 200, body: {} } })

  test('fills the empty fields, names the source, and answers no gate', async () => {
    window.localStorage.clear()
    API.recent = { status: 200, body: { ideas: [wire(), { ...wire(), contentHash: 'e'.repeat(64), stop: 600 }] } }
    const { default: TicketPage } = await import('@/app/ticket/page')
    render(<TicketPage />)
    fireEvent.change(screen.getByLabelText('STOP / INVALIDATION'), { target: { value: '588' } })
    fireEvent.click(screen.getByRole('button', { name: 'LOAD RECEIVED ALERTS' }))
    await waitFor(() => expect(screen.getByTestId('tv-alerts')).toBeTruthy())
    // The alert with bad geometry offers no LOAD button.
    expect(screen.getAllByRole('button', { name: /^Load alert / })).toHaveLength(1)
    expect(screen.getByText(/stop < entry < target/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: `Load alert TV-${HASH.slice(0, 16)}` }))
    await waitFor(() => expect(screen.getByTestId('tv-prefill').textContent).toMatch(/answers no gate/))
    expect((screen.getByLabelText('INSTRUMENT') as HTMLSelectElement).value).toBe('SPY')
    expect((screen.getByLabelText('SETUP / IDEA ID') as HTMLInputElement).value).toBe(`TV-${HASH.slice(0, 16)}`)
    expect((screen.getByLabelText('ENTRY') as HTMLInputElement).value).toBe('590')
    // Typed by the trader before loading: kept.
    expect((screen.getByLabelText('STOP / INVALIDATION') as HTMLInputElement).value).toBe('588')
    expect((screen.getByLabelText('TP1 PRICE') as HTMLInputElement).value).toBe('593')
    expect((screen.getByLabelText('TP1 LIQUIDITY') as HTMLSelectElement).value).toBe('')
    for (const l of [/^RISK BUDGET/, /^ROUND-TRIP COST/, /^STOP SLIPPAGE/]) expect((screen.getByLabelText(l) as HTMLInputElement).value).toBe('')
    expect(screen.getByRole('button', { name: 'LONG' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryAllByRole('button', { name: /: pass$/ }).every((b) => b.getAttribute('aria-pressed') !== 'true')).toBe(true)
    expect(screen.getByTestId('ticket-state').textContent).toBe('WAIT FOR TRIGGER')
    const rec = JSON.parse((screen.getByTestId('ticket-json') as HTMLTextAreaElement).value)
    expect(rec.origin).toEqual({ kind: 'TRADINGVIEW_ALERT', adapter: 'tradingview/v1', contentHash: HASH, alertId: 'fire-1', receivedAt: 1767624060000 })
    // Retyping the setup ID drops the annotation: the record no longer is that alert.
    fireEvent.change(screen.getByLabelText('SETUP / IDEA ID'), { target: { value: 'MINE' } })
    expect(JSON.parse((screen.getByTestId('ticket-json') as HTMLTextAreaElement).value).origin).toBeNull()
  })

  test('an alert that sent no entry or target leaves those fields empty', async () => {
    window.localStorage.clear()
    API.recent = { status: 200, body: { ideas: [wire({ entry: null, targets: [] })] } }
    const { default: TicketPage } = await import('@/app/ticket/page')
    render(<TicketPage />)
    fireEvent.click(screen.getByRole('button', { name: 'LOAD RECEIVED ALERTS' }))
    fireEvent.click(await screen.findByRole('button', { name: `Load alert TV-${HASH.slice(0, 16)}` }))
    await waitFor(() => expect(screen.getByTestId('tv-prefill').textContent).toMatch(/sent no entry, target/))
    expect((screen.getByLabelText('ENTRY') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('STOP / INVALIDATION') as HTMLInputElement).value).toBe('589')
    expect((screen.getByLabelText('TP1 PRICE') as HTMLInputElement).value).toBe('')
  })

  test('a refused list says so and fills nothing', async () => {
    API.recent = { status: 401, body: { error: 'Unauthorized' } }
    const { default: TicketPage } = await import('@/app/ticket/page')
    render(<TicketPage />)
    fireEvent.click(screen.getByRole('button', { name: 'LOAD RECEIVED ALERTS' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/refused this session/))
    expect((screen.getByLabelText('SETUP / IDEA ID') as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('ticket-state').textContent).toBe('NEUTRAL — WAITING')
  })
})
