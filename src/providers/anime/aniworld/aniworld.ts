import * as cheerio from "cheerio";
import { SERVER_ORIGIN } from "../../../core/config.js";
import { Logger } from "../../../core/logger.js";
import { proxifyFetch, proxifySource } from "../../../core/proxy.js";
import { aniworld as aniworldSite } from "../../origins.js";
import { getVidmolySource, isVidmolyUrl } from "../anizen/scraper/vidmoly.js";
import { getVoeSource, isVoeUrl } from "./scraper/voe.js";
import {
  SuggestResponseSchema,
  type AniworldAudio,
  type AniworldEpisode,
  type AniworldInfo,
  type AniworldPagedResult,
  type AniworldRecentEpisode,
  type AniworldSearchItem,
  type AniworldSeason,
  type AniworldServer,
  type AniworldStreamResponse,
  type AniworldStreamSource,
} from "./types.js";

// aniworld.to — German anime site (Laravel + Vite front-end, behind ddos-guard,
// which passes with a normal browser UA — verified from the prod VPS too). The
// scrape chain is fully public:
//   search   GET /api/search/suggest?term=        → JSON {shows:[{name,url,poster,year}]}
//   browse   GET /beliebte-animes | /neue-episoden | /genre/<g>  → HTML (.show-card)
//   info     GET /anime/<slug>                    → HTML (title, meta, season links,
//                                                    series-wide language chips)
//   episodes GET /anime/<slug>/staffel-<n>        → HTML (episode links)
//   watch    GET /anime/<slug>/staffel-<n>/episode-<m> → HTML hoster rows:
//              [data-play-url="/r?t=<token>" data-provider-name data-language-id]
//   resolve  GET /r?t=<token>  (302)              → hoster embed URL
// language-id: 1 = Deutsch Synchron (dub), 2 = Englisch Untertitel (sub),
//              3 = Deutsch Untertitel (gersub). Only VOE and Vidmoly reduce to a
// direct HLS stream; Doodstream and Filemoon stay iframe-only. VOE/Vidmoly
// playlists are `asn=`-network-bound, so they are served through /proxy.
export class Aniworld {
  private static base = aniworldSite;
  private static UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  private static PROXIED = Boolean(SERVER_ORIGIN);

  // ─── HTTP helpers ─────────────────────────────────────────────────────────────

  private static headers(extra?: Record<string, string>): Record<string, string> {
    return {
      "User-Agent": this.UA,
      "Accept-Language": "de-DE,de;q=0.9,en;q=0.8",
      Referer: `${this.base}/`,
      ...extra,
    };
  }

  private static async getHtml(path: string): Promise<string | null> {
    try {
      const res = await fetch(`${this.base}${path}`, { headers: this.headers() });
      if (!res.ok) {
        Logger.warn(`Aniworld getHtml HTTP ${res.status}: ${path}`);
        return null;
      }
      return await res.text();
    } catch (err) {
      Logger.error(`Aniworld getHtml error ${path}: ${String(err)}`);
      return null;
    }
  }

