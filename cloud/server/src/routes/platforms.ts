// Per-platform libraries: the account handle of each platform, one game list
// per platform (replace, add, copy from another platform), the platform-scoped
// popular list and search, the bulk matcher for pasted lists, and the Xbox
// import by gamertag (OpenXBL, only when OPENXBL_API_KEY is set).
//
// PlayStation, Nintendo and Epic give third parties no library access. Nothing
// here asks for a password, a session token or a cookie of those services.
import type { FastifyInstance } from "fastify";
import {
  BULK_MATCH_MAX,
  LIMITS,
  PLATFORMS,
  XBOX_LIBRARY_MAX,
  isHandlePlatform,
  isPlatform,
  normalizeGameName,
  normalizePlatformHandle,
  sanitizeCoverUrl,
  sanitizeGameName,
  uniqueGameNames,
  type BulkMatchResponse,
  type GameSearchResult,
  type GameTag,
  type MyProfile,
  type Platform,
  type PlatformGamesResult,
  type XboxLibrary,
  type XboxLibraryGame,
} from "@unishare/shared";
import { config } from "../config";
import { query, transaction } from "../db";
import { requireSession } from "../auth/session";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { assertContentAllowed } from "../lib/moderation";
import { SlidingWindowLimit } from "../lib/ratelimit";
import { enrichUserCovers } from "../enrich";
import { canonicalTitle, gameKey, isAddOn } from "../games";
import { matchGameList, popularPlatformGames, searchPlatformGames } from "../platform-catalog";
import { loadMyProfile } from "./me";

const OPENXBL_API = "https://xbl.io/api/v2";
const XBOX_TIMEOUT_MS = 8_000;
/** Libraries and unknown gamertags are kept an hour; a private history only 10 minutes (it may be opened). */
const XBOX_CACHE_TTL_MS = 60 * 60_000;
const XBOX_PRIVATE_TTL_MS = 10 * 60_000;
const XBOX_CACHE_MAX = 200;
const USER_AGENT = "UniShare/1.0 (https://github.com/EgorChulanov/UniShare; official@egorchulanov.ru)";

function platformParam(value: string): Platform {
  if (!isPlatform(value)) throw notFound("Unknown platform");
  return value;
}

// ── Game lists ─────────────────────────────────────────────────────────────

/** Game names (or tags with artwork) from a request body; anything else is dropped. */
function readTags(value: unknown): GameTag[] {
  if (!Array.isArray(value)) throw badRequest("games must be an array");
  const tags: GameTag[] = [];
  for (const item of value.slice(0, 200)) {
    const raw = typeof item === "string" ? { name: item } : item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    const name = raw && typeof raw.name === "string" ? sanitizeGameName(raw.name) : null;
    if (!name) continue;
    tags.push({
      name,
      // Covers are loaded by everyone who sees the card: only art hosts, never an arbitrary URL.
      coverUrl: sanitizeCoverUrl(raw!.coverUrl),
      rawgId: Number.isSafeInteger(raw!.rawgId) ? Number(raw!.rawgId) : null,
      steamAppId: Number.isSafeInteger(raw!.steamAppId) && Number(raw!.steamAppId) > 0 ? Number(raw!.steamAppId) : null,
    });
  }
  return tags;
}

interface ListsRow {
  platforms: string[];
  wanted_games: string[];
  platform_games: Record<string, string[]>;
  game_metadata: Record<string, GameTag>;
}

/** What a change made to the lists: the new list of the platform, and how many games it gained or had no room for. */
interface ListChange {
  list: string[];
  added: number;
  skipped: number;
  tags?: GameTag[];
}

/** Appends games the list does not have yet (one game across spellings), up to the per-platform limit. */
function appendGames(current: string[], names: string[]): ListChange {
  const list = [...current];
  const keys = new Set(list.map(gameKey));
  let added = 0;
  let skipped = 0;
  for (const name of names) {
    const key = gameKey(name);
    if (!key || keys.has(key)) continue;
    if (list.length >= LIMITS.gamesPerPlatform) {
      skipped++;
      continue;
    }
    keys.add(key);
    list.push(name);
    added++;
  }
  return { list, added, skipped };
}

/**
 * Changes one platform's game list under a row lock and keeps the derived
 * columns in step: users.games (every list flattened), users.platforms (the
 * platform is switched on when it gets games) and the artwork of new games.
 */
