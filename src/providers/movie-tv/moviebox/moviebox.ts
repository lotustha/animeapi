import { createHash } from "node:crypto";
import { Cache } from "../../../core/cache.js";
import { Logger } from "../../../core/logger.js";
import { proxifyFetch, proxifySource } from "../../../core/proxy.js";
import { moviebox, moviebox_api } from "../../origins.js";
import {
  captionSchema,
  detailSchema,
  filterItemsSchema,
  homeRowsSchema,
  playSchema,
  rawSchema,
  searchSchema,
  subjectSchema,
  trendingSchema,
  type MovieBoxCard,
  type MovieBoxDub,
  type MovieBoxFilter,
  type MovieBoxInfo,
  type MovieBoxItem,
  type MovieBoxStream,
  type MovieBoxSubtitle,
  type MovieBoxType,
} from "./types.js";
import { cleanResults, mergeSubtitles, sameCut } from "./scraper/clean.js";
import { resolveStreams } from "./scraper/resolve.js";
import {
  demoteAfricanRows,
  isAfricanRow,
  regionCacheTag,
  regionCountries,
  resolveRegion,
  rowsForRegion,
  type Region,
  type RegionHint,
} from "./regions.js";

export { regionCacheTag, resolveRegion, type Region, type RegionHint };

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

// The video and subtitle CDNs (hakunaymatata.com) 429 without a moviebox Referer.
const CDN_HEADERS = { Referer: `${moviebox}/`, "User-Agent": UA };

// Anonymous session. The BFF hands out a ~90-day JWT in the `x-user` response
// header of any call signed with X-Client-Token; after that only the Bearer is
// sent (sending both makes content calls answer 400 "invalid token").
let session: { token: string; expiresAt: number } | null = null;
let pending: Promise<string> | null = null;

// X-Client-Token is "<unix secs>,<md5 of the secs reversed>" — no secret.
const clientToken = () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const hash = createHash("md5").update(ts.split("").reverse().join("")).digest("hex");
  return `${ts},${hash}`;
};

const jwtExpiry = (token: string): number => {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    if (typeof payload.exp === "number") return payload.exp * 1000;
  } catch {
    // fall through to the default below
  }
  return Date.now() + 24 * 3600 * 1000;
};

const fetchToken = async (): Promise<string> => {
  const res = await fetch(`${moviebox_api}/subject/trending?page=0&perPage=1`, {
    headers: { "X-Client-Token": clientToken(), "User-Agent": UA, Accept: "application/json" },
  });
  const header = res.headers.get("x-user");
  if (!header) throw new Error(`moviebox: no session issued (HTTP ${res.status})`);
  const token = JSON.parse(header).token as string;
  // Renew an hour early so a token never expires mid-request.
  session = { token, expiresAt: jwtExpiry(token) - 3600 * 1000 };
  return token;
};

const getToken = async (): Promise<string> => {
  if (session && session.expiresAt > Date.now()) return session.token;
  pending ??= fetchToken().finally(() => (pending = null));
  return pending;
};

const toType = (subjectType: number): MovieBoxType | null =>
  subjectType === 1 ? "movie" : subjectType === 2 ? "tv" : null;

const toItem = (s: {
  subjectId: string;
  subjectType: number;
  title: string;
  detailPath: string;
  cover?: { url: string } | null;
  releaseDate?: string;
  genre?: string;
  countryName?: string;
  imdbRatingValue?: string;
}): MovieBoxItem | null => {
  const type = toType(s.subjectType);
  if (!type) return null;
  return {
    id: s.detailPath,
    subjectId: s.subjectId,
    title: s.title,
    type,
    poster: s.cover?.url || undefined,
    releaseDate: s.releaseDate || undefined,
    genres: s.genre ? s.genre.split(",").filter(Boolean) : [],
    country: s.countryName || undefined,
    rating: s.imdbRatingValue || undefined,
  };
};

const splitList = (value?: string) => (value ? value.split(",").filter(Boolean) : []);

