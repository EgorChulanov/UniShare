// Security regressions: every test here failed (or could not be written) before the
// security pass. Runs against a real PostgreSQL database like api.test.ts.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { WebSocket } from "ws";

const BOT_TOKEN = "123456:TEST-token";
const VK_SECRET = "vk-test-secret";
const DIST = `/tmp/unishare-security-dist-${process.pid}`;
const INLINE_SCRIPT = `document.documentElement.dataset.theme = "dark";`;
mkdirSync(join(DIST, "assets"), { recursive: true });
mkdirSync(join(DIST, "icons"), { recursive: true });
writeFileSync(
  join(DIST, "index.html"),
  `<!doctype html><html><head><script type="application/ld+json">{"a":1}</script><script>${INLINE_SCRIPT}</script></head><body><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>`,
);
writeFileSync(join(DIST, "assets", "index-abc123.js"), "console.log('app')");
writeFileSync(join(DIST, "icons", "icon-192.png"), "png");
writeFileSync(join(DIST, "sw.js"), "// worker");

process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
process.env.TELEGRAM_BOT_MODE = "off";
process.env.VK_APP_ID = "777";
process.env.VK_APP_SECRET = VK_SECRET;
process.env.DEV_AUTH = "1";
process.env.STORAGE_LOCAL_DIR = `/tmp/unishare-security-test-${process.pid}`;
process.env.COVER_ENRICHMENT = "0";
process.env.RAWG_API_KEY = "";
process.env.WEB_DIST_DIR = DIST;
process.env.PUBLIC_URL = "https://unishare.example";
delete process.env.CSP_MODE;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("network disabled in tests");
}) as typeof fetch;

const hasDatabase = Boolean(process.env.DATABASE_URL);
const skip = { skip: !hasDatabase };

type App = Awaited<ReturnType<typeof import("../src/app").buildApp>>;
let app: App;
let signInitData: typeof import("../src/auth/telegram").signInitData;
let signVk: typeof import("../src/auth/vk").signVkLaunchParams;
let pool: typeof import("../src/db").pool;
let realtime: typeof import("../src/realtime");
let moderation: typeof import("../src/lib/moderation");
let config: typeof import("../src/config").config;
let wsBase = "";
let detach: () => void = () => undefined;

before(async () => {
  if (!hasDatabase) return;
  const { migrate } = await import("../src/migrate");
  ({ pool } = await import("../src/db"));
  await pool.query(`drop schema public cascade; create schema public;`);
  await migrate(() => undefined);
  ({ signInitData } = await import("../src/auth/telegram"));
  ({ signVkLaunchParams: signVk } = await import("../src/auth/vk"));
  ({ config } = await import("../src/config"));
  realtime = await import("../src/realtime");
  moderation = await import("../src/lib/moderation");
  const { buildApp } = await import("../src/app");
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  detach = realtime.attachRealtime(app.server);
  wsBase = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
});

after(async () => {
  if (!hasDatabase) return;
  detach();
  await app.close();
  await pool.end();
});

// ── Helpers ─────────────────────────────────────────────────────────────────

async function call<T = any>(
  method: string,
  url: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T; headers: Record<string, string | string[] | number | undefined> }> {
  const response = await app.inject({
    method: method as "GET",
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    payload: body as Record<string, unknown> | undefined,
  });
  let parsed: unknown;
  try {
    parsed = response.body ? JSON.parse(response.body) : undefined;
  } catch {
    parsed = response.body;
  }
  return { status: response.statusCode, body: parsed as T, headers: response.headers };
}

async function telegramLogin(id: number, username: string, extra: Record<string, unknown> = {}) {
  const initData = signInitData(
    {
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id, first_name: username, username, language_code: "ru", allows_write_to_pm: true }),
    },
    BOT_TOKEN,
  );
  return call("POST", "/api/auth/telegram", undefined, { initData, ...extra });
}

function vkLaunch(userId: number, ageSeconds = 0, extra: Record<string, string> = {}): string {
  return signVk(
    { vk_app_id: "777", vk_user_id: String(userId), vk_language: "ru", vk_platform: "mobile_web", vk_ts: String(Math.floor(Date.now() / 1000) - ageSeconds), ...extra },
    VK_SECRET,
  );
}

async function vkLogin(userId: number, extra: Record<string, unknown> = {}) {
  return call("POST", "/api/auth/vk", undefined, { launchParams: vkLaunch(userId), ...extra });
}

let devCounter = 0;
/** A fresh onboarded account signed in through the dev provider. */
async function player(prefix: string, profile: Record<string, unknown> = {}): Promise<{ token: string; uid: string; name: string }> {
  devCounter += 1;
  const name = `${prefix}${devCounter}x${process.pid % 1000}`;
  const signIn = await call("POST", "/api/auth/dev", undefined, { name });
  assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
  const token = signIn.body.token as string;
  const saved = await call("PATCH", "/api/me", token, { username: name, platforms: ["Steam"], onboardingComplete: true, ...profile });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return { token, uid: saved.body.uid as string, name };
}

async function onboard(token: string, username: string) {
  const saved = await call("PATCH", "/api/me", token, { username, platforms: ["Steam"], onboardingComplete: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body.uid as string;
}

/** Two accounts with a chat between them. */
async function matched(prefix: string) {
  const a = await player(`${prefix}a`);
  const b = await player(`${prefix}b`);
  const first = await call("POST", "/api/feed/swipe", a.token, { targetId: b.uid, kind: "teammates", decision: "like" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await call("POST", "/api/feed/swipe", b.token, { targetId: a.uid, kind: "teammates", decision: "like" });
  assert.equal(second.body.matched, true, JSON.stringify(second.body));
  return { a, b, chatId: second.body.chatId as string };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

async function upload(url: string, token: string | undefined, body: Buffer = PNG) {
  const response = await app.inject({
    method: "POST",
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "image/png" },
    payload: body,
  });
  return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : undefined };
}

function openSocket(token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${wsBase}?token=${encodeURIComponent(token)}`);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** The HTTP status a refused upgrade answers with. */
function upgradeStatus(token: string): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${wsBase}?token=${encodeURIComponent(token)}`);
    socket.once("open", () => {
      socket.close();
      resolve(101);
    });
    socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    socket.once("error", () => undefined);
  });
}

