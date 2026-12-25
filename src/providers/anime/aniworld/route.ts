import { Elysia } from "elysia";
import { Cache } from "../../../core/cache.js";
import { Aniworld } from "./aniworld.js";

export const aniworldRoutes = new Elysia({ prefix: "/aniworld" })

  // ─── Search ────────────────────────────────────────────────────────────────
  .get("/search/:query", async ({ params: { query }, query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `aniworld:v1:search:${query}:${page}`;
    const cached = await Cache.get(key);
    if (cached) return JSON.parse(cached);

    const results = await Aniworld.search(query, page);
    if (results?.results?.length) Cache.set(key, JSON.stringify(results), 21600);
    return results;
  })

  // ─── Suggestions ─────────────────────────────────────────────────────────────
  .get("/suggestions/:query", async ({ params: { query } }) => {
    const key = `aniworld:v1:suggestions:${query}`;
    const cached = await Cache.get(key);
    if (cached) return { results: JSON.parse(cached) };

    const results = await Aniworld.suggestions(query);
    if (results?.length) Cache.set(key, JSON.stringify(results), 1800);
    return { results };
  })

  // ─── Browse: Popular ─────────────────────────────────────────────────────────
  .get("/popular", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `aniworld:v1:popular:${page}`;
    const cached = await Cache.get(key);
    if (cached) return JSON.parse(cached);
    const results = await Aniworld.popular(page);
    if (results?.results?.length) Cache.set(key, JSON.stringify(results), 21600);
    return results;
  })

  // ─── Browse: Recently updated episodes ───────────────────────────────────────
  .get("/recent-episodes", async () => {
    const key = `aniworld:v1:recent-episodes`;
    const cached = await Cache.get(key);
    if (cached) return { results: JSON.parse(cached) };
    const results = await Aniworld.recentEpisodes();
    if (results?.length) Cache.set(key, JSON.stringify(results), 600);
    return { results };
  })

  // ─── Browse: By genre ─────────────────────────────────────────────────────────
  .get("/genre/:genre", async ({ params: { genre }, query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `aniworld:v1:genre:${genre}:${page}`;
    const cached = await Cache.get(key);
    if (cached) return JSON.parse(cached);
    const results = await Aniworld.genreSearch(genre, page);
    if (results?.results?.length) Cache.set(key, JSON.stringify(results), 86400);
    return results;
  })

  // ─── Anime Info (+ seasons & episodes) ───────────────────────────────────────
  .get("/info/:id?", async ({ params: { id }, set }) => {
    if (!id) {
      set.status = 400;
      return { message: "id is required" };
    }
    const key = `aniworld:v1:info:${id}`;
    const cached = await Cache.get(key);
    if (cached) return JSON.parse(cached);

    const res = await Aniworld.info(id);
    if (!res) {
      set.status = 404;
      return { message: "Anime not found" };
    }
    // Don't cache a partial listing (a season page failed to load).
    if (res.complete && res.totalEpisodes > 0) Cache.set(key, JSON.stringify(res), 86400);
    return res;
  })

  // ─── Watch / Stream Sources ──────────────────────────────────────────────────
  // `type` selects the audio variant: sub (English subs, default) | dub (German
  // dub) | gersub (German subs). VOE/Vidmoly return a proxied HLS `sources[].file`
  // (+ VOE mp4 `download`); Doodstream/Filemoon return a framable `iframe`.
  .get("/watch/:episodeId", async ({ params: { episodeId }, query: qs, set }) => {
    if (!episodeId) {
      set.status = 400;
      return { message: "episodeId is required" };
    }
    const type = (qs?.type as string) || "sub";
    const key = `aniworld:v1:watch:${episodeId}:${type}`;
    const cached = await Cache.get(key);
    if (cached) return JSON.parse(cached);

    const res = await Aniworld.streams(episodeId, type);
    // Hoster URLs are signed and short-lived (VOE carries e=14400 → 4h); keep the
    // watch TTL well under that, and never cache an empty result.
    if (res?.results?.length) Cache.set(key, JSON.stringify(res), 3600);
    return res;
  })

  // ─── Episode Servers ─────────────────────────────────────────────────────────
  .get("/servers/:episodeId", async ({ params: { episodeId }, query: qs, set }) => {
    if (!episodeId) {
      set.status = 400;
      return { message: "episodeId is required" };
    }
    const type = (qs?.type as string) || "sub";
    const key = `aniworld:v1:servers:${episodeId}:${type}`;
    const cached = await Cache.get(key);
    if (cached) return { servers: JSON.parse(cached) };

    const servers = await Aniworld.fetchEpisodeServers(episodeId, type);
    if (servers?.length) Cache.set(key, JSON.stringify(servers), 3600);
    return { servers };
  });
