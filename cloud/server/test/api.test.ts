// End-to-end API scenario against a real PostgreSQL database.
// Requires DATABASE_URL (see scripts/test.sh, which starts a throwaway server).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";

const BOT_TOKEN = "123456:TEST-token";
const VK_SECRET = "vk-test-secret";
process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
process.env.TELEGRAM_BOT_MODE = "off";
process.env.VK_APP_ID = "777";
process.env.VK_APP_SECRET = VK_SECRET;
process.env.DEV_AUTH = "1";
process.env.STORAGE_LOCAL_DIR = `/tmp/unishare-test-${process.pid}`;
process.env.COVER_ENRICHMENT = "0";
process.env.RAWG_API_KEY = "";
// Game providers (Steam, Wikipedia) are offline in these tests: deterministic
// results come from the built-in catalog.
globalThis.fetch = (async () => {
  throw new Error("network disabled in tests");
}) as typeof fetch;

const hasDatabase = Boolean(process.env.DATABASE_URL);

type App = Awaited<ReturnType<typeof import("../src/app").buildApp>>;
let app: App;
let signInitData: typeof import("../src/auth/telegram").signInitData;
let signVk: typeof import("../src/auth/vk").signVkLaunchParams;
let pool: typeof import("../src/db").pool;

before(async () => {
  if (!hasDatabase) return;
  const { migrate } = await import("../src/migrate");
  ({ pool } = await import("../src/db"));
  await pool.query(`drop schema public cascade; create schema public;`);
  await migrate(() => undefined);
  ({ signInitData } = await import("../src/auth/telegram"));
  ({ signVkLaunchParams: signVk } = await import("../src/auth/vk"));
  const { buildApp } = await import("../src/app");
  app = await buildApp();
});

after(async () => {
  if (!hasDatabase) return;
  await app.close();
  await pool.end();
});

async function call<T = any>(method: string, url: string, token?: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await app.inject({
    method: method as "GET",
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body as Record<string, unknown> | undefined,
  });
  return { status: response.statusCode, body: response.body ? (JSON.parse(response.body) as T) : (undefined as T) };
}

async function telegramLogin(id: number, username: string, linkToken?: string) {
  const initData = signInitData(
    {
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id, first_name: username, username, language_code: "ru", allows_write_to_pm: true }),
    },
    BOT_TOKEN,
  );
  return call("POST", "/api/auth/telegram", undefined, { initData, linkToken });
}

async function onboard(token: string, username: string, games: string[]) {
  return call("PATCH", "/api/me", token, {
    username,
    status: "#coop #fps",
    platforms: ["PlayStation", "Steam"],
    platformGames: { PlayStation: games, Steam: ["Dota 2"] },
    wantedGames: ["Elden Ring"],
    gameMetadata: { "dota 2": { name: "Dota 2", coverUrl: "https://media.rawg.io/media/games/dota.jpg", rawgId: 10213 } },
    onboardingComplete: true,
  });
}