async function changePlatformGames(userId: string, platform: Platform, change: (lists: Record<string, string[]>) => ListChange): Promise<Omit<ListChange, "list">> {
  const result = await transaction(async (db) => {
    const row = (await db.query<ListsRow>(`select platforms, wanted_games, platform_games, game_metadata from users where uid = $1 for update`, [userId])).rows[0];
    if (!row) throw notFound("Profile not found");
    const lists: Record<string, string[]> = {};
    for (const [key, games] of Object.entries(row.platform_games ?? {})) {
      if (isPlatform(key) && Array.isArray(games)) lists[key] = games.filter((game): game is string => typeof game === "string");
    }
    const before = new Set(Object.values(lists).flat().map((name) => name.toLowerCase()));
    const outcome = change(lists);
    const list = uniqueGameNames(outcome.list).slice(0, LIMITS.gamesPerPlatform);
    if (list.length) lists[platform] = list;
    else delete lists[platform];

    // Game names are free text on the public card: only the ones this change adds are checked.
    await assertContentAllowed(list.filter((name) => !before.has(name.toLowerCase())), db);

    // Artwork is kept only for games still on the profile, so the column stays bounded
    // (at most 300 entries, as in PATCH /api/me).
    const onProfile = new Set([...Object.values(lists).flat(), ...(row.wanted_games ?? [])].map(normalizeGameName));
    const metadata: Record<string, GameTag> = {};
    for (const [key, tag] of Object.entries(row.game_metadata ?? {})) {
      if (onProfile.has(key)) metadata[key] = tag;
    }
    for (const tag of outcome.tags ?? []) {
      const key = normalizeGameName(tag.name);
      const known = metadata[key];
      if (!list.some((name) => normalizeGameName(name) === key)) continue;
      metadata[key] = {
        name: tag.name,
        coverUrl: tag.coverUrl ?? known?.coverUrl ?? null,
        rawgId: tag.rawgId ?? known?.rawgId ?? null,
        steamAppId: tag.steamAppId ?? known?.steamAppId ?? null,
      };
    }
    const platforms = list.length ? PLATFORMS.filter((id) => id === platform || row.platforms.includes(id)) : row.platforms;
    await db.query(
      `update users set platform_games = $2::jsonb, games = $3, platforms = $4, game_metadata = $5::jsonb where uid = $1`,
      [userId, JSON.stringify(lists), uniqueGameNames(Object.values(lists).flat()), platforms, JSON.stringify(Object.fromEntries(Object.entries(metadata).slice(0, 300)))],
    );
    return { added: outcome.added, skipped: outcome.skipped };
  });
  // Artwork for newly added games is looked up in the background.
  void enrichUserCovers(userId);
  return result;
}

// ── Xbox (OpenXBL) ─────────────────────────────────────────────────────────

const xboxUnavailable = () => new HttpError(502, "Xbox is not responding, try again later", "xbox_unavailable");

function assertXboxConfigured(): string {
  if (!config.xbox.openXblKey) throw new HttpError(503, "Xbox import is not configured", "xbox_not_configured");
  return config.xbox.openXblKey;
}

/** A cached library, or null for a gamertag OpenXBL does not know. */
const xboxCache = new Map<string, { expires: number; library: XboxLibrary | null }>();
/** Calls to OpenXBL across all users in the last hour: its free plan allows 150. */
const xboxBudget = new SlidingWindowLimit(120, 60 * 60_000);
/** Lookups one account may send to OpenXBL per hour (2 calls each): a tenth of the budget, so nobody can hold all of it. */
const xboxAccountBudget = new SlidingWindowLimit(6, 60 * 60_000);

/** Test helper: forget cached libraries and the hourly budgets. */
export function clearXboxCache(): void {
  xboxCache.clear();
  xboxBudget.clear();
  xboxAccountBudget.clear();
}

const xboxNotFound = () => new HttpError(404, "No Xbox profile with this gamertag", "xbox_gamertag_not_found");

function cacheXbox(key: string, library: XboxLibrary | null): void {
  if (xboxCache.size >= XBOX_CACHE_MAX) xboxCache.delete(xboxCache.keys().next().value!);
  xboxCache.set(key, { expires: Date.now() + (library?.private ? XBOX_PRIVATE_TTL_MS : XBOX_CACHE_TTL_MS), library });
}