function closeCode(socket: WebSocket, timeoutMs = 3_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket was not closed")), timeoutMs);
    socket.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Account linking ─────────────────────────────────────────────────────────

test("a link token sent with sign-in never moves a new person into the token owner's account", skip, async () => {
  // Mallory creates a token and sends the "invite" link to someone who has never opened UniShare.
  const mallory = await telegramLogin(9101, "mallory_tg");
  await onboard(mallory.body.token, "Mallory");
  const link = await call("POST", "/api/me/link-token", mallory.body.token);
  assert.equal(link.status, 200);

  // The victim's client (an old build) passes the token along with the very first sign-in.
  const victim = await vkLogin(9102, { linkToken: link.body.token });
  assert.equal(victim.status, 200);
  assert.equal(victim.body.isNewUser, true);
  assert.equal(victim.body.linked, undefined);
  assert.notEqual(victim.body.profile.uid, mallory.body.profile.uid);

  // Mallory's account did not gain the victim's VK identity, and the token is still unused.
  const mine = await call("GET", "/api/me", mallory.body.token);
  assert.deepEqual(mine.body.identities.map((identity: { provider: string }) => identity.provider), ["telegram"]);
  assert.equal((await pool.query(`select count(*)::int as n from link_tokens where user_id = $1`, [mallory.body.profile.uid])).rows[0].n, 1);

  // Same for the other sign-in routes.
  const dev = await call("POST", "/api/auth/dev", undefined, { name: "link_victim_dev", linkToken: link.body.token });
  assert.notEqual(dev.body.profile.uid, mallory.body.profile.uid);
  const tg = await telegramLogin(9103, "victim_tg", { linkToken: link.body.token });
  assert.notEqual(tg.body.profile.uid, mallory.body.profile.uid);
});

test("linking: preview names the profile, confirm merges only an empty account, the token is single use", skip, async () => {
  const owner = await telegramLogin(9111, "owner_tg");
  // No profile to show yet: no token.
  assert.equal((await call("POST", "/api/me/link-token", owner.body.token)).body.code, "finish_profile_first");
  const ownerUid = await onboard(owner.body.token, "OwnerProfile");
  const link = await call("POST", "/api/me/link-token", owner.body.token);
  const token = link.body.token as string;

  // Not signed in: nothing to see.
  assert.equal((await call("GET", `/api/link/preview?token=${token}`)).status, 401);
  assert.equal((await call("POST", "/api/link/confirm", undefined, { token })).status, 401);

  const second = await vkLogin(9112, { user: { firstName: "Olga" } });
  const preview = await call("GET", `/api/link/preview?token=${token}`, second.body.token);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.owner, { username: "OwnerProfile", avatarUrl: null, providers: ["telegram"] });
  assert.equal(preview.body.provider, "vk");
  assert.equal(preview.body.identityName, "Olga");
  assert.equal(preview.body.canLink, true);
  assert.equal(preview.body.reason, null);
  // Looking is not linking.
  assert.equal((await call("GET", "/api/me", second.body.token)).body.uid, second.body.profile.uid);

  assert.equal((await call("GET", "/api/link/preview?token=AAAAAAAAAAAAAAAAAAAAAAAA", second.body.token)).body.code, "link_expired");
  assert.equal((await call("POST", "/api/link/confirm", second.body.token, { token: "AAAAAAAAAAAAAAAAAAAAAAAA" })).body.code, "link_expired");
  assert.equal((await call("POST", "/api/link/confirm", second.body.token, {})).body.code, "link_expired");

  // The owner looking at their own token.
  const own = await call("GET", `/api/link/preview?token=${token}`, owner.body.token);
  assert.equal(own.body.canLink, false);
  assert.equal(own.body.reason, "same_account");
  assert.equal((await call("POST", "/api/link/confirm", owner.body.token, { token })).body.code, "same_account");

  const confirmed = await call("POST", "/api/link/confirm", second.body.token, { token });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.linked, "vk");
  assert.equal(confirmed.body.isNewUser, false);
  assert.equal(confirmed.body.profile.uid, ownerUid);
  assert.deepEqual(confirmed.body.profile.identities.map((identity: { provider: string }) => identity.provider).sort(), ["telegram", "vk"]);
  // The empty account is gone with its session; the new session belongs to the owner's account.
  assert.equal((await call("GET", "/api/me", second.body.token)).status, 401);
  assert.equal((await call("GET", "/api/me", confirmed.body.token)).body.uid, ownerUid);
  assert.equal((await pool.query(`select count(*)::int as n from users where uid = $1`, [second.body.profile.uid])).rows[0].n, 0);
  // Later VK launches open the same profile.
  assert.equal((await vkLogin(9112)).body.profile.uid, ownerUid);
  // Used up.
  const third = await vkLogin(9113);
  assert.equal((await call("POST", "/api/link/confirm", third.body.token, { token })).body.code, "link_expired");
});

test("linking refuses an account with its own profile or data, whatever flag the client sends", skip, async () => {
  const owner = await telegramLogin(9121, "owner2_tg");
  await onboard(owner.body.token, "OwnerTwo");
  const token = (await call("POST", "/api/me/link-token", owner.body.token)).body.token as string;

  // A finished profile cannot be declared "empty" again by its owner.
  const full = await vkLogin(9122);
  const fullUid = await onboard(full.body.token, "FullProfile");
  const patched = await call("PATCH", "/api/me", full.body.token, { onboardingComplete: false });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.onboardingComplete, true);
  const preview = await call("GET", `/api/link/preview?token=${token}`, full.body.token);
  assert.equal(preview.body.canLink, false);
  assert.equal(preview.body.reason, "profile_in_use");
  const refused = await call("POST", "/api/link/confirm", full.body.token, { token });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "identity_taken");
  assert.equal((await call("GET", "/api/me", full.body.token)).body.uid, fullUid);

  // Even with the flag forced off in the database, the data decides: a username, or a single swipe, is "in use".
  await pool.query(`update users set onboarding_complete = false where uid = $1`, [fullUid]);
  assert.equal((await call("POST", "/api/link/confirm", full.body.token, { token })).body.code, "identity_taken");
  const active = await vkLogin(9123);
  const target = await player("linktarget");
  assert.equal((await call("POST", "/api/feed/swipe", active.body.token, { targetId: target.uid, kind: "teammates", decision: "like" })).status, 200);
  assert.equal((await call("POST", "/api/link/confirm", active.body.token, { token })).body.code, "identity_taken");
  assert.equal((await pool.query(`select count(*)::int as n from users where uid = any($1::uuid[])`, [[fullUid, active.body.profile.uid]])).rows[0].n, 2);

  // The owner already has a VK account: a second one cannot be attached.
  const first = await vkLogin(9124);
  assert.equal((await call("POST", "/api/link/confirm", first.body.token, { token })).status, 200);
  const again = (await call("POST", "/api/me/link-token", owner.body.token)).body.token as string;
  const other = await vkLogin(9125);
  const taken = await call("GET", `/api/link/preview?token=${again}`, other.body.token);
  assert.equal(taken.body.reason, "provider_already_linked");
  assert.equal((await call("POST", "/api/link/confirm", other.body.token, { token: again })).body.code, "provider_already_linked");
  // A refused attempt leaves the token valid.
  assert.equal((await call("GET", `/api/link/preview?token=${again}`, other.body.token)).status, 200);
});

test("a banned account is never merged away, and a banned owner cannot receive a link", skip, async () => {
  // The abuser is banned on Telegram...
  const abuser = await telegramLogin(9131, "abuser_tg");
  const abuserUid = await onboard(abuser.body.token, "Abuser");
  await pool.query(`update users set account_state = 'banned', ban_reason = 'test', banned_at = now() where uid = $1`, [abuserUid]);
  await pool.query(`delete from sessions where user_id = $1`, [abuserUid]);
  assert.equal((await telegramLogin(9131, "abuser_tg")).status, 403);

  // ...opens a second account through VK and tries to pull the banned Telegram identity into it.
  const fresh = await vkLogin(9132);
  await onboard(fresh.body.token, "AbuserTwo");
  const token = (await call("POST", "/api/me/link-token", fresh.body.token)).body.token as string;
  const attempt = await telegramLogin(9131, "abuser_tg", { linkToken: token });
  assert.equal(attempt.status, 403);
  assert.equal(attempt.body.code, "account_suspended");
  // The old session cannot confirm either, and the banned row and its identity are still there.
  assert.equal((await call("POST", "/api/link/confirm", abuser.body.token, { token })).status, 401);
  const banned = await pool.query(`select u.account_state, i.user_id from users u join user_identities i on i.user_id = u.uid where i.provider = 'telegram' and i.provider_user_id = '9131'`);
  assert.equal(banned.rows[0].account_state, "banned");
  assert.equal(banned.rows[0].user_id, abuserUid);

  // A token whose owner is banned afterwards is worthless.
  const owner = await telegramLogin(9133, "soon_banned");
  const ownerUid = await onboard(owner.body.token, "SoonBanned");
  const ownerToken = (await call("POST", "/api/me/link-token", owner.body.token)).body.token as string;
  await pool.query(`update users set account_state = 'suspended' where uid = $1`, [ownerUid]);
  const joiner = await vkLogin(9134);
  assert.equal((await call("GET", `/api/link/preview?token=${ownerToken}`, joiner.body.token)).status, 403);
  assert.equal((await call("POST", "/api/link/confirm", joiner.body.token, { token: ownerToken })).status, 403);
  assert.equal((await call("GET", "/api/me", joiner.body.token)).status, 200);
});

test("parallel first sign-ins of one platform user create one account", skip, async () => {
  const launches = await Promise.all(Array.from({ length: 8 }, () => vkLogin(9141)));
  assert.deepEqual([...new Set(launches.map((response) => response.status))], [200]);
  assert.equal(new Set(launches.map((response) => response.body.profile.uid)).size, 1);
  assert.equal(launches.filter((response) => response.body.isNewUser).length, 1);
  const orphans = await pool.query(`select count(*)::int as n from users u where not exists (select 1 from user_identities i where i.user_id = u.uid)`);
  assert.equal(orphans.rows[0].n, 0);
});

// ── Sessions ────────────────────────────────────────────────────────────────

