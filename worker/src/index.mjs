// World Monitor — Cloudflare Worker feed collector.
//
// Endpoints:
//   GET /feed-snapshot.json → the CURRENT day's accumulated feed items (KST),
//        newest-first, deduped. Items pile up from 00:00 KST and reset at the
//        next 00:00 (previous day's KV entry auto-expires). Served with CORS.
//        Add ?refresh=1 (manual refresh button) to re-collect right now when the
//        stored copy is older than MANUAL_REFRESH_MIN_AGE_MS.
//   GET /proxy?url=https://… → CORS proxy restricted to RSS/Atom/XML bodies, so
//        the app can read user-added feeds the cron doesn't know about (the
//        public keyless proxies it used to rely on have all shut down).
//   GET /live?channel=UC… → resolves a channel's currently-live videoId
//        server-side (no CORS), so mobile browsers can show live tiles that a
//        client-side scrape can't reach.
//
// A cron (see wrangler.toml, every 2 min) accumulates into Workers KV even when
// the app is closed. Each pass handles only FEEDS_PER_PASS feeds (the ones
// longest un-attempted) and a lightweight regex parser keeps CPU within the
// free tier's 10ms budget.

import SEEDS from '../../src/data/seed-feeds.json';

const SERVE_TTL = 30; // seconds downstream may reuse the snapshot
// If a request finds the stored snapshot older than this, re-collect in the
// background (self-heal when the cron trigger stalls). Slightly above the cron
// period so a healthy cron never triggers it.
const REFRESH_IF_OLDER_MS = 3 * 60_000;
// ?refresh=1 re-collects synchronously if the stored copy is at least this old.
// Keeps a click-happy user (and KV's 1,000 writes/day free tier) in check.
const MANUAL_REFRESH_MIN_AGE_MS = 60_000;
const PROXY_MAX_BYTES = 2 * 1024 * 1024;
const LIVE_TTL = 60; // seconds to cache a /live lookup
const FETCH_TIMEOUT_MS = 8000;
const MAX_ITEMS_PER_FETCH = 40; // per feed, per collection pass
// Feeds fetched+parsed per pass. The free tier allows 10ms CPU per invocation
// and a full 22-feed pass measured ~25ms cold, which is exactly how the cron
// silently died (outcome: exceededCpu). Each pass takes the feeds that have
// gone longest without an attempt, so every feed cycles every ~12 minutes.
// (6 per pass measured 8-11ms live — no margin.)
const FEEDS_PER_PASS = 4;
const MAX_ITEMS_PER_DAY = 150; // per feed, accumulated over the day
const DAY_TTL_SECONDS = 60 * 60 * 26; // KV entry lives ~26h → auto-wipes next day
const RETRIES = 2;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': '*',
};

export default {
  // Cron: accumulate into the current KST day's bucket, independent of clients.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(accumulateOnce(env));
  },

  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);

    if (url.pathname.endsWith('/live')) {
      return handleLive(url);
    }

    if (url.pathname.endsWith('/proxy')) {
      return handleProxy(url);
    }

    if (url.pathname.endsWith('/feed-snapshot.json')) {
      const manual = url.searchParams.get('refresh') === '1';
      let stored = await env.SNAPSHOT.get(dayKey());
      const age = stored ? Date.now() - generatedAtOf(stored) : Infinity;
      if (!stored || (manual && age >= MANUAL_REFRESH_MIN_AGE_MS)) {
        // First request of a fresh day (before the first cron fired), or the
        // user hit refresh: collect now and answer with the fresh document.
        stored = JSON.stringify(await accumulateOnce(env));
      } else if (age > REFRESH_IF_OLDER_MS) {
        // Cron stalled? Serve what we have now, refresh behind the response so
        // the next poll gets fresh items.
        ctx.waitUntil(accumulateOnce(env));
      }
      return new Response(stored, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': manual ? 'no-store' : `public, max-age=${SERVE_TTL}`,
          ...CORS,
        },
      });
    }

    const body = 'World Monitor feed collector — GET /feed-snapshot.json';
    return new Response(body, {
      status: url.pathname === '/' ? 200 : 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS },
    });
  },
};

