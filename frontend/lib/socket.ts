import { io, Socket } from 'socket.io-client'
import { supabase } from './supabase'
import { isDemoModeEnabled } from './demo'

let socket: Socket | null = null
let authSubscription: { unsubscribe: () => void } | null = null
let lastAttemptHadToken = false
let refusals = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

/**
 * How long to wait before asking again after the server refused a handshake.
 *
 * socket.io does **not** reconnect after a middleware refusal: `connect_error`
 * from `io.use` leaves `socket.active` false and the client sits there. That
 * is right for a reader with no session, and wrong for one with a session
 * whose verification failed transiently (Supabase rate-limiting `getUser`, a
 * backend mid-deploy). Before this, one such refusal left the feed
 * disconnected until a page reload or the hourly TOKEN_REFRESHED event.
 * Doubling from 5s, capped at a minute.
 */
export function refusalRetryDelayMs(attempt: number): number {
  const n = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0
  return Math.min(60_000, 5_000 * 2 ** n)
}

/**
 * The live flow feed.
 *
 * The backend gates the handshake on the same terms as `/api/flow`: a Supabase
 * access token, or the demo tier when the deployment has set `DEMO_MODE=1` and
 * the client asks for it. Before that gate existed this connected with no
 * credentials at all, from any origin.
 *
 * `auth` is a **callback, not an object**, and that is the whole reason this
 * file is more than three lines. socket.io re-invokes it before every
 * connection attempt, so a reconnect picks up the current access token.
 * Passing a plain object would freeze whatever token existed when the singleton
 * was first built — and Supabase access tokens are short-lived, so the socket
 * would keep working until the first network blip and then start failing its
 * handshake with a token that expired an hour ago. A page reload always looks
 * fine, which is what makes that failure mode easy to ship.
 */
export function getSocket(): Socket {
  if (socket) return socket

  // Same default as BACKEND_URL in next.config.js. The socket connects to the
  // backend directly (rewrites do not proxy WebSockets), so a production build
  // with no NEXT_PUBLIC_WS_URL must not fall back to localhost: that is the
  // reader's own machine, and the feed would never connect.
  const WS_URL =
    process.env.NEXT_PUBLIC_WS_URL ||
    (process.env.NODE_ENV === 'development'
      ? 'http://localhost:3001'
      : 'https://quantflow-pro-backend.onrender.com')

  socket = io(WS_URL, {
    autoConnect: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000,
    timeout: 20000,
    transports: ['websocket', 'polling'],
    auth: (cb) => {
      // Called before each attempt. Fetching the session here rather than
      // closing over it is what keeps a refreshed token from being ignored.
      supabase.auth.getSession()
        .then(({ data: { session } }) => {
          const token = session?.access_token
          lastAttemptHadToken = Boolean(token)
          if (token) return cb({ token })
          // No session: ask for the demo tier. The backend still refuses unless
          // it has DEMO_MODE=1 — two independent conditions, as with the REST
          // header — so this is a request, not a bypass.
          cb(isDemoModeEnabled() ? { demo: true } : {})
        })
        .catch(() => {
          lastAttemptHadToken = false
          cb(isDemoModeEnabled() ? { demo: true } : {})
        })
    },
  })

  socket.on('connect', () => {
    refusals = 0
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  })

  socket.on('connect_error', (err) => {
    // A refusal at the handshake is not retried by socket.io itself. Retry it
    // only when this attempt carried a session token: with no session the
    // answer will not change until a sign-in, which reconnects on its own.
    const s = socket
    if (s && !s.active && lastAttemptHadToken && !retryTimer) {
      const delay = refusalRetryDelayMs(refusals++)
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (socket === s && !s.connected) s.connect()
      }, delay)
    }

    // The backend's reason is deliberately coarse ("Unauthorized") because it
    // crosses to an unauthenticated caller. Say plainly what it means here,
    // where the reader is the developer.
    //
    // This used to end "Showing simulated prints instead of real flow", which
    // was true when `useFlowFeed` invented an event every eight seconds and
    // has not been true since that was deleted. Nothing substitutes for a
    // refused feed now: the store stays empty and every page built from it
    // says which kind of empty it is.
    const unauthorized = /unauthorized/i.test(err.message)
    console.warn(
      unauthorized
        ? '[Socket] Refused: the live feed needs a signed-in session, or a backend ' +
          'with DEMO_MODE=1. No flow will arrive until one of those is true.'
        : `[Socket] Connection error: ${err.message}`,
    )
  })

  // A sign-in or sign-out has to reach a socket that is already open: the
  // handshake happened under the old identity and the server will not
  // re-evaluate it on its own.
  if (!authSubscription) {
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'TOKEN_REFRESHED') {
        // Reconnect rather than rebuild: `auth` is re-read on the next attempt.
        socket?.disconnect().connect()
      }
    })
    authSubscription = data.subscription
  }

  return socket
}

export function disconnectSocket() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  refusals = 0
  if (socket) {
    socket.disconnect()
    socket = null
  }
  if (authSubscription) {
    authSubscription.unsubscribe()
    authSubscription = null
  }
}
