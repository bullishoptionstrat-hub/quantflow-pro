import { numCell, textCell } from '../replayCsv'

export interface Bar {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number | null
}
export interface Series {
  source: 'CSV' | 'Twelve Data'
  bars: Bar[]
}
export interface Holding {
  symbol: string
  shares: number
  cost: number
  sector: string
}
export interface Valuation {
  symbol: string
  date: string
  marketCap: number
  pe: number | null
}
export interface Opinion {
  symbol: string
  date: string
  firm: string
  rating: 'buy' | 'hold' | 'sell'
  target: number
}
export const SYMBOL = /^[A-Z][A-Z0-9]{0,11}(?:[./=-][A-Z0-9]{1,6})?$/
export const MAX_BYTES = 4_000_000
export const isSymbol = (s: unknown): s is string => typeof s === 'string' && SYMBOL.test(s)
export const isoDate = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s
export function todayEt(at = Date.now()) {
  return new Date(at).toLocaleDateString('sv-SE', { timeZone: 'America/New_York' })
}
export function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 1e15
}
export function decimal(s: string) {
  return /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(s.trim()) ? Number(s) : NaN
}
function requireField(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error(label)
}

// Permit quoted cells, escaped quotes and commas. These flat schemas have no
// multiline fields. An unsupported row rejects the complete import.
function fields(line: string): string[] {
  const values: string[] = []
  const cell = /(?:^|,)("(?:[^"]|"")*"|[^",]*)(?=,|$)/g
  let offset = 0
  while (offset < line.length) {
    const match = cell.exec(line)
    requireField(
      match && match.index === offset && cell.lastIndex > offset,
      'Invalid CSV quoting or missing first field.',
    )
    offset = cell.lastIndex
    const raw = match[1]
    values.push((raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw).trim())
  }
  return values
}
function records(text: string, required: string[], optional: string[] = []) {
  requireField(text.length <= MAX_BYTES, 'CSV exceeds 4 MB.')
  const lines = text
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r\n|\r|\n/)
  const header = fields(lines.shift()!.toLowerCase()).map((k) => (k === 'ticker' ? 'symbol' : k))
  requireField(
    required.every((k) => header.includes(k)) &&
      new Set(header).size === header.length &&
      header.every((k) => [...required, ...optional].includes(k)),
    'Expected ' + required.join(',') + (optional.length ? ' and optional ' + optional.join(',') : ''),
  )
  requireField(lines.length && lines.length <= 50000, 'Expected 1–50,000 rows.')
  return lines.map((line, i) => {
    const values = fields(line)
    requireField(values.length === header.length, 'Check field count on line ' + (i + 2))
    return Object.fromEntries(header.map((k, j) => [k, values[j]])) as Record<string, string>
  })
}

export function validateBars(input: Bar[], before = todayEt()): Bar[] {
  requireField(
    Array.isArray(input) && input.length > 0 && input.length <= 3000,
    'Expected 1–3,000 daily candles per symbol.',
  )
  let prior = ''
  for (const b of input) {
    requireField(
      b && typeof b.date === 'string' && isoDate(b.date) && b.date < before && b.date > prior,
      'Supply unique completed dates before ' + before + ' ET. Check ' + b?.date,
    )
    requireField(
      [b.open, b.high, b.low, b.close].every(positive) &&
        b.low <= Math.min(b.open, b.close) &&
        b.high >= Math.max(b.open, b.close) &&
        (b.volume === null || b.volume === 0 || positive(b.volume)),
      'Invalid OHLCV at ' + b.date,
    )
    prior = b.date
  }
  return input
}
export function readBars(text: string, selected: string, before = todayEt()): Record<string, Series> {
  const groups: Record<string, Series> = {}
  const rows = records(text, ['date', 'open', 'high', 'low', 'close'], ['volume', 'symbol'])
  rows.forEach((r, i) => {
    const symbol = (r.symbol ?? selected).toUpperCase()
    requireField(isSymbol(symbol), 'Invalid symbol on line ' + (i + 2))
    const series = (groups[symbol] ??= { source: 'CSV', bars: [] })
    series.bars.push({
      date: r.date,
      open: decimal(r.open),
      high: decimal(r.high),
      low: decimal(r.low),
      close: decimal(r.close),
      volume: r.volume ? decimal(r.volume) : null,
    })
  })
  for (const series of Object.values(groups))
    validateBars(
      series.bars.sort((a, b) => a.date.localeCompare(b.date)),
      before,
    )
  return groups
}
export function barCsv(symbol: string, bars: Bar[]) {
  return [
    'symbol,date,open,high,low,close,volume',
    ...bars.map((b) =>
      [textCell(symbol), textCell(b.date), ...[b.open, b.high, b.low, b.close, b.volume].map(numCell)].join(','),
    ),
  ].join('\n')
}