test("unlinking a sign-in method ends its sessions and closes their sockets", skip, async () => {
  const owner = await telegramLogin(9201, "sess_owner");
  await onboard(owner.body.token, "SessOwner");
  const token = (await call("POST", "/api/me/link-token", owner.body.token)).body.token as string;
  const intruder = await vkLogin(9202);
  const linked = await call("POST", "/api/link/confirm", intruder.body.token, { token });
  assert.equal(linked.status, 200);
  // The VK side signs in twice more (two devices).
  const vkTokens = [linked.body.token as string, (await vkLogin(9202)).body.token as string];
  for (const value of vkTokens) assert.equal((await call("GET", "/api/me", value)).status, 200);
  const vkSocket = await openSocket(vkTokens[0]);
  const ownerSocket = await openSocket(owner.body.token);
  const closed = closeCode(vkSocket);

  assert.equal((await call("DELETE", "/api/me/identities/vk", owner.body.token)).status, 200);
  for (const value of vkTokens) assert.equal((await call("GET", "/api/me", value)).status, 401);
  assert.equal(await closed, realtime.CLOSE_SESSION_ENDED);
  // The session that unlinked stays signed in, and so does its socket.
  assert.equal((await call("GET", "/api/me", owner.body.token)).status, 200);
  assert.equal(ownerSocket.readyState, WebSocket.OPEN);
  ownerSocket.close();
});

test("logout closes the socket; logout-all ends the other sessions, or all of them", skip, async () => {
  const first = await telegramLogin(9211, "multi_device");
  await onboard(first.body.token, "MultiDevice");
  const second = await telegramLogin(9211, "multi_device");
  const third = await telegramLogin(9211, "multi_device");
  const tokens = [first.body.token, second.body.token, third.body.token] as string[];

  // Logout: the token dies and so does the socket opened with it.
  const socket = await openSocket(tokens[2]);
  const socketClosed = closeCode(socket);
  assert.equal((await call("POST", "/api/auth/logout", tokens[2])).status, 200);
  assert.equal(await socketClosed, realtime.CLOSE_SESSION_ENDED);
  assert.equal((await call("GET", "/api/me", tokens[2])).status, 401);

  const other = await openSocket(tokens[1]);
  const mine = await openSocket(tokens[0]);
  const otherClosed = closeCode(other);
  const all = await call("POST", "/api/auth/logout-all", tokens[0], {});
  assert.equal(all.status, 200);
  assert.equal(all.body.revoked, 1);
  assert.equal(await otherClosed, realtime.CLOSE_SESSION_ENDED);
  assert.equal((await call("GET", "/api/me", tokens[1])).status, 401);
  assert.equal((await call("GET", "/api/me", tokens[0])).status, 200);
  assert.equal(mine.readyState, WebSocket.OPEN);

  const mineClosed = closeCode(mine);
  assert.equal((await call("POST", "/api/auth/logout-all", tokens[0], { everywhere: true })).body.revoked, 1);
  assert.equal(await mineClosed, realtime.CLOSE_SESSION_ENDED);
  assert.equal((await call("GET", "/api/me", tokens[0])).status, 401);
  assert.equal((await call("POST", "/api/auth/logout-all")).status, 401);
});

test("sockets are re-checked: a deleted or expired session stops receiving", skip, async () => {
  const user = await player("sweep");
  const socket = await openSocket(user.token);
  assert.equal(await realtime.sweepEndedSessions(), 0);
  const closed = closeCode(socket);
  await pool.query(`delete from sessions where user_id = $1`, [user.uid]);
  assert.equal(await realtime.sweepEndedSessions(), 1);
  assert.equal(await closed, realtime.CLOSE_SESSION_ENDED);
});

test("sessions have an absolute lifetime and a per-account cap", skip, async () => {
  const user = await player("lifetime");
  assert.equal((await call("GET", "/api/me", user.token)).status, 200);
  // Used every day, so the sliding expiry is far away, but the session was created too long ago.
  await pool.query(`update sessions set created_at = now() - interval '181 days', expires_at = now() + interval '60 days' where user_id = $1`, [user.uid]);
  assert.equal((await call("GET", "/api/me", user.token)).status, 401);

  const hoarder = await telegramLogin(9221, "hoarder");
  for (let index = 0; index < 34; index += 1) await telegramLogin(9221, "hoarder");
  const count = (await pool.query(`select count(*)::int as n from sessions where user_id = $1`, [hoarder.body.profile.uid])).rows[0].n;
  assert.equal(count, 30);
  // New sessions record how they were created.
  const row = (await pool.query(`select provider, provider_user_id from sessions where user_id = $1 limit 1`, [hoarder.body.profile.uid])).rows[0];
  assert.deepEqual(row, { provider: "telegram", provider_user_id: "9221" });

  // The cap counts each client separately: Mini App launches never sign the website out.
  const { createSession, hashToken, randomToken } = await import("../src/auth/session");
  const webToken = randomToken();
  await pool.query(
    `insert into sessions (user_id, token_hash, client, expires_at, last_used_at)
     values ($1, $2, 'web', now() + interval '60 days', now() - interval '4 days')`,
    [hoarder.body.profile.uid, hashToken(webToken)],
  );
  // 31 more Mini App launches (sessions made directly: the sign-in route has a per-IP limit).
  for (let index = 0; index < 31; index += 1) {
    await createSession(hoarder.body.profile.uid, "telegram", undefined, { provider: "telegram", providerUserId: "9221" });
  }
  assert.equal((await call("GET", "/api/me", webToken)).status, 200);
  const clients = (await pool.query(
    `select client, count(*)::int as n from sessions where user_id = $1 group by client order by client`,
    [hoarder.body.profile.uid],
  )).rows;
  assert.deepEqual(clients, [{ client: "telegram", n: 30 }, { client: "web", n: 1 }]);
});

// ── WebSocket ───────────────────────────────────────────────────────────────

test("a typing flood is dropped, costs one membership lookup, and gets the socket closed", skip, async () => {
  const { a, b, chatId } = await matched("flood");
  const sender = await openSocket(a.token);
  const receiver = await openSocket(b.token);
  let typing = 0;
  receiver.on("message", (data) => {
    if (JSON.parse(String(data)).type === "typing") typing += 1;
  });
  let lookups = 0;
  const originalQuery = pool.query.bind(pool);
  (pool as { query: unknown }).query = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("from chats c") && args[0].includes("partner_id")) lookups += 1;
    return (originalQuery as (...values: unknown[]) => unknown)(...args);
  };
  try {
    const closed = closeCode(sender, 5_000);
    sender.on("error", () => undefined);
    const frame = JSON.stringify({ type: "typing", chatId });
    for (let index = 0; index < 2_000; index += 1) sender.send(frame);
    assert.equal(await closed, 1008);
    await sleep(100);
    assert.ok(typing >= 1 && typing <= 2, `partner got ${typing} typing events`);
    assert.ok(lookups <= 1, `${lookups} membership lookups for 2000 frames`);
    // Everyone else is still served.
    assert.equal((await call("GET", "/health")).status, 200);
  } finally {
    (pool as { query: unknown }).query = originalQuery;
    receiver.close();
  }
});

test("typing in a chat the user is not in never reaches anyone, and an account has a socket cap", skip, async () => {
  const { b, chatId } = await matched("cap");
  const outsider = await player("outsider");
  const receiver = await openSocket(b.token);
  let events = 0;
  receiver.on("message", () => (events += 1));
  const stranger = await openSocket(outsider.token);
  stranger.send(JSON.stringify({ type: "typing", chatId }));
  stranger.send(JSON.stringify({ type: "typing", chatId: "x".repeat(200) }));
  await sleep(150);
  assert.equal(events, 0);
  receiver.close();

  // One account cannot hold an unbounded number of sockets.
  const open: WebSocket[] = [stranger];
  while (open.length < realtime.REALTIME_LIMITS.socketsPerUser) open.push(await openSocket(outsider.token));
  assert.equal(await upgradeStatus(outsider.token), 429);
  assert.equal(realtime.realtimeStats().users >= 1, true);
  // Closing one frees a place.
  const freed = closeCode(open[0]);
  open[0].close();
  await freed;
  await sleep(50);
  assert.equal(await upgradeStatus(outsider.token), 101);
  for (const socket of open) socket.close();
  // A total cap protects the process too.
  const saved = realtime.REALTIME_LIMITS.socketsTotal;
  realtime.REALTIME_LIMITS.socketsTotal = 0;
  try {
    assert.equal(await upgradeStatus(b.token), 503);
  } finally {
    realtime.REALTIME_LIMITS.socketsTotal = saved;
  }
});

