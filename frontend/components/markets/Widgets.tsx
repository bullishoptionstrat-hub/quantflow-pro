import { useMemo } from 'react'
import { consensus } from '@/lib/market/data'
import { scenarios } from '@/lib/market/scenarios'
import { signedPct } from '@/lib/format'
import { Plot, Spark } from './Plots'
import { Quote, fmt, percent, type Lab } from './Shared'

export function Widgets({ lab }: { lab: Lab }) {
  const { data, w, symbol, studies, feed, now, opinions, go, period, days, forecast } = lab
  const history = data[symbol]
  const st = studies[symbol]
  const mc = useMemo(() => (history ? scenarios(history.bars, 90, period, 'bootstrap') : null), [history, period])
  const rating = useMemo(() => consensus(opinions, symbol), [opinions, symbol])
  const load = <button onClick={() => go('Data')}>Load daily bars</button>
  return (
    <div className="mlColumns">
      <section className="mlPanel">
        <h2>
          Quick glance <span>Board quotes</span>
        </h2>
        {w.pinned.map((s) => (
          <div key={s} className="mlRow split">
            <button className="mlLink" onClick={() => go('Chart', s)}>
              {s}
            </button>
            <Quote q={feed.quote(s)} now={now} />
          </div>
        ))}
        <button onClick={() => go('Monitor')}>Manage pins</button>
      </section>
      <section className="mlPanel">
        <h2>
          Futures <span>Loaded daily closes</span>
        </h2>
        {['ES', 'NQ', 'GC', 'SI'].map((s) => {
          const b = studies[s]?.last
          return (
            <div key={s} className="mlRow split">
              <button className="mlLink" onClick={() => go(b ? 'Chart' : 'Data', s)}>
                {s}
              </button>
              {b ? (
                <span className="mono">
                  {b.date} · {fmt(b.close)} · {signedPct(b.changePct)}
                </span>
              ) : (
                <button onClick={() => go('Data', s)}>Load {s}</button>
              )}
            </div>
          )
        })}
      </section>
      <section className="mlPanel">
        <h2>
          {symbol} · Candles <span>{st?.last?.date}</span>
        </h2>
        {st?.last ? (
          <>
            <div className="mlSpark">
              <Spark rows={st.rows} />
            </div>
            <p>
              Close {fmt(st.last.close)} · RSI {fmt(st.last.rsi, 1)} · RVOL {fmt(st.last.rvol)}
            </p>
            <p>
              252-bar range · {fmt(st.range?.low)} – {fmt(st.range?.high)}
            </p>
            <button onClick={() => go('Chart')}>Full chart</button>
          </>
        ) : (
          load
        )}
      </section>
      <section className="mlPanel">
        <h2>
          {symbol} · Analyst mix <span>Imported</span>
        </h2>
        {rating.count ? (
          <>
            {rating.counts.map((n, i) => (
              <div key={i} className="mlRow split">
                {['Buy', 'Hold', 'Sell'][i]} <progress value={n} max={rating.count} />
                {n}
              </div>
            ))}
            <p>
              Mean target {fmt(rating.target)} · latest report {rating.history[0].date}
            </p>
            <button onClick={() => go('Brief')}>Read reports</button>
          </>
        ) : (
          <button onClick={() => go('Data')}>Load ratings</button>
        )}
      </section>
      <section className="mlPanel">
        <h2>{symbol} · 90-bar Monte Carlo</h2>
        {mc ? (
          <>
            <Plot
              label="90-bar historical block simulation"
              height={130}
              dates
              x={mc.cone.map((_, i) => (i ? 'Bar ' + i : 'Close'))}
              band={mc.cone}
              lines={[{ color: '#c4b5fd', values: mc.cone.map((p) => p.median) }]}
            />
            <p>
              95% range {fmt(mc.last.low)} – {fmt(mc.last.high)} · {percent(mc.last.outside * 100)} beyond ±10% at
              bar 90.
            </p>
            <small>
              {st.last?.date} · {period} returns · five-bar blocks
            </small>
          </>
        ) : (
          load
        )}
      </section>
      <section className="mlPanel">
        <h2>
          {symbol} · Risk{' '}
          <span>
            {days} bars · {lab.model === 'gbm' ? 'GBM' : 'Block simulation'}
          </span>
        </h2>
        {forecast ? (
          <>
            <p>95% VaR · {fmt(forecast.last.loss)} price units per long unit</p>
            <p>Expected shortfall · {fmt(forecast.last.tail)}</p>
            <p>Annual volatility · {percent(forecast.sigma * 100)}</p>
            <small>
              {st.last?.date} · {period} returns · Model estimates only
            </small>
            <button onClick={() => go('Scenarios')}>Adjust model</button>
          </>
        ) : (
          load
        )}
      </section>
    </div>
  )
}
