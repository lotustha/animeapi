// Shared contract for the advanced browse/filter feature used by Mugen Pro.
//
//   GET /anime/:provider/filter/options  -> FilterOptions (what this provider supports)
//   GET /anime/:provider/filter?genre=1,3&type=TV&year=2024&sort=score&page=2
//
// Values are provider-native (the app just echoes what /filter/options gave it)
// and every incoming value is WHITELISTED against the options before it is put
// into an upstream URL / query, so a client can't inject arbitrary params.

export interface FilterOption {
  value: string;
  label: string;
}

export interface FilterSpec {
  key: FilterKey;
  label: string;
  /** Several values may be combined (sent comma-separated). */
  multi: boolean;
  options: FilterOption[];
}

export type FilterKey = "genre" | "type" | "status" | "season" | "year" | "language" | "sort";

export interface FilterOptions {
  filters: FilterSpec[];
}

export type FilterSelection = Partial<Record<FilterKey, string[]>>;

const opts = (pairs: [string, string][]): FilterOption[] =>
  pairs.map(([value, label]) => ({ value, label }));

function yearsDesc(from: number): FilterOption[] {
  const now = new Date().getUTCFullYear() + 1; // include next year's announced titles
  const out: FilterOption[] = [];
  for (let y = now; y >= from; y--) out.push({ value: String(y), label: String(y) });
  return out;
}

/** Parse + whitelist a request's query string against [spec]. */
export function parseSelection(
  qs: Record<string, unknown> | undefined,
  spec: FilterOptions,
): FilterSelection {
  const sel: FilterSelection = {};
  for (const f of spec.filters) {
    const raw = qs?.[f.key];
    if (raw == null || raw === "") continue;
    const allowed = new Set(f.options.map((o) => o.value));
    const values = String(raw)
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v && allowed.has(v));
    if (values.length === 0) continue;
    sel[f.key] = f.multi ? [...new Set(values)].slice(0, 10) : [values[0]];
  }
  return sel;
}

/** Stable cache-key fragment for a selection. */
export function selectionKey(sel: FilterSelection): string {
  return (Object.keys(sel) as FilterKey[])
    .sort()
    .map((k) => `${k}=${[...(sel[k] ?? [])].sort().join(",")}`)
    .join("&");
}

// ─── anikoto (and its animelok alias) ────────────────────────────────────────
// Field names/values verified against the live /filter form (2026-11):
// genre[] (numeric ids), term_type[], status[], season[], year[], language[],
// sort. Adult genres are deliberately not offered (Play Store policy).

export const ANIKOTO_FILTER_OPTIONS: FilterOptions = {
  filters: [
    {
      key: "genre",
      label: "Genre",
      multi: true,
      options: opts([
        ["1", "Action"], ["2", "Adventure"], ["2433", "Avant Garde"],
        ["2357", "Award Winning"], ["538", "Cars"], ["8", "Comedy"],
        ["119", "Demons"], ["62", "Drama"], ["3", "Fantasy"], ["180", "Game"],
        ["2326", "Gourmet"], ["215", "Harem"], ["70", "Historical"],
        ["222", "Horror"], ["74", "Isekai"], ["404", "Josei"], ["46", "Kids"],
        ["203", "Magic"], ["2310", "Mahou Shoujo"], ["114", "Martial Arts"],
        ["123", "Mecha"], ["125", "Military"], ["242", "Music"],
        ["57", "Mystery"], ["162", "Parody"], ["136", "Police"],
        ["73", "Psychological"], ["28", "Romance"], ["163", "Samurai"],
        ["14", "School"], ["12", "Sci-Fi"], ["50", "Seinen"], ["252", "Shoujo"],
        ["15", "Shounen"], ["35", "Slice of Life"], ["124", "Space"],
        ["29", "Sports"], ["16", "Super Power"], ["9", "Supernatural"],
        ["2316", "Suspense"], ["54", "Thriller"], ["58", "Vampire"],
      ]),
    },
    {
      key: "type",
      label: "Type",
      multi: true,
      options: opts([
        ["TV", "TV"], ["Movie", "Movie"], ["OVA", "OVA"], ["ONA", "ONA"],
        ["Special", "Special"], ["TV Special", "TV Special"], ["Music", "Music"],
      ]),
    },
    {
      key: "status",
      label: "Status",
      multi: false,
      options: opts([
        ["currently-airing", "Airing"],
        ["finished-airing", "Finished"],
        ["not-yet-aired", "Upcoming"],
      ]),
    },
    {
      key: "season",
      label: "Season",
      multi: false,
      options: opts([
        ["winter", "Winter"], ["spring", "Spring"], ["summer", "Summer"], ["fall", "Fall"],
      ]),
    },
    { key: "year", label: "Year", multi: false, options: yearsDesc(1980) },
    {
      key: "language",
      label: "Language",
      multi: false,
      options: opts([["sub", "Sub"], ["dub", "Dub"]]),
    },
    {
      key: "sort",
      label: "Sort by",
      multi: false,
      options: opts([
        ["default", "Default"], ["latest-updated", "Recently updated"],
        ["latest-added", "Recently added"], ["score", "Score"],
        ["most-viewed", "Most viewed"], ["release-date", "Release date"],
        ["name-az", "Name A–Z"],
      ]),
    },
  ],
};

