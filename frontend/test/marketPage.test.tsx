import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import MarketLabPage from '@/app/markets/page'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(location.search) }))
vi.mock('@/lib/apiFetch', () => ({
  apiFetch: vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ quotes: [] }) })),
}))
vi.mock('@/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
    },
  },
}))

const key = 'qf:market:1:local'
beforeEach(() => localStorage.removeItem(key))
afterEach(() => {
  localStorage.removeItem(key)
  history.replaceState(null, '', '/')
})

test('the workspace opens a selected symbol, never seeds missing history and keeps notes local', async () => {
  history.replaceState(null, '', '/markets/?view=brief&symbol=ES')
  render(<MarketLabPage />)
  const notes = await screen.findByRole('textbox', { name: 'Research notes for ES' })
  expect(screen.getByText(/ES · Daily history needed/)).toBeTruthy()
  expect(screen.queryByRole('img', { name: /scenario band/ })).toBeNull()
  fireEvent.change(notes, { target: { value: 'Check the invalidation first.' } })
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)!).notes.ES).toContain('invalidation'))
})
test('no silent overwrite on malformed local storage', async () => {
  localStorage.setItem(key, 'broken backup')
  history.replaceState(null, '', '/markets/?view=monitor')
  render(<MarketLabPage />)
  expect(await screen.findByRole('alert')).toBeTruthy()
  fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: 'Unpin SPY' }))
  expect(localStorage.getItem(key)).toBe('broken backup')
})
test('portfolio entries remain unvalued without an eligible mark', async () => {
  history.replaceState(null, '', '/markets/?view=portfolio&symbol=SPY')
  render(<MarketLabPage />)
  const add = await screen.findByRole('button', { name: 'Add holding' })
  fireEvent.change(screen.getByLabelText('Shares'), { target: { value: '3' } })
  fireEvent.change(screen.getByLabelText('Avg cost'), { target: { value: '125' } })
  fireEvent.click(add)
  expect(screen.getByText(/Missing 1 marks/)).toBeTruthy()
  expect(screen.getByText('$375.00')).toBeTruthy()
  expect(within(screen.getByRole('table')).queryByText('$0.00')).toBeNull()
})
test('a chart reads the chosen CSV and excludes bars and quotes from local persistence', async () => {
  history.replaceState(null, '', '/markets/?view=chart&symbol=ES')
  render(<MarketLabPage />)
  const input = await screen.findByLabelText('Import bars file')
  const csv = 'date,open,high,low,close,volume\n2024-10-10,10,12,10,11,9\n2024-10-11,11,13,10,12,8'
  fireEvent.change(input, { target: { files: [{ size: csv.length, text: async () => csv }] } })
  expect(await screen.findByRole('img', { name: 'ES daily prices' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Unpin ES' }))
  const stored = JSON.parse(localStorage.getItem(key)!)
  expect(stored.pinned).not.toContain('ES')
  expect(stored).not.toHaveProperty('quotes')
  expect(JSON.stringify(stored)).not.toContain('2024-10-10')
})
