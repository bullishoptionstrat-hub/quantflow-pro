/**
 * The PLAYBOOKS panel on /setups. Every report rendered here is
 * `backend/test/fixtures/playbookRun.json`, written by calling the real
 * `POST /api/setups/playbooks` and held to it by `backend/test/playbookRun.test.ts`,
 * so the page cannot drift from the route.
 */
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  EMPTY_PLAYBOOK_INPUTS, cellRate, eventResult, missingPlaybookInputs, placeFiles, playbookBody, symbolFromFileName,
  type PlaybookInputs, type PlaybookRunReport, type PlaybookSummaryWire,
} from '@/lib/playbookRun'
import { MIN_SAMPLE } from '@/lib/journal'

const fixture = JSON.parse(readFileSync(join(__dirname, '..', '..', 'backend', 'test', 'fixtures', 'playbookRun.json'), 'utf8'))
const okReport: PlaybookRunReport = fixture.ok.report
const cellRefusedReport: PlaybookRunReport = fixture.cellRefused.report

let calls: any[] = []
function mockApi(response: unknown, ok = true, status = 200) {
  calls = []
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async (path: string, init: any) => { calls.push({ path, init }); return { ok, status, json: async () => response } }),
  }))
}
beforeEach(() => { vi.resetModules() })
afterEach(() => vi.doUnmock('@/lib/apiFetch'))

const ready = (): PlaybookInputs => ({
  ...EMPTY_PLAYBOOK_INPUTS,
  ...placeFiles([{ name: 'SPY.csv', text: 'a' }, { name: 'qqq.csv', text: 'b' }]),
  marks: 'OPEN',
  run: { 'P-001': true, 'P-002': true, 'P-003': true },
  commission: '0.005', slippageTicks: '1', tickSize: '0.01', tickValue: '0.01', pointValue: '1',
  costBp: '2', basis: 'TPO', binSize: '0.05',
})

describe('inputs', () => {
  test('files are placed by name; anything else is a named problem', () => {
    expect(symbolFromFileName('spy.csv')).toBe('SPY')
    expect(symbolFromFileName('BRK.B.csv')).toBe('BRK.B')
    expect(symbolFromFileName('SPY_1m.csv')).toBeNull()
    const p = placeFiles([
      { name: 'SPY.csv', text: 'x' }, { name: 'spy.csv', text: 'y' }, { name: 'notes.txt', text: '' },
      { name: 'manifest.json', text: '{"tool":"alpaca-bars/1"}' },
    ])
    expect(p.files).toEqual({ SPY: 'x' })
    expect(p.fileProblems).toEqual(['SPY: picked twice', 'notes.txt: name a bar file SYMBOL.csv'])
    expect(p.manifest).toEqual({ tool: 'alpaca-bars/1' })
    expect(placeFiles([{ name: 'manifest.json', text: '{' }]).manifestProblem).toMatch(/not valid JSON/)
    expect(placeFiles([{ name: 'manifest.json', text: '{}' }, { name: 'MANIFEST.json', text: '{}' }]))
      .toMatchObject({ manifest: null, manifestProblem: 'more than one manifest.json was picked' })
  })

  test('nothing has a default: an empty form names every missing input', () => {
    expect(missingPlaybookInputs(EMPTY_PLAYBOOK_INPUTS)).toEqual(['At least one bar file named SYMBOL.csv', 'Timestamp convention', 'At least one playbook'])
    const i = { ...EMPTY_PLAYBOOK_INPUTS, run: { 'P-001': true, 'P-002': true, 'P-003': true } }
    const m = missingPlaybookInputs(i)
    for (const want of ['Commission per unit', 'Slippage ticks', 'Tick size', 'Tick value', 'Point value', 'P-002 round-trip cost', 'P-003 value-area basis', 'P-003 bin size']) {
      expect(m.some((x) => x.startsWith(want)), want).toBe(true)
    }
    expect(missingPlaybookInputs(ready())).toEqual([])
    expect(missingPlaybookInputs({ ...ready(), tickSize: '0' })).toEqual(['Tick size (a positive number)'])
    expect(missingPlaybookInputs({ ...ready(), slippageTicks: '0' })).toEqual([])
    expect(missingPlaybookInputs({ ...ready(), costBp: '-1' })).toEqual(['P-002 round-trip cost in basis points (a non-negative number)'])
  })

  test('P-002 alone asks for no instrument spec and sends none', () => {
    const i = { ...ready(), run: { 'P-001': false, 'P-002': true, 'P-003': false }, tickSize: '', tickValue: '', pointValue: '', commission: '', slippageTicks: '' }
    expect(missingPlaybookInputs(i)).toEqual([])
    expect(playbookBody(i).config).not.toHaveProperty('instruments')
  })

  test('the body carries the spec per symbol, only the playbooks chosen, and the manifest when picked', () => {
    const b = playbookBody(ready())
    expect(b.config).toEqual({
      symbols: ['QQQ', 'SPY'], timestampMarks: 'OPEN',
      instruments: { QQQ: { tickSize: 0.01, tickValue: 0.01, pointValue: 1 }, SPY: { tickSize: 0.01, tickValue: 0.01, pointValue: 1 } },
      playbooks: {
        'P-001': { costs: { commissionPerUnit: 0.005, slippageTicks: 1 } },
        'P-002': { costBpRoundTrip: 2 },
        'P-003': { costs: { commissionPerUnit: 0.005, slippageTicks: 1 }, basis: 'TPO', binSize: { QQQ: 0.05, SPY: 0.05 } },
      },
    })
    expect(b.csv).toEqual({ SPY: 'a', QQQ: 'b' })
    const withManifest = playbookBody({ ...ready(), ...placeFiles([{ name: 'SPY.csv', text: 'a' }, { name: 'manifest.json', text: '{"x":1}' }]) })
    expect(withManifest.config.manifest).toEqual({ x: 1 })
    expect(Object.keys(playbookBody({ ...ready(), run: { 'P-001': false, 'P-002': true, 'P-003': false } }).config.playbooks as object)).toEqual(['P-002'])
  })
})

