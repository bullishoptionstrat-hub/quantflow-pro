'use client'
import { readTradierHealth, failingChecks } from '@/lib/tradierHealth'

/**
 * The Tradier stream as `/api/health` describes it — read only.
 *
 * Every line is a field the backend publishes; none is computed here. A field
 * the backend did not send says so ("not published") rather than showing a
 * zero or a blank, because an older backend and a genuinely empty value are
 * different answers.
 */
const mono = "'JetBrains Mono', monospace"
const NOT_PUBLISHED = 'not published by this backend'

const STATE_COLOR: Record<string, string> = {
  VALIDATED: '#4ade80',
  AWAITING_DATA: '#fbbf24',
  FAILING: '#f87171',
  NOT_STARTED: 'var(--text-muted)',
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 8, padding: '6px 0', borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,0.06))' }}>
      <div style={{ color: 'var(--text-muted)' }}>{label}</div>
      <div style={{ color: 'var(--text-secondary)', wordBreak: 'break-word' }}>{children}</div>
    </div>
  )
}

function etTime(ms: number | string | null): string | null {
  if (ms === null) return null
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' ET'
}

export function TradierPanel({ health }: { health: unknown }) {
  if (health === null || health === undefined) return null
  const t = readTradierHealth(health)
  const v = t.validation
  const failing = v ? failingChecks(v) : []

  return (
    <div className="card" style={{ marginBottom: 20 }} data-testid="tradier-panel">
      <div className="card-header">
        <h2 style={{ fontWeight: 700, fontSize: 12, margin: 0 }}>📡 TRADIER STREAM</h2>
        <span style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: mono }}>READ FROM /api/health</span>
      </div>
      <div style={{ padding: 16, fontSize: 11, fontFamily: mono }}>
        <Row label="SOURCE">{t.state ?? NOT_PUBLISHED}</Row>

        <Row label="ENTITLEMENT">
          {t.entitlement
            ? <>
                <span data-testid="tradier-entitlement">{t.entitlement.state}</span>
                {t.entitlement.checkedAt && <span style={{ color: 'var(--text-muted)' }}> · checked {etTime(t.entitlement.checkedAt) ?? t.entitlement.checkedAt}</span>}
                {t.entitlement.detail && <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>{t.entitlement.detail}</div>}
              </>
            : 'no probe result published — the probe has not run, or Tradier is not credentialed'}
        </Row>

        <Row label="RECORDING">
          {v
            ? <>
                <span data-testid="tradier-recording" style={{ color: v.recording === 'ADMITTED' ? '#4ade80' : '#fbbf24', fontWeight: 700 }}>
                  {v.recording === 'ADMITTED' ? 'ADMITTED to the record' : 'HELD out of the record'}
                </span>
                <span data-testid="tradier-validation" style={{ color: STATE_COLOR[v.state], marginLeft: 8 }}>{v.state}</span>
                {v.printsSeen !== null && <span style={{ color: 'var(--text-muted)' }}> · {v.printsSeen.toLocaleString()} prints judged</span>}
                {t.heldSignals !== null && <div style={{ marginTop: 2 }} data-testid="tradier-held-count">signals held this process: {t.heldSignals.toLocaleString()}</div>}
                {v.recording === 'HELD' && failing.length > 0 && (
                  <ul style={{ margin: '4px 0 0', paddingLeft: 16 }} data-testid="tradier-failing">
                    {failing.map((c) => <li key={c.name}>{c.name}: observed {c.observed || '—'}, required {c.required || '—'}</li>)}
                  </ul>
                )}
                {v.recording === 'HELD' && failing.length === 0 && v.state === 'AWAITING_DATA' && (
                  <div style={{ marginTop: 2, color: 'var(--text-muted)' }}>no verdict yet — too few prints judged</div>
                )}
                {v.basis && <div style={{ marginTop: 4, color: 'var(--text-muted)' }}>{v.basis}</div>}
              </>
            : `validator state ${NOT_PUBLISHED}`}
        </Row>

        <Row label="UNIVERSE">
          {t.universe
            ? <>
                <span data-testid="tradier-universe">{t.universe.contracts !== null ? `${t.universe.contracts.toLocaleString()} contracts` : 'contract count not published'}</span>
                {t.universe.builtAt !== null && <span style={{ color: 'var(--text-muted)' }}> · built {etTime(t.universe.builtAt)}</span>}
                {Object.keys(t.universe.perUnderlying).length > 0 && (
                  <div style={{ marginTop: 2 }}>{Object.entries(t.universe.perUnderlying).map(([u, n]) => `${u} ${n}`).join(' · ')}</div>
                )}
                {Object.keys(t.universe.failures).length > 0 && (
                  <div style={{ marginTop: 2, color: '#fca5a5' }}>{Object.entries(t.universe.failures).map(([u, r]) => `${u}: ${r}`).join(' · ')}</div>
                )}
                {t.universe.unreadableRows !== null && t.universe.unreadableRows > 0 && (
                  <div style={{ marginTop: 2, color: '#fbbf24' }}>{t.universe.unreadableRows} chain rows unreadable</div>
                )}
              </>
            : 'no universe built yet — the stream has not subscribed'}
        </Row>

        <Row label="COVERAGE">
          {t.coverage
            ? <>
                <span data-testid="tradier-coverage">{t.coverage.statement ?? 'statement not published'}</span>
                {t.coverage.problems.length > 0 && <div style={{ marginTop: 2, color: '#fca5a5' }}>{t.coverage.problems.join(' · ')}</div>}
              </>
            : `coverage ${NOT_PUBLISHED}`}
        </Row>

        <Row label="PRINTS">
          {t.activity
            ? <span data-testid="tradier-activity">{t.activity.accepted.toLocaleString()} accepted{t.activity.lastAcceptedAt ? ` · last ${etTime(t.activity.lastAcceptedAt) ?? t.activity.lastAcceptedAt}` : ''}</span>
            : 'no Tradier print has passed the seam in this process'}
        </Row>
      </div>
    </div>
  )
}
