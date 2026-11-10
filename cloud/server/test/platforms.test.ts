// Per-platform libraries against a real PostgreSQL database: handle validation, one game
// list per platform, bulk matching of pasted titles, copying between platforms, who sees
// the handles, the Xbox import (OpenXBL behind a mocked fetch), and what migration
// 007_platform_accounts.sql does to profiles saved before it.
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.PUBLIC_URL = "https://unishare.test";
process.env.TELEGRAM_BOT_MODE = "off";
process.env.DEV_AUTH = "1";
process.env.STORAGE_LOCAL_DIR = `/tmp/unishare-platforms-test-${process.pid}`;
process.env.COVER_ENRICHMENT = "0";
process.env.RAWG_API_KEY = "";
process.env.OPENXBL_API_KEY = "openxbl-test-key";

const hasDatabase = Boolean(process.env.DATABASE_URL);
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const BEFORE_007 = ["001_init.sql", "002_seed_stories.sql", "003_story_palette.sql", "004_admin.sql", "005_steam.sql", "006_security.sql"];

type App = Awaited<ReturnType<typeof import("../src/app").buildApp>>;
let app: App;
let pool: typeof import("../src/db").pool;
let config: typeof import("../src/config").config;
let shared: typeof import("@unishare/shared");
let platforms: typeof import("../src/routes/platforms");
let catalog: typeof import("../src/platform-catalog");

const realFetch = globalThis.fetch;

/** Profiles as they looked before migration 007, keyed by a label. */
const legacy: Record<string, string> = {};

