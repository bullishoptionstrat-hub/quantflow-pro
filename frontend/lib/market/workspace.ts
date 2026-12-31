import { isSymbol, validHolding, type Holding } from './data'
import { VIEWS, type View } from './commands'
import { RULES, type Rule } from './monitor'

export interface Watch {
  name: string
  symbols: string[]
}
export const TONES = ['Silent', 'Bell', 'Double', 'Pulse'] as const
export interface Workspace {
  version: 1
  lists: Watch[]
  pinned: string[]
  rules: Rule[]
  holdings: Holding[]
  notes: Record<string, string>
  landing: View
  quiet: boolean
  from: string
  to: string
  tone: (typeof TONES)[number]
  vibrate: boolean
}
export function initialWorkspace(): Workspace {
  return {
    version: 1,
    lists: [
      { name: 'Core', symbols: ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMD', 'TSLA', 'AMZN'] },
      { name: 'Futures', symbols: ['ES', 'NQ', 'GC', 'SI'] },
      { name: 'Macro', symbols: ['IWM', 'DIA', 'TLT', 'GLD', 'SLV'] },
    ],
    pinned: ['SPY', 'QQQ', 'ES', 'NQ'],
    rules: [],
    holdings: [],
    notes: {},
    landing: 'Monitor',
    quiet: false,
    from: '22:00',
    to: '07:00',
    tone: 'Silent',
    vibrate: false,
  }
}
function check(test: unknown): asserts test {
  if (!test) throw new Error('Invalid Market Lab backup. Kept the existing workspace.')
}
function symbols(xs: string[], max: number) {
  check(Array.isArray(xs) && xs.length <= max && xs.every(isSymbol) && new Set(xs).size === xs.length)
  return xs
}
export function parseLists(raw: unknown) {
  const data = raw as Workspace
  check(data && data.version === 1 && Array.isArray(data.lists) && data.lists.length && data.lists.length <= 100)
  const lists = data.lists.map((w) => {
    check(w && typeof w.name === 'string' && w.name.trim() && w.name.length <= 40)
    return { name: w.name.trim(), symbols: symbols(w.symbols, 200) }
  })
  check(new Set(lists.map((w) => w.name.toLowerCase())).size === lists.length)
  return { lists, pinned: symbols(data.pinned, 4) }
}
export function validThreshold(kind: Rule['kind'], x: number) {
  return Number.isFinite(x) && Math.abs(x) <= 1e15 && (kind.startsWith('Move') || x > 0)
}
export function parseWorkspace(text: string): Workspace {
  const w: Workspace = JSON.parse(text)
  const lists = parseLists(w)
  check(
    Array.isArray(w.rules) &&
      w.rules.length <= 500 &&
      w.rules.every(
        (r) =>
          r &&
          typeof r.id === 'string' &&
          /^[\w-]{1,80}$/.test(r.id) &&
          isSymbol(r.symbol) &&
          RULES.includes(r.kind) &&
          validThreshold(r.kind, r.threshold) &&
          typeof r.active === 'boolean',
      ),
  )
  check(new Set(w.rules.map((r) => r.id)).size === w.rules.length)
  check(
    Array.isArray(w.holdings) &&
      w.holdings.length <= 500 &&
      w.holdings.every(validHolding) &&
      new Set(w.holdings.map((h) => h.symbol)).size === w.holdings.length,
  )
  check(
    w.notes &&
      typeof w.notes === 'object' &&
      !Array.isArray(w.notes) &&
      Object.entries(w.notes).every(([key, s]) => isSymbol(key) && typeof s === 'string' && s.length <= 12000),
  )
  check(
    [w.from, w.to].every((s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s)) &&
      typeof w.quiet === 'boolean' &&
      typeof w.vibrate === 'boolean' &&
      TONES.includes(w.tone) &&
      VIEWS.includes(w.landing),
  )
  return {
    version: 1,
    ...lists,
    rules: w.rules.map(({ id, symbol, kind, threshold, active }) => ({ id, symbol, kind, threshold, active })),
    holdings: w.holdings.map(({ symbol, cost, shares, sector }) => ({ symbol, cost, shares, sector })),
    notes: w.notes,
    from: w.from,
    to: w.to,
    tone: w.tone,
    quiet: w.quiet,
    vibrate: w.vibrate,
    landing: w.landing,
  }
}
