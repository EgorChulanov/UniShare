// Hosts whose images a profile may show to other players. A cover or an avatar
// is loaded by everyone who sees the card, so an arbitrary URL would hand the
// author each viewer's IP address. The server checks these lists on write and
// again on read (old rows are cleaned without a migration), and the same lists
// build the img-src part of the Content-Security-Policy.
//
// An entry is an exact host name or "*.suffix" (any subdomain of suffix).
// To support a new store, add its image CDN here: nothing else needs changing.

/** Official store and catalog art used as game covers. */
export const GAME_ART_HOSTS: readonly string[] = [
  // Steam
  "shared.akamai.steamstatic.com",
  "shared.cloudflare.steamstatic.com",
  "shared.fastly.steamstatic.com",
  "shared.steamstatic.com",
  "cdn.akamai.steamstatic.com",
  "cdn.cloudflare.steamstatic.com",
  "cdn.fastly.steamstatic.com",
  "steamcdn-a.akamaihd.net",
  "media.steampowered.com",
  // RAWG and Wikipedia (the catalog search)
  "media.rawg.io",
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
  // IGDB
  "images.igdb.com",
  // Microsoft Store / Xbox
  "store-images.s-microsoft.com",
  // Nintendo eShop
  "fs-prod-cdn.nintendo-europe.com",
  "www.nintendo.com",
  "assets.nintendo.com",
  // Epic Games Store
  "cdn1.epicgames.com",
  "cdn2.unrealengine.com",
  // PlayStation Store
  "image.api.playstation.com",
  // App Store and Google Play
  "*.mzstatic.com",
  "play-lh.googleusercontent.com",
];

/** Profile photos the platforms hand out for their own users. */
export const TELEGRAM_AVATAR_HOSTS: readonly string[] = ["t.me", "telegram.org", "*.telegram.org", "*.telesco.pe", "*.telegram-cdn.org"];
export const VK_AVATAR_HOSTS: readonly string[] = [
  "*.userapi.com",
  "*.vkuserphoto.ru",
  "*.vk-cdn.net",
  "*.vk-cdn.com",
  "*.mycdn.me",
  "vk.com",
  "*.vk.com",
  "vk.ru",
  "*.vk.ru",
];
export const STEAM_AVATAR_HOSTS: readonly string[] = [
  "avatars.steamstatic.com",
  "avatars.akamai.steamstatic.com",
  "avatars.cloudflare.steamstatic.com",
  "avatars.fastly.steamstatic.com",
  "steamcdn-a.akamaihd.net",
  "cdn.akamai.steamstatic.com",
  "cdn.cloudflare.steamstatic.com",
];

export const PLATFORM_AVATAR_HOSTS: readonly string[] = [...TELEGRAM_AVATAR_HOSTS, ...VK_AVATAR_HOSTS, ...STEAM_AVATAR_HOSTS];

const IMAGE_URL_MAX = 2048;

/** True when `hostname` is one of `hosts` (exact, or a subdomain of a "*.suffix" entry). */
export function hostMatches(hostname: string, hosts: readonly string[]): boolean {
  const name = hostname.toLowerCase();
  return hosts.some((host) => (host.startsWith("*.") ? name.endsWith(host.slice(1)) && name.length > host.length - 1 : name === host));
}

/** An https URL without credentials or a port whose host is on the list; returns it normalized, or null. */
export function imageUrlOnHosts(value: unknown, hosts: readonly string[]): string | null {
  if (typeof value !== "string" || !value || value.length > IMAGE_URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!hostMatches(url.hostname, hosts)) return null;
  return url.href.length <= IMAGE_URL_MAX ? url.href : null;
}

/** A game cover the clients may load: art from an allowed store or catalog host. */
export function sanitizeCoverUrl(value: unknown): string | null {
  return imageUrlOnHosts(value, GAME_ART_HOSTS);
}

/** The photo of a linked platform account (Telegram, VK, Steam), from that platform's own CDN. */
export function sanitizePlatformPhotoUrl(value: unknown, provider?: "telegram" | "vk" | "steam"): string | null {
  const hosts =
    provider === "telegram" ? TELEGRAM_AVATAR_HOSTS : provider === "vk" ? VK_AVATAR_HOSTS : provider === "steam" ? STEAM_AVATAR_HOSTS : PLATFORM_AVATAR_HOSTS;
  return imageUrlOnHosts(value, hosts);
}

/** The lists as Content-Security-Policy sources ("https://host", "https://*.suffix"). */
export function imageHostSources(hosts: readonly string[] = [...GAME_ART_HOSTS, ...PLATFORM_AVATAR_HOSTS]): string[] {
  return [...new Set(hosts.map((host) => `https://${host}`))];
}
