import { z } from "zod";

// HDPlay4u (hdplay4u.net) is a custom, IMDb-id-keyed streaming site. Movies live
// at /watch/<imdbId> and carry `window.__PA_PLAY__.movie`; series live at
// /series/<imdbId> (which 302s to the current episode page) and carry
// `window.__PA_SERIES__`. Search and browse come from /api/search.php as clean
// JSON. The playable stream is never in the HTML — the player decrypts a sealed
// blob client-side and fetches a signed master.m3u8 — so streams are resolved
// with the headless browser (see scraper/resolve.ts).

export type HDPlayType = "movie" | "tv";

// ─── /api/search.php item ────────────────────────────────────────────────────
// Fields vary a little between movies and series, so everything past the id is
// optional and parsed leniently. `media_type` is "movie" or "series"/"tv".
export const searchItemSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  key: z.string().optional(),
  imdb_id: z.string().optional(),
  imdb: z.string().optional(),
  tmdb_id: z.union([z.number(), z.string()]).optional(),
  title: z.string(),
  media_type: z.string().optional(),
  year: z.union([z.string(), z.number()]).optional(),
  overview: z.string().optional(),
  runtime_minutes: z.union([z.number(), z.string()]).nullish(),
  poster_url: z.string().optional(),
  poster_thumb_url: z.string().optional(),
  cover_url: z.string().optional(),
});
export type HDPlaySearchItem = z.infer<typeof searchItemSchema>;

export const searchResponseSchema = z.object({
  ok: z.boolean().optional(),
  items: z.array(searchItemSchema).default([]),
  found: z.number().optional(),
  page: z.number().optional(),
  per_page: z.number().optional(),
  pages: z.number().optional(),
});

// ─── Inline page globals ─────────────────────────────────────────────────────
// A language tag on a stream (an audio track the master manifest carries).
export const languageSchema = z.object({
  code: z.string(),
  name: z.string().optional(),
});

const episodeSchema = z.object({
  number: z.number(),
  title: z.string().optional(),
  runtime: z.number().nullish(),
  overview: z.string().optional(),
  still: z.string().optional(),
});

const seasonSchema = z.object({
  number: z.number(),
  name: z.string().optional(),
  label: z.string().optional(),
  overview: z.string().optional(),
  year: z.union([z.string(), z.number()]).optional(),
  poster: z.string().optional(),
  backdrop: z.string().optional(),
  completed: z.boolean().optional(),
  // Keyed by episode number as a string.
  episodes: z.record(z.string(), episodeSchema).default({}),
});

// window.__PA_SERIES__
export const seriesGlobalSchema = z.object({
  key: z.string().optional(),
  imdb_id: z.string().optional(),
  id: z.union([z.number(), z.string()]).optional(),
  tmdb_id: z.union([z.number(), z.string()]).optional(),
  title: z.string(),
  overview: z.string().optional(),
  poster: z.string().optional(),
  backdrop: z.string().optional(),
  year: z.union([z.string(), z.number()]).optional(),
  // Keyed by season number as a string.
  seasons: z.record(z.string(), seasonSchema).default({}),
});

const movieStreamSchema = z.object({
  languages: z.array(languageSchema).default([]),
});

// window.__PA_PLAY__ on a movie page
export const movieGlobalSchema = z.object({
  movie: z.object({
    id: z.union([z.number(), z.string()]).optional(),
    title: z.string(),
    overview: z.string().optional(),
    release_date: z.string().nullish(),
    runtime_minutes: z.number().nullish(),
    poster_url: z.string().optional(),
    cover_url: z.string().optional(),
    imdb_id: z.string().optional(),
    tmdb_id: z.union([z.number(), z.string()]).optional(),
  }),
  streams: z.array(movieStreamSchema).default([]),
});

// ─── Normalized output ───────────────────────────────────────────────────────
export interface HDPlayItem {
  id: string; // imdb id — the id every route is keyed by
  title: string;
  type: HDPlayType;
  poster?: string;
  backdrop?: string;
  year?: string;
  tmdbId?: number;
  imdbId: string;
  overview?: string;
}

export interface HDPlayEpisode {
  episode: number;
  title?: string;
  runtime?: number;
  overview?: string;
  still?: string;
}

export interface HDPlaySeason {
  season: number;
  title?: string;
  episodes: HDPlayEpisode[];
}

export interface HDPlayInfo extends HDPlayItem {
  duration?: number; // movie runtime in minutes
  languages: { code: string; name?: string }[];
  seasons: HDPlaySeason[]; // [] for movies
}

export interface HDPlaySubtitle {
  label: string;
  langCode: string;
  url: string;
  format: "vtt";
}

export interface HDPlayStream {
  sources: { url: string; type: "hls"; quality: number }[];
  subtitles: HDPlaySubtitle[];
  headers: Record<string, string>;
  audioTracks: { code: string; name?: string }[];
}
