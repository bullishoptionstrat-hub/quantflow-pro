/**
 * Phase 6 journal depth: paper fills as PAPER entries that never mix with LIVE
 * ones, breakdowns by playbook / killzone / profile, the equity curve and its
 * drawdown, and the process-versus-outcome matrix — with no rate below the floor.
 */
import { describe, expect, test, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import {
  MIN_SAMPLE, accountOf, createEntry, evaluateEntry, isEntry, journalStats, priorAttempts, stopOutsOn,
  type Exit, type JournalEntry,
} from '@/lib/journal'
import { journalBreakdown, killzoneOf } from '@/lib/journalBreakdown'
import { equityCurve, processOutcomeMatrix } from '@/lib/journalAnalytics'
import { paperEntry } from '@/lib/paperJournal'
import { dayRisk } from '@/lib/dailyPlan'
import { journalCsv } from '@/lib/journalCsv'
import { evaluateTicket, minutesOf, ticketRecord, visibleGates, type TicketInput } from '@/lib/tradeTicket'
import { STORAGE_KEY, serializeJournal } from '@/lib/journalStore'
import JournalPage from '@/app/journal/page'

vi.mock('@/lib/marketSession', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/marketSession')>()
  return { ...orig, useMarketSession: () => ({ panel: { status: 'loading' }, sources: { status: 'loading' } }) }
})

const SPEC = { tickSize: 0.25, tickValue: 12.5, unit: 'contract' as const }
const SAVED = '2026-11-09T15:00:00.000Z'

function ticket(o: Partial<TicketInput> = {}) {
  const base: Omit<TicketInput, 'answers'> = {
    symbol: 'ES', spec: { ...SPEC, micro: 'MES' }, contract: 'ESZ6', side: 'LONG', setupId: 'x',
    model: 'TRAP_FADE', sessionProfile: 'ONEPAGER', alsoRequire: { candle23: false, cisd: false },
    narrative: { htfContext: 'a', poi: 'b', liquidityEvent: 'c', invalidation: 'd', cancelCondition: 'e', managementPlan: 'f', screenshot: 'g' },
    entry: 5000, stop: 4990, targets: [{ price: 5030, kind: 'EXTERNAL' }],
    riskBudget: 2000, costPerUnit: 5, slippageTicks: 1, minR: 2,
    clock: { state: 'OPEN', nowMinutesEt: minutesOf('10:00'), closeMinutesEt: minutesOf('16:00') },
    plan: { status: 'WRITTEN', date: '2026-11-09', missing: [], lossLimit: null, maxAttempts: null, windows: [], day: null },
    ...o,
  }
  const answers: TicketInput['answers'] = {}
  for (const { def } of visibleGates({ ...base, answers: {} })) answers[def.id] = 'PASS'
  const input = { ...base, answers }
  return ticketRecord(input, evaluateTicket(input), SAVED, 'UNVERIFIED')
}

let seq = 0
function closed(exitPrice: number, o: Partial<TicketInput> = {}, extra: Partial<JournalEntry> = {}, exitAt = '2026-11-09T16:00:00.000Z'): JournalEntry {
  seq++
  const made = createEntry(ticket({ setupId: `S-${seq}`, ...o }), SPEC, SAVED, `e${seq}`)
  if ('error' in made) throw new Error(made.error)
  const exits: Exit[] = [{ price: exitPrice, units: 1, at: exitAt }]
  return { ...made.entry, status: 'CLOSED', fill: { price: 5000, units: 1, at: '2026-11-09T15:05:00.000Z' }, exits, fees: 5, reviewed: true, ...extra }
}
const paper = (e: JournalEntry): JournalEntry => ({ ...e, account: 'PAPER' })

const T0 = Date.parse('2026-11-09T15:05:00.000Z')
const trade = (exit: number | null, side: 'LONG' | 'SHORT' = 'LONG') => ({
  side, entryFill: { price: 5000, at: T0 }, exitFill: exit === null ? null : { price: exit, at: T0 + 3_600_000 },
})