// ── Daily accumulation ─────────────────────────────────────

// Coalesce concurrent triggers inside one isolate into a single collection so
// a burst of clients doesn't fan out into parallel passes (and KV writes).
let refreshPromise = null;
function accumulateOnce(env) {
  if (!refreshPromise) {
    refreshPromise = accumulate(env).finally(() => (refreshPromise = null));
  }
  return refreshPromise;
}

/** Cheap peek at `generatedAt` without parsing the whole document. */
function generatedAtOf(stored) {
  const m = /"generatedAt":\s*(\d+)/.exec(stored.slice(0, 200));
  return m ? Number(m[1]) : 0;
}

function kstDate(ts = Date.now()) {
  return new Date(ts + KST_OFFSET_MS).toISOString().slice(0, 10); // YYYY-MM-DD
}
function dayKey(ts = Date.now()) {
  return `day:${kstDate(ts)}`;
}

async function accumulate(env) {
  const key = dayKey();
  let prev = await env.SNAPSHOT.get(key, 'json');
  if (!prev) {
    // New KST day: start from yesterday's document so panels never go blank
    // while the passes catch up; every feed is marked due immediately.
    const y = await env.SNAPSHOT.get(dayKey(Date.now() - 86_400_000), 'json');
    if (y) prev = { ...y, feeds: y.feeds.map((f) => ({ ...f, attemptedAt: 0 })) };
  }
  const prevByUrl = new Map((prev?.feeds ?? []).map((f) => [f.feedUrl, f]));
  const due = SEEDS.map((seed) => ({
    seed,
    at: prevByUrl.get(seed.feedUrl ?? seed.url)?.attemptedAt ?? 0,
  }))
    .sort((a, b) => a.at - b.at)
    .slice(0, FEEDS_PER_PASS)
    .map((x) => x.seed);
  const fresh = await Promise.all(due.map(collectOne));
  const merged = mergeDay(prev, fresh);
  await env.SNAPSHOT.put(key, JSON.stringify(merged), { expirationTtl: DAY_TTL_SECONDS });
  console.log(`pass: ${fresh.filter((f) => f.ok).length}/${fresh.length} ok — ${due.map((d) => d.title).join(', ')}`);
  return merged;
}

/** Fold one pass's results into the day document. Feeds not in this pass keep
 *  their previous state; the output always lists every seed, in seed order. */
function mergeDay(prev, fresh) {
  const now = Date.now();
  const prevByUrl = new Map((prev?.feeds ?? []).map((f) => [f.feedUrl, f]));
  const freshByUrl = new Map(fresh.map((f) => [f.feedUrl, f]));
  const feeds = SEEDS.map((seed) => {
    const feedUrl = seed.feedUrl ?? seed.url;
    const pf = prevByUrl.get(feedUrl);
    const ff = freshByUrl.get(feedUrl);
    if (!ff) {
      return (
        pf ?? {
          inputUrl: seed.url,
          feedUrl,
          title: seed.title,
          kind: seed.kind,
          live: seed.live,
          ok: false,
          attemptedAt: 0,
          items: [],
        }
      );
    }
    const prevItems = pf?.items ?? [];
    // If this fetch failed, keep whatever we already had for the day.
    const freshItems = ff.ok ? ff.items : [];
    const byId = new Map();
    for (const it of prevItems) byId.set(it.id, it);
    for (const it of freshItems) byId.set(it.id, it); // fresh wins on dupes
    const items = [...byId.values()]
      .sort((a, b) => b.pubDate - a.pubDate)
      .slice(0, MAX_ITEMS_PER_DAY);
    return {
      inputUrl: ff.inputUrl,
      feedUrl: ff.feedUrl,
      title: ff.title || pf?.title || '',
      kind: ff.kind,
      live: ff.live,
      ok: ff.ok || prevItems.length > 0,
      error: ff.ok ? undefined : ff.error,
      attemptedAt: now,
      fetchedAt: ff.ok ? now : pf?.fetchedAt,
      items,
    };
  });
  return {
    generatedAt: now,
    day: kstDate(),
    okCount: feeds.filter((f) => f.ok).length,
    total: feeds.length,
    feeds,
  };
}

