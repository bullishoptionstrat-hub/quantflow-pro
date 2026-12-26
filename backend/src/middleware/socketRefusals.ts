/**
 * Refused Socket.IO handshakes, logged on the server and never described to
 * the client.
 *
 * `authenticateSocket` answers a refused caller with a bare "Unauthorized", on
 * purpose: the message crosses to an unauthenticated caller and must not say
 * which condition failed. That left the operator with nothing either — a
 * deployment whose every socket is refused (no Supabase client, an expired
 * session, a demo cookie against a backend without DEMO_MODE) looked, from the
 * server, exactly like one nobody was connecting to.
 *
 * So the category is recorded here, server-side only, with the caller's
 * `Origin` header. The token is never passed in and so can never be logged.
 * Logging follows `noteUnparsedFrame`'s rule — the first refusal of each
 * category, then every `LOG_EVERY`th — because a client retrying in a loop
 * refuses once per attempt and a line per attempt is its own outage.
 */
export type SocketRefusalCategory =
  /** No token, and the demo tier was not asked for. */
  | 'NO_CREDENTIALS'
  /** A token was sent and the verifier said it is not a session. */
  | 'TOKEN_REJECTED'
  /** A token was sent and could not be checked: no Supabase client, or the call failed. */
  | 'VERIFIER_UNAVAILABLE'
  /** The demo tier was asked for and this backend does not have DEMO_MODE=1. */
  | 'DEMO_DISABLED';

export const SOCKET_REFUSAL_CATEGORIES: readonly SocketRefusalCategory[] =
  ['NO_CREDENTIALS', 'TOKEN_REJECTED', 'VERIFIER_UNAVAILABLE', 'DEMO_DISABLED'];

export const LOG_EVERY = 100;
const MAX_ORIGIN_CHARS = 200;

const counts: Record<SocketRefusalCategory, number> = {
  NO_CREDENTIALS: 0, TOKEN_REJECTED: 0, VERIFIER_UNAVAILABLE: 0, DEMO_DISABLED: 0,
};

/**
 * The Origin header as it is safe to print: a single string, control
 * characters removed (no forged log lines), bounded in length. Anything else
 * is said to be absent rather than guessed.
 */
export function originForLog(origin: unknown): string {
  if (typeof origin !== 'string' || origin.trim() === '') return '(no origin)';
  // eslint-disable-next-line no-control-regex
  const clean = origin.replace(/[\u0000-\u001f\u007f]/g, '?');
  return clean.length > MAX_ORIGIN_CHARS ? `${clean.slice(0, MAX_ORIGIN_CHARS)}…` : clean;
}

export function noteSocketRefusal(
  category: SocketRefusalCategory,
  origin: unknown,
  log: (line: string) => void = (l) => console.warn(l),
): void {
  counts[category] += 1;
  const n = counts[category];
  if (n === 1 || n % LOG_EVERY === 0) {
    log(`[socket] handshake refused: ${category} from ${originForLog(origin)} (${n} ${category} refusal(s) since boot)`);
  }
}

/** Refusals per category since boot. */
export function socketRefusalCounts(): Readonly<Record<SocketRefusalCategory, number>> {
  return { ...counts };
}

/** Test seam only. */
export function resetSocketRefusalsForTest(): void {
  for (const k of SOCKET_REFUSAL_CATEGORIES) counts[k] = 0;
}
