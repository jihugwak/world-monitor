// Client-side reader for the cloud-collected snapshot (feed-snapshot.json).
//
// Article panels ask here first. We fetch EVERY configured snapshot source in
// parallel (the Cloudflare Worker plus the GitHub Pages fallback), keep the one
// with the newest `generatedAt`, and memoize it for a short TTL — so a refresh
// cycle across 20 panels costs one request per source, not per panel.
//
// Picking the freshest (rather than "first that answers 200") matters: a
// collector whose cron has stalled still serves a valid-but-stale document, and
// we must not let that shadow a fresher sibling.

import { loadSettings } from './settings';
import type { FeedItem, FetchedFeed } from './types';

interface SnapshotFeed {
  inputUrl: string;
  feedUrl: string;
  title: string;
  kind: string;
  live?: boolean;
  ok: boolean;
  error?: string;
  items: FeedItem[];
}

interface SnapshotDoc {
  generatedAt: number;
  okCount: number;
  total: number;
  feeds: SnapshotFeed[];
}

const TTL_MS = 30_000;

/** A snapshot older than this is "stale": callers should top it up by hitting
 *  the origin feed directly (see FeedPanel). Generous enough to absorb normal
 *  cron jitter, tight enough that a dead collector is noticed within minutes. */
export const STALE_AFTER_MS = 10 * 60_000;

// Hard-coded fallback(s) tried alongside the user's configured snapshotUrl. The
// GitHub Actions Pages snapshot backs up the primary Cloudflare Worker.
const FALLBACK_URLS = ['https://jihugwak.github.io/world-monitor/feed-snapshot.json'];

let cache: { at: number; doc: SnapshotDoc } | null = null;
let inflight: Promise<SnapshotDoc | null> | null = null;
// Set by invalidateSnapshot(); the next load asks the primary collector to
// re-collect right now (?refresh=1) instead of just re-reading its store.
let forceNext = false;

/** Ordered list of snapshot URLs: configured primary, then fallbacks. */
function snapshotUrls(): string[] {
  const primary = loadSettings().snapshotUrl;
  return [...new Set([primary, ...FALLBACK_URLS].filter((u) => u.length > 0))];
}

/** True when at least one snapshot source is configured. */
export function snapshotEnabled(): boolean {
  return snapshotUrls().length > 0;
}

/** Drop the memoized document so the next read hits the network. Called on a
 *  manual refresh so the button always re-asks the collectors. */
export function invalidateSnapshot(): void {
  cache = null;
  forceNext = true;
}

/** generatedAt of the snapshot currently in memory (0 if none). */
export function snapshotGeneratedAt(): number {
  return cache?.doc.generatedAt ?? 0;
}

/** True when the in-memory snapshot is older than STALE_AFTER_MS. */
export function snapshotIsStale(): boolean {
  const at = snapshotGeneratedAt();
  return at > 0 && Date.now() - at > STALE_AFTER_MS;
}

function withRefresh(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set('refresh', '1');
    return u.href;
  } catch {
    return url;
  }
}

async function fetchDoc(url: string, signal?: AbortSignal): Promise<SnapshotDoc | null> {
  try {
    const r = await fetch(url, { signal, cache: 'no-store' });
    if (!r.ok) return null;
    const doc = (await r.json()) as SnapshotDoc;
    if (!doc || !Array.isArray(doc.feeds)) return null;
    if (typeof doc.generatedAt !== 'number') doc.generatedAt = 0;
    return doc;
  } catch {
    return null;
  }
}

async function loadSnapshot(signal?: AbortSignal): Promise<SnapshotDoc | null> {
  const urls = snapshotUrls();
  if (urls.length === 0) return null;

  if (cache && Date.now() - cache.at < TTL_MS) return cache.doc;

  // Coalesce the burst of concurrent panel refreshes into one request cycle.
  if (inflight) return inflight;

  const force = forceNext;
  forceNext = false;

  inflight = (async () => {
    try {
      const primary = loadSettings().snapshotUrl;
      const docs = await Promise.all(
        urls.map((u) => fetchDoc(force && u === primary ? withRefresh(u) : u, signal)),
      );
      let best: SnapshotDoc | null = null;
      for (const d of docs) {
        if (d && (!best || d.generatedAt > best.generatedAt)) best = d;
      }
      // Never regress: a stale cache that's newer than everything the network
      // just returned stays in place.
      if (best && (!cache || best.generatedAt >= cache.doc.generatedAt)) {
        cache = { at: Date.now(), doc: best };
        return best;
      }
      return cache ? cache.doc : null;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

/** Origin of the primary snapshot source (the Cloudflare Worker), used for its
 *  sibling endpoints like /live. Empty if no usable snapshot URL is set. */
function snapshotOrigin(): string {
  try {
    return new URL(loadSettings().snapshotUrl).origin;
  } catch {
    return '';
  }
}

/** Resolve a YouTube channel's currently-live videoId via the Worker's /live
 *  endpoint (server-side, no CORS — works on mobile where a client-side scrape
 *  is blocked). Returns null on any failure so the caller can fall back. */
export async function resolveLiveVideoId(
  channelId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const origin = snapshotOrigin();
  if (!origin) return null;
  try {
    const r = await fetch(`${origin}/live?channel=${channelId}`, { signal });
    if (!r.ok) return null;
    const j = (await r.json()) as { videoId?: string | null };
    return typeof j.videoId === 'string' && j.videoId ? j.videoId : null;
  } catch {
    return null;
  }
}

export interface SnapshotResult extends FetchedFeed {
  /** When the collector produced this document. */
  generatedAt: number;
  /** True if the document is older than STALE_AFTER_MS. */
  stale: boolean;
}

/** Return pre-parsed items for a feed from the snapshot, or null to signal the
 *  caller should fetch the origin directly (snapshot off or missing). */
export async function getSnapshotFeed(
  feedUrl: string,
  inputUrl: string,
  signal?: AbortSignal,
): Promise<SnapshotResult | null> {
  const doc = await loadSnapshot(signal);
  if (!doc) return null;
  const f = doc.feeds.find((x) => x.feedUrl === feedUrl || x.inputUrl === inputUrl);
  if (!f || !f.ok || f.items.length === 0) return null;
  return {
    title: f.title,
    items: f.items,
    generatedAt: doc.generatedAt,
    stale: Date.now() - doc.generatedAt > STALE_AFTER_MS,
  };
}