describe('paper fills become PAPER entries', () => {
  test('a decided paper trade is a CLOSED PAPER entry with the fills as recorded', () => {
    const r = paperEntry({ ticket: ticket({ setupId: 'P1' }), spec: SPEC, trade: trade(5030), units: 2, fees: 10, savedAt: SAVED, id: 'p1' })
    if ('error' in r) throw new Error(r.error)
    expect(accountOf(r.entry)).toBe('PAPER')
    expect(r.entry.status).toBe('CLOSED')
    expect(r.entry.fill).toEqual({ price: 5000, units: 2, at: '2026-11-09T15:05:00.000Z' })
    expect(r.entry.exits).toEqual([{ price: 5030, units: 2, at: '2026-11-09T16:05:00.000Z' }])
    expect(isEntry(r.entry)).toBe(true)
    expect(evaluateEntry(r.entry, [r.entry]).realized?.pnl).toBe(2 * 120 * 12.5 - 10)
  })

  test('no exit is TAKEN, never closed at a price it did not reach; a missing fee stays null', () => {
    const r = paperEntry({ ticket: ticket(), spec: SPEC, trade: trade(null), units: 1, fees: null, savedAt: SAVED })
    if ('error' in r) throw new Error(r.error)
    expect(r.entry.status).toBe('TAKEN')
    expect(r.entry.exits).toEqual([])
    expect(r.entry.fees).toBeNull()
    const c = paperEntry({ ticket: ticket(), spec: SPEC, trade: trade(5030), units: 1, fees: null, savedAt: SAVED })
    if ('error' in c) throw new Error(c.error)
    expect(evaluateEntry(c.entry, [c.entry]).realized).toBeNull()
  })

  test('refusals by name: unfilled, wrong side, bad units, bad fees, unreadable fills', () => {
    const base = { ticket: ticket(), spec: SPEC, units: 1, fees: 0, savedAt: SAVED }
    expect(paperEntry({ ...base, trade: { ...trade(5030), entryFill: null } })).toHaveProperty('error', expect.stringMatching(/never filled/))
    expect(paperEntry({ ...base, trade: trade(5030, 'SHORT') })).toHaveProperty('error', expect.stringMatching(/LONG.*SHORT/))
    expect(paperEntry({ ...base, units: 0, trade: trade(5030) })).toHaveProperty('error', expect.stringMatching(/Units/))
    expect(paperEntry({ ...base, units: 1.5, trade: trade(5030) })).toHaveProperty('error', expect.stringMatching(/Units/))
    expect(paperEntry({ ...base, fees: -1, trade: trade(5030) })).toHaveProperty('error', expect.stringMatching(/Fees/))
    expect(paperEntry({ ...base, trade: { ...trade(5030), entryFill: { price: NaN, at: T0 } } })).toHaveProperty('error', expect.stringMatching(/entry fill/))
    expect(paperEntry({ ...base, trade: { ...trade(5030), exitFill: { price: 5030, at: NaN } } })).toHaveProperty('error', expect.stringMatching(/exit fill/))
  })

  test('the shape check accepts only absent or PAPER', () => {
    const e = closed(5030)
    expect(isEntry(e)).toBe(true)
    expect(isEntry(paper(e))).toBe(true)
    expect(isEntry({ ...e, account: 'LIVE' })).toBe(false)
    expect(isEntry({ ...e, account: 'paper' })).toBe(false)
    expect(accountOf(e)).toBe('LIVE')
    expect(accountOf({ account: 'LIVE' as never })).toBe('LIVE') // only the literal PAPER is paper
  })
})

describe('PAPER never mixes with LIVE', () => {
  const live = [closed(5030), closed(4990)]
  const sim = [paper(closed(4990)), paper(closed(4990)), paper(closed(4990))]
  const all = [...live, ...sim]

  test('stats and breakdowns are per account', () => {
    expect(journalStats(all, 'LIVE').measured).toBe(2)
    expect(journalStats(all, 'PAPER').measured).toBe(3)
    expect(journalStats(all, 'LIVE').saved).toBe(2)
    expect(journalBreakdown(all, 'playbook', 'LIVE').measured).toBe(2)
    expect(journalBreakdown(all, 'playbook', 'PAPER').measured).toBe(3)
    expect(equityCurve(all, 'LIVE').points).toHaveLength(2)
    expect(processOutcomeMatrix(all, 'PAPER').measured).toBe(3)
  })

  test('paper losses do not count as LIVE stop-outs, attempts or day risk', () => {
    expect(stopOutsOn(all, '2026-11-09')).toBe(1)
    expect(stopOutsOn(sim, '2026-11-09')).toBe(0)
    const again = paper(closed(4990, { setupId: 'SAME' }))
    expect(priorAttempts([again], 'SAME')).toBe(0)
    expect(priorAttempts([closed(4990, { setupId: 'SAME' })], 'SAME')).toBe(1)
    expect(dayRisk(sim, '2026-11-09').closed).toBe(0)
    expect(dayRisk(all, '2026-11-09').closed).toBe(2)
  })

  test('a paper attempt does not make a LIVE one a SECOND_ATTEMPT, and vice versa', () => {
    const p = paper(closed(4990, { setupId: 'DUP' }, { fill: { price: 5000, units: 1, at: '2026-11-09T14:00:00.000Z' } }))
    const l = closed(5030, { setupId: 'DUP' })
    expect(evaluateEntry(l, [p, l]).autoTags).not.toContain('SECOND_ATTEMPT')
    const l2 = closed(5030, { setupId: 'DUP' }, { fill: { price: 5000, units: 1, at: '2026-11-09T15:30:00.000Z' } })
    expect(evaluateEntry(l2, [p, l, l2]).autoTags).toContain('SECOND_ATTEMPT')
  })

  test('the CSV carries the account per row', () => {
    const csv = journalCsv(all, 'x')
    expect(csv).toContain('LIVE closed with a measured R: 2; PAPER closed with a measured R: 3')
    const rows = csv.split('\n').filter((l) => l !== '' && !l.startsWith('#')).slice(1)
    expect(rows.map((r) => r.split(',')[1])).toEqual(['LIVE', 'LIVE', 'PAPER', 'PAPER', 'PAPER'])
  })
})

