import { Elysia, t } from "elysia";
import { Cache } from "../../../core/cache.js";
import { HDPlay4u } from "./hdplay4u.js";
import type { HDPlayInfo } from "./types.js";

const prefix = "/movie-tv/hdplay4u";

// Playlist URLs are signed by the CDN and expire, so streams get a short TTL
// (the resolver itself also caches the raw m3u8 until its own expiry).
// Catalogue data is stable and cached hard.
const STREAM_TTL = 300;
const INFO_TTL = 21600;

const readType = (value: unknown) => (value === "movie" || value === "tv" ? value : "all");

const getInfo = async (id: string): Promise<HDPlayInfo | null> => {
  const key = `hdplay4u:info:${id}`;
  const cached = await Cache.get(key);
  if (cached) return JSON.parse(cached);
  const info = await HDPlay4u.info(id);
  if (info) Cache.set(key, JSON.stringify(info), INFO_TTL);
  return info;
};

export const hdplay4uRoutes = new Elysia({ prefix: "/hdplay4u" })
  .get("/", () => ({
    name: "hdplay4u",
    description: "HDPlay4u (hdplay4u.net) — movies & TV with HLS sources",
    endpoints: [
      prefix + "/search/{query}?page=1&type=all|movie|tv",
      prefix + "/browse?type=&genre=&industry=&lang=&tag=&page=1",
      prefix + "/info/{id}                        → id is an IMDb id (ttNNNNNNN)",
      prefix + "/watch/{id}                        → movie",
      prefix + "/watch/{id}?season=1&episode=1     → tv episode",
    ],
  }))

  // ─── Search ──────────────────────────────────────────────────────────────
  .get(
    "/search/:query",
    async ({ params: { query: term }, query }) => {
      const page = parseInt(query?.page as string) || 1;
      const type = readType(query?.type);
      const key = `hdplay4u:search:${type}:${term}:${page}`;
      const cached = await Cache.get(key);
      if (cached) return JSON.parse(cached);

      const results = await HDPlay4u.search(term, page, type);
      if (results.results.length > 0) Cache.set(key, JSON.stringify(results), 43200);
      return results;
    },
    { params: t.Object({ query: t.String() }) },
  )

  // ─── Browse / filter ───────────────────────────────────────────────────────
  // Same upstream endpoint as search, driven by facets instead of a keyword.
  .get("/browse", async ({ query }) => {
    const page = parseInt(query?.page as string) || 1;
    const type = readType(query?.type);
    const facets = {
      genre: (query?.genre as string | undefined) || undefined,
      industry: (query?.industry as string | undefined) || undefined,
      lang: (query?.lang as string | undefined) || undefined,
      tag: (query?.tag as string | undefined) || undefined,
    };
    const tag = [type, facets.genre, facets.industry, facets.lang, facets.tag]
      .map((f) => f || "all")
      .join(":");
    const key = `hdplay4u:browse:${tag}:${page}`;
    const cached = await Cache.get(key);
    if (cached) return JSON.parse(cached);

    const results = await HDPlay4u.search("", page, type, facets);
    if (results.results.length > 0) Cache.set(key, JSON.stringify(results), 3600);
    return results;
  })

  // ─── Info ──────────────────────────────────────────────────────────────────
  .get(
    "/info/:id",
    async ({ params: { id }, status }) => {
      const info = await getInfo(id);
      return info ?? status(404, { message: "Title not found" });
    },
    { params: t.Object({ id: t.String() }) },
  )

  // ─── Watch ─────────────────────────────────────────────────────────────────
  .get(
    "/watch/:id",
    async ({ params: { id }, query, status }) => {
      const season = parseInt(query?.season as string) || 0;
      const episode = parseInt(query?.episode as string) || 0;

      const info = await getInfo(id);
      if (!info) return status(404, { message: "Title not found" });
      if (info.type === "tv" && (season < 1 || episode < 1)) {
        return status(400, { message: "TV titles need ?season=N&episode=N" });
      }

      const key = `hdplay4u:watch:${id}:${season}:${episode}`;
      const cached = await Cache.get(key);
      if (cached) return JSON.parse(cached);

      const stream = await HDPlay4u.watch(info, season, episode);
      if (!stream) return status(404, { message: "No sources for this title/episode" });
      Cache.set(key, JSON.stringify(stream), STREAM_TTL);
      return stream;
    },
    { params: t.Object({ id: t.String() }) },
  );