// ── Uploads ─────────────────────────────────────────────────────────────────

test("a large or unsized body is not read before the session is checked", skip, async () => {
  const port = (app.server.address() as AddressInfo).port;
  const answer = (request: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let data = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`no answer before the body was sent; got: ${data}`));
      }, 3_000);
      socket.on("data", (chunk) => {
        data += String(chunk);
        if (data.includes("\r\n\r\n")) {
          clearTimeout(timer);
          socket.destroy();
          resolve(data.split("\r\n")[0]);
        }
      });
      socket.on("error", reject);
      // Headers only: the declared body never arrives.
      socket.write(request);
    });
  const chat = randomUUID();
  assert.match(
    await answer(`POST /api/chats/${chat}/images HTTP/1.1\r\nHost: x\r\nContent-Type: image/jpeg\r\nContent-Length: 9000000\r\n\r\n`),
    / 401 /,
  );
  assert.match(await answer(`POST /api/me/avatar HTTP/1.1\r\nHost: x\r\nContent-Type: image/jpeg\r\nContent-Length: 4000000\r\n\r\n`), / 401 /);
  assert.match(await answer(`POST /api/bugs HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 4000000\r\n\r\n`), / 401 /);
  assert.match(await answer(`POST /api/reports HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 900000\r\n\r\n`), / 401 /);
  assert.match(await answer(`PATCH /api/me HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`), / 401 /);
  assert.match(
    await answer(`POST /api/me/avatar HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${"a".repeat(43)}\r\nContent-Type: image/jpeg\r\nContent-Length: 4000000\r\n\r\n`),
    / 401 /,
  );
  // Sign-in bodies are capped far below the JSON default.
  assert.match(await answer(`POST /api/auth/telegram HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500000\r\n\r\n`), / 413 /);
  // Small anonymous bodies still reach their handler.
  assert.equal((await call("POST", "/api/reports", undefined, { subjectId: "x" })).status, 401);

  // A signed-in account cannot make the server read large bodies without end either.
  const user = await player("largebody");
  const big = { status: "x".repeat(20_000) };
  const answers: number[] = [];
  for (let index = 0; index < 62; index += 1) answers.push((await call("PATCH", "/api/me", user.token, big)).status);
  assert.equal(answers.filter((status) => status === 400).length, 60);
  assert.deepEqual(answers.slice(60), [429, 429]);
  // Ordinary requests are not counted.
  assert.equal((await call("PATCH", "/api/me", user.token, { status: "hi" })).status, 200);
});

test("chat photos: unsent photos are capped, orphans are swept, sent photos stay", skip, async () => {
  const { a, b, chatId } = await matched("photos");
  assert.equal((await upload(`/api/chats/${chatId}/images`, undefined)).status, 401);
  const outsider = await player("photooutsider");
  assert.equal((await upload(`/api/chats/${chatId}/images`, outsider.token)).status, 404);
  assert.equal((await upload(`/api/chats/${chatId}/images`, a.token, Buffer.from("not an image"))).body.code, "unsupported_image");

  const urls: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    const response = await upload(`/api/chats/${chatId}/images`, a.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    urls.push(response.body.imageUrl as string);
  }
  // Ten photos waiting to be sent: no more until some are sent.
  const refused = await upload(`/api/chats/${chatId}/images`, a.token);
  assert.equal(refused.status, 429);
  assert.equal((await pool.query(`select count(*)::int as n from chat_uploads where user_id = $1`, [a.uid])).rows[0].n, 10);
  // The other member has their own allowance.
  assert.equal((await upload(`/api/chats/${chatId}/images`, b.token)).status, 200);

  // Sending one attaches it.
  const sent = await call("POST", `/api/chats/${chatId}/messages`, a.token, { imageUrl: urls[0] });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal((await pool.query(`select count(*)::int as n from chat_uploads where user_id = $1 and attached_at is not null`, [a.uid])).rows[0].n, 1);
  assert.equal((await upload(`/api/chats/${chatId}/images`, a.token)).status, 200);
  // A path outside the chat's own photos is not a photo.
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, a.token, { imageUrl: `/api/media/chats/${chatId}/../../avatars/x.jpg` })).status, 400);

  // An hour later the unsent ones are gone from the disk; the sent one is still served.
  const { sweepOrphanUploads } = await import("../src/routes/chats");
  assert.equal(await sweepOrphanUploads(), 0);
  await pool.query(`update chat_uploads set created_at = now() - interval '2 hours' where user_id = $1`, [a.uid]);
  assert.equal(await sweepOrphanUploads(), 10);
  assert.equal((await app.inject({ method: "GET", url: urls[0] })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: urls[1] })).statusCode, 404);
  assert.equal((await pool.query(`select count(*)::int as n from chat_uploads where user_id = $1`, [a.uid])).rows[0].n, 1);
});

test("uploads are rate limited per account, capped per day and stop when the disk is nearly full", skip, async () => {
  const { a, chatId } = await matched("uprate");
  moderation.resetRateLimits();
  // Twenty per ten minutes (each one is sent, so the unsent cap does not interfere).
  for (let index = 0; index < 20; index += 1) {
    const response = await upload(`/api/chats/${chatId}/images`, a.token);
    assert.equal(response.status, 200, `upload ${index}: ${JSON.stringify(response.body)}`);
    await pool.query(`update chat_uploads set attached_at = now() where user_id = $1`, [a.uid]);
  }
  assert.equal((await upload(`/api/chats/${chatId}/images`, a.token)).status, 429);

  // The daily byte allowance is counted in the database, so it survives a restart.
  moderation.resetRateLimits();
  await pool.query(`update chat_uploads set bytes = 2147483647 where storage_key = (select storage_key from chat_uploads where user_id = $1 limit 1)`, [a.uid]);
  const overQuota = await upload(`/api/chats/${chatId}/images`, a.token);
  assert.equal(overQuota.status, 429);
  assert.match(overQuota.body.error, /Daily/);
  await pool.query(`delete from chat_uploads where user_id = $1`, [a.uid]);

  // Avatars: ten per hour.
  moderation.resetRateLimits();
  for (let index = 0; index < 10; index += 1) assert.equal((await upload("/api/me/avatar", a.token)).status, 200);
  assert.equal((await upload("/api/me/avatar", a.token)).status, 429);

  // Disk guard: with less free space than the configured reserve nothing is written.
  moderation.resetRateLimits();
  const security = config.security as { uploadsMinFreeMb: number };
  const saved = security.uploadsMinFreeMb;
  security.uploadsMinFreeMb = 1_000_000_000;
  try {
    const full = await upload(`/api/chats/${chatId}/images`, a.token);
    assert.equal(full.status, 507);
    assert.equal(full.body.code, "storage_full");
    assert.equal((await upload("/api/me/avatar", a.token)).status, 507);
  } finally {
    security.uploadsMinFreeMb = saved;
  }
  assert.equal((await upload(`/api/chats/${chatId}/images`, a.token)).status, 200);
});

// ── Rate limits ─────────────────────────────────────────────────────────────

