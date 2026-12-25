import { Elysia } from "elysia";
import {
  DMCA_BLOCKED_RESPONSE,
  deepFilterBlocked,
  isBlockedId,
  isBlockedRecord,
  isPlainObject,
} from "../../core/blocklist.js";
import { animekaiRoutes } from "./animekai/route.js";
import { animepaheRoutes } from "./animepahe/route.js";
import { toonstreamRoutes } from "./toonstream/route.js";
import { animesaltRoutes } from "./animesalt/route.js";

import { anigoRoutes } from "./anigo/route.js";
import { hianimeRoutes } from "./hianime/route.js";
import { anizenRoutes } from "./anizen/route.js";
import { anividRoutes } from "./anivid/route.js";
import { anikotoRoutes } from "./anikoto/route.js";
import { animelokRoutes } from "./animelok/route.js";
import { aniwavesRoutes } from "./aniwaves/route.js";
import { aniworldRoutes } from "./aniworld/route.js";

const BLOCKABLE_PARAM_RE = /^(id|slug|anime.?id|episode.?id)$/i;

export const animeRoutes = new Elysia({ prefix: "/anime" })
  // ─── DMCA takedown guard (src/core/blocklist.ts) ─────────────────────────────
  // Registered before the provider plugins so it intercepts every /anime route:
  // direct requests for blocked ids are refused, and blocked titles are stripped
  // from every JSON response — including responses served from cache.
  .onBeforeHandle(({ params, set }) => {
    for (const [key, value] of Object.entries((params ?? {}) as Record<string, unknown>)) {
      if (BLOCKABLE_PARAM_RE.test(key) && typeof value === "string" && isBlockedId(value)) {
        set.status = 451;
        return DMCA_BLOCKED_RESPONSE;
      }
    }
  })
  .onAfterHandle(({ response, set }) => {
    if (Array.isArray(response)) return deepFilterBlocked(response);
    if (isPlainObject(response)) {
      if (isBlockedRecord(response)) {
        set.status = 451;
        return DMCA_BLOCKED_RESPONSE;
      }
      return deepFilterBlocked(response);
    }
  })
  .use(animepaheRoutes)
  .use(animekaiRoutes)
  .use(toonstreamRoutes)
  .use(animesaltRoutes)
  .use(anigoRoutes)
  .use(hianimeRoutes)
  .use(anizenRoutes)
  .use(anividRoutes)
  .use(anikotoRoutes)
  .use(animelokRoutes)
  .use(aniwavesRoutes)
  .use(aniworldRoutes)

  // ─── Overview Endpoint ────────────────────────────────────────────────────────
  .get(
    "/",
    () => ({
      service: "anime",
      description: "Unified anime API — provider-isolated route architecture",
      providers: [
        "animepahe",
        "animekai",
        "toonstream",
        "animesalt",
        "anigo",
        "hianime",
        "anizen",
        "anivid",
        "anikoto",
        "animelok",
        "aniwaves",
        "aniworld",
      ],
      endpoints: {
        animepahe: [
          "GET /anime/animepahe/search/:query         → Search titles",
          "GET /anime/animepahe/latest                → Latest updated titles",
          "GET /anime/animepahe/info/:id              → Full title details",
          "GET /anime/animekai/episodes/:id           → Episode list",
          "GET /anime/animekai/episode/:id/:session   → Stream results",
        ],
        animekai: [
          "GET /anime/animekai/search/:query          → Paginated search",
          "GET /anime/animekai/spotlight              → Spotlight anime",
          "GET /anime/animekai/movies|tv|ova|ona|specials → Browse by type",
          "GET /anime/animekai/genres                 → List all genres",
          "GET /anime/animekai/genre/:genre           → Browse by genre",
          "GET /anime/animekai/info/:id               → Full details + episodes",
          "GET /anime/animekai/watch/:episodeId       → Stream sources (query: type=sub|dub|hardsub)",
          "GET /anime/animekai/servers/:episodeId     → Episode servers (query: type)",
          "GET /anime/animekai/download/:episodeId    → Direct download links + all subtitle languages",
          "    ↳ HD-1 (vivibebe) resolves to real HLS with a qualities[] ladder; the other",
          "      hosts stay iframe-only. Embeds that report their video as gone are dropped.",
          "    ↳ /download returns rows grouped by audio type (sub/dub/hsub), each with per-host",
          "      links and file sizes, plus subtitles in every language the episode has —",
          "      /watch only ever exposes one.",
        ],

        anigo: [
          "GET /anime/anigo/search/:query          → Paginated search",
          "GET /anime/anigo/spotlight              → Spotlight anime",
          "GET /anime/anigo/schedule/:date         → Airing schedule (YYYY-MM-DD)",
          "GET /anime/anigo/suggestions/:query     → Search suggestions",
          "GET /anime/anigo/recent-episodes        → Recently updated episodes",
          "GET /anime/anigo/recent-added           → Recently added series",
          "GET /anime/anigo/completed              → Latest completed series",
          "GET /anime/anigo/new-releases           → New releases",
          "GET /anime/anigo/movies                 → Movies",
          "GET /anime/anigo/tv                     → TV Series",
          "GET /anime/anigo/ova                    → OVAs",
          "GET /anime/anigo/ona                    → ONAs",
          "GET /anime/anigo/specials               → Specials",
          "GET /anime/anigo/genres                 → Available genres",
          "GET /anime/anigo/genre/:genre           → Browse by genre",
          "GET /anime/anigo/info/:id               → Full title details",
          "GET /anime/anigo/watch/:episodeId       → Watch / stream sources",
          "GET /anime/anigo/servers/:episodeId     → Episode servers",
        ],
        toonstream: [
          "GET /anime/toonstream/search/:query?page=      → Paginated search",
          "GET /anime/toonstream/suggestions/:query       → Search suggestions",
          "GET /anime/toonstream/spotlight                → Spotlight titles",
          "GET /anime/toonstream/recent-episodes          → Latest episodes rail",
          "GET /anime/toonstream/movies?page=             → Browse movies",
          "GET /anime/toonstream/tv?page=                 → Browse series",
          "GET /anime/toonstream/genres                   → Available genres (site categories)",
          "GET /anime/toonstream/genre/:genre?page=       → Browse by genre",
          "GET /anime/toonstream/info/:id                 → Full details + episodes",
          "GET /anime/toonstream/watch/:episodeId         → Stream sources (query: type=softsub|dub|hardsub)",
          "GET /anime/toonstream/servers/:episodeId       → Episode servers (query: type)",
          "    ↳ Same node output as /anime/animekai. ids are movie$<slug> / series$<slug>;",
          "      episode ids append $ep=<season>x<episode> (movies use $ep=1).",
          "    ↳ as-cdn21 (Multi Audio), rubystm (Ruby) and vidmoly resolve to direct streams",
          "      (HLS ones carry a qualities[] ladder); the rest (gdmirrorbot, cloudy.upns,",
          "      abyssplayer, blakiteapi, emturbovid) stay iframe-only. Every server is",
          "      multi-audio, so all `type` values return the same servers.",
          "GET /anime/toonstream/m3u8-proxy?url=&headers= → HLS proxy",
          "GET /anime/toonstream/ts-segment?url=&headers= → Segment proxy",
          "GET /anime/toonstream/mp4-proxy?url=&headers=  → MP4 proxy",
          "GET /anime/toonstream/fetch?url=&headers=      → Generic media proxy",
        ],

        animesalt: [
          "GET /anime/animesalt/home                           → Home page (featured + recent)",
          "GET /anime/animesalt/search/:query/:page?           → Search titles",
          "GET /anime/animesalt/category/*[:page]              → Browse categories (recursive types)",
          "GET /anime/animesalt/movies/:page?                  → Browse movies",
          "GET /anime/animesalt/movies/info/:slug              → Movie details",
          "GET /anime/animesalt/movies/sources/:slug           → Movie stream sources",
          "GET /anime/animesalt/series/:page?                  → Browse series",
          "GET /anime/animesalt/series/info/:slug              → Series details + episodes",
          "GET /anime/animesalt/episode/sources/:slug          → Episode stream sources",
          "GET /anime/animesalt/m3u8-proxy?url=&headers=       → HLS playlist proxy",
          "GET /anime/animesalt/ts-segment?url=&headers=       → TS segment proxy",
          "GET /anime/animesalt/mp4-proxy?url=&headers=        → MP4 video proxy",
          "GET /anime/animesalt/fetch?url=&headers=            → Generic media fetch proxy",
        ],

        hianime: [
          "GET /anime/hianime/home                  → Home page (spotlight, trending, latest, most-viewed)",
          "GET /anime/hianime/spotlight             → Spotlight anime",
          "GET /anime/hianime/search/:query?page=N  → Paginated search",
          "GET /anime/hianime/suggestions/:query    → Search suggestions (autocomplete)",
          "GET /anime/hianime/recent-episodes?page= → Recently updated episodes",
          "GET /anime/hianime/recent-added?page=    → Recently added series",
          "GET /anime/hianime/completed?page=       → Latest completed series",
          "GET /anime/hianime/new-releases?page=    → New releases",
          "GET /anime/hianime/movies?page=          → Movies",
          "GET /anime/hianime/tv?page=              → TV Series",
          "GET /anime/hianime/ova?page=             → OVAs",
          "GET /anime/hianime/ona?page=             → ONAs",
          "GET /anime/hianime/specials?page=        → Specials",
          "GET /anime/hianime/genres                → Available genres",
          "GET /anime/hianime/genre/:genre?page=    → Browse by genre",
          "GET /anime/hianime/info/:id              → Full title details + episodes (id = slug, e.g. bleach-1369)",
          "GET /anime/hianime/servers/:episodeId    → Episode embed servers (query: type=sub|dub)",
          "GET /anime/hianime/watch/:episodeId      → m3u8 sources + subtitles + intro/outro skip (query: type=sub|dub)",
        ],

        anizen: [
          "GET /anime/anizen/search/:query          → Paginated search",
          "GET /anime/anizen/spotlight              → Spotlight anime",
          "GET /anime/anizen/schedule/:date         → Airing schedule (YYYY-MM-DD)",
          "GET /anime/anizen/suggestions/:query     → Search suggestions",
          "GET /anime/anizen/recent-episodes        → Recently updated episodes",
          "GET /anime/anizen/recent-added           → Recently added series",
          "GET /anime/anizen/completed              → Latest completed series",
          "GET /anime/anizen/new-releases           → New releases",
          "GET /anime/anizen/movies                 → Movies",
          "GET /anime/anizen/tv                     → TV Series",
          "GET /anime/anizen/ova                    → OVAs",
          "GET /anime/anizen/ona                    → ONAs",
          "GET /anime/anizen/specials               → Specials",
          "GET /anime/anizen/genres                 → Available genres",
          "GET /anime/anizen/genre/:genre           → Browse by genre",
          "GET /anime/anizen/info/:id               → Full title details + episodes (JSON API)",
          "GET /anime/anizen/watch/:episodeId       → Stream sources (query: type=sub|dub|hindi|hsub)",
          "GET /anime/anizen/servers/:episodeId     → Episode servers (query: type)",
          "    ↳ type=sub|dub   → HLS via HD-1 (megaplay); VidCloud-1/VidPlay-1/Vidstream-2 as iframe",
          "    ↳ type=hindi     → HLS via VMoly (proxied); Abyss/Default/Mirror as iframe",
          "    ↳ type=hsub      → HLS via VidPlay-1 (hardsubbed)",
          "    ↳ HLS sources carry `qualities[]` (label/width/height/bandwidth/file) when the",
          "      upstream publishes a ladder — hsub gives 1080p/720p/360p, others a single",
          "      rendition. Each `file` is standalone: playable and downloadable on its own.",
          "    ↳ hindi also carries multiple audio tracks (hi/ta/te/en/ja) inside its playlist,",
          "      and borrows intro/outro skip markers from the dub track (shared timeline).",
          "    ↳ `subtitles[].url` is routed through /proxy/fetch — the upstream VTT CDNs 403",
          "      any request without the player's Referer, which players don't send for sidecar",
          "      tracks. Fetch these URLs as-is; no extra headers needed. sub/hsub carry full",
          "      dialogue, dub/hindi carry signs & songs only.",
        ],

        anivid: [
          "GET /anime/anivid/search/:query          → Paginated search (AniList GraphQL)",
          "GET /anime/anivid/suggestions/:query     → Search suggestions",
          "GET /anime/anivid/spotlight              → Spotlight anime (trending + banner)",
          "GET /anime/anivid/recent-episodes        → Recently aired episodes",
          "GET /anime/anivid/recent-added           → Recently added series",
          "GET /anime/anivid/completed              → Latest completed series",
          "GET /anime/anivid/new-releases           → New releases",
          "GET /anime/anivid/movies                 → Movies",
          "GET /anime/anivid/tv                     → TV Series",
          "GET /anime/anivid/ova                    → OVAs",
          "GET /anime/anivid/ona                    → ONAs",
          "GET /anime/anivid/specials               → Specials",
          "GET /anime/anivid/trending               → Trending anime",
          "GET /anime/anivid/popular                → Most popular",
          "GET /anime/anivid/top-rated              → Highest rated",
          "GET /anime/anivid/seasonal               → Current season",
          "GET /anime/anivid/upcoming               → Not yet released",
          "GET /anime/anivid/schedule/:date         → Airing schedule (YYYY-MM-DD, UTC)",
          "GET /anime/anivid/genres                 → Available genres",
          "GET /anime/anivid/genre/:genre           → Browse by genre",
          "GET /anime/anivid/info/:id               → Full title details + episodes (id = AniList ID)",
          "GET /anime/anivid/watch/:episodeId       → vidnest.fun iframe + m3u8 (query: type=sub|dub)",
          "GET /anime/anivid/servers/:episodeId     → Episode servers (query: type)",
        ],

        anikoto: [
          "GET /anime/anikoto/search/:query          → Paginated search",
          "GET /anime/anikoto/spotlight              → Spotlight anime",
          "GET /anime/anikoto/schedule/:date         → Airing schedule (YYYY-MM-DD)",
          "GET /anime/anikoto/suggestions/:query     → Search suggestions",
          "GET /anime/anikoto/recent-episodes        → Recently updated episodes",
          "GET /anime/anikoto/recent-added           → Recently added series",
          "GET /anime/anikoto/completed              → Latest completed series",
          "GET /anime/anikoto/new-releases           → New releases",
          "GET /anime/anikoto/most-viewed            → Most viewed series",
          "GET /anime/anikoto/movies                 → Movies",
          "GET /anime/anikoto/tv                     → TV Series",
          "GET /anime/anikoto/ova                    → OVAs",
          "GET /anime/anikoto/ona                    → ONAs",
          "GET /anime/anikoto/specials               → Specials",
          "GET /anime/anikoto/genres                 → Available genres",
          "GET /anime/anikoto/genre/:genre           → Browse by genre",
          "GET /anime/anikoto/info/:id               → Full title details + episodes",
          "GET /anime/anikoto/watch/:episodeId       → Decrypted m3u8 sources + Referer header (query: type=softsub|hardsub|dub)",
          "GET /anime/anikoto/servers/:episodeId     → Episode servers (query: type=softsub|hardsub|dub)",
          "    ↳ 18+ filter: every listing (and /info recommendations) drops Hentai/Ecchi titles",
          "      unless ?adult=1; /genre/hentai|ecchi are empty without it. /info always carries",
          "      isAdult and is never refused.",
        ],

        animelok: [
          "GET /anime/animelok/search/:query          → Paginated search (Jikan + AniList GraphQL)",
          "GET /anime/animelok/suggestions/:query     → Search suggestions",
          "GET /anime/animelok/spotlight              → Spotlight anime (trending + banner)",
          "GET /anime/animelok/recent-episodes        → Recently aired episodes",
          "GET /anime/animelok/recent-added           → Recently added series",
          "GET /anime/animelok/completed              → Latest completed series",
          "GET /anime/animelok/new-releases           → New releases",
          "GET /anime/animelok/movies                 → Movies",
          "GET /anime/animelok/tv                     → TV Series",
          "GET /anime/animelok/ova                    → OVAs",
          "GET /anime/animelok/ona                    → ONAs",
          "GET /anime/animelok/specials               → Specials",
          "GET /anime/animelok/trending               → Trending anime",
          "GET /anime/animelok/popular                → Most popular",
          "GET /anime/animelok/top-rated              → Highest rated",
          "GET /anime/animelok/seasonal               → Current season",
          "GET /anime/animelok/upcoming               → Not yet released",
          "GET /anime/animelok/schedule/:date         → Airing schedule (YYYY-MM-DD, UTC)",
          "GET /anime/animelok/genres                 → Available genres",
          "GET /anime/animelok/genre/:genre           → Browse by genre",
          "GET /anime/animelok/info/:id               → Full title details + episodes (id = AniList ID)",
          "GET /anime/animelok/watch/:episodeId       → Multi-audio streams (query: type=sub|dub|hindi|tamil|telugu|malayalam)",
          "GET /anime/animelok/servers/:episodeId     → Episode servers, all audio languages tagged",
          "GET /anime/animelok/player/:episodeId      → Self-hosted hls.js player page (iframe target; query: type)",
        ],

        aniwaves: [
          "GET /anime/aniwaves/search/:query          → Paginated search",
          "GET /anime/aniwaves/suggestions/:query     → Search suggestions",
          "GET /anime/aniwaves/spotlight              → Top anime ranked list (query: period=day|week|month)",
          "GET /anime/aniwaves/recent-episodes        → Recently updated episodes",
          "GET /anime/aniwaves/recent-added           → Recently added",
          "GET /anime/aniwaves/newest                 → Newest",
          "GET /anime/aniwaves/ongoing                → Ongoing",
          "GET /anime/aniwaves/most-popular           → Most popular",
          "GET /anime/aniwaves/top-airing             → Top airing",
          "GET /anime/aniwaves/completed              → Completed series",
          "GET /anime/aniwaves/movies                 → Movies",
          "GET /anime/aniwaves/tv                     → TV series",
          "GET /anime/aniwaves/ova                    → OVAs",
          "GET /anime/aniwaves/ona                    → ONAs",
          "GET /anime/aniwaves/specials               → Specials",
          "GET /anime/aniwaves/music                  → Music videos",
          "GET /anime/aniwaves/genre/:genre           → Browse by genre",
          "GET /anime/aniwaves/info/:id               → Full title details + episodes (id = slug-id)",
          "GET /anime/aniwaves/watch/:episodeId       → Framable embed iframe + intro/outro (query: type=sub|softsub|dub)",
          "GET /anime/aniwaves/servers/:episodeId     → Episode servers (query: type)",
        ],

        aniworld: [
          "GET /anime/aniworld/search/:query?page=    → Search (AniWorld autocomplete)",
          "GET /anime/aniworld/suggestions/:query     → Search suggestions",
          "GET /anime/aniworld/popular?page=          → Popular anime (beliebte-animes)",
          "GET /anime/aniworld/recent-episodes        → Recently updated episodes",
          "GET /anime/aniworld/genre/:genre?page=     → Browse by genre",
          "GET /anime/aniworld/info/:id               → Full details + all seasons & episodes (id = slug)",
          "GET /anime/aniworld/servers/:episodeId     → Episode servers (query: type=sub|dub|gersub)",
          "GET /anime/aniworld/watch/:episodeId       → Stream sources (query: type=sub|dub|gersub)",
          "    ↳ German site. type=sub → Englisch Untertitel (lang-id 2, default),",
          "      type=dub → Deutsch Synchron (lang-id 1), type=gersub → Deutsch Untertitel (lang-id 3).",
          "    ↳ ids are <slug>$ep=<season>x<episode>; staffel-0 (season 0) is films/specials.",
          "    ↳ VOE and Vidmoly resolve to proxied HLS `sources` (+ VOE mp4 `download`);",
          "      Doodstream and Filemoon stay iframe-only (`iframe`). Every source carries its",
          "      hoster Referer in `headers`.",
        ],
      },
    }),
    {
      detail: { tags: ["anime"], summary: "Anime API Overview" },
    },
  );
