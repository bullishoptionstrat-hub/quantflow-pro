import { useState } from 'react'
import { Printer } from 'lucide-react'
import { MIN_SAMPLE } from '@/lib/journal'
import { HORIZONS, LOOKBACKS, PATHS, coverage, type Horizon, type Lookback } from '@/lib/market/scenarios'
import { barCsv, consensus, download } from '@/lib/market/data'
import { signedPct } from '@/lib/format'
import { Empty, fmt, percent, Stats, type Lab } from './Shared'
import { Plot } from './Plots'

export function ModelControls({
  lab,
  horizon,
  windowSize,
  model,
}: {
  lab: Lab
  horizon: (v: Horizon) => void
  windowSize: (v: Lookback) => void
  model: (v: Lab['model']) => void
}) {
  return (
    <div className="mlRow">
      <label>
        Horizon{' '}
        <select value={lab.days} onChange={(e) => horizon(Number(e.target.value) as Horizon)}>
          {HORIZONS.map((n) => (
            <option key={n} value={n}>
              {n} bars
            </option>
          ))}
        </select>
      </label>
      <label>
        Lookback{' '}
        <select value={lab.period} onChange={(e) => windowSize(Number(e.target.value) as Lookback)}>
          {LOOKBACKS.map((n) => (
            <option key={n} value={n}>
              {n} returns
            </option>
          ))}
        </select>
      </label>
      <label>
        Model{' '}
        <select value={lab.model} onChange={(e) => model(e.target.value as Lab['model'])}>
          <option value="gbm">Zero-drift GBM</option>
          <option value="bootstrap">Block Monte Carlo</option>
        </select>
      </label>
    </div>
  )
}
export function Cone({ lab }: { lab: Lab }) {
  const { forecast, symbol, days, period, model, data, opinions } = lab
  const [overlay, setOverlay] = useState(false)
  if (!forecast) return <Empty lab={lab} min={period + 1} />
  const { cone, sigma, last, spot } = forecast
  const bars = data[symbol].bars
  const fit = model === 'gbm' ? coverage(bars, period, days) : null
  const target = consensus(opinions, symbol).target
  const ratio = (x: number | null) => percent(x === null ? null : 100 * x)
  return (
    <div className="mlFlow">
      <div className="mlRow split">
        <h2>
          {symbol} · {days}-bar scenarios{' '}
          <span>
            {data[symbol].source} close {fmt(spot)} on {bars.at(-1)!.date}
          </span>
        </h2>
        <span className="mlTag">
          {model === 'gbm' ? 'GBM · zero price drift' : PATHS + ' block paths'} · {period} returns
        </span>
      </div>
      <div className="mlRow mono">
        <span style={{ color: '#c4b5fd' }}>95% pointwise range</span> · Median ·{' '}
        <span style={{ color: '#fbbf24' }}>Mean</span>
        {target !== null && (
          <label>
            <input type="checkbox" checked={overlay} onChange={(e) => setOverlay(e.target.checked)} /> Target{' '}
            {fmt(target)} · separate horizon
          </label>
        )}
      </div>
      <Plot
        label={symbol + ' 95 percent scenario band'}
        x={cone.map((_, i) => (i ? 'Bar ' + i : 'Close'))}
        band={cone}
        dates
        lines={[
          { color: '#a78bfa', values: cone.map((v) => v.high) },
          { color: '#a78bfa', values: cone.map((v) => v.low) },
          { color: '#e2e8f0', values: cone.map((v) => v.median) },
          { color: '#fbbf24', dashed: true, values: cone.map((v) => v.mean) },
          ...(overlay && target !== null
            ? [{ color: '#f9a8d4', dashed: true, values: cone.map(() => target) }]
            : []),
        ]}
      />
      <Stats
        items={[
          ['Lower 2.5%', fmt(last.low)],
          ['Median', fmt(last.median)],
          ['Mean', fmt(last.mean)],
          ['Upper 97.5%', fmt(last.high)],
          ['Annual volatility', ratio(sigma)],
          ['95% VaR', fmt(last.loss)],
          ['Expected shortfall', fmt(last.tail)],
          ['Move over ±10%', ratio(last.outside)],
        ]}
      />
      <p>
        {model === 'gbm'
          ? 'Geometric Brownian motion assumes constant volatility and zero expected price change. The median can fall below the starting price.'
          : 'Seeded Monte Carlo resamples overlapping blocks of five consecutive historical log returns. Historical drift is retained.'}{' '}
        252 bars per year. Loss metrics use price units for one long unit at the horizon. The band applies to each
        date separately. Outcomes can exceed it.
      </p>
      {fit && (
        <div className="mlInset">
          <h3>Historical coverage · {fit.n} non-overlapping windows</h3>
          <p>
            {fit.inside === null
              ? 'Rates withheld until ' + MIN_SAMPLE + ' windows.'
              : ratio(fit.inside) + ' inside the 95% band · ' + ratio(fit.breach) + ' exceeded 95% VaR.'}{' '}
            Each test used only returns available at its start. Assumes consecutive daily rows. Gaps and splits can
            distort these statistics.
          </p>
        </div>
      )}
    </div>
  )
}
export function Brief({ lab }: { lab: Lab }) {
  const { w, symbol, studies, opinions, patch, data, forecast, go } = lab
  const valuation = lab.fundamentals[symbol]
  const opinion = consensus(opinions, symbol)
  const st = studies[symbol],
    last = st?.last,
    series = data[symbol]
  const [count, show] = useState(10)
  const note = w.notes[symbol] ?? ''
  return (
    <article className="mlPanel mlReport">
      <div className="mlRow split">
        <h2>QuantFlow Pro · {symbol} research brief</h2>
        <div className="mlRow noPrint">
          {series?.source === 'CSV' && (
            <button onClick={() => download(symbol + '-daily.csv', barCsv(symbol, series.bars))}>Daily CSV</button>
          )}
          {series?.source !== 'Twelve Data' && (
            <button className="primary" onClick={() => window.print()}>
              <Printer size={15} />
              Print / PDF
            </button>
          )}
        </div>
      </div>
      {series?.source === 'Twelve Data' && (
        <p>Provider history is for on-screen research only. Load your own CSV for downloads and print.</p>
      )}
      {last ? (
        <>
          <p>
            Completed daily prices · {series.source} · {series.bars[0].date} to {last.date} · {series.bars.length}{' '}
            bars
          </p>
          <Stats
            items={[
              ['Close', fmt(last.close)],
              ['Net change', fmt(last.change)],
              ['Return', signedPct(last.changePct)],
              ['Volume', fmt(last.volume, 0)],
              ['Session low / high', fmt(last.low) + ' / ' + fmt(last.high)],
              ['252-bar low / high', fmt(st.range?.low) + ' / ' + fmt(st.range?.high)],
              ['RSI 14', fmt(last.rsi, 1)],
              ['Relative volume', fmt(last.rvol)],
            ]}
          />
          {forecast ? (
            <Cone lab={lab} />
          ) : (
            <p>Risk study needs at least {lab.period + 1} valid consecutive bars.</p>
          )}
        </>
      ) : (
        <Empty lab={lab} />
      )}
      {valuation && (
        <>
          <h2>
            Valuation <span>Imported · {valuation.date}</span>
          </h2>
          <Stats
            items={[
              ['Market cap (USD)', fmt(valuation.marketCap, 0)],
              ['Trailing P/E', fmt(valuation.pe)],
            ]}
          />
        </>
      )}
      <section className="mlFlow">
        <div className="mlRow split">
          <h2>
            Analyst history <span>Imported coverage only</span>
          </h2>
          <button className="noPrint" onClick={() => go('Data')}>
            Load ratings
          </button>
        </div>
        {opinion.count ? (
          <>
            <p>
              Latest observation per firm · {opinion.count} firms · latest report {opinion.history[0].date}.
              Targets may use different time horizons and may be stale.
            </p>
            <Stats
              items={[
                ['Buy / hold / sell', opinion.counts.join(' / ')],
                ['Mean target', fmt(opinion.target)],
                ['Low', fmt(opinion.low)],
                ['High', fmt(opinion.high)],
              ]}
            />
            <div className="mlScroll">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Firm</th>
                    <th>Rating</th>
                    <th>Target</th>
                  </tr>
                </thead>
                <tbody>
                  {opinion.history.slice(0, count).map((o, i) => (
                    <tr key={i}>
                      <td>{o.date}</td>
                      <td>{o.firm}</td>
                      <td>{o.rating}</td>
                      <td>{fmt(o.target)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {opinion.history.length > count && (
              <button className="noPrint" onClick={() => show(count + 20)}>
                More reports
              </button>
            )}
          </>
        ) : (
          <p>No ratings loaded for {symbol}.</p>
        )}
      </section>
      <h2>Research notes</h2>
      <textarea
        className="noPrint"
        aria-label={'Research notes for ' + symbol}
        placeholder="Invalidation, evidence, confirmation and risks"
        maxLength={12000}
        rows={5}
        value={note}
        onChange={(e) => patch({ notes: { ...w.notes, [symbol]: e.target.value } })}
      />
      <p className="printOnly">{note || 'No notes.'}</p>
      <p>Statistical research only. These scenarios and historical scores do not establish a trading edge.</p>
    </article>
  )
}
