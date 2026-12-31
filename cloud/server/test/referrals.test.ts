// Invite program ("Зови своих") against a real PostgreSQL database: where the code is picked up
// on each platform, when an invite counts, what it gives, the caps, the reversal on ban, the
// bound of the feed boost, the VK switch and what the inviter may see about invited people.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const BOT_TOKEN = "123456:TEST-token";
const VK_SECRET = "vk-test-secret";
process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
process.env.TELEGRAM_BOT_USERNAME = "UniShareTestBot";
process.env.TELEGRAM_BOT_MODE = "off";
process.env.VK_APP_ID = "777";
process.env.VK_APP_SECRET = VK_SECRET;
process.env.PUBLIC_URL = "https://unishare.test";
process.env.DEV_AUTH = "1";
process.env.STORAGE_LOCAL_DIR = `/tmp/unishare-test-${process.pid}`;
process.env.COVER_ENRICHMENT = "0";
process.env.RAWG_API_KEY = "";
delete process.env.REFERRALS_VK;
globalThis.fetch = (async () => {
  throw new Error("network disabled in tests");
}) as typeof fetch;

const hasDatabase = Boolean(process.env.DATABASE_URL);

type App = Awaited<ReturnType<typeof import("../src/app").buildApp>>;
let app: App;
let signInitData: typeof import("../src/auth/telegram").signInitData;
let signVk: typeof import("../src/auth/vk").signVkLaunchParams;
let pool: typeof import("../src/db").pool;
let referrals: typeof import("../src/referrals");
let moderation: typeof import("../src/lib/moderation");
let config: typeof import("../src/config").config;
let shared: typeof import("@unishare/shared");

before(async () => {
  if (!hasDatabase) return;
  const { migrate } = await import("../src/migrate");
  ({ pool } = await import("../src/db"));
  await pool.query(`drop schema public cascade; create schema public;`);
  await migrate(() => undefined);
  ({ signInitData } = await import("../src/auth/telegram"));
  ({ signVkLaunchParams: signVk } = await import("../src/auth/vk"));
  referrals = await import("../src/referrals");
  moderation = await import("../src/lib/moderation");
  ({ config } = await import("../src/config"));
  shared = await import("@unishare/shared");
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

/** REFERRALS_VK is read once at start; the tests flip the loaded value. */
function setVkFlag(value: boolean): void {
  (config.referrals as { vk: boolean }).vk = value;
}

interface Player {
  token: string;
  uid: string;
  invitedBy?: { uid: string; username: string; avatarUrl: string | null } | null;
}

async function devLogin(name: string, ref?: string): Promise<Player> {
  const response = await call("POST", "/api/auth/dev", undefined, { name, ref });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { token: response.body.token, uid: response.body.profile.uid, invitedBy: response.body.invitedBy };
}

async function telegramLogin(id: number, username: string, startParam?: string, ref?: string): Promise<Player> {
  const initData = signInitData(
    {
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id, first_name: `${username} Secretname`, username, language_code: "ru", allows_write_to_pm: true }),
      ...(startParam ? { start_param: startParam } : {}),
    },
    BOT_TOKEN,
  );
  const response = await call("POST", "/api/auth/telegram", undefined, { initData, ref });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { token: response.body.token, uid: response.body.profile.uid, invitedBy: response.body.invitedBy };
}