before(async () => {
  shared = await import("@unishare/shared");
  if (!hasDatabase) return;
  ({ pool } = await import("../src/db"));
  await pool.query(`drop schema public cascade; create schema public;`);

  // A database that already has 001–006 and profiles saved by earlier clients.
  await pool.query(`create table schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  for (const file of BEFORE_007) {
    await pool.query(await readFile(join(MIGRATIONS, file), "utf8"));
    await pool.query(`insert into schema_migrations (name) values ($1)`, [file]);
  }
  const insert = async (label: string, platformList: string[], games: string[], platformGames: Record<string, string[]>) => {
    const row = await pool.query<{ uid: string }>(
      `insert into users (username, platforms, games, platform_games, onboarding_complete)
       values ($1, $2, $3, $4::jsonb, true) returning uid`,
      [`legacy_${label}`, platformList, games, JSON.stringify(platformGames)],
    );
    legacy[label] = row.rows[0].uid;
  };
  // Every game already sits in a platform list.
  await insert("tidy", ["Steam", "Xbox"], ["Dota 2", "Halo Infinite"], { Steam: ["Dota 2"], Xbox: ["Halo Infinite"] });
  // Games only in users.games; the first platform in catalog order is PlayStation.
  await insert("orphans", ["Xbox", "PlayStation"], ["Elden Ring", "astro bot", "Hades"], { Xbox: ["ELDEN RING"] });
  // No platform at all.
  await insert("bare", [], ["Minecraft"], {});
  // A full list takes no more games.
  const thirty = Array.from({ length: 30 }, (_, index) => `Game ${index + 1}`);
  await insert("full", ["Steam"], [...thirty, "One More"], { Steam: thirty });
  await insert("empty", ["Nintendo"], [], {});

  const sql = await readFile(join(MIGRATIONS, "007_platform_accounts.sql"), "utf8");
  await pool.query(sql);
  // Applying it twice must change nothing.
  const once = (await pool.query(`select uid, platforms, platform_games from users order by uid`)).rows;
  await pool.query(sql);
  assert.deepEqual((await pool.query(`select uid, platforms, platform_games from users order by uid`)).rows, once);
  await pool.query(`insert into schema_migrations (name) values ('007_platform_accounts.sql')`);

  // Whatever comes after 007 is applied the usual way.
  const { migrate } = await import("../src/migrate");
  await migrate(() => undefined);
  ({ config } = await import("../src/config"));
  platforms = await import("../src/routes/platforms");
  catalog = await import("../src/platform-catalog");
  const { buildApp } = await import("../src/app");
  app = await buildApp();
});

after(async () => {
  if (!hasDatabase) return;
  await app.close();
  await pool.end();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  platforms?.clearXboxCache();
});

// ── Helpers ────────────────────────────────────────────────────────────────

interface Call {
  url: URL;
  headers: Record<string, string>;
}

/** The handler returns a JSON body, a Response, or undefined for 404; throwing is a network error. */
function mockFetch(handler: (call: Call) => unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call = { url, headers: (init?.headers ?? {}) as Record<string, string> };
    calls.push(call);
    const reply = handler(call);
    if (reply instanceof Response) return reply;
    if (reply === undefined) return new Response("not found", { status: 404 });
    return Response.json(reply);
  }) as typeof fetch;
  return calls;
}

async function call<T = any>(method: string, url: string, token?: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await app.inject({
    method: method as "GET",
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body as Record<string, unknown> | undefined,
  });
  const json = response.headers["content-type"]?.toString().includes("application/json");
  return { status: response.statusCode, body: json && response.body ? (JSON.parse(response.body) as T) : (undefined as T) };
}

let userCounter = 0;
/** A signed-in player with a finished profile. */
async function player(platformList: string[] = ["Steam"]): Promise<{ token: string; uid: string; username: string }> {
  const name = `libuser${++userCounter}`;
  const response = await call("POST", "/api/auth/dev", undefined, { name });
  assert.equal(response.status, 200);
  const token = response.body.token as string;
  const username = `lib_player_${userCounter}`;
  const saved = await call("PATCH", "/api/me", token, { username, platforms: platformList, onboardingComplete: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return { token, uid: response.body.profile.uid, username };
}

async function match(a: { token: string; uid: string }, b: { token: string; uid: string }): Promise<string> {
  await call("POST", "/api/feed/swipe", a.token, { targetId: b.uid, kind: "teammates", decision: "like" });
  const request = (await call<{ id: string }[]>("GET", "/api/requests", b.token)).body[0];
  const accepted = await call<{ chatId: string }>("POST", `/api/requests/${request.id}/accept`, b.token);
  assert.equal(accepted.status, 200);
  return accepted.body.chatId;
}

const enc = encodeURIComponent;

// ── Validation ─────────────────────────────────────────────────────────────

test("handles: every platform's format, normalized", () => {
  const ok = (platform: string, input: string, stored: string) => assert.equal(shared.normalizePlatformHandle(platform as "Xbox", input), stored, `${platform}: ${input}`);
  const bad = (platform: string, input: unknown) => assert.equal(shared.normalizePlatformHandle(platform as "Xbox", input), null, `${platform}: ${String(input)}`);

  ok("PlayStation", "  Kratos_1987 ", "Kratos_1987");
  ok("PlayStation", "a-b", "a-b");
  for (const input of ["ab", "1kratos", "kratos!", "a".repeat(17), "кратос", "", 42, null]) bad("PlayStation", input);

  ok("Xbox", "Major Nelson", "Major Nelson");
  ok("Xbox", "NovaSniper#2231", "NovaSniper#2231");
  ok("Xbox", "  Master   Chief ", "Master Chief");
  for (const input of ["1up", "name_with_underscore", "a".repeat(16), "Thirteen chars#1234", "Nova #2231", "Nova#12"]) bad("Xbox", input);

  ok("Nintendo", "SW-1234-5678-9012", "SW-1234-5678-9012");
  ok("Nintendo", "123456789012", "SW-1234-5678-9012");
  ok("Nintendo", "sw 1234 5678 9012", "SW-1234-5678-9012");
  for (const input of ["SW-1234-5678-901", "SW-1234-5678-90123", "1234-5678-901a", "friend"]) bad("Nintendo", input);

  ok("Epic Games", "Ninja.TTV", "Ninja.TTV");
  ok("Epic Games", "Иван Геймер", "Иван Геймер");
  for (const input of ["ab", "a".repeat(17), "name@mail", " "]) bad("Epic Games", input);

  ok("Steam", "https://steamcommunity.com/id/gaben/", "gaben");
  ok("Steam", "steamcommunity.com/profiles/76561198000000001", "76561198000000001");
  ok("Steam", "gaben", "gaben");
  for (const input of ["https://example.com/id/gaben", "a", "12345"]) bad("Steam", input);

  assert.equal(shared.formatHandleInput("Nintendo", "12345678"), "SW-1234-5678");
  assert.equal(shared.formatHandleInput("Nintendo", "SW-1234-5678-9012-99"), "SW-1234-5678-9012");
  assert.equal(shared.formatHandleInput("Nintendo", ""), "");
  assert.equal(shared.formatHandleInput("PlayStation", "Kratos"), "Kratos");
  assert.equal(shared.platformHandleUrl("Steam", "gaben"), "https://steamcommunity.com/id/gaben");
  assert.equal(shared.platformHandleUrl("Steam", "76561198000000001"), "https://steamcommunity.com/profiles/76561198000000001");
  assert.equal(shared.platformHandleUrl("Xbox", "Major Nelson"), null);
  assert.equal(shared.isHandlePlatform("PC"), false);
});

test("pasted lists: one title per line, markers and playtime tails removed, 60 at most", () => {
  assert.deepEqual(shared.parseGameList("1. Elden Ring\n- Hades II — 12 h\n• гта 5\n\nElden Ring\nx\n3) Halo Infinite | 40 hours"), [
    "Elden Ring",
    "Hades II",
    "гта 5",
    "Halo Infinite",
  ]);
  assert.deepEqual(shared.parseGameList("Dota 2; Counter-Strike 2\tApex Legends"), ["Dota 2", "Counter-Strike 2", "Apex Legends"]);
  assert.equal(shared.parseGameList(Array.from({ length: 90 }, (_, index) => `Game number ${index}`).join("\n")).length, shared.BULK_MATCH_MAX);
  // Every platform has suggestions of its own, and all of them are valid game names.
  for (const platform of shared.PLATFORMS) {
    const list = shared.POPULAR_BY_PLATFORM[platform];
    assert.ok(list.length >= 12, platform);
    assert.equal(new Set(list.map(shared.normalizeGameName)).size, list.length, platform);
    for (const name of list) assert.equal(shared.sanitizeGameName(name), name);
  }
});

// ── Migration ──────────────────────────────────────────────────────────────

test("migration 007: games outside every platform list move to the first platform; tidy profiles are untouched", { skip: !hasDatabase }, async () => {
  const read = async (label: string) =>
    (await pool.query<{ platforms: string[]; games: string[]; platform_games: Record<string, string[]> }>(`select platforms, games, platform_games from users where uid = $1`, [legacy[label]])).rows[0];

  const tidy = await read("tidy");
  assert.deepEqual(tidy.platform_games, { Steam: ["Dota 2"], Xbox: ["Halo Infinite"] });
  assert.deepEqual(tidy.platforms, ["Steam", "Xbox"]);

  // "Elden Ring" is already on Xbox (another case); the other two go to PlayStation, in order.
  const orphans = await read("orphans");
  assert.deepEqual(orphans.platform_games, { Xbox: ["ELDEN RING"], PlayStation: ["astro bot", "Hades"] });
  assert.deepEqual(orphans.platforms, ["Xbox", "PlayStation"]);
  assert.deepEqual(orphans.games, ["Elden Ring", "astro bot", "Hades"]);

  const bare = await read("bare");
  assert.deepEqual(bare.platform_games, { PC: ["Minecraft"] });
  assert.deepEqual(bare.platforms, ["PC"]);

  const full = await read("full");
  assert.equal(full.platform_games.Steam.length, 30);
  assert.ok(!full.platform_games.Steam.includes("One More"));

  assert.deepEqual((await read("empty")).platform_games, {});

  // The table exists, accepts the handle platforms only, and goes away with its user.
  await pool.query(`insert into platform_accounts (user_id, platform, handle) values ($1, 'Xbox', 'Major Nelson')`, [legacy.tidy]);
  await assert.rejects(pool.query(`insert into platform_accounts (user_id, platform, handle) values ($1, 'PC', 'nope')`, [legacy.tidy]), /check/);
  await pool.query(`delete from users where uid = $1`, [legacy.tidy]);
  assert.equal((await pool.query(`select 1 from platform_accounts where user_id = $1`, [legacy.tidy])).rowCount, 0);

  // A migrated profile is a normal one for the API: the moved games show under their platform.
  const viewer = await player();
  const card = await call("GET", `/api/users/${legacy.orphans}`, viewer.token);
  assert.equal(card.status, 200);
  assert.deepEqual(card.body.profile.platformGames.PlayStation.map((game: { name: string }) => game.name), ["astro bot", "Hades"]);
});

// ── Handles ────────────────────────────────────────────────────────────────

test("handles: set, replace and remove; invalid values and platforms without a handle are refused", { skip: !hasDatabase }, async () => {
  const me = await player(["PlayStation", "Nintendo"]);
  assert.deepEqual((await call("GET", "/api/me", me.token)).body.platformAccounts, []);

  const psn = await call("PUT", `/api/me/platform-accounts/PlayStation`, me.token, { handle: " Kratos_1987 " });
  assert.equal(psn.status, 200);
  assert.deepEqual(psn.body.platformAccounts, [{ platform: "PlayStation", handle: "Kratos_1987", url: null, verified: false }]);

  const code = await call("PUT", `/api/me/platform-accounts/Nintendo`, me.token, { handle: "1234 5678 9012" });
  assert.deepEqual(code.body.platformAccounts.map((account: { handle: string }) => account.handle), ["SW-1234-5678-9012", "Kratos_1987"]);
  const steam = await call("PUT", `/api/me/platform-accounts/Steam`, me.token, { handle: "https://steamcommunity.com/id/gaben" });
  assert.deepEqual(steam.body.platformAccounts[0], { platform: "Steam", handle: "gaben", url: "https://steamcommunity.com/id/gaben", verified: false });
  const epic = await call("PUT", `/api/me/platform-accounts/${enc("Epic Games")}`, me.token, { handle: "Ninja.TTV" });
  assert.equal(epic.status, 200);
  assert.equal(epic.body.platformAccounts.length, 4);

  // One handle per platform: a second PUT replaces it.
  const replaced = await call("PUT", `/api/me/platform-accounts/PlayStation`, me.token, { handle: "Atreus" });
  assert.equal(replaced.body.platformAccounts.find((account: { platform: string }) => account.platform === "PlayStation").handle, "Atreus");
  assert.equal((await pool.query(`select count(*)::int as count from platform_accounts where user_id = $1`, [me.uid])).rows[0].count, 4);

  for (const [platform, handle] of [["PlayStation", "1x"], ["Nintendo", "SW-12"], ["Xbox", "bad_tag"], ["PlayStation", 7], ["PlayStation", undefined]] as const) {
    const refused = await call("PUT", `/api/me/platform-accounts/${platform}`, me.token, { handle });
    assert.equal(refused.status, 400, `${platform}: ${String(handle)}`);
    assert.equal(refused.body.code, "invalid_handle");
  }
  for (const platform of ["PC", "Mobile", "Dreamcast"]) {
    assert.equal((await call("PUT", `/api/me/platform-accounts/${platform}`, me.token, { handle: "Player1" })).status, 404, platform);
    assert.equal((await call("DELETE", `/api/me/platform-accounts/${platform}`, me.token)).status, 404, platform);
  }
  assert.equal((await call("PUT", `/api/me/platform-accounts/Xbox`, undefined, { handle: "Major Nelson" })).status, 401);

  // A handle is public text for matches: the content rules apply.
  await pool.query(`insert into content_rules (category, pattern) values ('abuse', 'forbiddentag')`);
  try {
    const blocked = await call("PUT", `/api/me/platform-accounts/Xbox`, me.token, { handle: "ForbiddenTag" });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.code, "content_blocked");
  } finally {
    await pool.query(`delete from content_rules where pattern = 'forbiddentag'`);
  }

  const removed = await call("DELETE", `/api/me/platform-accounts/PlayStation`, me.token);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.platformAccounts.map((account: { platform: string }) => account.platform), ["Steam", "Epic Games", "Nintendo"]);
  // Removing a handle that is not there is not an error.
  assert.equal((await call("DELETE", `/api/me/platform-accounts/PlayStation`, me.token)).status, 200);
});

test("handles are shown to the owner and to matches only, and never in lists of cards", { skip: !hasDatabase }, async () => {
  const owner = await player(["PlayStation"]);
  const stranger = await player(["PlayStation"]);
  const friend = await player(["PlayStation"]);
  await call("PUT", `/api/me/platform-accounts/PlayStation`, owner.token, { handle: "Kratos_1987" });
  await call("PUT", `/api/me/platform-games/PlayStation`, owner.token, { games: ["God of War Ragnarok"] });

  const own = await call("GET", `/api/users/${owner.uid}`, owner.token);
  assert.deepEqual(own.body.profile.platformAccounts, [{ platform: "PlayStation", handle: "Kratos_1987", url: null, verified: false }]);

  const seenByStranger = await call("GET", `/api/users/${owner.uid}`, stranger.token);
  assert.equal(seenByStranger.status, 200);
  assert.equal(seenByStranger.body.profile.platformAccounts, undefined);
  assert.ok(!JSON.stringify(seenByStranger.body).includes("Kratos_1987"));

  // A like alone is not a match.
  await call("POST", "/api/feed/swipe", stranger.token, { targetId: owner.uid, kind: "teammates", decision: "like" });
  assert.equal((await call("GET", `/api/users/${owner.uid}`, stranger.token)).body.profile.platformAccounts, undefined);

  const chatId = await match(friend, owner);
  const seenByFriend = await call("GET", `/api/users/${owner.uid}`, friend.token);
  assert.deepEqual(seenByFriend.body.profile.platformAccounts, [{ platform: "PlayStation", handle: "Kratos_1987", url: null, verified: false }]);
  // The friend has no handles: an empty list, not someone else's.
  assert.deepEqual((await call("GET", `/api/users/${friend.uid}`, owner.token)).body.profile.platformAccounts, []);

  // Cards in the feed, search, players of a game, chats and requests carry no handles.
  for (const url of ["/api/feed?kind=teammates&limit=20&exclude=", `/api/search?q=${owner.username}`, `/api/players?game=${enc("God of War Ragnarok")}`, "/api/chats", `/api/chats/${chatId}`]) {
    const list = await call("GET", url, friend.token);
    assert.equal(list.status, 200, url);
    assert.ok(!JSON.stringify(list.body).includes("Kratos_1987"), url);
  }

  // The owner removes the chat: the handle is hidden again.
  assert.equal((await call("DELETE", `/api/chats/${chatId}`, owner.token)).status, 200);
  assert.equal((await call("GET", `/api/users/${owner.uid}`, friend.token)).body.profile.platformAccounts, undefined);
  // The friend writing into the chat brings it back to the owner's list, but not the handle.
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, friend.token, { text: "still there?" })).status, 200);
  assert.equal((await call("GET", `/api/users/${owner.uid}`, friend.token)).body.profile.platformAccounts, undefined);
  // The owner answering shares it again.
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, owner.token, { text: "yes" })).status, 200);
  assert.equal((await call("GET", `/api/users/${owner.uid}`, friend.token)).body.profile.platformAccounts.length, 1);

  // Switching PlayStation off takes the PSN ID down, for the owner and for matches.
  await call("PATCH", "/api/me", owner.token, { platforms: ["PlayStation", "Steam"] });
  await call("PUT", `/api/me/platform-accounts/Steam`, owner.token, { handle: "gaben" });
  const switched = await call("PATCH", "/api/me", owner.token, { platforms: ["Steam"] });
  assert.equal(switched.status, 200);
  assert.deepEqual(switched.body.platformAccounts.map((account: { platform: string }) => account.platform), ["Steam"]);
  const after = JSON.stringify((await call("GET", `/api/users/${owner.uid}`, friend.token)).body);
  assert.ok(!after.includes("Kratos_1987"), after);
  // A handle set for a platform the card does not list is not shown to matches either.
  await call("PUT", `/api/me/platform-accounts/Xbox`, owner.token, { handle: "Major Nelson" });
  assert.deepEqual(
    (await call("GET", `/api/users/${owner.uid}`, friend.token)).body.profile.platformAccounts.map((account: { platform: string }) => account.platform),
    ["Steam"],
  );
});

// ── Game lists ─────────────────────────────────────────────────────────────

test("one list per platform: replace, add without duplicates, the limit, and what the card shows", { skip: !hasDatabase }, async () => {
  const me = await player(["Steam"]);
  const steam = await call("PUT", `/api/me/platform-games/Steam`, me.token, { games: ["Dota 2", "Counter-Strike 2", "dota 2", "x"] });
  assert.equal(steam.status, 200);
  assert.deepEqual(steam.body.platformGames, { Steam: ["Dota 2", "Counter-Strike 2"] });

  // Another platform's list is its own; the platform is switched on with its first game.
  const cover = "https://www.nintendo.com/eu/media/images/zelda.jpg";
  const nintendo = await call("PUT", `/api/me/platform-games/Nintendo`, me.token, {
    games: [{ name: "The Legend of Zelda: Tears of the Kingdom", coverUrl: cover }, { name: "Splatoon 3", coverUrl: "https://evil.example/track.png" }],
  });
  assert.deepEqual(nintendo.body.platforms, ["Steam", "Nintendo"]);
  assert.deepEqual(nintendo.body.platformGames.Steam, ["Dota 2", "Counter-Strike 2"]);
  assert.deepEqual(nintendo.body.platformGames.Nintendo, ["The Legend of Zelda: Tears of the Kingdom", "Splatoon 3"]);
  assert.deepEqual(nintendo.body.games, ["Dota 2", "Counter-Strike 2", "The Legend of Zelda: Tears of the Kingdom", "Splatoon 3"]);
  // Covers only from the art hosts.
  assert.equal(nintendo.body.gameMetadata[shared.normalizeGameName("The Legend of Zelda: Tears of the Kingdom")].coverUrl, cover);
  assert.equal(nintendo.body.gameMetadata[shared.normalizeGameName("Splatoon 3")].coverUrl, null);

  // Adding skips games the list already has, whatever the spelling.
  const added = await call("POST", `/api/me/platform-games/Steam`, me.token, { games: ["Counter Strike 2", "Apex Legends™", "Apex Legends", "Rust"] });
  assert.equal(added.status, 200);
  assert.equal(added.body.added, 2);
  assert.equal(added.body.skipped, 0);
  assert.deepEqual(added.body.profile.platformGames.Steam, ["Dota 2", "Counter-Strike 2", "Apex Legends™", "Rust"]);

  // The list holds 30 games; the rest is reported, not saved.
  const many = await call("POST", `/api/me/platform-games/Steam`, me.token, { games: Array.from({ length: 40 }, (_, index) => `Filler Game ${index + 1}`) });
  assert.equal(many.body.added, 26);
  assert.equal(many.body.skipped, 14);
  assert.equal(many.body.profile.platformGames.Steam.length, shared.LIMITS.gamesPerPlatform);
  assert.equal(many.body.profile.platformGames.Nintendo.length, 2);

  // Other players see the games grouped by platform, and the game search finds the owner by either list.
  const viewer = await player();
  const card = (await call("GET", `/api/users/${me.uid}`, viewer.token)).body.profile;
  assert.deepEqual(card.platforms, ["Steam", "Nintendo"]);
  assert.equal(card.platformGames.Nintendo[0].coverUrl, cover);
  const players = await call<{ uid: string }[]>("GET", `/api/players?game=${enc("Splatoon 3")}`, viewer.token);
  assert.ok(players.body.some((item) => item.uid === me.uid));

  // An empty list removes the platform's games but keeps the platform.
  const cleared = await call("PUT", `/api/me/platform-games/Nintendo`, me.token, { games: [] });
  assert.equal(cleared.body.platformGames.Nintendo, undefined);
  assert.deepEqual(cleared.body.platforms, ["Steam", "Nintendo"]);
  assert.ok(!cleared.body.games.includes("Splatoon 3"));

  assert.equal((await call("PUT", `/api/me/platform-games/Dreamcast`, me.token, { games: ["Shenmue"] })).status, 404);
  assert.equal((await call("PUT", `/api/me/platform-games/Steam`, me.token, { games: "Dota 2" })).status, 400);
  assert.equal((await call("POST", `/api/me/platform-games/Steam`, me.token, { games: [] })).status, 400);
  assert.equal((await call("POST", `/api/me/platform-games/Steam`, undefined, { games: ["Dota 2"] })).status, 401);

  // Game names are public text: a new name the content rules reject is refused.
  await pool.query(`insert into content_rules (category, pattern) values ('abuse', 'forbiddengame')`);
  try {
    const blocked = await call("POST", `/api/me/platform-games/Xbox`, me.token, { games: ["ForbiddenGame 2"] });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.code, "content_blocked");
  } finally {
    await pool.query(`delete from content_rules where pattern = 'forbiddengame'`);
  }
});

test("artwork of games that left every list is dropped, so the profile row stays bounded", { skip: !hasDatabase }, async () => {
  const me = await player(["PC"]);
  await call("PATCH", "/api/me", me.token, { wantedGames: ["Hades II"], gameMetadata: { x: { name: "Hades II", coverUrl: null } } });
  const cover = `https://cdn.akamai.steamstatic.com/${"a".repeat(1900)}.jpg`;
  for (let round = 0; round < 5; round += 1) {
    const games = Array.from({ length: 30 }, (_, index) => ({ name: `Round ${round} Game ${index}`, coverUrl: cover }));
    assert.equal((await call("PUT", `/api/me/platform-games/PC`, me.token, { games })).status, 200);
  }
  const keys = Object.keys((await pool.query(`select game_metadata from users where uid = $1`, [me.uid])).rows[0].game_metadata);
  assert.equal(keys.length, 31);
  assert.ok(keys.includes(shared.normalizeGameName("Hades II")), "a wanted game keeps its entry");
  assert.ok(keys.every((key) => key === "hades ii" || key.startsWith("round 4 ")), keys.join());
});

test("copy between platforms adds what is missing and keeps the source", { skip: !hasDatabase }, async () => {
  const me = await player(["Steam", "Xbox"]);
  await call("PUT", `/api/me/platform-games/Steam`, me.token, { games: [{ name: "Elden Ring", steamAppId: 1245620 }, "Forza Horizon 5", "Hades"] });
  await call("PUT", `/api/me/platform-games/Xbox`, me.token, { games: ["Halo Infinite", "ELDEN RING"] });

  const copied = await call("POST", `/api/me/platform-games/Xbox/copy`, me.token, { from: "Steam" });
  assert.equal(copied.status, 200);
  assert.equal(copied.body.added, 2);
  assert.equal(copied.body.skipped, 0);
  assert.deepEqual(copied.body.profile.platformGames.Xbox, ["Halo Infinite", "ELDEN RING", "Forza Horizon 5", "Hades"]);
  assert.deepEqual(copied.body.profile.platformGames.Steam, ["Elden Ring", "Forza Horizon 5", "Hades"]);
  // The artwork is shared by name, so the copies show it too.
  assert.equal(copied.body.profile.gameMetadata[shared.normalizeGameName("Elden Ring")].steamAppId, 1245620);

  // Copying again adds nothing; a platform without games gets the whole list and is switched on.
  assert.equal((await call("POST", `/api/me/platform-games/Xbox/copy`, me.token, { from: "Steam" })).body.added, 0);
  const toPlayStation = await call("POST", `/api/me/platform-games/PlayStation/copy`, me.token, { from: "Xbox" });
  assert.equal(toPlayStation.body.added, 4);
  assert.deepEqual(toPlayStation.body.profile.platforms, ["Steam", "PlayStation", "Xbox"]);

  for (const from of ["Xbox", "Dreamcast", undefined]) {
    const refused = await call("POST", `/api/me/platform-games/Xbox/copy`, me.token, { from });
    assert.equal(refused.status, 400, String(from));
    assert.equal(refused.body.code, "invalid_platform");
  }
  // An empty source is not an error.
  assert.equal((await call("POST", `/api/me/platform-games/Xbox/copy`, me.token, { from: "Mobile" })).body.added, 0);
});

// ── Catalog ────────────────────────────────────────────────────────────────

test("bulk match: aliases, exact titles and unknown lines; limits", { skip: !hasDatabase }, async () => {
  const me = await player();
  // No store answers: the alias table and the offline catalog do the matching.
  mockFetch(() => undefined);
  const lines = ["гта 5", "elden ring", "Zelda Tears of the Kingdom", "кс2", "witcher 3", "Qwertyuiop Simulator 9000", "it"];
  const response = await call("POST", "/api/games/match", me.token, { names: lines, platform: "PlayStation" });
  assert.equal(response.status, 200);
  const matched = Object.fromEntries(response.body.items.map((item: { input: string; game: { name: string } | null }) => [item.input, item.game?.name ?? null]));
  assert.deepEqual(matched, {
    "гта 5": "Grand Theft Auto V",
    "elden ring": "Elden Ring",
    "Zelda Tears of the Kingdom": "The Legend of Zelda: Tears of the Kingdom",
    "кс2": "Counter-Strike 2",
    "witcher 3": "The Witcher 3: Wild Hunt",
    "Qwertyuiop Simulator 9000": null,
    it: null,
  });
  // Nothing is saved by matching.
  assert.deepEqual((await call("GET", "/api/me", me.token)).body.platformGames, {});

  assert.deepEqual((await call("POST", "/api/games/match", me.token, { names: [] })).body, { items: [] });
  assert.equal((await call("POST", "/api/games/match", me.token, { names: "Elden Ring" })).status, 400);
  assert.equal((await call("POST", "/api/games/match", me.token, { names: ["Elden Ring"], platform: "Dreamcast" })).body.code, "invalid_platform");
  const tooMany = await call("POST", "/api/games/match", me.token, { names: Array.from({ length: 61 }, (_, index) => `Game ${index}`) });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body.code, "too_many_titles");
  assert.equal((await call("POST", "/api/games/match", undefined, { names: ["Elden Ring"] })).status, 401);

  // Ten pastes per ten minutes for one account.
  const spammer = await player();
  for (let index = 0; index < 10; index++) assert.equal((await call("POST", "/api/games/match", spammer.token, { names: ["Elden Ring"] })).status, 200);
  assert.equal((await call("POST", "/api/games/match", spammer.token, { names: ["Elden Ring"] })).status, 429);
});

