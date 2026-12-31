// Platform-scoped catalog: what the picker suggests and finds on one platform.
// Popular lists are curated (shared POPULAR_BY_PLATFORM) with covers from the
// usual lookup; Steam and PC keep the live "popular now" list. Search is the
// generic chain (aliases, Steam store, offline catalog) with the platform's own
// games first, plus the public store search of Nintendo and Xbox, whose
// exclusives the Steam store does not know. Every provider answer is cached and
// a provider failure only removes its own rows.
import {
  POPULAR_BY_PLATFORM,
  sanitizeCoverUrl,
  sanitizeGameName,
  normalizeGameName,
  type BulkMatchItem,
  type GameSearchResult,
  type Platform,
} from "@unishare/shared";
import { cacheGet, cachePut, canonicalTitle, fetchJson, gameKey, isAddOn, popularGames, resolveCover, searchGames } from "./games";

const SEARCH_TTL_HOURS = 14 * 24;
const POPULAR_TTL_HOURS = 12;
const FAILURE_TTL_HOURS = 10 / 60;
const MAX_RESULTS = 12;
const POPULAR_SHOWN = 18;
/** How long a popular list waits for covers it does not have yet; the rest arrive with the next request. */
const COVER_BUDGET_MS = 2_500;

/** Stable negative id for a result that has no store id of its own. */
function titleId(name: string): number {
  let hash = 0;
  for (const char of gameKey(name)) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) | 0;
  return -(200_000 + (Math.abs(hash) % 1_000_000_000));
}

function cleanTitle(name: string): string | null {
  const sanitized = sanitizeGameName(name.replace(/[™®©]/g, ""));
  if (!sanitized || isAddOn(sanitized)) return null;
  return canonicalTitle(sanitized);
}

function withinBudget<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// ── Store search of the platforms Steam does not cover ─────────────────────

interface NintendoDoc {
  title?: string;
  image_url_h2x1_s?: string;
  image_url_sq_s?: string;
  image_url?: string;
  nsuid_txt?: string[];
  dates_released_dts?: string[];
}

/** Nintendo of Europe's public eShop search (Switch and Switch 2 games). */
export function nintendoSearchUrl(term: string): string {
  const params = new URLSearchParams({
    q: term,
    fq: "type:GAME AND system_type:nintendoswitch*",
    rows: "12",
    wt: "json",
    fl: "title,image_url_h2x1_s,image_url_sq_s,image_url,nsuid_txt,dates_released_dts",
  });
  return `https://searching.nintendo-europe.com/en/select?${params}`;
}

export function mapNintendoSearch(docs: NintendoDoc[]): GameSearchResult[] {
  return docs.flatMap((doc): GameSearchResult[] => {
    const name = typeof doc.title === "string" ? cleanTitle(doc.title) : null;
    if (!name) return [];
    const image = [doc.image_url_h2x1_s, doc.image_url_sq_s, doc.image_url].map((url) => sanitizeCoverUrl(url?.startsWith("//") ? `https:${url}` : url)).find(Boolean);
    const released = doc.dates_released_dts?.[0];
    return [{ id: titleId(name), name, backgroundImage: image ?? null, released: released ? released.slice(0, 10) : null, source: "catalog" }];
  });
}

interface XboxProduct {
  ProductKind?: string;
  LocalizedProperties?: { ProductTitle?: string; Images?: { ImagePurpose?: string; Uri?: string }[] }[];
}

/** Microsoft Store catalog search limited to games that run on Xbox consoles. */
export function xboxSearchUrl(term: string): string {
  const params = new URLSearchParams({ query: term, market: "US", languages: "en-us", $top: "12", platformdependencyname: "Windows.Xbox" });
  return `https://displaycatalog.mp.microsoft.com/v7.0/productFamilies/Games/products?${params}`;
}

const XBOX_ART = ["TitledHeroArt", "SuperHeroArt", "BrandedKeyArt", "BoxArt", "Poster"];

export function mapXboxSearch(products: XboxProduct[]): GameSearchResult[] {
  return products.flatMap((product): GameSearchResult[] => {
    if (product.ProductKind && product.ProductKind !== "Game") return [];
    const local = product.LocalizedProperties?.[0];
    const name = typeof local?.ProductTitle === "string" ? cleanTitle(local.ProductTitle) : null;
    if (!name) return [];
    const images = local?.Images ?? [];
    const uri = XBOX_ART.map((purpose) => images.find((image) => image.ImagePurpose === purpose)?.Uri).find(Boolean);
    const image = uri ? sanitizeCoverUrl(`${uri.startsWith("//") ? "https:" : ""}${uri}?w=616`) : null;
    return [{ id: titleId(name), name, backgroundImage: image, released: null, source: "catalog" }];
  });
}

const inFlight = new Map<string, Promise<GameSearchResult[]>>();

