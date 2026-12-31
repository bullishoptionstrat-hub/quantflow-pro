/**
 * The playbook backtest panel on /setups and the import of its trades into the
 * journal as PAPER. Every report here is `backend/test/fixtures/playbookBacktest.json`,
 * written by calling the real `POST /api/setups/backtest` and held to it by
 * `backend/test/playbookBacktestWire.test.ts`, so the page cannot drift from the route.
 */
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createEntry, etDate, evaluateEntry, journalStats, priorAttempts, stopOutsOn, type JournalEntry,
} from '@/lib/journal'
import { evaluateTicket, minutesOf, ticketRecord, visibleGates, type TicketInput } from '@/lib/tradeTicket'
import { importBacktestTrades, paperEntryId, type PlaybookBacktestReport } from '@/lib/backtestImport'
import { ticketSummary } from '@/lib/ticketSummary'
import { STORAGE_KEY } from '@/lib/journalStore'
import { missingBacktestInputs, backtestBody, EMPTY_BACKTEST } from '@/lib/setupInputs'

const fixture = JSON.parse(readFileSync(join(__dirname, '..', '..', 'backend', 'test', 'fixtures', 'playbookBacktest.json'), 'utf8'))
const report = (k: 'full' | 'ambiguous' | 'open' | 'notEntered'): PlaybookBacktestReport => fixture[k].report
const OPTS = { units: 10, feesPerTrade: 1, savedAt: '2026-12-08T20:00:00.000Z' }

let calls: any[] = []
function mockApi(response: unknown, ok = true, status = 200) {
  calls = []
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async (path: string, init: any) => { calls.push({ path, init }); return { ok, status, json: async () => response } }),
  }))
}
beforeEach(() => { vi.resetModules(); localStorage.clear() })
afterEach(() => vi.doUnmock('@/lib/apiFetch'))

/** A LIVE entry on SPY with every gate passed, closed at `exit`. */
function liveEntry(id: string, setupId: string, exit: number): JournalEntry {
  const base: Omit<TicketInput, 'answers'> = {
    symbol: 'SPY', spec: { tickSize: 0.01, tickValue: 0.01, unit: 'share' }, contract: '', side: 'LONG', setupId,
    model: 'TRAP_FADE', sessionProfile: 'ONEPAGER', alsoRequire: { candle23: false, cisd: false },
    narrative: { htfContext: 'a', poi: 'b', liquidityEvent: 'c', invalidation: 'd', cancelCondition: 'e', managementPlan: 'f', screenshot: 'g' },
    entry: 590, stop: 589, targets: [{ price: 593, kind: 'EXTERNAL' }],
    riskBudget: 200, costPerUnit: 0.02, slippageTicks: 1, minR: 2,
    clock: { state: 'OPEN', nowMinutesEt: minutesOf('10:00'), closeMinutesEt: minutesOf('16:00') },
    plan: { status: 'WRITTEN', date: '2026-01-05', missing: [], lossLimit: null, maxAttempts: null, windows: [], day: null },
  }
  const answers: TicketInput['answers'] = {}
  for (const { def } of visibleGates({ ...base, answers: {} })) answers[def.id] = 'PASS'
  const input = { ...base, answers }
  const made = createEntry(ticketRecord(input, evaluateTicket(input), '2026-01-05T15:00:00.000Z', 'UNVERIFIED'), { tickSize: 0.01, tickValue: 0.01, unit: 'share' }, '2026-01-05T15:00:00.000Z', id)
  if ('error' in made) throw new Error(made.error)
  return { ...made.entry, status: 'CLOSED', fill: { price: 590, units: 10, at: '2026-01-05T15:05:00.000Z' }, exits: [{ price: exit, units: 10, at: '2026-01-05T16:00:00.000Z' }], fees: 1, reviewed: true }
}

