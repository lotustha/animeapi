import { readFileSync } from "node:fs";
import { describe, expect, it, test } from "vitest";
import { KNOWN_KEY, decrypt, keyInBundle } from "./crypto.js";
import {
  appKey,
  balanced,
  cleanPoster,
  lastPage,
  localePath,
  parseCards,
  parseInfo,
  parseSources,
  siteLocale,
  type Descriptor,
} from "./parse.js";
import { choose, chooseAll, mightPlay, verdictFor, viaMediaProxy } from "./playback.js";

// Pages and API answers saved from dramatip.net on 2026-11-19, cut down to the
// parts these functions read.
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const descriptor = (name: string) =>
  (JSON.parse(fixture(name)) as { descriptor: Descriptor }).descriptor;
const open = (enc: string) => decrypt(enc, KNOWN_KEY);

describe("locales", () => {
  it("maps ours to the site's, and knows which it lacks", () => {
    expect(siteLocale("en-US")).toBe("en");
    expect(siteLocale("hi-IN")).toBe("hi");
    expect(siteLocale("tl-PH")).toBe("fil");
    expect(siteLocale("zh-TW")).toBeNull();
    expect(siteLocale(undefined)).toBe("en");
  });

  it("English has no path prefix; the others do", () => {
    expect(localePath("en", "/series")).toBe("/series");
    expect(localePath("hi", "/series")).toBe("/hi/series");
  });
});

describe("parseCards", () => {
  it("reads a grid page", () => {
    const cards = parseCards(fixture("cards-grid.html"));
    expect(cards).toHaveLength(4);
    expect(cards[0]).toMatchObject({
      id: "your-loser-husband-is-a-big-shot",
      title: "Your Loser Husband Is A Big Shot",
      totalEpisodes: 50,
    });
    expect(cards[0].poster).toMatch(/^https:\/\/.+\.jpg$/);
  });

  // Every page has a "trending" rail of list links beside the grid. Read with
  // it, every search opened on the same six titles whatever was searched.
  it("reads a search page's results, not the trending rail beside them", () => {
    const html = fixture("cards-search.html");
    expect(html).toContain("the-secret-girl-s-four-beast-players"); // the rail
    const cards = parseCards(html);
    expect(cards).toHaveLength(4);
    for (const c of cards) expect(c.title).toMatch(/billionaire/i);
    expect(cards.map((c) => c.id)).not.toContain(
      "the-secret-girl-s-four-beast-players-31001956291",
    );
  });

  it("is not fooled by the menu's own /series links", () => {
    const html = '<article><a href="/series">Series</a><a href="/series/page/2">2</a></article>';
    expect(parseCards(html)).toEqual([]);
  });

  it("drops the image loader's width from a poster", () => {
    expect(cleanPoster("https://a.b/c.jpg?w=3840")).toBe("https://a.b/c.jpg");
    expect(cleanPoster("https://a.b/c.jpg@w=3840")).toBe("https://a.b/c.jpg");
    expect(cleanPoster("https://a.b/c.jpg?x=1")).toBe("https://a.b/c.jpg?x=1");
  });
});

describe("lastPage", () => {
  it("reads path and query pagination", () => {
    expect(lastPage(fixture("cards-grid.html"))).toBe(250);
    expect(lastPage(fixture("cards-search.html"))).toBe(371);
    expect(lastPage("<a href='/x'>no pages</a>")).toBe(1);
  });
});