describe('breakdowns by playbook, killzone and profile', () => {
  test('killzone is the profile window holding the fill, New York time', () => {
    const e = closed(5030) // fill 15:05Z = 10:05 ET in November, ONEPAGER NY AM
    expect(killzoneOf(e)).toBe('NY AM')
    expect(killzoneOf({ ...e, fill: { ...e.fill!, at: '2026-11-09T08:00:00.000Z' } })).toBe('London') // 03:00 ET, start inclusive
    expect(killzoneOf({ ...e, fill: { ...e.fill!, at: '2026-11-09T10:00:00.000Z' } })).toBe('OUTSIDE') // 05:00 ET, end exclusive
    expect(killzoneOf({ ...e, fill: { ...e.fill!, at: '2026-07-09T14:05:00.000Z' } })).toBe('NY AM') // 10:05 EDT
    expect(killzoneOf({ ...e, fill: null })).toBe('NONE')
    expect(killzoneOf({ ...e, ticket: { ...e.ticket, sessionProfile: null } })).toBe('NONE')
    expect(killzoneOf(closed(5030, { sessionProfile: 'PROP_REPORT' }))).toBe('NY')
  })

  test('each dimension buckets, and a bucket below the floor publishes no rate', () => {
    const es = [closed(5030), closed(4990, { model: 'AMD_IFVG' }), closed(5030, { sessionProfile: 'PROP_REPORT' })]
    const keys = (d: Parameters<typeof journalBreakdown>[1]) => journalBreakdown(es, d, 'LIVE').buckets.map((b) => b.key).sort()
    expect(keys('playbook')).toEqual(['AMD_IFVG', 'TRAP_FADE'])
    expect(keys('killzone')).toEqual(['NY', 'NY AM'])
    expect(keys('sessionProfile')).toEqual(['ONEPAGER', 'PROP_REPORT'])
    for (const b of journalBreakdown(es, 'killzone', 'LIVE').buckets) expect(b.rates).toBeNull()
    const many = Array.from({ length: MIN_SAMPLE }, () => closed(5030))
    expect(journalBreakdown(many, 'killzone', 'LIVE').buckets[0].rates?.winRate).toBe(1)
    expect(journalBreakdown(many.slice(1), 'killzone', 'LIVE').buckets[0].rates).toBeNull()
  })
})