async function collectOne(seed) {
  const feedUrl = seed.feedUrl ?? seed.url;
  const base = { inputUrl: seed.url, feedUrl, title: seed.title, kind: seed.kind, live: seed.live };
  try {
    const xml = await fetchText(feedUrl, MAX_ITEMS_PER_FETCH);
    const parsed = parseXml(xml);
    const items = parsed.items
      .filter((it) => it.link || it.title)
      .sort((a, b) => b.pubDate - a.pubDate)
      .slice(0, MAX_ITEMS_PER_FETCH);
    return { ...base, title: parsed.title || seed.title, ok: true, items };
  } catch (e) {
    return { ...base, ok: false, error: String(e && e.message ? e.message : e), items: [] };
  }
}

// ── XML-only CORS proxy for user-added feeds ───────────────

async function handleProxy(url) {
  const target = url.searchParams.get('url') || '';
  let t;
  try {
    t = new URL(target);
  } catch {
    return json({ error: 'bad url' }, 400);
  }
  if (t.protocol !== 'https:' && t.protocol !== 'http:') {
    return json({ error: 'bad scheme' }, 400);
  }
  let body;
  try {
    body = await fetchText(t.href);
  } catch (e) {
    return json({ error: String(e && e.message ? e.message : e) }, 502);
  }
  if (body.length > PROXY_MAX_BYTES) return json({ error: 'too large' }, 413);
  // Only relay things that look like a feed — this is not a general proxy.
  const head = body.slice(0, 4000);
  if (!/<(\?xml|rss|feed|rdf:RDF)\b/i.test(head)) {
    return json({ error: 'not a feed' }, 415);
  }
  return new Response(body, {
    headers: {
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': `public, max-age=${SERVE_TTL}`,
      ...CORS,
    },
  });
}

// ── Live videoId resolution (server-side, no CORS) ─────────

async function handleLive(url) {
  const cid = url.searchParams.get('channel') || '';
  if (!/^UC[\w-]{22}$/.test(cid)) {
    return json({ videoId: null, error: 'bad channel' }, 400);
  }
  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/live?channel=${cid}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const videoId = await liveVideoId(cid);
  const res = json({ videoId }, 200, `public, max-age=${LIVE_TTL}`);
  // Only cache positive-or-negative briefly; both are fine to reuse for 60s.
  await cache.put(cacheKey, res.clone());
  return res;
}

async function liveVideoId(cid) {
  try {
    const html = await fetchText(`https://www.youtube.com/channel/${cid}/live`);
    const m = html.match(
      /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/,
    );
    if (m) return m[1];
  } catch {
    /* fall through */
  }
  try {
    const html = await fetchText(`https://www.youtube.com/channel/${cid}/streams`);
    const m = html.match(/"videoId":"([A-Za-z0-9_-]{11})"[^]{0,1500}?"style":"LIVE"/);
    if (m) return m[1];
  } catch {
    /* none */
  }
  return null;
}

// ── HTTP + XML helpers ─────────────────────────────────────

function json(obj, status = 200, cacheControl) {
  const headers = { 'content-type': 'application/json; charset=utf-8', ...CORS };
  if (cacheControl) headers['cache-control'] = cacheControl;
  return new Response(JSON.stringify(obj), { status, headers });
}

/** Read a body incrementally and stop once `count` items (`</item>` or
 *  `</entry>`) have closed — so a 700KB feed costs only the ~40 items we keep
 *  (CPU is charged for every byte decoded). */
const ITEM_CLOSE = /<\/(?:item|entry)>/g;
async function readUntil(body, count) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let text = '';
  let seen = 0;
  let scanFrom = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    ITEM_CLOSE.lastIndex = scanFrom;
    let m;
    while ((m = ITEM_CLOSE.exec(text))) {
      if (++seen >= count) {
        reader.cancel().catch(() => {});
        return text.slice(0, m.index + m[0].length);
      }
    }
    scanFrom = Math.max(0, text.length - 8); // a close tag may straddle chunks
  }
  return text + dec.decode();
}

