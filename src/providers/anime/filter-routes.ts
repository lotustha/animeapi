import { Elysia } from "elysia";
import { Cache } from "../../core/cache.js";
import {
  parseSelection,
  selectionKey,
  type FilterOptions,
  type FilterSelection,
} from "./filter.js";

interface Paged {
  results?: unknown[];
}

/**
 * `/filter/options` + `/filter` for one provider. Mount with `.use(...)` inside
 * the provider's prefixed Elysia group.
 *
 * @param cacheNs cache namespace (aliases pass the target's ns to share cache)
 */
export function filterRoutes(
  cacheNs: string,
  options: FilterOptions,
  run: (sel: FilterSelection, page: number) => Promise<Paged>,
) {
  return new Elysia()
    .get("/filter/options", () => options)
    .get("/filter", async ({ query: qs }) => {
      const page = Math.max(1, parseInt(qs?.page as string) || 1);
      const sel = parseSelection(qs as Record<string, unknown>, options);
      const key = `${cacheNs}:filter:${selectionKey(sel)}:${page}`;
      const cached = await Cache.get(key);
      if (cached) return JSON.parse(cached);

      const results = await run(sel, page);
      // Only cache non-empty pages: upstream is flaky and an empty page is
      // often a transient failure, not "no titles".
      if (results?.results && results.results.length > 0) {
        Cache.set(key, JSON.stringify(results), 3600 * 6);
      }
      return results;
    });
}