  // "/anime/solo-leveling/staffel-2" | "solo-leveling" → "solo-leveling"
  private static toSlug(idOrUrl: string): string {
    return String(idOrUrl)
      .trim()
      .replace(/^https?:\/\/[^/]+/i, "")
      .replace(/^\/?anime\//, "")
      .replace(/^\/+/, "")
      .split(/[/?#]/)[0]!;
  }

  private static posterUrl(poster?: string | null): string | undefined {
    if (!poster) return undefined;
    return `${this.base}/media/images/channel/desktop/${encodeURIComponent(poster)}?format=webp`;
  }

  private static emptyPage(): AniworldPagedResult {
    return { currentPage: 0, hasNextPage: false, totalPages: 0, results: [] };
  }

  // ─── Search & suggestions ───────────────────────────────────────────────────
  // Backed by the autocomplete endpoint, which returns the full match set (its
  // `counts.shows` can exceed the array length — the extra matches are not
  // returned, so this is best-effort, not an exhaustive index), with no
  // server-side pagination — `page` only slices the client side.

  static async search(query: string, page = 1): Promise<AniworldPagedResult> {
    if (!query) return this.emptyPage();
    try {
      const res = await fetch(`${this.base}/api/search/suggest?term=${encodeURIComponent(query)}`, {
        headers: this.headers({ "X-Requested-With": "XMLHttpRequest", Accept: "application/json" }),
      });
      if (!res.ok) return this.emptyPage();
      const parsed = SuggestResponseSchema.safeParse(await res.json());
      if (!parsed.success) return this.emptyPage();

      const shows = parsed.data.shows ?? [];
      const all: AniworldSearchItem[] = shows.map((s) => {
        const slug = this.toSlug(s.url);
        return {
          id: slug,
          title: s.name,
          url: `${this.base}/anime/${slug}`,
          image: this.posterUrl(s.poster),
          year: s.year != null ? Number(s.year) || null : null,
        };
      });

      const perPage = 20;
      const p = page > 0 ? page : 1;
      const start = (p - 1) * perPage;
      const results = all.slice(start, start + perPage);
      const totalPages = Math.max(1, Math.ceil(all.length / perPage));
      return {
        currentPage: results.length ? p : 0,
        hasNextPage: p < totalPages,
        totalPages: results.length ? totalPages : 0,
        results,
      };
    } catch (err) {
      Logger.error(`Aniworld search error: ${String(err)}`);
      return this.emptyPage();
    }
  }

  static async suggestions(query: string): Promise<AniworldSearchItem[]> {
    const out = await this.search(query, 1);
    return out.results.slice(0, 10);
  }

  // ─── Browse (.show-card grids) ────────────────────────────────────────────────

  private static parseShowCards(html: string): AniworldSearchItem[] {
    const $ = cheerio.load(html);
    const out: AniworldSearchItem[] = [];
    const seen = new Set<string>();
    $("a.show-card").each((_, a) => {
      const slug = this.toSlug($(a).attr("href") || "");
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      const title =
        ($(a).find("img").attr("alt") || $(a).attr("title") || "").trim() ||
        slug.replace(/-/g, " ");
      const img = $(a)
        .find("source, img")
        .map((__, s) => $(s).attr("srcset") || $(s).attr("src") || "")
        .get()
        .join(" ")
        .match(/\/media\/images\/channel\/[a-z]+\/[a-z0-9-]+\?format=\w+/i)?.[0];
      out.push({
        id: slug,
        title,
        url: `${this.base}/anime/${slug}`,
        image: img ? `${this.base}${img}` : undefined,
      });
    });
    return out;
  }

  private static async browse(path: string, page = 1): Promise<AniworldPagedResult> {
    const p = page > 0 ? page : 1;
    const sep = path.includes("?") ? "&" : "?";
    const html = await this.getHtml(p > 1 ? `${path}${sep}page=${p}` : path);
    if (!html) return this.emptyPage();
    const results = this.parseShowCards(html);
    return {
      currentPage: results.length ? p : 0,
      hasNextPage: results.length >= 40, // full grid → likely another page
      totalPages: results.length ? p : 0,
      results,
    };
  }

  static popular(page = 1): Promise<AniworldPagedResult> {
    return this.browse("/beliebte-animes", page);
  }

  static genreSearch(genre: string, page = 1): Promise<AniworldPagedResult> {
    if (!genre) return Promise.resolve(this.emptyPage());
    return this.browse(`/genre/${encodeURIComponent(genre)}`, page);
  }

  // Recently updated episodes (/neue-episoden): episode anchors, not show-cards.
  static async recentEpisodes(): Promise<AniworldRecentEpisode[]> {
    const html = await this.getHtml("/neue-episoden");
    if (!html) return [];
    const $ = cheerio.load(html);
    const out: AniworldRecentEpisode[] = [];
    const seen = new Set<string>();
    const re = /\/anime\/([a-z0-9-]+)\/staffel-(\d+)\/episode-(\d+)$/i;
    $(`a[href*="/staffel-"][href*="/episode-"]`).each((_, a) => {
      const href = ($(a).attr("href") || "").split(/[?#]/)[0]!;
      const m = re.exec(href);
      if (!m) return;
      const [, slug, s, e] = m;
      const season = parseInt(s!, 10);
      const number = parseInt(e!, 10);
      const id = `${slug}$ep=${season}x${number}`;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({
        id,
        animeId: slug!,
        title: ($(a).attr("title") || $(a).text().replace(/\s+/g, " ").trim() || slug!).trim(),
        number,
        season,
        url: `${this.base}${href}`,
      });
    });
    return out.slice(0, 60);
  }

  // ─── Info + episodes ───────────────────────────────────────────────────────

  // "Deutsche Synchronisation" → 1, "Englische Untertitel" → 2,
  // "Deutsche Untertitel" → 3 (matches data-language-id on the watch page).
  private static chipToLangId(text: string): number | null {
    const t = text.toLowerCase();
    if (/synchro/.test(t)) return 1;
    if (/englisch/.test(t)) return 2;
    if (/deutsch/.test(t)) return 3;
    return null;
  }

  static async info(id: string): Promise<AniworldInfo | null> {
    const slug = this.toSlug(id);
    if (!slug) return null;
    const html = await this.getHtml(`/anime/${slug}`);
    if (!html) return null;
    const $ = cheerio.load(html);

    const ogTitle = $('meta[property="og:title"]').attr("content") || $("title").text() || "";
    const title = ogTitle
      .replace(/\s*(Staffel\s*\d+)?\s*\|\s*AniWorld.*$/i, "")
      .replace(/\s*\|\s*.*$/, "")
      .trim();
    const description = ($('meta[property="og:description"]').attr("content") || "").trim();
    const image = $('meta[property="og:image"]').attr("content") || undefined;

    // Language availability is published series-wide as hero chips
    // (a.lang-chip[title]) — there are no per-episode flags.
    const seriesLangs = new Set<number>();
    $("a.lang-chip[title], .lang-chip[title]").each((_, c) => {
      const lid = this.chipToLangId($(c).attr("title") || "");
      if (lid) seriesLangs.add(lid);
    });
    const languages = [...seriesLangs].sort((a, b) => a - b);

    // Genres live under /genre/<g>. The language chips are also /genre/ anchors
    // (.lang-chip → ger/gersub/engsub) — exclude them.
    const genres = $('a[href^="/genre/"]')
      .not(".lang-chip")
      .map((_, a) => $(a).text().replace(/\s+/g, " ").trim())
      .get()
      .filter((g, i, arr) => g && arr.indexOf(g) === i)
      .filter((g) => !/^(ger|gersub|engsub|dub|sub)$/i.test(g))
      .slice(0, 8);

    // Season links: /anime/<slug>/staffel-<n>. staffel-0 = films/specials.
    const seasonNums = new Set<number>();
    $(`a[href*="/anime/${slug}/staffel-"]`).each((_, a) => {
      const m = /\/staffel-(\d+)(?:$|[/?#])/.exec($(a).attr("href") || "");
      if (m) seasonNums.add(parseInt(m[1]!, 10));
    });
    if (seasonNums.size === 0) seasonNums.add(1);

    const seasons: AniworldSeason[] = [];
    const episodes: AniworldEpisode[] = [];
    let complete = true;
    for (const season of [...seasonNums].sort((a, b) => a - b)) {
      const eps = await this.fetchSeasonEpisodes(slug, season);
      if (eps === null) {
        complete = false;
        continue;
      }
      seasons.push({
        season,
        label: season === 0 ? "Filme & Specials" : `Staffel ${season}`,
        episodes: eps.length,
      });
      episodes.push(...eps);
    }

    return {
      id: slug,
      title: title || slug,
      image,
      cover: image ?? null,
      description: description || undefined,
      genres,
      languages,
      seasons,
      totalEpisodes: episodes.length,
      hasSub: seriesLangs.has(2) || seriesLangs.has(3),
      hasDub: seriesLangs.has(1),
      complete,
      episodes,
    };
  }

  // Returns null when the season page failed to load (so `info` can mark the
  // result incomplete), [] when it loaded but held no episodes.
  private static async fetchSeasonEpisodes(
    slug: string,
    season: number,
  ): Promise<AniworldEpisode[] | null> {
    const html = await this.getHtml(`/anime/${slug}/staffel-${season}`);
    if (!html) return null;
    const $ = cheerio.load(html);
    const epRe = new RegExp(`/anime/${slug}/staffel-${season}/episode-(\\d+)$`);

    const byNumber = new Map<number, AniworldEpisode>();
    $(`a[href*="/anime/${slug}/staffel-${season}/episode-"]`).each((_, a) => {
      const href = ($(a).attr("href") || "").split(/[?#]/)[0]!;
      const m = epRe.exec(href);
      if (!m) return;
      const number = parseInt(m[1]!, 10);
      if (byNumber.has(number)) return;

      const title =
        ($(a).attr("title") || "").trim() ||
        (
          $(a).closest("li, tr").find("strong, .episodeTitle, .title").first().text() || ""
        ).trim() ||
        `Episode ${number}`;

      byNumber.set(number, {
        id: `${slug}$ep=${season}x${number}`,
        number,
        season,
        title,
        url: `${this.base}${href}`,
      });
    });

    return [...byNumber.values()].sort((a, b) => a.number - b.number);
  }

  // ─── Servers + streams ───────────────────────────────────────────────────────

  private static audioToLangId(audio: AniworldAudio): number {
    switch (audio) {
      case "dub":
        return 1;
      case "gersub":
        return 3;
      default:
        return 2; // sub (English)
    }
  }

  private static normalizeAudio(type?: string): AniworldAudio {
    switch ((type || "").toLowerCase()) {
      case "dub":
        return "dub";
      case "gersub":
      case "ger-sub":
        return "gersub";
      default:
        return "sub";
    }
  }

  private static parseEpisodeId(
    episodeId: string,
  ): { slug: string; season: number; episode: number } | null {
    if (!episodeId) return null;
    const slug = episodeId.split("$")[0]!;
    const m = /\$ep=(\d+)x(\d+)/.exec(episodeId);
    if (!slug || !m) return null;
    return { slug, season: parseInt(m[1]!, 10), episode: parseInt(m[2]!, 10) };
  }

  private static episodePath(p: { slug: string; season: number; episode: number }): string {
    return `/anime/${p.slug}/staffel-${p.season}/episode-${p.episode}`;
  }

  private static isDirectProvider(provider: string): boolean {
    return /^(voe|vidmoly)$/i.test(provider);
  }

  // Parse the watch page's hoster rows for the requested language only.
  private static parseHosterRows(
    html: string,
    langId: number,
  ): { provider: string; languageId: number; language: string; playUrl: string }[] {
    const $ = cheerio.load(html);
    const out: { provider: string; languageId: number; language: string; playUrl: string }[] = [];
    $("[data-play-url]").each((_, el) => {
      const $el = $(el);
      const lid = parseInt($el.attr("data-language-id") || "0", 10);
      if (lid !== langId) return;
      const playUrl = $el.attr("data-play-url") || "";
      if (!playUrl) return;
      out.push({
        provider: ($el.attr("data-provider-name") || "Unknown").trim(),
        languageId: lid,
        language: ($el.attr("data-language-label") || "").trim(),
        playUrl,
      });
    });
    return out;
  }

  // Resolve /r?t=<token> to the hoster embed URL (302 Location). Episode-page
  // Referer is required. A row whose redirect is gated (not a plain cross-origin
  // 30x — e.g. a Turnstile page that points back to aniworld.to, seen when
  // data-redirect-gate-tier != "none") is skipped, never bypassed.
  private static async resolvePlayUrl(playUrl: string, episodeUrl: string): Promise<string | null> {
    try {
      const abs = playUrl.startsWith("http") ? playUrl : `${this.base}${playUrl}`;
      const res = await fetch(abs, {
        headers: this.headers({ Referer: episodeUrl }),
        redirect: "manual",
      });
      const loc = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !loc || !/^https?:\/\//i.test(loc)) {
        Logger.warn(`Aniworld resolvePlayUrl non-redirect (${res.status}), skipping: ${abs}`);
        return null;
      }
      if (/(^|\.)aniworld\.to$/i.test(new URL(loc).hostname)) {
        Logger.warn(`Aniworld resolvePlayUrl gated (points back to site), skipping: ${abs}`);
        return null;
      }
      return loc;
    } catch (err) {
      Logger.error(`Aniworld resolvePlayUrl error: ${String(err)}`);
      return null;
    }
  }

  static async fetchEpisodeServers(episodeId: string, type?: string): Promise<AniworldServer[]> {
    const parsed = this.parseEpisodeId(episodeId);
    if (!parsed) return [];
    const audio = this.normalizeAudio(type);
    const langId = this.audioToLangId(audio);
    const episodeUrl = `${this.base}${this.episodePath(parsed)}`;
    const html = await this.getHtml(this.episodePath(parsed));
    if (!html) return [];

    const out: AniworldServer[] = [];
    for (const r of this.parseHosterRows(html, langId)) {
      const embed = await this.resolvePlayUrl(r.playUrl, episodeUrl);
      if (!embed) continue; // gated/unresolvable rows are dropped
      out.push({
        name: `${r.provider} (${audio})`,
        provider: r.provider,
        url: embed,
        isDub: audio === "dub",
        audio,
        language: r.language,
        languageId: r.languageId,
        direct: this.isDirectProvider(r.provider),
      });
    }
    return out;
  }

  static async streams(episodeId: string, type?: string): Promise<AniworldStreamResponse> {
    const parsed = this.parseEpisodeId(episodeId);
    const audio = this.normalizeAudio(type);
    const base = { isDub: audio === "dub", audio, type: audio };
    if (!parsed) return { ...base, results: [] };
    const langId = this.audioToLangId(audio);
    const episodeUrl = `${this.base}${this.episodePath(parsed)}`;
    const html = await this.getHtml(this.episodePath(parsed));
    if (!html) return { ...base, results: [] };

    const results: AniworldStreamSource[] = [];
    for (const row of this.parseHosterRows(html, langId)) {
      const embed = await this.resolvePlayUrl(row.playUrl, episodeUrl);
      if (!embed) continue;

      const common = {
        name: `Aniworld ${row.provider} (${audio.toUpperCase()})`,
        provider: row.provider,
        isDub: audio === "dub",
        audio,
        language: row.language,
      };

      if (isVoeUrl(embed)) {
        const voe = await getVoeSource(embed);
        if (voe) {
          results.push(this.buildDirect(common, voe.m3u8, voe.referer, voe.subtitles, voe.mp4));
          continue;
        }
      } else if (isVidmolyUrl(embed)) {
        const vm = await getVidmolySource(embed);
        if (vm) {
          results.push(this.buildDirect(common, vm.m3u8, vm.referer, vm.subtitles));
          continue;
        }
      }

      // Doodstream, Filemoon, and any VOE/Vidmoly that failed to extract: hand
      // the client the framable embed (the hoster validates its own Referer).
      results.push({
        ...common,
        iframe: embed,
        sources: [],
        subtitles: [],
        download: null,
        headers: { Referer: `${new URL(embed).origin}/` },
      });
    }

    return { ...base, results };
  }

  // Build a direct-source result. The m3u8 (and the VOE mp4) are signed and
  // bound to the resolving network, so `file`/`download` are the proxied URLs
  // the client plays; the raw URL and its Referer never reach the client. On
  // tests (no SERVER_ORIGIN) fall back to the raw URL + explicit headers.
  private static buildDirect(
    common: Omit<AniworldStreamSource, "sources" | "subtitles" | "download" | "iframe" | "headers">,
    m3u8: string,
    referer: string,
    subs: { file: string; label?: string }[],
    mp4?: string,
  ): AniworldStreamSource {
    const headers = { Referer: referer };
    const file = this.PROXIED ? proxifySource(m3u8, headers, true) : m3u8;
    const download = mp4 ? (this.PROXIED ? proxifySource(mp4, headers) : mp4) : null;
    return {
      ...common,
      sources: [{ file, type: "hls" }],
      subtitles: subs.map((s) => ({
        url: this.PROXIED ? proxifyFetch(s.file, headers) : s.file,
        label: s.label || "Default",
      })),
      download,
      ...(this.PROXIED ? {} : { headers }),
    };
  }
}