export function validHolding(h: Holding): boolean {
  return (
    !!h &&
    isSymbol(h.symbol) &&
    /^[A-Z][A-Z0-9.-]{0,9}$/.test(h.symbol) &&
    !['ES', 'NQ', 'GC', 'SI', 'MES', 'MNQ', 'CL', 'SPX', 'NDX', 'VIX'].includes(h.symbol) &&
    positive(h.shares) &&
    positive(h.cost) &&
    typeof h.sector === 'string' &&
    !!h.sector.trim() &&
    h.sector.length <= 60 &&
    !/[\r\n]/.test(h.sector)
  )
}
export function readHoldings(text: string): Holding[] {
  const seen = new Set<string>()
  return records(text, ['symbol', 'shares', 'cost'], ['sector']).map((r, i) => {
    const h = {
      symbol: r.symbol.toUpperCase(),
      shares: decimal(r.shares),
      cost: decimal(r.cost),
      sector: r.sector || 'Other',
    }
    requireField(validHolding(h) && !seen.has(h.symbol), 'Invalid or repeated holding on line ' + (i + 2))
    seen.add(h.symbol)
    return h
  })
}
export function holdingsCsv(rows: Holding[]) {
  return [
    'symbol,shares,cost,sector',
    ...rows.map((r) => [textCell(r.symbol), numCell(r.shares), numCell(r.cost), textCell(r.sector)].join(',')),
  ].join('\n')
}
export function readValuations(text: string) {
  const result: Record<string, Valuation> = {}
  const today = todayEt()
  records(text, ['symbol', 'date', 'market_cap', 'pe']).forEach((r, i) => {
    const symbol = r.symbol.toUpperCase()
    const marketCap = decimal(r.market_cap)
    const pe = r.pe ? decimal(r.pe) : null
    requireField(
      isSymbol(symbol) &&
        !result[symbol] &&
        isoDate(r.date) &&
        r.date <= today &&
        positive(marketCap) &&
        (pe === null || positive(pe)),
      'Invalid or repeated valuation on line ' + (i + 2),
    )
    result[symbol] = { symbol, date: r.date, marketCap, pe }
  })
  return result
}
export function readOpinions(text: string): Opinion[] {
  const seen = new Set<string>()
  const today = todayEt()
  return records(text, ['symbol', 'date', 'firm', 'rating', 'target']).map((r, i) => {
    const symbol = r.symbol.toUpperCase(),
      target = decimal(r.target),
      rating = r.rating.toLowerCase()
    const key = [symbol, r.date, r.firm.toLowerCase()].join('|')
    requireField(
      isSymbol(symbol) &&
        isoDate(r.date) &&
        r.date <= today &&
        positive(target) &&
        r.firm &&
        r.firm.length <= 90 &&
        !seen.has(key) &&
        (rating === 'buy' || rating === 'hold' || rating === 'sell'),
      'Invalid or repeated analyst observation on line ' + (i + 2),
    )
    seen.add(key)
    return { symbol, target, firm: r.firm, date: r.date, rating }
  })
}
export function consensus(opinions: Opinion[], symbol: string) {
  const history = opinions.filter((o) => o.symbol === symbol).sort((a, b) => b.date.localeCompare(a.date))
  const byFirm = new Map<string, Opinion>()
  for (const row of history) if (!byFirm.has(row.firm.toLowerCase())) byFirm.set(row.firm.toLowerCase(), row)
  const rows = Array.from(byFirm.values())
  const targets = rows.map((r) => r.target)
  return {
    history,
    count: rows.length,
    target: rows.length ? targets.reduce((a, b) => a + b, 0) / rows.length : null,
    low: rows.length ? Math.min(...targets) : null,
    high: rows.length ? Math.max(...targets) : null,
    counts: ['buy', 'hold', 'sell'].map((k) => rows.filter((o) => o.rating === k).length),
  }
}
export function download(filename: string, text: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(
    new Blob([text], { type: filename.endsWith('.json') ? 'application/json' : 'text/csv;charset=utf-8' }),
  )
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
