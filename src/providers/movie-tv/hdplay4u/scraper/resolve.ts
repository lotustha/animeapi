import { launchBrowser } from "../../../../core/lib/browser.js";
import { Cache } from "../../../../core/cache.js";
import { Logger } from "../../../../core/logger.js";

/**
 * Headless resolver for HDPlay4u real streams.
 *
 * Why this exists: the watch page ships every stream field empty
 * (`m3u8_url:""`, `hls:""`). The real playlist is delivered as a sealed blob —
 * the `k` object on /…?part=1 (`{v,s,c,m,b}`: a base64 ciphertext `b`, salt `s`
 * and PBKDF2 iteration count `m`, keyed by the page's static
 * `__PA_SEAL_KEY__`) — which the site's own, heavily obfuscated player.js
 * decrypts client-side with `window.__PA_UNSEAL__` and writes into
 * `window.__PA_PLAY__.streams[0].m3u8_url`. Replicating that decryption in a
 * plain fetch is brittle (the scheme is versioned, `v:2`), so instead we load
 * the watch page in the app's shared puppeteer-real-browser, let the player
 * decrypt, and read the resolved URL straight off `__PA_PLAY__`.
 *
 * Note the resolved URL is deliberately disguised — a rotating CDN host and a
 * `.css` (or other) extension under `/range/`, not a `.m3u8` — so it cannot be
 * recognised by extension; it is whatever the player ends up with. It is signed
 * and short-lived, so it is cached only until it expires (capped 6h) and Chrome
 * runs only on a cache miss. The browser is shared across resolves, serialized
 * to one context at a time, and closed after an idle period so it leaves no
 * resident footprint between viewings. This mirrors the MovieBox resolver.
 */

export interface ResolvedStream {
  m3u8: string;
  subtitles: { url: string; lang: string; label: string }[];
}

const IDLE_MS = 90_000;
const NAV_TIMEOUT_MS = 25_000;
const CAPTURE_TIMEOUT_MS = 20_000;
const TTL_CAP = 21_600; // 6h
const TTL_FLOOR = 300;

type BrowserHandle = Awaited<ReturnType<typeof launchBrowser>>["browser"];

let browser: BrowserHandle | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
// Serializes every resolve so at most one Chrome context runs at a time.
let lock: Promise<unknown> = Promise.resolve();

async function getBrowser(): Promise<BrowserHandle> {
  if (browser && browser.isConnected()) return browser;
  const { browser: b } = await launchBrowser({
    headless: false,
    turnstile: true,
    disableXvfb: false,
    ignoreAllFlags: false,
  });
  browser = b;
  b.once("disconnected", () => {
    if (browser === b) browser = null;
  });
  return browser;
}

function armIdleClose(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const b = browser;
    browser = null;
    b?.close().catch(() => {});
  }, IDLE_MS);
}

/** Seconds until a signed URL's expiry stamp, clamped to [TTL_FLOOR, TTL_CAP]. */
function ttlFromUrl(url: string): number {
  // Signed CDN URLs carry the expiry as a 10-digit unix stamp in a query param
  // (e.g. `expires=`, `e=`, `t=`). Use the first one found; fall back otherwise.
  const m = url.match(/[?&](?:expires|exp|e|t)=(\d{10})\b/);
  // No parseable stamp (the disguised /range/ URLs carry none): cache only
  // briefly, since the signed token can rot well before any 6h cap.
  if (!m) return 600;
  const secs = Number(m[1]) - Math.floor(Date.now() / 1000);
  if (!Number.isFinite(secs)) return 600;
  return Math.max(TTL_FLOOR, Math.min(TTL_CAP, secs));
}

// Read, in the page, the stream the player decrypted: the first non-empty of
// __PA_PLAY__.streams[].m3u8_url (movies and series episodes) or item.video_url
// (the legacy field some pages fill). Also collect any subtitle tracks the page
// exposes. Runs in the browser, so it stays plain JS with no imports.
const READ_PLAY = `(() => {
  const p = window.__PA_PLAY__;
  if (!p) return null;
  let url = "";
  const streams = Array.isArray(p.streams) ? p.streams : [];
  for (const s of streams) { if (s && s.m3u8_url) { url = s.m3u8_url; break; } }
  if (!url && p.item && p.item.video_url) url = p.item.video_url;
  if (!url && p.movie && p.movie.video_url) url = p.movie.video_url;
  if (!url) return null;
  const subs = [];
  const tracks = (p.item && p.item.subtitles) || p.subtitles || p.tracks || [];
  if (Array.isArray(tracks)) {
    for (const t of tracks) {
      const su = t && (t.url || t.src || t.file);
      if (su) subs.push({ url: su, lang: (t.code || t.lang || t.srclang || "und"), label: (t.label || t.name || t.code || "und") });
    }
  }
  return { url, subs };
})()`;

async function resolveOnce(watchUrl: string): Promise<ResolvedStream | null> {
  const b = await getBrowser();
  const ctx = await b.createBrowserContext();
  const page = await ctx.newPage();
  let result: { url: string; subs: { url: string; lang: string; label: string }[] } | null = null;
  try {
    await page.goto(watchUrl, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
    while (!result && Date.now() < deadline) {
      result = (await page.evaluate(READ_PLAY).catch(() => null)) as typeof result;
      if (result) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    await ctx.close().catch(() => {});
  }
  if (!result) return null;
  return { m3u8: result.url, subtitles: result.subs };
}

/**
 * The real playlist (and any subtitle tracks) for one watch URL, cached until
 * the signed URL expires. Serialized so only one Chrome context runs at a time.
 * Returns null when the player never yielded a playlist in time.
 */
export async function resolveStream(
  cacheKey: string,
  watchUrl: string,
): Promise<ResolvedStream | null> {
  const key = `hdplay4u:resolve:${cacheKey}`;
  const cached = await Cache.get(key);
  if (cached) return JSON.parse(cached) as ResolvedStream;

  const run = lock.then(async () => {
    // A concurrent caller may have filled the cache while we waited for the lock.
    const again = await Cache.get(key);
    if (again) return JSON.parse(again) as ResolvedStream;
    try {
      const resolved = await resolveOnce(watchUrl);
      if (resolved) {
        Cache.set(key, JSON.stringify(resolved), ttlFromUrl(resolved.m3u8));
        Logger.info(`hdplay4u: resolved stream for ${watchUrl} via headless`);
      } else {
        Logger.warn(`hdplay4u: headless resolve found no playlist for ${watchUrl}`);
      }
      return resolved;
    } catch (err) {
      Logger.warn(`hdplay4u: headless resolve failed for ${watchUrl}: ${(err as Error).message}`);
      return null;
    } finally {
      armIdleClose();
    }
  });
  lock = run.catch(() => {});
  return run;
}
