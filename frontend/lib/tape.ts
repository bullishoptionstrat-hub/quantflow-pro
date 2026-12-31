/**
 * The /tape page's reading of two backend answers, and nothing computed
 * beyond division:
 *
 * - `/api/health`'s `tape` block: the recorder's own state (recording, held,
 *   refused), its counters, and stored bytes against `TAPE_MAX_BYTES`.
 * - `GET /api/tape/days` (and `/days/:date/batches`): what the store holds per
 *   ET trade date, metadata only, behind requireAuth.
 *
 * Pure: nothing here reaches the network, so a test imports it directly.
 * A field the backend did not send is `null` and is said so, never a zero:
 * "stored size not read" is a different fact from "nothing stored".
 */

export type TapeState =
  | 'RECORDING' | 'DISABLED_NO_STORE' | 'DISABLED_CONFIG' | 'REFUSED_RIGHTS'
  | 'REFUSED_USAGE_UNKNOWN' | 'REFUSED_SIZE_CAP' | 'HELD' | 'STARTING'

export interface TapeUsage { batches: number; prints: number; payloadBytes: number }

export interface TapeHealth {
  state: TapeState | string
  reason: string
  source: string
  datasetId: string
  mode: string
  store: 'supabase' | 'memory' | 'none'
  format: string
  recorded: { batches: number; prints: number }
  stored: TapeUsage | null
  capBytes: number | null
  bytesPerPrint: number | null
  buffered: number
  held: number
  refusedRights: number
  refusedCap: number
  dropped: number
  writeFailures: number
  lastWriteAt: string | null
  lastError: string | null
}

export type TapeHealthReading =
  /** The backend predates the field. */
  | { kind: 'not-published' }
  /** Published as null: ingestion has not started the recorder. */
  | { kind: 'not-started' }
  | { kind: 'ok'; tape: TapeHealth }

export function readTapeHealth(body: unknown): TapeHealthReading {
  if (body === null || typeof body !== 'object' || !('tape' in body)) return { kind: 'not-published' }
  const t = (body as { tape: unknown }).tape
  if (t === null || typeof t !== 'object') return { kind: 'not-started' }
  return { kind: 'ok', tape: t as TapeHealth }
}

/** States in which prints that arrive are written. Everything else keeps nothing new. */
export const WRITING: readonly string[] = ['RECORDING']

export type CapUse =
  | { kind: 'measured'; usedBytes: number; capBytes: number; fraction: number }
  | { kind: 'unmeasured'; why: string }

const finiteNonNeg = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0

/** Stored compressed bytes against the cap, only when both were published as numbers. */
export function capUse(t: TapeHealth): CapUse {
  if (t.capBytes === null) return { kind: 'unmeasured', why: 'TAPE_MAX_BYTES is not a positive integer, so there is no cap to measure against' }
  if (!finiteNonNeg(t.capBytes) || t.capBytes <= 0) return { kind: 'unmeasured', why: 'the cap the backend sent is not a positive number' }
  if (t.stored === null) return { kind: 'unmeasured', why: 'the stored tape size has not been read' }
  if (!finiteNonNeg(t.stored.payloadBytes)) return { kind: 'unmeasured', why: 'the stored size the backend sent is not a number' }
  return { kind: 'measured', usedBytes: t.stored.payloadBytes, capBytes: t.capBytes, fraction: t.stored.payloadBytes / t.capBytes }
}

export interface TapeDay {
  tradeDate: string
  batches: number
  prints: number
  payloadBytes: number
  rawBytes: number
  firstTradeAt: string
  lastTradeAt: string
}

export interface TapeBatchMeta {
  tradeDate: string
  firstTradeAt: string
  lastTradeAt: string
  printCount: number
  rawBytes: number
  payloadBytes: number
  sha256: string
  format: string
}

export type Listing<T> =
  | { kind: 'loading' }
  | { kind: 'ok'; store: string; items: T[] }
  /** The backend answered and could not read the store (502/503), with its reason. */
  | { kind: 'unavailable'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'unauthorized' }
  | { kind: 'unreachable' }

/** Read a listing response. `key` is `days` or `batches`. Anything malformed is unreachable, not empty. */
export function readListing<T>(status: number, body: unknown, key: 'days' | 'batches'): Listing<T> {
  if (status === 401 || status === 403) return { kind: 'unauthorized' }
  const b = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if ((status === 502 || status === 503) && b.status === 'UNAVAILABLE' && typeof b.reason === 'string') return { kind: 'unavailable', reason: b.reason }
  if (status === 400 && b.status === 'REFUSED' && Array.isArray(b.reasons)) return { kind: 'refused', reason: b.reasons.join('; ') }
  if (status !== 200 || b.status !== 'OK' || !Array.isArray(b[key])) return { kind: 'unreachable' }
  return { kind: 'ok', store: String(b.store), items: b[key] as T[] }
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`
  return `${(n / 1024 ** 3).toFixed(2)} GiB`
}

/** Compressed bytes per print for one day; null when the day holds no prints (the schema forbids it, the page does not assume it). */
export function bytesPerPrint(d: Pick<TapeDay, 'payloadBytes' | 'prints'>): number | null {
  return d.prints > 0 ? d.payloadBytes / d.prints : null
}

/** A UTC instant as New York wall time, with the zone named. */
export function etTime(iso: string): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  return new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) + ' ET'
}
