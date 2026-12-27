import type { MovieBoxFilter } from "./types.js";

// Regional home: themoviebox.xyz's own /home is an Africa-market feed
// (Nollywood, Bet+, …) for every caller — the upstream ignores both our
// timezone header and the caller IP. So a region-appropriate home is built
// here by placing a region's own rows above the upstream rows, keyed on a hint
// the app sends (its device timezone offset, or an explicit region/country).

export type RegionGroup = "south-asia" | "east-asia" | "southeast-asia" | "africa" | "global";

const GROUPS: readonly RegionGroup[] = [
  "south-asia",
  "east-asia",
  "southeast-asia",
  "africa",
  "global",
];

/** One extra home row: either a browse filter or a ranking-list id. */
export type HomeRow = { title: string } & (
  | { filter: MovieBoxFilter; rankingId?: never }
  | { rankingId: string; filter?: never }
);

// Rows added to the top of /home per region, in order. Each filter uses the
// same browse facets the site's own "Categories" tiles open; country values
// are the free-text ones the upstream matches ("Korea", not "South Korea").
const REGION_ROWS: Record<RegionGroup, HomeRow[]> = {
  "south-asia": [
    { title: "Bollywood", filter: { type: "movie", country: "India", sort: "Latest" } },
    // "Hindi dub" keeps these rows Hindi; plain country=India mixes in Bengali,
    // Tamil and others. It also pulls in Hindi-dubbed South Indian titles.
    { title: "Hindi Movies", filter: { type: "movie", country: "India", classify: "Hindi dub", sort: "Latest" } }, // prettier-ignore
    { title: "Hindi Series", filter: { type: "tv", country: "India", classify: "Hindi dub", sort: "Latest" } }, // prettier-ignore
  ],
  "east-asia": [
    { title: "K-Drama", filter: { type: "tv", country: "Korea", sort: "Latest" } },
    { title: "Korean Movies", filter: { type: "movie", country: "Korea", sort: "Latest" } },
    { title: "C-Drama", filter: { type: "tv", country: "China", sort: "Latest" } },
  ],
  "southeast-asia": [
    { title: "Thai Movies", filter: { type: "movie", country: "Thailand", sort: "Latest" } },
    { title: "Thai Series", filter: { type: "tv", country: "Thailand", sort: "Latest" } },
  ],
  // The upstream /home is already Africa-centric, so nothing is added.
  africa: [],
  // Unknown caller: the long-standing behaviour — one Bollywood row on top.
  global: [{ title: "Bollywood", filter: { type: "movie", country: "India", sort: "Latest" } }],
};

// The country whose titles a group leads with, used to float matching banner
// (hero) items to the front. Lower-cased; matched against subject.countryName.
const GROUP_COUNTRIES: Record<RegionGroup, string[]> = {
  "south-asia": ["india", "nepal", "pakistan", "bangladesh", "sri lanka"],
  "east-asia": ["korea", "south korea", "china", "japan", "taiwan", "hong kong"],
  "southeast-asia": ["thailand", "vietnam", "indonesia", "philippines", "malaysia", "singapore"],
  africa: ["nigeria", "ghana", "kenya", "south africa"],
  global: [],
};

const COUNTRY_GROUP: Record<string, RegionGroup> = {
  nepal: "south-asia",
  india: "south-asia",
  pakistan: "south-asia",
  bangladesh: "south-asia",
  "sri lanka": "south-asia",
  china: "east-asia",
  japan: "east-asia",
  korea: "east-asia",
  "south korea": "east-asia",
  taiwan: "east-asia",
  "hong kong": "east-asia",
  thailand: "southeast-asia",
  vietnam: "southeast-asia",
  indonesia: "southeast-asia",
  philippines: "southeast-asia",
  malaysia: "southeast-asia",
  singapore: "southeast-asia",
  nigeria: "africa",
  ghana: "africa",
  kenya: "africa",
  "south africa": "africa",
};

// Device timezone offset (minutes east of UTC) → group. Only offsets that sit
// mostly over one region are mapped; anything else falls through to "global".
// 345 (UTC+5:45) is Nepal alone, so it also pins the country for the local row.
const TZ_GROUP: { offset: number; group: RegionGroup; country?: string }[] = [
  { offset: 345, group: "south-asia", country: "Nepal" }, // Nepal
  { offset: 330, group: "south-asia" }, // India, Sri Lanka
  { offset: 300, group: "south-asia" }, // Pakistan
  { offset: 360, group: "south-asia" }, // Bangladesh (and others, acceptable)
  { offset: 540, group: "east-asia" }, // Japan, Korea
  { offset: 480, group: "east-asia" }, // China
  { offset: 420, group: "southeast-asia" }, // Thailand, Vietnam, W. Indonesia
];

export type RegionHint = { region?: string; country?: string; tz?: string };

/** The resolved home region: its group, and the country when one is known. */
export type Region = { group: RegionGroup; country?: string };

const asGroup = (value?: string): RegionGroup | null => {
  const v = (value ?? "").trim().toLowerCase();
  return (GROUPS as readonly string[]).includes(v) ? (v as RegionGroup) : null;
};

/**
 * Resolves a home region from the hint the app sends, in order of trust:
 * an explicit `region` group, then a `country`, then the device `tz` offset.
 * Falls back to "global" (the long-standing, Bollywood-on-top home).
 */
export function resolveRegion(hint: RegionHint): Region {
  const group = asGroup(hint.region);
  if (group) return { group };

  const country = (hint.country ?? "").trim();
  if (country) {
    const g = COUNTRY_GROUP[country.toLowerCase()];
    if (g) return { group: g, country };
  }

  const tz = Number.parseInt(hint.tz ?? "", 10);
  if (Number.isFinite(tz)) {
    const match = TZ_GROUP.find((t) => t.offset === tz);
    if (match) return { group: match.group, country: match.country };
  }

  return { group: "global" };
}

/**
 * The rows to add atop /home for a region. A Nepal caller also gets a "Nepali
 * Movies" row, placed second (the ask is Hindi first, so Bollywood leads and
 * also becomes the hero), since MovieBox carries a Nepali catalogue.
 */
export function rowsForRegion(region: Region): HomeRow[] {
  const base = REGION_ROWS[region.group];
  if (region.group === "south-asia" && (region.country ?? "").toLowerCase() === "nepal") {
    const nepali: HomeRow = {
      title: "Nepali Movies",
      filter: { type: "movie", country: "Nepal", sort: "Latest" },
    };
    return [base[0], nepali, ...base.slice(1)];
  }
  return base;
}

/** Lower-cased country names whose banner (hero) items should float to the front. */
export function regionCountries(region: Region): string[] {
  return GROUP_COUNTRIES[region.group];
}

// The upstream /home is Africa-centric, so for a non-African region its
// Africa-market rows are sunk to the bottom (never dropped) to make room up top.
const AFRICAN_ROW = /nollywood|bet\+|yoruba|nigeri|\bblack\b/i;

/** Whether this region wants the upstream's Africa-market rows pushed to the end. */
export function demoteAfricanRows(region: Region): boolean {
  return region.group !== "africa" && region.group !== "global";
}

/** True when a home row's title marks it as Africa-market content. */
export function isAfricanRow(title: unknown): boolean {
  return typeof title === "string" && AFRICAN_ROW.test(title);
}

/** A short, stable tag for the home cache key: the group, plus Nepal when it matters. */
export function regionCacheTag(region: Region): string {
  const nepal = region.group === "south-asia" && (region.country ?? "").toLowerCase() === "nepal";
  return nepal ? "south-asia:nepal" : region.group;
}
