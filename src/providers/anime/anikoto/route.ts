import { Elysia } from "elysia";
import { Cache } from "../../../core/cache.js";
import { Anikoto } from "./anikoto.js";
import { AnikotoAdult } from "./adult.js";

// 18+ filter (see ./adult.ts): `?adult=1` = unfiltered, anything else = adult
// titles dropped. Applied at response time to fresh and cached bodies alike, so
// cache keys are unchanged. /info is never refused; it gains `isAdult`.
AnikotoAdult.start();

export const anikotoRoutes = new Elysia({ prefix: "/anikoto" })

  // ─── Search ────────────────────────────────────────────────────────────────
  .get("/search/:query", async ({ params: { query }, query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:search:${query}:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.search(query, page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 43200); // 12 hours
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Spotlight ─────────────────────────────────────────────────────────────
  .get("/spotlight", async ({ query: qs }) => {
    const cachedData = await Cache.get("anikoto:spotlight");
    if (cachedData) return { results: AnikotoAdult.list(JSON.parse(cachedData), qs) };

    const results = await Anikoto.spotlight();
    if (results && results.length > 0) {
      Cache.set("anikoto:spotlight", JSON.stringify(results), 43200);
    }
    return { results: AnikotoAdult.list(results, qs) };
  })

  // ─── Schedule ──────────────────────────────────────────────────────────────
  .get("/schedule/:date", async ({ params: { date }, query: qs }) => {
    const key = `anikoto:schedule:${date}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return { results: AnikotoAdult.list(JSON.parse(cachedData), qs) };

    const results = await Anikoto.schedule(date);
    if (results && results.length > 0) {
      Cache.set(key, JSON.stringify(results), 3600); // 1 hour
    }
    return { results: AnikotoAdult.list(results, qs) };
  })

  // ─── Search Suggestions ────────────────────────────────────────────────────
  .get("/suggestions/:query", async ({ params: { query }, query: qs }) => {
    const key = `anikoto:suggestions:${query}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return { results: AnikotoAdult.list(JSON.parse(cachedData), qs) };

    const results = await Anikoto.suggestions(query);
    if (results && results.length > 0) {
      Cache.set(key, JSON.stringify(results), 43200);
    }
    return { results: AnikotoAdult.list(results, qs) };
  })

  // ─── Recent Episodes (latest updated) ──────────────────────────────────────
  .get("/recent-episodes", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:recent-episodes:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.recentlyUpdated(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 300); // 5 minutes — balances freshness vs upstream latency
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Recently Added (new release) ───────────────────────────────────────────
  .get("/recent-added", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:recent-added:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.recentlyAdded(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 300); // 5 minutes
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Latest Completed (finished airing) ─────────────────────────────────────
  .get("/completed", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:completed:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.latestCompleted(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 43200);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── New Releases ──────────────────────────────────────────────────────────
  .get("/new-releases", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:new-releases:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.newReleases(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 43200);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Most Viewed ───────────────────────────────────────────────────────────
  .get("/most-viewed", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:most-viewed:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.mostViewed(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Movies ────────────────────────────────────────────────────────────────
  .get("/movies", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:movies:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.movies(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 7);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── TV ────────────────────────────────────────────────────────────────────
  .get("/tv", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:tv:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.tv(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 7);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── OVA ───────────────────────────────────────────────────────────────────
  .get("/ova", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:ova:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.ova(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 7);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── ONA ───────────────────────────────────────────────────────────────────
  .get("/ona", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:ona:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.ona(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 7);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Specials ──────────────────────────────────────────────────────────────
  .get("/specials", async ({ query: qs }) => {
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:specials:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.specials(page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 7);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Genre List ────────────────────────────────────────────────────────────
  .get("/genres", async ({ query: qs }) => {
    const key = `anikoto:genres`;
    const hide = (list: string[]) =>
      AnikotoAdult.unfiltered(qs) || !Array.isArray(list)
        ? list
        : list.filter((g) => !AnikotoAdult.isAdultGenreSlug(g));
    const cachedData = await Cache.get(key);
    if (cachedData) return { results: hide(JSON.parse(cachedData)) };

    const results = await Anikoto.genres();
    if (results && results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 30);
    }
    return { results: hide(results) };
  })

  // ─── By Genre ──────────────────────────────────────────────────────────────
  .get("/genre/:genre", async ({ params: { genre }, query: qs }) => {
    if (AnikotoAdult.isAdultGenreSlug(genre) && !AnikotoAdult.unfiltered(qs)) {
      return AnikotoAdult.emptyPage();
    }
    const page = parseInt(qs?.page as string) || 1;
    const key = `anikoto:genre:${genre}:${page}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.paged(JSON.parse(cachedData), qs);

    const results = await Anikoto.genreSearch(genre, page);
    if (results && results.results && results.results.length > 0) {
      Cache.set(key, JSON.stringify(results), 86400 * 3);
      if (AnikotoAdult.isAdultGenreSlug(genre)) AnikotoAdult.absorbAdultPage(results);
    }
    return AnikotoAdult.paged(results, qs);
  })

  // ─── Anime Info ────────────────────────────────────────────────────────────
  .get("/info/:id?", async ({ params: { id }, query: qs, set }) => {
    if (!id) {
      set.status = 400;
      return { message: "id is required" };
    }

    const key = `anikoto:info:${id}`;
    const cachedData = await Cache.get(key);
    if (cachedData) return AnikotoAdult.info(JSON.parse(cachedData), qs);

    // One retry on an upstream failure; if it fails again the answer is 503
    // (retryable, never cached), not 404 -- a token-service hang used to reach
    // the apps as "Anime not found" for titles that exist.
    let res: Awaited<ReturnType<typeof Anikoto.info>>;
    try {
      res = await Anikoto.info(id, { throwOnError: true }).catch(() =>
        Anikoto.info(id, { throwOnError: true }),
      );
    } catch {
      set.status = 503;
      set.headers["Retry-After"] = "5";
      return { message: "Source is busy, try again" };
    }
    if (!res) {
      set.status = 404;
      return { message: "Anime not found" };
    }

    // Airing shows gain episodes, so cache them briefly (30 min) — otherwise the
    // new-episode notifier's cache purge is the only thing keeping /info fresh,
    // and a missed purge would pin a stale episode list for the full 3 days.
    // Finished shows never change, so keep the long 3-day TTL.
    const ttl = res.status === "Currently Airing" ? 1800 : 86400 * 3;
    Cache.set(key, JSON.stringify(res), ttl);
    return AnikotoAdult.info(res, qs);
  })

  // ─── Watch / Stream Sources ────────────────────────────────────────────────
  .get("/watch/:episodeId", async ({ params: { episodeId }, query: qs, set }) => {
    if (!episodeId) {
      set.status = 400;
      return { message: "episodeId is required" };
    }

    const type = qs?.type as "softsub" | "dub" | "hardsub" | undefined;
    return await Anikoto.streams(episodeId, type);
  })

  // ─── Episode Servers ───────────────────────────────────────────────────────
  .get("/servers/:episodeId", async ({ params: { episodeId }, query: qs, set }) => {
    if (!episodeId) {
      set.status = 400;
      return { message: "episodeId is required" };
    }

    const type = qs?.type as "softsub" | "dub" | "hardsub" | undefined;
    return {
      servers: await Anikoto.fetchEpisodeServers(episodeId, type ?? "hardsub"),
    };
  });