test("full teammate flow: sign in, onboard, match, chat, review, block", { skip: !hasDatabase }, async () => {
  const alice = await telegramLogin(1001, "alice_tg");
  assert.equal(alice.status, 200, JSON.stringify(alice.body));
  assert.equal(alice.body.isNewUser, true);
  assert.equal(alice.body.profile.onboardingComplete, false);
  assert.equal(alice.body.profile.suggestions.username, "alice_tg");
  const aliceToken = alice.body.token as string;

  const again = await telegramLogin(1001, "alice_tg");
  assert.equal(again.body.isNewUser, false);
  assert.equal(again.body.profile.uid, alice.body.profile.uid);

  const bob = await telegramLogin(1002, "bob_tg");
  const bobToken = bob.body.token as string;

  assert.equal((await call("PATCH", "/api/me", aliceToken, { onboardingComplete: true })).status, 400);
  assert.equal((await onboard(aliceToken, "Alice", ["Elden Ring", "Gran Turismo 7"])).status, 200);
  const bobProfile = await onboard(bobToken, "Bob", ["Elden Ring"]);
  assert.equal(bobProfile.status, 200);
  assert.deepEqual(bobProfile.body.games.sort(), ["Dota 2", "Elden Ring"]);
  assert.equal((await onboard(bobToken, "alice", [])).body.code, "username_taken");

  // Moderation blocks credential sharing.
  const blocked = await call("PATCH", "/api/me", bobToken, { status: "мой пароль 123" });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.code, "content_blocked");

  const feed = await call("GET", "/api/feed?kind=teammates", aliceToken);
  assert.equal(feed.status, 200);
  assert.equal(feed.body.length, 1);
  assert.equal(feed.body[0].username, "Bob");
  assert.deepEqual(feed.body[0].providers, ["telegram"]);
  assert.equal(feed.body[0].platformGames.Steam[0].coverUrl, "https://media.rawg.io/media/games/dota.jpg");
  assert.equal((await call("GET", "/api/feed?kind=skills", aliceToken)).body.length, 0);

  const like = await call("POST", "/api/feed/swipe", aliceToken, { targetId: bobProfile.body.uid, kind: "teammates", decision: "like" });
  assert.deepEqual(like.body, { matched: false, chatId: null });
  assert.equal((await call("GET", "/api/feed?kind=teammates", aliceToken)).body.length, 0);

  const requests = await call("GET", "/api/requests", bobToken);
  assert.equal(requests.body.length, 1);
  assert.equal(requests.body[0].from.username, "Alice");

  const accepted = await call("POST", `/api/requests/${requests.body[0].id}/accept`, bobToken);
  assert.equal(accepted.status, 200);
  const chatId = accepted.body.chatId as string;

  const chats = await call("GET", "/api/chats", aliceToken);
  assert.equal(chats.body.length, 1);
  assert.equal(chats.body[0].partner.username, "Bob");

  const messageId = randomUUID();
  const sent = await call("POST", `/api/chats/${chatId}/messages`, aliceToken, { id: messageId, text: "Привет! Го в Elden Ring?" });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const duplicate = await call("POST", `/api/chats/${chatId}/messages`, aliceToken, { id: messageId, text: "Привет! Го в Elden Ring?" });
  assert.equal(duplicate.body.id, messageId);
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, aliceToken, { text: "my password is hunter2" })).body.code, "content_blocked");

  const bobChats = await call("GET", "/api/chats", bobToken);
  assert.equal(bobChats.body[0].unread, 1);
  assert.equal((await call("POST", `/api/chats/${chatId}/read`, bobToken)).status, 200);
  assert.equal((await call("GET", "/api/chats", bobToken)).body[0].unread, 0);
  const messages = await call("GET", `/api/chats/${chatId}/messages`, aliceToken);
  assert.equal(messages.body.length, 1);
  assert.ok(messages.body[0].readAt);

  // Direct contact appears only after opting in.
  let details = await call("GET", `/api/chats/${chatId}`, aliceToken);
  assert.deepEqual(details.body.contacts, []);
  assert.equal(details.body.canReview, false);
  await call("PATCH", "/api/me", bobToken, { allowDirectContact: true });
  await call("POST", `/api/chats/${chatId}/messages`, bobToken, { text: "Давай!" });
  details = await call("GET", `/api/chats/${chatId}`, aliceToken);
  assert.deepEqual(details.body.contacts, [{ provider: "telegram", url: "https://t.me/bob_tg", label: "@bob_tg" }]);
  assert.equal(details.body.canReview, true);

  assert.equal((await call("POST", "/api/reviews", aliceToken, { toUid: bobProfile.body.uid, chatId, rating: 5, text: "Отличный тиммейт" })).status, 200);
  const bobCard = await call("GET", `/api/users/${bobProfile.body.uid}`, aliceToken);
  assert.equal(bobCard.body.profile.rating, 5);
  assert.equal(bobCard.body.profile.reviewCount, 1);

  assert.equal((await call("POST", "/api/reports", aliceToken, { subjectId: bobProfile.body.uid, reason: "report.reason.spam" })).status, 200);
  assert.equal((await call("POST", "/api/blocks", aliceToken, { userId: bobProfile.body.uid })).status, 200);
  assert.equal((await call("GET", "/api/chats", bobToken)).body.length, 0);
  assert.equal((await call("GET", `/api/chats/${chatId}/messages`, bobToken)).status, 404);
  assert.equal((await call("GET", `/api/users/${bobProfile.body.uid}`, aliceToken)).status, 404);
});

