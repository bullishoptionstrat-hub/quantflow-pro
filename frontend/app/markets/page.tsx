'use client'

import { Suspense, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Activity, RefreshCw, Search } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useSpotQuotes } from '@/lib/spotQuotes'
import { consensus, isSymbol, readBars, type Opinion, type Series, type Valuation } from '@/lib/market/data'
import { DIRECTORY, marketCommand, VIEWS, type View } from '@/lib/market/commands'
import { initialWorkspace, parseWorkspace, type Workspace } from '@/lib/market/workspace'
import { scenarios, type Horizon, type Lookback } from '@/lib/market/scenarios'
import { study } from '@/lib/market/technicals'
import { Alerts, useAlerts } from '@/components/markets/Alerts'
import { Chart } from '@/components/markets/Chart'
import { DataPanel } from '@/components/markets/DataPanel'
import { Monitor } from '@/components/markets/Monitor'
import { Portfolio } from '@/components/markets/Portfolio'
import { Widgets } from '@/components/markets/Widgets'
import { Spark } from '@/components/markets/Plots'
import { Brief, Cone, ModelControls } from '@/components/markets/Research'
import { fmt, ImportFile, Pin, Quote, type Lab } from '@/components/markets/Shared'
import './market.css'

function Session() {
  const [account, setAccount] = useState<string | null>()
  useEffect(() => {
    let current = true,
      updated = false
    const { data } = supabase.auth.onAuthStateChange((_, s) => {
      if (current) {
        updated = true
        setAccount(s?.user.id ?? null)
      }
    })
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (current && !updated) setAccount(data.session?.user.id ?? null)
      })
      .catch(() => {
        if (current && !updated) setAccount(null)
      })
    return () => {
      current = false
      data.subscription.unsubscribe()
    }
  }, [])
  if (account === undefined) return <h1>Market Lab</h1>
  return <WorkspaceView key={account ?? 'local'} account={account} />
}
function WorkspaceView({ account }: { account: string | null }) {
  const storageKey = 'qf:market:1:' + (account ?? 'local')
  const [loaded] = useState(() => {
    try {
      const text = localStorage.getItem(storageKey)
      return { w: text === null ? initialWorkspace() : parseWorkspace(text), safe: true }
    } catch {
      return { w: initialWorkspace(), safe: false }
    }
  })
  const [saved, setSaved] = useState(loaded.safe)
  const [w, setW] = useState(loaded.w)
  const [message, status] = useState('')
  function patch(partial: Partial<Workspace>) {
    setW((prev) => ({ ...prev, ...partial }))
  }
  useEffect(() => {
    if (!loaded.safe || w === loaded.w) return
    try {
      localStorage.setItem(storageKey, JSON.stringify(w))
      setSaved(true)
    } catch {
      setSaved(false)
    }
  }, [w, loaded, storageKey])
  const params = useSearchParams()
  const requested = params.get('symbol')?.trim().toUpperCase()
  const symbol = isSymbol(requested) ? requested : 'SPY'
  const view = VIEWS.find((v) => v.toLowerCase() === params.get('view')?.toLowerCase()) ?? loaded.w.landing
  const [query, setQuery] = useState('')
  const [index, choose] = useState(0)
  const scanning = params.get('scan') === '1'
  const [data, setData] = useState<Record<string, Series>>({})
  const [fundamentals, setFundamentals] = useState<Record<string, Valuation>>({})
  const [opinions, setOpinions] = useState<Opinion[]>([])
  const [days, horizon] = useState<Horizon>(14)
  const [period, windowSize] = useState<Lookback>(60)
  const [model, setModel] = useState<Lab['model']>('gbm')
  const [, tick] = useState(0)
  // A quote can arrive between timer ticks. Age it against the render clock.
  const now = Date.now()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [])
  const feed = useSpotQuotes()
  const studies = useMemo(
    () => Object.fromEntries(Object.entries(data).map(([s, h]) => [s, study(h.bars)])),
    [data],
  )
  const forecast = useMemo(
    () => (data[symbol] ? scenarios(data[symbol].bars, days, period, model) : null),
    [symbol, data, days, period, model],
  )
  const targets = useMemo(() => consensus(opinions, symbol), [symbol, opinions])
  function go(tab: View, sym = symbol, scan = false) {
    if (!isSymbol(sym)) return
    const link =
      '/markets/?view=' + tab.toLowerCase() + '&symbol=' + encodeURIComponent(sym) + (scan ? '&scan=1' : '')
    if (location.pathname + location.search !== link) history.pushState(null, '', link)
    if (tab !== view && window.scrollY > 180) window.scrollTo(0, 0)
    status('')
  }
  const lab: Lab = {
    w,
    symbol,
    fundamentals,
    data,
    studies,
    feed,
    now,
    opinions,
    patch,
    status,
    go,
    days,
    period,
    model,
    forecast,
  }
  const alerts = useAlerts(lab)
  function load(series: Record<string, Series>) {
    const symbols = Object.keys(series)
    if (
      Object.keys({ ...data, ...series }).length > 80 ||
      Object.values({ ...data, ...series }).reduce((n, h) => n + h.bars.length, 0) > 60000
    )
      return status('Session limit is 80 series or 60,000 bars. Clear history before retrying.')
    if (symbols.some((s) => data[s]) && !confirm('Replace the loaded series for matching symbols?')) return
    setData((prev) => ({ ...prev, ...series }))
    go('Chart', symbols.includes(symbol) ? symbol : symbols[0])
    status(
      'Loaded ' +
        symbols.length +
        ' series. Use Monitor → Edit lists → Add loaded symbols to scan the whole file.',
    )
  }
  const historyImport = (text: string) => load(readBars(text, symbol))
  const board = feed.panel
  const list = Array.from(
    new Set([
      ...Object.keys(DIRECTORY),
      ...Object.keys(data),
      ...w.lists.flatMap((l) => l.symbols),
      ...(board.status === 'ok' ? board.data.map((q) => q.symbol) : []),
    ]),
  )
  const last = studies[symbol]?.last
  return (
    <div
      className={'marketLab' + (view === 'Brief' && data[symbol]?.source !== 'Twelve Data' ? ' printable' : '')}
    >
      <header className="mlRow split noPrint">
        <div>
          <h1>Market Lab</h1>
          <div className="mlRow soft">
            <Activity size={14} />{' '}
            {board.status === 'ok' ? board.data.length + ' board quotes' : 'Board ' + board.status} ·{' '}
            {Object.keys(data).length} daily series · ET
          </div>
        </div>
        <form
          className="mlRow"
          onSubmit={(e) => {
            e.preventDefault()
            const action = marketCommand(query, true)
            if (!action) return status('Use a ticker or a command such as QQQ CHART.')
            go(action.view, action.symbol || symbol, action.scan)
            setQuery('')
          }}
        >
          <input
            type="search"
            required
            aria-label="Symbol or command"
            list="mlSymbols"
            value={query}
            placeholder="Ticker, name or ES SCEN"
            onChange={(e) => setQuery(e.target.value)}
          />
          <datalist id="mlSymbols">
            {list.map((s) => (
              <option key={s} value={s}>
                {DIRECTORY[s]}
              </option>
            ))}
          </datalist>
          <button className="primary" aria-label="Run command">
            <Search size={16} />
          </button>
        </form>
        <div className="mlRow mlTools">
          <button
            disabled={busy}
            aria-label="Refresh board"
            onClick={async () => {
              setBusy(true)
              try {
                await feed.refresh()
                tick(Date.now())
              } finally {
                setBusy(false)
              }
            }}
          >
            <RefreshCw size={15} />
            <span>{busy ? 'Checking' : 'Refresh'}</span>
          </button>
          <ImportFile label="Import bars" status={status} apply={historyImport} />
        </div>
      </header>
      {!saved && (
        <p role="alert" className="mlInset">
          Browser storage unavailable or unreadable. Changes are temporary. Save a JSON copy in Data.
        </p>
      )}
      {view !== 'Widgets' && w.pinned.length > 0 && (
        <div className={'mlPins noPrint' + (view === 'Monitor' ? '' : ' mlSubPins')}>
          {w.pinned.map((s) => {
            const st = studies[s]
            return (
              <button
                key={s}
                aria-pressed={s === symbol}
                onClick={() => go(view, s, scanning)}
                aria-label={'Select ' + s}
              >
                <span className="mlRow split">
                  <strong>{s}</strong>
                  <Quote q={feed.quote(s)} now={now} />
                </span>
                {st?.last && (
                  <>
                    <Spark rows={st.rows} />
                    <small>
                      {st.last.date} close · {fmt(st.last.close)}
                    </small>
                  </>
                )}
              </button>
            )
          })}
        </div>
      )}
      <nav className="mlRow noPrint" aria-label="Market Lab">
        {VIEWS.map((v) => (
          <button aria-current={view === v ? 'page' : undefined} key={v} onClick={() => go(v, symbol, scanning)}>
            {v}
            {v === 'Alerts' && alerts.notices.length > 0 ? ' (' + alerts.notices.length + ')' : ''}
          </button>
        ))}
      </nav>
      <div className="mlRow split mlContext noPrint">
        <div className="mlRow">
          <select aria-label="Active symbol" value={symbol} onChange={(e) => go(view, e.target.value, scanning)}>
            {Array.from(new Set([symbol, ...list])).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <Pin lab={lab} symbol={symbol} />
          {last ? (
            <span className="soft mlSummary">
              {data[symbol].source} · {last.date} close {fmt(last.close)} · RSI {fmt(last.rsi, 1)}
            </span>
          ) : (
            <button className="mlLink" onClick={() => go('Data')}>
              Load {symbol} history
            </button>
          )}
        </div>
        <div className="mlRow mlSummaries">
          {forecast && (
            <button onClick={() => go('Scenarios')}>
              {days}-bar 95% · {fmt(forecast.last.low)} – {fmt(forecast.last.high)}
            </button>
          )}
          {targets.count > 0 && (
            <button onClick={() => go('Brief')}>Buy / hold / sell · {targets.counts.join(' / ')}</button>
          )}
        </div>
      </div>
      <div role="status" className="mlMessage noPrint">
        {message && (
          <>
            <span>{message}</span>
            <button onClick={() => status('')} aria-label="Dismiss">
              ×
            </button>
          </>
        )}
      </div>
      {view === 'Monitor' && (
        <Monitor
          lab={lab}
          index={index}
          choose={choose}
          scanner={scanning}
          setScanner={(on) => go('Monitor', symbol, on)}
        />
      )}
      {view === 'Chart' && <Chart key={symbol} lab={lab} />}
      {view === 'Scenarios' && (
        <section className="mlPanel">
          <ModelControls lab={lab} horizon={horizon} windowSize={windowSize} model={setModel} />
          <Cone lab={lab} />
          <button onClick={() => go('Brief')}>Open research brief</button>
        </section>
      )}
      {view === 'Alerts' && <Alerts lab={lab} alerts={alerts} />}
      {view === 'Portfolio' && <Portfolio lab={lab} />}
      {view === 'Widgets' && <Widgets lab={lab} />}
      {view === 'Brief' && <Brief lab={lab} />}
      {view === 'Data' && (
        <DataPanel
          lab={lab}
          account={account}
          historyImport={historyImport}
          load={load}
          ratings={setOpinions}
          valuations={setFundamentals}
          clear={() => {
            if (confirm('Remove session bars, valuations and analyst reports?')) {
              setData({})
              setOpinions([])
              setFundamentals({})
              status('Session data cleared.')
            }
          }}
          reset={() => choose(0)}
        />
      )}
    </div>
  )
}
export default function MarketLabPage() {
  return (
    <Suspense fallback={<h1>Market Lab</h1>}>
      <Session />
    </Suspense>
  )
}
