/**
 * The journal under a signed-in account: rows come from `journal_entries`
 * (per-user RLS), an unreadable account journal is never written, an entry is
 * never deleted, a refused save is taken back and said, and the one-time
 * import adds the browser's entries by id without rewriting one the account
 * holds — and without touching the browser's copy.
 *
 * Supabase is a fake here, shaped like PostgREST's answers: `upsert` with
 * `ignoreDuplicates` returns only the rows it wrote. RLS itself is probed
 * against PostgreSQL in the migration's own test.
 */
import { describe, expect, test, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { createEntry, type JournalEntry } from '@/lib/journal'
import { evaluateTicket, minutesOf, ticketRecord, visibleGates, type TicketInput } from '@/lib/tradeTicket'
import { STORAGE_KEY, serializeJournal, revertIds } from '@/lib/journalStore'
import { FROZEN_FIELDS, browserOnly, planChange, rowsToLoaded } from '@/lib/journalRemote'

const DB = vi.hoisted(() => ({
  rows: new Map<string, { id: string; entry: unknown }>(),
  readError: null as string | null,
  readErrorWithRows: false,
  writeError: null as string | null,
  calls: [] as { ids: string[]; ignoreDuplicates: boolean }[],
  session: { user: { id: '11111111-1111-1111-1111-111111111111' } } as unknown,
}))

vi.mock('@/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: { getSession: async () => ({ data: { session: DB.session }, error: null }) },
    from: (_t: string) => ({
      select: async () => (DB.readError
        ? { data: DB.readErrorWithRows ? [] : null, error: { message: DB.readError } }
        : { data: Array.from(DB.rows.values()).map((r) => ({ id: r.id, entry: r.entry })), error: null }),
      upsert: (rows: { user_id: string; id: string; entry: unknown }[], o: { ignoreDuplicates?: boolean }) => {
        DB.calls.push({ ids: rows.map((r) => r.id), ignoreDuplicates: o.ignoreDuplicates === true })
        const p = Promise.resolve().then(() => {
          if (DB.writeError) return { data: null, error: { message: DB.writeError } }
          const written: { id: string }[] = []
          for (const r of rows) {
            if (r.user_id !== (DB.session as any).user.id) throw new Error('wrong user_id sent')
            if (DB.rows.has(r.id) && o.ignoreDuplicates) continue
            DB.rows.set(r.id, { id: r.id, entry: r.entry })
            written.push({ id: r.id })
          }
          return { data: written, error: null }
        })
        return { select: () => p, then: (a: any, b: any) => p.then((r) => ({ error: r.error }), b).then(a) }
      },
    }),
  },
}))

vi.mock('@/lib/marketSession', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/marketSession')>()
  return { ...orig, useMarketSession: () => ({ panel: { status: 'loading' }, sources: { status: 'loading' } }) }
})

const SPEC = { tickSize: 0.25, tickValue: 12.5, unit: 'contract' as const }
const SAVED = '2026-11-09T15:00:00.000Z'

function entry(id: string, o: Partial<JournalEntry> = {}): JournalEntry {
  const base: Omit<TicketInput, 'answers'> = {
    symbol: 'ES', spec: { ...SPEC, micro: 'MES' }, contract: 'ESZ6', side: 'LONG', setupId: `ES-${id}`,
    model: 'TRAP_FADE', sessionProfile: 'ONEPAGER', alsoRequire: { candle23: false, cisd: false },
    narrative: { htfContext: 'a', poi: 'b', liquidityEvent: 'c', invalidation: 'd', cancelCondition: 'e', managementPlan: 'f', screenshot: 'g' },
    entry: 5000, stop: 4990, targets: [{ price: 5030, kind: 'EXTERNAL' }],
    riskBudget: 2000, costPerUnit: 5, slippageTicks: 1, minR: 2,
    clock: { state: 'OPEN', nowMinutesEt: minutesOf('10:00'), closeMinutesEt: minutesOf('16:00') },
    plan: { status: 'WRITTEN', date: '2026-11-09', missing: [], lossLimit: null, maxAttempts: null, windows: [], day: null },
  }
  const answers: TicketInput['answers'] = {}
  for (const { def } of visibleGates({ ...base, answers: {} })) answers[def.id] = 'PASS'
  const input = { ...base, answers }
  const made = createEntry(ticketRecord(input, evaluateTicket(input), SAVED, 'UNVERIFIED'), SPEC, SAVED, id)
  if ('error' in made) throw new Error(made.error)
  return { ...made.entry, ...o }
}