async function openXbl<T>(path: string, key: string): Promise<T | null> {
  if (!xboxBudget.take("openxbl")) throw new HttpError(429, "Xbox import is busy, try again in a few minutes", "rate_limited");
  let response: Response;
  try {
    response = await fetch(`${OPENXBL_API}${path}`, {
      headers: { "X-Authorization": key, Accept: "application/json", "Accept-Language": "en-US", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(XBOX_TIMEOUT_MS),
    });
  } catch {
    throw xboxUnavailable();
  }
  if (response.status === 404) return null;
  if (response.status === 429) throw new HttpError(429, "Xbox import is busy, try again in a few minutes", "rate_limited");
  if (!response.ok) throw xboxUnavailable();
  try {
    return (await response.json()) as T;
  } catch {
    throw xboxUnavailable();
  }
}

interface XblPerson {
  xuid?: string;
  gamertag?: string;
  modernGamertag?: string;
  modernGamertagSuffix?: string;
}

interface XblTitle {
  titleId?: string | number;
  name?: string;
  type?: string;
  displayImage?: string | null;
  titleHistory?: { lastTimePlayed?: string | null } | null;
}

/** Title history entries that are games, most recently played first, one per game. */
export function mapXboxTitles(titles: XblTitle[]): XboxLibraryGame[] {
  const seen = new Set<string>();
  const games: XboxLibraryGame[] = [];
  for (const title of titles) {
    if (title.type && title.type !== "Game") continue;
    const sanitized = typeof title.name === "string" ? sanitizeGameName(title.name.replace(/[™®©]/g, "")) : null;
    if (!sanitized || isAddOn(sanitized)) continue;
    const name = canonicalTitle(sanitized);
    const key = gameKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const played = title.titleHistory?.lastTimePlayed;
    const time = played ? Date.parse(played) : Number.NaN;
    games.push({
      titleId: String(title.titleId ?? key).slice(0, 32),
      name,
      coverUrl: sanitizeCoverUrl(title.displayImage?.replace(/^http:/, "https:")),
      lastPlayedAt: Number.isNaN(time) ? null : new Date(time).toISOString(),
    });
  }
  return games.sort((a, b) => (b.lastPlayedAt ?? "").localeCompare(a.lastPlayedAt ?? ""));
}

async function xboxLibrary(gamertag: string, key: string, userId: string): Promise<XboxLibrary> {
  const cacheKey = gamertag.toLowerCase();
  const cached = xboxCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    if (!cached.library) throw xboxNotFound();
    return cached.library;
  }
  // Only lookups that reach OpenXBL count against the account's share.
  if (!xboxAccountBudget.take(userId)) throw new HttpError(429, "Too many Xbox lookups, try again later", "rate_limited");

  const search = await openXbl<{ people?: XblPerson[] }>(`/search/${encodeURIComponent(gamertag)}`, key);
  const wanted = cacheKey.replace(/\s+/g, "");
  const names = (person: XblPerson) =>
    [person.gamertag, person.modernGamertag && `${person.modernGamertag}${person.modernGamertagSuffix ? `#${person.modernGamertagSuffix}` : ""}`]
      .filter((name): name is string => Boolean(name))
      .map((name) => name.toLowerCase().replace(/\s+/g, ""));
  // The search is fuzzy: only the account with exactly this gamertag counts.
  const person = (search?.people ?? []).find((item) => item.xuid && /^\d{1,20}$/.test(item.xuid) && names(item).includes(wanted));
  if (!person) {
    cacheXbox(cacheKey, null);
    throw xboxNotFound();
  }

  const history = await openXbl<{ titles?: XblTitle[] }>(`/player/titleHistory/${person.xuid}`, key);
  const all = mapXboxTitles(history?.titles ?? []);
  const library: XboxLibrary = {
    gamertag: person.gamertag ?? gamertag,
    private: all.length === 0,
    games: all.slice(0, XBOX_LIBRARY_MAX),
    gameCount: all.length,
  };
  cacheXbox(cacheKey, library);
  return library;
}

// ── Routes ─────────────────────────────────────────────────────────────────

export async function platformRoutes(app: FastifyInstance): Promise<void> {
  const accountLimit = new SlidingWindowLimit(30, 10 * 60_000);
  const listLimit = new SlidingWindowLimit(60, 10 * 60_000);
  const catalogLimit = new SlidingWindowLimit(60, 60_000);
  // One paste runs up to 60 catalog lookups.
  const matchLimit = new SlidingWindowLimit(10, 10 * 60_000);
  const xboxLimit = new SlidingWindowLimit(10, 10 * 60_000);

  // ── Account handles ──────────────────────────────────────────────────────

  /** Sets the handle of one platform account: PSN ID, gamertag, friend code, Epic name, Steam profile. */
  app.put<{ Params: { platform: string }; Body: { handle?: unknown } }>("/api/me/platform-accounts/:platform", async (request): Promise<MyProfile> => {
    const session = await requireSession(request);
    const platform = request.params.platform;
    if (!isHandlePlatform(platform)) throw notFound("This platform has no account handle");
    accountLimit.assert(session.userId);
    const handle = normalizePlatformHandle(platform, request.body?.handle);
    if (!handle) throw badRequest(`This is not a valid ${platform} handle`, "invalid_handle");
    // Shown on the profile to matches, so the same rules as any other public text.
    await assertContentAllowed([handle]);
    await query(
      `insert into platform_accounts (user_id, platform, handle) values ($1, $2, $3)
       on conflict (user_id, platform) do update
         set handle = excluded.handle, verified = false, external_id = null, updated_at = now()
         where platform_accounts.handle is distinct from excluded.handle`,
      [session.userId, platform, handle],
    );
    return loadMyProfile(session.userId);
  });

  app.delete<{ Params: { platform: string } }>("/api/me/platform-accounts/:platform", async (request): Promise<MyProfile> => {
    const session = await requireSession(request);
    const platform = request.params.platform;
    if (!isHandlePlatform(platform)) throw notFound("This platform has no account handle");
    accountLimit.assert(session.userId);
    await query(`delete from platform_accounts where user_id = $1 and platform = $2`, [session.userId, platform]);
    return loadMyProfile(session.userId);
  });

  // ── One platform's game list ─────────────────────────────────────────────

  /** Replaces the list of one platform; the other platforms are not touched. */
  app.put<{ Params: { platform: string }; Body: { games?: unknown } }>("/api/me/platform-games/:platform", async (request): Promise<MyProfile> => {
    const session = await requireSession(request);
    const platform = platformParam(request.params.platform);
    listLimit.assert(session.userId);
    const tags = readTags(request.body?.games);
    await changePlatformGames(session.userId, platform, () => ({ ...appendGames([], tags.map((tag) => tag.name)), tags }));
    return loadMyProfile(session.userId);
  });

  /** Adds games to one platform's list (a picked library, a pasted list); games it already has are skipped. */
  app.post<{ Params: { platform: string }; Body: { games?: unknown } }>("/api/me/platform-games/:platform", async (request): Promise<PlatformGamesResult> => {
    const session = await requireSession(request);
    const platform = platformParam(request.params.platform);
    listLimit.assert(session.userId);
    const tags = readTags(request.body?.games);
    if (!tags.length) throw badRequest("games is required");
    const change = await changePlatformGames(session.userId, platform, (lists) => ({ ...appendGames(lists[platform] ?? [], tags.map((tag) => tag.name)), tags }));
    return { profile: await loadMyProfile(session.userId), added: change.added, skipped: change.skipped };
  });

  /** Copies the games of another platform's list into this one. */
  app.post<{ Params: { platform: string }; Body: { from?: unknown } }>("/api/me/platform-games/:platform/copy", async (request): Promise<PlatformGamesResult> => {
    const session = await requireSession(request);
    const platform = platformParam(request.params.platform);
    const from = request.body?.from;
    if (!isPlatform(from) || from === platform) throw badRequest("from must be another platform", "invalid_platform");
    listLimit.assert(session.userId);
    const change = await changePlatformGames(session.userId, platform, (lists) => appendGames(lists[platform] ?? [], lists[from] ?? []));
    return { profile: await loadMyProfile(session.userId), added: change.added, skipped: change.skipped };
  });

  // ── Platform catalog ─────────────────────────────────────────────────────

  app.get<{ Params: { platform: string } }>("/api/platforms/:platform/popular", async (request): Promise<GameSearchResult[]> => {
    const session = await requireSession(request);
    const platform = platformParam(request.params.platform);
    catalogLimit.assert(session.userId);
    return popularPlatformGames(platform);
  });

  app.get<{ Params: { platform: string }; Querystring: { q?: string } }>("/api/platforms/:platform/search", async (request): Promise<GameSearchResult[]> => {
    const session = await requireSession(request);
    const platform = platformParam(request.params.platform);
    catalogLimit.assert(session.userId);
    return searchPlatformGames(platform, String(request.query.q ?? ""));
  });

  /** Bulk paste: the catalog game behind each pasted title. Saves nothing. */
  app.post<{ Body: { names?: unknown; platform?: unknown } }>("/api/games/match", async (request): Promise<BulkMatchResponse> => {
    const session = await requireSession(request);
    const body = request.body ?? {};
    if (!Array.isArray(body.names)) throw badRequest("names must be an array");
    if (body.names.length > BULK_MATCH_MAX) throw badRequest(`At most ${BULK_MATCH_MAX} titles at a time`, "too_many_titles");
    if (body.platform !== undefined && body.platform !== null && !isPlatform(body.platform)) throw badRequest("Unknown platform", "invalid_platform");
    const names = uniqueGameNames(body.names.filter((name): name is string => typeof name === "string"));
    if (!names.length) return { items: [] };
    matchLimit.assert(session.userId);
    return { items: await matchGameList(names, isPlatform(body.platform) ? body.platform : null) };
  });

  // ── Xbox import ──────────────────────────────────────────────────────────

  /** The games of a gamertag whose history is public. Links nothing and proves no ownership. */
  app.post<{ Body: { gamertag?: unknown } }>("/api/libraries/xbox/resolve", async (request): Promise<XboxLibrary> => {
    const key = assertXboxConfigured();
    const session = await requireSession(request);
    const gamertag = normalizePlatformHandle("Xbox", request.body?.gamertag);
    if (!gamertag) throw badRequest("Type an Xbox gamertag", "invalid_handle");
    xboxLimit.assert(session.userId);
    return xboxLibrary(gamertag, key, session.userId);
  });
}