describe('rates', () => {
  const base: PlaybookSummaryWire = {
    rulesVersion: 'r', hypothesis: 'h', measured: MIN_SAMPLE, minSample: MIN_SAMPLE, suppressedReason: null,
    netWinRate: 0.5, netWinRateInterval: [0.33, 0.67], meanNetR: 0.1, meanGrossR: 0.2,
  }
  test('a rate is shown at the floor with its interval and mean', () => {
    expect(cellRate('P-001', base, MIN_SAMPLE)).toEqual({ kind: 'rate', text: `net R > 0 in 50.0% (95% CI 33.0%–67.0%) · mean net 0.10R · n=${MIN_SAMPLE}` })
    const im = { ...base, netWinRate: undefined, hitRate: 0.6, hitRateInterval: [0.42, 0.76] as [number, number], meanNetBp: 1.25 }
    expect(cellRate('P-002', im, MIN_SAMPLE).kind).toBe('rate')
  })
  test('a rate sent below the floor, or without its interval or mean, is not shown', () => {
    expect(cellRate('P-001', { ...base, measured: MIN_SAMPLE - 1 }, MIN_SAMPLE)).toEqual({ kind: 'suppressed', text: `n=${MIN_SAMPLE - 1} of ${MIN_SAMPLE} — no rate yet` })
    expect(cellRate('P-001', base, MIN_SAMPLE + 10).kind).toBe('suppressed')
    expect(cellRate('P-001', { ...base, minSample: MIN_SAMPLE + 10 }, MIN_SAMPLE).kind).toBe('suppressed')
    expect(cellRate('P-001', { ...base, netWinRateInterval: null }, MIN_SAMPLE).kind).toBe('suppressed')
    expect(cellRate('P-001', { ...base, meanNetR: null }, MIN_SAMPLE).kind).toBe('suppressed')
    expect(cellRate('P-002', { ...base, hitRate: 0.6, hitRateInterval: [0.4, 0.7], meanNetBp: null }, MIN_SAMPLE).kind).toBe('suppressed')
  })
  test('every cell in the recorded run is below the floor and shows the backend\'s reason', () => {
    for (const p of okReport.playbooks) for (const c of p.cells) {
      if (c.status !== 'OK') throw new Error('fixture cell refused')
      const r = cellRate(p.id, c.summary, okReport.minSample)
      expect(r.kind).toBe('suppressed')
      expect(r.text).toBe(c.summary.suppressedReason)
    }
  })
  test('an event result is the published net figure, never a zero for a missing one', () => {
    expect(eventResult({ kind: 'ORB_OUTCOME', knownAt: 0, date: 'd', netR: -1 })).toBe('-1.00R')
    expect(eventResult({ kind: 'IM_OUTCOME', knownAt: 0, date: 'd', netBp: 3.14 })).toBe('3.1 bp')
    expect(eventResult({ kind: 'ORB_GAP', knownAt: 0, date: 'd' })).toBe('—')
  })
})