describe('import into the journal as PAPER', () => {
  test('the real fixture: every filled, decided trade becomes a CLOSED PAPER entry keyed by its idea', () => {
    const r = importBacktestTrades([], report('full'), OPTS)
    const trades = report('full').trades
    expect(r.added).toBe(trades.length)
    expect(r.skipped).toEqual([])
    expect(r.refused).toEqual([])
    r.entries.forEach((e, i) => {
      const t = trades[i]
      expect(e.id).toBe(paperEntryId(t.ideaId))
      expect(e.account).toBe('PAPER')
      expect(e.status).toBe('CLOSED')
      expect(e.fill).toEqual({ price: t.entryFill!.price, units: 10, at: new Date(t.entryFill!.at).toISOString() })
      expect(e.exits).toEqual([{ price: t.exitFill!.price, units: 10, at: new Date(t.exitFill!.at).toISOString() }])
      expect(e.ticket.setupId).toBe(t.ideaId)
      // Nothing was approved: no gate answered, the record says so.
      expect(e.ticket.state).not.toBe('APPROVED_TRADE')
      expect(e.ticket.gates.filter((g) => g.source === 'TRADER').every((g) => g.status === 'UNANSWERED')).toBe(true)
      expect(e.ticket.origin).toEqual({
        kind: 'BACKTEST', ideaId: t.ideaId, setupMethodVersion: report('full').setupMethodVersion, actionableAt: t.entryAt,
        configHash: report('full').configHash, fillRule: 'NEXT_BAR', engineVersion: report('full').version,
      })
    })
    expect(ticketSummary(r.entries[0].ticket)).toContain('origin: backtest paper fill')
  })

  test('re-import skips and counts; an entry the trader reviewed is never replaced', () => {
    const first = importBacktestTrades([], report('full'), OPTS)
    const reviewed = first.entries.map((e, i) => (i === 0 ? { ...e, reviewed: true, review: { ...e.review, worked: 'waited for the reclaim' } } : e))
    const again = importBacktestTrades(reviewed, report('full'), { ...OPTS, units: 99, savedAt: '2026-12-09T00:00:00.000Z' })
    expect(again.added).toBe(0)
    expect(again.skipped).toEqual(report('full').trades.map((t) => t.ideaId))
    expect(again.entries).toEqual(reviewed)
  })

  test('the same idea from another run (other config, other fill rule) is the same paper trade', () => {
    const first = importBacktestTrades([], report('full'), OPTS)
    const other = { ...report('full'), configHash: 'f'.repeat(64), fillRule: 'LEVEL_TOUCH' }
    const again = importBacktestTrades(first.entries, other, OPTS)
    expect(again.added).toBe(0)
    expect(again.skipped.length).toBe(report('full').trades.length)
  })

  test('AMBIGUOUS and NOT_ENTERED are refused by name; OPEN is TAKEN with no exit', () => {
    const amb = importBacktestTrades([], report('ambiguous'), OPTS)
    expect(amb.refused).toEqual([{ ideaId: report('ambiguous').trades[0].ideaId, symbol: 'SPY', reason: expect.stringMatching(/Both levels filled in one bar/) }])
    expect(amb.added).toBe(report('ambiguous').trades.length - 1)
    const ne = importBacktestTrades([], report('notEntered'), OPTS)
    expect(ne.added).toBe(0)
    expect(ne.refused[0].reason).toMatch(/never filled/)
    const open = importBacktestTrades([], report('open'), OPTS)
    expect(open.added).toBe(1)
    expect(open.entries[0]).toMatchObject({ status: 'TAKEN', exits: [], account: 'PAPER' })
  })

  test('a symbol with no contract spec is refused, not guessed', () => {
    const r = report('full')
    const odd = { ...r, trades: [{ ...r.trades[0], symbol: 'ZZZ' }] }
    expect(importBacktestTrades([], odd, OPTS).refused[0].reason).toMatch(/ZZZ is not a contract-spec preset/)
  })

  test('LIVE statistics, attempt counts and the stop-out lock are unchanged by an import', () => {
    const full = report('full')
    const ideaId = full.trades[0].ideaId
    const live = [liveEntry('l1', 'MY-IDEA', 593), liveEntry('l2', 'OTHER', 589)]
    const after = importBacktestTrades(live, full, OPTS).entries
    expect(after.length).toBe(live.length + full.trades.length)
    expect(journalStats(after, 'LIVE')).toEqual(journalStats(live, 'LIVE'))
    expect(priorAttempts(after, ideaId)).toBe(0)
    for (const t of full.trades) {
      const d = etDate(new Date(t.exitFill!.at).toISOString())!
      expect(stopOutsOn(after, d)).toBe(stopOutsOn(live, d))
    }
    expect(journalStats(after, 'PAPER').taken).toBe(full.trades.length)
  })

  test('a PAPER fill is neither "took a blocked ticket" nor "oversized" and can be reviewed CLEAN; LIVE keeps both', () => {
    const [paper] = importBacktestTrades([], report('full'), OPTS).entries
    expect(evaluateEntry(paper, [paper]).autoTags).toEqual([])
    expect(evaluateEntry({ ...paper, reviewed: true }, [paper]).process).toBe('CLEAN')
    const asLive: JournalEntry = { ...paper, account: undefined }
    expect(evaluateEntry(asLive, [asLive]).autoTags).toEqual(['TOOK_BLOCKED_TICKET', 'OVERSIZED'])
    expect(evaluateEntry({ ...asLive, reviewed: true }, [asLive]).process).toBe('VIOLATION')
  })

  test('R is measured with the run cost and slippage: a target-first trade is a positive R', () => {
    const full = report('full')
    const [paper] = importBacktestTrades([], full, OPTS).entries
    expect(full.trades[0].state).toBe('TARGET_FIRST')
    expect(paper.ticket.plan).toMatchObject({ costPerUnit: full.costs.roundTripPerUnit, slippageTicks: 1 })
    const ev = evaluateEntry(paper, [paper])
    expect(ev.problems).toEqual([])
    expect(ev.realized!.r).toBeGreaterThan(0)
    const lt = importBacktestTrades([], report('ambiguous'), OPTS).entries[0]
    expect(lt.ticket.plan.slippageTicks).toBe(0)
    expect(evaluateEntry(lt, [lt]).realized!.r).toBeLessThan(0)
  })
})

