'use client'
import { TapeView } from '@/components/tape/TapeView'

export default function TapePage() {
  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <h1 style={{ fontSize: 18, fontWeight: 700, color: '#fafafa', marginBottom: 4 }}>▤ Raw Tape</h1>
        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          The Tradier prints this deployment has kept · per ET trade date · stored bytes against the cap · metadata only, no print is shown
        </p>
      </div>
      <TapeView />
    </div>
  )
}
