import { describe, expect, it } from "vitest";
import { MovieBox } from "./moviebox.js";
import { cleanResults, mergeSubtitles, sameCut } from "./scraper/clean.js";
import {
  demoteAfricanRows,
  isAfricanRow,
  regionCacheTag,
  resolveRegion,
  rowsForRegion,
} from "./regions.js";
import type { MovieBoxDub, MovieBoxInfo, MovieBoxItem, MovieBoxSubtitle } from "./types.js";

const item = (over: Partial<MovieBoxItem>): MovieBoxItem => ({
  id: "x",
  subjectId: "0",
  title: "x",
  type: "tv",
  genres: [],
  ...over,
});

describe("cleanResults", () => {
  // The shape search returns for "squid game": one card per season, then the
  // English dub as its own show, then an unrelated movie of the same name.
  const page = [
    item({ subjectId: "1", title: "Squid Game S3", id: "squid-game-4CyZm1LfdG3" }),
    item({ subjectId: "1", title: "Squid Game S2", id: "squid-game-4CyZm1LfdG3" }),
    item({ subjectId: "1", title: "Squid Game S1", id: "squid-game-4CyZm1LfdG3" }),
    item({ subjectId: "2", title: "Squid Game [English] S3", id: "squid-game-english-GHjy8KnzyU" }),
    item({ subjectId: "2", title: "Squid Game [English] S1", id: "squid-game-english-GHjy8KnzyU" }),
    item({ subjectId: "3", title: "SQUID GAME", type: "movie", id: "squid-game-6Z3QVm79tA4" }),
  ];

  it("keeps one card per subject, without the season suffix", () => {
    const out = cleanResults(page);
    expect(out.map((i) => [i.subjectId, i.title])).toEqual([
      ["1", "Squid Game"],
      ["3", "SQUID GAME"],
    ]);
  });

  it("keeps a dub whose original is not on the page", () => {
    const out = cleanResults(page.slice(3));
    expect(out.map((i) => i.title)).toEqual(["Squid Game [English]", "SQUID GAME"]);
  });

  it("leaves movie titles alone", () => {
    const movie = item({ subjectId: "9", title: "Rocky S2", type: "movie" });
    expect(cleanResults([movie])[0].title).toBe("Rocky S2");
  });
});

describe("sameCut", () => {
  it("matches runtimes within a second", () => {
    expect(sameCut([6724, 6724], [6724])).toBe(true);
    expect(sameCut([11554, 11558], [11557])).toBe(true);
  });

  it("rejects a different cut, and unknown runtimes", () => {
    expect(sameCut([3655], [3582])).toBe(false);
    expect(sameCut([0], [0])).toBe(false);
  });
});

describe("mergeSubtitles", () => {
  const sub = (langCode: string): MovieBoxSubtitle => ({
    label: langCode,
    langCode,
    url: `https://sub/${langCode}.srt`,
    format: "srt",
  });

  it("adds only the languages the dub lacks, marked fromOriginal", () => {
    const out = mergeSubtitles([sub("fr")], [sub("en"), sub("fr"), sub("ar")]);
    expect(out.map((s) => [s.langCode, s.fromOriginal ?? false])).toEqual([
      ["fr", false],
      ["en", true],
      ["ar", true],
    ]);
  });
});

describe("resolveRegion", () => {
  it("maps the Nepal timezone offset (UTC+5:45) to South Asia, with the country", () => {
    expect(resolveRegion({ tz: "345" })).toEqual({ group: "south-asia", country: "Nepal" });
  });

  it("maps India/Pakistan/Bangladesh offsets to South Asia without a country", () => {
    for (const tz of ["330", "300", "360"]) {
      expect(resolveRegion({ tz })).toEqual({ group: "south-asia" });
    }
  });

  it("maps East and Southeast Asian offsets", () => {
    expect(resolveRegion({ tz: "540" }).group).toBe("east-asia");
    expect(resolveRegion({ tz: "420" }).group).toBe("southeast-asia");
  });

  it("falls back to the global default for an unmapped or missing offset", () => {
    expect(resolveRegion({}).group).toBe("global");
    expect(resolveRegion({ tz: "0" }).group).toBe("global");
    expect(resolveRegion({ tz: "-480" }).group).toBe("global");
  });

  it("trusts an explicit region over a country or timezone", () => {
    expect(resolveRegion({ region: "east-asia", country: "Nepal", tz: "345" }).group).toBe(
      "east-asia",
    );
  });

  it("resolves a country name when no region is given", () => {
    expect(resolveRegion({ country: "China" }).group).toBe("east-asia");
    expect(resolveRegion({ country: "Nigeria" }).group).toBe("africa");
  });
});

