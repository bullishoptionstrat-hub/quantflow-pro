import { describe, expect, test } from 'vitest'
import { MIN_SAMPLE } from '@/lib/journal'
import type { SpotQuote } from '@/lib/types'
import { marketCommand } from '@/lib/market/commands'
import {
  barCsv,
  consensus,
  holdingsCsv,
  readBars,
  readHoldings,
  readOpinions,
  readValuations,
  type Bar,
  type Series,
} from '@/lib/market/data'
import { COOLDOWN, evaluate, portfolio, quietAt, reading, type Rule } from '@/lib/market/monitor'
import { coverage, gbm, scenarios } from '@/lib/market/scenarios'
import { fiveBar, study } from '@/lib/market/technicals'
import { initialWorkspace, parseWorkspace } from '@/lib/market/workspace'

function bars(n: number): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const close = 100 + i + Math.sin(i)
    return {
      date: new Date(Date.UTC(2021, 0, 1 + i)).toISOString().slice(0, 10),
      open: close - 1,
      high: close + 1,
      low: close - 2,
      close,
      volume: 1000,
    }
  })
}
const schema = 'date,open,high,low,close,volume\n'
const csv = schema + '2021-01-02,4,7,3,6,0\n2021-01-01,4,7,2,3,'
const now = Date.parse('2021-01-22T14:30:00Z')
const history: Series = { source: 'CSV', bars: bars(21) }
const q: SpotQuote = {
  symbol: 'SPY',
  price: 125,
  change: 5,
  changePct: 4,
  previousClose: history.bars.at(-1)!.close,
  changeBasis: 'close',
  volume: 2000,
  volumeBasis: 'daily',
  timestamp: now,
  clock: 'vendor',
  source: 'twelvedata',
}
const rule: Rule = { symbol: 'SPY', kind: 'Price above', threshold: 124, id: '1', active: true }