test("links VK to an existing Telegram account and merges empty profiles", { skip: !hasDatabase }, async () => {
  const tg = await telegramLogin(2001, "carol_tg");
  const token = tg.body.token as string;
  await onboard(token, "Carol", ["Hades"]);

  const link = await call("POST", "/api/me/link-token", token);
  assert.equal(link.status, 200);
  assert.equal(link.body.vkUrl.startsWith("https://vk.com/app777#l_"), true);

  const launch = signVk(
    { vk_app_id: "777", vk_user_id: "555", vk_language: "ru", vk_platform: "mobile_web", vk_ts: String(Math.floor(Date.now() / 1000)) },
    VK_SECRET,
  );
  // The VK identity first opens the app on its own (empty profile)...
  const lonely = await call("POST", "/api/auth/vk", undefined, { launchParams: launch });
  assert.equal(lonely.body.isNewUser, true);
  // ...a link token sent with sign-in (old clients) is ignored: still the VK account's own profile...
  const ignored = await call("POST", "/api/auth/vk", undefined, { launchParams: launch, linkToken: link.body.token, user: { firstName: "Carol" } });
  assert.equal(ignored.status, 200, JSON.stringify(ignored.body));
  assert.equal(ignored.body.linked, undefined);
  assert.equal(ignored.body.profile.uid, lonely.body.profile.uid);
  // ...and it is merged into Carol's account only when its owner confirms the link (details in security.test.ts).
  const preview = await call("GET", `/api/link/preview?token=${link.body.token}`, ignored.body.token);
  assert.equal(preview.body.owner.username, "Carol");
  assert.equal(preview.body.canLink, true);
  const linked = await call("POST", "/api/link/confirm", ignored.body.token, { token: link.body.token });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.equal(linked.body.linked, "vk");
  assert.equal(linked.body.profile.uid, tg.body.profile.uid);
  assert.deepEqual(linked.body.profile.identities.map((identity: { provider: string }) => identity.provider).sort(), ["telegram", "vk"]);

  const reused = await call("POST", "/api/link/confirm", linked.body.token, { token: link.body.token });
  assert.equal(reused.body.code, "link_expired");

  const viaVk = await call("POST", "/api/auth/vk", undefined, { launchParams: launch });
  assert.equal(viaVk.body.profile.username, "Carol");

  assert.equal((await call("DELETE", "/api/me/identities/vk", token)).status, 200);
  assert.equal((await call("DELETE", "/api/me/identities/telegram", token)).body.code, "last_identity");

  assert.equal((await call("DELETE", "/api/me", token)).status, 200);
  assert.equal((await call("GET", "/api/me", token)).status, 401);
});

test("rejects forged sign-in payloads and unauthenticated calls", { skip: !hasDatabase }, async () => {
  assert.equal((await call("POST", "/api/auth/telegram", undefined, { initData: "user=%7B%22id%22%3A1%7D&auth_date=1&hash=00" })).status, 401);
  assert.equal((await call("POST", "/api/auth/vk", undefined, { launchParams: "vk_user_id=1&vk_app_id=777&sign=abc" })).status, 401);
  assert.equal((await call("GET", "/api/feed")).status, 401);
  assert.equal((await call("GET", "/api/config")).body.vkAppId, 777);
  const games = await call("GET", "/api/games/search?q=elden", (await call("POST", "/api/auth/dev", undefined, { name: "tester" })).body.token);
  assert.equal(games.body[0].name, "Elden Ring");
});

test("searches people by username, game, platform and skill; respects blocks", { skip: !hasDatabase }, async () => {
  const me = (await call("POST", "/api/auth/dev", undefined, { name: "searcher" })).body.token as string;
  await call("PATCH", "/api/me", me, { username: "Searcher", platforms: ["Xbox"], onboardingComplete: true });
  const dana = (await call("POST", "/api/auth/dev", undefined, { name: "dana_dev" })).body.token as string;
  await call("PATCH", "/api/me", dana, {
    username: "DanaPlays",
    platforms: ["Nintendo"],
    platformGames: { Nintendo: ["Splatoon 3"] },
    skills: ["Speedrunner"],
    subscriptions: [{ id: "s1", name: "Nintendo Switch Online" }],
    onboardingComplete: true,
  });
  const danaUid = (await call("GET", "/api/me", dana)).body.uid as string;

  const names = async (path: string) => ((await call("GET", path, me)).body.users as { username: string }[]).map((user) => user.username);
  assert.ok((await names("/api/search?q=danap")).includes("DanaPlays"));
  assert.ok((await names("/api/search?q=splatoon")).includes("DanaPlays"));
  assert.ok((await names("/api/search?q=nintendo")).includes("DanaPlays"));
  assert.ok((await names("/api/search?q=speedrun")).includes("DanaPlays"));
  assert.ok((await names("/api/search?q=switch%20online")).includes("DanaPlays"));
  assert.ok((await names("/api/search?platform=Nintendo")).includes("DanaPlays"));
  assert.ok(!(await names("/api/search?platform=Nintendo")).includes("Searcher"));
  assert.deepEqual(await names("/api/search?q=100%25"), []);

  const mixed = await call("GET", "/api/search?q=play", me);
  assert.deepEqual(mixed.body.platforms, ["PlayStation"]);
  assert.ok(Array.isArray(mixed.body.games));
  assert.deepEqual((await call("GET", "/api/search", me)).body, { users: [], games: [], platforms: [] });

  assert.equal((await call("POST", "/api/blocks", me, { userId: danaUid })).status, 200);
  assert.ok(!(await names("/api/search?q=danap")).includes("DanaPlays"));
});

