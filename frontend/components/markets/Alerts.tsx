import { useEffect, useRef, useState } from 'react'
import {
  COOLDOWN,
  evaluate,
  minuteEt,
  quietAt,
  reading,
  RULES,
  type Notice,
  type Rule,
  type Seen,
} from '@/lib/market/monitor'
import { TONES, validThreshold, type Workspace } from '@/lib/market/workspace'
import { todayEt } from '@/lib/market/data'
import { fmt, type Lab } from './Shared'

function sound(ctx: AudioContext, tone: Workspace['tone']) {
  const n = TONES.indexOf(tone)
  for (let i = 0; i < n; i++) {
    const oscillator = ctx.createOscillator(),
      volume = ctx.createGain(),
      start = ctx.currentTime + i * 0.18
    oscillator.frequency.value = n === 3 ? 880 : 640
    volume.gain.setValueAtTime(0.04, start)
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.15)
    oscillator.connect(volume).connect(ctx.destination)
    oscillator.start(start)
    oscillator.stop(start + 0.16)
  }
}
// Session-only notices. A crossing can be lost while a browser suspends a tab.
// Re-arm on return rather than replaying prices that arrived while hidden.
export function useAlerts(lab: Lab) {
  const { w, feed, data, now, status } = lab
  const [notices, setNotices] = useState<Notice[]>([])
  const [enabled, setEnabled] = useState(true)
  const [desktop, setDesktop] = useState(false)
  const [audible, setAudible] = useState(false)
  const seen = useRef(new Map<string, Seen>())
  // Keep the cooldown across reconnects and visibility changes without
  // counting the first quote after either as a crossing.
  const cooldowns = useRef(new Map<string, number>())
  const ctx = useRef<AudioContext>()
  useEffect(() => {
    const reset = () => seen.current.clear()
    document.addEventListener('visibilitychange', reset)
    return () => {
      document.removeEventListener('visibilitychange', reset)
      void ctx.current?.close()
    }
  }, [])
  useEffect(() => {
    if (!enabled || document.hidden) {
      seen.current.clear()
      return
    }
    const next = new Map<string, Seen>()
    const fired: Notice[] = []
    const muted = w.quiet && quietAt(now, w.from, w.to)
    for (const r of w.rules) {
      const result = evaluate(r, feed.quote(r.symbol), data[r.symbol], seen.current.get(r.id), now)
      if (result.next) next.set(r.id, result.next)
      if (result.fire && now - (cooldowns.current.get(r.id) ?? 0) >= COOLDOWN) {
        cooldowns.current.set(r.id, now)
        fired.push({ time: now, text: r.symbol + ' · ' + r.kind + ' ' + r.threshold, muted })
      }
    }
    seen.current = next
    if (!fired.length) return
    setNotices((old) => [...fired, ...old].slice(0, 100))
    if (muted) return
    const text = fired[0].text + (fired.length > 1 ? ' and ' + (fired.length - 1) + ' more' : '')
    status('Crossed · ' + text)
    if (ctx.current?.state === 'running') sound(ctx.current, w.tone)
    if (w.vibrate) navigator.vibrate?.(160)
    if (desktop && Notification.permission === 'granted') {
      try {
        new Notification('Market Lab', { body: text })
      } catch {
        setDesktop(false)
        status('Browser notification unavailable. See alert history.')
      }
    }
  }, [w, feed, data, now, enabled, desktop, status])
  async function test() {
    try {
      if (w.vibrate) navigator.vibrate?.(160)
      if (w.tone === 'Silent') return status('Silent selected.')
      ctx.current ??= new AudioContext()
      await ctx.current.resume()
      sound(ctx.current, w.tone)
      setAudible(true)
    } catch {
      status('This browser blocked sound.')
    }
  }
  async function notify() {
    if (desktop) return setDesktop(false)
    try {
      if ('Notification' in window && (await Notification.requestPermission()) === 'granted') setDesktop(true)
      else status('Notifications unsupported or permission denied.')
    } catch {
      status('Notifications unavailable.')
    }
  }
  return { enabled, setEnabled, desktop, notify, audible, test, notices, clear: () => setNotices([]) }
}
export function Alerts({ lab, alerts }: { lab: Lab; alerts: ReturnType<typeof useAlerts> }) {
  const { w, patch, feed, symbol, data, status, now } = lab
  const [kind, setKind] = useState<Rule['kind']>('Price above')
  return (
    <section className="mlPanel">
      <div className="mlRow split">
        <h2>
          Price and volatility alerts <span>{w.rules.filter((r) => r.active).length} enabled</span>
        </h2>
        <button aria-pressed={alerts.enabled} onClick={() => alerts.setEnabled(!alerts.enabled)}>
          {alerts.enabled ? 'Pause all' : 'Resume'}
        </button>
      </div>
      <p>
        Monitoring runs while Market Lab is open and visible. Checks the board every 30 seconds. Only fresh
        crossings after the first reading trigger. Five-minute cooldown per rule. No closed-browser delivery.
      </p>
      <form
        className="mlRow"
        onSubmit={(e) => {
          e.preventDefault()
          const threshold = Number(new FormData(e.currentTarget).get('threshold'))
          if (!validThreshold(kind, threshold)) return status('Use a positive threshold, or a signed percentage.')
          if (
            w.rules.length >= 500 ||
            w.rules.some((r) => r.kind === kind && r.symbol === symbol && r.threshold === threshold)
          )
            return status('Duplicate rule or rule limit reached.')
          patch({ rules: [...w.rules, { symbol, kind, threshold, id: crypto.randomUUID(), active: true }] })
          status('Rule added for ' + symbol + '. Waiting for a fresh crossing.')
        }}
      >
        <strong>{symbol}</strong>
        <select aria-label="Trigger" value={kind} onChange={(e) => setKind(e.target.value as Rule['kind'])}>
          {RULES.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <input name="threshold" type="number" step="any" aria-label="Threshold" placeholder="Threshold" required />
        <button className="primary">Add rule</button>
      </form>
      <p>
        Moves require a reference close. Volume uses daily cumulative shares vs the prior 20 bars. Shock is the
        absolute log return in units of 20-day volatility. Both require matching prior history.
      </p>
      {w.rules.map((r) => {
        const value = reading(r, feed.quote(r.symbol), data[r.symbol], now)
        return (
          <div className="mlRow mlInset split" key={r.id}>
            <div>
              <strong>{r.symbol}</strong> · {r.kind} {r.threshold}
              <small>
                {!r.active || !alerts.enabled
                  ? 'Paused'
                  : value === null
                    ? 'Waiting for eligible inputs'
                    : 'Current reading ' + fmt(value)}
              </small>
            </div>
            <div className="mlRow">
              <button
                onClick={() => patch({ rules: w.rules.map((v) => (v === r ? { ...v, active: !r.active } : v)) })}
              >
                {r.active ? 'Pause' : 'Enable'}
              </button>
              <button onClick={() => patch({ rules: w.rules.filter((v) => v !== r) })}>Remove</button>
            </div>
          </div>
        )
      })}
      <h3>Delivery</h3>
      <div className="mlRow">
        <select
          aria-label="Alert sound"
          value={w.tone}
          onChange={(e) => patch({ tone: e.target.value as Workspace['tone'] })}
        >
          {TONES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <button onClick={alerts.test}>{alerts.audible ? 'Test sound' : 'Enable & test sound'}</button>
        <button aria-pressed={alerts.desktop} onClick={alerts.notify}>
          Browser notifications {alerts.desktop ? 'on' : 'off'}
        </button>
        <label>
          <input type="checkbox" checked={w.vibrate} onChange={(e) => patch({ vibrate: e.target.checked })} />{' '}
          Vibrate if supported
        </label>
      </div>
      <div className="mlRow">
        <label>
          <input type="checkbox" checked={w.quiet} onChange={(e) => patch({ quiet: e.target.checked })} /> Quiet
          hours (ET)
        </label>
        <input
          type="time"
          aria-label="Start ET"
          value={w.from}
          onChange={(e) => e.target.value && patch({ from: e.target.value })}
        />
        to{' '}
        <input
          type="time"
          aria-label="End ET"
          value={w.to}
          onChange={(e) => e.target.value && patch({ to: e.target.value })}
        />
        {w.quiet && w.from === w.to && 'Muted all day'}
      </div>
      <p>Test to enable sound each session. Quiet hours still log crossings.</p>
      <div className="mlRow split">
        <h3>Session history ({alerts.notices.length})</h3>
        {alerts.notices.length > 0 && <button onClick={alerts.clear}>Clear</button>}
      </div>
      {alerts.notices.map((n, i) => (
        <p key={i}>
          {todayEt(n.time)} {minuteEt(n.time)} ET · {n.text} {n.muted ? '· muted' : ''}
        </p>
      ))}
    </section>
  )
}
