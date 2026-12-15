// 18+ filter for /anime/anikoto/* (owner decision, 2026-12-15).
//
// Contract — the same one the Hindi PHP backend already serves:
//   ?adult=1          → unfiltered
//   anything else     → adult titles are dropped from every listing, the
//   (incl. missing)     recommendations inside /info, and /genre/hentai|ecchi
//                       return an empty page.
// /info and /watch are never refused (favourites and history must still open);
// /info always carries a top-level boolean `isAdult` next to `genres`.
//
// "Adult" = any title whose genres include Hentai or Ecchi. List cards carry no
// genres (only /info has them), so the adult set is built by crawling every page
// of /genre/hentai and /genre/ecchi upstream, and topped up whenever an /info
// response shows one of those genres. Titles are matched by slug (`id`) or by
// `aniId` — either one is enough, so an upstream slug change does not leak a
// title back in.
//
// The filter runs at response time on whatever the route returns (fresh or
// cached), so the route caches stay shared and keyed exactly as before.
//
// The set lives in memory, persisted to data/anikoto-adult.json so a restart
// starts warm. It is rebuilt in the background at most every 12h (checked
// hourly), never on a request's critical path. Until the first build completes
// the set is empty and listings pass through unfiltered rather than wait.
// A crawl with any failed page never shrinks the set — it only adds.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Logger } from "../../../core/logger.js";
import { Anikoto } from "./anikoto.js";
import type { AnikotoPagedResult } from "./types.js";

const ADULT_GENRES = ["hentai", "ecchi"] as const;
const ADULT_GENRE_RE = /^\s*(hentai|ecchi)\s*$/i;

const STORE_FILE = path.resolve(process.cwd(), "data", "anikoto-adult.json");
const REFRESH_MS = 12 * 3600_000; // rebuild a complete set after 12h
const RETRY_MS = 3600_000; // after a failed/partial crawl, retry in 1h
const CHECK_MS = 3600_000; // how often the timer looks
const BOOT_DELAY_MS = 45_000; // let the process settle before a boot crawl
const PAGE_GAP_MS = 400; // politeness between upstream pages
const MAX_PAGES = 80; // ecchi is ~24 pages; hard stop against a runaway loop
const SAVE_DEBOUNCE_MS = 5_000;

type Store = {
  builtAt: number;
  lastAttemptAt: number;
  complete: boolean;
  slugs: string[];
  aniIds: string[];
  learnedSlugs: string[];
  learnedAniIds: string[];
};

