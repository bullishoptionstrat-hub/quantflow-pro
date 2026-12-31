import { cdf } from '../blackScholes'
import { MIN_SAMPLE } from '../journal'
import type { Bar } from './data'
import { average, deviation } from './technicals'

export const HORIZONS = [7, 14, 30, 90] as const
export const LOOKBACKS = [20, 60, 126, 252] as const
export type Horizon = (typeof HORIZONS)[number]
export type Lookback = (typeof LOOKBACKS)[number]
export const PATHS = 2000
const Z95 = 1.959963984540054
const Z05 = -1.6448536269514729
export function logReturns(bars: Bar[]) {
  return bars.slice(1).map((b, i) => Math.log(b.close / bars[i].close))
}
export function volatility(bars: Bar[], lookback: number) {
  if (bars.length <= lookback) return null
  return deviation(logReturns(bars.slice(-lookback - 1))) * Math.sqrt(252)
}

// dS/S = sigma dW. Arithmetic price drift is zero. The median is lower
// than the mean for positive volatility. Intervals are pointwise, not barriers.
export function gbm(spot: number, sigma: number, days: number) {
  const s = sigma * Math.sqrt(days / 252)
  const m = (-s * s) / 2
  const price = (z: number) => spot * Math.exp(m + s * z)
  const loss = spot - price(Z05)
  const tail = s === 0 ? 0 : Math.max(loss, (spot * (cdf(Z05) - cdf(Z05 - s))) / 0.05)
  const outside = s === 0 ? 0 : cdf((Math.log(0.9) - m) / s) + cdf((m - Math.log(1.1)) / s)
  return { low: price(-Z95), high: price(Z95), median: price(0), mean: spot, loss, tail, outside }
}

// Resample contiguous blocks of five daily log returns, with replacement.
// A fixed seed makes reviewing an export reproducible. Preserve historical drift.
function bootstrap(spot: number, returns: number[], days: number) {
  let seed = 751263
  const draw = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return Math.floor((seed / 4294967296) * (returns.length - 4))
  }
  const prices = Array<number>(PATHS).fill(spot)
  const offsets = Array<number>(PATHS)
  const cone = [gbm(spot, 0, 0)]
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < PATHS; i++) {
      if (d % 5 === 0) offsets[i] = draw()
      prices[i] *= Math.exp(returns[offsets[i] + (d % 5)])
    }
    const sorted = prices.slice().sort((a, b) => a - b)
    const quantile = (p: number) => sorted[Math.ceil(PATHS * p) - 1]
    cone.push({
      low: quantile(0.025),
      high: quantile(0.975),
      median: quantile(0.5),
      mean: average(prices),
      loss: spot - quantile(0.05),
      tail: spot - average(sorted.slice(0, PATHS / 20)),
      outside: prices.filter((p) => Math.abs(p / spot - 1) > 0.1 + 1e-12).length / PATHS,
    })
  }
  return cone
}

export function scenarios(bars: Bar[], days: Horizon, window: Lookback, model: 'gbm' | 'bootstrap') {
  const sigma = volatility(bars, window)
  if (sigma === null) return null
  const spot = bars[bars.length - 1].close
  const cone =
    model === 'gbm'
      ? Array.from({ length: days + 1 }, (_, i) => gbm(spot, sigma, i))
      : bootstrap(spot, logReturns(bars.slice(-window - 1)), days)
  if (!cone.every((row) => Object.values(row).every(Number.isFinite)) || cone.some((row) => row.low <= 0))
    return null
  return { cone, last: cone[days], sigma, spot }
}

// Each forecast is fixed before seeing any of the following horizon's closes.
// Roll forward by a full horizon to avoid reusing outcomes.
export function coverage(bars: Bar[], window: Lookback, days: Horizon) {
  let hits = 0,
    n = 0,
    breaches = 0
  for (let i = window; i + days < bars.length; i += days) {
    const sigma = volatility(bars.slice(i - window, i + 1), window)!
    const expected = gbm(bars[i].close, sigma, days)
    const close = bars[i + days].close
    if (close >= expected.low && close <= expected.high) hits++
    if (bars[i].close - close > expected.loss) breaches++
    n++
  }
  return { n, inside: n >= MIN_SAMPLE ? hits / n : null, breach: n >= MIN_SAMPLE ? breaches / n : null }
}