describe('equity curve and drawdown', () => {
  test('cumulative R by close time, with the running drawdown from the peak', () => {
    const a = closed(5030, {}, {}, '2026-11-09T16:00:00.000Z')
    const b = closed(4990, {}, {}, '2026-11-09T17:00:00.000Z')
    const c = closed(4990, {}, {}, '2026-11-09T18:00:00.000Z')
    const d = closed(5030, {}, {}, '2026-11-09T19:00:00.000Z')
    const r = (e: JournalEntry) => evaluateEntry(e, [e]).realized!.r!
    const curve = equityCurve([d, c, a, b], 'LIVE') // out of order on purpose
    expect(curve.points.map((p) => p.id)).toEqual([a.id, b.id, c.id, d.id])
    const eq = [r(a), r(a) + r(b), r(a) + r(b) + r(c), r(a) + r(b) + r(c) + r(d)]
    curve.points.forEach((p, i) => expect(p.equityR).toBeCloseTo(eq[i], 12))
    expect(curve.points[0].drawdownR).toBe(0)
    expect(curve.points[2].drawdownR).toBeCloseTo(-(r(b) + r(c)), 12)
    expect(curve.maxDrawdownR).toBeCloseTo(-(r(b) + r(c)), 12)
    expect(curve.totalR).toBeCloseTo(eq[3], 12)
    for (const p of curve.points) expect(p.drawdownR).toBeGreaterThanOrEqual(0)
  })

  test('a loss before any gain is a drawdown from zero', () => {
    const l = closed(4990)
    const curve = equityCurve([l], 'LIVE')
    expect(curve.points[0].drawdownR).toBeCloseTo(-curve.points[0].r, 12)
  })

  test('unmeasured and unplaceable trades are counted, never folded in', () => {
    const noFee = closed(5030, {}, { fees: null })
    const badTime = closed(5030, {}, {}, 'not a time')
    const open = { ...closed(5030), status: 'TAKEN' as const }
    const curve = equityCurve([noFee, badTime, open], 'LIVE')
    expect(curve.points).toEqual([])
    expect(curve.unmeasured).toBe(1)
    expect(curve.unplaced).toBe(1)
    expect(curve.maxDrawdownR).toBeNull()
    expect(curve.totalR).toBeNull()
  })
})

describe('process against outcome', () => {
  test('counts and sums per cell; a cell average and a row win rate only at the floor', () => {
    const es = [
      closed(5030), closed(4990),
      closed(5030, {}, { tags: ['CHASE'] }),
      closed(4990, {}, { reviewed: false }),
      closed(5000, {}, { fees: 0 }),
    ]
    const m = processOutcomeMatrix(es, 'LIVE')
    expect(m.measured).toBe(5)
    expect(m.cells.CLEAN.WIN.n).toBe(1)
    expect(m.cells.CLEAN.LOSS.n).toBe(1)
    expect(m.cells.CLEAN.BREAKEVEN.n).toBe(1)
    expect(m.cells.VIOLATION.WIN.n).toBe(1)
    expect(m.cells.UNREVIEWED.LOSS.n).toBe(1)
    expect(m.cells.CLEAN.WIN.avgR).toBeNull()
    expect(m.rowWinRate.CLEAN).toBeNull()
    const many = [...Array.from({ length: MIN_SAMPLE - 1 }, () => closed(5030)), closed(4990)]
    const mm = processOutcomeMatrix(many, 'LIVE')
    expect(mm.rowWinRate.CLEAN).toBeCloseTo((MIN_SAMPLE - 1) / MIN_SAMPLE, 12)
    expect(mm.cells.CLEAN.WIN.avgR).toBeNull() // 29 in the cell
    expect(processOutcomeMatrix(many.slice(1), 'LIVE').rowWinRate.CLEAN).toBeNull()
    const cell = processOutcomeMatrix([...many, closed(5030)], 'LIVE').cells.CLEAN.WIN
    expect(cell.n).toBe(MIN_SAMPLE)
    expect(cell.avgR).toBeCloseTo(cell.totalR / MIN_SAMPLE, 12)
  })
})

describe('the journal page', () => {
  test('shows one account at a time, with the analytics panel and a PAPER badge', () => {
    window.localStorage.clear()
    window.localStorage.setItem(STORAGE_KEY, serializeJournal([closed(5030), paper(closed(4990)), paper(closed(4990))], []))
    render(<JournalPage />)
    expect(screen.getByTestId('journal-stats').textContent).toContain('MEASURED 1')
    expect(screen.getAllByTestId('entry-paper')).toHaveLength(2)
    const panel = screen.getByTestId('journal-analytics')
    expect(within(panel).getAllByTestId('equity-row')).toHaveLength(1)
    expect(within(panel).getByTestId('process-outcome').textContent).toContain(`below ${MIN_SAMPLE}`)
    fireEvent.change(screen.getByLabelText('ACCOUNT'), { target: { value: 'PAPER' } })
    expect(screen.getByTestId('journal-stats').textContent).toContain('MEASURED 2')
    expect(within(screen.getByTestId('journal-analytics')).getAllByTestId('equity-row')).toHaveLength(2)
    expect(screen.getByTestId('journal-breakdown').textContent).toContain('PAPER')
    expect(screen.getByTestId('journal-analytics').textContent).not.toMatch(/%/)
  })
})
