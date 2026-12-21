import * as cheerio from "cheerio";
import { Logger } from "../../../core/logger.js";
import { anikoto as anikotoOrigin, ANIKOTO_MIRRORS } from "../../origins.js";
import { USER_AGENT } from "../animepahe/scraper/index.js";
import { MegaUp } from "../animekai/scraper/megaup.js";
import { megaplaySourceFiles } from "../megaplay.js";
import { proxifyFetch } from "../../../core/proxy.js";
import { isBlocked, isBlockedSlug } from "./blocklist.js";
import type {
  AnikotoEpisode,
  AnikotoInfo,
  AnikotoPagedResult,
  AnikotoSearchItem,
  AnikotoServer,
  AnikotoStreamSource,
} from "./types.js";

// anikoto.cz is an anikai-family site (same enc-kai vrf token scheme served by
// enc-dec.app) wrapped in a custom theme. Browsing is plain HTML scraping;
// episodes/servers/sources come from the /ajax/* API:
//   • /ajax/episode/list/<aniId>?vrf=<encKai(aniId)>  → episode <a> list
//   • /ajax/server/list?servers=<episode data-ids>     → server <li> list
//   • /ajax/server?get=<server data-link-id>           → { url, skip_data }
// The returned url is a megaplay.buzz player page; resolve it to a real m3u8
// the same way the anizen provider does. The m3u8 CDN hard-checks
// Referer: https://megaplay.buzz/, so that header is returned for the client
// to inject (no server-side proxying).
// One server's slot in a watch walk: its source entry plus the skip markers
// it saw, kept apart so markers can be picked in upstream order afterwards.
type ServerSlot = {
  entry: AnikotoStreamSource;
  rIntro?: [number, number];
  rOutro?: [number, number];
  srcIntro: [number, number];
  srcOutro: [number, number];
  // Set while the entry is only the provisional iframe: the raw player URL,
  // re-pointed at assembly time in case its host was marked down meanwhile.
  provisional?: string;
};

export class Anikoto {
  private static baseUrl = anikotoOrigin;

  // Load guards (2026-12-13). Player hosts (megaplay/vidwish) were timing out
  // or answering 429, and every watch call still walked every server through
  // two 10s fetches plus a mirror retry -- 30s+ per call, ~200 timeouts a
  // minute, while aninexus gave up at 8s and retried. That pinned this
  // process at 100% CPU with a 137-deep accept backlog.
  //  - single-flight: identical concurrent streams() calls share one walk
  //    (no TTL, so no stale signed URLs are ever served)
  //  - per-host breaker: after a timeout / 429 / 5xx, skip that host for 60s
  //  - 5s timeouts on player hosts (healthy ones answer in under a second)
  //
  // Watch latency (2026-12-14). Under that load watch still took 11-60s,
  // because nothing capped the request as a whole:
  //  - fetchWithMirrorFailover gave each of the 5 mirrors 10s (it read a
  //    `.timeout` field AbortSignal doesn't have), then made a final fetch with
  //    NO timeout, and always started at the primary even when it was the
  //    one failing. It also accepted any 200, so a mirror answering an empty
  //    body ("Unexpected end of JSON input": ~38k getSource errors that
  //    evening) failed the server instead of moving to the next mirror.
  //  - servers were resolved one after another: 5 servers x (ajax + player
  //    page + getSources [+ mirror player]) at up to 5-10s each.
  //  - the enc-kai token call (enc-dec.app) had no timeout at all.
  // Now:
  //  - WATCH_DEADLINE_MS bounds the whole walk. When it fires, every in-flight
  //    fetch is aborted and whatever is resolved so far is returned (a server
  //    whose player hadn't resolved yet is served as its iframe). aninexus
  //    abandons watch/ at 8s, so the deadline has to land before that.
  //  - servers resolve in parallel, SERVER_CONCURRENCY at a time, results kept
  //    in upstream order.
  //  - mirror walk: last-good mirror first, mirrors in breaker cooldown last,
  //    4s per attempt on the watch path, empty/non-JSON bodies skip to the
  //    next mirror.
  //  - the vrf token is deterministic per aniId, so it is memoized.
  //  - complete, non-empty watch results are cached for RESULT_TTL_MS (30s if
  //    any server fell back to an iframe). The m3u8 URLs are content-addressed
  //    paths with no expiry/signature params, so a few minutes of reuse is
  //    safe; truncated results are never cached.
  //  - the breaker only trips on what a host does (network error, timeout,
  //    429, 5xx) -- never on a parse error or a bug in our own code, and never
  //    on our own deadline abort.
  private static streamsInflight = new Map<string, Promise<any>>();
  private static streamsCache = new Map<string, { until: number; value: any }>();
  private static tokenCache = new Map<string, string>();
  private static hostDownUntil = new Map<string, number>();
  private static readonly HOST_COOLDOWN_MS = 60_000;
  private static readonly PLAYER_TIMEOUT_MS = 5_000;
  private static readonly MIRROR_TIMEOUT_MS = 4_000;
  private static readonly WATCH_DEADLINE_MS = 7_000;
  private static readonly SERVER_CONCURRENCY = 3;
  private static readonly RESULT_TTL_MS = 5 * 60_000;
  private static readonly DEGRADED_RESULT_TTL_MS = 30_000;
  private static readonly RESULT_CACHE_MAX = 2_000;
  private static readonly TOKEN_CACHE_MAX = 20_000;