const ANIKOTO_PARAM: Record<FilterKey, string> = {
  genre: "genre[]",
  type: "term_type[]",
  status: "status[]",
  season: "season[]",
  year: "year[]",
  language: "language[]",
  sort: "sort",
};

/** Path + query for anikoto's /filter page (relative, for mirror failover). */
export function anikotoFilterPath(sel: FilterSelection, page: number): string {
  const p = new URLSearchParams();
  for (const k of Object.keys(sel) as FilterKey[]) {
    for (const v of sel[k] ?? []) p.append(ANIKOTO_PARAM[k], v);
  }
  p.set("page", String(page > 0 ? page : 1));
  return `/filter?${p.toString()}`;
}

// ─── anivid (AniList GraphQL) ────────────────────────────────────────────────

const ANILIST_GENRES = [
  "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror",
  "Mahou Shoujo", "Mecha", "Music", "Mystery", "Psychological", "Romance",
  "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller",
];

export const ANIVID_FILTER_OPTIONS: FilterOptions = {
  filters: [
    { key: "genre", label: "Genre", multi: true, options: opts(ANILIST_GENRES.map((g) => [g, g])) },
    {
      key: "type",
      label: "Type",
      multi: false, // AniList `format` is a single value
      options: opts([
        ["TV", "TV"], ["MOVIE", "Movie"], ["OVA", "OVA"], ["ONA", "ONA"],
        ["SPECIAL", "Special"], ["TV_SHORT", "TV Short"], ["MUSIC", "Music"],
      ]),
    },
    {
      key: "status",
      label: "Status",
      multi: false,
      options: opts([
        ["RELEASING", "Airing"], ["FINISHED", "Finished"], ["NOT_YET_RELEASED", "Upcoming"],
      ]),
    },
    {
      key: "season",
      label: "Season",
      multi: false,
      options: opts([["WINTER", "Winter"], ["SPRING", "Spring"], ["SUMMER", "Summer"], ["FALL", "Fall"]]),
    },
    { key: "year", label: "Year", multi: false, options: yearsDesc(1970) },
    {
      key: "sort",
      label: "Sort by",
      multi: false,
      options: opts([
        ["POPULARITY_DESC", "Popularity"], ["SCORE_DESC", "Score"],
        ["TRENDING_DESC", "Trending"], ["START_DATE_DESC", "Newest"],
        ["TITLE_ROMAJI", "Name A–Z"],
      ]),
    },
  ],
};

/** AniList BROWSE_QUERY variables for a selection. */
export function anividFilterVariables(sel: FilterSelection): Record<string, unknown> {
  const v: Record<string, unknown> = { sort: [sel.sort?.[0] ?? "POPULARITY_DESC"] };
  if (sel.genre?.length) v.genre_in = sel.genre;
  if (sel.type?.[0]) v.format = sel.type[0];
  if (sel.status?.[0]) v.status_in = [sel.status[0]];
  if (sel.season?.[0]) v.season = sel.season[0];
  if (sel.year?.[0]) v.seasonYear = parseInt(sel.year[0], 10);
  return v;
}