// "High risk" titles (`webHighRisk` on the card, e.g. a film still in cinemas).
// The BFF leaves them out of every list unless the call carries
// X-No-High-Risk-Restrict, which the site sends on all its calls, and it
// answers their /detail with 404 "high risk" even then — yet /subject/play
// serves them. So the card search returned is the only description there is:
// it is kept here, under both of the title's keys, to stand in for the detail.
const HIGH_RISK_TTL = 30 * 24 * 3600;
const HIGH_RISK_MAX = 2000;
const highRisk = new Map<string, MovieBoxCard>();

const rememberHighRisk = (card: MovieBoxCard) => {
  for (const key of [card.subjectId, card.detailPath]) {
    highRisk.delete(key);
    highRisk.set(key, card);
    // Survives a restart where a cache backend is configured (a no-op otherwise).
    void Cache.set(`moviebox:highrisk:${key}`, JSON.stringify(card), HIGH_RISK_TTL);
  }
  while (highRisk.size > HIGH_RISK_MAX) highRisk.delete(highRisk.keys().next().value!);
};

/** The remembered card of a high-risk title, by subjectId or detailPath. */
const recallHighRisk = async (key: string): Promise<MovieBoxCard | null> => {
  const held = highRisk.get(key);
  if (held) return held;
  const cached = await Cache.get(`moviebox:highrisk:${key}`);
  if (!cached) return null;
  try {
    return subjectSchema.safeParse(JSON.parse(cached)).data ?? null;
  } catch {
    return null;
  }
};

// A movie is a single "season 0" upstream; a remembered card says no more.
const MOVIE_SEASON: ProbedSeason = { se: 0, maxEp: 0, allEp: "", resolutions: [] };

// A high-risk show's seasons, worked out from /subject/play (see probeSeasons).
// Kept half a day: a running show gains episodes.
type ProbedSeason = {
  se: number;
  maxEp: number;
  allEp: string;
  resolutions: { resolution: number }[];
};
const PROBE_TTL = 12 * 3600;
const PROBE_MAX_SEASONS = 40;
const PROBE_MAX_EPISODES = 4096;
const probed = new Map<string, { seasons: ProbedSeason[]; expiresAt: number }>();
const probing = new Map<string, Promise<ProbedSeason[]>>();

const SEASON_RANGE = /\s+S\d+(?:-S\d+)?$/i;

