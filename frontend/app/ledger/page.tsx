'use client'
import { LedgerView } from '@/components/ledger/LedgerView'

export default function LedgerPage() {
  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <h1 style={{ fontSize: 18, fontWeight: 700, color: '#fafafa', marginBottom: 4 }}>⚖ Level Ledger</h1>
        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          Every published level, graded later against a method fixed in advance · misses shown · no rate below n=30
        </p>
      </div>
      <LedgerView />
    </div>
  )
}