beforeEach(() => {
  DB.rows.clear(); DB.readError = null; DB.readErrorWithRows = false; DB.writeError = null; DB.calls = []
  DB.session = { user: { id: '11111111-1111-1111-1111-111111111111' } }
  window.localStorage.clear()
})

async function hook() {
  const { useJournal } = await import('@/lib/journalStore')
  const h = renderHook(() => useJournal())
  await waitFor(() => expect(h.result.current.ready).toBe(true))
  return h
}

describe('the pure rules', () => {
  test('a row that fails the shape check, or whose id disagrees with its entry, is reserved, not shown', () => {
    const l = rowsToLoaded([{ id: 'a', entry: entry('a') }, { id: 'b', entry: { nope: 1 } }, { id: 'c', entry: entry('d') }])
    expect(l.entries.map((e) => e.id)).toEqual(['a'])
    expect(l.rejectedIds).toEqual(['b', 'c'])
  })

  test('a change plans inserts for new ids and updates for changed ones, and refuses a removal or a reserved id', () => {
    const a = entry('a'), b = entry('b')
    const p = planChange([a, b], [a, { ...b, notes: 'x' } as JournalEntry, entry('c')], [])
    expect(p.ok && p.inserts.map((e) => e.id)).toEqual(['c'])
    expect(p.ok && p.updates.map((e) => e.id)).toEqual(['b'])
    expect(planChange([a, b], [a], []).ok).toBe(false)
    expect(planChange([a], [a, entry('r')], ['r']).ok).toBe(false)
  })

  test('an edit to any frozen field refuses the whole change; editing the rest does not', () => {
    const a = entry('a'), b = entry('b')
    const edits: Record<(typeof FROZEN_FIELDS)[number], JournalEntry> = {
      ticket: { ...a, ticket: { ...a.ticket, setupId: 'OTHER' } },
      schema: { ...a, schema: 'quantflow.journal/v0' as any },
      savedAt: { ...a, savedAt: '2026-01-01T00:00:00.000Z' },
      account: { ...a, account: 'PAPER' },
    }
    for (const f of FROZEN_FIELDS) {
      const p = planChange([a, b], [edits[f], b], [])
      expect(p.ok, f).toBe(false)
      if (!p.ok) expect(p.reason).toMatch(/frozen/)
    }
    const fine = planChange([a], [{ ...a, status: 'TAKEN', fees: 4, reviewed: true }], [])
    expect(fine.ok && fine.updates.map((e) => e.id)).toEqual(['a'])
    expect(FROZEN_FIELDS).toEqual(['ticket', 'schema', 'savedAt', 'account'])
  })

  test('the browser-only set excludes what the account holds, readable or not', () => {
    expect(browserOnly([entry('a'), entry('b'), entry('r')], [entry('a')], ['r']).map((e) => e.id)).toEqual(['b'])
  })

  test('taking back a refused save restores the old version or removes the new entry', () => {
    const a = entry('a'), a2 = { ...a, notes: 'edited' } as JournalEntry, n = entry('n')
    expect(revertIds([a2, n], [a], ['a', 'n'])).toEqual([a])
  })
})