async function vkLogin(vkUserId: number, ref?: string): Promise<Player> {
  const launchParams = signVk(
    { vk_app_id: "777", vk_user_id: String(vkUserId), vk_language: "ru", vk_platform: "mobile_web", vk_ts: String(Math.floor(Date.now() / 1000)) },
    VK_SECRET,
  );
  const response = await call("POST", "/api/auth/vk", undefined, { launchParams, ref, user: { firstName: "Vk", lastName: "Person" } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { token: response.body.token, uid: response.body.profile.uid, invitedBy: response.body.invitedBy };
}

async function onboard(player: Player, username: string, extra: Record<string, unknown> = {}): Promise<void> {
  const response = await call("PATCH", "/api/me", player.token, {
    username,
    platforms: ["Steam"],
    platformGames: { Steam: ["Dota 2"] },
    onboardingComplete: true,
    ...extra,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

/** A signed-in player with a finished profile and an invite code. */
async function inviter(name: string): Promise<Player & { code: string }> {
  const player = await devLogin(name);
  await onboard(player, name);
  const summary = await call("GET", "/api/me/referrals", player.token);
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  return { ...player, code: summary.body.code };
}

let targets: string[] = [];
/** Profiles to swipe on: the confirmation rule needs five real swipes. */
async function swipeTargets(): Promise<string[]> {
  if (targets.length) return targets;
  for (let index = 0; index < 6; index += 1) {
    const player = await devLogin(`target_${index}`);
    await onboard(player, `target_${index}`);
    targets.push(player.uid);
  }
  return targets;
}

async function swipe(player: Player, count: number, from = 0): Promise<void> {
  const list = await swipeTargets();
  for (let index = from; index < from + count; index += 1) {
    const response = await call("POST", "/api/feed/swipe", player.token, { targetId: list[index], kind: "teammates", decision: "dislike" });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
}

async function referralOf(inviteeId: string): Promise<{ status: string; reason: string | null; inviter_id: string; client: string; provider: string } | undefined> {
  return (await pool.query(`select status, reason, inviter_id, client, provider from referrals where invitee_id = $1`, [inviteeId])).rows[0];
}

async function userRow(uid: string): Promise<{ invites_confirmed: number; boost_until: string | null; avatar_url: string | null }> {
  return (await pool.query(`select invites_confirmed, boost_until, avatar_url from users where uid = $1`, [uid])).rows[0];
}

const DAY = 86_400_000;
const daysFromNow = (iso: string | null) => (iso ? (Date.parse(iso) - Date.now()) / DAY : 0);

/** Brings a new player in through `code` and takes them all the way to a confirmed invite. */
async function confirmedFriend(name: string, code: string): Promise<Player> {
  const friend = await devLogin(name, code);
  await onboard(friend, name);
  await swipe(friend, 5);
  assert.equal((await referralOf(friend.uid))?.status, "confirmed");
  return friend;
}

test("shared: invite deep links, codes and tier maths", async () => {
  const { decodeDeepLink, encodeDeepLink, parseAnyLink, webLink, telegramAppLink, vkAppLink, inviteTier, nextInviteTier, normalizeInviteCode, INVITE_TIERS } =
    await import("@unishare/shared");
  const link = { kind: "invite" as const, code: "abcd2345" };
  assert.equal(encodeDeepLink(link), "r_abcd2345");
  assert.deepEqual(decodeDeepLink("r_ABCD2345"), link);
  assert.equal(decodeDeepLink("r_abcd234"), null);
  assert.equal(decodeDeepLink("r_abcd234l"), null, "l is not in the alphabet");
  assert.equal(webLink("https://unishare.test/", link), "https://unishare.test/?ref=abcd2345");
  assert.deepEqual(parseAnyLink("https://unishare.test/?ref=abcd2345"), link);
  assert.deepEqual(parseAnyLink(telegramAppLink("Bot", null, link)), link);
  assert.deepEqual(parseAnyLink(vkAppLink(777, link)), link);
  assert.deepEqual(decodeDeepLink("s_invite"), { kind: "screen", screen: "invite" });

  assert.equal(normalizeInviteCode("r_ABCD2345"), "abcd2345");
  assert.equal(normalizeInviteCode(" abcd2345 "), "abcd2345");
  assert.equal(normalizeInviteCode("abcd2345; drop table users"), null);
  assert.equal(normalizeInviteCode(12345678), null);

  assert.deepEqual(INVITE_TIERS.map((tier) => [tier.id, tier.invites]), [["duo", 1], ["squad", 3], ["stack", 5], ["raid", 10], ["guild", 25]]);
  const tiers = [0, 1, 2, 3, 4, 5, 9, 10, 24, 25, 400].map((count) => inviteTier(count));
  assert.deepEqual(tiers, [null, "duo", "duo", "squad", "squad", "stack", "stack", "raid", "raid", "guild", "guild"]);
  assert.deepEqual(nextInviteTier(0), { tier: "duo", invites: 1, left: 1 });
  assert.deepEqual(nextInviteTier(3), { tier: "stack", invites: 5, left: 2 });
  assert.deepEqual(nextInviteTier(12), { tier: "guild", invites: 25, left: 13 });
  assert.equal(nextInviteTier(25), null);
});

test("the code is picked up on every platform path", { skip: !hasDatabase }, async () => {
  const anna = await inviter("anna_inv");
  assert.match(anna.code, /^[a-hjkmnp-z2-9]{8}$/);
  const again = await call("GET", "/api/me/referrals", anna.token);
  assert.equal(again.body.code, anna.code, "the code is created once");
  assert.deepEqual(again.body.links, {
    telegram: `https://t.me/UniShareTestBot?startapp=r_${anna.code}`,
    vk: null, // REFERRALS_VK is off: a VK link would lead to a client that does not count it
    web: `https://unishare.test/?ref=${anna.code}`,
  });

  // Telegram: the signed start parameter, in the form the t.me link delivers it.
  const tg = await telegramLogin(7001, "tg_friend", `r_${anna.code}`);
  assert.equal(tg.invitedBy?.uid, anna.uid);
  assert.deepEqual(Object.keys(tg.invitedBy!).sort(), ["avatarUrl", "uid", "username"]);
  assert.deepEqual(await referralOf(tg.uid), { status: "pending", reason: null, inviter_id: anna.uid, client: "telegram", provider: "telegram" });

  // Telegram, opened from the bot's own button (/start r_<code>): no signed parameter, `ref` in the body.
  const tgRef = await telegramLogin(7002, "tg_button", undefined, anna.code);
  assert.equal((await referralOf(tgRef.uid))?.inviter_id, anna.uid);

  // The signed parameter wins over what the client says.
  const boris = await inviter("boris_inv");
  const tgBoth = await telegramLogin(7003, "tg_both", `r_${anna.code}`, boris.code);
  assert.equal(tgBoth.invitedBy?.uid, anna.uid);
  // A signed parameter of another kind (a shared profile) is not an invite, so `ref` applies.
  const tgProfile = await telegramLogin(7004, "tg_profile", `u_${anna.uid.replace(/-/g, "")}`, boris.code);
  assert.equal(tgProfile.invitedBy?.uid, boris.uid);

  // Web: ?ref=<code> arrives as `ref` (dev sign-in stands in for the login widget, same code path).
  const web = await devLogin("web_friend", anna.code);
  assert.equal(web.invitedBy?.uid, anna.uid);
  assert.deepEqual(await referralOf(web.uid), { status: "pending", reason: null, inviter_id: anna.uid, client: "web", provider: "dev" });
  // The deep-link spelling works too.
  const webPrefixed = await devLogin("web_prefixed", `r_${anna.code.toUpperCase()}`);
  assert.equal(webPrefixed.invitedBy?.uid, anna.uid);

  // VK: the launch hash arrives as `ref`. With the switch off nothing is counted inside VK.
  const vkOff = await vkLogin(8001, anna.code);
  assert.equal(vkOff.invitedBy, undefined);
  assert.equal(await referralOf(vkOff.uid), undefined);
  setVkFlag(true);
  try {
    const vkOn = await vkLogin(8002, anna.code);
    assert.equal(vkOn.invitedBy?.uid, anna.uid);
    assert.deepEqual(await referralOf(vkOn.uid), { status: "pending", reason: null, inviter_id: anna.uid, client: "vk", provider: "vk" });
  } finally {
    setVkFlag(false);
  }
});

test("codes that must not count: self, unknown, malformed, frozen, banned, and a second claim", { skip: !hasDatabase }, async () => {
  const dana = await inviter("dana_inv");
  const erik = await inviter("erik_inv");

  // Self-invite: the owner opening their own link is an existing account, nothing happens.
  const self = await devLogin("dana_inv", dana.code);
  assert.equal(self.uid, dana.uid);
  assert.equal(self.invitedBy, undefined);
  assert.equal(await referralOf(dana.uid), undefined);
  // Directly, in case some path ever lets an unfinished account present its own code.
  const client = await pool.connect();
  try {
    await client.query("begin");
    const attached = await referrals.attachReferral(client, { userId: dana.uid, provider: "dev", providerUserId: "dana_inv", client: "web", code: dana.code });
    await client.query("rollback");
    assert.equal(attached, null);
  } finally {
    client.release();
  }

  // Unknown and malformed codes are ignored; sign-in works as usual.
  for (const [name, ref] of [["bad_unknown", "zzzzzzzz"], ["bad_short", "abc"], ["bad_sql", "' or 1=1 --"], ["bad_long", "x".repeat(4000)]] as const) {
    const player = await devLogin(name, ref);
    assert.equal(player.invitedBy, undefined);
    assert.equal(await referralOf(player.uid), undefined);
  }
  const notString = await call("POST", "/api/auth/dev", undefined, { name: "bad_type", ref: { $ne: null } });
  assert.equal(notString.status, 200);

  // An account that already has a profile is not a new friend.
  assert.equal((await devLogin("erik_inv", dana.code)).invitedBy, undefined);
  assert.equal(await referralOf(erik.uid), undefined);

  // Double claim: the first link wins, a second one changes nothing...
  const fay = await devLogin("fay_new", dana.code);
  assert.equal(fay.invitedBy?.uid, dana.uid);
  const second = await devLogin("fay_new", erik.code);
  assert.equal(second.invitedBy, undefined);
  assert.equal((await referralOf(fay.uid))?.inviter_id, dana.uid);
  assert.equal((await pool.query(`select count(*)::int as n from referrals where invitee_id = $1`, [fay.uid])).rows[0].n, 1);
  // ...and an account that came without a link can still be claimed once, before it has a profile.
  const late = await devLogin("late_new");
  assert.equal((await devLogin("late_new", erik.code)).invitedBy?.uid, erik.uid);
  await onboard(late, "late_new");
  assert.equal((await devLogin("late_new", dana.code)).invitedBy, undefined);

  // A frozen or banned inviter's code is ignored.
  await pool.query(`update users set referrals_frozen = true where uid = $1`, [dana.uid]);
  assert.equal((await devLogin("after_freeze", dana.code)).invitedBy, undefined);
  await pool.query(`update users set referrals_frozen = false where uid = $1`, [dana.uid]);
  await pool.query(`update users set account_state = 'banned' where uid = $1`, [erik.uid]);
  assert.equal((await devLogin("after_ban", erik.code)).invitedBy, undefined);
});

test("an invite counts after onboarding and five swipes; reward and tier follow", { skip: !hasDatabase }, async () => {
  const gleb = await inviter("gleb_inv");
  const before = await userRow(gleb.uid);
  // Every newcomer starts with a short boost.
  assert.ok(Math.abs(daysFromNow(before.boost_until) - 3) < 0.01, `newcomer boost, got ${daysFromNow(before.boost_until)}`);

  const hana = await devLogin("hana_new", gleb.code);
  // Signing in is not enough...
  await call("GET", "/api/me/referrals", gleb.token);
  assert.equal((await referralOf(hana.uid))?.status, "pending");
  let summary = (await call("GET", "/api/me/referrals", gleb.token)).body;
  assert.equal(summary.confirmed, 0);
  assert.equal(summary.pending, 1);
  assert.equal(summary.tier, null);
  assert.deepEqual(summary.next, { tier: "duo", invites: 1, left: 1 });
  assert.equal(summary.friends[0].state, "pending");
  assert.equal(summary.friends[0].user, null, "no name before the friend has a profile");

  // ...neither is a finished profile (the invited player gets the longer welcome boost)...
  await onboard(hana, "hana_new");
  assert.ok(Math.abs(daysFromNow((await userRow(hana.uid)).boost_until) - 7) < 0.01);
  assert.equal((await call("GET", "/api/me/referrals", hana.token)).body.invitedBy.uid, gleb.uid);
  // ...nor four swipes...
  await swipe(hana, 4);
  await call("GET", "/api/me/referrals", gleb.token);
  assert.equal((await referralOf(hana.uid))?.status, "pending");
  assert.equal((await userRow(gleb.uid)).invites_confirmed, 0);
  // ...the fifth one confirms it.
  await swipe(hana, 1, 4);
  assert.equal((await referralOf(hana.uid))?.status, "confirmed");

  const after = await userRow(gleb.uid);
  assert.equal(after.invites_confirmed, 1);
  assert.ok(Math.abs(daysFromNow(after.boost_until) - 6) < 0.01, `+3 days on top of what was left, got ${daysFromNow(after.boost_until)}`);
  summary = (await call("GET", "/api/me/referrals", gleb.token)).body;
  assert.equal(summary.confirmed, 1);
  assert.equal(summary.pending, 0);
  assert.equal(summary.tier, "duo");
  assert.deepEqual(summary.next, { tier: "squad", invites: 3, left: 2 });
  assert.equal(summary.boostDaysLeft, 6);
  assert.equal(summary.friends[0].state, "confirmed");
  assert.deepEqual(summary.friends[0].user, { uid: hana.uid, username: "hana_new", avatarUrl: null });
  // More swipes do not count twice.
  await swipe(hana, 1, 5);
  assert.equal((await userRow(gleb.uid)).invites_confirmed, 1);

  const me = (await call("GET", "/api/me", gleb.token)).body;
  assert.deepEqual({ confirmed: me.invites.confirmed, tier: me.invites.tier, showBadge: me.invites.showBadge }, { confirmed: 1, tier: "duo", showBadge: true });
  // Two more friends: the next tier.
  await confirmedFriend("ivan_new", gleb.code);
  await confirmedFriend("jana_new", gleb.code);
  summary = (await call("GET", "/api/me/referrals", gleb.token)).body;
  assert.equal(summary.confirmed, 3);
  assert.equal(summary.tier, "squad");
  assert.deepEqual(summary.next, { tier: "stack", invites: 5, left: 2 });
  assert.ok(Math.abs(daysFromNow(summary.boostUntil) - 12) < 0.01);
});

test("coming back the next day confirms too; an untouched invite expires", { skip: !hasDatabase }, async () => {
  const kira = await inviter("kira_inv");

  // Sign-in path: the friend returns 21 hours after signing up, without swiping.
  const leo = await devLogin("leo_new", kira.code);
  await onboard(leo, "leo_new");
  await devLogin("leo_new");
  assert.equal((await referralOf(leo.uid))?.status, "pending", "the same day does not count");
  await pool.query(`update referrals set created_at = now() - interval '21 hours' where invitee_id = $1`, [leo.uid]);
  await devLogin("leo_new");
  assert.equal((await referralOf(leo.uid))?.status, "confirmed");

  // Housekeeping path: the friend was seen (socket) after the 20 hours.
  const mila = await devLogin("mila_new", kira.code);
  await onboard(mila, "mila_new");
  await pool.query(`update referrals set created_at = now() - interval '2 days' where invitee_id = $1`, [mila.uid]);
  await pool.query(`update users set last_seen = now() - interval '2 days' where uid = $1`, [mila.uid]);
  assert.equal((await referrals.referralHousekeeping()).confirmed, 0, "seen only on the first day");
  await pool.query(`update users set last_seen = now() - interval '1 hour' where uid = $1`, [mila.uid]);
  assert.equal((await referrals.referralHousekeeping()).confirmed, 1);
  assert.equal((await referralOf(mila.uid))?.status, "confirmed");
  assert.equal((await userRow(kira.uid)).invites_confirmed, 2);

  // A friend who came back but never made a profile does not count, and the invite expires after 30 days.
  const nora = await devLogin("nora_new", kira.code);
  await pool.query(`update referrals set created_at = now() - interval '29 days' where invitee_id = $1`, [nora.uid]);
  await devLogin("nora_new");
  await referrals.referralHousekeeping();
  assert.equal((await referralOf(nora.uid))?.status, "pending");
  await pool.query(`update referrals set created_at = now() - interval '31 days' where invitee_id = $1`, [nora.uid]);
  assert.equal((await referrals.referralHousekeeping()).expired, 1);
  assert.deepEqual(await referralOf(nora.uid).then((row) => [row?.status, row?.reason]), ["expired", "timeout"]);
  const summary = (await call("GET", "/api/me/referrals", kira.token)).body;
  assert.equal(summary.friends.find((row: any) => row.state === "expired").user, null);
});

test("caps: the boost stops 30 days ahead, and at most 10 invites confirm per day", { skip: !hasDatabase }, async () => {
  const oleg = await inviter("oleg_inv");
  await pool.query(`update users set boost_until = now() + interval '29 days' where uid = $1`, [oleg.uid]);
  await confirmedFriend("pavel_new", oleg.code);
  const boosted = await userRow(oleg.uid);
  assert.ok(Math.abs(daysFromNow(boosted.boost_until) - 30) < 0.01, `capped at 30 days, got ${daysFromNow(boosted.boost_until)}`);
  assert.equal((await call("GET", "/api/me/referrals", oleg.token)).body.boostDaysLeft, 30);

  // Nine more confirmed today (rows written directly: ten real sign-ups would only repeat the test above).
  await pool.query(
    `insert into referrals (inviter_id, invitee_key, provider, client, status, confirmed_at)
     select $1, encode(sha256(('cap-' || n)::bytea), 'hex'), 'dev', 'web', 'confirmed', now() from generate_series(1, 9) n`,
    [oleg.uid],
  );
  // The eleventh qualifies but waits...
  const rita = await devLogin("rita_new", oleg.code);
  await onboard(rita, "rita_new");
  await swipe(rita, 5);
  assert.equal((await referralOf(rita.uid))?.status, "pending");
  assert.equal((await userRow(oleg.uid)).invites_confirmed, 1, "no reward for an invite over the cap");
  assert.equal((await referrals.referralHousekeeping()).confirmed, 0);
  assert.equal((await call("GET", "/api/me/referrals", oleg.token)).body.pending, 1);
  // ...and is confirmed once the day has passed: nothing is lost.
  await pool.query(`update referrals set confirmed_at = now() - interval '25 hours' where inviter_id = $1 and status = 'confirmed'`, [oleg.uid]);
  assert.equal((await referrals.referralHousekeeping()).confirmed, 1);
  assert.equal((await referralOf(rita.uid))?.status, "confirmed");
  assert.equal((await userRow(oleg.uid)).invites_confirmed, 11);

  // The monthly cap works the same way.
  await pool.query(
    `insert into referrals (inviter_id, invitee_key, provider, client, status, confirmed_at)
     select $1, encode(sha256(('month-' || n)::bytea), 'hex'), 'dev', 'web', 'confirmed', now() - interval '10 days' from generate_series(1, 49) n`,
    [oleg.uid],
  );
  const sam = await devLogin("sam_new", oleg.code);
  await onboard(sam, "sam_new");
  await swipe(sam, 5);
  assert.equal((await referralOf(sam.uid))?.status, "pending", "60 in 30 days is the limit");

  // A frozen inviter gets nothing either, the invite keeps waiting.
  const tess = await inviter("tess_inv");
  const uma = await devLogin("uma_new", tess.code);
  await onboard(uma, "uma_new");
  await pool.query(`update users set referrals_frozen = true where uid = $1`, [tess.uid]);
  await swipe(uma, 5);
  assert.equal((await referralOf(uma.uid))?.status, "pending");
  assert.equal((await userRow(tess.uid)).invites_confirmed, 0);
});

test("tier avatars are locked until the tier is reached", { skip: !hasDatabase }, async () => {
  const vera = await inviter("vera_inv");
  const locked = await call("POST", "/api/me/avatar/pick", vera.token, { avatarUrl: "preset:duo" });
  assert.equal(locked.status, 403);
  assert.equal(locked.body.code, "avatar_locked");
  const patched = await call("PATCH", "/api/me", vera.token, { avatarUrl: "preset:guild" });
  assert.equal(patched.status, 403);
  assert.equal(patched.body.code, "avatar_locked");
  assert.equal((await call("POST", "/api/me/avatar/pick", vera.token, { avatarUrl: "preset:crown" })).status, 200, "ordinary presets stay free");

  await confirmedFriend("wade_new", vera.code);
  assert.equal((await call("POST", "/api/me/avatar/pick", vera.token, { avatarUrl: "preset:duo" })).status, 200);
  assert.equal((await call("PATCH", "/api/me", vera.token, { avatarUrl: "preset:duo" })).status, 200);
  assert.equal((await call("POST", "/api/me/avatar/pick", vera.token, { avatarUrl: "preset:squad" })).body.code, "avatar_locked");
});

test("banning the invited account takes the invite back", { skip: !hasDatabase }, async () => {
  const admin = await devLogin("ref_admin");
  await onboard(admin, "ref_admin");
  await pool.query(`update users set is_admin = true where uid = $1`, [admin.uid]);

  const xena = await inviter("xena_inv");
  const yuri = await confirmedFriend("yuri_new", xena.code);
  const zoe = await devLogin("zoe_new", xena.code); // still pending
  assert.equal((await call("POST", "/api/me/avatar/pick", xena.token, { avatarUrl: "preset:duo" })).status, 200);
  const earned = await userRow(xena.uid);
  assert.equal(earned.invites_confirmed, 1);
  assert.equal(earned.avatar_url, "preset:duo");

  const ban = await call("POST", `/api/admin/users/${yuri.uid}/ban`, admin.token, { state: "banned", reason: "fake account" });
  assert.equal(ban.status, 200, JSON.stringify(ban.body));
  assert.deepEqual(await referralOf(yuri.uid).then((row) => [row?.status, row?.reason]), ["revoked", "invitee_banned"]);
  const after = await userRow(xena.uid);
  assert.equal(after.invites_confirmed, 0);
  assert.ok(Math.abs(daysFromNow(earned.boost_until) - daysFromNow(after.boost_until) - 3) < 0.01, "the 3 days of boost go too");
  assert.equal(after.avatar_url, null, "the tier avatar is no longer theirs");

  const summary = (await call("GET", "/api/me/referrals", xena.token)).body;
  assert.equal(summary.confirmed, 0);
  assert.equal(summary.tier, null);
  const revoked = summary.friends.find((row: any) => row.state === "revoked");
  assert.equal(revoked.user, null, "a banned account is not shown by name");
  assert.equal((await call("GET", `/api/users/${xena.uid}`, admin.token)).body.profile.inviteTier, null);

  // A pending invite of a banned account is closed as well, and unbanning restores nothing.
  await call("POST", `/api/admin/users/${zoe.uid}/ban`, admin.token, { state: "suspended", reason: "spam" });
  assert.equal((await referralOf(zoe.uid))?.status, "revoked");
  await call("POST", `/api/admin/users/${yuri.uid}/unban`, admin.token);
  await referrals.referralHousekeeping();
  assert.equal((await referralOf(yuri.uid))?.status, "revoked");
  assert.equal((await userRow(xena.uid)).invites_confirmed, 0);

  // The boost never goes below "now" when it is taken back.
  const abel = await inviter("abel_inv");
  const bela = await confirmedFriend("bela_new", abel.code);
  await pool.query(`update users set boost_until = now() + interval '1 day' where uid = $1`, [abel.uid]);
  await call("POST", `/api/admin/users/${bela.uid}/ban`, admin.token, { state: "banned", reason: "fake account" });
  assert.ok(Math.abs(daysFromNow((await userRow(abel.uid)).boost_until)) < 0.01);
  assert.equal((await call("GET", "/api/me/referrals", abel.token)).body.boostUntil, null);

  // Admin numbers (overview) and the per-user block.
  const overview = (await call("GET", "/api/admin/overview", admin.token)).body.referrals;
  const counted = (await pool.query(`select count(*)::int as total, count(*) filter (where status = 'revoked')::int as revoked from referrals`)).rows[0];
  assert.equal(overview.total, counted.total);
  assert.equal(overview.revoked, counted.revoked);
  assert.ok(overview.confirmed >= 1 && overview.boostedNow >= 1 && overview.inviters >= 1);
  const detail = (await call("GET", `/api/admin/users/${yuri.uid}`, admin.token)).body.referrals;
  assert.deepEqual(detail.invitedBy, { uid: xena.uid, username: "xena_inv", state: "revoked" });
  const inviterDetail = (await call("GET", `/api/admin/users/${xena.uid}`, admin.token)).body.referrals;
  assert.equal(inviterDetail.code, xena.code);
  assert.equal(inviterDetail.revoked, 2);
  assert.equal((await call("GET", "/api/admin/overview", xena.token)).status, 403);
});

test("the same person is not a new friend: delete and return, unlink and return, merged profiles", { skip: !hasDatabase }, async () => {
  const cora = await inviter("cora_inv");
  const dina = await inviter("dina_inv");

  // Counted once, then the account is deleted and comes back through another link.
  const eli = await confirmedFriend("eli_new", cora.code);
  assert.equal((await call("DELETE", "/api/me", eli.token)).status, 200);
  assert.equal((await userRow(cora.uid)).invites_confirmed, 1, "a friend who leaves later stays counted");
  const summary = (await call("GET", "/api/me/referrals", cora.token)).body;
  assert.deepEqual(summary.friends.map((row: any) => [row.state, row.user]), [["confirmed", null]]);
  const eliAgain = await devLogin("eli_new", dina.code);
  assert.notEqual(eliAgain.uid, eli.uid);
  assert.equal(eliAgain.invitedBy, undefined);
  assert.equal(await referralOf(eliAgain.uid), undefined);

  // Never invited, deleted, back with a link: the tombstone says it is not a new account.
  const finn = await devLogin("finn_old");
  await onboard(finn, "finn_old");
  await call("DELETE", "/api/me", finn.token);
  assert.equal((await devLogin("finn_old", dina.code)).invitedBy, undefined);
  // Only a keyed hash of the platform account is kept.
  const tombstones = (await pool.query(`select identity_key from account_tombstones`)).rows;
  assert.ok(tombstones.length >= 2);
  assert.ok(tombstones.every((row) => /^[0-9a-f]{64}$/.test(row.identity_key) && !row.identity_key.includes("finn")));
  // A pending invite of an account that deletes itself ends.
  const gus = await devLogin("gus_new", dina.code);
  await call("DELETE", "/api/me", gus.token);
  assert.equal((await pool.query(`select status, reason from referrals where inviter_id = $1`, [dina.uid])).rows[0].reason, "deleted");
  // Old tombstones are purged.
  await pool.query(`update account_tombstones set deleted_at = now() - interval '181 days'`);
  await referrals.referralHousekeeping();
  assert.equal((await pool.query(`select count(*)::int as n from account_tombstones`)).rows[0].n, 0);

  // Own second platform: the owner's VK account arrives by the owner's link, then is linked to the
  // owner's profile. The empty profile was the same person, so its invite is rejected.
  setVkFlag(true);
  try {
    const owner = await telegramLogin(7100, "hugo_inv");
    await onboard(owner, "hugo_inv");
    const code = (await call("GET", "/api/me/referrals", owner.token)).body.code;
    const second = await vkLogin(8100, code);
    assert.equal(second.invitedBy?.uid, owner.uid);
    const link = await call("POST", "/api/me/link-token", owner.token);
    const merged = await call("POST", "/api/link/confirm", second.token, { token: link.body.token });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    const row = (await pool.query(`select status, reason, invitee_id from referrals where inviter_id = $1`, [owner.uid])).rows[0];
    assert.deepEqual(row, { status: "rejected", reason: "merged", invitee_id: null });
    assert.equal((await call("GET", "/api/me/referrals", merged.body.token)).body.friends.length, 0);

    // Unlinking it and signing up again with the own link is still the same person.
    assert.equal((await call("DELETE", "/api/me/identities/vk", merged.body.token)).status, 200);
    const back = await vkLogin(8100, code);
    assert.notEqual(back.uid, owner.uid);
    assert.equal(back.invitedBy, undefined);
    assert.equal(await referralOf(back.uid), undefined);

    // Own second platform, counted before the link: confirmed, deleted, then linked. Linking is the
    // moment the server learns it was the same person, so the invite and its rewards go back.
    const ivo = await telegramLogin(7110, "ivo_inv");
    await onboard(ivo, "ivo_inv");
    const ivoCode = (await call("GET", "/api/me/referrals", ivo.token)).body.code;
    const twin = await vkLogin(8110, ivoCode);
    await onboard(twin, "ivo_twin");
    await swipe(twin, 5);
    assert.equal((await userRow(ivo.uid)).invites_confirmed, 1);
    const boosted = daysFromNow((await userRow(ivo.uid)).boost_until);
    assert.equal((await call("DELETE", "/api/me", twin.token)).status, 200);
    const empty = await vkLogin(8110);
    const ivoLink = await call("POST", "/api/me/link-token", ivo.token);
    assert.equal((await call("POST", "/api/link/confirm", empty.token, { token: ivoLink.body.token })).status, 200);
    const revoked = (await pool.query(`select status, reason from referrals where inviter_id = $1`, [ivo.uid])).rows;
    assert.deepEqual(revoked, [{ status: "revoked", reason: "merged" }]);
    assert.equal((await userRow(ivo.uid)).invites_confirmed, 0);
    assert.ok(Math.abs(boosted - daysFromNow((await userRow(ivo.uid)).boost_until) - 3) < 0.01, "the 3 boost days go back");
  } finally {
    setVkFlag(false);
  }
});

test("feed boost: reorders equal cards only, and never passes blocks, bans or past swipes", { skip: !hasDatabase }, async () => {
  const profile = (wanted: string[], games: string[]) => ({ platforms: ["Xbox"], platformGames: { Xbox: games }, wantedGames: wanted });
  const viewer = await devLogin("feed_viewer");
  await onboard(viewer, "feed_viewer", profile(["Halo Infinite", "Forza Horizon 5"], ["Sea of Thieves"]));
  const make = async (name: string, games: string[]) => {
    const player = await devLogin(name);
    await onboard(player, name, profile([], games));
    return player;
  };
  const plain = await make("feed_plain", ["Halo Infinite"]);
  const boosted = await make("feed_boosted", ["Halo Infinite"]);
  const better = await make("feed_better", ["Halo Infinite", "Forza Horizon 5"]);
  const mine = new Set([plain.uid, boosted.uid, better.uid]);
  const order = async () =>
    ((await call("GET", "/api/feed?kind=teammates&limit=30", viewer.token)).body as { uid: string }[]).map((card) => card.uid).filter((uid) => mine.has(uid));

  // No boosts at all: the two equal cards are ordered by recency, `plain` first.
  await pool.query(`update users set boost_until = null`);
  await pool.query(`update users set status = 'older' where uid = $1`, [boosted.uid]);
  await pool.query(`update users set status = 'newer' where uid = $1`, [plain.uid]);
  assert.deepEqual(await order(), [better.uid, plain.uid, boosted.uid]);

  // The boost puts `boosted` above the equal card (which stays the more recent one)...
  await pool.query(`update users set boost_until = now() + interval '3 days' where uid = $1`, [boosted.uid]);
  await pool.query(`update users set status = 'newest' where uid = $1`, [plain.uid]);
  // ...but not above a card with one more game the viewer wants: 2 points against 3.
  assert.deepEqual(await order(), [better.uid, boosted.uid, plain.uid]);
  assert.ok(shared.INVITE_RULES.boostScore < 3, "the boost must stay below one shared wanted game");
  // However long the boost is, the weight is the same.
  await pool.query(`update users set boost_until = now() + interval '30 days', invites_confirmed = 25 where uid = $1`, [boosted.uid]);
  assert.deepEqual(await order(), [better.uid, boosted.uid, plain.uid]);
  // An expired boost is worth nothing.
  await pool.query(`update users set boost_until = now() - interval '1 minute' where uid = $1`, [boosted.uid]);
  await pool.query(`update users set status = 'newest again' where uid = $1`, [plain.uid]);
  assert.deepEqual(await order(), [better.uid, plain.uid, boosted.uid]);

  // Safety filters come first: a boosted card that is blocked, restricted or already swiped is not shown.
  await pool.query(`update users set boost_until = now() + interval '30 days' where uid = $1`, [boosted.uid]);
  assert.equal((await call("POST", "/api/blocks", viewer.token, { userId: boosted.uid })).status, 200);
  assert.deepEqual(await order(), [better.uid, plain.uid]);
  await pool.query(`delete from blocks`);
  assert.deepEqual(await order(), [better.uid, boosted.uid, plain.uid]);
  // Blocked from the other side.
  assert.equal((await call("POST", "/api/blocks", boosted.token, { userId: viewer.uid })).status, 200);
  assert.deepEqual(await order(), [better.uid, plain.uid]);
  await pool.query(`delete from blocks`);
  await pool.query(`update users set account_state = 'suspended' where uid = $1`, [boosted.uid]);
  assert.deepEqual(await order(), [better.uid, plain.uid]);
  await pool.query(`update users set account_state = 'active' where uid = $1`, [boosted.uid]);
  await call("POST", "/api/feed/swipe", viewer.token, { targetId: boosted.uid, kind: "teammates", decision: "dislike" });
  assert.deepEqual(await order(), [better.uid, plain.uid]);
});

test("REFERRALS_VK decides whether the program exists inside VK", { skip: !hasDatabase }, async () => {
  assert.equal((await call("GET", "/api/config")).body.referrals.vk, false, "off by default");
  const vkUser = await vkLogin(8200);
  await onboard(vkUser, "vk_native");
  const hidden = await call("GET", "/api/me/referrals", vkUser.token);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.code, "referrals_unavailable");
  assert.equal((await pool.query(`select invite_code from users where uid = $1`, [vkUser.uid])).rows[0].invite_code, null);

  setVkFlag(true);
  try {
    assert.equal((await call("GET", "/api/config")).body.referrals.vk, true);
    const shown = await call("GET", "/api/me/referrals", vkUser.token);
    assert.equal(shown.status, 200);
    // Inside VK only the VK link: a mini app may not send its audience to other platforms.
    assert.deepEqual(shown.body.links, { telegram: null, vk: `https://vk.com/app777#r_${shown.body.code}`, web: null });
    // Other clients now get the VK link next to their own.
    const webUser = await inviter("vk_flag_web");
    const links = (await call("GET", "/api/me/referrals", webUser.token)).body.links;
    assert.equal(links.vk, `https://vk.com/app777#r_${webUser.code}`);
    assert.ok(links.telegram && links.web);
    // Counting is shared: a friend who joins in VK through a code made on the web.
    const friend = await vkLogin(8201, webUser.code);
    await onboard(friend, "vk_friend");
    await swipe(friend, 5);
    assert.equal((await userRow(webUser.uid)).invites_confirmed, 1);
  } finally {
    setVkFlag(false);
  }
});

test("privacy: the inviter sees public fields only, and nobody sees someone else's list or count", { skip: !hasDatabase }, async () => {
  const ilya = await telegramLogin(7200, "ilya_inv");
  await onboard(ilya, "ilya_inv");
  const code = (await call("GET", "/api/me/referrals", ilya.token)).body.code;

  // The friend's Telegram name and id are known to the server from the very first sign-in.
  const friend = await telegramLogin(7201, "private_handle", `r_${code}`);
  let raw = JSON.stringify((await call("GET", "/api/me/referrals", ilya.token)).body);
  assert.ok(!raw.includes("private_handle") && !raw.includes("Secretname") && !raw.includes("7201"), raw);
  assert.ok(!raw.includes(friend.uid), "not even the account id before there is a public profile");

  await onboard(friend, "public_nick", { status: "my status", wantedGames: ["Elden Ring"] });
  const summary = (await call("GET", "/api/me/referrals", ilya.token)).body;
  raw = JSON.stringify(summary);
  assert.deepEqual(summary.friends, [{
    id: summary.friends[0].id,
    state: "pending",
    joinedAt: summary.friends[0].joinedAt,
    confirmedAt: null,
    user: { uid: friend.uid, username: "public_nick", avatarUrl: null },
  }]);
  assert.ok(!raw.includes("private_handle") && !raw.includes("Secretname") && !raw.includes("7201") && !raw.includes("my status") && !raw.includes("Elden"), raw);
  assert.deepEqual(Object.keys(summary).sort(), [
    "boostDaysLeft", "boostUntil", "code", "confirmed", "friends", "frozen", "invitedBy", "links", "next", "pending", "showBadge", "tier",
  ]);

  // The endpoint is about the caller only; there is nothing to aim at another account.
  assert.equal((await call("GET", "/api/me/referrals")).status, 401);
  const stranger = await inviter("stranger_inv");
  const other = (await call("GET", `/api/me/referrals?uid=${ilya.uid}&userId=${ilya.uid}`, stranger.token)).body;
  assert.equal(other.code, stranger.code);
  assert.deepEqual(other.friends, []);
  assert.equal((await call("GET", `/api/users/${ilya.uid}/referrals`, stranger.token)).status, 404);

  // What the invited friend sees about the inviter is the public card as well.
  assert.deepEqual((await call("GET", "/api/me/referrals", friend.token)).body.invitedBy, { uid: ilya.uid, username: "ilya_inv", avatarUrl: null });

  // Public cards carry the tier, never the count, the code or the boost; the owner can hide the badge.
  await swipe(friend, 5);
  const card = (await call("GET", `/api/users/${ilya.uid}`, stranger.token)).body.profile;
  assert.equal(card.inviteTier, "duo");
  for (const field of ["invites", "invitesConfirmed", "invites_confirmed", "inviteCode", "invite_code", "boostUntil", "boost_until"]) {
    assert.equal(field in card, false, field);
  }
  assert.ok(!JSON.stringify(card).includes(code));
  const hiddenBadge = await call("PATCH", "/api/me", ilya.token, { showInviteBadge: false });
  assert.equal(hiddenBadge.body.invites.showBadge, false);
  assert.equal((await call("GET", `/api/users/${ilya.uid}`, stranger.token)).body.profile.inviteTier, null);
  assert.equal((await call("GET", "/api/me/referrals", ilya.token)).body.tier, "duo", "the owner still sees their own tier");

  // The summary is rate limited per account.
  moderation.resetRateLimits();
  let limited = 0;
  for (let index = 0; index < 40; index += 1) {
    if ((await call("GET", "/api/me/referrals", stranger.token)).status === 429) limited += 1;
  }
  assert.ok(limited >= 5, `expected the 30-per-minute limit to trigger, got ${limited} refusals`);
});

test("bot: /invite text and the confirmation notice", { skip: !hasDatabase }, async () => {
  const bot = await import("../src/bot/telegram");
  const notify = await import("../src/notify");
  const user = await telegramLogin(7300, "bot_inviter");
  assert.equal(await bot.inviteMessage("7300"), null, "no link before there is a profile");
  await onboard(user, "bot_inviter");
  const message = await bot.inviteMessage("7300", "ru");
  const code = (await pool.query(`select invite_code from users where uid = $1`, [user.uid])).rows[0].invite_code;
  assert.equal(message!.link, `https://t.me/UniShareTestBot?startapp=r_${code}`);
  assert.ok(message!.text.includes(message!.link));
  assert.ok(message!.text.includes("Друзей в игре: 0"));
  assert.ok(message!.shareUrl.startsWith("https://t.me/share/url?url=") && message!.shareUrl.includes(encodeURIComponent(message!.link)));
  assert.equal(await bot.inviteMessage("999999"), null);
  for (const lang of ["ru", "en"] as const) {
    const text = (await bot.inviteMessage("7300", lang))!.text;
    assert.ok(!text.includes("!"), `no exclamation marks: ${text}`);
  }
  assert.equal(notify.inviteTierName("guild", "ru"), "Гильдмастер");
  assert.equal(notify.inviteTierName("squad", "en"), "Squad");
});

test("a block hides each side from the other's invite list", { skip: !hasDatabase }, async () => {
  const jon = await inviter("jon_inv");
  const kim = await devLogin("kim_new", jon.code);
  await onboard(kim, "kim_new");
  assert.equal((await call("GET", "/api/me/referrals", jon.token)).body.friends[0].user.username, "kim_new");

  // The invited player blocks the inviter and renames the profile.
  assert.equal((await call("POST", "/api/blocks", kim.token, { userId: jon.uid })).status, 200);
  await call("PATCH", "/api/me", kim.token, { username: "kim_renamed" });
  await swipe(kim, 5);
  assert.equal((await referralOf(kim.uid))?.status, "confirmed", "the reward still counts");

  const summary = (await call("GET", "/api/me/referrals", jon.token)).body;
  assert.deepEqual(summary.friends.map((row: any) => [row.state, row.user]), [["confirmed", null]]);
  assert.ok(!JSON.stringify(summary).includes("kim_renamed"));
  assert.equal((await call("GET", "/api/me/referrals", kim.token)).body.invitedBy, null);
});

test("with REFERRALS_VK off the confirmation is never sent through VK", { skip: !hasDatabase }, async () => {
  const realFetch = globalThis.fetch;
  const vkConfig = config.vk as { groupId: number | null; groupToken: string | null };
  const saved = { groupId: vkConfig.groupId, groupToken: vkConfig.groupToken };
  const sent: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("api.vk.com/method/messages.send")) sent.push(String(init?.body ?? url));
    return new Response(JSON.stringify({ response: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  vkConfig.groupId = 4242;
  vkConfig.groupToken = "group-token";
  try {
    const lea = await inviter("lea_inv");
    // The inviter also has a VK account that allowed community messages.
    await pool.query(
      `insert into user_identities (user_id, provider, provider_user_id, can_message) values ($1, 'vk', '8300', true)`,
      [lea.uid],
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
    await confirmedFriend("max_new", lea.code);
    await settle();
    assert.deepEqual(sent, [], "VK has not approved the program: nothing is sent there");

    setVkFlag(true);
    try {
      await confirmedFriend("ned_new", lea.code);
      await settle();
      assert.equal(sent.length, 1, "with the switch on, VK gets the notice");
    } finally {
      setVkFlag(false);
    }
  } finally {
    globalThis.fetch = realFetch;
    Object.assign(vkConfig, saved);
  }
});
