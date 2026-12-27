import { launchBrowser } from "../../../../core/lib/browser.js";
import { Cache } from "../../../../core/cache.js";
import { Logger } from "../../../../core/logger.js";
import { moviebox } from "../../../origins.js";

/**
 * Headless resolver for MovieBox real streams.
 *
 * Why this exists: `/subject/play` on the aoneroom BFF returns a 23s / ~824KB
 * placeholder MP4 (macdn.aoneroom.com/.../80da...mp4) to every client except a
 * real browser. The site's own player gets the full stream
 * (bcdnxw.hakunaymatata.com/...mp4?sign=&t=) on the FIRST /subject/play call of
 * a freshly established browser session; the second call in the same session,
 * even byte-identical, gets the placeholder back (freeNum drops 999 -> 0). It is
 * a one-real-resolve-per-fresh-token gate, not a header or signature, so a plain
 * fetch (even TLS-impersonated with a matched token) cannot reproduce it.
 *
 * So we load the title's page in the app's shared puppeteer-real-browser,
 * each resolve in a FRESH incognito context (= fresh token = a real resolve
 * every time), and read the player's own /subject/play response. The signed URL
 * is cached until its `t=` expiry (capped 6h) so Chrome runs only on a miss.
 *
 * Cost discipline: one shared browser (reused across resolves), concurrency 1
 * (serialized by `lock`), and the browser is closed after IDLE_MS with no
 * resolves so it leaves no resident footprint between viewing sessions.
 */

// Shape of one entry in the play response's data.streams[] — the same fields
// moviebox.ts's play() already reads, so resolved streams drop straight in.
export type ResolvedStream = {
  url: string;
  resolutions?: string | number;
  size?: string | number;
  codecName?: string;
  duration?: number;
  id?: string;
  format?: string;
};

const IDLE_MS = 90_000;
const NAV_TIMEOUT_MS = 25_000;
const CAPTURE_TIMEOUT_MS = 15_000;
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

/** Seconds until the signed URL's `t=` stamp, clamped to [TTL_FLOOR, TTL_CAP]. */
function ttlFromUrl(url: string): number {
  const m = url.match(/[?&]t=(\d{10})\b/);
  if (!m) return 1800;
  const secs = Number(m[1]) - Math.floor(Date.now() / 1000);
  if (!Number.isFinite(secs)) return 1800;
  return Math.max(TTL_FLOOR, Math.min(TTL_CAP, secs));
}

/**
 * Load the title page once in a fresh context and return the player's real
 * streams[] (hakunaymatata), or null if none appeared in time. Matches the
 * /subject/play whose query carries our subjectId + se + ep so a dub or the
 * wrong autoplay is not mistaken for the request.
 */
async function resolveOnce(
  id: string,
  subjectId: string,
  se: number,
  ep: number,
): Promise<ResolvedStream[] | null> {
  const b = await getBrowser();
  const ctx = await b.createBrowserContext();
  const page = await ctx.newPage();
  let streams: ResolvedStream[] | null = null;
  const wanted = `subjectId=${subjectId}`;
  try {
    page.on("response", async (res: { url(): string; json(): Promise<unknown> }) => {
      if (streams) return;
      const u = res.url();
      if (!u.includes("/subject/play")) return;
      if (!u.includes(wanted) || !u.includes(`se=${se}`) || !u.includes(`ep=${ep}`)) return;
      try {
        const j = (await res.json()) as { data?: { streams?: ResolvedStream[] } };
        const s = j?.data?.streams;
        if (Array.isArray(s) && typeof s[0]?.url === "string" && s[0].url.includes("hakuna")) {
          streams = s;
        }
      } catch {
        /* non-JSON or detached; ignore */
      }
    });
    await page.goto(`${moviebox}/movies/${id}`, {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    });
    const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
    while (!streams && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    await ctx.close().catch(() => {});
  }
  return streams;
}

/**
 * Real streams for one title/version, cached until the signed URL expires.
 * Serialized so only one Chrome context runs at a time. Returns null when the
 * player never yielded a real URL (e.g. a TV episode the movie page does not
 * autoplay) — the caller then falls back to the upstream placeholder.
 */
export async function resolveStreams(
  id: string,
  subjectId: string,
  se: number,
  ep: number,
): Promise<ResolvedStream[] | null> {
  const key = `moviebox:resolve:${subjectId}:${se}:${ep}`;
  const cached = await Cache.get(key);
  if (cached) return JSON.parse(cached) as ResolvedStream[];

  const run = lock.then(async () => {
    // A concurrent caller may have filled the cache while we waited for the lock.
    const again = await Cache.get(key);
    if (again) return JSON.parse(again) as ResolvedStream[];
    try {
      const streams = await resolveOnce(id, subjectId, se, ep);
      if (streams && streams.length > 0) {
        Cache.set(key, JSON.stringify(streams), ttlFromUrl(streams[0].url));
        Logger.info(`moviebox: resolved real stream for ${id} S${se}E${ep} via headless`);
      } else {
        Logger.warn(`moviebox: headless resolve found no real stream for ${id} S${se}E${ep}`);
      }
      return streams;
    } catch (err) {
      Logger.warn(`moviebox: headless resolve failed for ${id}: ${(err as Error).message}`);
      return null;
    } finally {
      armIdleClose();
    }
  });
  // Keep the chain alive regardless of this resolve's outcome.
  lock = run.catch(() => {});
  return run;
}