describe('panel', () => {
  async function load() {
    const { PlaybookPanel, PlaybookReportView } = await import('@/components/setups/PlaybookPanel')
    return { PlaybookPanel, PlaybookReportView }
  }

  test('the run button is disabled until every input is given; nothing is sent', async () => {
    mockApi({})
    const { PlaybookPanel } = await load()
    render(<PlaybookPanel />)
    expect(screen.getByTestId('playbook-missing').textContent).toMatch(/Timestamp convention/)
    expect((screen.getByRole('button', { name: 'RUN PLAYBOOKS' }) as HTMLButtonElement).disabled).toBe(true)
    expect(calls).toEqual([])
  })

  test('the recorded report renders per symbol, never pooled, with every rate suppressed', async () => {
    mockApi({})
    const { PlaybookReportView } = await load()
    render(<PlaybookReportView report={okReport} />)
    expect(screen.getByTestId('not-pooled').textContent).toMatch(/never combined/)
    expect(screen.getByTestId('manifest-none')).toBeTruthy()
    for (const p of okReport.playbooks) for (const c of p.cells) expect(screen.getByTestId(`cell-${p.id}-${c.symbol}`)).toBeTruthy()
    expect(screen.queryAllByTestId('cell-rate')).toHaveLength(0)
    expect(screen.getAllByTestId('cell-suppressed')).toHaveLength(6)
    const outcomeRows = okReport.playbooks.flatMap((p) => p.cells.flatMap((c) => c.status === 'OK' ? c.events.filter((e) => !/_SIGNAL$|^P3_TRADE$/.test(e.kind)) : []))
    expect(screen.getAllByTestId('event-row')).toHaveLength(outcomeRows.length)
    expect(document.body.textContent).toMatch(/not a trading rule/)
  })

  test('a refused cell shows the detector\'s reason and the others still render', async () => {
    mockApi({})
    const { PlaybookReportView } = await load()
    render(<PlaybookReportView report={cellRefusedReport} />)
    expect(screen.getByTestId('cell-P-001-IWM').textContent).toMatch(/registered for SPY and QQQ only; got IWM/)
    expect(screen.getByTestId('cell-P-001-SPY').textContent).toMatch(/SPY · OK/)
    expect(screen.getByTestId('not-requested-P-002')).toBeTruthy()
  })

  test('a checked manifest prints its dataset and its display class', async () => {
    mockApi({})
    const { PlaybookReportView } = await load()
    // CONSTRUCTED: the recorded run had no manifest; this one block is added by hand to test its rendering.
    const report = { ...okReport, manifest: {
      tool: 'alpaca-bars/1', dataset: 'ALPACA_BARS', feed: 'iex', adjustment: 'raw', requested: null,
      rights: { capability: 'DISPLAY' as const, mode: 'PRIVATE_RESEARCH', rightsClass: 'UNVERIFIED', reason: 'r' },
      files: [{ symbol: 'SPY', sha256: 'ab', matches: true as const }, { symbol: 'QQQ', sha256: 'cd', matches: true as const }],
    } }
    render(<PlaybookReportView report={report} />)
    expect(screen.getByTestId('manifest').textContent).toMatch(/ALPACA_BARS · feed iex · 2 file\(s\) match by SHA-256 · display rights in PRIVATE_RESEARCH: UNVERIFIED/)
  })

  test('a refusal from the backend is listed reason by reason', async () => {
    mockApi(fixture.refused, false, 400)
    const { PlaybookPanel } = await load()
    render(<PlaybookPanel />)
    fireEvent.change(screen.getByLabelText('Playbook timestamp convention'), { target: { value: 'OPEN' } })
    fireEvent.click(screen.getByLabelText('Run P-002'))
    fireEvent.change(screen.getByLabelText('P-002 round-trip cost (bp)'), { target: { value: '2' } })
    const file = new File(['timestamp,open,high,low,close,volume\n'], 'SPY.csv', { type: 'text/csv' })
    fireEvent.change(screen.getByLabelText('Playbook bar files and manifest'), { target: { files: [file] } })
    await waitFor(() => expect(screen.getByTestId('playbook-files').textContent).toMatch(/Files: SPY/))
    fireEvent.click(screen.getByRole('button', { name: 'RUN PLAYBOOKS' }))
    await waitFor(() => expect(screen.getByTestId('playbook-refused').textContent).toMatch(/no default/))
    expect(calls[0].path).toBe('/api/setups/playbooks')
    expect(JSON.parse(calls[0].init.body).config.playbooks).toEqual({ 'P-002': { costBpRoundTrip: 2 } })
  })
})