describe('Market Lab import and storage boundaries', () => {
  test('round trips sorted candles including zero and missing volume', () => {
    const a = readBars(csv, 'SPY').SPY.bars
    expect(a.map((b) => b.volume)).toEqual([null, 0])
    expect(readBars(barCsv('SPY', a), 'QQQ').SPY.bars).toEqual(a)
  })
  test('rejects the whole import on invalid, duplicate or incomplete dates, broken CSV or invalid OHLCV', () => {
    for (const bad of [
      '2021-02-30,4,5,3,4,1',
      '2021-01-02,4,5,3,4,0',
      '2021-01-03,4,5,3,4,0',
      '2021-01-01,4,3,2,4,1',
      '2020-12-30,4,5,3,4,-1',
      '2020-12-30,4,5,3,4xx,',
      '"oops,4,5,3,4,1',
    ])
      expect(() => readBars(csv + '\n' + bad, 'SPY', '2021-01-03')).toThrow()
  })
  test('groups instruments and refuses invalid holdings, including futures and duplicates', () => {
    const multi = readBars('symbol,date,open,high,low,close\nES,2022-01-04,4,6,3,4\nNQ,2022-01-04,4,6,3,4', 'SPY')
    expect(Object.keys(multi)).toEqual(['ES', 'NQ'])
    const rows = readHoldings('ticker,shares,cost,sector\nspy,.5,12,"Tech, ""US"""')
    expect(readHoldings(holdingsCsv(rows))).toEqual(rows)
    for (const line of ['ES,1,8', 'ABC,-5,5', 'SPY,1,8\nspy,2,8', 'BAD,2,0'])
      expect(() => readHoldings('ticker,shares,cost\n' + line)).toThrow()
    expect(holdingsCsv([{ ...rows[0], sector: '=bad' }])).toContain("'=bad")
  })
  test('valuation dates are explicit and omitted multiples remain unknown', () => {
    const file = 'symbol,date,market_cap,pe\nXYZ,2022-03-09,1230000,'
    expect(readValuations(file).XYZ.pe).toBeNull()
    expect(() => readValuations(file + 'NaN')).toThrow()
    expect(() => readValuations(file + '\nXYZ,2022-03-04,20000,12')).toThrow()
  })
  test('each firm only contributes its latest rating to the mean', () => {
    const reports = readOpinions(
      'symbol,date,firm,rating,target\nSPY,2021-01-01,A,buy,20\nSPY,2021-01-04,a,sell,8\nSPY,2021-01-02,B,hold,10',
    )
    expect(consensus(reports, 'SPY')).toMatchObject({ count: 2, target: 9, counts: [0, 1, 1] })
    expect(consensus(reports, 'QQQ').target).toBeNull()
  })
  test('validates restored values and drops unknown fields', () => {
    const w = initialWorkspace()
    expect(parseWorkspace(JSON.stringify({ ...w, quotes: [q] }))).toEqual(w)
    for (const bad of [
      { pinned: ['../SPY'] },
      { landing: 'hidden' },
      { rules: [{ ...rule, threshold: '1' }] },
      { holdings: [{}] },
      { from: '24:00' },
    ])
      expect(() => parseWorkspace(JSON.stringify({ ...w, ...bad }))).toThrow()
  })
  test('commands are navigation only', () => {
    expect(marketCommand('spy chart')?.href).toBe('/markets/?view=chart&symbol=SPY')
    expect(marketCommand('nvidia scen')?.symbol).toBe('NVDA')
    expect(marketCommand('scan')?.scan).toBe(true)
    expect(marketCommand('jour')).toBeNull()
    expect(marketCommand('bad/../link')).toBeNull()
  })
})
describe('Daily technicals and outcome evidence', () => {
  test('uses the entire preceding series and never looks forward', () => {
    const all = study(bars(300)),
      prefix = study(bars(110))
    expect(all.rows[109]).toEqual(prefix.last)
    expect(all.rows[13].rsi).toBeNull()
    expect(all.rows[14].rsi).toBe(100)
    expect(all.rows[32].signal).toBeNull()
    expect(all.rows[33].signal).not.toBeNull()
    expect(all.rows[198].score).toBeNull()
    expect(all.last?.score).not.toBeNull()
    expect(prefix.range).toBeNull()
    expect(all.range?.low).toBe(all.rows[48].low)
  })
  test('relative volume excludes today and does not fill missing bars with zero', () => {
    const rows = bars(21)
    rows[20].volume = 2000
    expect(study(rows).last?.rvol).toBe(2)
    rows[1].volume = null
    expect(study(rows).last?.rvol).toBeNull()
    expect(study(rows).last?.vwap).toBeNull()
  })
  test('uses next open, five-bar nonoverlap and round trip costs with a publication floor', () => {
    const rows = study(bars(5 * MIN_SAMPLE + 1)).rows.map((r) => ({ ...r, score: 4, open: 100, close: 101 }))
    expect(fiveBar(rows.slice(0, -1), 10)).toEqual({ n: MIN_SAMPLE - 1, mean: null, win: null })
    const full = fiveBar(rows, 10)
    expect(full.n).toBe(MIN_SAMPLE)
    expect(full.win).toBe(100)
    expect(full.mean).toBeCloseTo(0.9)
    expect(fiveBar(rows, 150).win).toBe(0)
  })
})
describe('Risk model', () => {
  test('arithmetic drift, median and one-sided loss are distinct', () => {
    const g = gbm(100, 0.2, 252)
    expect(g.mean).toBe(100)
    expect(g.median).toBeCloseTo(100 * Math.exp(-0.02), 7)
    expect(g.high).toBeCloseTo(100 * Math.exp(-0.02 + 0.2 * 1.959964), 4)
    expect(g.loss).toBeCloseTo(100 - 100 * Math.exp(-0.02 - 0.2 * 1.644854), 4)
    expect(g.tail).toBeGreaterThan(g.loss)
    expect(g.outside).toBeCloseTo(0.616, 2)
    expect(gbm(100, 0, 30)).toMatchObject({ mean: 100, median: 100, tail: 0, loss: 0, outside: 0 })
  })
  test('resampling is reproducible and matches only the trailing inputs', () => {
    expect(scenarios(bars(20), 7, 20, 'gbm')).toBeNull()
    const series = bars(100)
    const a = scenarios(series, 14, 60, 'bootstrap')
    expect(a?.cone.length).toBe(15)
    expect(a).toEqual(scenarios(series.slice(-61), 14, 60, 'bootstrap'))
  })
  test('coverage counts only finished nonoverlapping windows', () => {
    expect(coverage(bars(34), 20, 7)).toEqual({ n: 1, inside: null, breach: null })
    const flat = bars(21 + 7 * MIN_SAMPLE).map((b) => ({ ...b, close: 100 }))
    expect(coverage(flat, 20, 7)).toEqual({ n: MIN_SAMPLE, inside: 1, breach: 0 })
  })
})
describe('Quote-dependent tools', () => {
  test('only fresh, same-source post-arm crossings trigger and repeated ticks stay silent', () => {
    const start = evaluate(rule, { ...q, price: 124 }, history, undefined, now)
    expect(start.fire).toBe(false)
    expect(evaluate(rule, q, history, start.next, now).fire).toBe(false)
    const tick = { ...q, timestamp: now + 1 }
    const hit = evaluate(rule, tick, history, start.next, now + 1)
    expect(hit.fire).toBe(true)
    expect(evaluate(rule, { ...tick, source: 'finnhub' }, history, start.next, now + 1).fire).toBe(false)
    expect(evaluate(rule, { ...q, timestamp: now + 2 }, history, { ...hit.next!, hit: false }, now + 2).fire).toBe(
      false,
    )
    expect(evaluate(rule, q, history, start.next, now + COOLDOWN + 1).next).toBeUndefined()
  })
  test('time, basis and history eligibility are independent', () => {
    expect(reading(rule, { ...q, clock: 'receipt' }, history, now)).toBeNull()
    expect(reading(rule, q, history, now - 1)).toBeNull()
    expect(reading({ ...rule, kind: 'Move ≥ %' }, { ...q, changeBasis: 'vendor' }, history, now)).toBeNull()
    const volume = { ...rule, kind: 'Volume ≥ ×' as const }
    expect(reading(volume, q, history, now)).toBe(2)
    expect(reading(volume, { ...q, volumeBasis: 'unspecified' }, history, now)).toBeNull()
    expect(reading(volume, { ...q, previousClose: 1 }, history, now)).toBeNull()
    expect(reading({ ...rule, kind: 'Shock ≥ σ' }, q, history, now)).toBeGreaterThan(0)
    expect(quietAt(Date.parse('2026-06-10T03:00Z'), '22:00', '07:00')).toBe(true)
    expect(quietAt(Date.parse('2026-02-10T12:00Z'), '22:00', '07:00')).toBe(false)
  })
  test('never values missing positions at zero or mixes days or sources', () => {
    const rows = readHoldings('symbol,shares,cost\nSPY,2,100\nQQQ,1,50')
    expect(portfolio(rows, () => q, now).value).toBeNull()
    expect(portfolio(rows, (s) => ({ ...q, symbol: s }), now)).toMatchObject({ cost: 250, value: 375, pnl: 125 })
    expect(portfolio(rows, () => q, now, { SPY: history, QQQ: { ...history, bars: bars(20) } }).value).toBeNull()
    expect(portfolio(rows, () => undefined, now, { SPY: history, QQQ: history }).value).toBeCloseTo(
      3 * q.previousClose!,
    )
  })
})