test("each platform has its own popular list and search", { skip: !hasDatabase }, async () => {
  const me = await player();
  const calls = mockFetch((request) => {
    if (request.url.hostname === "searching.nintendo-europe.com") {
      return {
        response: {
          docs: [
            { title: "Kirby™ Air Riders", image_url_h2x1_s: "https://www.nintendo.com/eu/media/images/kirby.jpg", dates_released_dts: ["2025-11-20T00:00:00Z"] },
            { title: "Mario Kart World", image_url_sq_s: "//www.nintendo.com/eu/media/images/mkw.jpg" },
            { title: "Kirby Air Riders Season Pass", image_url_h2x1_s: "https://www.nintendo.com/eu/media/images/pass.jpg" },
            { title: "Tracked Game", image_url_h2x1_s: "https://evil.example/pixel.png" },
          ],
        },
      };
    }
    if (request.url.hostname === "displaycatalog.mp.microsoft.com") {
      return {
        Products: [
          { ProductKind: "Game", LocalizedProperties: [{ ProductTitle: "Halo Infinite", Images: [{ ImagePurpose: "Poster", Uri: "//store-images.s-microsoft.com/image/apps.1.poster" }, { ImagePurpose: "SuperHeroArt", Uri: "//store-images.s-microsoft.com/image/apps.1.hero" }] }] },
          { ProductKind: "Durable", LocalizedProperties: [{ ProductTitle: "Halo Infinite Credits" }] },
        ],
      };
    }
    return undefined;
  });

  const nintendo = await call<{ name: string; backgroundImage: string | null }[]>("GET", `/api/platforms/Nintendo/popular`, me.token);
  assert.equal(nintendo.status, 200);
  assert.deepEqual(nintendo.body.map((game) => shared.normalizeGameName(game.name)), shared.POPULAR_BY_PLATFORM.Nintendo.slice(0, 18).map(shared.normalizeGameName));
  assert.equal(nintendo.body[0].name, "Mario Kart World");
  const mobile = await call<{ name: string }[]>("GET", `/api/platforms/Mobile/popular`, me.token);
  assert.equal(mobile.body[0].name, "Brawl Stars");
  assert.notDeepEqual(mobile.body.map((game) => game.name), nintendo.body.map((game) => game.name));
  assert.equal((await call("GET", `/api/platforms/Dreamcast/popular`, me.token)).status, 404);
  assert.equal((await call("GET", `/api/platforms/Nintendo/popular`)).status, 401);

  // Nintendo search asks the eShop: its own titles, without add-ons, covers from the art hosts only.
  const kirby = await call<{ name: string; backgroundImage: string | null; released: string | null }[]>("GET", `/api/platforms/Nintendo/search?q=kirby%20air`, me.token);
  assert.equal(kirby.status, 200);
  const found = Object.fromEntries(kirby.body.map((game) => [game.name, game]));
  assert.equal(found["Kirby Air Riders"].backgroundImage, "https://www.nintendo.com/eu/media/images/kirby.jpg");
  assert.equal(found["Kirby Air Riders"].released, "2025-11-20");
  assert.equal(found["Mario Kart World"].backgroundImage, "https://www.nintendo.com/eu/media/images/mkw.jpg");
  assert.equal(found["Tracked Game"].backgroundImage, null);
  assert.equal(found["Kirby Air Riders Season Pass"], undefined);
  const eshopCalls = calls.filter((request) => request.url.hostname === "searching.nintendo-europe.com").length;
  assert.equal(eshopCalls, 1);
  // The answer is cached: the same search does not ask the eShop again.
  await call("GET", `/api/platforms/Nintendo/search?q=kirby%20air`, me.token);
  assert.equal(calls.filter((request) => request.url.hostname === "searching.nintendo-europe.com").length, 1);

  const halo = await call<{ name: string; backgroundImage: string | null }[]>("GET", `/api/platforms/Xbox/search?q=halo%20inf`, me.token);
  const haloGame = halo.body.find((game) => game.name === "Halo Infinite");
  assert.equal(haloGame?.backgroundImage, "https://store-images.s-microsoft.com/image/apps.1.hero?w=616");
  assert.ok(!halo.body.some((game) => game.name.includes("Credits")));

  // A platform without a store search of its own puts its own games first; a Cyrillic query never reaches the stores.
  const before = calls.length;
  const zelda = await call<{ name: string }[]>("GET", `/api/platforms/Nintendo/search?q=${enc("зельда")}`, me.token);
  assert.ok(zelda.body.some((game) => game.name.startsWith("The Legend of Zelda")));
  assert.ok(!calls.slice(before).some((request) => request.url.hostname === "searching.nintendo-europe.com"));
  const playstation = await call<{ name: string }[]>("GET", `/api/platforms/PlayStation/search?q=god%20of%20war`, me.token);
  assert.equal(playstation.body[0].name, "God of War Ragnarök");
  // Suggestions carry the same title, so both ways of picking save one name.
  const popular = await call<{ name: string }[]>("GET", `/api/platforms/PlayStation/popular`, me.token);
  assert.ok(popular.body.some((game) => game.name === "God of War Ragnarök"));
  assert.ok(!calls.some((request) => request.url.hostname.includes("playstation")));

  // The store is down: the generic answer still comes.
  mockFetch((request) => {
    if (request.url.hostname === "searching.nintendo-europe.com") throw new Error("down");
    return undefined;
  });
  const fallback = await call<{ name: string }[]>("GET", `/api/platforms/Nintendo/search?q=splatoon`, me.token);
  assert.equal(fallback.status, 200);
  assert.ok(fallback.body.some((game) => game.name === "Splatoon 3"));

  assert.deepEqual(catalog.mapXboxSearch([{ LocalizedProperties: [{ ProductTitle: "Forza Horizon 5 Standard Edition" }] }])[0].name, "Forza Horizon 5");
});

