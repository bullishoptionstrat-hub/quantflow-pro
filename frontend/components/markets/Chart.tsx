import { useState } from 'react'
import { signedPct } from '@/lib/format'
import { FACTORS } from '@/lib/market/technicals'
import { Plot } from './Plots'
import { Empty, fmt, Stats, type Lab } from './Shared'

const indicators = [
  ['sma20', 'SMA 20', '#fbbf24'],
  ['ema50', 'EMA 50', '#c4b5fd'],
  ['upper', 'BB 20,2', '#60a5fa'],
  ['vwap', 'VWAP 20*', '#f9a8d4'],
  ['rsi', 'RSI 14', '#e2e8f0'],
  ['macd', 'MACD', '#e2e8f0'],
] as const
const ranges = [7, 14, 30, 90, 252, 1260]
export function Chart({ lab }: { lab: Lab }) {
  const { symbol, studies, data, go } = lab
  const [length, setLength] = useState(90)
  const [showCone, setCone] = useState(false)
  const [candles, setCandles] = useState(true)
  const [active, toggle] = useState<string[]>(['sma20', 'ema50', 'rsi', 'macd'])
  const [other, setOther] = useState('')
  const [cursor, select] = useState<number>()
  const st = studies[symbol]
  if (!st) return <Empty lab={lab} />
  const tail = st.rows.slice(-length)
  const comparison = other !== symbol ? studies[other] : undefined
  const map = new Map(comparison?.rows.map((b) => [b.date, b.close]))
  const rows = comparison ? tail.filter((b) => map.has(b.date)) : tail
  const x = rows.map((b) => b.date),
    idx = Math.min(cursor ?? x.length - 1, x.length - 1),
    bar = rows[idx]
  const lines = indicators
    .filter(([key]) => active.includes(key) && key !== 'macd' && key !== 'rsi')
    .map(([key, , color]) => ({ color, values: rows.map((b) => b[key]) }))
  if (active.includes('upper')) lines.push({ color: '#60a5fa', values: rows.map((b) => b.lower) })
  const band = showCone && !comparison ? lab.forecast?.cone : undefined
  const extended = band ? [...x, ...band.slice(1).map((_, i) => '+' + (i + 1) + ' bars')] : x
  const props = { x: extended, cursor: idx, select: (i: number) => select(Math.min(i, rows.length - 1)) }
  const projections = band
    ? (['low', 'high', 'median'] as const).map((field) => ({
        color: '#c4b5fd',
        dashed: true,
        values: [...x.slice(1).map(() => null), ...band.map((b) => b[field])],
      }))
    : []
  const histogram = rows.map((b) => (b.signal === null || b.macd === null ? null : b.macd - b.signal))
  return (
    <section className="mlPanel">
      <div className="mlRow split">
        <h2>
          {symbol}{' '}
          <span>
            Daily · {data[symbol].source} · {rows.length} bars
          </span>
        </h2>
        <div className="mlRow">
          <button onClick={() => go('Scenarios')}>Risk cone</button>
          <button onClick={() => go('Alerts')}>Add alert</button>
        </div>
      </div>
      <div className="mlRow">
        {ranges.map((n, i) => (
          <button
            key={n}
            aria-pressed={n === length}
            onClick={() => {
              setLength(n)
              select(undefined)
            }}
          >
            {['7D', '14D', '30D', '90D', '1Y', '5Y'][i]}
          </button>
        ))}
        <button disabled={!!comparison} aria-pressed={candles && !comparison} onClick={() => setCandles(!candles)}>
          {candles ? 'Candles' : 'Line'}
        </button>
        <button disabled={!lab.forecast || !!comparison} aria-pressed={!!band} onClick={() => setCone(!showCone)}>
          95% cone
        </button>
        <select
          aria-label="Compare another loaded symbol"
          value={comparison ? other : ''}
          onChange={(e) => {
            setOther(e.target.value)
            select(undefined)
          }}
        >
          <option value="">Compare</option>
          {Object.keys(studies)
            .filter((s) => s !== symbol)
            .map((s) => (
              <option key={s}>{s}</option>
            ))}
        </select>
      </div>
      {!comparison && (
        <div className="mlRow">
          {indicators.map(([k, name, color]) => (
            <button
              key={k}
              aria-pressed={active.includes(k)}
              onClick={() => toggle(active.includes(k) ? active.filter((v) => v !== k) : [...active, k])}
            >
              <span style={{ color }}>●</span>
              {name}
            </button>
          ))}
        </div>
      )}
      {!bar || (comparison && rows.length < 2) ? (
        <p>Need two common dates. Try a wider range or another series.</p>
      ) : (
        <>
          <div className="mlRow mono">
            <strong>{bar.date}</strong>
            {comparison ? (
              <>
                <span style={{ color: '#c4b5fd' }}>
                  {symbol} {signedPct(100 * (bar.close / rows[0].close - 1))}
                </span>
                <span style={{ color: '#fbbf24' }}>
                  {other} {signedPct(100 * (map.get(bar.date)! / map.get(x[0])! - 1))}
                </span>
              </>
            ) : (
              <>
                O {fmt(bar.open)} · H {fmt(bar.high)} · L {fmt(bar.low)} · C {fmt(bar.close)} ·{' '}
                {signedPct(bar.changePct)}
              </>
            )}
          </div>
          {comparison ? (
            <>
              <Plot
                {...props}
                label="Closing returns on shared dates"
                dates
                pct
                lines={[
                  { color: '#c4b5fd', values: rows.map((b) => 100 * (b.close / rows[0].close - 1)) },
                  { color: '#fbbf24', values: rows.map((b) => 100 * (map.get(b.date)! / map.get(x[0])! - 1)) },
                ]}
              />
              <p>Percent return from the first common close. Dates without both observations are excluded.</p>
            </>
          ) : (
            <>
              {band && (
                <p>
                  Shaded area after the final close · {lab.days} future bars ·{' '}
                  {lab.model === 'gbm' ? 'zero-drift GBM' : 'block simulation'} · pointwise 95% band and median.
                  Volume and indicators below cover historical dates only.
                </p>
              )}
              <Plot
                {...props}
                band={band}
                bandStart={band ? x.length - 1 : 0}
                dates
                label={symbol + ' daily prices'}
                candles={candles ? rows : undefined}
                lines={[
                  ...(candles ? [] : [{ color: '#e2e8f0', values: rows.map((b) => b.close) }]),
                  ...lines,
                  ...projections,
                ]}
              />
              <div className="mlRow mono">
                Volume {fmt(bar.volume, 0)} · RVOL {fmt(bar.rvol)}
              </div>
              {rows.some((b) => b.volume !== null) && (
                <Plot
                  {...props}
                  label="Daily volumes"
                  height={78}
                  columns={rows.map((b) => b.volume)}
                  colors={rows.map((b) => b.close >= b.open)}
                />
              )}
              {active.includes('rsi') && (
                <>
                  <div className="mono">RSI 14 · {fmt(bar.rsi, 1)}</div>
                  <Plot
                    {...props}
                    label="Relative strength"
                    height={90}
                    limits={[0, 100]}
                    lines={[
                      { color: '#c4b5fd', values: rows.map((b) => b.rsi) },
                      ...[30, 70].map((n) => ({ color: '#64748b', values: x.map(() => n), dashed: true })),
                    ]}
                  />
                </>
              )}
              {active.includes('macd') && (
                <>
                  <div className="mono">
                    MACD 12/26 · {fmt(bar.macd)} / Signal 9 · {fmt(bar.signal)}
                  </div>
                  <Plot
                    {...props}
                    height={102}
                    label="MACD, signal and histogram"
                    columns={histogram}
                    colors={histogram.map((v) => (v ?? 0) > 0)}
                    lines={[
                      { color: '#c4b5fd', values: rows.map((b) => b.macd) },
                      { color: '#fbbf24', values: rows.map((b) => b.signal) },
                    ]}
                  />
                </>
              )}
            </>
          )}
          <label className="mlCursor">
            Inspect day{' '}
            <input
              type="range"
              min="0"
              max={x.length - 1}
              value={idx}
              aria-valuetext={bar.date}
              onChange={(e) => select(Number(e.target.value))}
            />
            <button onClick={() => select(undefined)}>Latest</button>
          </label>
          {!comparison && (
            <>
              <Stats
                items={[
                  ['SMA 20', fmt(bar.sma20)],
                  ['EMA 50', fmt(bar.ema50)],
                  ['Band low', fmt(bar.lower)],
                  ['Band high', fmt(bar.upper)],
                  ['VWAP 20*', fmt(bar.vwap)],
                  ['Score', bar.score === null ? '—' : bar.score + '/5'],
                ]}
              />
              <div className="mlRow">
                {bar.checks.map((ok, i) => (
                  <span key={i} className={ok ? 'up' : 'soft'}>
                    {ok == null ? '—' : ok ? '✓' : '×'} {FACTORS[i]}
                  </span>
                ))}
              </div>
            </>
          )}
          <p>
            Ranges count trading bars, up to the history available. Indicators use all preceding bars. *Rolling
            volume-weighted daily typical price over 20 bars. A dash indicates insufficient inputs.
          </p>
        </>
      )}
    </section>
  )
}