async function fetchText(url, stopAfter) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const r = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; WorldMonitorBot/1.0; +https://github.com/)',
          accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return stopAfter ? await readUntil(r.body, stopAfter) : await r.text();
    } catch (e) {
      lastErr = e;
      if (attempt < RETRIES) await sleep(600 * attempt);
    }
  }
  throw lastErr;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseXml(xml) {
  const isAtom = /<feed[\s>]/i.test(xml.slice(0, 2000)) || /<entry[\s>]/i.test(xml);
  const tag = isAtom ? 'entry' : 'item';
  // Cut the document after the first MAX_ITEMS_PER_FETCH items BEFORE any regex
  // touches it. Feeds are newest-first, and some (OpenAI's is 700KB / 1,200
  // items) would otherwise blow the free tier's 10ms CPU budget on their own.
  xml = truncateAfterItems(xml, tag, MAX_ITEMS_PER_FETCH);
  const title = decode(stripCdata(firstTag(xml, 'title'))) || 'Untitled';
  const blocks = matchAll(xml, tag);
  const items = blocks.map((block, i) => (isAtom ? atomItem(block, i) : rssItem(block, i)));
  return { title, items };
}

// Items are intentionally text-only (no description / thumbnail) — the UI shows
// title + time, so extra fields would just bloat the accumulated day.
function rssItem(b, i) {
  const link = decode(stripCdata(firstTag(b, 'link'))) || '';
  return {
    id: decode(stripCdata(firstTag(b, 'guid'))) || link || String(i),
    title: decode(stripCdata(firstTag(b, 'title'))) || '(제목 없음)',
    link,
    pubDate: toMs(firstTag(b, 'pubDate') || firstTag(b, 'dc:date') || firstTag(b, 'date')),
    author: decode(stripCdata(firstTag(b, 'dc:creator') || firstTag(b, 'author'))) || undefined,
  };
}

function atomItem(b, i) {
  let link = '';
  const links = [...b.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const alt = links.find((l) => /rel=["']?alternate/i.test(l)) ?? links[0] ?? '';
  const href = alt.match(/href=["']([^"']+)["']/i);
  if (href) link = decode(href[1]);
  return {
    id: decode(stripCdata(firstTag(b, 'id'))) || link || String(i),
    title: decode(stripCdata(firstTag(b, 'title'))) || '(제목 없음)',
    link,
    pubDate: toMs(firstTag(b, 'published') || firstTag(b, 'updated')),
    author: decode(stripCdata(innerTag(firstBlock(b, 'author') || '', 'name'))) || undefined,
  };
}

function truncateAfterItems(xml, tag, n) {
  const close = `</${tag}>`;
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const at = xml.indexOf(close, pos);
    if (at < 0) return xml; // fewer than n items — keep everything
    pos = at + close.length;
  }
  return xml.slice(0, pos);
}

// Compiled once per (tag, kind) — these run thousands of times per pass.
const RE_CACHE = new Map();
function tagRe(tag, kind) {
  const k = `${kind}:${tag}`;
  let re = RE_CACHE.get(k);
  if (!re) {
    const t = escapeRe(tag);
    re =
      kind === 'inner'
        ? new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)<\\/${t}>`, 'i')
        : new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?<\\/${t}>`, kind === 'all' ? 'gi' : 'i');
    RE_CACHE.set(k, re);
  }
  return re;
}

function firstTag(s, tag) {
  const m = s.match(tagRe(tag, 'inner'));
  return m ? m[1].trim() : '';
}
const innerTag = firstTag;

function firstBlock(s, tag) {
  const m = s.match(tagRe(tag, 'block'));
  return m ? m[0] : '';
}

function matchAll(s, tag) {
  return [...s.matchAll(tagRe(tag, 'all'))].map((m) => m[0]);
}

function stripCdata(s) {
  return (s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}

function toMs(dateStr) {
  const t = dateStr ? Date.parse(dateStr.trim()) : NaN;
  return Number.isFinite(t) ? t : Date.now();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decode(s) {
  if (!s) return '';
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .trim();
}
