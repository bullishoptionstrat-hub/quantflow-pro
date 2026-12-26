'use client'
import { useFlowFeed } from '@/hooks/useFlowFeed'

/**
 * Subscribes the store to the live feed, once, for every page.
 *
 * `useFlowFeed` used to be called only inside `FlowFeed`, the table on /flow.
 * The socket was therefore never opened on any other page, while the sidebar
 * and the status strip — mounted in the layout on every page — read the
 * store's `connected` flag. So /desk, /settings and the rest said
 * FEED DISCONNECTED against a backend that was streaming, power alerts never
 * arrived off /flow, and the flow table started empty on every visit because
 * nothing had been collected while the reader was elsewhere.
 *
 * It renders nothing. It must be mounted exactly once: `useFlowFeed` adds one
 * `flow_batch` listener, and two mounts would add every signal twice.
 */
export function FlowFeedConnector() {
  useFlowFeed()
  return null
}
