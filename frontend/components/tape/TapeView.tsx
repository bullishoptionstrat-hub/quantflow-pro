'use client'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/apiFetch'
import { Panel } from '@/components/hud/Panel'
import {
  WRITING, bytesPerPrint, capUse, etTime, fmtBytes, readListing, readTapeHealth,
  type Listing, type TapeBatchMeta, type TapeDay, type TapeHealthReading,
} from '@/lib/tape'

/**
 * The raw Tradier tape: the recorder's state from `/api/health`, and what the
 * store holds per ET trade date from `GET /api/tape/days` (requireAuth).
 * Metadata only — no print is decoded or shown. Every empty state names which
 * question went unanswered.
 */

const MONO = "'JetBrains Mono', monospace"
type Health = { kind: 'loading' } | { kind: 'unreachable' } | TapeHealthReading

async function getJson(path: string): Promise<{ status: number; body: unknown } | null> {
  try {
    const res = await apiFetch(path)
    return { status: res.status, body: await res.json().catch(() => null) }
  } catch { return null }
}

export function TapeView() {
  const [health, setHealth] = useState<Health>({ kind: 'loading' })
  const [days, setDays] = useState<Listing<TapeDay>>({ kind: 'loading' })
  const [open, setOpen] = useState<string | null>(null)
  const [batches, setBatches] = useState<Listing<TapeBatchMeta>>({ kind: 'loading' })

  useEffect(() => {
    let live = true
    void (async () => {
      const h = await getJson('/api/health')
      if (!live) return
      setHealth(h === null || h.status !== 200 ? { kind: 'unreachable' } : readTapeHealth(h.body))
      const d = await getJson('/api/tape/days')
      if (!live) return
      setDays(d === null ? { kind: 'unreachable' } : readListing<TapeDay>(d.status, d.body, 'days'))
    })()
    return () => { live = false }
  }, [])

  async function openDay(date: string) {
    setOpen(date)
    setBatches({ kind: 'loading' })
    const r = await getJson(`/api/tape/days/${encodeURIComponent(date)}/batches`)
    setBatches(r === null ? { kind: 'unreachable' } : readListing<TapeBatchMeta>(r.status, r.body, 'batches'))
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <RecorderPanel health={health} />
      <Panel title="STORED DAYS" code="TAPE STORE">
        <ListingNote l={days} what="the stored days" />
        {days.kind === 'ok' && (days.items.length === 0
          ? <p data-testid="tape-no-days" style={{ fontSize: 12 }}>The store answered and holds no tape.</p>
          : (
            <table data-testid="tape-days" style={{ fontFamily: MONO, fontSize: 11, borderCollapse: 'collapse' }}>
              <thead><tr>{['TRADE DATE (ET)', 'PRINTS', 'BATCHES', 'STORED', 'RAW', 'B/PRINT', 'FIRST', 'LAST', ''].map((h) => <th key={h} scope="col" style={{ textAlign: 'left', paddingRight: 10 }}>{h}</th>)}</tr></thead>
              <tbody>{[...days.items].reverse().map((d) => {
                const bpp = bytesPerPrint(d)
                return (
                  <tr key={d.tradeDate} data-testid="tape-day">
                    <td style={{ paddingRight: 10 }}>{d.tradeDate}</td>
                    <td style={{ paddingRight: 10 }}>{d.prints.toLocaleString('en-US')}</td>
                    <td style={{ paddingRight: 10 }}>{d.batches}</td>
                    <td style={{ paddingRight: 10 }}>{fmtBytes(d.payloadBytes)}</td>
                    <td style={{ paddingRight: 10 }}>{fmtBytes(d.rawBytes)}</td>
                    <td style={{ paddingRight: 10 }}>{bpp === null ? '—' : bpp.toFixed(1)}</td>
                    <td style={{ paddingRight: 10 }}>{etTime(d.firstTradeAt)}</td>
                    <td style={{ paddingRight: 10 }}>{etTime(d.lastTradeAt)}</td>
                    <td><button aria-label={`Batches for ${d.tradeDate}`} onClick={() => openDay(d.tradeDate)} style={{ fontFamily: MONO, fontSize: 11 }}>BATCHES</button></td>
                  </tr>
                )
              })}</tbody>
            </table>
          ))}
      </Panel>
      {open !== null && (
        <Panel title={`BATCHES · ${open}`} code="METADATA ONLY">
          <ListingNote l={batches} what={`the batches for ${open}`} />
          {batches.kind === 'ok' && (
            <table data-testid="tape-batches" style={{ fontFamily: MONO, fontSize: 11, borderCollapse: 'collapse' }}>
              <thead><tr>{['FIRST', 'LAST', 'PRINTS', 'STORED', 'RAW', 'SHA-256'].map((h) => <th key={h} scope="col" style={{ textAlign: 'left', paddingRight: 10 }}>{h}</th>)}</tr></thead>
              <tbody>{batches.items.map((b) => (
                <tr key={b.sha256} data-testid="tape-batch">
                  <td style={{ paddingRight: 10 }}>{etTime(b.firstTradeAt)}</td>
                  <td style={{ paddingRight: 10 }}>{etTime(b.lastTradeAt)}</td>
                  <td style={{ paddingRight: 10 }}>{b.printCount.toLocaleString('en-US')}</td>
                  <td style={{ paddingRight: 10 }}>{fmtBytes(b.payloadBytes)}</td>
                  <td style={{ paddingRight: 10 }}>{fmtBytes(b.rawBytes)}</td>
                  <td title={b.sha256}>{b.sha256.slice(0, 12)}…</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Panel>
      )}
    </div>
  )
}

function ListingNote({ l, what }: { l: Listing<unknown>; what: string }) {
  if (l.kind === 'loading') return <p style={{ fontSize: 12 }}>Reading {what}…</p>
  if (l.kind === 'unavailable') return <p role="alert" data-testid="tape-unavailable" style={{ fontSize: 12 }}>The backend could not read {what}: {l.reason}</p>
  if (l.kind === 'refused') return <p role="alert" style={{ fontSize: 12 }}>Refused: {l.reason}</p>
  if (l.kind === 'unauthorized') return <p role="alert" data-testid="tape-unauthorized" style={{ fontSize: 12 }}>The backend did not accept this session, so {what} were not read.</p>
  if (l.kind === 'unreachable') return <p role="alert" data-testid="tape-unreachable" style={{ fontSize: 12 }}>The backend did not answer for {what}.</p>
  return <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>From the {l.store} store.</p>
}

function RecorderPanel({ health }: { health: Health }) {
  if (health.kind === 'loading') return <Panel title="RECORDER" code="/api/health"><p style={{ fontSize: 12 }}>Reading /api/health…</p></Panel>
  if (health.kind === 'unreachable') return <Panel title="RECORDER" code="/api/health"><p role="alert" data-testid="recorder-unreachable" style={{ fontSize: 12 }}>The backend did not answer /api/health.</p></Panel>
  if (health.kind === 'not-published') return <Panel title="RECORDER" code="/api/health"><p data-testid="recorder-not-published" style={{ fontSize: 12 }}>This backend does not publish a tape block; it predates the recorder.</p></Panel>
  if (health.kind === 'not-started') return <Panel title="RECORDER" code="/api/health"><p data-testid="recorder-not-started" style={{ fontSize: 12 }}>The recorder has not started (ingestion is not running).</p></Panel>
  const t = health.tape
  const cap = capUse(t)
  const writing = WRITING.includes(t.state)
  return (
    <Panel title="RECORDER" code="/api/health">
      <div style={{ fontFamily: MONO, fontSize: 12 }}>
        <div data-testid="recorder-state" style={{ color: writing ? 'var(--green, #22c55e)' : '#fbbf24' }}>{t.state}</div>
        <div style={{ fontSize: 11 }}>{t.reason}</div>
        <div style={{ marginTop: 8 }} data-testid="cap-use">
          {cap.kind === 'measured'
            ? <>STORED {fmtBytes(cap.usedBytes)} of {fmtBytes(cap.capBytes)} cap · {(cap.fraction * 100).toFixed(1)}% used</>
            : <>Cap use not measured: {cap.why}</>}
        </div>
        {cap.kind === 'measured' && (
          <div role="meter" aria-label="Stored tape against its cap" aria-valuemin={0} aria-valuemax={cap.capBytes} aria-valuenow={cap.usedBytes}
            style={{ height: 6, background: 'var(--border, #334155)', marginTop: 4, maxWidth: 360 }}>
            <div style={{ width: `${Math.min(100, cap.fraction * 100)}%`, height: '100%', background: cap.fraction >= 0.8 ? '#ef4444' : '#38bdf8' }} />
          </div>
        )}
        <div style={{ marginTop: 8, fontSize: 11 }}>
          stored: {t.stored === null ? 'not read' : `${t.stored.prints.toLocaleString('en-US')} prints in ${t.stored.batches} batches`} ·
          this process: {t.recorded.prints.toLocaleString('en-US')} prints in {t.recorded.batches} batches
          {t.bytesPerPrint === null ? '' : ` · ${t.bytesPerPrint} B/print`}
        </div>
        <div style={{ fontSize: 11 }}>
          buffered {t.buffered} · held {t.held} · refused (rights) {t.refusedRights} · refused (cap) {t.refusedCap} · dropped {t.dropped} · write failures {t.writeFailures}
        </div>
        <div style={{ fontSize: 11 }}>last write {t.lastWriteAt ?? 'none by this process'} · store {t.store} · {t.datasetId} in {t.mode}</div>
        {t.lastError && <div role="alert" style={{ fontSize: 11, color: '#ef4444' }}>last error: {t.lastError}</div>}
      </div>
    </Panel>
  )
}