/** The platform's own store search; [] for platforms without one and when the store does not answer. */
async function storeSearch(platform: Platform, term: string): Promise<GameSearchResult[]> {
  if (platform !== "Nintendo" && platform !== "Xbox") return [];
  // The stores index Latin titles; a Cyrillic query is answered by the alias table instead.
  if (!/[a-z0-9]/i.test(term)) return [];
  const key = `psearch:v1:${platform}:${normalizeGameName(term)}`;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const cached = await cacheGet<GameSearchResult[]>(key);
      if (cached) return cached;
      let results: GameSearchResult[] | null = null;
      if (platform === "Nintendo") {
        const answer = await fetchJson<{ response?: { docs?: NintendoDoc[] } }>(nintendoSearchUrl(term));
        if (answer.ok) results = mapNintendoSearch(answer.data?.response?.docs ?? []);
      } else {
        const answer = await fetchJson<{ Products?: XboxProduct[] }>(xboxSearchUrl(term));
        if (answer.ok) results = mapXboxSearch(answer.data?.Products ?? []);
      }
      if (results === null) {
        const stale = await cacheGet<GameSearchResult[]>(key, true);
        await cachePut(key, stale ?? [], FAILURE_TTL_HOURS);
        return stale ?? [];
      }
      await cachePut(key, results, SEARCH_TTL_HOURS);
      return results;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

/**
 * Search inside one platform: games of the generic answer that are on the
 * platform's curated list first, then the platform store's own answer, then
 * the rest. One card per game whatever the spelling.
 */
export async function searchPlatformGames(platform: Platform, input: string): Promise<GameSearchResult[]> {
  const term = sanitizeGameName(input);
  if (!term) return [];
  const [generic, store] = await Promise.all([searchGames(term), withinBudget(storeSearch(platform, term), 4_000, [])]);
  const own = new Set(POPULAR_BY_PLATFORM[platform].map(gameKey));
  const ordered = [...generic.filter((game) => own.has(gameKey(game.name))), ...store, ...generic.filter((game) => !own.has(gameKey(game.name)))];
  const merged: GameSearchResult[] = [];
  const position = new Map<string, number>();
  for (const game of ordered) {
    const key = gameKey(game.name);
    const at = position.get(key);
    if (at === undefined) {
      position.set(key, merged.length);
      merged.push(game);
    } else if (!merged[at].backgroundImage && game.backgroundImage) {
      merged[at] = { ...merged[at], backgroundImage: game.backgroundImage };
    }
  }
  return merged.slice(0, MAX_RESULTS);
}

/** "Popular on <platform>": the live list for Steam, the curated one with covers elsewhere. */
export async function popularPlatformGames(platform: Platform): Promise<GameSearchResult[]> {
  if (platform === "Steam") {
    const live = await popularGames().catch(() => []);
    if (live.length >= 6) return live;
  }
  const key = `ppopular:v1:${platform}`;
  const cached = await cacheGet<GameSearchResult[]>(key);
  if (cached?.length) return cached;
  // Under the catalog's own titles, so a suggestion saves the same name search does.
  const titles = POPULAR_BY_PLATFORM[platform].slice(0, POPULAR_SHOWN).map(canonicalTitle);
  const started = Date.now();
  const covers = await Promise.all(
    titles.map((name) => withinBudget(resolveCover(name).catch(() => null), Math.max(200, COVER_BUDGET_MS - (Date.now() - started)), undefined)),
  );
  const games = titles.map((name, index): GameSearchResult => {
    const cover = covers[index];
    return { id: cover?.steamAppId ?? titleId(name), name, backgroundImage: sanitizeCoverUrl(cover?.coverUrl), released: null, source: cover?.steamAppId ? "steam" : "catalog", steamAppId: cover?.steamAppId ?? null };
  });
  // A list with lookups still running is kept only briefly, so the covers show up on the next open.
  const complete = covers.every((cover) => cover !== undefined);
  await cachePut(key, games, complete ? POPULAR_TTL_HOURS : FAILURE_TTL_HOURS);
  return games;
}

// ── Bulk paste ─────────────────────────────────────────────────────────────

function compact(name: string): string {
  return gameKey(canonicalTitle(name)).replace(/\s+/g, "");
}

/** How well a catalog result stands for a typed line: 3 the same game, 2 the typed words are part of its name, 0 not it. */
function closeness(candidate: string, typed: string): number {
  const a = compact(candidate);
  const b = compact(typed);
  if (!a || !b) return 0;
  if (a === b) return 3;
  // "witcher 3" for "The Witcher 3: Wild Hunt": at least five characters, so "it" never claims "It Takes Two".
  if (b.length >= 5 && (a.startsWith(b) || a.includes(b))) return 2;
  return 0;
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
}

/**
 * The catalog game each pasted line stands for. A line the alias table knows
 * ("гта 5", "кс2") is that game; otherwise the closest search result when it
 * is the same title or contains it. Lines that match nothing come back with
 * `game: null`, and the client offers to add them as typed.
 */
export async function matchGameList(names: string[], platform: Platform | null): Promise<BulkMatchItem[]> {
  return mapLimit(names, 4, async (input): Promise<BulkMatchItem> => {
    const results = await (platform ? searchPlatformGames(platform, input) : searchGames(input)).catch(() => []);
    let best: GameSearchResult | null = null;
    let bestScore = 0;
    for (const game of results) {
      const score = closeness(game.name, input);
      if (score > bestScore) {
        best = game;
        bestScore = score;
      }
    }
    return { input, game: best };
  });
}
