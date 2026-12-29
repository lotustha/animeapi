export const animepahe = "https://animepahe.pw";
// www3.anikai.cc is dead (timeout since mid-2026). animekai.be is a functional
// clone with the same AJAX API structure (/watch/{slug}/ep/{num}/sources).
export const animekai = "https://animekai.be";
export const ANIMEKAI_MIRRORS = ["https://animekai.be", "https://animekai.to"] as const;
export const anigo = "https://anigo.to";
export const hianime = "https://hianime.at";
export const anizen = "https://anizen.tr";
// The JSON API moved back from cdn.anizen.tr to api.anizen.tr (the host the
// anizen.tr frontend itself now calls). cdn.anizen.tr answers Cloudflare 521
// (origin down) to every request, from the VPS and from residential IPs alike
// -- which is why every anizen endpoint returned empty results (2026-12-14).
export const anizen_api = "https://api.anizen.tr";
// Primary + mirrors for anikoto. The VPS IP gets blocked intermittently on
// individual domains; rotating across all five keeps streams alive. Order:
// primary TV domain first, then regional/short/network mirrors.
export const anikoto = "https://anikototv.to";
export const ANIKOTO_MIRRORS = [
  "https://anikototv.to",
  "https://anikoto.cz",
  "https://anikoto.me",
  "https://anikoto.net",
  "https://anikototv.se",
] as const;
// toonstream.vip 302s here; the site was rebuilt off WordPress onto a custom
// app in 2026 (new URL scheme, /embed/<hash> player indirection).
export const toonstream = "https://toon-stream.site";
export const animesalt = "https://animesalt.ac";
export const animelok = "https://animelok.net";
export const aniwaves = "https://aniwaves.ru";
// German anime site (Laravel + Vite, behind ddos-guard — passes with a normal
// browser UA). Series at /anime/<slug>, seasons /staffel-N, hoster rows carry a
// Laravel-encrypted /r?t= play-url that 302s to VOE/Vidmoly/Doodstream/Filemoon.
export const aniworld = "https://aniworld.to";

export const anilist = "https://anilist.co";
export const anilist_graphql = "https://graphql.anilist.co";
export const jikan_api = "https://api.jikan.moe/v4";
export const vidnest = "https://vidnest.fun";
export const megaplay = "https://megaplay.buzz";
export const videasy = "https://player.videasy.net";
export const vidwish = "https://vidwish.live";

export const flixhq = "https://flixhq.to";
export const yflix = "https://yflix.to";
export const primesrc = "https://primesrc.me";

export const primevid = "https://primevid.click";
export const streamtape = "https://streamta.site";
export const doodstream = "https://myvidplay.com";

export const allmanga = "https://allmanga.to";
export const allmanga_api = "https://api.allanime.day/api";
export const mangaball = "https://mangaball.net";

export const himovies = "https://himovies.to";
// Short-drama aggregator. Stream resolution goes through the DNS-only edge host,
// not the main domain — nginx there 403s /refresh-source outright.
export const nartodrama = "https://narto-drama.com";
export const nartodrama_edge = "https://edge.narto-drama.com";
// ShortsPod short-drama site. Server-rendered ASP.NET; episode data lives in
// window.NdPlayMvData on /play/{id}/{ep}/ pages. Video CDN (img18.shortspod.com)
// requires Referer: https://www.shortspod.com/ or returns 403.
export const shortspod = "https://www.shortspod.com";
export const shortspod_cdn = "https://img18.shortspod.com";
// HDPlay4u: custom, IMDb-id-keyed movie/TV site. Movies at /watch/<imdbId>,
// series at /series/<imdbId> (302s to the current episode). Search/browse come
// from /api/search.php as JSON; the playable master.m3u8 is sealed and resolved
// with the headless browser. Its stream CDN 403s without an hdplay4u Referer.
export const hdplay4u = "https://hdplay4u.net";
export const tidal = "https://api.tidal.com/v1";
// Moj (ShareChat) short video. The API takes a guest account that the web
// client creates with POST /signUp; videos on cdn-moj-g need no auth.
export const moj = "https://mojapp.in";
export const moj_api = "https://moj-apis.sharechat.com";
// MangaPill: plain server-rendered HTML, no Cloudflare challenge. Its image CDN
// 403s without a mangapill Referer; /proxy/fetch adds it via IMAGE_REFERERS.
export const mangapill = "https://mangapill.com";

// Image CDNs that refuse requests without the owning site's Referer. /proxy/fetch
// adds the Referer for these hosts (and their subdomains) when the caller sends
// none, so a plain `/proxy/fetch?url=` works and still lands in the image cache.
export const IMAGE_REFERERS: Record<string, string> = {
  "readdetectiveconan.com": `${mangapill}/`,
};