const EMPTY_PAGE = (): AnikotoPagedResult<any> => ({
  currentPage: 0,
  hasNextPage: false,
  totalPages: 0,
  results: [],
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function normSlug(id: unknown): string {
  if (typeof id !== "string" && typeof id !== "number") return "";
  return String(id).split("$")[0]!.trim().toLowerCase();
}

function normAniId(aniId: unknown): string {
  if (typeof aniId !== "string" && typeof aniId !== "number") return "";
  return String(aniId).trim();
}

function isRecord(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class AnikotoAdult {
  private static slugs = new Set<string>();
  private static aniIds = new Set<string>();
  // Ids confirmed adult by an /info genre list. Kept across rebuilds, so a
  // title the genre pages stop listing is still caught.
  private static learnedSlugs = new Set<string>();
  private static learnedAniIds = new Set<string>();
  private static builtAt = 0;
  private static lastAttemptAt = 0;
  private static complete = false;
  private static crawling = false;
  private static started = false;
  private static saveTimer: ReturnType<typeof setTimeout> | null = null;

  // ─── Contract ──────────────────────────────────────────────────────────────

  /** `adult=1` → unfiltered. Anything else, including missing, → filtered. */
  static unfiltered(qs: Record<string, unknown> | undefined | null): boolean {
    const raw = qs?.adult;
    const v = Array.isArray(raw) ? raw[raw.length - 1] : raw;
    return v !== undefined && v !== null && String(v).trim() === "1";
  }

  static isAdultGenreSlug(genre: string | undefined | null): boolean {
    if (!genre) return false;
    let g = genre;
    try {
      g = decodeURIComponent(genre);
    } catch {
      /* keep raw */
    }
    g = g
      .trim()
      .toLowerCase()
      .replace(/^\/+|\/+$/g, "");
    return (ADULT_GENRES as readonly string[]).includes(g);
  }

  static hasAdultGenre(genres: unknown): boolean {
    return (
      Array.isArray(genres) && genres.some((g) => typeof g === "string" && ADULT_GENRE_RE.test(g))
    );
  }

  static isAdultItem(item: unknown): boolean {
    if (!isRecord(item)) return false;
    const slug = normSlug(item.id);
    if (slug && this.slugs.has(slug)) return true;
    const aniId = normAniId(item.aniId);
    return !!aniId && this.aniIds.has(aniId);
  }

  static get size(): number {
    return this.slugs.size;
  }

  static get ready(): boolean {
    return this.slugs.size > 0;
  }

  static status() {
    return {
      ready: this.ready,
      slugs: this.slugs.size,
      aniIds: this.aniIds.size,
      learned: this.learnedSlugs.size,
      builtAt: this.builtAt ? new Date(this.builtAt).toISOString() : null,
      lastAttemptAt: this.lastAttemptAt ? new Date(this.lastAttemptAt).toISOString() : null,
      complete: this.complete,
      crawling: this.crawling,
    };
  }

  // ─── Response-time filters (never mutate the input) ───────────────────────

  static list<T>(arr: T[] | null | undefined, qs: Record<string, unknown> | undefined): T[] {
    if (!Array.isArray(arr)) return arr as any;
    if (this.unfiltered(qs) || !this.ready) return arr;
    return arr.filter((x) => !this.isAdultItem(x));
  }

  static paged<T extends { results?: any[] }>(res: T, qs: Record<string, unknown> | undefined): T {
    if (!isRecord(res) || !Array.isArray(res.results)) return res;
    if (this.unfiltered(qs) || !this.ready) return res;
    return {
      ...res,
      results: res.results.filter((x: unknown) => !this.isAdultItem(x)),
    };
  }

  /** Empty page for /genre/hentai|ecchi when filtered. */
  static emptyPage(): AnikotoPagedResult<any> {
    return EMPTY_PAGE();
  }

  /**
   * Adds `isAdult` (always) right after `genres`, learns the title when its
   * genres say adult, and filters `recommendations` when the request is
   * filtered. Non-info bodies (404 messages) pass through untouched.
   */
  static info<T>(info: T, qs: Record<string, unknown> | undefined): T {
    const src: unknown = info;
    if (!isRecord(src) || typeof src.id !== "string") return info;
    const byGenre = this.hasAdultGenre(src.genres);
    if (byGenre) this.learn(src.id, src.aniId, true);
    const isAdult = byGenre || this.isAdultItem(src);

    const filterRecs = !this.unfiltered(qs) && Array.isArray(src.recommendations);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(src)) {
      if (k === "isAdult") continue;
      out[k] = k === "recommendations" && filterRecs ? this.list(v as any[], qs) : v;
      if (k === "genres") out.isAdult = isAdult;
    }
    if (!("isAdult" in out)) out.isAdult = isAdult;
    return out as unknown as T;
  }

  /** Unfiltered /genre/hentai|ecchi pages are proof too; absorb them. */
  static absorbAdultPage(res: unknown): void {
    if (!isRecord(res) || !Array.isArray(res.results)) return;
    for (const item of res.results) if (isRecord(item)) this.learn(item.id, item.aniId, false);
  }

  // ─── Set maintenance ───────────────────────────────────────────────────────

  private static learn(id: unknown, aniId: unknown, fromInfo: boolean): void {
    const slug = normSlug(id);
    const ani = normAniId(aniId);
    let changed = false;
    if (slug && !this.slugs.has(slug)) {
      this.slugs.add(slug);
      changed = true;
    }
    if (ani && !this.aniIds.has(ani)) {
      this.aniIds.add(ani);
      changed = true;
    }
    if (fromInfo) {
      if (slug && !this.learnedSlugs.has(slug)) {
        this.learnedSlugs.add(slug);
        changed = true;
      }
      if (ani && !this.learnedAniIds.has(ani)) {
        this.learnedAniIds.add(ani);
        changed = true;
      }
    }
    if (changed) {
      if (fromInfo)
        Logger.info(`[anikoto-adult] learned ${slug || "?"} (aniId ${ani || "-"}) from /info`);
      this.scheduleSave();
    }
  }

  /** Loads the persisted set and starts the background refresh timer. Idempotent. */
  static start(): void {
    if (this.started) return;
    this.started = true;
    if (process.env.NODE_ENV === "test") return;

    void this.load().then(() => {
      const boot = setTimeout(() => void this.maybeRefresh(), BOOT_DELAY_MS);
      (boot as any).unref?.();
      const tick = setInterval(() => void this.maybeRefresh(), CHECK_MS);
      (tick as any).unref?.();
    });
  }

  private static async load(): Promise<void> {
    try {
      const s = JSON.parse(await readFile(STORE_FILE, "utf8")) as Partial<Store>;
      this.slugs = new Set((s.slugs ?? []).map(normSlug).filter(Boolean));
      this.aniIds = new Set((s.aniIds ?? []).map(normAniId).filter(Boolean));
      this.learnedSlugs = new Set((s.learnedSlugs ?? []).map(normSlug).filter(Boolean));
      this.learnedAniIds = new Set((s.learnedAniIds ?? []).map(normAniId).filter(Boolean));
      for (const x of this.learnedSlugs) this.slugs.add(x);
      for (const x of this.learnedAniIds) this.aniIds.add(x);
      this.builtAt = Number(s.builtAt) || 0;
      this.lastAttemptAt = Number(s.lastAttemptAt) || 0;
      this.complete = !!s.complete;
      Logger.info(
        `[anikoto-adult] loaded ${this.slugs.size} slugs / ${this.aniIds.size} aniIds (built ${
          this.builtAt ? new Date(this.builtAt).toISOString() : "never"
        })`,
      );
    } catch (err: any) {
      if (err?.code !== "ENOENT")
        Logger.warn(`[anikoto-adult] could not read ${STORE_FILE}: ${String(err)}`);
    }
  }

  private static scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
    (this.saveTimer as any).unref?.();
  }

  private static async save(): Promise<void> {
    const store: Store = {
      builtAt: this.builtAt,
      lastAttemptAt: this.lastAttemptAt,
      complete: this.complete,
      slugs: [...this.slugs].sort(),
      aniIds: [...this.aniIds].sort(),
      learnedSlugs: [...this.learnedSlugs].sort(),
      learnedAniIds: [...this.learnedAniIds].sort(),
    };
    try {
      await mkdir(path.dirname(STORE_FILE), { recursive: true });
      const tmp = `${STORE_FILE}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(store));
      await rename(tmp, STORE_FILE);
    } catch (err) {
      Logger.warn(`[anikoto-adult] could not write ${STORE_FILE}: ${String(err)}`);
    }
  }

  private static async maybeRefresh(): Promise<void> {
    const now = Date.now();
    const due = !this.complete || now - this.builtAt >= REFRESH_MS;
    if (!due || this.crawling) return;
    if (!this.complete && this.lastAttemptAt && now - this.lastAttemptAt < RETRY_MS) return;
    await this.crawl();
  }

  /** Crawls every page of /genre/hentai and /genre/ecchi upstream. Background only. */
  static async crawl(): Promise<void> {
    if (this.crawling) return;
    this.crawling = true;
    try {
      await this.crawlOnce();
    } finally {
      this.crawling = false;
    }
  }

  private static async crawlOnce(): Promise<void> {
    const started = Date.now();
    const slugs = new Set<string>();
    const aniIds = new Set<string>();
    let ok = true;
    let pages = 0;
    try {
      for (const genre of ADULT_GENRES) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const res = await Anikoto.genreSearch(genre, page);
          pages++;
          if (!res.results.length) {
            // An empty page inside the known range is a failed fetch, not the end.
            ok = false;
            break;
          }
          for (const item of res.results) {
            const s = normSlug(item.id);
            const a = normAniId(item.aniId);
            if (s) slugs.add(s);
            if (a) aniIds.add(a);
          }
          if (!res.hasNextPage) break;
          await sleep(PAGE_GAP_MS);
        }
      }
    } catch (err) {
      ok = false;
      Logger.warn(`[anikoto-adult] crawl error: ${String(err)}`);
    }

    const prevSize = this.slugs.size;
    // Complete crawl: rebuild from scratch (+ /info-confirmed). Partial: only add.
    const nextSlugs = ok ? new Set(slugs) : new Set([...this.slugs, ...slugs]);
    const nextAni = ok ? new Set(aniIds) : new Set([...this.aniIds, ...aniIds]);
    for (const x of this.learnedSlugs) nextSlugs.add(x);
    for (const x of this.learnedAniIds) nextAni.add(x);
    this.slugs = nextSlugs;
    this.aniIds = nextAni;
    this.lastAttemptAt = Date.now();
    if (ok) {
      this.builtAt = this.lastAttemptAt;
      this.complete = true;
    }
    await this.save();
    const msg = `[anikoto-adult] crawl ${ok ? "complete" : "PARTIAL"}: ${pages} pages, ${slugs.size} titles seen, set ${prevSize} -> ${this.slugs.size} slugs / ${this.aniIds.size} aniIds in ${Math.round((Date.now() - started) / 1000)}s`;
    if (ok) Logger.info(msg);
    else Logger.warn(msg);
  }
}