test("lists the players of one game by exact name; respects onboarding and blocks", { skip: !hasDatabase }, async () => {
  const signIn = async (name: string, profile: Record<string, unknown>) => {
    const token = (await call("POST", "/api/auth/dev", undefined, { name })).body.token as string;
    assert.equal((await call("PATCH", "/api/me", token, profile)).status, 200);
    return { token, uid: (await call("GET", "/api/me", token)).body.uid as string };
  };
  const me = await signIn("seeker_dev", { username: "Seeker", platforms: ["PC"], platformGames: { PC: ["Hollow Knight"] }, onboardingComplete: true });
  const erin = await signIn("erin_dev", { username: "ErinPlays", platforms: ["PC"], platformGames: { PC: ["Hollow Knight"] }, onboardingComplete: true });
  const finn = await signIn("finn_dev", { username: "FinnWants", platforms: ["PC"], wantedGames: ["hollow knight"], onboardingComplete: true });
  // A similar title or a username containing the name is not a match.
  await signIn("silk_dev", { username: "HollowKnightFan", platforms: ["PC"], platformGames: { PC: ["Hollow Knight: Silksong"] }, onboardingComplete: true });
  // Not onboarded yet: never listed.
  await signIn("ghost_dev", { platforms: ["PC"], platformGames: { PC: ["Hollow Knight"] } });

  const players = async (game: string, token = me.token) =>
    ((await call("GET", `/api/players?game=${encodeURIComponent(game)}`, token)).body as { username: string }[]).map((user) => user.username);
  // Most recently updated first; the caller is left out.
  assert.deepEqual(await players("Hollow Knight"), ["FinnWants", "ErinPlays"]);
  assert.deepEqual(await players("HOLLOW  knight"), ["FinnWants", "ErinPlays"]);
  assert.deepEqual(await players("Hollow"), []);
  // Search shows one card for spellings that differ only in symbols and punctuation, so they list the same players.
  assert.deepEqual(await players("Hollow Knight™"), ["FinnWants", "ErinPlays"]);
  assert.deepEqual(await players("Hollow-Knight"), ["FinnWants", "ErinPlays"]);
  assert.equal((await call("GET", "/api/players", me.token)).status, 400);
  assert.equal((await call("GET", "/api/players?game=Hollow%20Knight")).status, 401);

  // Only the title counts: a Steam app id (enrichment may take it from a prefix
  // match, e.g. "Minecraft" -> "Minecraft Dungeons") never merges two games.
  await signIn("gale_dev", {
    username: "GaleDev",
    platforms: ["PC"],
    platformGames: { PC: ["Minecraft"] },
    gameMetadata: { minecraft: { name: "Minecraft", coverUrl: null, steamAppId: 1672970 } },
    onboardingComplete: true,
  });
  const byApp = await call("GET", `/api/players?game=${encodeURIComponent("Minecraft Dungeons")}&steamAppId=1672970`, me.token);
  assert.deepEqual((byApp.body as { username: string }[]).map((user) => user.username), []);
  assert.deepEqual(await players("Minecraft"), ["GaleDev"]);

  // Blocks work in both directions.
  assert.equal((await call("POST", "/api/blocks", me.token, { userId: erin.uid })).status, 200);
  assert.equal((await call("POST", "/api/blocks", finn.token, { userId: me.uid })).status, 200);
  assert.deepEqual(await players("Hollow Knight"), []);
  assert.deepEqual(await players("Hollow Knight", erin.token), ["FinnWants"]);

  // 60 lookups per minute per user.
  const busy = await signIn("busy_dev", { username: "BusyBee", platforms: ["PC"], onboardingComplete: true });
  for (let i = 0; i < 60; i++) {
    assert.equal((await call("GET", "/api/players?game=Hollow%20Knight", busy.token)).status, 200);
  }
  const limited = await call("GET", "/api/players?game=Hollow%20Knight", busy.token);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "rate_limited");
});

