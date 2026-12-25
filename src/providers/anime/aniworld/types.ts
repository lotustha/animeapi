import { z } from "zod";

// ─── Search (JSON: GET /api/search/suggest?term=) ──────────────────────────────
// { counts, shows:[{name,url,poster,year}], episodes, people, genres }
export const SuggestShowSchema = z.object({
  name: z.string(),
  url: z.string(),
  poster: z.string().nullish(),
  year: z.union([z.number(), z.string()]).nullish(),
});
export const SuggestResponseSchema = z.object({
  shows: z.array(SuggestShowSchema).nullish(),
  episodes: z.array(z.any()).nullish(),
  counts: z.record(z.string(), z.any()).nullish(),
});
export type SuggestResponse = z.infer<typeof SuggestResponseSchema>;

export interface AniworldSearchItem {
  id: string;
  title: string;
  url: string;
  image?: string;
  year?: number | null;
}

export interface AniworldPagedResult {
  currentPage: number;
  hasNextPage: boolean;
  totalPages: number;
  results: AniworldSearchItem[];
}

export interface AniworldRecentEpisode {
  id: string; // "<slug>$ep=<season>x<episode>"
  animeId: string; // series slug
  title: string;
  number: number;
  season: number;
  url: string;
  image?: string;
}

export interface AniworldEpisode {
  id: string; // "<slug>$ep=<season>x<episode>"
  number: number;
  season: number;
  title: string;
  url: string;
}

export interface AniworldSeason {
  season: number; // 0 = films/specials (staffel-0)
  label: string;
  episodes: number;
}

export interface AniworldInfo {
  id: string;
  title: string;
  image?: string;
  cover?: string | null;
  description?: string;
  genres: string[];
  // Series-wide language availability (there are no per-episode flags on the
  // site): 1 = German dub, 2 = English sub, 3 = German sub.
  languages: number[];
  seasons: AniworldSeason[];
  totalEpisodes: number;
  hasSub: boolean;
  hasDub: boolean;
  // false when a season page failed to load, so the episode list is partial —
  // the route uses this to avoid caching an incomplete result.
  complete: boolean;
  episodes: AniworldEpisode[];
}

// Public `type` → aniworld language-id.
export type AniworldAudio = "sub" | "dub" | "gersub";

export interface AniworldServer {
  name: string;
  provider: string; // VOE | Vidmoly | Doodstream | Filemoon
  // The hoster embed URL (resolved from the site's /r?t= token).
  url: string;
  isDub: boolean;
  audio: AniworldAudio;
  language: string; // human label, e.g. "Englisch · Untertitel"
  languageId: number;
  // Whether this provider reduces to a direct stream (true) or stays iframe-only.
  direct: boolean;
}

export interface AniworldStreamSource {
  name: string;
  provider: string;
  isDub: boolean;
  audio: AniworldAudio;
  language: string;
  // iframe-only players carry `iframe`; direct players carry `sources` whose
  // `file` is the proxied, client-playable URL.
  iframe?: string;
  sources: { file: string; type: "hls" | "mp4" }[];
  subtitles: { url: string; label: string }[];
  download?: string | null;
  // Present only when the source is NOT proxied (tests) — then the client must
  // send these headers itself.
  headers?: Record<string, string>;
}

export interface AniworldStreamResponse {
  isDub: boolean;
  audio: AniworldAudio;
  type: AniworldAudio;
  results: AniworldStreamSource[];
}