describe("parseInfo", () => {
  const info = parseInfo(fixture("info.html"), "flash-marriage-sweet-love-3")!;

  it("reads title and synopsis from the JSON-LD", () => {
    expect(info.title).toBe("Flash Marriage Sweet Love");
    expect(info.description).toMatch(/^To save her late grandmother's bakery/);
  });

  it("reads every episode from the flight payload, in order", () => {
    expect(info.episodes).toHaveLength(35);
    expect(info.episodes.map((e) => e.number)).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
    expect(info.episodes[0].thumbnail).toMatch(/^https:\/\//);
    expect(info.episodes.every((e) => e.isPlayable)).toBe(true);
  });

  it("names the upstream app and carries episode one's descriptor", () => {
    expect(info.sourceName).toBe("ToonShort");
    expect(info.first?.chain?.[0]?.type).toBe("hls");
    expect(mightPlay(info.first?.chain)).toBe(true);
  });

  it("answers null for a page with no title", () => {
    expect(parseInfo("<html><body></body></html>", "x")).toBeNull();
  });
});

describe("parseSources", () => {
  it("reads key, label and count, largest first", () => {
    const sources = parseSources(fixture("sources.html"));
    expect(sources.map((s) => s.key)).toEqual(["shorttv", "dramabox", "goodshort"]);
    expect(sources[1]).toEqual({ key: "dramabox", label: "DramaBox", count: 5977 });
  });

  it("files an app under a plain key", () => {
    expect(appKey("DramaBox")).toBe("dramabox");
    expect(appKey("My Drama-Wave")).toBe("mydramawave");
  });
});

describe("balanced", () => {
  it("is not ended by a brace inside a string", () => {
    const text = 'x{"a":"}{","b":[1,{"c":2}]}y';
    expect(balanced(text, 1)).toBe('{"a":"}{","b":[1,{"c":2}]}');
  });
});

describe("the key", () => {
  it("is found in the player's chunk", () => {
    expect(keyInBundle(fixture("player-chunk.txt"))).toBe(KNOWN_KEY);
    expect(keyInBundle("let x = 1;")).toBeNull();
  });

  it("opens a real blob, and a wrong key throws rather than returning junk", () => {
    const d = descriptor("api-toonshort.json");
    expect(open(d.chain![0].enc!)).toMatch(/^https:\/\/video\.toonshort\.com\/.+\.m3u8$/);
    const wrong = Buffer.alloc(32, 7).toString("base64");
    expect(() => decrypt(d.chain![0].enc!, wrong)).toThrow();
  });
});

describe("choosing a source", () => {
  it("ToonShort: a plain playlist, played directly", () => {
    const picked = choose(descriptor("api-toonshort.json").chain, open);
    expect(picked.ok).toBe(true);
    if (picked.ok === true) expect(picked.play).toMatchObject({ how: "direct", isM3U8: true });
  });

  it("GoodShort: HLS from an extensionless path", () => {
    const picked = choose(descriptor("api-goodshort.json").chain, open);
    if (picked.ok === false) throw new Error("expected a source");
    expect(picked.play.how).toBe("direct");
    expect(picked.play.isM3U8).toBe(true);
    expect(picked.play.url).toMatch(/^https:\/\/goodshort\./);
  });

  // DramaBox lists its signed, content-encrypted MP4 first and a plain HLS
  // mirror second. Taking the first entry returns a file no player can open.
  // A plain mp4 whose host refuses must not be the end of it: every playable
  // entry is offered, in order, and the caller tries the next (2026-11-28).
  it("offers every playable entry in order, not only the first", () => {
    const chain = [
      { type: "mp4", enc: "a" },
      { type: "storyreel", enc: "b" },
      { type: "hls", enc: "c" },
    ];
    const urls: Record<string, string> = {
      a: "https://pl.example/1.mp4",
      b: "https://x/2",
      c: "https://h/3.m3u8",
    };
    const { picks, why } = chooseAll(chain as never, (e) => urls[e]);
    expect(picks.map((p) => p.entry.type)).toEqual(["mp4", "hls"]);
    expect(why).toEqual(["type storyreel"]);
  });

  it("DramaBox: skips the encrypted mp4 for the HLS mirror", () => {
    const picked = choose(descriptor("api-dramabox.json").chain, open);
    if (picked.ok === false) throw new Error("expected a source");
    expect(picked.entry.type).toBe("hls");
    expect(picked.play.url).toMatch(/\.m3u8$/);
    expect(picked.play.url).not.toMatch(/encrypt/);
  });

  it("ShortTV: the gateway url, plus the app's own host as the raw url", () => {
    const picked = choose(descriptor("api-shorttv.json").chain, open);
    if (picked.ok === false) throw new Error("expected a source");
    if (picked.play.how !== "origin-proxy") throw new Error("expected origin-proxy");
    expect(picked.play.url).toMatch(/^https:\/\/cdn\.dramadizilerim\.xyz\/https\/.+\.m3u8/);
    // The raw url is the app's own host, which watch() tries before the gateway.
    expect(picked.play.raw).toMatch(/^https:\/\/(?!cdn\.dramadizilerim\.xyz).+\.m3u8/);
  });

  it("a type nobody has looked at fails closed", () => {
    expect(verdictFor("hls-enc", "https://a.b/c.m3u8").how).toBe("unsupported");
    expect(verdictFor(undefined, "https://a.b/c.m3u8").how).toBe("unsupported");
    expect(verdictFor("hls", "not a url").how).toBe("unsupported");
    expect(mightPlay([{ type: "storyreel", enc: "x" }])).toBe(false);
  });

  it("a chain that will not decrypt says so, entry by entry", () => {
    const wrong = Buffer.alloc(32, 7).toString("base64");
    const picked = choose(descriptor("api-toonshort.json").chain, (e) => decrypt(e, wrong));
    expect(picked.ok).toBe(false);
    if (picked.ok === false)
      expect(picked.why.every((w) => w.includes("undecryptable"))).toBe(true);
  });

  it("addresses a CDN url the way the media proxy expects", () => {
    expect(viaMediaProxy("https://h.example/a/b.m3u8?x=1")).toBe(
      "https://cdn.dramadizilerim.xyz/https/h.example/a/b.m3u8?x=1",
    );
  });
});

// ── delivers.ts ─────────────────────────────────────────────────────────────

import { checkDelivery, routeFor } from "./delivers.js";

const answering =
  (statusFor: (headers: Record<string, string>) => number) =>
  async (_url: string, init: RequestInit) =>
    new Response(null, { status: statusFor((init.headers ?? {}) as Record<string, string>) });

describe("dramatip delivery check", () => {
  const origin = { Origin: "https://dramatip.net", Referer: "https://dramatip.net/" };

  test("a 2xx is a stream, a 4xx is a refusal, the rest is no verdict", async () => {
    expect(
      await checkDelivery(
        "https://h/v.mp4",
        {},
        answering(() => 206),
      ),
    ).toBe("yes");
    expect(
      await checkDelivery(
        "https://h/v.mp4",
        {},
        answering(() => 437),
      ),
    ).toBe("no");
    expect(
      await checkDelivery(
        "https://h/v.mp4",
        {},
        answering(() => 503),
      ),
    ).toBe("unknown");
    expect(
      await checkDelivery("https://h/v.mp4", {}, async () => {
        throw new Error("timeout");
      }),
    ).toBe("unknown");
  });

  test("a host that wants dramatip's Referer goes through the proxy", async () => {
    const route = await routeFor(
      "https://h/v.mp4",
      origin,
      answering((h) => (h.Referer ? 206 : 437)),
    );
    expect(route).toEqual({ via: "proxy", headers: origin });
  });

  test("a host that answers anyone is linked directly", async () => {
    expect(
      await routeFor(
        "https://h/v.mp4",
        origin,
        answering(() => 200),
      ),
    ).toEqual({ via: "direct" });
  });

  test("a host that refuses either way is no source", async () => {
    expect(
      await routeFor(
        "https://h/v.mp4",
        origin,
        answering(() => 403),
      ),
    ).toEqual({ via: "none" });
  });

  test("a slow host is given the benefit of the doubt", async () => {
    expect(
      await routeFor(
        "https://h/v.mp4",
        origin,
        answering(() => 504),
      ),
    ).toEqual({ via: "direct" });
  });
});

// ── dramawave host preference (preferRaw) ─────────────────────────────────────

import { preferRaw } from "./delivers.js";

describe("dramatip dramawave host preference", () => {
  const origin = { Origin: "https://dramatip.net", Referer: "https://dramatip.net/" };
  const raw = "https://app.host/s.m3u8";
  const gw = "https://cdn.dramadizilerim.xyz/https/app.host/s.m3u8";
  // A host whose status depends on which url is asked and whether origin is sent.
  const host =
    (statusFor: (isRaw: boolean, hasOrigin: boolean) => number) =>
    async (url: string, init: RequestInit) => {
      const hasOrigin = Boolean((init.headers as Record<string, string>)?.Referer);
      return new Response(null, { status: statusFor(url === raw, hasOrigin) });
    };

  test("the app's own host, open to anyone, is played directly", async () => {
    const chosen = await preferRaw(
      raw,
      gw,
      origin,
      host((isRaw) => (isRaw ? 200 : 429)),
    );
    expect(chosen).toEqual({ url: raw });
  });

  test("the app's host that wants the origin is played through our proxy", async () => {
    const chosen = await preferRaw(
      raw,
      gw,
      origin,
      host((isRaw, hasOrigin) => (isRaw ? (hasOrigin ? 206 : 403) : 429)),
    );
    expect(chosen).toEqual({ url: raw, sendWith: origin });
  });

  test("the app's host refusing outright falls back to the gateway", async () => {
    const chosen = await preferRaw(
      raw,
      gw,
      origin,
      host((isRaw) => (isRaw ? 403 : 206)),
    );
    expect(chosen).toEqual({ url: gw, sendWith: origin });
  });

  test("the app's host merely down falls back to the gateway", async () => {
    // raw answers 429 (no verdict), so it is not ruled out - but the gateway is tried.
    const chosen = await preferRaw(
      raw,
      gw,
      origin,
      host((isRaw) => (isRaw ? 429 : 206)),
    );
    expect(chosen).toEqual({ url: gw, sendWith: origin });
  });

  test("both hosts refusing outright is no source", async () => {
    expect(
      await preferRaw(
        raw,
        gw,
        origin,
        host(() => 403),
      ),
    ).toBeNull();
  });
});

// ── the playlist's key ──────────────────────────────────────────────────────

import { checkKey } from "./delivers.js";

/** A host made of [pages]: url -> body (string | bytes) or a status number. */
const serving = (pages: Record<string, string | Uint8Array | number>) => {
  const asked: string[] = [];
  const fetchImpl = async (url: string, _init: RequestInit) => {
    asked.push(url);
    const page = pages[url];
    if (page === undefined) return new Response(null, { status: 404 });
    if (typeof page === "number") return new Response("error", { status: page });
    return new Response(page as BodyInit, { status: 200 });
  };
  return { fetchImpl, asked };
};

const KEY16 = new Uint8Array(16).fill(7);
const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/v/720.m3u8\n";
const keyed = (uri: string) =>
  `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="${uri}",IV=0x00\n#EXTINF:5,\nseg0.ts\n`;

describe("dramatip key check", () => {
  test("a playlist with no key needs none", async () => {
    const { fetchImpl } = serving({ "https://h/a.m3u8": "#EXTM3U\n#EXTINF:5,\nseg0.ts\n" });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("yes");
  });

  test("METHOD=NONE is not a key", async () => {
    const { fetchImpl } = serving({
      "https://h/a.m3u8": "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\nseg0.ts\n",
    });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("yes");
  });

  test("a sixteen-byte key is a key, found through the master playlist", async () => {
    const { fetchImpl, asked } = serving({
      "https://h/a.m3u8": master,
      "https://h/v/720.m3u8": keyed("/k?t=1"),
      "https://h/k?t=1": KEY16,
    });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("yes");
    expect(asked).toEqual(["https://h/a.m3u8", "https://h/v/720.m3u8", "https://h/k?t=1"]);
  });

  test("a refused key is no stream, however well the playlist loads", async () => {
    const { fetchImpl } = serving({ "https://h/a.m3u8": keyed("https://h/k"), "https://h/k": 403 });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("no");
  });

  test("a 200 that is not sixteen bytes is an error page, not a key", async () => {
    const { fetchImpl } = serving({
      "https://h/a.m3u8": keyed("https://h/k"),
      "https://h/k": '{"code":400,"msg":"Encrypt token expired","data":{}}',
    });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("no");
  });

  // Playlet through reelfren, 2026-12-07: the relay turns the app's "token
  // expired" into a 502, which by itself would be no verdict.
  test("a relay's 5xx is settled by asking the address it wraps", async () => {
    const inner = "https://api2.app/verify?encrypt_token=1.2.3";
    const wrapped = `https://relay/p?url=${encodeURIComponent(inner)}`;
    const dead = serving({
      "https://relay/a.m3u8": keyed(`/p?url=${encodeURIComponent(inner)}`),
      [wrapped]: 502,
      [inner]: '{"code":400,"msg":"Encrypt token expired","data":{}}',
    });
    expect(await checkKey("https://relay/a.m3u8", {}, dead.fetchImpl)).toBe("no");

    const alive = serving({
      "https://relay/a.m3u8": keyed(`/p?url=${encodeURIComponent(inner)}`),
      [wrapped]: 502,
      [inner]: KEY16,
    });
    expect(await checkKey("https://relay/a.m3u8", {}, alive.fetchImpl)).toBe("unknown");
  });

  test("a key host that is merely down is given the benefit of the doubt", async () => {
    const { fetchImpl } = serving({ "https://h/a.m3u8": keyed("https://h/k"), "https://h/k": 503 });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("unknown");
  });

  test("a playlist that will not load is no verdict about its key", async () => {
    const { fetchImpl } = serving({ "https://h/a.m3u8": 500 });
    expect(await checkKey("https://h/a.m3u8", {}, fetchImpl)).toBe("unknown");
    const html = serving({ "https://h/a.m3u8": "<html>not a playlist</html>" });
    expect(await checkKey("https://h/a.m3u8", {}, html.fetchImpl)).toBe("unknown");
  });

  test("sends the headers the host wants", async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      seen.push((init.headers ?? {}) as Record<string, string>);
      return new Response(url.endsWith("/k") ? KEY16 : keyed("https://h/k"), { status: 200 });
    };
    await checkKey("https://h/a.m3u8", { Referer: "https://dramatip.net/" }, fetchImpl);
    expect(seen.every((h) => h.Referer === "https://dramatip.net/")).toBe(true);
  });
});