test("AirShare finds people who open it nearby at the same time", { skip: !hasDatabase }, async () => {
  const one = (await call("POST", "/api/auth/dev", undefined, { name: "air_one" })).body.token as string;
  await call("PATCH", "/api/me", one, { username: "AirOne", platforms: ["PC"], onboardingComplete: true });
  const two = (await call("POST", "/api/auth/dev", undefined, { name: "air_two" })).body.token as string;
  await call("PATCH", "/api/me", two, { username: "AirTwo", platforms: ["PC"], onboardingComplete: true });

  assert.equal((await call("POST", "/api/airshare/ping", one, { lat: 95, lng: 37 })).status, 400);
  await call("POST", "/api/airshare/ping", one, { lat: 55.7539, lng: 37.6208, accuracy: 20 });
  const found = await call("POST", "/api/airshare/ping", two, { lat: 55.7545, lng: 37.621, accuracy: 20 });
  assert.equal(found.status, 200);
  assert.ok(found.body.profiles.some((profile: { username: string }) => profile.username === "AirOne"));

  assert.equal((await call("DELETE", "/api/airshare", one)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  // Same test client IP, but AirOne left.
  const after = await call("POST", "/api/airshare/ping", two, {});
  assert.ok(!after.body.profiles.some((profile: { username: string }) => profile.username === "AirOne"));
  assert.equal((await call("POST", "/api/airshare/ping", undefined, {})).status, 401);
});

test("popular games and game details degrade gracefully offline", { skip: !hasDatabase }, async () => {
  const token = (await call("POST", "/api/auth/dev", undefined, { name: "gamer_x" })).body.token as string;
  assert.equal((await call("GET", "/api/games/popular")).status, 401);
  const popular = await call("GET", "/api/games/popular", token);
  assert.equal(popular.status, 200);
  assert.ok(Array.isArray(popular.body));
  assert.ok(popular.body.every((game: { backgroundImage: string | null }) => Boolean(game.backgroundImage)));
  const details = await call("GET", "/api/games/details?name=Stardew%20Valley", token);
  assert.equal(details.status, 200);
  assert.equal(details.body.name, "Stardew Valley");
  assert.equal(details.body.source, "catalog");
  assert.equal((await call("GET", "/api/games/details?name=x", token)).status, 400);
});

test("realtime survives null, non-object and oversized frames from a signed-in client", { skip: !hasDatabase }, async () => {
  const { attachRealtime } = await import("../src/realtime");
  await app.listen({ port: 0, host: "127.0.0.1" });
  const detach = attachRealtime(app.server);
  const base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
  const token = (await call("POST", "/api/auth/dev", undefined, { name: "ws_robust" })).body.token as string;
  const open = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`${base}?token=${encodeURIComponent(token)}`);
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
  const pong = (socket: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no pong")), 3_000);
      socket.on("message", (data) => {
        if (JSON.parse(String(data)).type === "pong") {
          clearTimeout(timer);
          resolve();
        }
      });
      socket.send(JSON.stringify({ type: "ping" }));
    });
  try {
    const first = await open();
    for (const frame of ["null", "42", '"text"', "[]", "{}", "not json"]) first.send(frame);
    await pong(first);
    // A frame above maxPayload closes only that socket (1009), the process keeps running.
    const closed = new Promise<number>((resolve) => first.once("close", (code) => resolve(code)));
    first.on("error", () => undefined);
    first.send("x".repeat(10_000));
    assert.equal(await closed, 1009);
    const second = await open();
    await pong(second);
    second.close();
  } finally {
    detach();
  }
});

test("the seeded stories, as VK shows them: the messenger tail is cut, the matching story stays", { skip: !hasDatabase }, async () => {
  const { storiesForVk } = await import("@unishare/shared");
  for (const [id, language] of [[9301, "ru"], [9302, "en"]] as const) {
    const token = (await telegramLogin(id, `stories_${language}`)).body.token as string;
    await call("PATCH", "/api/me", token, { language });
    const stories = (await call("GET", "/api/stories", token)).body as import("@unishare/shared").Story[];
    const matching = stories.find((story) => /-000000000002$/.test(story.id));
    assert.ok(matching && /Telegram/.test(matching.body), `${language}: the seeded matching story names the messengers`);
    const shown = storiesForVk(stories);
    const trimmed = shown.find((story) => story.id === matching!.id);
    assert.ok(trimmed, `${language}: the matching story is shown in VK`);
    assert.ok(!/telegram|телеграм|ВКонтакте|\bVK\b/i.test(trimmed!.body) && trimmed!.body.endsWith("."), trimmed!.body);
    assert.ok(!shown.some((story) => /-000000000004$/.test(story.id)), "the linking story is left out");
  }
});