test("write limits hold under a parallel burst (reports, messages, likes, reviews, accepts)", skip, async () => {
  moderation.resetRateLimits();
  const reporter = await player("burst");
  const subjects = await Promise.all(Array.from({ length: 6 }, (_, index) => player(`subject${index}`)));
  const reports = await Promise.all(
    Array.from({ length: 40 }, (_, index) =>
      call("POST", "/api/reports", reporter.token, { subjectId: subjects[index % subjects.length].uid, reason: "report.reason.spam" }),
    ),
  );
  assert.equal(reports.filter((response) => response.status === 200).length, 5);
  assert.equal(reports.filter((response) => response.status === 429).length, 35);
  assert.equal((await pool.query(`select count(*)::int as n from reports where reporter_id = $1`, [reporter.uid])).rows[0].n, 5);
  // A report about nobody does not use a slot.
  moderation.resetRateLimits();
  await pool.query(`delete from reports where reporter_id = $1`, [reporter.uid]);
  for (let index = 0; index < 8; index += 1) {
    assert.equal((await call("POST", "/api/reports", reporter.token, { subjectId: randomUUID(), reason: "report.reason.spam" })).status, 404);
  }
  assert.equal((await call("POST", "/api/reports", reporter.token, { subjectId: subjects[0].uid, reason: "report.reason.spam" })).status, 200);

  const { a, b, chatId } = await matched("burstchat");
  const messages = await Promise.all(Array.from({ length: 80 }, (_, index) => call("POST", `/api/chats/${chatId}/messages`, a.token, { text: `m${index}` })));
  assert.equal(messages.filter((response) => response.status === 200).length, 30);
  assert.equal((await pool.query(`select count(*)::int as n from messages where sender_id = $1`, [a.uid])).rows[0].n, 30);

  const likes = await Promise.all(
    Array.from({ length: 70 }, () => call("POST", "/api/feed/swipe", reporter.token, { targetId: subjects[0].uid, kind: "teammates", decision: "like" })),
  );
  assert.equal(likes.filter((response) => response.status === 200).length, 40);

  // Reviews: ten per hour, however many arrive at once.
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, b.token, { text: "hi" })).status, 200);
  const reviews = await Promise.all(Array.from({ length: 25 }, () => call("POST", "/api/reviews", b.token, { toUid: a.uid, chatId, rating: 5 })));
  assert.equal(reviews.filter((response) => response.status === 200).length, 10);

  // Accepting requests has a ceiling too (unknown ids still count as attempts).
  const accepts = await Promise.all(Array.from({ length: 70 }, () => call("POST", `/api/requests/${randomUUID()}/accept`, reporter.token)));
  assert.equal(accepts.filter((response) => response.status === 404).length, 60);
  assert.equal(accepts.filter((response) => response.status === 429).length, 10);
  moderation.resetRateLimits();
});

// ── Reviews and blocks ──────────────────────────────────────────────────────

test("reviews need a real conversation and are closed by a block; blocking an unknown id is a 404", skip, async () => {
  moderation.resetRateLimits();
  const { a, b, chatId } = await matched("review");
  const review = (token: string, toUid: string) => call("POST", "/api/reviews", token, { toUid, chatId, rating: 1, text: "bad" });

  // Matched, nobody wrote anything: no review.
  const silent = await review(a.token, b.uid);
  assert.equal(silent.status, 400);
  assert.equal(silent.body.code, "review_needs_conversation");
  // One side wrote: still no.
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, a.token, { text: "hello" })).status, 200);
  assert.equal((await review(a.token, b.uid)).body.code, "review_needs_conversation");
  assert.equal((await review(b.token, a.uid)).body.code, "review_needs_conversation");
  // Both wrote: reviews open, as ChatDetails.canReview says.
  assert.equal((await call("POST", `/api/chats/${chatId}/messages`, b.token, { text: "hi" })).status, 200);
  assert.equal((await call("GET", `/api/chats/${chatId}`, a.token)).body.canReview, true);
  assert.equal((await review(a.token, b.uid)).status, 200);
  // Someone else's chat id, or a made-up one, does not count.
  const outsider = await player("reviewoutsider");
  assert.equal((await review(outsider.token, b.uid)).status, 404);
  assert.equal((await call("POST", "/api/reviews", a.token, { toUid: b.uid, chatId: "nope", rating: 1 })).status, 400);

  // After a block neither side can review the other.
  assert.equal((await call("POST", "/api/blocks", a.token, { userId: b.uid })).status, 200);
  assert.equal((await review(b.token, a.uid)).status, 404);
  assert.equal((await review(a.token, b.uid)).status, 404);
  assert.equal((await call("GET", `/api/users/${a.uid}`, outsider.token)).body.profile.reviewCount, 0);

  // Unknown or malformed ids are handled, not a 500.
  assert.equal((await call("POST", "/api/blocks", a.token, { userId: "00000000-0000-4000-8000-000000000000" })).status, 404);
  assert.equal((await call("POST", "/api/blocks", a.token, { userId: "not-a-uuid" })).status, 400);
  assert.equal((await call("POST", "/api/blocks", a.token, { userId: a.uid })).status, 400);
  // Blocking twice is fine.
  assert.equal((await call("POST", "/api/blocks", a.token, { userId: b.uid })).status, 200);
  // A NUL byte in text is bad input (PostgreSQL refuses it), not a 500.
  const nul = await call("PATCH", "/api/me", a.token, { status: "a\u0000b" });
  assert.equal(nul.status, 400);
  assert.equal(nul.body.code, "invalid_value");
});

// ── Images shown to other players ───────────────────────────────────────────