  /** A fetch signal bounded by `ms` and, when given, by the walk's deadline. */
  private static sig(walk: AbortSignal | undefined, ms: number): AbortSignal {
    return walk ? AbortSignal.any([walk, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  }

  /**
   * Runs `work` against a deadline. On expiry the walk signal is aborted (so
   * every fetch made with it stops) and this resolves without waiting for
   * `work` to unwind. Returns true when `work` finished in time.
   */
  private static async withDeadline(
    ms: number,
    work: (walk: AbortSignal) => Promise<void>,
  ): Promise<boolean> {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        ctrl.abort();
        resolve();
      }, ms);
    });
    try {
      await Promise.race([
        work(ctrl.signal).catch((err) => {
          if (!ctrl.signal.aborted) Logger.error(`Anikoto walk error: ${String(err)}`);
        }),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
    return !ctrl.signal.aborted;
  }

  /** Runs task(0..n-1) with at most `limit` in flight; stops starting new ones once `walk` aborts. */
  private static async pool(
    n: number,
    limit: number,
    walk: AbortSignal,
    task: (i: number) => Promise<void>,
  ): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < n && !walk.aborted) {
        const i = next++;
        try {
          await task(i);
        } catch (err) {
          if (!walk.aborted) Logger.error(`Anikoto server task error: ${String(err)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, n) }, worker));
  }

  private static hostDown(url: string): boolean {
    try {
      const host = new URL(url).host;
      const until = this.hostDownUntil.get(host);
      if (until === undefined) return false;
      if (Date.now() < until) return true;
      this.hostDownUntil.delete(host);
      return false;
    } catch {
      return false;
    }
  }

  private static markHostDown(url: string): void {
    try {
      this.hostDownUntil.set(new URL(url).host, Date.now() + this.HOST_COOLDOWN_MS);
    } catch {
      /* unparsable url: nothing to mark */
    }
  }

  /** Last-good mirror first, then the rest; mirrors in breaker cooldown go last (never skipped outright). */
  private static mirrorOrder(): string[] {
    const all = [this.baseUrl, ...ANIKOTO_MIRRORS.filter((o) => o !== this.baseUrl)];
    const up = all.filter((o) => !this.hostDown(o));
    return [...up, ...all.filter((o) => !up.includes(o))];
  }

  /** Discard an unread body so its connection can be reused. */
  private static discard(res: Response): void {
    res.body?.cancel().catch(() => {});
  }

  // Mirror failover: tries each anikoto domain until one returns a successful
  // response. The VPS IP gets blocked intermittently on individual domains;
  // rotating across all five keeps streams alive. Throws when every mirror
  // fails (callers all catch and return empty).
  private static async fetchWithMirrorFailover(
    path: string,
    init?: RequestInit,
    walk?: AbortSignal,
    timeoutMs = 10_000,
  ): Promise<Response> {
    let lastErr: unknown = null;
    for (const origin of this.mirrorOrder()) {
      if (walk?.aborted) break;
      try {
        const res = await fetch(`${origin}${path}`, {
          ...init,
          signal: this.sig(walk, timeoutMs),
        });
        if (res.ok) {
          // Update baseUrl to the working mirror for subsequent requests in
          // this call chain (headers/referer use this.baseUrl).
          this.baseUrl = origin;
          return res;
        }
        if (res.status === 429 || res.status >= 500) this.markHostDown(origin);
        this.discard(res);
        lastErr = new Error(`HTTP ${res.status} from ${origin}`);
      } catch (err) {
        // Network error or timeout — try next mirror. Our own deadline abort
        // says nothing about the mirror, so it doesn't trip the breaker.
        if (!walk?.aborted) this.markHostDown(origin);
        lastErr = err;
      }
    }
    throw lastErr ?? new Error(`Anikoto: every mirror failed for ${path}`);
  }

  // Watch-path ajax: like fetchWithMirrorFailover, but a mirror only "works"
  // if its body parses as JSON. Under load some mirrors answer 200 with an
  // empty body; that used to fail the whole server instead of moving on.
  private static async ajaxJson(
    path: string,
    headers: Record<string, string>,
    walk?: AbortSignal,
  ): Promise<any> {
    let lastErr: unknown = null;
    for (const origin of this.mirrorOrder()) {
      if (walk?.aborted) break;
      let body: string;
      try {
        const res = await fetch(`${origin}${path}`, {
          headers,
          signal: this.sig(walk, this.MIRROR_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (res.status === 429 || res.status >= 500) this.markHostDown(origin);
          this.discard(res);
          lastErr = new Error(`HTTP ${res.status} from ${origin}`);
          continue;
        }
        body = await res.text();
      } catch (err) {
        if (!walk?.aborted) this.markHostDown(origin);
        lastErr = err;
        continue;
      }
      try {
        const data = JSON.parse(body);
        this.baseUrl = origin;
        return data;
      } catch (err) {
        lastErr = err; // empty / non-JSON 200: try the next mirror
      }
    }
    throw lastErr ?? new Error(`Anikoto: every mirror failed for ${path}`);
  }

  /**
   * enc-kai vrf for an aniId. Deterministic (same input → same token), so memoized.
   *
   * enc-dec.app hangs at random (2026-12-21: 2 of 5 calls from the VPS sat 20s,
   * the next answered in 0.09s). One 10s attempt failed the whole /info, which
   * went out as 404 "Anime not found" -- new titles worst, their token not yet
   * memoized. A hang rarely repeats, so short attempts with retries get through.
   */
  private static readonly TOKEN_ATTEMPT_MS = 3_500;
  private static readonly TOKEN_ATTEMPTS = 3;
  private static async vrfFor(aniId: string, walk?: AbortSignal): Promise<string> {
    const hit = this.tokenCache.get(aniId);
    if (hit) return hit;
    let lastErr: unknown = null;
    for (let i = 0; i < this.TOKEN_ATTEMPTS && !walk?.aborted; i++) {
      try {
        const vrf = await MegaUp.generateToken(aniId, this.sig(walk, this.TOKEN_ATTEMPT_MS));
        if (typeof vrf !== "string" || !vrf) throw new Error(`Anikoto: no vrf token for ${aniId}`);
        if (this.tokenCache.size >= this.TOKEN_CACHE_MAX) this.tokenCache.clear();
        this.tokenCache.set(aniId, vrf);
        return vrf;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error(`Anikoto: no vrf token for ${aniId}`);
  }

  private static headers(): Record<string, string> {
    return {
      "User-Agent": USER_AGENT,
      Connection: "keep-alive",
      Accept: "text/html, */*; q=0.01",
      "Accept-Language": "en-US,en;q=0.5",
      Referer: `${this.baseUrl}/`,
    };
  }

  private static ajaxHeaders(referer?: string): Record<string, string> {
    return {
      ...this.headers(),
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: referer ?? `${this.baseUrl}/`,
    };
  }

  // megaplay.buzz refuses to serve its player to a request with no Referer — it
  // answers HTTP 200 whose body is an error page, so status-code checks pass
  // while the client shows "Error - MegaPlay". Any non-empty Referer satisfies
  // it. A browser <iframe> sends one automatically; an Android WebView loading
  // the embed URL directly does not, so it has to be surfaced on every iframe
  // source for the client to inject. Same fix as the anizen provider.
  private static embedHeaders(): Record<string, string> {
    return { Referer: `${this.baseUrl}/` };
  }

  private static toInt(text: string | number | undefined | null): number {
    if (typeof text === "number") return Number.isFinite(text) ? Math.trunc(text) : 0;
    if (!text) return 0;
    const n = parseInt(String(text).trim(), 10);
    return Number.isFinite(n) ? n : 0;
  }

  /** /watch/<slug>/ep-1 → slug (also handles a bare /watch/<slug>). */
  private static parseSlug(href: string | undefined): string {
    if (!href) return "";
    const after = href.split("/watch/")[1] ?? href;
    return after
      .replace(/^\//, "")
      .replace(/\/ep-\d+\/?$/i, "")
      .replace(/\/$/, "");
  }

  // ─── Card / Pagination Scraper ───────────────────────────────────────────────

  // Upstream badge text is inconsistently cased across cards ("Movie" on the
  // poster badge vs "MOVIE" in the info meta) — normalize to one casing so
  // clients can match on type.
  private static normalizeShowType(raw: string): string | undefined {
    const t = raw.trim();
    if (!t) return undefined;
    const canonical: Record<string, string> = {
      TV: "TV",
      MOVIE: "Movie",
      OVA: "OVA",
      ONA: "ONA",
      SPECIAL: "Special",
      MUSIC: "Music",
    };
    return canonical[t.toUpperCase()] ?? t;
  }

  private static scrapeCard($: cheerio.CheerioAPI, el: any): AnikotoSearchItem | null {
    const card = $(el);
    const poster = card.find(".ani.poster, .poster").first();
    const linkEl = poster.find("a[href]").first();
    const nameEl = card.find("a.name.d-title, .name.d-title, a.name").first();
    const href = linkEl.attr("href") || nameEl.attr("href") || "";
    const slug = this.parseSlug(href);
    if (!slug) return null;

    const img = poster.find("img").first();
    const cardTitle = nameEl.text().trim() || img.attr("alt")?.trim() || "";
    if (isBlocked(slug, cardTitle, nameEl.attr("data-jp"))) return null;

    const sub = this.toInt(poster.find(".ep-status.sub span").text());
    const dub = this.toInt(poster.find(".ep-status.dub span").text());
    const total = this.toInt(poster.find(".ep-status.total span").text());

    return {
      id: slug,
      aniId: poster.attr("data-tip") || card.find("[data-tip]").first().attr("data-tip") || null,
      title: cardTitle,
      url: `${this.baseUrl}/watch/${slug}`,
      image: img.attr("src") || img.attr("data-src") || null,
      japaneseTitle: nameEl.attr("data-jp")?.trim() || null,
      type: this.normalizeShowType(
        poster.find(".meta .right").first().text().trim() ||
          card.find(".info .meta .m-item").eq(1).find("label").text().trim(),
      ),
      rating: card.find(".m-item.rated span").first().text().trim() || null,
      sub,
      dub,
      episodes: total || Math.max(sub, dub),
    };
  }

  private static async scrapeCardPage(url: string): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    try {
      // Extract path from full URL for mirror failover; fall back to direct fetch
      // if URL doesn't match any known origin (shouldn't happen for scrapeCardPage).
      let res: Response | undefined;
      try {
        const u = new URL(url);
        const path = u.pathname + u.search;
        res = await this.fetchWithMirrorFailover(path, { headers: this.headers() });
      } catch {
        res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(10000) });
      }
      const html = await res.text();
      const $ = cheerio.load(html);

      const results: AnikotoSearchItem[] = [];
      $(".item")
        .filter((_, e) => !$(e).hasClass("swiper-slide"))
        .each((_, el) => {
          const card = this.scrapeCard($, el);
          if (card) results.push(card);
        });

      const pag = $("ul.pagination").first();
      const currentPage = this.toInt(pag.find(".page-item.active a.page-link").text()) || 1;
      const hasNextPage = pag.find("a.page-link[rel='next']").length > 0;
      let totalPages = currentPage;
      pag.find("a.page-link[href]").each((_, e) => {
        const n = this.toInt($(e).text());
        if (n > totalPages) totalPages = n;
      });

      return {
        currentPage: results.length === 0 ? 0 : currentPage,
        hasNextPage: results.length === 0 ? false : hasNextPage,
        totalPages: results.length === 0 ? 0 : totalPages,
        results,
      };
    } catch (err) {
      Logger.error(`Anikoto scrapeCardPage error for ${url}: ${String(err)}`);
      return { currentPage: 0, hasNextPage: false, totalPages: 0, results: [] };
    }
  }

  // ─── Browsing Endpoints ──────────────────────────────────────────────────────

  static async search(query: string, page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(
      `${this.baseUrl}/filter?keyword=${encodeURIComponent(query)}&page=${page}`,
    );
  }

  static async recentlyUpdated(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/latest-updated?page=${page}`);
  }

  static async latest(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    return this.recentlyUpdated(page);
  }

  static async newReleases(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/new-release?page=${page}`);
  }

  static async recentlyAdded(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/filter?sort=latest-added&page=${page}`);
  }

  static async mostViewed(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/most-viewed?page=${page}`);
  }

  static async latestCompleted(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/status/finished-airing?page=${page}`);
  }

  static async movies(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/type/movie?page=${page}`);
  }

  static async tv(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/type/tv?page=${page}`);
  }

  static async ova(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/type/ova?page=${page}`);
  }

  static async ona(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/type/ona?page=${page}`);
  }

  static async specials(page = 1): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/type/special?page=${page}`);
  }

  static async genreSearch(
    genre: string,
    page = 1,
  ): Promise<AnikotoPagedResult<AnikotoSearchItem>> {
    if (!genre) throw new Error("genre is required");
    if (page <= 0) page = 1;
    return this.scrapeCardPage(`${this.baseUrl}/genre/${genre}?page=${page}`);
  }

  // ─── Genres ─────────────────────────────────────────────────────────────────

  // The genre menu lives on /home — the bare / is a splash landing page with
  // no nav, no slider, and no genre links.
  static async genres(): Promise<string[]> {
    try {
      const res = await this.fetchWithMirrorFailover("/home", { headers: this.headers() });
      const $ = cheerio.load(await res.text());
      const set = new Set<string>();
      $("a[href*='/genre/']").each((_, el) => {
        const slug = $(el).attr("href")?.split("/genre/")[1]?.replace(/\/$/, "");
        if (slug) set.add(slug.toLowerCase());
      });
      return [...set];
    } catch (err) {
      Logger.error(`Anikoto genres error: ${String(err)}`);
      return [];
    }
  }

  // ─── Spotlight (homepage swiper) ──────────────────────────────────────────────

  // The slider (#hotest) is only rendered on /home; the bare / is a splash
  // landing page. Output mirrors anizen's spotlight shape — the slider carries
  // no episode counts, so sub/dub are presence flags (1/0), and it exposes no
  // show type or genre list.
  static async spotlight(): Promise<any[]> {
    try {
      const res = await this.fetchWithMirrorFailover("/home", { headers: this.headers() });
      const $ = cheerio.load(await res.text());
      const results: any[] = [];
      $(".swiper-slide").each((_, el) => {
        const card = $(el);
        const titleEl = card.find("h2.ak-title.d-title, .info .title.d-title, h2.title.d-title").first();
        const href =
          card.find(".ak-btns a.btn, .actions a.play, .actions a").first().attr("href") || "";
        const slug = this.parseSlug(href);
        if (!slug) return;
        if (isBlocked(slug, titleEl.text(), titleEl.attr("data-jp"))) return;
        const banner =
          card.find(".cover img").attr("src") ||
          card.find(".image div[style]").attr("style")?.match(/url\(['"]?(.+?)['"]?\)/)?.[1] ||
          null;
        const type = card.find(".ak-detail .it i.fa-play-circle").parent().text().trim() || "";
        const releaseDate =
          card.find(".ak-detail .it i.fa-calendar").parent().text().trim() ||
          card.find(".meta.icons i.date").text().trim() ||
          "";
        const rating = card.find(".ak-detail .it i.fa-star").parent().text().trim() || "";
        results.push({
          id: slug,
          title: titleEl.text().trim(),
          japaneseTitle: titleEl.attr("data-jp")?.trim() || null,
          banner,
          url: `${this.baseUrl}/watch/${slug}`,
          type,
          genres: [],
          releaseDate,
          quality: card.find(".meta.icons i.quality").text().trim() || "",
          rating,
          sub: card.find(".meta.icons i.sub, .ak-sub").length > 0 ? 1 : 0,
          dub: card.find(".meta.icons i.dub").length > 0 ? 1 : 0,
          description:
            card.find(".ak-desc, .synopsis").text().trim(),
        });
      });
      return results;
    } catch (err) {
      Logger.error(`Anikoto spotlight error: ${String(err)}`);
      return [];
    }
  }

  // ─── Search Suggestions ──────────────────────────────────────────────────────

  static async suggestions(query: string): Promise<any[]> {
    try {
      const path = `/ajax/anime/search?keyword=${encodeURIComponent(query)}`;
      const res = await this.fetchWithMirrorFailover(path, { headers: this.ajaxHeaders() });
      const data = await res.json();
      const html = data?.result?.html ?? data?.result ?? "";
      const $ = cheerio.load(typeof html === "string" ? html : "");
      const results: any[] = [];
      $("a.item").each((_, el) => {
        const card = $(el);
        const nameEl = card.find(".name.d-title, .name").first();
        const slug = this.parseSlug(card.attr("href"));
        if (!slug) return;
        const img = card.find(".poster img").first();
        if (isBlocked(slug, nameEl.text(), img.attr("alt"), nameEl.attr("data-jp"))) return;
        // .meta dots: [rating, score, type, year] — rating/score carry marker
        // classes, the bare dots are type then year.
        const plain = card
          .find(".meta .dot")
          .filter((_, d) => !$(d).hasClass("rating") && !$(d).hasClass("text-gray2"))
          .map((_, d) => $(d).text().trim())
          .get();
        results.push({
          id: slug,
          title: nameEl.text().trim() || img.attr("alt")?.trim() || "",
          url: `${this.baseUrl}/watch/${slug}`,
          image: img.attr("src") || img.attr("data-src") || null,
          japaneseTitle: nameEl.attr("data-jp")?.trim() || null,
          type: plain[0] ?? "",
          year: plain[1] && plain[1] !== "?" ? plain[1] : "",
        });
      });
      return results;
    } catch (err) {
      Logger.error(`Anikoto suggestions error: ${String(err)}`);
      return [];
    }
  }

  // ─── Schedule ────────────────────────────────────────────────────────────────

  static async schedule(date: string = new Date().toISOString().split("T")[0]!): Promise<any[]> {
    try {
      // Upstream takes the day as a unix timestamp (`time`), not a date string —
      // a `date=` param is silently ignored and always yields today's airings.
      const ts = Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
      if (!Number.isFinite(ts)) return [];
      const path = `/ajax/schedule/date?tz=0&time=${ts}`;
      const res = await this.fetchWithMirrorFailover(path, { headers: this.ajaxHeaders() });
      const data = await res.json();
      const html = typeof data?.result === "string" ? data.result : "";
      const $ = cheerio.load(html);
      const results: any[] = [];
      $("a.item").each((_, el) => {
        const card = $(el);
        const titleEl = card.find(".title.d-title, .title").first();
        const slug = this.parseSlug(card.attr("href"));
        if (!slug) return;
        if (isBlocked(slug, titleEl.text(), titleEl.attr("data-jp"))) return;
        results.push({
          id: slug,
          aniId: card.find(".time").attr("data-tip") || null,
          title: titleEl.text().trim(),
          japaneseTitle: titleEl.attr("data-jp")?.trim() || null,
          airingTime: card.find(".time").text().trim(),
          airingEpisode: card
            .find(".ep span")
            .text()
            .trim()
            .replace(/Episode\s*/i, ""),
          url: `${this.baseUrl}/watch/${slug}`,
        });
      });
      return results;
    } catch (err) {
      Logger.error(`Anikoto schedule error: ${String(err)}`);
      return [];
    }
  }

  // ─── Anime Info + Episodes ─────────────────────────────────────────────────────

  /**
   * `null` means the title does not exist (soft-404 page) or is blocked. With
   * `throwOnError`, an upstream failure (token service hang, every mirror down)
   * throws instead of also coming back as `null`, so /info can tell "not found"
   * from "try again" and never reports a busy upstream as a missing title.
   */
  static async info(
    id: string,
    opts?: { throwOnError?: boolean },
  ): Promise<AnikotoInfo | null> {
    try {
      const slug = id.split("$")[0]!;
      if (isBlockedSlug(slug)) return null;
      const res = await this.fetchWithMirrorFailover(`/watch/${slug}`, { headers: this.headers() });
      const $ = cheerio.load(await res.text());

      const aniId = $("#watch-main").attr("data-id") || null;
      const titleEl = $("h1.title.d-title").first();

      // anikoto serves a 200 soft-404 page for unknown slugs; treat a page with
      // neither an aniId nor a title as "not found".
      if (!aniId && !titleEl.text().trim()) return null;

      // DMCA takedown by title, for slugs the slug-part match doesn't cover.
      if (isBlocked(slug, titleEl.text(), titleEl.attr("data-jp"))) return null;

      const info: AnikotoInfo = {
        id: slug,
        aniId,
        title: titleEl.text().trim(),
        japaneseTitle: titleEl.attr("data-jp")?.trim() || null,
        image: $("#watch-main .poster img").first().attr("src") || null,
        description: $(".synopsis .content").first().text().trim(),
        url: `${this.baseUrl}/watch/${slug}`,
        hasSub: $(".info .meta.icons i.sub").length > 0,
        hasDub: $(".info .meta.icons i.dub").length > 0,
        episodes: [],
      };

      const synonyms = $(".names").first().text().trim();
      if (synonyms) {
        info.synonyms = synonyms
          .split(/[;,]/)
          .map((s) => s.trim())
          .filter((s, i, arr) => s && arr.indexOf(s) === i);
      }
      info.subOrDub = info.hasSub && info.hasDub ? "both" : info.hasDub ? "dub" : "sub";

      // bmeta rows: "Type: TV", "Genres: a, b", "Studios: ...", etc.
      $(".bmeta .meta > div").each((_, el) => {
        const row = $(el);
        const label = row.clone().children().remove().end().text().replace(":", "").trim();
        const value = row.find("span").first().text().replace(/\s+/g, " ").trim();
        const links = row
          .find("span a")
          .map((_, a) => $(a).text().trim())
          .get()
          .filter(Boolean);
        switch (label.toLowerCase()) {
          case "type":
            info.type = value;
            break;
          case "premiered":
            info.season = value;
            break;
          case "aired":
            info.aired = value;
            break;
          case "status":
            info.status = value;
            break;
          case "duration":
            info.duration = value;
            break;
          case "mal":
            info.score = value;
            break;
          case "genres":
            info.genres = links;
            break;
          case "studios":
            info.studios = links.length ? links : value ? [value] : [];
            break;
          case "producers":
            info.producers = links.length ? links : value ? [value] : [];
            break;
        }
      });

      // Recommendations (sidebar "Recommended" block — a.item cards, not grid).
      info.recommendations = [];
      $(".w-side-section").each((_, sec) => {
        const section = $(sec);
        if (!/recommend/i.test(section.find(".head, h2, h3").first().text())) return;
        section.find("a.item").each((_, el) => {
          const a = $(el);
          const recSlug = this.parseSlug(a.attr("href"));
          if (!recSlug || recSlug === slug) return;
          const nameEl = a.find(".name.d-title, .name").first();
          const img = a.find(".poster img").first();
          if (isBlocked(recSlug, nameEl.text(), img.attr("alt"), nameEl.attr("data-jp"))) return;
          info.recommendations!.push({
            id: recSlug,
            aniId: a.find(".poster").attr("data-tip") || null,
            title: nameEl.text().trim() || img.attr("alt")?.trim() || "",
            url: `${this.baseUrl}/watch/${recSlug}`,
            image: img.attr("src") || img.attr("data-src") || null,
            japaneseTitle: nameEl.attr("data-jp")?.trim() || null,
            type: a.find(".meta .dot").first().text().trim() || undefined,
          });
        });
      });

      // Episodes via ajax + enc-kai vrf
      if (aniId) {
        const eps = await this.fetchEpisodeList(aniId, slug);
        info.episodes = eps.episodes;
        info.totalEpisodes = eps.episodes.length;
        if (eps.malId) info.malId = eps.malId;
      }

      return info;
    } catch (err) {
      Logger.error(`Anikoto info error: ${String(err)}`);
      // The mirrors answering 404 for the watch page is the site saying the
      // slug does not exist: that stays "not found", not "try again".
      const notFound = /^HTTP 404 from /.test(err instanceof Error ? err.message : "");
      if (opts?.throwOnError && !notFound) throw err;
      return null;
    }
  }

  private static async fetchEpisodeList(
    aniId: string,
    slug: string,
  ): Promise<{ episodes: AnikotoEpisode[]; malId?: string }> {
    const $ = cheerio.load(await this.episodeListHtml(aniId, slug));

    const episodes: AnikotoEpisode[] = [];
    let malId: string | undefined;
    $("a[data-num]").each((_, el) => {
      const a = $(el);
      const num = this.toInt(a.attr("data-num"));
      if (!malId && a.attr("data-mal")) malId = a.attr("data-mal")!;
      const titleText = a.find(".d-title, span.name").text().trim();
      episodes.push({
        id: `${slug}$ep=${num}$id=${aniId}`,
        number: num,
        title: titleText || `Episode ${num}`,
        isFiller: a.hasClass("filler"),
        isSubbed: this.toInt(a.attr("data-sub")) > 0,
        isDubbed: this.toInt(a.attr("data-dub")) > 0,
        url: `${this.baseUrl}/watch/${slug}/ep-${num}`,
      });
    });

    return { episodes, malId };
  }

  // ─── Episode → server data-ids resolution ──────────────────────────────────────

  private static parseEpisodeId(
    episodeId: string,
  ): { slug: string; ep: number; aniId: string } | null {
    // Composite ID format from /info/:id episodes
    const epMatch = episodeId.match(/\$ep=([^$]+)/);
    const idMatch = episodeId.match(/\$id=([^$]+)/);
    if (epMatch && idMatch) {
      const slug = episodeId.split("$")[0] || "";
      const ep = this.toInt(epMatch[1]);
      const aniId = idMatch[1];
      if (!slug || !aniId || !ep) return null;
      if (isBlockedSlug(slug)) return null;
      return { slug, ep, aniId };
    }

    // Bare slug from /recent-episodes — treat as episode 1 and fetch aniId from info
    const slug = episodeId;
    if (!slug || isBlockedSlug(slug)) return null;
    // We'll resolve aniId in the caller; for now return ep=1 with empty aniId
    // The caller (streams/fetchEpisodeServers) must handle this case by fetching info first
    return { slug, ep: 1, aniId: "" };
  }

  /**
   * The episode list's html. anikoto does not check the `vrf` on this call
   * (2026-12-21: no vrf, an empty one and "x" all return the full list, and
   * the counts match the vrf answer), so it is asked without one and the
   * enc-dec.app token -- which hangs at random -- is not waited on. A token
   * already memoized is still sent. Only if the answer has no episodes is the
   * token fetched and the call repeated, in case anikoto starts checking it.
   */
  private static async episodeListHtml(
    aniId: string,
    slug: string,
    walk?: AbortSignal,
  ): Promise<string> {
    const headers = this.ajaxHeaders(`${this.baseUrl}/watch/${slug}`);
    const listPath = (vrf: string) =>
      `/ajax/episode/list/${aniId}${vrf ? `?vrf=${encodeURIComponent(vrf)}` : ""}`;
    const html = (data: any) => (typeof data?.result === "string" ? data.result : "");

    const first = html(await this.ajaxJson(listPath(this.tokenCache.get(aniId) ?? ""), headers, walk));
    if (/data-num=/.test(first) || this.tokenCache.has(aniId)) return first;
    const vrf = await this.vrfFor(aniId, walk);
    return html(await this.ajaxJson(listPath(vrf), headers, walk));
  }

  /** Re-fetch the episode list and return the episode's data-ids token. */
  private static async getEpisodeServersToken(
    slug: string,
    aniId: string,
    ep: number,
    walk?: AbortSignal,
  ): Promise<string | null> {
    try {
      const $ = cheerio.load(await this.episodeListHtml(aniId, slug, walk));
      const a = $(`a[data-num="${ep}"]`).first();
      return a.attr("data-ids") || null;
    } catch (err) {
      if (!walk?.aborted) Logger.error(`Anikoto getEpisodeServersToken error: ${String(err)}`);
      return null;
    }
  }

  // Upstream groups servers into three blocks: data-type="sub" (soft sub),
  // "hsub" (subs burned into the video) and "dub".
  private static async fetchServerList(
    serversToken: string,
    referer: string,
    walk?: AbortSignal,
  ): Promise<{ type: string; name: string; linkId: string }[]> {
    const path = `/ajax/server/list?servers=${encodeURIComponent(serversToken)}`;
    const data = await this.ajaxJson(path, this.ajaxHeaders(referer), walk);
    const $ = cheerio.load(typeof data?.result === "string" ? data.result : "");
    const servers: { type: string; name: string; linkId: string }[] = [];
    $(".servers .type[data-type]").each((_, block) => {
      const type = ($(block).attr("data-type") ?? "").toLowerCase();
      $(block)
        .find("li[data-link-id]")
        .each((_, el) => {
          const li = $(el);
          const linkId = li.attr("data-link-id");
          if (linkId) servers.push({ type, name: li.text().trim() || "server", linkId });
        });
    });
    return servers;
  }

  // Requested type → upstream block, in preference order. hardsub falls back
  // to the softsub block because many titles have no hsub encode at all.
  private static selectServers(
    servers: { type: string; name: string; linkId: string }[],
    requested: "softsub" | "dub" | "hardsub",
  ): { type: string; name: string; linkId: string }[] {
    const order =
      requested === "dub" ? ["dub"] : requested === "hardsub" ? ["hsub", "sub"] : ["sub", "hsub"];
    for (const t of order) {
      const picked = servers.filter((s) => s.type === t);
      if (picked.length > 0) return picked;
    }
    return [];
  }

  // Same labeling convention as the anizen provider so both providers'
  // stream names are interchangeable for clients.
  private static typeSuffix(t: string): string {
    if (t === "dub") return " (Dub)";
    if (t === "hsub") return " (HardSub)";
    return " (SoftSub)";
  }

  // The vidtube.site player (VidPlay-*) ignores the /sub|/hsub|/dub suffix in
  // its embed URL: all three resolve to the same data-id and the same
  // single-audio master.m3u8 with soft English subs (verified on multiple
  // titles). So a vidtube stream is always softsub — drop it from dub results
  // instead of surfacing Japanese audio labeled "(Dub)", and relabel it
  // "(SoftSub)" when the upstream hsub block leaks it.
  private static isTypeAgnosticPlayer(url: string): boolean {
    return /vidtube\.site/i.test(url);
  }

  private static async getSource(
    linkId: string,
    referer: string,
    walk?: AbortSignal,
  ): Promise<{ url: string; intro: [number, number]; outro: [number, number] } | null> {
    try {
      const data = await this.ajaxJson(
        `/ajax/server?get=${encodeURIComponent(linkId)}`,
        this.ajaxHeaders(referer),
        walk,
      );
      const url = data?.result?.url;
      if (!url) return null;
      const skip = data?.result?.skip_data ?? {};
      const intro: [number, number] = Array.isArray(skip.intro) ? skip.intro : [0, 0];
      const outro: [number, number] = Array.isArray(skip.outro) ? skip.outro : [0, 0];
      return {
        url,
        intro: [this.toInt(intro[0]), this.toInt(intro[1])],
        outro: [this.toInt(outro[0]), this.toInt(outro[1])],
      };
    } catch (err) {
      if (!walk?.aborted) Logger.error(`Anikoto getSource error: ${String(err)}`);
      return null;
    }
  }

  // ─── megaplay.buzz player → m3u8 resolver ───────────────────────────────────────

  // megaplay.buzz and vidwish.live serve the same catalog under the same
  // /stream/<...> paths (the page's data-id differs per host, but we scrape it
  // fresh off whichever page we load). When one host is down — vidwish 502s
  // for days at a time — the same path on the other host still resolves.
  private static mirrorPlayerUrl(playerUrl: string): string | null {
    if (/vidwish\.live/i.test(playerUrl))
      return playerUrl.replace(/vidwish\.live/i, "megaplay.buzz");
    if (/megaplay\.buzz/i.test(playerUrl))
      return playerUrl.replace(/megaplay\.buzz/i, "vidwish.live");
    return null;
  }

  /**
   * GET a player-host URL and read its body. This is the only place the
   * player-host breaker trips: on a network error or timeout, 429 or 5xx --
   * what the host did. Not on parse errors or bugs further down, and not on
   * our own deadline abort. Returns null on any failure.
   */
  private static async playerGet(
    url: string,
    headers: Record<string, string>,
    walk?: AbortSignal,
  ): Promise<string | null> {
    if (this.hostDown(url)) return null;
    try {
      const res = await fetch(url, { headers, signal: this.sig(walk, this.PLAYER_TIMEOUT_MS) });
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) this.markHostDown(url);
        this.discard(res);
        return null;
      }
      return await res.text();
    } catch {
      if (!walk?.aborted) this.markHostDown(url);
      return null;
    }
  }

  private static async playerPageAlive(playerUrl: string, walk?: AbortSignal): Promise<boolean> {
    // Player pages are on megaplay/vidwish, not anikoto mirrors — direct fetch.
    const body = await this.playerGet(
      playerUrl,
      { "User-Agent": USER_AGENT, Referer: `${this.baseUrl}/` },
      walk,
    );
    return body !== null;
  }

  /** For embeddable player pages, return a URL on a host that's actually up. */
  private static async liveEmbedUrl(playerUrl: string, walk?: AbortSignal): Promise<string> {
    const mirror = this.mirrorPlayerUrl(playerUrl);
    if (!mirror) return playerUrl;
    if (await this.playerPageAlive(playerUrl, walk)) return playerUrl;
    if (await this.playerPageAlive(mirror, walk)) return mirror;
    return playerUrl;
  }

  /** Best embed URL without a network call: the mirror when the breaker says the host is down. */
  private static quickEmbedUrl(playerUrl: string): string {
    const mirror = this.mirrorPlayerUrl(playerUrl);
    return mirror && this.hostDown(playerUrl) && !this.hostDown(mirror) ? mirror : playerUrl;
  }

  private static async resolvePlayer(playerUrl: string, walk?: AbortSignal): Promise<{
    m3u8: string;
    referer: string;
    subtitles: { url?: string; lang?: string; type?: string }[];
    intro?: [number, number];
    outro?: [number, number];
  } | null> {
    try {
      // megaplay.buzz and vidwish.live are mirror players. Scrape the data-id
      // off the player page, then call getSources on that SAME host (the id is
      // host-specific). The serving CDN checks Referer against the player host.
      const origin = new URL(playerUrl).origin;
      const pageHtml = await this.playerGet(
        playerUrl,
        { "User-Agent": USER_AGENT, Referer: `${this.baseUrl}/` },
        walk,
      );
      if (pageHtml === null) return null;
      const fileId =
        /data-id\s*=\s*"(\d+)"/i.exec(pageHtml)?.[1] ||
        /id="megaplay-player"[^>]*data-id\s*=\s*"(\d+)"/i.exec(pageHtml)?.[1];
      if (!fileId) return null;

      const srcBody = await this.playerGet(
        `${origin}/stream/getSources?id=${fileId}`,
        { "User-Agent": USER_AGENT, Referer: playerUrl, "X-Requested-With": "XMLHttpRequest" },
        walk,
      );
      if (srcBody === null) return null;
      let data: any;
      try {
        data = JSON.parse(srcBody);
      } catch {
        return null; // a bad payload is per-episode, not a host failure
      }

      // Plaintext `sources` (older payloads) is still honoured; otherwise the
      // `enc` blob is decrypted locally. When that fails we still extract
      // tracks/intro/outro and return m3u8 "" so streams() serves the iframe.
      const files = await megaplaySourceFiles(data, walk);

      const tracks = Array.isArray(data?.tracks) ? data.tracks : [];
      const subtitles = tracks
        .filter((t: any) => t?.kind !== "thumbnails" && typeof t?.file === "string")
        .map((t: any) => ({
          url: t.file as string,
          lang: typeof t.label === "string" ? t.label : undefined,
          type: "captions",
        }));

      const intro =
        data?.intro && typeof data.intro.start === "number"
          ? ([this.toInt(data.intro.start), this.toInt(data.intro.end)] as [number, number])
          : undefined;
      const outro =
        data?.outro && typeof data.outro.start === "number"
          ? ([this.toInt(data.outro.start), this.toInt(data.outro.end)] as [number, number])
          : undefined;

      const m3u8File = files?.find((f) => f.file.includes(".m3u8"))?.file;
      if (!m3u8File) {
        // No decrypted m3u8 available, but preserve metadata for the caller,
        // which falls back to iframe embedding.
        if (subtitles.length > 0 || intro || outro) {
          return { m3u8: "", referer: `${origin}/`, subtitles, intro, outro };
        }
        return null;
      }

      return { m3u8: m3u8File, referer: `${origin}/`, subtitles, intro, outro };
    } catch (err) {
      // Host failures were already counted in playerGet; this is our side.
      if (!walk?.aborted) Logger.error(`Anikoto resolvePlayer error for ${playerUrl}: ${String(err)}`);
      return null;
    }
  }

  // ─── Public: Episode Servers ────────────────────────────────────────────────────

  static async fetchEpisodeServers(
    episodeId: string,
    subOrDub: "softsub" | "dub" | "hardsub" = "hardsub",
  ): Promise<AnikotoServer[]> {
    const slots: (AnikotoServer | null)[] = [];
    try {
      let parsed = this.parseEpisodeId(episodeId);
      if (!parsed) return [];

      // Bare slug from /recent-episodes has no aniId — resolve it via /info
      // so getEpisodeServersToken can build the correct composite ID.
      if (!parsed.aniId) {
        const info = await this.info(parsed.slug);
        if (!info?.aniId) return [];
        parsed = { ...parsed, aniId: info.aniId };
      }
      const ep = parsed;

      await this.withDeadline(this.WATCH_DEADLINE_MS, async (walk) => {
        const referer = `${this.baseUrl}/watch/${ep.slug}/ep-${ep.ep}`;
        const token = await this.getEpisodeServersToken(ep.slug, ep.aniId, ep.ep, walk);
        if (!token) return;
        const serverList = this.selectServers(
          await this.fetchServerList(token, referer, walk),
          subOrDub,
        );
        await this.pool(serverList.length, this.SERVER_CONCURRENCY, walk, async (i) => {
          const s = serverList[i]!;
          const src = await this.getSource(s.linkId, referer, walk);
          if (!src) return;
          const typeAgnostic = this.isTypeAgnosticPlayer(src.url);
          if (typeAgnostic && s.type === "dub") return;
          const server: AnikotoServer = {
            name: `anikoto ${s.name}${typeAgnostic ? " (SoftSub)" : this.typeSuffix(s.type)}`.toLowerCase(),
            url: this.quickEmbedUrl(src.url),
            isDub: s.type === "dub",
            intro: { start: src.intro[0], end: src.intro[1] },
            outro: { start: src.outro[0], end: src.outro[1] },
          };
          slots[i] = server; // usable as-is if the deadline lands mid-check
          slots[i] = { ...server, url: await this.liveEmbedUrl(src.url, walk) };
        });
      });
      return slots.filter((s): s is AnikotoServer => !!s);
    } catch (err) {
      Logger.error(`Anikoto fetchEpisodeServers error: ${String(err)}`);
      return slots.filter((s): s is AnikotoServer => !!s);
    }
  }

  // ─── Public: Streams ─────────────────────────────────────────────────────────────

  // What selectServers actually branches on: dub, hardsub, everything else
  // (undefined, "softsub", "sub", "hindi", junk) is softsub. Keying the
  // single-flight and the cache on this lets equivalent requests share a walk.
  private static normalizeType(type?: string): "softsub" | "dub" | "hardsub" {
    return type === "dub" || type === "hardsub" ? type : "softsub";
  }

  static streams(episodeId: string, type?: "softsub" | "dub" | "hardsub"): Promise<any> {
    const t = this.normalizeType(type);
    const key = `${t}|${episodeId}`;
    const hit = this.streamsCache.get(key);
    if (hit) {
      if (hit.until > Date.now()) return Promise.resolve(hit.value);
      this.streamsCache.delete(key);
    }
    const pending = this.streamsInflight.get(key);
    if (pending) return pending;
    const run = this.streamsUncached(episodeId, t)
      .then(({ value, complete }) => {
        if (complete && value.results.length > 0) {
          if (this.streamsCache.size >= this.RESULT_CACHE_MAX) {
            // Map iterates in insertion order: drop the oldest entry.
            const oldest = this.streamsCache.keys().next().value;
            if (oldest !== undefined) this.streamsCache.delete(oldest);
          }
          // A result with iframe fallbacks reflects a host that was failing
          // just now; keep it only briefly (under the breaker cooldown) so a
          // recovered host is picked up again.
          const allHls = value.results.every((r: AnikotoStreamSource) =>
            r.sources.every((src) => src.type === "hls"),
          );
          const ttl = allHls ? this.RESULT_TTL_MS : this.DEGRADED_RESULT_TTL_MS;
          this.streamsCache.set(key, { until: Date.now() + ttl, value });
        }
        return value;
      })
      .finally(() => {
        this.streamsInflight.delete(key);
      });
    this.streamsInflight.set(key, run);
    return run;
  }

  /** One server's sources, written into its slot; a provisional iframe first, the resolved HLS after. */
  private static async resolveServer(
    s: { type: string; name: string; linkId: string },
    referer: string,
    isDub: boolean,
    walk: AbortSignal,
    put: (slot: ServerSlot) => void,
  ): Promise<void> {
    const src = await this.getSource(s.linkId, referer, walk);
    if (!src) return;

    const typeAgnostic = this.isTypeAgnosticPlayer(src.url);
    if (typeAgnostic && s.type === "dub") return;
    const name = `Anikoto ${s.name}${typeAgnostic ? " (SoftSub)" : this.typeSuffix(s.type)}`;
    const isAlreadyHls = /\.m3u8(\?|$)/i.test(src.url);
    const base = { srcIntro: src.intro, srcOutro: src.outro };

    if (isAlreadyHls || !/(megaplay\.buzz|vidwish\.live|vidtube\.site)/i.test(src.url)) {
      put({
        ...base,
        entry: {
          name,
          iframe: src.url,
          sources: [{ file: src.url, type: isAlreadyHls ? "hls" : "iframe" }],
          subtitles: [],
          download: null,
          ...(isAlreadyHls ? {} : { headers: this.embedHeaders() }),
        },
      });
      return;
    }

    // Provisional: what this server is worth if the deadline lands before
    // its player resolves.
    const quick = this.quickEmbedUrl(src.url);
    put({
      ...base,
      provisional: src.url,
      entry: {
        name,
        iframe: quick,
        sources: [{ file: quick, type: "iframe" }],
        subtitles: [],
        download: null,
        headers: this.embedHeaders(),
      },
    });

    // Clients embed `iframe` directly, so it must point at the player host
    // that actually answered — not a mirror that's currently down.
    let playerUrl = src.url;
    let resolved = await this.resolvePlayer(playerUrl, walk);
    if (!resolved) {
      const mirror = this.mirrorPlayerUrl(playerUrl);
      if (mirror) {
        resolved = await this.resolvePlayer(mirror, walk);
        if (resolved) playerUrl = mirror;
      }
    }
    if (resolved && resolved.m3u8) {
      put({
        ...base,
        rIntro: resolved.intro,
        rOutro: resolved.outro,
        entry: {
          name,
          iframe: playerUrl,
          sources: [{ file: resolved.m3u8, type: "hls" }],
          // Subtitle CDN hard-checks Referer; players don't inject it for
          // sidecar fetches, so serve VTTs through our proxy (which adds
          // the Referer server-side) instead of the raw 403-gated url.
          subtitles: resolved.subtitles.map((tr) => ({
            url: proxifyFetch(tr.url!, { Referer: resolved.referer }),
            lang: tr.lang,
            type: isDub ? "none" : "soft",
          })),
          download: null,
          headers: { Referer: resolved.referer },
        },
      });
      return;
    }

    // Decryption failed or no m3u8 available. Before serving the iframe,
    // verify the player host is actually up — vidwish.live goes down for
    // days at a time while megaplay.buzz stays alive.
    const liveIframe = await this.liveEmbedUrl(playerUrl, walk);
    put({
      ...base,
      rIntro: resolved?.intro,
      rOutro: resolved?.outro,
      entry: {
        name,
        iframe: liveIframe,
        sources: [{ file: liveIframe, type: "iframe" }],
        subtitles: resolved?.subtitles?.length
          ? resolved.subtitles.map((tr) => ({
              url: proxifyFetch(tr.url!, { Referer: resolved.referer! }),
              lang: tr.lang,
              type: isDub ? "none" : "soft",
            }))
          : [],
        download: null,
        headers: this.embedHeaders(),
      },
    });
  }

  private static async streamsUncached(
    episodeId: string,
    requested: "softsub" | "dub" | "hardsub",
  ): Promise<{ value: any; complete: boolean }> {
    const isDub = requested === "dub";
    const empty = { value: { isDub, results: [] }, complete: false };
    try {
      let parsed = this.parseEpisodeId(episodeId);
      if (!parsed) return empty;

      // Bare slug from /recent-episodes has no aniId — resolve it via /info
      // so getEpisodeServersToken can build the correct composite ID.
      if (!parsed.aniId) {
        const info = await this.info(parsed.slug);
        if (!info?.aniId) return empty;
        parsed = { ...parsed, aniId: info.aniId };
      }
      const ep = parsed;

      // Filled in upstream server order, whatever order they resolve in.
      const slots: (ServerSlot | null)[] = [];
      const complete = await this.withDeadline(this.WATCH_DEADLINE_MS, async (walk) => {
        const referer = `${this.baseUrl}/watch/${ep.slug}/ep-${ep.ep}`;
        const token = await this.getEpisodeServersToken(ep.slug, ep.aniId, ep.ep, walk);
        if (!token) return;
        const serverList = this.selectServers(
          await this.fetchServerList(token, referer, walk),
          requested,
        );
        await this.pool(serverList.length, this.SERVER_CONCURRENCY, walk, (i) =>
          this.resolveServer(serverList[i]!, referer, isDub, walk, (slot) => {
            slots[i] = slot;
          }),
        );
      });

      // Snapshot now: work still unwinding after a deadline must not change
      // what this response says.
      const filled = slots
        .filter((s): s is ServerSlot => !!s)
        .map((s) => {
          if (!s.provisional) return s;
          const url = this.quickEmbedUrl(s.provisional);
          return { ...s, entry: { ...s.entry, iframe: url, sources: [{ file: url, type: "iframe" }] } };
        });
      // Skip markers: first server (in upstream order) that has any; the
      // player's getSources markers win over the ajax payload's.
      const nonZero = (v: [number, number]) => (v[0] || v[1] ? v : undefined);
      let intro: [number, number] | undefined;
      let outro: [number, number] | undefined;
      for (const s of filled) {
        intro ??= s.rIntro ?? nonZero(s.srcIntro);
        outro ??= s.rOutro ?? nonZero(s.srcOutro);
      }
      if (!complete) {
        Logger.warn(
          `Anikoto watch deadline hit for ${episodeId} (${requested}): returning ${filled.length} server(s)`,
        );
      }

      return {
        value: {
          isDub,
          results: filled.map((s) => s.entry),
          ...(intro ? { intro } : {}),
          ...(outro ? { outro } : {}),
        },
        complete,
      };
    } catch (err) {
      Logger.error(`Anikoto streams error: ${String(err)}`);
      return empty;
    }
  }

  // ─── Mapping Helpers ────────────────────────────────────────────────────────────

  static async getEpisodeSession(animeId: string, episodeNumber: number): Promise<string | null> {
    try {
      const info = await this.info(animeId);
      const episode = info?.episodes.find((ep: AnikotoEpisode) => ep.number === episodeNumber);
      return episode ? episode.id : null;
    } catch (err) {
      Logger.error(`Anikoto getEpisodeSession error: ${String(err)}`);
      return null;
    }
  }
}