// ── Xbox import ────────────────────────────────────────────────────────────

/** OpenXBL that knows one gamertag and its title history. */
function xboxWorld(titles: unknown[] | null, options: { status?: number } = {}): Call[] {
  return mockFetch((request) => {
    if (request.url.hostname !== "xbl.io") return undefined;
    if (options.status) return new Response("no", { status: options.status });
    if (request.url.pathname.startsWith("/api/v2/search/")) {
      return {
        people: [
          { xuid: "2533274800000001", gamertag: "Major Nelson Jr" },
          { xuid: "2533274800000002", gamertag: "Major Nelson", modernGamertag: "Major Nelson", modernGamertagSuffix: "" },
        ],
      };
    }
    if (request.url.pathname === "/api/v2/player/titleHistory/2533274800000002") return titles === null ? undefined : { titles };
    return undefined;
  });
}

test("Xbox import: a gamertag's games through OpenXBL, cached, with the key sent only to OpenXBL", { skip: !hasDatabase }, async () => {
  const me = await player(["Xbox"]);
  assert.equal((await call("GET", "/api/config")).body.xboxImport, true);
  const calls = xboxWorld([
    { titleId: "1", name: "Forza Horizon 5", type: "Game", displayImage: "http://store-images.s-microsoft.com/image/apps.fh5", titleHistory: { lastTimePlayed: "2026-10-01T10:00:00Z" } },
    { titleId: "2", name: "Halo Infinite®", type: "Game", displayImage: "https://evil.example/pixel.png", titleHistory: { lastTimePlayed: "2026-11-01T10:00:00Z" } },
    { titleId: "3", name: "YouTube", type: "Application" },
    { titleId: "4", name: "Halo Infinite - Season Pass", type: "Game" },
    { titleId: "5", name: "Forza Horizon 5 Standard Edition", type: "Game" },
    { titleId: "6", name: "Sea of Thieves", type: "Game", titleHistory: null },
  ]);

  const library = await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: " major  nelson " });
  assert.equal(library.status, 200, JSON.stringify(library.body));
  assert.equal(library.body.gamertag, "Major Nelson");
  assert.equal(library.body.private, false);
  assert.equal(library.body.gameCount, 3);
  // Most recently played first; apps, add-ons and second editions are gone; covers from the art hosts only.
  assert.deepEqual(library.body.games, [
    { titleId: "2", name: "Halo Infinite", coverUrl: null, lastPlayedAt: "2026-11-01T10:00:00.000Z" },
    { titleId: "1", name: "Forza Horizon 5", coverUrl: "https://store-images.s-microsoft.com/image/apps.fh5", lastPlayedAt: "2026-10-01T10:00:00.000Z" },
    { titleId: "6", name: "Sea of Thieves", coverUrl: null, lastPlayedAt: null },
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.href, "https://xbl.io/api/v2/search/major%20nelson");
  for (const request of calls) assert.equal(request.headers["X-Authorization"], "openxbl-test-key");
  // The key never reaches the client.
  assert.ok(!JSON.stringify(library.body).includes("openxbl-test-key"));

  // Cached for ten minutes: a second lookup calls nobody.
  await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nelson" });
  assert.equal(calls.length, 2);
  // The lookup links nothing and adds nothing.
  const profile = (await call("GET", "/api/me", me.token)).body;
  assert.deepEqual(profile.platformAccounts, []);
  assert.deepEqual(profile.platformGames, {});

  // The picked games are then added like any others.
  const added = await call("POST", "/api/me/platform-games/Xbox", me.token, { games: library.body.games.map((game: { name: string; coverUrl: string | null }) => ({ name: game.name, coverUrl: game.coverUrl })) });
  assert.equal(added.body.added, 3);
  assert.equal(added.body.profile.gameMetadata[shared.normalizeGameName("Forza Horizon 5")].coverUrl, "https://store-images.s-microsoft.com/image/apps.fh5");
});