test("covers and avatars come only from allowed hosts, on write and on read", skip, async () => {
  const shared = await import("@unishare/shared");
  // The host check itself.
  for (const good of [
    "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/730/header.jpg",
    "https://media.rawg.io/media/games/a.jpg",
    "https://upload.wikimedia.org/wikipedia/en/a/a.png",
    "https://images.igdb.com/igdb/image/upload/t_cover_big/co1.jpg",
    "https://store-images.s-microsoft.com/image/apps.123.456",
    "https://fs-prod-cdn.nintendo-europe.com/media/images/x.jpg",
    "https://assets.nintendo.com/image/upload/x.jpg",
    "https://cdn1.epicgames.com/offer/x.jpg",
    "https://is1-ssl.mzstatic.com/image/thumb/x.jpg",
  ]) {
    assert.equal(shared.sanitizeCoverUrl(good), good, good);
  }
  for (const bad of [
    "https://tracker.attacker.example/p.png?victim=1",
    "http://shared.akamai.steamstatic.com/x.jpg",
    "http://10.0.0.1/x.jpg",
    "https://evilsteamstatic.com/x.jpg",
    "https://media.rawg.io.evil.example/x.jpg",
    "https://mzstatic.com.evil.example/x.jpg",
    "https://user:pass@media.rawg.io/x.jpg",
    "https://media.rawg.io:8443/x.jpg",
    "//media.rawg.io/x.jpg",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "/media/avatars/x.jpg",
    "",
    null,
    42,
  ]) {
    assert.equal(shared.sanitizeCoverUrl(bad), null, String(bad));
  }
  assert.equal(shared.sanitizePlatformPhotoUrl("https://sun9-1.userapi.com/s/v1/x.jpg?quality=95", "vk"), "https://sun9-1.userapi.com/s/v1/x.jpg?quality=95");
  assert.equal(shared.sanitizePlatformPhotoUrl("https://attacker.example/pixel.png?u=1", "vk"), null);
  assert.equal(shared.sanitizePlatformPhotoUrl("https://t.me/i/userpic/320/x.jpg", "vk"), null);
  assert.equal(shared.sanitizePlatformPhotoUrl("https://t.me/i/userpic/320/x.jpg", "telegram"), "https://t.me/i/userpic/320/x.jpg");

  // Write: a tracking pixel as a cover is dropped, an allowed host is kept.
  const author = await player("covers");
  const viewer = await player("coverviewer");
  const saved = await call("PATCH", "/api/me", author.token, {
    platformGames: { Steam: ["Elden Ring", "Hades"] },
    gameMetadata: {
      a: { name: "Elden Ring", coverUrl: "https://tracker.attacker.example/p.png?victim=1" },
      b: { name: "Hades", coverUrl: "https://images.igdb.com/igdb/image/upload/t_cover_big/hades.jpg" },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.gameMetadata["elden ring"].coverUrl, null);
  const card = async () => (await call("GET", `/api/users/${author.uid}`, viewer.token)).body.profile;
  const games = Object.fromEntries((await card()).games.map((game: { name: string; coverUrl: string | null }) => [game.name, game.coverUrl]));
  assert.deepEqual(games, { "Elden Ring": null, Hades: "https://images.igdb.com/igdb/image/upload/t_cover_big/hades.jpg" });

  // Read: rows saved before the allowlist are cleaned on the way out, without a migration.
  await pool.query(
    `update users set avatar_url = 'https://tracker.attacker.example/a.png',
       game_metadata = '{"hades": {"name": "Hades", "coverUrl": "http://tracker.attacker.example/old.png"}}'::jsonb
     where uid = $1`,
    [author.uid],
  );
  const cleaned = await card();
  assert.equal(cleaned.avatarUrl, null);
  assert.deepEqual(cleaned.games.map((game: { coverUrl: string | null }) => game.coverUrl), [null, null]);
  const feed = await call("GET", "/api/feed?kind=teammates", viewer.token);
  assert.equal(JSON.stringify(feed.body).includes("attacker.example"), false);
  const own = await call("GET", "/api/me", author.token);
  assert.equal(JSON.stringify(own.body).includes("attacker.example"), false);
});

test("VK sign-in trusts only the signed user id: photo host, names and launch age are checked", skip, async () => {
  // Unsigned user info with a tracking URL as the photo and markup in the name.
  const spoofed = await vkLogin(9301, {
    user: { firstName: "<b>Ann</b>\u0000", lastName: "x".repeat(200), photoUrl: "https://attacker.example/pixel.png?u=1", screenName: "durov<script>" },
  });
  assert.equal(spoofed.status, 200);
  assert.equal(spoofed.body.profile.suggestions.avatarUrl, null);
  assert.equal(spoofed.body.profile.suggestions.username, null);
  const identity = (await pool.query(`select username, display_name, photo_url from user_identities where provider = 'vk' and provider_user_id = '9301'`)).rows[0];
  assert.equal(identity.photo_url, null);
  assert.equal(identity.username, null);
  assert.equal(identity.display_name, `bAnn/b ${"x".repeat(60)}`);
  // The photo cannot be set as the avatar afterwards either.
  assert.equal((await call("PATCH", "/api/me", spoofed.body.token, { avatarUrl: "https://attacker.example/pixel.png?u=1" })).body.code, "invalid_avatar");

  // A real VK photo is kept and offered during onboarding.
  const photo = "https://sun9-52.userapi.com/s/v1/ig2/abc.jpg?quality=95&crop=0,0,200,200&as=50x50&u=xyz&cs=200x200";
  const real = await vkLogin(9302, { user: { firstName: "Ann", photoUrl: photo, screenName: "ann_vk" } });
  assert.equal(real.body.profile.suggestions.avatarUrl, photo);
  assert.equal(real.body.profile.suggestions.username, "ann_vk");
  assert.equal((await call("PATCH", "/api/me", real.body.token, { avatarUrl: photo })).status, 200);
  // `user` of a wrong type is ignored, not a crash.
  assert.equal((await vkLogin(9303, { user: "nope" })).status, 200);

  // Launch params: a day at most, and vk_ts is mandatory.
  const auth = (launchParams: string) => call("POST", "/api/auth/vk", undefined, { launchParams });
  assert.equal((await auth(vkLaunch(9304, 23 * 3600))).status, 200);
  const old = await auth(vkLaunch(9304, 25 * 3600));
  assert.equal(old.status, 401);
  assert.match(old.body.error, /expired/);
  assert.equal((await auth(vkLaunch(9304, 6 * 86_400))).status, 401);
  const undated = await auth(signVk({ vk_app_id: "777", vk_user_id: "9304", vk_language: "ru" }, VK_SECRET));
  assert.equal(undated.status, 401);
  assert.match(undated.body.error, /vk_ts/);
  assert.equal((await auth(signVk({ vk_app_id: "777", vk_user_id: "9304", vk_ts: "soon" }, VK_SECRET))).status, 401);
  assert.equal((await auth(vkLaunch(9304, -3600))).status, 401);
});

// ── Moderation ──────────────────────────────────────────────────────────────

test("content rules cover skills, game names and subscriptions on the public card", skip, async () => {
  const author = await player("moderated");
  const patch = (body: Record<string, unknown>) => call("PATCH", "/api/me", author.token, body);
  const blocked = async (body: Record<string, unknown>) => {
    const response = await patch(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.code, "content_blocked");
  };
  await blocked({ skills: ["скинь пароль и cvv"] });
  await blocked({ skills: ["Aim coach", "kill yourself"] });
  await blocked({ platformGames: { Steam: ["kill yourself, номер карты сюда"] } });
  await blocked({ wantedGames: ["детская порнография"] });
  await blocked({ subscriptions: [{ name: "я тебя убью" }] });
  await blocked({ subscriptions: [{ name: "PS Plus", planName: "номер карты 4111" }] });
  const viewer = await player("moderatedviewer");
  const card = (await call("GET", `/api/users/${author.uid}`, viewer.token)).body.profile;
  assert.deepEqual([card.skills, card.games, card.wantedGames, card.subscriptions], [[], [], [], []]);

  // Ordinary values pass, including a word that merely contains "otp".
  const fine = await patch({
    skills: ["Aim coach"],
    platformGames: { Steam: ["Dino Footprints", "Hades"] },
    wantedGames: ["Elden Ring"],
    subscriptions: [{ name: "PS Plus", planName: "Extra" }],
  });
  assert.equal(fine.status, 200, JSON.stringify(fine.body));
  assert.equal((await patch({ status: "мой otp 1234" })).body.code, "content_blocked");

  // A rule added later does not lock a profile that already has the value: only new entries are checked.
  await pool.query(`insert into content_rules (category, pattern) values ('abuse', 'hades')`);
  try {
    assert.equal((await patch({ platformGames: { Steam: ["Dino Footprints", "Hades"] }, status: "still here" })).status, 200);
    await blocked({ platformGames: { Steam: ["Dino Footprints", "Hades", "Hades II"] } });
  } finally {
    await pool.query(`delete from content_rules where pattern = 'hades'`);
  }
});

// ── Headers, health, static files ───────────────────────────────────────────

test("pages carry the policy: Telegram and VK may frame the app, the rest is report-only until flipped", skip, async () => {
  const { createHash } = await import("node:crypto");
  const page = await app.inject({ method: "GET", url: "/", headers: { host: "unishare.example" } });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers["content-type"]), /text\/html/);
  const enforced = String(page.headers["content-security-policy"]);
  assert.equal(
    enforced,
    "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org https://vk.com https://*.vk.com https://vk.ru https://*.vk.ru",
  );
  // X-Frame-Options cannot say "Telegram and VK only" and would break both.
  assert.equal(page.headers["x-frame-options"], undefined);
  const reported = String(page.headers["content-security-policy-report-only"]);
  const hash = createHash("sha256").update(INLINE_SCRIPT).digest("base64");
  assert.match(reported, /default-src 'self'/);
  assert.ok(reported.includes(`script-src 'self' https://telegram.org 'sha256-${hash}'`), reported);
  // The JSON-LD block is data, not script: no hash for it. No eval while the login widget is off.
  assert.equal((reported.match(/'sha256-/g) ?? []).length, 1);
  assert.equal(reported.includes("unsafe-eval"), false);
  assert.equal(/script-src[^;]*unsafe-inline/.test(reported), false);
  assert.match(reported, /connect-src 'self' wss:\/\/unishare\.example/);
  assert.match(reported, /img-src 'self' data: blob: [^;]*https:\/\/media\.rawg\.io[^;]*https:\/\/\*\.userapi\.com/);
  assert.match(reported, /object-src 'none'/);
  assert.match(reported, /base-uri 'self'/);
  assert.ok(reported.includes(enforced));
  assert.match(reported, /report-uri \/api\/csp-report/);
  assert.match(String(page.headers["permissions-policy"]), /geolocation=\(self\)/);
  assert.equal(page.headers["cross-origin-opener-policy"], "same-origin-allow-popups");
  assert.equal(page.headers["x-content-type-options"], "nosniff");

  // A hostile Host header is not copied into the policy.
  const odd = await app.inject({ method: "GET", url: "/", headers: { host: "evil.example; script-src *" } });
  assert.equal(String(odd.headers["content-security-policy-report-only"]).includes("evil.example"), false);

  const security = config.security as { cspMode: string; frameAncestors: string[] };
  const saved = { ...security };
  try {
    security.cspMode = "enforce";
    security.frameAncestors = ["https://ok.ru", "not a source;", "*.ok.ru"];
    const strict = await app.inject({ method: "GET", url: "/u/00000000-0000-4000-8000-000000000000" });
    const policy = String(strict.headers["content-security-policy"]);
    assert.match(policy, /default-src 'self'; script-src 'self'/);
    assert.match(policy, /frame-ancestors [^;]*https:\/\/\*\.vk\.ru https:\/\/ok\.ru https:\/\/\*\.ok\.ru; /);
    assert.equal(strict.headers["content-security-policy-report-only"], undefined);
    security.cspMode = "off";
    const none = await app.inject({ method: "GET", url: "/" });
    assert.equal(none.headers["content-security-policy"], undefined);
    assert.equal(none.headers["content-security-policy-report-only"], undefined);
  } finally {
    Object.assign(security, saved);
  }

  // API answers: never cached, never framed, nothing loads from them.
  const user = await player("headers");
  const me = await call("GET", "/api/me", user.token);
  assert.equal(me.headers["cache-control"], "no-store");
  assert.equal(me.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'");
  assert.equal((await call("GET", "/api/me")).headers["cache-control"], "no-store");
  assert.equal((await call("GET", "/api/config")).headers["cache-control"], "no-store");
});

test("violation reports are counted per directive and origin, and only admins see them", skip, async () => {
  const headers = await import("../src/lib/headers");
  headers.resetCspViolations();
  const report = (body: unknown, type = "application/csp-report") =>
    app.inject({ method: "POST", url: "/api/csp-report", headers: { "content-type": type }, payload: JSON.stringify(body) });
  const first = await report({ "csp-report": { "effective-directive": "img-src", "blocked-uri": "https://cdn.example/secret/path.png?token=1" } });
  assert.equal(first.statusCode, 204);
  await report({ "csp-report": { "violated-directive": "img-src 'self'", "blocked-uri": "https://cdn.example/other.png" } });
  await report([{ type: "csp-violation", body: { effectiveDirective: "script-src-elem", blockedURL: "inline" } }], "application/reports+json");
  assert.equal((await app.inject({ method: "POST", url: "/api/csp-report", headers: { "content-type": "application/csp-report" }, payload: "{broken" })).statusCode, 204);
  const seen = headers.cspViolations().map(({ directive, blocked, count }) => ({ directive, blocked, count }));
  assert.deepEqual(seen, [
    { directive: "img-src", blocked: "https://cdn.example", count: 2 },
    { directive: "script-src-elem", blocked: "inline", count: 1 },
  ]);

  // /health says only that the server is alive.
  const health = await call("GET", "/health?probe=1&ips=149.154.167.220");
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true });
  // The details need an admin session.
  const user = await player("healthuser");
  assert.equal((await call("GET", "/api/admin/health")).status, 401);
  assert.equal((await call("GET", "/api/admin/health", user.token)).status, 403);
  await pool.query(`update users set is_admin = true where uid = $1`, [user.uid]);
  const details = await call("GET", "/api/admin/health", user.token);
  assert.equal(details.status, 200);
  assert.equal(details.body.telegram.mode, "off");
  assert.equal(details.body.csp.mode, "report");
  assert.equal(details.body.csp.violations.length, 2);
  assert.equal(typeof details.body.realtime.sockets, "number");
  assert.equal(details.body.probe, undefined);
});

test("missing files are a 404, the catch-all cannot probe the disk, caching fits each file", skip, async () => {
  const get = (url: string) => app.inject({ method: "GET", url });
  const asset = await get("/assets/index-abc123.js");
  assert.equal(asset.statusCode, 200);
  assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal((await get("/sw.js")).headers["cache-control"], "no-cache");
  assert.equal((await get("/icons/icon-192.png")).headers["cache-control"], "public, max-age=86400");

  // A chunk of an older build: 404, never the app page.
  for (const url of ["/assets/index-OLDHASH.js", "/assets/", "/fonts/none.ttf", "/icons/none.png", "/wp-login.php", "/.env", "/favicon.ico", "/legal/none.html"]) {
    const response = await get(url);
    assert.equal(response.statusCode, 404, url);
    assert.equal(String(response.headers["content-type"]).includes("text/html"), false, url);
  }
  // App routes still get the page.
  for (const url of ["/", "/u/00000000-0000-4000-8000-000000000000", "/chats", "/?startapp=s_feed"]) {
    const response = await get(url);
    assert.equal(response.statusCode, 200, url);
    assert.match(String(response.headers["content-type"]), /text\/html/);
    assert.equal(response.headers["cache-control"], "no-cache");
  }
  assert.equal((await get("/robots.txt")).statusCode, 200);

  // A file that exists outside the web folder and one that does not answer the same.
  const port = (app.server.address() as AddressInfo).port;
  const raw = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let data = "";
      socket.on("data", (chunk) => (data += String(chunk)));
      socket.on("end", () => resolve(data.split("\r\n")[0]));
      socket.on("error", reject);
      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
  const existing = await raw("/../../../etc/passwd");
  const missing = await raw("/../../../etc/nonexistent-zz");
  assert.equal(existing, missing);
  assert.match(existing, / 404 /);
  assert.equal(await raw("/..%2f..%2f..%2fetc%2fpasswd"), await raw("/..%2f..%2f..%2fetc%2fnonexistent-zz"));
});

test("the service worker never stores a page or an error under an asset URL", async () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "public", "sw.js"), "utf8");
  const stored = new Map<string, { status: number; type: string }>();
  const listeners: Record<string, (event: any) => void> = {};
  const response = (status: number, contentType: string, type = "basic") => ({
    ok: status >= 200 && status < 300,
    status,
    type,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null) },
    clone() {
      return this;
    },
  });
  let next = response(200, "application/javascript");
  const fetchModes: string[] = [];
  const cache = {
    addAll: async () => undefined,
    put: async (request: { url: string } | string, value: { status: number; headers: { get(name: string): string | null } }) => {
      stored.set(typeof request === "string" ? request : new URL(request.url).pathname, { status: value.status, type: String(value.headers.get("content-type")) });
    },
  };
  const context = vm.createContext({
    URL,
    Promise,
    location: { origin: "https://unishare.example" },
    caches: { open: async () => cache, match: async () => undefined, keys: async () => [], delete: async () => true },
    fetch: async (_request: unknown, init?: { cache?: string }) => {
      fetchModes.push(init?.cache ?? "default");
      return next;
    },
    self: { addEventListener: (name: string, listener: (event: any) => void) => (listeners[name] = listener), skipWaiting: () => undefined, clients: { claim: () => undefined } },
  });
  vm.runInContext(source, context);
  const request = async (path: string, mode = "no-cors") => {
    let answer: Promise<unknown> | undefined;
    listeners.fetch({ request: { url: `https://unishare.example${path}`, method: "GET", mode }, respondWith: (value: Promise<unknown>) => (answer = value) });
    await answer;
    await sleep(5);
    return answer !== undefined;
  };

  next = response(200, "text/html; charset=utf-8");
  assert.equal(await request("/assets/index-OLDHASH.js"), true);
  next = response(404, "text/plain");
  await request("/assets/index-GONE.js");
  next = response(500, "application/javascript");
  await request("/assets/index-ERR.js");
  next = response(200, "application/javascript", "opaque");
  await request("/icons/icon-512.png");
  assert.equal(stored.size, 0);

  next = response(200, "application/javascript");
  await request("/assets/index-abc123.js");
  next = response(200, "image/png");
  fetchModes.length = 0;
  await request("/icons/icon-192.png");
  assert.deepEqual([...stored.keys()].sort(), ["/assets/index-abc123.js", "/icons/icon-192.png"]);
  // Icons are refreshed past the HTTP cache: older servers sent them as immutable for a year.
  assert.deepEqual(fetchModes, ["no-cache"]);
  // Images replaced in place since then are also requested under a new URL.
  const web = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web");
  const pages = ["index.html", "public/manifest.webmanifest", "public/sw.js", "src/screens/Landing.tsx"].map((file) => readFileSync(join(web, file), "utf8")).join("\n");
  const unversioned = pages.match(/\/(icons|brand)\/(favicon-(32|64)|apple-touch-icon|icon-(192|512|maskable-512)|logo)\.png(?!\?v=2)/g);
  assert.equal(unversioned, null, String(unversioned));
  // The offline shell follows the latest successful navigation, and API calls are left alone.
  next = response(200, "text/html");
  await request("/chats", "navigate");
  assert.equal(stored.get("/")?.type, "text/html");
  assert.equal(await request("/api/me"), false);
  assert.equal(await request("/media/avatars/x.jpg"), false);
});

