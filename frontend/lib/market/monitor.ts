import { isStale } from '../spotQuotes'
import type { SpotQuote } from '../types'
import { todayEt, type Holding, type Series } from './data'
import { volatility } from './scenarios'
import { average } from './technicals'

export const RULES = ['Price above', 'Price below', 'Move ≥ %', 'Move ≤ %', 'Volume ≥ ×', 'Shock ≥ σ'] as const
export interface Rule {
  id: string
  symbol: string
  kind: (typeof RULES)[number]
  threshold: number
  active: boolean
}
export interface Seen {
  time: number
  hit: boolean
  fired?: number
  source: string
}
export interface Notice {
  time: number
  text: string
  muted: boolean
}
export const COOLDOWN = 5 * 60_000
export const minuteEt = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
export function quietAt(ms: number, start: string, end: string) {
  const hm = minuteEt(ms)
  return start < end ? hm >= start && hm < end : hm >= start || hm < end
}
export function stamp(q?: SpotQuote) {
  if (!q || !q.timestamp || q.clock === 'receipt' || q.timestamp > Date.now() || !Number.isFinite(q.timestamp))
    return 'Time unknown'
  return todayEt(q.timestamp) + ' ' + minuteEt(q.timestamp) + ' ET'
}
export function reading(rule: Rule, quote: SpotQuote | undefined, series: Series | undefined, now: number) {
  if (
    !quote ||
    quote.clock !== 'vendor' ||
    isStale(quote, now) ||
    quote.symbol !== rule.symbol ||
    !Number.isFinite(quote.price) ||
    quote.price <= 0
  )
    return null
  if (rule.kind === 'Price above' || rule.kind === 'Price below') return quote.price
  if (
    quote.changeBasis !== 'close' ||
    !quote.previousClose ||
    quote.previousClose <= 0 ||
    !Number.isFinite(quote.previousClose) ||
    !Number.isFinite(quote.changePct)
  )
    return null
  if (rule.kind === 'Move ≥ %' || rule.kind === 'Move ≤ %') return quote.changePct
  const bars = series?.bars
  const prior = bars?.at(-1)
  if (
    !bars ||
    !prior ||
    prior.date >= todayEt(quote.timestamp) ||
    Date.parse(todayEt(quote.timestamp)) - Date.parse(prior.date) > 5 * 86400000 ||
    Math.abs(prior.close - quote.previousClose) > 0.005
  )
    return null
  if (rule.kind === 'Volume ≥ ×') {
    if (
      quote.volumeBasis !== 'daily' ||
      quote.volume === null ||
      !Number.isFinite(quote.volume) ||
      quote.volume < 0 ||
      bars.length < 20 ||
      bars.slice(-20).some((b) => b.volume === null)
    )
      return null
    const adv = average(bars.slice(-20).map((b) => b.volume!))
    return adv > 0 ? quote.volume / adv : null
  }
  const sigma = volatility(bars, 20)
  return sigma ? (Math.abs(Math.log(quote.price / prior.close)) * Math.sqrt(252)) / sigma : null
}

export function evaluate(
  rule: Rule,
  q: SpotQuote | undefined,
  series: Series | undefined,
  old: Seen | undefined,
  now: number,
) {
  const value = reading(rule, q, series, now)
  if (!rule.active || !q || value === null) return { next: undefined, fire: false }
  if (old && q.source === old.source && q.timestamp <= old.time) return { next: old, fire: false }
  const hit =
    rule.kind === 'Price below'
      ? value < rule.threshold
      : rule.kind === 'Move ≤ %'
        ? value <= rule.threshold
        : rule.kind === 'Price above'
          ? value > rule.threshold
          : value >= rule.threshold
  // The first reading (including after an outage) only arms the rule.
  const fire =
    !!old &&
    !old.hit &&
    hit &&
    old.source === q.source &&
    q.timestamp - old.time <= COOLDOWN &&
    (old.fired === undefined || now - old.fired >= COOLDOWN)
  return { next: { hit, time: q.timestamp, source: q.source, fired: fire ? now : old?.fired }, fire }
}

export function portfolio(
  holdings: Holding[],
  quote: (symbol: string) => SpotQuote | undefined,
  now: number,
  closes?: Record<string, Series>,
) {
  const date = closes?.[holdings[0]?.symbol]?.bars.at(-1)?.date
  const rows = holdings.map((h) => {
    const q = quote(h.symbol)
    const cost = h.cost * h.shares
    const bar = closes?.[h.symbol]?.bars.at(-1)
    const value = closes
      ? bar && bar.date === date
        ? bar.close * h.shares
        : null
      : q &&
          q.symbol === h.symbol &&
          q.clock === 'vendor' &&
          q.price > 0 &&
          Number.isFinite(q.price) &&
          !isStale(q, now)
        ? q.price * h.shares
        : null
    return {
      ...h,
      costBasis: cost,
      price: value !== null ? value / h.shares : null,
      value,
      pnl: value === null ? null : value - cost,
      q,
    }
  })
  const cost = rows.reduce((a, h) => a + h.costBasis, 0)
  const missing = rows.filter((h) => h.value === null).length
  const value = missing || !rows.length ? null : rows.reduce((a, h) => a + h.value!, 0)
  const sectors = new Map<string, number>()
  if (value !== null)
    for (const h of rows) sectors.set(h.sector, (sectors.get(h.sector) ?? 0) + (h.value! / value) * 100)
  return {
    rows,
    date,
    missing,
    value,
    cost,
    pnl: value === null ? null : value - cost,
    sectors: Array.from(sectors).sort((a, b) => b[1] - a[1]),
  }
}