test("Xbox import: unknown gamertags, private history, failures and limits", { skip: !hasDatabase }, async () => {
  const me = await player(["Xbox"]);

  xboxWorld([]);
  // The search is fuzzy: a gamertag that is only similar is not the account.
  const unknown = await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nel" });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "xbox_gamertag_not_found");
  const hidden = await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nelson" });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.body.private, true);
  assert.deepEqual(hidden.body.games, []);

  for (const gamertag of ["", "bad_tag", 7, undefined]) {
    const refused = await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag });
    assert.equal(refused.status, 400, String(gamertag));
    assert.equal(refused.body.code, "invalid_handle");
  }
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", undefined, { gamertag: "Major Nelson" })).status, 401);

  platforms.clearXboxCache();
  xboxWorld([], { status: 500 });
  const down = await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nelson" });
  assert.equal(down.status, 502);
  assert.equal(down.body.code, "xbox_unavailable");
  mockFetch(() => {
    throw new Error("network");
  });
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nelson" })).status, 502);
  xboxWorld([], { status: 429 });
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nelson" })).status, 429);

  // Ten lookups per ten minutes for one account (the four above and the refused ones do not all count).
  const spammer = await player(["Xbox"]);
  xboxWorld([{ titleId: "1", name: "Forza Horizon 5", type: "Game" }]);
  for (let index = 0; index < 10; index++) assert.equal((await call("POST", "/api/libraries/xbox/resolve", spammer.token, { gamertag: "Major Nelson" })).status, 200);
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", spammer.token, { gamertag: "Major Nelson" })).status, 429);
});