export class MovieBox {
  /** Authenticated BFF call. Retries once with a fresh session if the token was refused. */
  private static async api(
    path: string,
    init: { method?: "GET" | "POST"; body?: unknown; referer?: string; highRisk?: boolean } = {},
    retry = true,
  ): Promise<unknown> {
    const token = await getToken();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(`${moviebox_api}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Client-Info": JSON.stringify({ timezone: "UTC" }),
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": UA,
          ...(init.referer ? { Referer: init.referer } : {}),
          ...(init.highRisk ? { "X-No-High-Risk-Restrict": "1" } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => null)) as { code?: number } | null;
      if (retry && (res.status === 401 || json?.code === 401 || json?.code === 400)) {
        session = null;
        return this.api(path, init, false);
      }
      return json;
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        Logger.warn(`moviebox: ${path} timed out after 10s`);
        return null;
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** `data` of a BFF call in MovieBox's own shape, or null on failure. */
  private static async raw(
    path: string,
    init?: { method?: "GET" | "POST"; body?: unknown; highRisk?: boolean },
  ): Promise<unknown> {
    const parsed = rawSchema.safeParse(await this.api(path, init));
    if (!parsed.success || parsed.data.code !== 0 || parsed.data.data == null) {
      Logger.warn(`moviebox: ${path} returned an unexpected shape`);
      return null;
    }
    return parsed.data.data;
  }

  // Raw passthroughs for MovieBox-shaped clients (the Noon Flix TV app): they
  // keep the upstream's payloads verbatim so the client models never change.

  /**
   * Home page rows (`operatingList`: banners, subject rails, …), with
   * HOME_ROWS placed first after the banner. Added rows copy the shape of the
   * site's own subject rows, so clients render them like any other.
   */
  /**
   * A site tab's rows (`operatingList`), the page behind /web/<tab>. Tab 2 is
   * Movie; tab 9 is the age-gated "midnight" (18+) tab.
   */
  static async tab(tabId: number) {
    return this.raw(`/tab-operating?tabId=${tabId}&host=themoviebox.xyz`);
  }

  static async home(hint: RegionHint = {}) {
    const region = resolveRegion(hint);
    const rowDefs = rowsForRegion(region);

    const [home, ...extra] = await Promise.all([
      this.raw("/home"),
      ...rowDefs.map((r) => ("filter" in r ? this.filter(r.filter) : this.ranking(r.rankingId))),
    ]);
    const parsed = homeRowsSchema.safeParse(home);
    if (!parsed.success) return home;

    const rows = parsed.data.operatingList;
    const template = rows.find((r) => r.type === "SUBJECTS_MOVIE");
    const bannerAt = rows.findIndex((r) => r.type === "BANNER");
    const position = bannerAt >= 0 ? rows[bannerAt].position : 1;

    const added = rowDefs.flatMap((row, i) => {
      const subjects = this.homeRowItems(extra[i]);
      if (!template || subjects.length === 0) return [];
      return [
        {
          ...template,
          title: row.title,
          subjects,
          position,
          opId: `mugen-${row.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          url: "",
          filters: [],
          genreTopId: "",
          detailPath: "",
          // Where "see all" leads: GET /movie-tv/moviebox/filter with these facets.
          ...("filter" in row ? { filter: row.filter } : {}),
        },
      ];
    });

    // Lead the hero with a title from this region, when the banner carries one.
    if (bannerAt >= 0) this.floatRegionHero(rows[bannerAt], regionCountries(region));
    rows.splice(bannerAt + 1, 0, ...added);

    // Sink the upstream's Africa-market rows below everything for other regions.
    if (demoteAfricanRows(region)) {
      const stay = rows.filter((r) => !isAfricanRow(r.title));
      const sink = rows.filter((r) => isAfricanRow(r.title));
      if (sink.length > 0) parsed.data.operatingList = [...stay, ...sink];
    }
    return parsed.data;
  }

  /** The subjects of one added home row, from a filter (`items`) or ranking (`subjectList`). */
  private static homeRowItems(data: unknown): unknown[] {
    const items = filterItemsSchema.safeParse(data).data?.items;
    if (Array.isArray(items)) return items;
    const list = (data as { subjectList?: unknown })?.subjectList;
    return Array.isArray(list) ? list : [];
  }

  /** Stable-sort a BANNER row's items so ones from `countries` come first. */
  private static floatRegionHero(banner: unknown, countries: string[]) {
    if (countries.length === 0) return;
    const items = (banner as { banner?: { items?: unknown[] } })?.banner?.items;
    if (!Array.isArray(items) || items.length < 2) return;
    const local = (it: unknown) => {
      const c = (it as { subject?: { countryName?: string } })?.subject?.countryName;
      return typeof c === "string" && countries.includes(c.toLowerCase());
    };
    const front = items.filter(local);
    if (front.length === 0 || front.length === items.length) return;
    items.splice(0, items.length, ...front, ...items.filter((it) => !local(it)));
  }

  /**
   * One page of the site's movie/TV browse filter (`pager`, `items`), the page
   * behind /web/film?type=/home/movieFilter. Pages are 1-based.
   */
  static async filter(f: MovieBoxFilter, page = 1, perPage = 24) {
    // X-No-High-Risk-Restrict (highRisk) tells the BFF to include "high risk"
    // titles — new/in-cinema releases — the site itself shows but which the BFF
    // otherwise hides from every list. Their /detail 404s, so their cards are
    // remembered here to build a detail from (as search does).
    const data = await this.raw("/subject/filter", {
      method: "POST",
      highRisk: true,
      body: {
        page,
        perPage,
        channelId: f.type === "tv" ? 2 : 1,
        classify: f.classify || "All",
        country: f.country || "All",
        genre: f.genre || "All",
        year: f.year || "All",
        sort: f.sort || "Latest",
      },
    });
    this.rememberHighRiskIn((data as { items?: unknown })?.items);
    return data;
  }

  /** Remember the high-risk cards in a list of raw subjects, so /detail can rebuild them. */
  private static rememberHighRiskIn(items: unknown) {
    if (!Array.isArray(items)) return;
    for (const raw of items) {
      if ((raw as { webHighRisk?: unknown })?.webHighRisk !== true) continue;
      const parsed = subjectSchema.safeParse(raw);
      if (parsed.success) rememberHighRisk(parsed.data);
    }
  }

  /** One ranking list (`title`, `subjectList`, `pager`). Pages are 1-based. */
  static ranking(id: string, page = 1, perPage = 24) {
    return this.raw(
      `/ranking-list/content?id=${encodeURIComponent(id)}&page=${page}&perPage=${perPage}`,
    );
  }

  /**
   * Full detail (`subject`, `stars`, `resource`, …) keyed by subjectId. A
   * high-risk title has no detail upstream; it gets one built from its card,
   * which `detailPath` (when the client knows it) lets us look up again.
   */
  static async detail(subjectId: string, detailPath?: string) {
    const data = await this.raw(`/detail?subjectId=${encodeURIComponent(subjectId)}`);
    if (data != null) return data;
    const card =
      (await recallHighRisk(subjectId)) ??
      (detailPath ? await this.recoverHighRisk(detailPath, subjectId) : null);
    return card ? this.cardDetail(card) : null;
  }

  // ─── High-risk titles: a detail without /detail ────────────────────────────

  /** One page of raw search cards, high-risk ones included; null on failure. */
  private static async cards(keyword: string, page = 1, subjectType = 0) {
    const parsed = searchSchema.safeParse(
      await this.api("/subject/search", {
        method: "POST",
        body: { keyword, page, perPage: 24, subjectType },
        highRisk: true,
      }),
    );
    if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data) return null;
    return parsed.data.data;
  }

  /**
   * Finds a high-risk title's card when nothing remembered it (a saved title
   * flagged later, a restart): its detailPath is its name as a slug plus an
   * id, so a search for the name turns the card up. A dub's slug ends in its
   * language, which search may not match, hence the second, shorter try.
   */
  private static async recoverHighRisk(detailPath: string, subjectId?: string) {
    const words = detailPath
      .replace(/-[A-Za-z0-9]+$/, "")
      .split("-")
      .filter(Boolean);
    for (const count of [words.length, words.length - 1]) {
      if (count < 1) break;
      const page = await this.cards(words.slice(0, count).join(" "));
      const card = page?.items?.find(
        (c) => c.webHighRisk === true && (c.detailPath === detailPath || c.subjectId === subjectId),
      );
      if (card) {
        rememberHighRisk(card);
        return card;
      }
    }
    return null;
  }

  /** The resolutions of one episode's streams; [] when it doesn't exist, null when unknown. */
  private static async episodeResolutions(card: MovieBoxCard, se: number, ep: number) {
    const query = `subjectId=${card.subjectId}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(card.detailPath)}`;
    const parsed = playSchema.safeParse(
      await this.api(`/subject/play?${query}`, {
        referer: `${moviebox}/movies/${card.detailPath}`,
      }).catch(() => null),
    );
    if (!parsed.success || parsed.data.code !== 0) return null;
    return (parsed.data.data?.streams ?? []).map((s) => Number(s.resolutions) || 0);
  }

  /**
   * A high-risk show's seasons, found by asking /subject/play which episodes
   * exist: seasons are walked from 1 until one has no first episode, and each
   * season's last episode is found by doubling then halving (about 2·log2(n)
   * calls). It assumes episodes are numbered 1..n without gaps, which /detail
   * would have told us and nothing else does.
   */
  private static probeSeasons(card: MovieBoxCard): Promise<ProbedSeason[]> {
    const key = card.subjectId;
    const held = probed.get(key);
    if (held && held.expiresAt > Date.now()) return Promise.resolve(held.seasons);
    const running = probing.get(key);
    if (running) return running;

    const run = (async () => {
      const cached = await Cache.get(`moviebox:highrisk-seasons:${key}`);
      if (cached) {
        try {
          const seasons = JSON.parse(cached) as ProbedSeason[];
          probed.set(key, { seasons, expiresAt: Date.now() + PROBE_TTL * 1000 });
          return seasons;
        } catch {
          // probe afresh
        }
      }

      let certain = true;
      let resolutions: { resolution: number }[] = [];
      const has = async (se: number, ep: number) => {
        const found = await this.episodeResolutions(card, se, ep);
        if (found === null) certain = false;
        if (found?.length && resolutions.length === 0) {
          resolutions = [...new Set(found)].filter(Boolean).map((resolution) => ({ resolution }));
        }
        return (found?.length ?? 0) > 0;
      };

      const numbers: number[] = [];
      for (let se = 1; se <= PROBE_MAX_SEASONS && (await has(se, 1)); se++) numbers.push(se);

      const seasons = await Promise.all(
        numbers.map(async (se) => {
          let lo = 1; // exists
          let hi = 2; // first one not known to exist
          while (hi <= PROBE_MAX_EPISODES && (await has(se, hi))) {
            lo = hi;
            hi *= 2;
          }
          while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (await has(se, mid)) lo = mid;
            else hi = mid;
          }
          return { se, maxEp: lo, allEp: "", resolutions };
        }),
      );

      // A probe cut short by a timeout may have undercounted: use it for this
      // answer, but ask again next time rather than keep it.
      if (certain) {
        probed.set(key, { seasons, expiresAt: Date.now() + PROBE_TTL * 1000 });
        void Cache.set(`moviebox:highrisk-seasons:${key}`, JSON.stringify(seasons), PROBE_TTL);
      } else {
        Logger.warn(`moviebox: season probe of ${card.detailPath} was incomplete`);
      }
      return seasons;
    })().finally(() => probing.delete(key));

    probing.set(key, run);
    return run;
  }

  /** A detail payload in /detail's shape, built from a high-risk title's card. */
  private static async cardDetail(card: MovieBoxCard) {
    if (card.subjectType !== 2) {
      return { subject: card, stars: [], resource: { seasons: [MOVIE_SEASON] } };
    }
    return {
      // Search titles a show "Name S1-S3"; /detail gives the bare name.
      subject: { ...card, title: card.title.replace(SEASON_RANGE, "").trim() },
      stars: [],
      resource: { seasons: await this.probeSeasons(card) },
    };
  }

  /** Search-as-you-type words (`items`). */
  static suggest(keyword: string, perPage = 12) {
    return this.raw("/subject/search-suggest", {
      method: "POST",
      body: { keyword, perPage },
    });
  }

  static async search(query: string, page = 1, type: MovieBoxType | "all" = "all") {
    const subjectType = type === "movie" ? 1 : type === "tv" ? 2 : 0;
    const data = await this.cards(query, page, subjectType);
    if (!data) {
      Logger.warn(`moviebox: search "${query}" returned an unexpected shape`);
      return { page, hasNextPage: false, results: [] as MovieBoxItem[] };
    }
    // High-risk titles have no /detail: their cards are remembered to build one.
    const cards = data.items ?? [];
    for (const card of cards) if (card.webHighRisk === true) rememberHighRisk(card);
    const results = cleanResults(cards.map(toItem).filter((i): i is MovieBoxItem => i !== null));
    return { page, hasNextPage: data.pager.hasMore, results };
  }

  /**
   * What people are searching for right now (the site's "everyone is
   * searching" list), each term with its top search result so clients can
   * show a poster. Terms with no result are dropped.
   */
  static async topSearches() {
    const raw = (await this.raw("/subject/everyone-search")) as {
      everyoneSearch?: { title?: string }[];
    } | null;
    const terms = (raw?.everyoneSearch ?? [])
      .map((e) => (e?.title ?? "").trim())
      .filter((t) => t.length > 0);
    const found = await Promise.all(
      terms.map(async (keyword) => {
        const { results } = await this.search(keyword, 1, "all");
        return results.length ? { keyword, item: results[0] } : null;
      }),
    );
    return { items: found.filter((f) => f !== null) };
  }

  static async trending(page = 1) {
    // The BFF's trending pages are 0-based.
    const parsed = trendingSchema.safeParse(
      await this.api(`/subject/trending?page=${page - 1}&perPage=24`),
    );
    if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data) {
      Logger.warn("moviebox: trending returned an unexpected shape");
      return { page, hasNextPage: false, results: [] as MovieBoxItem[] };
    }
    const results = cleanResults(
      (parsed.data.data.subjectList ?? []).map(toItem).filter((i): i is MovieBoxItem => i !== null),
    );
    return { page, hasNextPage: parsed.data.data.pager?.hasMore ?? false, results };
  }

  static async info(id: string): Promise<MovieBoxInfo | null> {
    const parsed = detailSchema.safeParse(
      await this.api(`/detail?detailPath=${encodeURIComponent(id)}`),
    );
    let detail = parsed.success && parsed.data.code === 0 ? parsed.data.data : null;
    if (!detail) {
      const card = (await recallHighRisk(id)) ?? (await this.recoverHighRisk(id));
      if (!card) return null;
      detail = await this.cardDetail(card);
    }

    const { subject, stars, resource } = detail;
    const item = toItem(subject);
    if (!item) return null;

    const seasons = (resource?.seasons ?? []).map((s) => {
      const listed = splitList(s.allEp).map(Number).filter(Number.isFinite);
      const episodes =
        item.type === "movie"
          ? []
          : listed.length > 0
            ? listed
            : Array.from({ length: s.maxEp }, (_, i) => i + 1);
      return {
        season: s.se,
        episodes,
        resolutions: (s.resolutions ?? []).map((r) => r.resolution),
      };
    });

    return {
      ...item,
      description: subject.description || undefined,
      duration: subject.duration || undefined,
      subtitleLanguages: splitList(subject.subtitles),
      dubs: (subject.dubs ?? []).map((d) => ({
        id: d.detailPath,
        subjectId: d.subjectId,
        language: d.lanName,
        langCode: d.lanCode,
        original: d.original ?? false,
        kind: d.type === 1 ? ("hardsub" as const) : ("audio" as const),
      })),
      cast: (stars ?? []).map((s) => ({
        name: s.name,
        character: s.character || undefined,
        image: s.avatarUrl || undefined,
      })),
      seasons,
    };
  }

  /**
   * The language version of `info` to play for `audio` (a langCode such as
   * "hi", or a dub's id). A dubbed track wins over a hardsub one of the same
   * language. Without `audio` it is the title itself. Null when nothing matches.
   */
  static pickDub(info: MovieBoxInfo, audio?: string): MovieBoxDub | null {
    if (!audio) return info.dubs.find((d) => d.subjectId === info.subjectId) ?? null;
    const code = audio.toLowerCase();
    return (
      info.dubs.find((d) => d.id === audio) ??
      info.dubs.find((d) => d.langCode.toLowerCase() === code && d.kind === "audio") ??
      info.dubs.find((d) => d.langCode.toLowerCase() === code) ??
      null
    );
  }

  /**
   * One language version's MP4 streams and the subtitles filed with them.
   * Null when the version has nothing to play.
   */
  private static async play(
    target: { id: string; subjectId: string },
    se: number,
    ep: number,
    withSubtitles = true,
  ) {
    const { id, subjectId } = target;
    // The play endpoint answers an empty stream list unless the Referer is this
    // title's page on the moviebox site.
    const referer = `${moviebox}/movies/${id}`;
    const query = `subjectId=${subjectId}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(id)}`;

    const parsed = playSchema.safeParse(await this.api(`/subject/play?${query}`, { referer }));
    if (!parsed.success || parsed.data.code !== 0) {
      Logger.warn(`moviebox: play ${id} S${se}E${ep} returned an unexpected shape`);
      return null;
    }
    let streams = parsed.data.data?.streams ?? [];
    // Upstream hands non-browser clients a 23s placeholder (macdn.aoneroom.com)
    // in place of the real stream (bcdnxw.hakunaymatata.com). When the top
    // stream is that placeholder — or the list is empty — resolve the real
    // signed URL with the headless browser (see scraper/resolve.ts); on failure
    // we fall through to whatever upstream gave.
    if (streams.length === 0 || !streams[0]?.url?.includes("hakunaymatata")) {
      const resolved = await resolveStreams(id, subjectId, se, ep);
      if (resolved && resolved.length > 0) streams = resolved as unknown as typeof streams;
    }
    if (streams.length === 0) return null;

    const sources = streams
      .map((s) => ({
        url: proxifySource(s.url, CDN_HEADERS),
        type: "mp4" as const,
        quality: Number(s.resolutions) || 0,
        sizeBytes: s.size ? Number(s.size) : undefined,
        codec: s.codecName || undefined,
      }))
      .sort((a, b) => b.quality - a.quality);
    const durations = streams.map((s) => s.duration ?? 0);

    const first = streams[0];
    const subtitles = withSubtitles ? await this.subtitles(target, first, referer) : [];
    return { sources, subtitles, durations, first };
  }

  /** Captions are keyed to a stream but shared across its resolutions. */
  private static async subtitles(
    { id, subjectId }: { id: string; subjectId: string },
    stream: { id: string; format: string },
    referer = `${moviebox}/movies/${id}`,
  ): Promise<MovieBoxSubtitle[]> {
    const captions = captionSchema.safeParse(
      await this.api(
        `/subject/caption?format=${stream.format}&id=${stream.id}&subjectId=${subjectId}&detailPath=${encodeURIComponent(id)}`,
        { referer },
      ),
    );
    if (!captions.success || captions.data.code !== 0) return [];
    return (captions.data.data?.captions ?? []).map((c) => ({
      label: c.lanName,
      langCode: c.lan,
      url: proxifyFetch(c.url, CDN_HEADERS),
      format: "srt" as const,
    }));
  }

  /**
   * Stream sources for a movie (season/episode 0) or one TV episode, in the
   * language version `dub` (default: the title itself). Every dub is its own
   * subject upstream, so switching audio means playing a different subject.
   *
   * Dubs often carry fewer subtitles than the original (The Love Hypothesis's
   * French dub has only French), so when a dub is the same cut as the original
   * the original's extra languages are added, marked `fromOriginal`.
   *
   * The returned MP4 URLs are signed and short-lived; they are proxied so the
   * CDN sees the moviebox Referer it insists on.
   */
  static async watch(
    info: Pick<MovieBoxInfo, "id" | "subjectId" | "type" | "dubs">,
    season = 0,
    episode = 0,
    dub?: MovieBoxDub | null,
  ): Promise<MovieBoxStream | null> {
    const se = info.type === "movie" ? 0 : season;
    const ep = info.type === "movie" ? 0 : episode;
    const target = dub ?? info;
    const original = info.dubs.find((d) => d.original);
    const borrowFrom = dub && original && original.subjectId !== dub.subjectId ? original : null;

    const [own, orig] = await Promise.all([
      this.play(target, se, ep),
      borrowFrom ? this.play(borrowFrom, se, ep, false) : null,
    ]);
    if (!own) return null;

    let subtitles = own.subtitles;
    if (borrowFrom && orig && sameCut(own.durations, orig.durations)) {
      subtitles = mergeSubtitles(subtitles, await this.subtitles(borrowFrom, orig.first));
    }

    return {
      sources: own.sources,
      subtitles,
      headers: CDN_HEADERS,
      audio: dub ?? undefined,
      audioTracks: info.dubs,
    };
  }
}
