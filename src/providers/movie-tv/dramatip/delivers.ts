// Whether a stream link actually hands over bytes.
//
// `/watch` used to stop at "dramatip gave us a link of a kind we know". That
// is not the same as "it plays": on 2026-11-20 two ShortPeak titles were
// imported and shown with a link to hls-store.b-cdn.net that answers 437 to
// anyone who does not send dramatip's Referer, and an audit of one title per
// app found ten apps whose links were refused outright (expired signatures,
// 403, 404). The importer's gate asked this route and was told yes each time.
//
// So the link is fetched - its first kilobyte - before it is returned.

export type Delivery =
  /** The host answered 2xx. */
  | "yes"
  /** The host refused: a 4xx. Asking again will not help. */
  | "no"
  /** No verdict: a timeout, a 5xx, a 429. Not evidence either way. */
  | "unknown";

const UA =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";

const PROBE_TIMEOUT_MS = 8_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Fetch the first bytes of [url] the way a phone's player would. */
export async function checkDelivery(
  url: string,
  headers: Record<string, string> = {},
  fetchImpl: Fetch = fetch,
): Promise<Delivery> {
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": UA, Range: "bytes=0-1023", ...headers },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // The verdict is the status line; the body is not ours to download.
    res.body?.cancel().catch(() => {});
    if (res.ok) return "yes";
    if (res.status === 429 || res.status >= 500) return "unknown";
    return "no";
  } catch {
    return "unknown";
  }
}

export type Route =
  /** Anyone may fetch it: the player can be given the link itself. */
  | { via: "direct" }
  /** Only with [headers]: it must go through our proxy, which sends them. */
  | { via: "proxy"; headers: Record<string, string> }
  /** Refused with and without them. */
  | { via: "none" };

/**
 * How [url] can be reached: plainly, only with dramatip's [origin] headers, or
 * not at all.
 *
 * "unknown" is read as the benefit of the doubt (the link is passed on as it
 * would have been): a host that is merely slow must not make a title vanish.
 */
export async function routeFor(
  url: string,
  origin: Record<string, string>,
  fetchImpl: Fetch = fetch,
): Promise<Route> {
  const plain = await checkDelivery(url, {}, fetchImpl);
  if (plain !== "no") return { via: "direct" };
  const dressed = await checkDelivery(url, origin, fetchImpl);
  return dressed === "yes" ? { via: "proxy", headers: origin } : { via: "none" };
}

/**
 * Where to actually fetch a gateway-fronted (dramawave) stream from.
 *
 * dramatip's media gateway (cdn.dramadizilerim.xyz) fronts ShortTV and
 * MyDramaWave, but it is not always up: on 2026-12-25 it began answering 429
 * (Cloudflare error 1027 - the gateway owner's own plan limit) for everyone.
 * So the app's own host [raw] is tried first, and the [gateway] is the
 * fallback for apps whose host refuses a direct request.
 *
 *   raw answers unauthenticated  -> the player opens it itself (no proxy)
 *   raw answers only with origin -> through our proxy, which sends origin
 *   raw refuses, gateway not "no" -> through our proxy via the gateway
 *   both refuse outright          -> null (this stream is not deliverable)
 *
 * Only a hard refusal ("no") rules a host out; a timeout/429/5xx is read as
 * the benefit of the doubt, exactly as routeFor does.
 */
export async function preferRaw(
  raw: string,
  gateway: string,
  origin: Record<string, string>,
  fetchImpl: Fetch = fetch,
): Promise<{ url: string; sendWith?: Record<string, string> } | null> {
  if ((await checkDelivery(raw, {}, fetchImpl)) === "yes") return { url: raw };
  if ((await checkDelivery(raw, origin, fetchImpl)) === "yes")
    return { url: raw, sendWith: origin };
  if ((await checkDelivery(gateway, origin, fetchImpl)) === "no") return null;
  return { url: gateway, sendWith: origin };
}