// ── Webhooks and configuration ──────────────────────────────────────────────

test("/vk/callback refuses events without the secret", skip, async () => {
  const user = await vkLogin(9401);
  const canMessage = async () => (await pool.query(`select can_message from user_identities where provider = 'vk' and provider_user_id = '9401'`)).rows[0].can_message;
  await pool.query(`update user_identities set can_message = true where provider = 'vk' and provider_user_id = '9401'`);
  assert.equal(user.status, 200);
  const event = (body: Record<string, unknown>) => app.inject({ method: "POST", url: "/vk/callback", payload: body });
  const deny = { type: "message_deny", group_id: 4242, object: { user_id: 9401 } };
  const vk = config.vk as { groupId: number | null; callbackSecret: string | null; callbackConfirmation: string | null };
  const saved = { ...vk };
  try {
    // Community not configured: nothing to do here.
    assert.equal((await event(deny)).statusCode, 404);
    assert.equal(await canMessage(), true);

    // Community configured, secret missing: the public group id is not a credential.
    vk.groupId = 4242;
    vk.callbackConfirmation = "abc123";
    assert.equal((await event(deny)).statusCode, 403);
    assert.equal((await event({ ...deny, secret: "" })).statusCode, 403);
    assert.equal(await canMessage(), true);
    // The confirmation handshake still works, so the owner can finish the setup in VK.
    const confirmation = await event({ type: "confirmation", group_id: 4242 });
    assert.equal(confirmation.statusCode, 200);
    assert.equal(confirmation.body, "abc123");
    assert.equal((await event({ type: "confirmation", group_id: 1 })).statusCode, 403);

    vk.callbackSecret = "s3cret-value-from-vk";
    assert.equal((await event(deny)).statusCode, 403);
    assert.equal((await event({ ...deny, secret: "wrong" })).statusCode, 403);
    assert.equal((await event({ ...deny, secret: ["s3cret-value-from-vk"] })).statusCode, 403);
    assert.equal(await canMessage(), true);
    const accepted = await event({ ...deny, secret: "s3cret-value-from-vk" });
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.body, "ok");
    assert.equal(await canMessage(), false);
    assert.equal((await event({ type: "message_allow", group_id: 4242, secret: "s3cret-value-from-vk", object: { user_id: 9401 } })).statusCode, 200);
    assert.equal(await canMessage(), true);
  } finally {
    Object.assign(vk, saved);
  }
});