describe('account mode', () => {
  test('reads the account’s rows, counts the unreadable one, and leaves the browser journal alone', async () => {
    DB.rows.set('a', { id: 'a', entry: entry('a') })
    DB.rows.set('bad', { id: 'bad', entry: { broken: true } })
    window.localStorage.setItem(STORAGE_KEY, serializeJournal([entry('local')], []))
    const h = await hook()
    expect(h.result.current.mode).toBe('ACCOUNT')
    expect(h.result.current.entries.map((e) => e.id)).toEqual(['a'])
    expect(h.result.current.rejected).toBe(1)
    expect(h.result.current.pendingImport).toBe(1)
  })

  test('an account journal that cannot be read is never written', async () => {
    DB.readError = 'permission denied'
    const h = await hook()
    expect(h.result.current.error).toMatch(/could not be read \(permission denied\)\. Saving is off/)
    let r: string | null = null
    act(() => { r = h.result.current.update((es) => [...es, entry('x')]) })
    expect(r).toMatch(/could not be read/)
    expect(DB.calls).toEqual([])
    expect(h.result.current.pendingImport).toBe(0)
  })

  test('an error with rows beside it is still an error: a partial read is not the journal', async () => {
    DB.readError = 'timeout'
    DB.readErrorWithRows = true
    const h = await hook()
    expect(h.result.current.error).toMatch(/could not be read \(timeout\)/)
  })

  test('a new entry is inserted without rewriting, an edit is updated, a removal is refused', async () => {
    DB.rows.set('a', { id: 'a', entry: entry('a') })
    const h = await hook()
    act(() => { expect(h.result.current.update((es) => [...es, entry('n')])).toBeNull() })
    await waitFor(() => expect(DB.rows.has('n')).toBe(true))
    expect(DB.calls.at(-1)).toEqual({ ids: ['n'], ignoreDuplicates: true })
    act(() => { h.result.current.update((es) => es.map((e) => (e.id === 'a' ? { ...e, notes: 'reviewed' } as JournalEntry : e))) })
    await waitFor(() => expect((DB.rows.get('a')!.entry as any).notes).toBe('reviewed'))
    expect(DB.calls.at(-1)).toEqual({ ids: ['a'], ignoreDuplicates: false })
    let r: string | null = null
    act(() => { r = h.result.current.update((es) => es.filter((e) => e.id !== 'a')) })
    expect(r).toMatch(/never deletes an entry/)
    expect(DB.rows.has('a')).toBe(true)
  })

  test('a refused save is taken back and said, not shown as saved', async () => {
    DB.rows.set('a', { id: 'a', entry: entry('a') })
    const h = await hook()
    DB.writeError = 'new row violates row-level security policy'
    act(() => { h.result.current.update((es) => [...es, entry('n')]) })
    await waitFor(() => expect(h.result.current.syncError).toMatch(/refused the save \(new row violates row-level security policy\)\. The change was taken back\./))
    expect(h.result.current.entries.map((e) => e.id)).toEqual(['a'])
  })

  test('a new entry whose id the account already holds is not shown as saved', async () => {
    const h = await hook()
    DB.rows.set('n', { id: 'n', entry: entry('n', { notes: 'the account’s own' } as Partial<JournalEntry>) })
    act(() => { h.result.current.update((es) => [...es, entry('n')]) })
    await waitFor(() => expect(h.result.current.syncError).toMatch(/1 new entry was not saved: the account already holds that id/))
    expect(h.result.current.entries).toEqual([])
    expect((DB.rows.get('n')!.entry as any).notes).toBe('the account’s own')
  })

  test('the one-time import adds the browser’s missing entries by id, rewrites nothing, and leaves the browser copy', async () => {
    const accountA = entry('a', { notes: 'account version' } as Partial<JournalEntry>)
    DB.rows.set('a', { id: 'a', entry: accountA })
    const browserRaw = serializeJournal([entry('a', { notes: 'browser version' } as Partial<JournalEntry>), entry('b'), entry('c')], [])
    window.localStorage.setItem(STORAGE_KEY, browserRaw)
    const h = await hook()
    expect(h.result.current.pendingImport).toBe(2)
    let msg = ''
    await act(async () => { msg = await h.result.current.importBrowser() })
    expect(msg).toBe('Imported 2 entries from this browser. This browser’s copy is unchanged.')
    expect(DB.calls.at(-1)).toEqual({ ids: ['b', 'c'], ignoreDuplicates: true })
    expect(DB.rows.get('a')!.entry).toEqual(accountA)
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(browserRaw)
    expect(h.result.current.entries.map((e) => e.id).sort()).toEqual(['a', 'b', 'c'])
    expect(h.result.current.pendingImport).toBe(0)
    await act(async () => { msg = await h.result.current.importBrowser() })
    expect(msg).toMatch(/Nothing to import/)
  })

  test('signed out, the journal is this browser’s, exactly as before', async () => {
    DB.session = null
    window.localStorage.setItem(STORAGE_KEY, serializeJournal([entry('local')], []))
    const h = await hook()
    expect(h.result.current.mode).toBe('BROWSER')
    expect(h.result.current.entries.map((e) => e.id)).toEqual(['local'])
    act(() => { h.result.current.update((es) => [...es, entry('x')]) })
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).map((e: JournalEntry) => e.id)).toEqual(['local', 'x'])
    expect(DB.calls).toEqual([])
  })
})

describe('the journal page', () => {
  test('says the journal is under the account, offers the import, and tags its panels YOUR ACCOUNT', async () => {
    const { render, screen } = await import('@testing-library/react')
    DB.rows.set('a', { id: 'a', entry: entry('a') })
    window.localStorage.setItem(STORAGE_KEY, serializeJournal([entry('b')], []))
    const { default: JournalPage } = await import('@/app/journal/page')
    render(<JournalPage />)
    await waitFor(() => expect(screen.getByTestId('storage-note').textContent).toMatch(/Stored under your account/))
    expect(screen.getByTestId('journal-import-browser').textContent).toMatch(/This browser holds 1 journal entry your account does not/)
    expect(screen.getByTestId('journal-stats').textContent).toMatch(/YOUR ACCOUNT/)
  })
})
