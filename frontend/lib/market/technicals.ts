import { MIN_SAMPLE } from '../journal'
import type { Bar } from './data'

type Reading = number | null
export const average = (values: number[]) => values.reduce((sum, x) => sum + x, 0) / values.length
export function deviation(values: number[], sample = true) {
  const center = average(values)
  return Math.sqrt(values.reduce((sum, x) => sum + (x - center) ** 2, 0) / (values.length - (sample ? 1 : 0)))
}

function ema(rows: Reading[], period: number): Reading[] {
  let old: Reading = null
  const seed: number[] = []
  return rows.map((x) => {
    if (x === null) return null
    if (old === null) {
      seed.push(x)
      if (seed.length === period) old = average(seed)
    } else old += ((x - old) * 2) / (period + 1)
    return old
  })
}

export function study(bars: Bar[]) {
  const closes = bars.map((b) => b.close)
  const short = ema(closes, 12),
    long = ema(closes, 26),
    ema50 = ema(closes, 50)
  const macd = short.map((s, i) => (s !== null && long[i] !== null ? s - long[i]! : null))
  const signal = ema(macd, 9)
  let gains = 0,
    losses = 0
  const widths: number[] = []
  const trend: Reading[] = []
  const rows = bars.map((b, i) => {
    const change = i ? b.close - closes[i - 1] : null
    const changePct = change === null ? null : (change / closes[i - 1]) * 100
    if (change !== null) {
      const up = Math.max(0, change),
        down = Math.max(0, -change)
      gains = i <= 14 ? gains + up / 14 : (13 * gains + up) / 14
      losses = i <= 14 ? losses + down / 14 : (13 * losses + down) / 14
    }
    const rsi = i < 14 ? null : gains + losses === 0 ? 50 : (100 * gains) / (gains + losses)
    const window = bars.slice(Math.max(0, i - 19), i + 1)
    const last20 = window.map((x) => x.close)
    const sma20 = i >= 19 ? average(last20) : null
    const distance = i >= 19 ? deviation(last20, false) * 2 : null
    const upper = sma20 !== null && distance !== null ? sma20 + distance : null
    const lower = sma20 !== null && distance !== null ? sma20 - distance : null
    // Rolling VWAP proxy uses one (H+L+C)/3 per day. Never call it tick VWAP.
    const volume =
      sma20 !== null && window.every((x) => x.volume !== null)
        ? window.reduce((sum, x) => sum + x.volume!, 0)
        : null
    const vwap = volume
      ? window.reduce((sum, x) => sum + ((x.high + x.low + x.close) / 3) * x.volume!, 0) / volume
      : null
    const prior = bars.slice(Math.max(0, i - 20), i)
    const adv = i >= 20 && prior.every((x) => x.volume !== null) ? average(prior.map((x) => x.volume!)) : null
    const rvol = adv && b.volume !== null ? b.volume / adv : null
    const width = distance !== null && sma20 !== null ? (2 * distance) / sma20 : null
    const squeeze =
      width === null || widths.length < 60 ? null : width <= widths.slice(-60).sort((a, b) => a - b)[5]
    if (width !== null) widths.push(width)
    const sma50 = i >= 49 ? average(closes.slice(i - 49, i + 1)) : null
    const sma200 = i >= 199 ? average(closes.slice(i - 199, i + 1)) : null
    const diff = sma50 !== null && sma200 !== null ? sma50 - sma200 : null
    const prev = trend[i - 1]
    const cross =
      diff === null || prev == null
        ? null
        : prev <= 0 && diff > 0
          ? 'Golden'
          : prev >= 0 && diff < 0
            ? 'Death'
            : 'None'
    trend.push(diff)
    const checks = [
      sma20 === null ? null : b.close > sma20,
      diff === null ? null : diff > 0,
      rsi === null ? null : rsi >= 50,
      signal[i] === null ? null : macd[i]! > signal[i]!,
      rvol === null ? null : rvol >= 1.5,
    ]
    const score = checks.includes(null) ? null : checks.filter(Boolean).length
    return {
      ...b,
      change,
      changePct,
      rsi,
      vwap,
      rvol,
      adv,
      sma20,
      sma50,
      sma200,
      ema50: ema50[i],
      macd: macd[i],
      signal: signal[i],
      upper,
      lower,
      squeeze,
      cross,
      checks,
      score,
    }
  })
  const year = bars.slice(-252)
  const range =
    year.length === 252
      ? { high: Math.max(...year.map((b) => b.high)), low: Math.min(...year.map((b) => b.low)) }
      : null
  return { rows, last: rows.at(-1), range }
}
export type Study = ReturnType<typeof study>
export const FACTORS = ['Close > SMA20', 'SMA50 > SMA200', 'RSI ≥ 50', 'MACD > signal', 'RVOL ≥ 1.5×']

// After a completed bar scores 4 or 5, measure from the following open to
// the fifth close. Never count the same holding period twice. No score tuning.
export function fiveBar(rows: Study['rows'], roundTripBps: number) {
  const returns: number[] = []
  for (let i = 0; i + 5 < rows.length; i++) {
    if ((rows[i].score ?? -1) < 4) continue
    returns.push(100 * (rows[i + 5].close / rows[i + 1].open - 1) - roundTripBps / 100)
    i += 4
  }
  const n = returns.length
  return {
    n,
    win: n >= MIN_SAMPLE ? (100 * returns.filter((x) => x > 0).length) / n : null,
    mean: n >= MIN_SAMPLE ? average(returns) : null,
  }
}
