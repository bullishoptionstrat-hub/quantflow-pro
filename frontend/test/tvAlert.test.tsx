/**
 * TradingView alert -> trade ticket. The rule under test is the replay idea's:
 * tighten-only. An alert may fill fields the trader could have typed, only where
 * the ticket is empty, and nothing it fills can pass a gate the trader has not
 * passed. The generated-ticket block holds that over a few hundred tickets; the
 * rest pin the link's refusals, the record's origin and the page.
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import {
  ANSWERED_GATES, MODELS, SESSION_PROFILES, evaluateTicket, ticketRecord, visibleGates,
  type Answer, type AnsweredGateId, type ModelId, type SessionProfileId, type TicketInput,
} from '@/lib/tradeTicket'
import { specFor } from '@/lib/contractSpecs'
import { withIdeaPrefill } from '@/lib/replayIdea'
import {
  isTvPrefill, parseTvLink, prefillFromAlert, tvLinkQuery, tvPrefill, tvPrefillNote,
  type TvAlert, type TvPrefill,
} from '@/lib/tvAlert'
import { ticketSummary } from '@/lib/ticketSummary'
import type { MarketSession } from '@/lib/marketSession'
import TicketPage from '@/app/ticket/page'
import TvAlertsPanel from '@/components/ticket/TvAlertsPanel'

const API = vi.hoisted(() => ({ body: null as unknown, status: 200 }))
vi.mock('@/lib/apiFetch', () => ({
  API_TIMEOUT_MS: 60_000,
  apiFetch: async (path: string) => {
    if (path.startsWith('/api/webhooks/tradingview/alerts')) return new Response(JSON.stringify(API.body), { status: API.status })
    return new Response('{}', { status: 503 })
  },
}))
const CLOCK = vi.hoisted(() => ({
  session: {
    state: 'OPEN', date: '2026-12-08', nowMinutesEt: 600, openMinutesEt: 570, closeMinutesEt: 960,
    basis: 'test', source: 'test', readAt: '2026-11-06', coverage: { from: '2026-01-01', to: '2027-12-31' },
  } as unknown,
}))
vi.mock('@/lib/marketSession', async (orig) => ({
  ...(await orig<typeof import('@/lib/marketSession')>()),
  useMarketSession: () => ({ panel: { status: 'ok', data: CLOCK.session as MarketSession }, sources: { status: 'loading' } }),
}))


const HASH = 'c'.repeat(63) + 'd'
const ADAPTER = 'tradingview-alert/1'
const AT = Date.UTC(2026, 11, 8, 14, 31)

function alert(o: Partial<TvAlert> = {}): TvAlert {
  return {
    id: HASH, adapterVersion: ADAPTER, receivedAt: new Date(AT).toISOString(), rawSymbol: 'AMEX:SPY', symbol: 'SPY',
    side: 'LONG', entry: 590, stop: 589, target: 593, setup: null, alertId: null, alertTime: null, ...o,
  }
}
const prefill = (o: Partial<TvAlert> = {}): TvPrefill => {
  const p = prefillFromAlert(alert(o))
  if ('reason' in p) throw new Error(p.reason)
  return p
}

describe('which alerts can open a ticket', () => {
  test('a well-formed alert links, its setup ID is the alert hash, and it is marked as an alert', () => {
    const p = prefill()
    expect(p).toMatchObject({ ideaId: HASH, side: 'LONG', symbol: 'SPY', entry: 590, stop: 589, target: 593, receivedAt: AT, setupMethodVersion: ADAPTER })
    expect(isTvPrefill(p)).toBe(true)
  })
  test.each([
    ['not a content hash', { id: 'tv-1' }, /content-hash/],
    ['no adapter version', { adapterVersion: 'v1' }, /adapter version/],
    ['no receipt time', { receivedAt: 'yesterday' }, /receipt time/],
    ['no direction', { side: 'BUY' }, /direction/],
    ['a non-finite target', { target: Infinity }, /missing/],
    ['LONG with the stop above entry', { stop: 591 }, /stop < entry < target/],
    ['SHORT prices reversed', { side: 'SHORT' }, /target < entry < stop/],
    ['an unreadable symbol', { symbol: 'spy qqq' }, /symbol/],
  ])('%s is refused', (_n, o, re) => {
    const r = prefillFromAlert(alert(o as Partial<TvAlert>))
    expect('reason' in r && r.reason).toMatch(re)
  })
  test('a non-preset or empty symbol links with no instrument, and the note says to choose one', () => {
    const iwm = prefill({ symbol: 'IWM' })
    expect(iwm.symbol).toBe('')
    expect(tvPrefillNote(iwm)).toMatch(/IWM is not a preset, so choose the instrument/)
    const none = prefill({ symbol: '' })
    expect(none.symbol).toBe('')
    expect(tvPrefillNote(none)).toMatch(/no readable symbol/)
  })
  test('the note says the prices are the alert\'s and answer no gate', () => {
    expect(tvPrefillNote(prefill())).toMatch(/not a quote this terminal checked\. No gate is answered by the alert\./)
  })
})

describe('the link survives the URL, and a tampered one is refused whole', () => {
  test('round trip', () => {
    const p = prefill()
    expect(parseTvLink(new URL(tvLinkQuery(p), 'http://x').searchParams)).toEqual(p)
  })
  test('no tv parameter: no link', () => {
    expect(parseTvLink(new URLSearchParams('idea=1'))).toBeNull()
  })
  test.each([
    ['version', 'tv', '2', /version/],
    ['stop moved past entry', 'stop', '595', /stop < entry/],
    ['entry not a number', 'entry', 'abc', /missing/],
    ['no receipt time', 'at', '', /receipt time/],
    ['no adapter', 'adapter', '', /adapter/],
    ['not a hash', 'alert', 'x', /content-hash/],
  ])('%s', (_n, key, value, re) => {
    const q = new URL(tvLinkQuery(prefill()), 'http://x').searchParams
    q.set(key, value)
    const r = parseTvLink(q)
    expect(r && 'error' in r && r.error).toMatch(re)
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
  const symbol = pick(['', 'SPY', 'QQQ', 'ES'])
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
    riskBudget: maybe(1000), costPerUnit: maybe(0.02), slippageTicks: maybe(1), minR: 2,
    clock: pick([null, { state: 'OPEN', nowMinutesEt: 600, closeMinutesEt: 960 }] as const),
    journal: pick([null, { priorAttempts: 0, stopOutsToday: 0 }, { priorAttempts: 1, stopOutsToday: 0 }, { priorAttempts: 0, stopOutsToday: 2 }]),
    plan: pick([null, { status: 'WRITTEN', date: '2026-12-08', missing: [], lossLimit: null, maxAttempts: null, windows: [], day: null }] as const),
  } as TicketInput
}

describe('tighten-only, over generated tickets', () => {
  const r = rng(20261208)
  const cases = Array.from({ length: 400 }, () => ({
    input: genTicket(r),
    p: prefill(r() < 0.5 ? {} : { side: 'SHORT', entry: 590, stop: 591, target: 587, symbol: r() < 0.5 ? 'ES' : '' }),
  }))

  test('the prefill touches only the fields a trader could type, and only where empty', () => {
    for (const { input, p } of cases) {
      const after = withIdeaPrefill(input, p)
      for (const k of ['answers', 'model', 'sessionProfile', 'alsoRequire', 'narrative', 'riskBudget', 'costPerUnit', 'slippageTicks', 'minR', 'clock', 'journal', 'plan', 'contract'] as const) {
        expect(after[k]).toEqual(input[k])
      }
      if (input.side !== null) expect(after.side).toBe(input.side)
      if (input.setupId !== '') expect(after.setupId).toBe(input.setupId)
      if (input.entry !== null) expect(after.entry).toBe(input.entry)
      if (input.stop !== null) expect(after.stop).toBe(input.stop)
      if (input.targets.length) expect(after.targets).toEqual(input.targets)
      if (input.symbol !== '') expect(after.symbol).toBe(input.symbol)
      expect(after.targets.every((t) => input.targets.includes(t) || t.kind === null)).toBe(true)
    }
  })

  test('no TRADER gate changes status, no blocker is lost, and approval still needs the trader\'s own PASS', () => {
    for (const { input, p } of cases) {
      const before = evaluateTicket(input), filled = withIdeaPrefill(input, p), after = evaluateTicket(filled)
      const trader = (res: typeof before) => Object.fromEntries(res.gates.filter((g) => g.source === 'TRADER').map((g) => [g.id, g.status]))
      const b = trader(before), a = trader(after)
      for (const [id, st] of Object.entries(b)) expect(a[id]).toBe(st)
      for (const blk of before.blockers.filter((x) => x.code !== 'REWARD_UNDER_2R')) expect(after.blockers.map((x) => x.code)).toContain(blk.code)
      if (after.state === 'APPROVED_TRADE') for (const { def, required } of visibleGates(filled)) if (required) expect(filled.answers[def.id]).toBe('PASS')
    }
  })

  test('the record carries the alert as an annotation the gates do not read, and the summary names it', () => {
    const p = prefill()
    const input = withIdeaPrefill(genTicket(rng(9)), p)
    const res = evaluateTicket(input)
    const origin = { kind: 'TRADINGVIEW_ALERT' as const, alertId: p.ideaId, adapterVersion: ADAPTER, receivedAt: AT }
    const withO = ticketRecord(input, res, 't', 'S', origin), without = ticketRecord(input, res, 't', 'S')
    expect({ ...withO, origin: null }).toEqual(without)
    expect(ticketSummary(withO)).toMatch(new RegExp(`origin: TradingView alert ${HASH} \\(${ADAPTER}, received 2026-12-08T14:31:00\\.000Z\\)`))
  })
})

// ---- pages ------------------------------------------------------------------

describe('the ticket page opened from an alert', () => {
  const setUrl = (q: string) => window.history.replaceState(null, '', q)
  afterEach(() => setUrl('/'))

  test('fills the typed fields, names the source, answers no gate, and records the origin', async () => {
    window.localStorage.clear()
    API.body = { adapterVersion: ADAPTER, enabled: true, reason: null, counts: { accepted: 0, duplicates: 0, refused: 0 }, note: '', alerts: [] }
    setUrl(tvLinkQuery(prefill()))
    render(<TicketPage />)
    await waitFor(() => expect(screen.getByTestId('idea-prefill').textContent).toMatch(/TradingView alert cccccccccccc… \(LONG, received 2026-12-08 14:31 UTC/))
    expect((screen.getByLabelText('INSTRUMENT') as HTMLSelectElement).value).toBe('SPY')
    expect((screen.getByLabelText('SETUP / IDEA ID') as HTMLInputElement).value).toBe(HASH)
    expect((screen.getByLabelText('ENTRY') as HTMLInputElement).value).toBe('590')
    expect((screen.getByLabelText('STOP / INVALIDATION') as HTMLInputElement).value).toBe('589')
    expect((screen.getByLabelText('TP1 PRICE') as HTMLInputElement).value).toBe('593')
    expect((screen.getByLabelText('TP1 LIQUIDITY') as HTMLSelectElement).value).toBe('')
    expect(screen.queryAllByRole('button', { name: /: pass$/ }).every((b) => b.getAttribute('aria-pressed') !== 'true')).toBe(true)
    expect(screen.getByTestId('ticket-state').textContent).toBe('WAIT FOR TRIGGER')
    expect(screen.getByTestId('ticket-summary').textContent).toMatch(/origin: TradingView alert/)
  })

  test('a tampered alert link fills nothing and says why', async () => {
    window.localStorage.clear()
    const q = new URL(tvLinkQuery(prefill()), 'http://x').searchParams
    q.set('stop', '600')
    setUrl(`/ticket?${q.toString()}`)
    render(<TicketPage />)
    await waitFor(() => expect(screen.getByTestId('idea-prefill').textContent).toMatch(/TradingView link refused/))
    expect((screen.getByLabelText('ENTRY') as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('ticket-summary').textContent).toMatch(/origin: typed by hand/)
  })
})

describe('the alerts panel', () => {
  test('lists alerts with a ticket link, and a refused one with its reason and no link', async () => {
    API.status = 200
    API.body = {
      adapterVersion: ADAPTER, enabled: true, reason: null, counts: { accepted: 2, duplicates: 1, refused: 0 }, note: 'Process memory only.',
      alerts: [alert(), alert({ id: 'e'.repeat(64), stop: 600 })],
    }
    render(<TvAlertsPanel />)
    await waitFor(() => expect(screen.getAllByTestId('tv-alert')).toHaveLength(2))
    const links = screen.getAllByTestId('tv-ticket-link')
    expect(links).toHaveLength(1)
    expect(links[0]!.getAttribute('href')).toBe(tvLinkQuery(prefill()))
    expect(screen.getByTestId('tv-alerts').textContent).toMatch(/stop < entry < target/)
    expect(screen.getByTestId('tv-alerts').textContent).toMatch(/Accepted 2, duplicates 1, refused 0/)
  })
  test('says the webhook is off, with the backend\'s reason', async () => {
    API.status = 200
    API.body = { adapterVersion: ADAPTER, enabled: false, reason: 'TRADINGVIEW_WEBHOOK_SECRET is not set, so the TradingView webhook is off.', counts: { accepted: 0, duplicates: 0, refused: 0 }, note: '', alerts: [] }
    render(<TvAlertsPanel />)
    await waitFor(() => expect(screen.getByTestId('tv-alerts').textContent).toMatch(/TRADINGVIEW_WEBHOOK_SECRET is not set/))
  })
  test('a refused session is not an empty inbox', async () => {
    API.status = 401
    API.body = { error: 'Unauthorized' }
    render(<TvAlertsPanel />)
    await waitFor(() => expect(screen.getByTestId('tv-alerts').textContent).toMatch(/refused this session/))
  })
})

test('tvPrefill reuses the replay geometry rule', () => {
  expect('reason' in tvPrefill({ id: HASH, adapterVersion: ADAPTER, receivedAt: AT, symbol: 'SPY', side: 'SHORT', entry: 590, stop: 589, target: 593 })).toBe(true)
})