test("Xbox import: one account gets a tenth of the OpenXBL budget; cached answers cost nothing", { skip: !hasDatabase }, async () => {
  const hog = await player(["Xbox"]);
  const other = await player(["Xbox"]);
  const calls = xboxWorld([{ titleId: "1", name: "Forza Horizon 5", type: "Game" }]);
  for (let index = 1; index <= 6; index++) {
    const unknown = await call("POST", "/api/libraries/xbox/resolve", hog.token, { gamertag: `Ghost ${index}` });
    assert.equal(unknown.status, 404, `Ghost ${index}`);
  }
  const refused = await call("POST", "/api/libraries/xbox/resolve", hog.token, { gamertag: "Ghost 7" });
  assert.equal(refused.status, 429);
  assert.equal(calls.length, 6, "the refused lookup never reaches OpenXBL");
  // Unknown gamertags are cached too: asking again costs no call and no share.
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", hog.token, { gamertag: "Ghost 1" })).body.code, "xbox_gamertag_not_found");
  assert.equal(calls.length, 6);
  // Everyone else still gets an answer.
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", other.token, { gamertag: "Major Nelson" })).status, 200);
  // A library someone already fetched is served to the hog from the cache.
  assert.equal((await call("POST", "/api/libraries/xbox/resolve", hog.token, { gamertag: "Major Nelson" })).status, 200);
});

test("without OPENXBL_API_KEY the Xbox import is off and calls nobody", { skip: !hasDatabase }, async () => {
  const me = await player(["Xbox"]);
  const xbox = config.xbox as { openXblKey: string | null };
  xbox.openXblKey = null;
  const calls = mockFetch(() => ({}));
  try {
    assert.equal((await call("GET", "/api/config")).body.xboxImport, false);
    const response = await call("POST", "/api/libraries/xbox/resolve", me.token, { gamertag: "Major Nelson" });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, "xbox_not_configured");
    assert.equal(calls.length, 0);
    // Handles and manual lists do not depend on the key.
    assert.equal((await call("PUT", `/api/me/platform-accounts/Xbox`, me.token, { handle: "Major Nelson" })).status, 200);
    assert.equal((await call("POST", `/api/me/platform-games/Xbox`, me.token, { games: ["Halo Infinite"] })).body.added, 1);
  } finally {
    xbox.openXblKey = "openxbl-test-key";
  }
});
