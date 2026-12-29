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
 * decrypts client-side to a signed `master.m3u8`. Replicating that decryption
 * in a plain fetch is brittle (the scheme is versioned, `v:2`), so instead we
 * load the watch page in the app's shared puppeteer-real-browser, let the
 * player run, and capture the `.m3u8` request it makes.
 *
 * The captured playlist URL is signed and short-lived, so it is cached only
 * until it expires (capped 6h) and Chrome runs only on a cache miss. The browser
 * is shared across resolves, serialized to one context at a time, and closed
 * after an idle period so it leaves no resident footprint between viewings.
 * This mirrors the MovieBox resolver.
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
  if (!m) return 1800;
  const secs = Number(m[1]) - Math.floor(Date.now() / 1000);
  if (!Number.isFinite(secs)) return 1800;
  return Math.max(TTL_FLOOR, Math.min(TTL_CAP, secs));
}

// A master/variant playlist, not a thumbnail VTT or a sprite. The player fetches
// the master first; it is the one we want.
const isPlaylist = (u: string) => /\.m3u8(\?|$)/i.test(u);
// A real subtitle track, not the scrubber-thumbnail VTT (which lives under a
// /thumbs/ path or is named *thumbs*).
const isSubtitle = (u: string) => /\.vtt(\?|$)/i.test(u) && !/thumb/i.test(u);

async function resolveOnce(watchUrl: string): Promise<ResolvedStream | null> {
  const b = await getBrowser();
  const ctx = await b.createBrowserContext();
  const page = await ctx.newPage();
  let m3u8: string | null = null;
  const subs = new Map<string, { url: string; lang: string; label: string }>();
  try {
    page.on("response", (res: { url(): string }) => {
      const u = res.url();
      if (!m3u8 && isPlaylist(u)) m3u8 = u;
      else if (isSubtitle(u) && !subs.has(u)) {
        // Guess a language code from the URL path (…/en.vtt, …/sub_hi.vtt);
        // players treat it as a label, so an unknown one is harmless.
        const code = u.match(/[_/-]([a-z]{2,3})\.vtt/i)?.[1]?.toLowerCase() ?? "und";
        subs.set(u, { url: u, lang: code, label: code });
      }
    });
    await page.goto(watchUrl, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
    while (!m3u8 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    await ctx.close().catch(() => {});
  }
  if (!m3u8) return null;
  return { m3u8, subtitles: [...subs.values()] };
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
