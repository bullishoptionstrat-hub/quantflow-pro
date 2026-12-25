/**
 * The live feed is subscribed once, in the layout, so FEED CONNECTED reflects
 * the socket on every page — not only while /flow is open.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, waitFor, act } from '@testing-library/react'
import { useStore } from '@/store/useStore'
import { FlowFeedConnector } from '@/components/flow/FlowFeedConnector'

type Handler = (...a: unknown[]) => void
const listeners = new Map<string, Set<Handler>>()
const fake = {
  connected: false,
  on: vi.fn((e: string, h: Handler) => { if (!listeners.has(e)) listeners.set(e, new Set()); listeners.get(e)!.add(h) }),
  off: vi.fn((e: string, h?: Handler) => { if (h) listeners.get(e)?.delete(h); else listeners.delete(e) }),
  emit: vi.fn(),
}
const fire = (e: string, ...a: unknown[]) => listeners.get(e)?.forEach((h) => h(...a))
const count = (e: string) => listeners.get(e)?.size ?? 0

vi.mock('@/lib/socket', () => ({ getSocket: () => fake, disconnectSocket: vi.fn() }))

const ROOT = join(__dirname, '..')
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')

beforeEach(() => {
  listeners.clear()
  fake.connected = false
  useStore.setState({ connected: false })
})

describe('feed subscription lives in the layout', () => {
  it('the layout mounts the connector and the /flow table no longer subscribes', () => {
    expect(src('app/layout.tsx')).toMatch(/<FlowFeedConnector\s*\/>/)
    expect(src('components/flow/FlowFeed.tsx')).not.toMatch(/useFlowFeed\s*\(/)
    // Mounted once: a second mount would add every signal twice.
    const mounts = src('app/layout.tsx').match(/<FlowFeedConnector/g)
    expect(mounts?.length).toBe(1)
  })

  it('reports a socket that is already connected, without waiting for a connect event', async () => {
    fake.connected = true
    render(<FlowFeedConnector />)
    await waitFor(() => expect(useStore.getState().connected).toBe(true))
  })

  it('follows connect and disconnect', async () => {
    render(<FlowFeedConnector />)
    await waitFor(() => expect(count('connect')).toBe(1))
    act(() => fire('connect'))
    expect(useStore.getState().connected).toBe(true)
    act(() => fire('disconnect'))
    expect(useStore.getState().connected).toBe(false)
  })

  it('unmount removes only its own listeners', async () => {
    const other = vi.fn()
    fake.on('flow_batch', other)
    const { unmount } = render(<FlowFeedConnector />)
    await waitFor(() => expect(count('flow_batch')).toBe(2))
    unmount()
    expect(count('connect')).toBe(0)
    expect(count('disconnect')).toBe(0)
    expect(listeners.get('flow_batch')?.has(other)).toBe(true)
    expect(count('flow_batch')).toBe(1)
  })
})
