/**
 * Received TradingView ideas: deduplicated, bounded, in memory.
 *
 * **Dedup key.** An alert that carries `alertId` is keyed by it; one without
 * is keyed by its content hash. The two live in separate namespaces, so an
 * alertId that happens to equal some hash cannot collide with it.
 *
 * **A repeated key is a duplicate only when the content is the same.** An
 * alertId arriving again with *different* content is not a retry of the first
 * alert; treating it as one would silently drop a distinct alert. It is
 * refused as a `CONFLICT`, loudly, the way a `HISTORY_COLLISION` is recorded
 * rather than merged (CLAUDE.md, signal identity). Content without an alertId
 * includes the bar time, so the same signal on two bars is two ideas; an alert
 * that sends neither `alertId` nor `time` and repeats itself word for word
 * within the window is, by its own content, the same alert.
 *
 * **Bounded.** The window is `TRADINGVIEW_DEDUP_TTL_MS`; keys are swept on
 * every receive, and past `maxKeys` the oldest is evicted early and counted in
 * `evictedBeforeTtl` (a retry of an evicted alert is then accepted twice, which
 * the count makes visible). The recent list keeps the newest `maxRecent`.
 * Nothing persists: a restart empties both.
 */
import type { TradingViewIdea } from './adapter';

export const TRADINGVIEW_DEDUP_TTL_MS = 10 * 60_000;
export const TRADINGVIEW_MAX_RECENT = 200;
export const TRADINGVIEW_MAX_KEYS = 5_000;

export interface ReceivedIdea extends TradingViewIdea {
  /** Server receipt time, epoch ms. */
  receivedAt: number;
}

export type ReceiveResult =
  | { status: 'ACCEPTED'; idea: ReceivedIdea }
  | { status: 'DUPLICATE'; idea: ReceivedIdea }
  | { status: 'CONFLICT'; alertId: string };

export interface InboxCounts {
  accepted: number;
  duplicates: number;
  conflicts: number;
  refused: number;
  unauthorized: number;
  evictedBeforeTtl: number;
}

export function dedupKey(idea: Pick<TradingViewIdea, 'alertId' | 'contentHash'>): string {
  return idea.alertId !== null ? `alert:${idea.alertId}` : `hash:${idea.contentHash}`;
}

export class TradingViewInbox {
  private readonly keys = new Map<string, { at: number; idea: ReceivedIdea }>();
  private readonly ideas: ReceivedIdea[] = [];
  readonly counts: InboxCounts = { accepted: 0, duplicates: 0, conflicts: 0, refused: 0, unauthorized: 0, evictedBeforeTtl: 0 };

  constructor(
    readonly ttlMs = TRADINGVIEW_DEDUP_TTL_MS,
    readonly maxRecent = TRADINGVIEW_MAX_RECENT,
    readonly maxKeys = TRADINGVIEW_MAX_KEYS,
  ) {}

  private sweep(now: number): void {
    // Insertion order is arrival order, so expired keys are at the front.
    for (const [k, v] of this.keys) {
      if (now - v.at < this.ttlMs) break;
      this.keys.delete(k);
    }
  }

  receive(idea: TradingViewIdea, now: number): ReceiveResult {
    this.sweep(now);
    const key = dedupKey(idea);
    const seen = this.keys.get(key);
    if (seen) {
      if (seen.idea.contentHash === idea.contentHash) { this.counts.duplicates++; return { status: 'DUPLICATE', idea: seen.idea }; }
      this.counts.conflicts++;
      return { status: 'CONFLICT', alertId: idea.alertId ?? '' };
    }
    const received: ReceivedIdea = { ...idea, receivedAt: now };
    this.keys.set(key, { at: now, idea: received });
    while (this.keys.size > this.maxKeys) {
      const oldest = this.keys.keys().next().value as string;
      this.keys.delete(oldest);
      this.counts.evictedBeforeTtl++;
    }
    this.ideas.unshift(received);
    if (this.ideas.length > this.maxRecent) this.ideas.length = this.maxRecent;
    this.counts.accepted++;
    return { status: 'ACCEPTED', idea: received };
  }

  /** Newest first. */
  recent(): ReceivedIdea[] { return this.ideas.slice(); }
}