// ─── The playlist's key ──────────────────────────────────────────────────────
//
// A playlist that loads is still not a stream when it is encrypted and its key
// is refused. Seen 2026-12-07 on Playlet titles: playlist 200, segments 200,
// and the AES key behind `encrypt_token=<stamp>` answered "Encrypt token
// expired" (through the relay: 502). dramatip hands the same lapsed token out
// again when asked afresh, so the player can never open it, and the check
// above - one kilobyte of the playlist - called it deliverable.

const KEY_TIMEOUT_MS = 5_000;
/** An AES-128 key is exactly this long; anything else is an error page. */
const KEY_BYTES = 16;
/** A playlist is text; nothing we need lies past this. */
const PLAYLIST_LIMIT = 512 * 1024;

type Answer = { status: number; body: Uint8Array } | null;

async function ask(
  url: string,
  headers: Record<string, string>,
  fetchImpl: Fetch,
): Promise<Answer> {
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": UA, "Accept-Encoding": "identity", ...headers },
      signal: AbortSignal.timeout(KEY_TIMEOUT_MS),
    });
    const body = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, body: body.subarray(0, PLAYLIST_LIMIT) };
  } catch {
    return null;
  }
}

const refused = (status: number) => status >= 400 && status < 500 && status !== 429;

/** The key's address in [playlist], or null when it is not encrypted. */
function keyUri(playlist: string): string | null {
  for (const line of playlist.split(/\r?\n/)) {
    if (!line.startsWith("#EXT-X-KEY:")) continue;
    if (/METHOD=NONE/i.test(line)) continue;
    const uri = /URI="([^"]+)"/.exec(line)?.[1];
    if (uri) return uri;
  }
  return null;
}

/** The first rendition a master playlist lists, or null for a media playlist. */
function firstVariant(playlist: string): string | null {
  const lines = playlist.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const next = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#"));
    return next?.trim() ?? null;
  }
  return null;
}

/** The address a relay url carries in `?url=`, or null. */
function wrappedUrl(url: string): string | null {
  try {
    const inner = new URL(url).searchParams.get("url");
    return inner && /^https?:\/\//i.test(inner) ? inner : null;
  } catch {
    return null;
  }
}

function keyVerdict(answer: Answer): Delivery {
  if (!answer) return "unknown";
  if (answer.status >= 200 && answer.status < 300) {
    return answer.body.byteLength === KEY_BYTES ? "yes" : "no";
  }
  return refused(answer.status) ? "no" : "unknown";
}

/**
 * Whether the HLS stream at [url] can be decrypted: "yes" when it has no key
 * or the key is handed over, "no" when the key is refused.
 *
 * Only a refusal counts against the stream. A playlist that does not load, a
 * key host that is down or slow: "unknown", and the link is passed on as
 * before. A relay that answers 5xx for the key is settled by asking the
 * address it wraps - but only a refusal there is believed, since the app may
 * answer us and still not the relay.
 */
export async function checkKey(
  url: string,
  headers: Record<string, string> = {},
  fetchImpl: Fetch = fetch,
): Promise<Delivery> {
  let at = url;
  let text = "";
  // A master playlist, then the rendition it points at.
  for (let hop = 0; hop < 2; hop++) {
    const res = await ask(at, headers, fetchImpl);
    if (!res || res.status < 200 || res.status >= 300) return "unknown";
    text = new TextDecoder().decode(res.body);
    if (!text.trimStart().startsWith("#EXTM3U")) return "unknown";
    const variant = firstVariant(text);
    if (!variant) break;
    if (hop === 1) return "unknown";
    at = new URL(variant, at).href;
  }

  const uri = keyUri(text);
  if (!uri) return "yes";
  const keyUrl = new URL(uri, at).href;

  const verdict = keyVerdict(await ask(keyUrl, headers, fetchImpl));
  if (verdict !== "unknown") return verdict;

  const inner = wrappedUrl(keyUrl);
  if (!inner) return "unknown";
  return keyVerdict(await ask(inner, {}, fetchImpl)) === "no" ? "no" : "unknown";
}
