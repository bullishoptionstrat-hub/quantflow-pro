'use client'
import { useEffect, useState } from 'react'
import { loadPanel } from '@/lib/panel'
import { readTradierHealth, tradierHeld, failingChecks, type TradierHealth } from '@/lib/tradierHealth'

/**
 * A compact notice on /flow while the validator is holding Tradier signals out
 * of the record.
 *
 * The flow tape shows every classified signal, including Tradier's, whether or
 * not the recorder kept it. A reader looking at Tradier rows has no way to see
 * that none of them is entering the track record until the validator reads
 * VALIDATED — so while it says HELD, the page says so, with the backend's own
 * state and failing checks. Nothing renders otherwise: not while loading, not
 * when the backend is unreachable (the feed already says that), and not when
 * Tradier is admitted or has not started.
 */
const POLL_MS = 60_000

export function TradierHeldBanner({ initial }: { initial?: unknown }) {
  const [t, setT] = useState<TradierHealth | null>(initial !== undefined ? readTradierHealth(initial) : null)

  useEffect(() => {
    if (initial !== undefined) return
    let live = true
    const read = async () => {
      const p = await loadPanel<unknown>('/api/health', (b) => b)
      if (!live) return
      setT(p.status === 'ok' ? readTradierHealth(p.data) : null)
    }
    void read()
    const id = setInterval(() => void read(), POLL_MS)
    return () => { live = false; clearInterval(id) }
  }, [initial])

  if (!t || !tradierHeld(t)) return null
  const v = t.validation!
  const failing = failingChecks(v).map((c) => c.name)
  const why = v.state === 'AWAITING_DATA'
    ? `awaiting data${v.printsSeen !== null ? ` (${v.printsSeen} prints judged)` : ''}`
    : failing.length > 0 ? `failing: ${failing.join(', ')}` : v.state

  return (
    <div role="status" data-testid="tradier-held-banner" style={{
      marginBottom: 12, padding: '8px 12px', borderRadius: 6, fontSize: 11,
      border: '1px solid rgba(251,191,36,0.4)', background: 'rgba(251,191,36,0.08)', color: '#fcd34d',
      fontFamily: "'JetBrains Mono', monospace",
    }}>
      TRADIER HELD · {v.state} · {why}
      {t.heldSignals !== null && ` · ${t.heldSignals.toLocaleString()} signals held`}
      <span style={{ color: 'var(--text-muted)' }}> — Tradier rows below are shown but not entering the record until the validator reads VALIDATED. Details in Settings.</span>
    </div>
  )
}
