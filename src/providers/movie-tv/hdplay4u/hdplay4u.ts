import { Logger } from "../../../core/logger.js";
import { proxifyFetch, proxifySource } from "../../../core/proxy.js";
import { hdplay4u } from "../../origins.js";
import {
  movieGlobalSchema,
  searchResponseSchema,
  seriesGlobalSchema,
  type HDPlayInfo,
  type HDPlayItem,
  type HDPlaySeason,
  type HDPlayStream,
  type HDPlayType,
} from "./types.js";
import { resolveStream } from "./scraper/resolve.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

// The m3u8 CDN rejects requests without an hdplay4u Referer, so proxied sources
// carry one (and the same UA the player uses).
const CDN_HEADERS = { Referer: `${hdplay4u}/`, "User-Agent": UA };

const str = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
};

const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

// Watch pages number seasons/episodes zero-padded to two digits (…/s-02/ep-01).
const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * Pull a `window.__PA_X__ = { … };` object out of a page's HTML. The site
 * inlines its state as plain JSON, so a balanced-brace scan (honouring string
 * literals) isolates the object for JSON.parse. Returns null if absent/invalid.
 */
function extractGlobal(html: string, name: string): unknown {
  const marker = `window.${name}`;
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf("{", at + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const toType = (mediaType?: string): HDPlayType =>
  mediaType && /tv|series|show/i.test(mediaType) ? "tv" : "movie";

export class HDPlay4u {
  /** GET a page/endpoint with the browser-like headers the site expects. */
  private static async get(path: string): Promise<Response | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      return await fetch(`${hdplay4u}${path}`, {
        headers: {
          "User-Agent": UA,
          Referer: `${hdplay4u}/`,
          Accept: "text/html,application/json",
        },
        redirect: "follow",
        signal: controller.signal,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") Logger.warn(`hdplay4u: ${path} timed out`);
      else Logger.warn(`hdplay4u: ${path} failed: ${(err as Error).message}`);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private static async page(path: string): Promise<string | null> {
    const res = await this.get(path);
    if (!res || !res.ok) return null;
    return res.text();
  }

  /**
   * Search and browse via /api/search.php. `type` narrows to movies or series;
   * the browse facets (genre/industry/lang/tag) map straight to the query.
   */
  static async search(
    query: string,
    page = 1,
    type: HDPlayType | "all" = "all",
    facets: { genre?: string; industry?: string; lang?: string; tag?: string } = {},
  ): Promise<{ page: number; hasNextPage: boolean; results: HDPlayItem[] }> {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (page > 1) params.set("page", String(page));
    if (type !== "all") params.set("type", type === "tv" ? "series" : "movie");
    if (facets.genre) params.set("genre", facets.genre);
    if (facets.industry) params.set("industry", facets.industry);
    if (facets.lang) params.set("lang", facets.lang);
    if (facets.tag) params.set("tag", facets.tag);

    const res = await this.get(`/api/search.php?${params.toString()}`);
    if (!res || !res.ok) {
      Logger.warn(`hdplay4u: search "${query}" request failed`);
      return { page, hasNextPage: false, results: [] };
    }
    const parsed = searchResponseSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      Logger.warn(`hdplay4u: search "${query}" returned an unexpected shape`);
      return { page, hasNextPage: false, results: [] };
    }

    const results = parsed.data.items
      .map((it): HDPlayItem | null => {
        const imdb = str(it.imdb_id) ?? str(it.imdb) ?? str(it.key);
        if (!imdb) return null;
        return {
          id: imdb,
          imdbId: imdb,
          title: it.title,
          type: toType(it.media_type),
          poster: str(it.poster_url) ?? str(it.poster_thumb_url),
          backdrop: str(it.cover_url),
          year: str(it.year),
          tmdbId: num(it.tmdb_id),
          overview: str(it.overview),
        };
      })
      .filter((i): i is HDPlayItem => i !== null);

    const pages = parsed.data.pages ?? 1;
    const current = parsed.data.page ?? page;
    return { page: current, hasNextPage: current < pages, results };
  }

  /**
   * Title info by IMDb id. Series live at /series/<id> (which 302s to the
   * current episode page, carrying `__PA_SERIES__`); movies at /watch/<id>
   * (carrying `__PA_PLAY__.movie`). Series is tried first, then movie.
   */
  static async info(id: string): Promise<HDPlayInfo | null> {
    const seriesHtml = await this.page(`/series/${encodeURIComponent(id)}`);
    if (seriesHtml) {
      const parsed = seriesGlobalSchema.safeParse(extractGlobal(seriesHtml, "__PA_SERIES__"));
      if (parsed.success) return this.toSeriesInfo(id, parsed.data);
    }

    const movieHtml = await this.page(`/watch/${encodeURIComponent(id)}`);
    if (movieHtml) {
      const parsed = movieGlobalSchema.safeParse(extractGlobal(movieHtml, "__PA_PLAY__"));
      if (parsed.success) return this.toMovieInfo(id, parsed.data);
    }

    Logger.warn(`hdplay4u: no info for ${id}`);
    return null;
  }

  private static toSeriesInfo(
    id: string,
    s: ReturnType<typeof seriesGlobalSchema.parse>,
  ): HDPlayInfo {
    const imdb = str(s.imdb_id) ?? str(s.key) ?? id;
    const seasons: HDPlaySeason[] = Object.values(s.seasons)
      .map((se) => ({
        season: se.number,
        title: str(se.name) ?? str(se.label),
        episodes: Object.values(se.episodes)
          .map((ep) => ({
            episode: ep.number,
            title: str(ep.title),
            runtime: num(ep.runtime),
            overview: str(ep.overview),
            still: str(ep.still),
          }))
          .sort((a, b) => a.episode - b.episode),
      }))
      .sort((a, b) => a.season - b.season);

    return {
      id: imdb,
      imdbId: imdb,
      title: s.title,
      type: "tv",
      poster: str(s.poster),
      backdrop: str(s.backdrop),
      year: str(s.year),
      tmdbId: num(s.tmdb_id),
      overview: str(s.overview),
      languages: [],
      seasons,
    };
  }

  private static toMovieInfo(
    id: string,
    p: ReturnType<typeof movieGlobalSchema.parse>,
  ): HDPlayInfo {
    const m = p.movie;
    const imdb = str(m.imdb_id) ?? id;
    // Languages are listed per stream; flatten and de-duplicate by code.
    const langMap = new Map<string, { code: string; name?: string }>();
    for (const st of p.streams)
      for (const l of st.languages) if (!langMap.has(l.code)) langMap.set(l.code, l);

    return {
      id: imdb,
      imdbId: imdb,
      title: m.title,
      type: "movie",
      poster: str(m.poster_url),
      backdrop: str(m.cover_url),
      year: str(m.release_date)?.slice(0, 4),
      tmdbId: num(m.tmdb_id),
      overview: str(m.overview),
      duration: num(m.runtime_minutes),
      languages: [...langMap.values()],
      seasons: [],
    };
  }

  /**
   * Stream sources for a movie or one TV episode. The signed master.m3u8 is
   * resolved with the headless browser, then proxied so the CDN sees the
   * hdplay4u Referer it insists on. Returns null when nothing resolves.
   */
  static async watch(
    info: Pick<HDPlayInfo, "id" | "type" | "languages">,
    season = 0,
    episode = 0,
  ): Promise<HDPlayStream | null> {
    const watchUrl =
      info.type === "tv"
        ? `${hdplay4u}/series/${encodeURIComponent(info.id)}/s-${pad2(season)}/ep-${pad2(episode)}`
        : `${hdplay4u}/watch/${encodeURIComponent(info.id)}`;
    const cacheKey = info.type === "tv" ? `${info.id}:${season}:${episode}` : `${info.id}:0:0`;

    const resolved = await resolveStream(cacheKey, watchUrl);
    if (!resolved) return null;

    return {
      sources: [{ url: proxifySource(resolved.m3u8, CDN_HEADERS, true), type: "hls", quality: 0 }],
      subtitles: resolved.subtitles.map((s) => ({
        label: s.label,
        langCode: s.lang,
        url: proxifyFetch(s.url, CDN_HEADERS),
        format: "vtt" as const,
      })),
      headers: CDN_HEADERS,
      audioTracks: info.languages,
    };
  }
}