describe("rowsForRegion / regionCacheTag", () => {
  it("gives different first rows per region", () => {
    const south = rowsForRegion({ group: "south-asia" });
    const east = rowsForRegion({ group: "east-asia" });
    expect(south[0].title).toBe("Bollywood");
    expect(east[0].title).toBe("K-Drama");
    expect(south[0].title).not.toBe(east[0].title);
  });

  it("leads a Nepal caller with Bollywood, then a Nepali row", () => {
    const rows = rowsForRegion({ group: "south-asia", country: "Nepal" });
    expect(rows[0].title).toBe("Bollywood");
    expect(rows[1].title).toBe("Nepali Movies");
  });

  it("adds no rows for Africa (the upstream home is already African)", () => {
    expect(rowsForRegion({ group: "africa" })).toHaveLength(0);
  });

  it("keeps the Bollywood-on-top default for unknown callers", () => {
    expect(rowsForRegion({ group: "global" })[0].title).toBe("Bollywood");
  });

  it("keys the cache per region, with Nepal distinct inside South Asia", () => {
    expect(regionCacheTag({ group: "south-asia" })).toBe("south-asia");
    expect(regionCacheTag({ group: "south-asia", country: "Nepal" })).toBe("south-asia:nepal");
    expect(regionCacheTag({ group: "east-asia" })).toBe("east-asia");
  });

  it("demotes Africa-market rows everywhere except Africa and the global default", () => {
    expect(demoteAfricanRows({ group: "south-asia" })).toBe(true);
    expect(demoteAfricanRows({ group: "east-asia" })).toBe(true);
    expect(demoteAfricanRows({ group: "africa" })).toBe(false);
    expect(demoteAfricanRows({ group: "global" })).toBe(false);
  });

  it("recognises Africa-market row titles without catching Bollywood", () => {
    expect(
      ["Nollywood Movie", "Bet+", "Must-watch Black Shows", "Yoruba"].every(isAfricanRow),
    ).toBe(true);
    expect(["Bollywood", "K-Drama", "Banner_Africa"].some(isAfricanRow)).toBe(false);
  });
});

describe("MovieBox.pickDub", () => {
  const dub = (langCode: string, subjectId: string, over: Partial<MovieBoxDub> = {}) => ({
    id: `title-${subjectId}`,
    subjectId,
    language: langCode,
    langCode,
    original: false,
    kind: "audio" as const,
    ...over,
  });
  const info = {
    id: "title-1",
    subjectId: "1",
    dubs: [
      dub("ko", "1", { original: true }),
      dub("es", "2", { kind: "hardsub" }),
      dub("es", "3"),
      dub("hi", "4"),
    ],
  } as MovieBoxInfo;

  it("defaults to the title's own version", () => {
    expect(MovieBox.pickDub(info)?.subjectId).toBe("1");
  });

  it("picks by langCode, case-insensitively", () => {
    expect(MovieBox.pickDub(info, "HI")?.subjectId).toBe("4");
  });

  it("prefers dubbed audio over a hardsub of the same language", () => {
    expect(MovieBox.pickDub(info, "es")?.subjectId).toBe("3");
  });

  it("picks by dub id", () => {
    expect(MovieBox.pickDub(info, "title-2")?.kind).toBe("hardsub");
  });

  it("returns null for a language the title lacks", () => {
    expect(MovieBox.pickDub(info, "zz")).toBeNull();
  });
});
