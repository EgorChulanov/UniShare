// Per-platform libraries: the account handle a player shows to matches (PSN ID,
// gamertag, friend code, …), the curated "popular on this platform" lists and
// the types of the bulk matcher and the Xbox import.
//
// Only Steam has an official library API. Xbox works through an OpenXBL key
// when the operator sets one; PlayStation, Nintendo and Epic give third parties
// no library access, so their games are added by hand, by pasting a list or by
// copying from another platform.
import type { Platform } from "./catalog";
import { parseSteamProfileInput } from "./steam";

/** Platforms whose account has a handle other players can add. PC and Mobile have none. */
export const HANDLE_PLATFORMS = ["Steam", "Epic Games", "Nintendo", "PlayStation", "Xbox"] as const;
export type HandlePlatform = (typeof HANDLE_PLATFORMS)[number];

export function isHandlePlatform(value: unknown): value is HandlePlatform {
  return typeof value === "string" && (HANDLE_PLATFORMS as readonly string[]).includes(value);
}

/** Longest text a handle field accepts before normalization (a pasted Steam link is the longest). */
export const HANDLE_INPUT_MAX = 120;

/** A platform account as shown on a profile. `verified` is true only when the platform itself confirmed it. */
export interface PlatformAccount {
  platform: HandlePlatform;
  handle: string;
  /** Public page of the account, when the platform has one (Steam). */
  url: string | null;
  verified: boolean;
}

