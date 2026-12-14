import { Logger } from "../../core/logger.js";
import { USER_AGENT } from "./animepahe/scraper/index.js";

// The megaplay-family players (megaplay.buzz, vidwish.live, vidtube.site)
// answer /stream/getSources with the m3u8 list AES-encrypted in an `enc` field
// instead of a plaintext `sources`. anikoto and anizen both front these
// players, so the decryptor lives here rather than in either provider.
//
// Key/IV/padding extracted from e1-player.min.js (v1.8.112) on 2026-10-08.
// Same key on all three hosts (verified 2026-12-14: vidtube and megaplay
// payloads for the same file both decrypt with it).
const MEGAPLAY_KEY = "i?LMTAx0Q6,:}50U";
const MEGAPLAY_IV = "W0;27ToaUpl_P%'c";

function padKey(str: string, len: number): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(String(str));
  const result = new Uint8Array(len);
  result.set(encoded.subarray(0, Math.min(len, encoded.length)));
  return result;
}

function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  let b64 = String(input).replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4;
  if (pad) b64 += "====".slice(pad);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Decrypt a megaplay `enc` blob to its source list. Local AES-256-CBC first;
 * if that fails (key rotation) fall back to enc-dec.app. `signal` bounds the
 * fallback request -- callers on a request deadline pass theirs.
 */
export async function decryptMegaplayEnc(
  enc: string,
  signal?: AbortSignal,
): Promise<{ file: string }[] | null> {
  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      padKey(MEGAPLAY_KEY, 32),
      { name: "AES-CBC" },
      false,
      ["decrypt"],
    );
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: padKey(MEGAPLAY_IV, 16) },
      cryptoKey,
      base64UrlDecode(enc),
    );
    const parsed = JSON.parse(new TextDecoder().decode(decrypted));

    // Handle both { file: "..." } and { sources: [{ file: "..." }] } shapes
    if (typeof parsed?.file === "string") return [{ file: parsed.file }];
    if (Array.isArray(parsed?.sources)) {
      return parsed.sources.filter((s: any) => typeof s?.file === "string");
    }
    return null;
  } catch (err) {
    Logger.error(`megaplay local AES decrypt failed: ${String(err)}`);
    try {
      const res = await fetch("https://enc-dec.app/api/dec-mega", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: enc, agent: USER_AGENT }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      });
      const data = (await res.json()) as { result?: any };
      const sources = data?.result?.sources;
      if (!Array.isArray(sources)) return null;
      return sources.filter((s: any) => typeof s?.file === "string");
    } catch {
      return null;
    }
  }
}

/**
 * The source files of a getSources payload: plaintext `sources` (older
 * payloads, either an array or a single { file }) or the decrypted `enc`.
 */
export async function megaplaySourceFiles(
  data: any,
  signal?: AbortSignal,
): Promise<{ file: string }[] | null> {
  if (Array.isArray(data?.sources)) {
    return data.sources.filter((s: any) => typeof s?.file === "string");
  }
  if (typeof data?.sources?.file === "string") return [{ file: data.sources.file }];
  if (typeof data?.enc === "string") return decryptMegaplayEnc(data.enc, signal);
  return null;
}