async function fillAll(nextBar = false) {
  const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  set('Backtest symbol A', 'spy'); set('Backtest symbol B (SMT pair)', 'QQQ')
  set('Backtest timestamp convention', 'OPEN'); set('Backtest round-trip cost per unit', '0.02')
  set('Fill rule', nextBar ? 'NEXT_BAR' : 'LEVEL_TOUCH')
  if (nextBar) { set('Slippage ticks', '1'); set('Tick size', '0.01') }
  set('Max open positions', '1'); set('Max trades per day', '3'); set('Daily loss limit (R)', '2')
  set('Walk-forward start (YYYY-MM-DD)', '2026-01-05'); set('Walk-forward end (YYYY-MM-DD)', '2026-01-10')
  set('Train days', '2'); set('Test days', '1'); set('Embargo minutes', '0'); set('Walk-forward mode', 'ANCHORED')
  for (const l of ['Backtest CSV for A', 'Backtest CSV for B']) {
    fireEvent.change(screen.getByLabelText(l), { target: { files: [new File(['timestamp,open,high,low,close,volume\n'], 'bars.csv', { type: 'text/csv' })] } })
  }
}

describe('backtest panel', () => {
  test('empty: every input is named as required, nothing is sent, and it says exploratory', async () => {
    mockApi(fixture.full)
    const { BacktestPanel } = await import('@/components/setups/BacktestPanel')
    render(<BacktestPanel />)
    const req = screen.getByTestId('backtest-missing').textContent ?? ''
    for (const f of ['Symbol A', 'CSV for symbol A', 'Timestamp convention', 'Round-trip cost per unit', 'Fill rule', 'Max open positions', 'Max trades per day', 'Daily loss limit (R)', 'Walk-forward start', 'Walk-forward end', 'Train days', 'Test days', 'Embargo minutes', 'Walk-forward mode']) expect(req).toContain(f)
    expect((screen.getByText('BACKTEST') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/Exploratory only: not evidence of an edge/)).toBeDefined()
    expect(calls.length).toBe(0)
  })

  test('NEXT_BAR asks for slippage and tick size; the body carries every input and no plan', () => {
    const ready = {
      ...EMPTY_BACKTEST, symbolA: 'spy', symbolB: 'QQQ', fileA: 'a', fileB: 'b', marks: 'OPEN' as const, cost: '0.02',
      fillRule: 'NEXT_BAR' as const, slippageTicks: '1', tickSize: '0.01', maxOpenPositions: '1', maxTradesPerDay: '3', dailyLossLimitR: '2',
      wfStart: '2026-01-05', wfEnd: '2026-01-10', trainDays: '2', testDays: '1', embargoMinutes: '0', wfMode: 'ANCHORED' as const,
    }
    expect(missingBacktestInputs(ready)).toEqual([])
    expect(missingBacktestInputs({ ...ready, slippageTicks: '', tickSize: '' })).toEqual(['Slippage ticks', 'Tick size'])
    expect(missingBacktestInputs({ ...ready, fillRule: 'LEVEL_TOUCH', slippageTicks: '', tickSize: '' })).toEqual([])
    expect(missingBacktestInputs({ ...ready, wfStart: '01/05/2026' })).toEqual(['Walk-forward start (YYYY-MM-DD)'])
    const body = backtestBody(ready)
    expect(body).not.toHaveProperty('plan')
    expect(body.config).toEqual({
      symbols: ['SPY', 'QQQ'], timestampMarks: 'OPEN', costs: { roundTripPerUnit: 0.02 },
      fill: { rule: 'NEXT_BAR', slippageTicks: 1, tickSize: 0.01 },
      risk: { maxOpenPositions: 1, maxTradesPerDay: 3, dailyLossLimitR: 2 },
      walkForward: { startMs: Date.parse('2026-01-05T00:00:00Z'), endMs: Date.parse('2026-01-10T00:00:00Z'), trainMs: 2 * 86_400_000, testMs: 86_400_000, embargoMs: 0, mode: 'ANCHORED' },
    })
    expect(Object.keys(body.csv)).toEqual(['SPY', 'QQQ'])
  })

  test('a refusal is listed as the backend wrote it', async () => {
    mockApi(fixture.refused, false, 400)
    const { BacktestPanel } = await import('@/components/setups/BacktestPanel')
    render(<BacktestPanel />)
    await fillAll()
    await waitFor(() => expect((screen.getByText('BACKTEST') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByText('BACKTEST'))
    await waitFor(() => expect(screen.getByTestId('backtest-refused')).toBeDefined())
    expect(Array.from(screen.getByTestId('backtest-refused').querySelectorAll('li')).map((li) => li.textContent)).toEqual(fixture.refused.reasons)
    expect(calls[0].path).toBe('/api/setups/backtest')
  })

  test('the report: mode, suppressed rates verbatim, gate refusals and every trade state', async () => {
    mockApi(fixture.full)
    const { BacktestPanel } = await import('@/components/setups/BacktestPanel')
    render(<BacktestPanel />)
    await fillAll(true)
    await waitFor(() => expect((screen.getByText('BACKTEST') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByText('BACKTEST'))
    await waitFor(() => expect(screen.getByText(/BACKTEST REPORT · EXPLORATORY/)).toBeDefined())
    const full = report('full')
    expect(screen.getAllByTestId('summary-suppressed')[0].textContent).toContain(full.summary.suppressed!)
    expect(screen.queryByTestId('summary-rate')).toBeNull()
    const windows = screen.getByRole('region', { name: 'Walk-forward results' })
    expect(windows.textContent).toContain('Pooled test windows')
    expect(windows.textContent).toContain(full.walkForward.outOfSample!.suppressed!)
    expect(windows.textContent).toContain(`${full.walkForward.outsideEveryTestWindow} entries outside`)
    expect(windows.textContent).toContain('Resolved at or after cutoff')
    expect(screen.getByTestId('refused-entries').querySelectorAll('li').length).toBe(full.refusedEntries.length)
    expect(screen.getAllByTestId('trade-row').length).toBe(full.trades.length)
  })

  test('a legacy report never presents its old fold rates as cutoff-checked', async () => {
    const { BacktestReportView } = await import('@/components/setups/BacktestPanel')
    const full = report('full')
    const { outOfSample: _old, ...legacy } = full.walkForward
    render(<BacktestReportView report={{ ...full, walkForward: legacy }} />)
    expect(screen.getByText(/older report lacks cutoff checks/)).toBeDefined()
    expect(screen.queryByText(/Pooled test windows/)).toBeNull()
  })

  test('a published pooled result shows its Wilson bounds, mean and net R', async () => {
    const { BacktestReportView } = await import('@/components/setups/BacktestPanel')
    const full = report('full')
    const pooled = { ...full.walkForward.outOfSample!, byState: { TARGET_FIRST: 15, STOP_FIRST: 15 },
      decided: 30, hitRate: 0.5, wilson95: { low: 0.332, high: 0.668 }, meanR: 0.5, netR: 15, suppressed: null }
    render(<BacktestReportView report={{ ...full, walkForward: { ...full.walkForward, outOfSample: pooled } }} />)
    const line = screen.getByTestId('summary-rate').textContent
    expect(line).toContain('50.0% (95% Wilson interval 33.2–66.8%)')
    expect(line).toContain('mean 0.50R · net 15.00R')
  })

  test('ADD TO JOURNAL needs units, saves PAPER entries, and a second click adds nothing', async () => {
    const { BacktestReportView } = await import('@/components/setups/BacktestPanel')
    render(<BacktestReportView report={report('ambiguous')} />)
    const btn = screen.getByText('ADD TO JOURNAL') as HTMLButtonElement
    expect(screen.getByTestId('import-missing').textContent).toContain('Units per trade')
    expect(btn.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Units per trade'), { target: { value: '5' } })
    await waitFor(() => expect(btn.disabled).toBe(false))
    expect(screen.getAllByTestId('trade-row')[0].textContent).toMatch(/Both levels filled in one bar/)
    fireEvent.click(btn)
    const n = report('ambiguous').trades.length - 1
    await waitFor(() => expect(screen.getByTestId('import-result').textContent).toBe(`${n} added as PAPER · 0 already in the journal, left as they were · 1 not importable`))
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!)
    expect(stored.length).toBe(n)
    expect(stored.every((e: JournalEntry) => e.account === 'PAPER' && e.fees === null && e.fill!.units === 5)).toBe(true)
    fireEvent.click(btn)
    await waitFor(() => expect(screen.getByTestId('import-result').textContent).toBe(`0 added as PAPER · ${n} already in the journal, left as they were · 1 not importable`))
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).length).toBe(n)
  })
})