// PSN Online ID: 3–16 characters, starts with a letter; letters, digits, "-" and "_".
const PSN_ID = /^[A-Za-z][A-Za-z0-9_-]{2,15}$/;
// Gamertag: starts with a letter; up to 12 characters with an optional #suffix (new style), or up to 15 (classic).
const GAMERTAG = /^(?:\p{L}[\p{L}\p{N} ]{0,11}#\d{3,5}|\p{L}[\p{L}\p{N} ]{0,14})$/u;
// Epic display name: 3–16 characters; letters, digits, spaces, ".", "-" and "_", no space at the ends.
const EPIC_NAME = /^[\p{L}\p{N}._-](?:[\p{L}\p{N} ._-]{1,14})[\p{L}\p{N}._-]$/u;

/**
 * The stored form of a typed handle, or null when it is not a valid one for the platform:
 * - Steam: a profile link, SteamID64 or custom URL name -> the id or the name;
 * - Nintendo: twelve digits in any grouping -> "SW-1234-5678-9012";
 * - PlayStation, Xbox, Epic Games: the name with outer spaces removed.
 */
export function normalizePlatformHandle(platform: HandlePlatform, input: unknown): string | null {
  if (typeof input !== "string") return null;
  const value = input.trim().replace(/\s+/g, " ");
  if (!value || value.length > HANDLE_INPUT_MAX || /[\u0000-\u001f\u007f]/.test(value)) return null;
  switch (platform) {
    case "Steam": {
      const parsed = parseSteamProfileInput(value);
      return parsed ? (parsed.kind === "steamid" ? parsed.steamId : parsed.vanity) : null;
    }
    case "Nintendo": {
      if (!/^(?:SW)?[\s-]*(?:\d[\s-]*){12}$/i.test(value)) return null;
      const digits = value.replace(/\D/g, "");
      return `SW-${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8, 12)}`;
    }
    case "PlayStation":
      return PSN_ID.test(value) ? value : null;
    case "Xbox":
      return GAMERTAG.test(value) && !/ {2}| #/.test(value) ? value : null;
    case "Epic Games":
      return EPIC_NAME.test(value) && !/ {2}/.test(value) ? value : null;
  }
}

/** Formats a handle while it is typed: the Nintendo friend code gets its "SW-" and dashes; other fields are left alone. */
export function formatHandleInput(platform: HandlePlatform, input: string): string {
  if (platform !== "Nintendo") return input.slice(0, HANDLE_INPUT_MAX);
  const digits = input.replace(/^\s*sw/i, "").replace(/\D/g, "").slice(0, 12);
  if (!digits) return /^\s*s/i.test(input) ? input.trim().slice(0, 3).toUpperCase() : "";
  return `SW-${digits.match(/\d{1,4}/g)!.join("-")}`;
}

/** The account's public page: only Steam profiles have a stable address. */
export function platformHandleUrl(platform: HandlePlatform, handle: string): string | null {
  if (platform !== "Steam") return null;
  return /^\d{17}$/.test(handle) ? `https://steamcommunity.com/profiles/${handle}` : `https://steamcommunity.com/id/${encodeURIComponent(handle)}`;
}

/** Whether a platform's library can be read for the player, and how. */
export type LibraryAccess = "steam" | "xbox" | "manual";
export const LIBRARY_ACCESS: Record<Platform, LibraryAccess> = {
  Steam: "steam",
  "Epic Games": "manual",
  Nintendo: "manual",
  PlayStation: "manual",
  Xbox: "xbox",
  PC: "manual",
  Mobile: "manual",
};

/**
 * What the picker suggests on each platform while nothing is typed, and what
 * platform search ranks first. Titles are the catalog's own names, so a game
 * picked here matches the same game picked from Steam.
 */
export const POPULAR_BY_PLATFORM: Record<Platform, readonly string[]> = {
  Steam: [
    "Counter-Strike 2", "Dota 2", "PUBG: Battlegrounds", "Apex Legends", "Rust", "Baldur's Gate 3", "Elden Ring",
    "Helldivers 2", "Marvel Rivals", "Warframe", "Terraria", "Stardew Valley", "Dead by Daylight", "Phasmophobia",
    "Cyberpunk 2077", "Red Dead Redemption 2", "Grand Theft Auto V", "Path of Exile 2",
  ],
  "Epic Games": [
    "Fortnite", "Rocket League", "Fall Guys", "Valorant", "Genshin Impact", "Honkai: Star Rail", "Zenless Zone Zero",
    "Grand Theft Auto V", "Red Dead Redemption 2", "Cyberpunk 2077", "Hogwarts Legacy", "Dead by Daylight",
    "EA Sports FC 26", "Marvel Rivals", "Among Us", "The Witcher 3: Wild Hunt",
  ],
  Nintendo: [
    "Mario Kart World", "Mario Kart 8 Deluxe", "The Legend of Zelda: Tears of the Kingdom",
    "The Legend of Zelda: Breath of the Wild", "Super Smash Bros. Ultimate", "Animal Crossing: New Horizons",
    "Splatoon 3", "Super Mario Odyssey", "Super Mario Bros. Wonder", "Donkey Kong Bananza", "Pokémon Legends: Z-A",
    "Pokemon Scarlet", "Pokemon Violet", "The Legend of Zelda: Echoes of Wisdom", "Metroid Prime 4: Beyond",
    "Minecraft", "Fortnite", "Hades II",
  ],
  PlayStation: [
    "EA Sports FC 26", "Grand Theft Auto V", "Call of Duty: Warzone", "Fortnite", "God of War Ragnarok",
    "Marvel's Spider-Man 2", "The Last of Us Part II", "Ghost of Yōtei", "Ghost of Tsushima", "Astro Bot",
    "Gran Turismo 7", "Horizon Forbidden West", "Helldivers 2", "Death Stranding 2: On the Beach", "Bloodborne",
    "Elden Ring", "Red Dead Redemption 2", "Hogwarts Legacy",
  ],
  Xbox: [
    "Forza Horizon 5", "Sea of Thieves", "Call of Duty: Black Ops 6", "Call of Duty: Warzone", "Minecraft", "Fortnite",
    "EA Sports FC 26", "Grand Theft Auto V", "Diablo IV", "Fallout 76", "Overwatch 2", "Apex Legends",
    "Tom Clancy's Rainbow Six Siege", "Rocket League", "Elden Ring", "Palworld", "Destiny 2", "Roblox",
  ],
  PC: [
    "Valorant", "League of Legends", "Counter-Strike 2", "Dota 2", "Minecraft", "Fortnite", "World of Warcraft",
    "Мир танков", "War Thunder", "Escape from Tarkov", "Genshin Impact", "Overwatch 2", "Roblox", "Diablo IV",
    "Final Fantasy XIV", "Hearthstone", "StarCraft II", "The Sims 4",
  ],
  Mobile: [
    "Brawl Stars", "Clash Royale", "Clash of Clans", "PUBG Mobile", "Call of Duty: Mobile", "Mobile Legends: Bang Bang",
    "Free Fire", "Standoff 2", "Genshin Impact", "Honkai: Star Rail", "Zenless Zone Zero", "Tanks Blitz", "Roblox",
    "Minecraft", "Among Us", "Pokémon GO", "Fortnite",
  ],
};

/** Most lines one bulk paste may hold. */
export const BULK_MATCH_MAX = 60;

/** One pasted line and the catalog game it stands for (null: nothing close enough was found). */
export interface BulkMatchItem {
  input: string;
  game: import("./types").GameSearchResult | null;
}

export interface BulkMatchResponse {
  items: BulkMatchItem[];
}

/** Splits pasted text into titles: one per line, list markers and "- 12 h" style tails removed. */
export function parseGameList(text: string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of text.split(/[\r\n;]+|\t+/)) {
    const line = raw
      .replace(/^\s*(?:[-*•–—]+|\d{1,3}[.)])\s+/, "")
      .replace(/\s+[-–—|]\s+\d+[.,]?\d*\s*(?:h|hrs?|hours?|ч|час\w*|мин\w*|min\w*)\.?\s*$/iu, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line.length < 2 || line.length > 80) continue;
    const key = line.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
    if (lines.length >= BULK_MATCH_MAX) break;
  }
  return lines;
}

/** A game from an Xbox title history. */
export interface XboxLibraryGame {
  titleId: string;
  name: string;
  coverUrl: string | null;
  /** ISO date of the last session, null when unknown. */
  lastPlayedAt: string | null;
}

/** POST /api/libraries/xbox/resolve: the games of a gamertag whose history is public. */
export interface XboxLibrary {
  gamertag: string;
  /** No titles came back: the history is private ("Others can see your game and app history") or empty. */
  private: boolean;
  /** Most recently played first. */
  games: XboxLibraryGame[];
  gameCount: number;
}

/** Most games returned by /api/libraries/xbox/resolve. */
export const XBOX_LIBRARY_MAX = 500;

/** Where Xbox lets the owner make the game history public. */
export const XBOX_PRIVACY_URL = "https://account.xbox.com/Settings";

/** Result of adding or copying games into one platform's list. */
export interface PlatformGamesResult {
  profile: import("./types").MyProfile;
  /** Games that were added. */
  added: number;
  /** Games left out because the list is full (LIMITS.gamesPerPlatform). */
  skipped: number;
}
