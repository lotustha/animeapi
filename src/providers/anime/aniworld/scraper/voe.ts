import { Logger } from "../../../../core/logger.js";

// VOE ("Voe") is aniworld's default/auto-embed host and the one that reduces to a
// plain HLS source. The embed page is a two-hop interstitial:
//   voe.sx/e/<id>  →  <script> redirects to a rotating mirror domain  →  the real
//   player page, which inlines ONE <script type="application/json"> holding the
//   obfuscated config.
//
// Deobfuscation (the "MKGMa" scheme, stable since 2024):
//   1. JSON.parse the script body → array; take element [0] (the encoded string).
//   2. ROT13.
//   3. strip the junk tokens  @$ ^^ ~@ %? *~ !! #&
//   4. base64-decode (latin1).
//   5. shift every char code down by 3.
//   6. reverse the string.
//   7. base64-decode (utf8) → JSON with { source: <m3u8>, direct_access_url, captions }.
//
// The resulting master.m3u8 is signed and bound to the resolving network (its
// `asn=` param), so callers MUST stream it through the internal m3u8 proxy, never
// hand the raw URL to the client. Verified end-to-end (master → variant → segment
// 206) from the prod VPS on 2026-12-25.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const JUNK = ["@$", "^^", "~@", "%?", "*~", "!!", "#&"];

export interface VoeSource {
  m3u8: string;
  mp4?: string;
  referer: string;
  subtitles: { file: string; label?: string }[];
}

export function isVoeUrl(url: string): boolean {
  return /^https?:\/\/(?:[^/]*\bvoe\.sx|[^/]*voe[^/]*)/i.test(url);
}

function rot13(t: string): string {
  return t.replace(/[a-zA-Z]/g, (c) => {
    const code = c.charCodeAt(0);
    const base = code <= 90 ? 65 : 97;
    return String.fromCharCode(((code - base + 13) % 26) + base);
  });
}

function deobfuscate(scriptBody: string): any | null {
  try {
    const arr = JSON.parse(scriptBody.trim());
    const encoded = Array.isArray(arr) ? arr[0] : arr;
    if (typeof encoded !== "string") return null;

    let step = rot13(encoded);
    for (const j of JUNK) step = step.split(j).join("");

    const b1 = Buffer.from(step, "base64").toString("latin1");
    const shifted = b1
      .split("")
      .map((c) => String.fromCharCode(c.charCodeAt(0) - 3))
      .join("");
    const reversed = shifted.split("").reverse().join("");
    const json = Buffer.from(reversed, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export async function getVoeSource(embedUrl: string): Promise<VoeSource | null> {
  try {
    let res = await fetch(embedUrl, {
      headers: { "User-Agent": UA, Referer: `${new URL(embedUrl).origin}/` },
    });
    if (!res.ok) return null;
    let html = await res.text();

    // Hop 1: the interstitial redirects to a rotating mirror domain.
    const mirror = /window\.location\.href\s*=\s*'([^']+)'/.exec(html)?.[1];
    if (mirror && /^https?:\/\//i.test(mirror)) {
      res = await fetch(mirror, {
        headers: { "User-Agent": UA, Referer: `${new URL(embedUrl).origin}/` },
      });
      if (!res.ok) return null;
      html = await res.text();
    }

    const scriptBody = /type="application\/json"[^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
    if (!scriptBody) {
      Logger.warn(`VOE: no JSON config in embed ${embedUrl}`);
      return null;
    }

    const cfg = deobfuscate(scriptBody);
    const m3u8: string | undefined = cfg?.source;
    if (!m3u8 || typeof m3u8 !== "string") {
      Logger.warn(`VOE: no source in deobfuscated config for ${embedUrl}`);
      return null;
    }

    const subtitles: { file: string; label?: string }[] = [];
    if (Array.isArray(cfg?.captions)) {
      for (const c of cfg.captions) {
        const file: string | undefined = c?.file ?? c?.url;
        if (file) subtitles.push({ file, label: c?.label ?? c?.language });
      }
    }

    const referer = `${new URL(res.url || embedUrl).origin}/`;
    return {
      m3u8,
      mp4: typeof cfg?.direct_access_url === "string" ? cfg.direct_access_url : undefined,
      referer,
      subtitles,
    };
  } catch (err) {
    Logger.error(`VOE extractor error for ${embedUrl}: ${String(err)}`);
    return null;
  }
}