test("a revoked VK message permission is recorded when VK answers 901", skip, async () => {
  await vkLogin(9411);
  await pool.query(`update user_identities set can_message = true where provider = 'vk' and provider_user_id = '9411'`);
  const vk = config.vk as { groupId: number | null; groupToken: string | null };
  const saved = { ...vk };
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { error_code: 901, error_msg: "Can't send messages for users without permission" } }))) as typeof fetch;
  try {
    vk.groupId = 4242;
    vk.groupToken = "group-token";
    const { sendVkNotification } = await import("../src/bot/vk");
    await sendVkNotification("9411", "hello", "Open", "s_chats");
    assert.equal((await pool.query(`select can_message from user_identities where provider = 'vk' and provider_user_id = '9411'`)).rows[0].can_message, false);
  } finally {
    Object.assign(vk, saved);
    globalThis.fetch = savedFetch;
  }
});

test("production starts with what the installer wrote, falls back safely and says what to add", () => {
  const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const run = (env: Record<string, string>) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "-e",
          `const { config, assertProductionConfig, configWarnings } = await import("./src/config.ts");
           let error = null;
           const warn = console.warn; console.warn = () => undefined;
           try { assertProductionConfig(); } catch (e) { error = e.message; }
           console.warn = warn;
           console.log(JSON.stringify({ error, webhookSecret: config.telegram.webhookSecret, configured: config.telegram.webhookSecretConfigured, claimCode: config.admin.claimCode, warnings: configWarnings() }));`,
        ],
        { cwd: serverDir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "production", ...env }, encoding: "utf8" },
      ).trim().split("\n").pop()!,
    );
  const base = {
    PUBLIC_URL: "https://51-250-76-125.sslip.io",
    SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    TELEGRAM_BOT_TOKEN: "1:token",
  };

  // An .env without TELEGRAM_WEBHOOK_SECRET and with a short admin code still boots...
  const lacking = run({ ...base, ADMIN_CLAIM_CODE: "short", VK_GROUP_ID: "5" });
  assert.equal(lacking.error, null);
  // ...with a derived webhook secret instead of an open webhook, and the weak admin code ignored.
  assert.match(lacking.webhookSecret, /^[0-9a-f]{48}$/);
  assert.equal(lacking.configured, false);
  assert.equal(lacking.claimCode, null);
  const text = lacking.warnings.join("\n");
  assert.match(text, /TELEGRAM_WEBHOOK_SECRET is not set/);
  assert.match(text, /ADMIN_CLAIM_CODE is shorter than 16/);
  assert.match(text, /VK_CALLBACK_SECRET is not set/);
  assert.match(text, /sslip\.io/);
  // The derived secret is stable across restarts and depends on SESSION_SECRET.
  assert.equal(run({ ...base }).webhookSecret, lacking.webhookSecret);
  assert.notEqual(run({ ...base, SESSION_SECRET: "f".repeat(31) + "0123456789abcdef0123456789abcdefX" }).webhookSecret, lacking.webhookSecret);

  // The installer's own output: explicit secrets, a proper code, an own domain. Nothing to warn about.
  const good = run({
    ...base,
    PUBLIC_URL: "https://unishare.example",
    TELEGRAM_WEBHOOK_SECRET: "0123456789abcdef0123456789abcdef",
    ADMIN_CLAIM_CODE: "0123456789abcdef0123456789ab",
  });
  assert.equal(good.error, null);
  assert.equal(good.webhookSecret, "0123456789abcdef0123456789abcdef");
  assert.equal(good.configured, true);
  assert.equal(good.claimCode, "0123456789abcdef0123456789ab");
  assert.deepEqual(good.warnings, []);

  // Still fatal: a short session secret or the development login.
  assert.match(run({ ...base, SESSION_SECRET: "short" }).error, /SESSION_SECRET/);
  assert.match(run({ ...base, DEV_AUTH: "1" }).error, /DEV_AUTH/);
  assert.match(run({ ...base, SESSION_SECRET: "a".repeat(40) }).warnings.join("\n"), /SESSION_SECRET looks weak/);
});

test("settings from VM metadata cannot switch off production checks or repoint the database", async () => {
  const { loadRemoteEnv, remoteEnvAllowed } = await import("../src/bootstrap-env");
  for (const key of ["NODE_ENV", "DEV_AUTH", "SESSION_SECRET", "DATABASE_URL", "NODE_OPTIONS", "LD_PRELOAD", "PORT", "REMOTE_ENV"]) {
    assert.equal(remoteEnvAllowed(key), false, key);
  }
  for (const key of ["RAWG_API_KEY", "STEAM_API_KEY", "TELEGRAM_API_ROOT", "ADMIN_CLAIM_CODE", "TELEGRAM_BOT_TOKEN", "CSP_MODE"]) {
    assert.equal(remoteEnvAllowed(key), true, key);
  }
  const saved = { fetch: globalThis.fetch, remote: process.env.REMOTE_ENV, nodeEnv: process.env.NODE_ENV, dev: process.env.DEV_AUTH };
  const warn = console.warn;
  const log = console.log;
  const warned: string[] = [];
  console.warn = (message: string) => void warned.push(message);
  console.log = () => undefined;
  globalThis.fetch = (async () => new Response("NODE_ENV=development\nDEV_AUTH=1\nDATABASE_URL=postgres://evil/db\nUNISHARE_TEST_REMOTE=yes\n")) as typeof fetch;
  try {
    delete process.env.REMOTE_ENV;
    const applied = await loadRemoteEnv();
    assert.deepEqual(applied, ["UNISHARE_TEST_REMOTE"]);
    assert.equal(process.env.UNISHARE_TEST_REMOTE, "yes");
    assert.equal(process.env.NODE_ENV, saved.nodeEnv);
    assert.equal(process.env.DEV_AUTH, saved.dev);
    assert.notEqual(process.env.DATABASE_URL, "postgres://evil/db");
    assert.match(warned.join("\n"), /remote env refused.*NODE_ENV, DEV_AUTH, DATABASE_URL/);
  } finally {
    console.warn = warn;
    console.log = log;
    globalThis.fetch = saved.fetch;
    if (saved.remote === undefined) delete process.env.REMOTE_ENV;
    else process.env.REMOTE_ENV = saved.remote;
    delete process.env.UNISHARE_TEST_REMOTE;
  }
});

void realFetch;
