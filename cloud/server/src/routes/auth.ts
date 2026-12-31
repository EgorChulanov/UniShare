import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { normalizeInviteCode, sanitizePlatformPhotoUrl, type AuthResponse, type ClientPlatform, type LinkPreview, type ReferralFriend } from "@unishare/shared";
import { config } from "../config";
import { query, queryOne, transaction } from "../db";
import { TelegramAuthError, verifyInitData, verifyLoginWidget, type LoginWidgetPayload } from "../auth/telegram";
import { VkAuthError, verifyVkLaunchParams } from "../auth/vk";
import { createSession, hashToken, requireSession, type SessionIdentity, type SessionInfo } from "../auth/session";
import { HttpError, badRequest, conflict, unauthorized } from "../lib/errors";
import { actionLimits } from "../lib/moderation";
import { safeAvatarUrl } from "../lib/profiles";
import { SlidingWindowLimit } from "../lib/ratelimit";
import { disconnectOtherSessions, disconnectSessions, publish } from "../realtime";
import { loadMyProfile } from "./me";
import { attachReferral, closeReferralsOfLeaving, evaluateReferral, revokeSelfReferral } from "../referrals";

interface IdentityInput {
  provider: "telegram" | "vk" | "dev";
  providerUserId: string;
  username?: string | null;
  displayName?: string | null;
  photoUrl?: string | null;
  languageCode?: string | null;
  /** Only updated when known (true from Telegram allows_write_to_pm, etc.). */
  canMessage?: boolean;
}

function languageFrom(code: string | null | undefined): string {
  const value = (code ?? "").slice(0, 2).toLowerCase();
  if (value === "en" || value === "uk" || value === "be") return value;
  return "ru";
}

function cleanUrl(value: string | null | undefined): string | null {
  if (!value || value.length > 2048) return null;
  return /^https:\/\//.test(value) ? value : null;
}

async function upsertIdentity(db: PoolClient, userId: string, input: IdentityInput): Promise<void> {
  await db.query(
    `insert into user_identities (provider, provider_user_id, user_id, username, display_name, photo_url, language_code, can_message)
     values ($1, $2, $3, $4, $5, $6, $7, coalesce($8, false))
     on conflict (provider, provider_user_id) do update set
       user_id = excluded.user_id,
       username = excluded.username,
       display_name = coalesce(excluded.display_name, user_identities.display_name),
       photo_url = coalesce(excluded.photo_url, user_identities.photo_url),
       language_code = coalesce(excluded.language_code, user_identities.language_code),
       can_message = case when $8::boolean is null then user_identities.can_message else $8::boolean end`,
    [
      input.provider,
      input.providerUserId,
      userId,
      input.username ?? null,
      input.displayName?.slice(0, 120) ?? null,
      cleanUrl(input.photoUrl),
      input.languageCode ?? null,
      input.canMessage ?? null,
    ],
  );
}

/**
 * Signs in (or registers) a platform identity. It never attaches the identity to another
 * account: linking is a separate, confirmed step (POST /api/link/confirm below). The third
 * argument is the link token old clients still send with sign-in; it is ignored.
 *
 * `inviteCode` names whose invite the person arrived with (routes below: the signed Telegram
 * start parameter, or `ref` in the body). It only counts for an account that has no profile yet,
 * and a bad code never fails the sign-in (server/src/referrals.ts).
 */
export async function signInWithIdentity(
  input: IdentityInput,
  client: ClientPlatform,
  _ignoredLinkToken?: string | null,
  inviteCode?: string | null,
): Promise<AuthResponse> {
  const result = await transaction(async (db) => {
    // One sign-in at a time per identity: a client that boots twice must not create two accounts
    // for a platform user seen for the first time.
    await db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`identity:${input.provider}:${input.providerUserId}`]);
    const existing = (await db.query<{ user_id: string; account_state: string }>(
      `select i.user_id, u.account_state
       from user_identities i join users u on u.uid = i.user_id
       where i.provider = $1 and i.provider_user_id = $2
       for update of i`,
      [input.provider, input.providerUserId],
    )).rows[0];

    let userId: string;
    let isNewUser = false;
    if (existing) {
      if (existing.account_state !== "active") throw new HttpError(403, "This account is suspended", "account_suspended");
      userId = existing.user_id;
    } else {
      const created = (await db.query<{ uid: string }>(
        `insert into users (language) values ($1) returning uid`,
        [languageFrom(input.languageCode)],
      )).rows[0];
      userId = created.uid;
      isNewUser = true;
    }

    await upsertIdentity(db, userId, input);
    let invitedBy: ReferralFriend | null = null;
    if (inviteCode) {
      invitedBy = await attachReferral(db, { userId, provider: input.provider, providerUserId: input.providerUserId, client, code: inviteCode });
    }
    const token = await createSession(userId, client, db, { provider: input.provider, providerUserId: input.providerUserId });
    return { userId, token, isNewUser, invitedBy };
  });

  // Coming back is one of the ways an invited player confirms the invite.
  if (!result.isNewUser) await evaluateReferral(result.userId, true).catch(() => false);
  const profile = await loadMyProfile(result.userId);
  return { token: result.token, profile, isNewUser: result.isNewUser, ...(result.invitedBy ? { invitedBy: result.invitedBy } : {}) };
}

// ── Account linking (confirmed) ─────────────────────────────────────────────

type LinkRefusal = NonNullable<LinkPreview["reason"]>;

interface LinkPlan {
  ownerId: string;
  owner: LinkPreview["owner"];
  identity: SessionIdentity | null;
  identityName: string | null;
  refusal: LinkRefusal | null;
  expiresAt: string;
}

/** The sign-in method a session would attach: its own, or the account's only one for sessions older than migration 006. */
async function sessionIdentity(db: PoolClient, session: SessionInfo): Promise<SessionIdentity | null> {
  if (session.identity) return session.identity;
  const rows = (await db.query<{ provider: string; provider_user_id: string }>(
    `select provider, provider_user_id from user_identities where user_id = $1 and provider in ('telegram', 'vk', 'dev')`,
    [session.userId],
  )).rows;
  return rows.length === 1 ? { provider: rows[0].provider, providerUserId: rows[0].provider_user_id } : null;
}

/**
 * Decides whether the caller's identity may be attached to the token owner's account.
 * With `lock` the rows involved are locked, so the answer still holds when the merge runs.
 *
 * A merge is allowed only when all of this is true:
 *  - the token is valid, and its owner is an active account that finished onboarding;
 *  - the caller is another account, signed in through Telegram or VK (dev on dev servers);
 *  - the owner has no other account of that platform;
 *  - the caller's account is empty by its data (never by a flag the client can set):
 *    onboarding unfinished, no username, not an admin, exactly one identity, and no chats,
 *    messages, likes, swipes, reviews, reports or blocks.
 * A suspended or banned account cannot have a session, so it is never merged or deleted here.
 */
async function planLink(db: PoolClient, session: SessionInfo, linkToken: string, lock: boolean): Promise<LinkPlan> {
  const expired = () => badRequest("The link has expired. Create a new one in Settings.", "link_expired");
  const token = (await db.query<{ user_id: string; expires_at: string }>(
    `select user_id, expires_at from link_tokens where token_hash = $1 and expires_at > now() ${lock ? "for update" : ""}`,
    [hashToken(linkToken)],
  )).rows[0];
  if (!token) throw expired();

  // Both accounts, locked in a fixed order so two confirmations cannot deadlock.
  const accounts = (await db.query<{
    uid: string; username: string | null; avatar_url: string | null; account_state: string; onboarding_complete: boolean; is_admin: boolean;
  }>(
    `select uid, username::text as username, avatar_url, account_state, onboarding_complete, is_admin
     from users where uid = any($1::uuid[]) order by uid ${lock ? "for update" : ""}`,
    [[token.user_id, session.userId]],
  )).rows;
  const owner = accounts.find((row) => row.uid === token.user_id);
  const caller = accounts.find((row) => row.uid === session.userId);
  if (!caller) throw unauthorized();
  if (!owner) throw expired();
  if (owner.account_state !== "active") throw new HttpError(403, "This account is suspended", "forbidden");
  if (!owner.onboarding_complete || !owner.username) throw expired();

  const ownerIdentities = (await db.query<{ provider: string; provider_user_id: string }>(
    `select provider, provider_user_id from user_identities where user_id = $1`,
    [owner.uid],
  )).rows;
  const identity = await sessionIdentity(db, session);
  const identityRow = identity
    ? (await db.query<{ user_id: string; username: string | null; display_name: string | null }>(
        `select user_id, username, display_name from user_identities
         where provider = $1 and provider_user_id = $2 ${lock ? "for update" : ""}`,
        [identity.provider, identity.providerUserId],
      )).rows[0]
    : undefined;

  let refusal: LinkRefusal | null = null;
  if (owner.uid === caller.uid) refusal = "same_account";
  else if (!identity || !identityRow || identityRow.user_id !== caller.uid) refusal = "no_identity";
  else if (ownerIdentities.some((row) => row.provider === identity.provider)) refusal = "provider_already_linked";
  else {
    const usage = (await db.query<{ identities: number; in_use: boolean }>(
      `select
         (select count(*) from user_identities i where i.user_id = $1)::int as identities,
         (exists (select 1 from chats where user_low = $1 or user_high = $1)
          or exists (select 1 from messages where sender_id = $1)
          or exists (select 1 from like_requests where from_uid = $1 or to_uid = $1)
          or exists (select 1 from swipe_decisions where user_id = $1 or target_id = $1)
          or exists (select 1 from reviews where from_uid = $1 or to_uid = $1)
          or exists (select 1 from reports where reporter_id = $1 or subject_id = $1)
          or exists (select 1 from blocks where blocker_id = $1 or blocked_id = $1)) as in_use`,
      [caller.uid],
    )).rows[0];
    const empty = !caller.onboarding_complete && !caller.username && !caller.is_admin && usage.identities === 1 && !usage.in_use;
    if (!empty) refusal = "profile_in_use";
  }

  return {
    ownerId: owner.uid,
    owner: {
      username: owner.username,
      avatarUrl: safeAvatarUrl(owner.avatar_url),
      providers: ownerIdentities.map((row) => row.provider).filter((p): p is "telegram" | "vk" => p === "telegram" || p === "vk"),
    },
    identity,
    identityName: identityRow?.username ? `@${identityRow.username}` : identityRow?.display_name ?? null,
    refusal,
    expiresAt: token.expires_at,
  };
}

function authError(error: unknown): never {
  if (error instanceof TelegramAuthError || error instanceof VkAuthError) throw new HttpError(401, error.message, "invalid_signature");
  throw error;
}

/** Sign-in bodies are small (initData is capped at 8192 characters): nobody gets to park megabytes here. */
const AUTH_BODY_LIMIT = 32 * 1024;

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Sign-in is cheap to verify but writes a session each time: bounded per address.
  // Generous on purpose, mobile carriers put many people behind one address.
  const signInLimit = new SlidingWindowLimit(120, 60_000);
  app.addHook("onRequest", async (request) => {
    const path = request.url.split("?")[0];
    if (request.method === "POST" && /^\/api\/auth\/(telegram|telegram-widget|vk|dev)$/.test(path)) signInLimit.assert(request.ip);
  });

  app.post<{ Body: { initData?: string; linkToken?: string; ref?: string } }>("/api/auth/telegram", { bodyLimit: AUTH_BODY_LIMIT }, async (request) => {
    if (!config.telegram.botToken) throw new HttpError(503, "Telegram sign-in is not configured");
    const initData = request.body?.initData;
    if (typeof initData !== "string" || initData.length > 8192) throw badRequest("initData is required");
    let verified;
    try {
      verified = verifyInitData(initData, config.telegram.botToken, config.telegram.initDataMaxAgeSeconds);
    } catch (error) {
      authError(error);
    }
    const user = verified.user;
    return signInWithIdentity(
      {
        provider: "telegram",
        providerUserId: String(user.id),
        username: user.username ?? null,
        displayName: [user.first_name, user.last_name].filter(Boolean).join(" ") || null,
        photoUrl: user.photo_url ?? null,
        languageCode: user.language_code ?? null,
        canMessage: user.allows_write_to_pm ? true : undefined,
      },
      "telegram",
      request.body.linkToken,
      // The signed start parameter wins; `ref` covers a launch from the bot's own buttons.
      normalizeInviteCode(verified.startParam) ?? normalizeInviteCode(request.body.ref),
    );
  });

  app.post<{ Body: { payload?: LoginWidgetPayload; linkToken?: string; ref?: string } }>("/api/auth/telegram-widget", { bodyLimit: AUTH_BODY_LIMIT }, async (request) => {
    if (!config.telegram.botToken) throw new HttpError(503, "Telegram sign-in is not configured");
    const payload = request.body?.payload;
    if (!payload || typeof payload !== "object") throw badRequest("payload is required");
    let user;
    try {
      user = verifyLoginWidget(payload, config.telegram.botToken);
    } catch (error) {
      authError(error);
    }
    return signInWithIdentity(
      {
        provider: "telegram",
        providerUserId: String(user.id),
        username: user.username ?? null,
        displayName: [user.first_name, user.last_name].filter(Boolean).join(" ") || null,
        photoUrl: user.photo_url ?? null,
      },
      "web",
      request.body.linkToken,
      normalizeInviteCode(request.body.ref),
    );
  });

  app.post<{
    Body: { launchParams?: string; user?: { firstName?: string; lastName?: string; photoUrl?: string; screenName?: string }; linkToken?: string; ref?: string };
  }>("/api/auth/vk", { bodyLimit: AUTH_BODY_LIMIT }, async (request) => {
    if (!config.vk.appSecret) throw new HttpError(503, "VK sign-in is not configured");
    const launchParams = request.body?.launchParams;
    if (typeof launchParams !== "string" || launchParams.length > 4096) throw badRequest("launchParams are required");
    let verified;
    try {
      verified = verifyVkLaunchParams(launchParams, config.vk.appSecret, config.vk.appId, config.vk.launchMaxAgeSeconds);
    } catch (error) {
      authError(error);
    }
    // Only vk_user_id is signed. Name and photo come from VKWebAppGetUserInfo through the client,
    // so they are treated as untrusted input: plain short text, and a photo only from VK's own CDN.
    const info = request.body.user && typeof request.body.user === "object" ? request.body.user : {};
    const text = (value: unknown, max: number) =>
      typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max) : "";
    const screenName = typeof info.screenName === "string" ? info.screenName.trim() : "";
    return signInWithIdentity(
      {
        provider: "vk",
        providerUserId: String(verified.userId),
        username: /^[A-Za-z0-9_.]{2,32}$/.test(screenName) ? screenName : null,
        displayName: [text(info.firstName, 60), text(info.lastName, 60)].filter(Boolean).join(" ") || null,
        photoUrl: sanitizePlatformPhotoUrl(info.photoUrl, "vk"),
        languageCode: verified.language,
      },
      "vk",
      request.body.linkToken,
      // The VK launch hash is not signed: the code only names the inviter, the invited identity is signed.
      normalizeInviteCode(request.body.ref),
    );
  });

  // Local development and automated tests only.
  app.post<{ Body: { name?: string; linkToken?: string; ref?: string } }>("/api/auth/dev", { bodyLimit: AUTH_BODY_LIMIT }, async (request) => {
    if (!config.devAuth) throw new HttpError(404, "Not found");
    const name = String(request.body?.name ?? "").trim().slice(0, 30);
    if (name.length < 3) throw badRequest("name must contain at least 3 characters");
    return signInWithIdentity(
      { provider: "dev", providerUserId: name.toLowerCase(), username: name, displayName: name },
      "web",
      request.body.linkToken,
      normalizeInviteCode(request.body.ref),
    );
  });

  app.post("/api/auth/logout", async (request) => {
    const session = await requireSession(request);
    await query(`delete from sessions where id = $1`, [session.sessionId]);
    // The socket opened with this token must stop receiving chats too.
    disconnectSessions([session.sessionId]);
    return { ok: true };
  });

  // "Sign out everywhere": ends every other session of the account (and this one with everywhere: true).
  app.post<{ Body: { everywhere?: boolean } }>("/api/auth/logout-all", async (request) => {
    const session = await requireSession(request);
    const everywhere = request.body?.everywhere === true;
    const ended = await query<{ id: string }>(
      `delete from sessions where user_id = $1 and ($2 or id <> $3) returning id`,
      [session.userId, everywhere, session.sessionId],
    );
    await query(`delete from link_tokens where user_id = $1`, [session.userId]);
    disconnectOtherSessions(session.userId, everywhere ? null : session.sessionId);
    return { ok: true, revoked: ended.length };
  });

  // ── Account linking: preview, then an explicit confirmation ───────────────

  const linkTokenOf = (value: unknown): string => {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,60}$/.test(value)) {
      throw badRequest("The link has expired. Create a new one in Settings.", "link_expired");
    }
    return value;
  };

  app.get<{ Querystring: { token?: string } }>("/api/link/preview", async (request): Promise<LinkPreview> => {
    const session = await requireSession(request);
    actionLimits.linking.assert(session.userId);
    const linkToken = linkTokenOf(request.query.token);
    const plan = await transaction((db) => planLink(db, session, linkToken, false));
    const provider = plan.identity?.provider;
    return {
      owner: plan.owner,
      provider: provider === "telegram" || provider === "vk" ? provider : null,
      identityName: plan.identityName,
      canLink: plan.refusal === null,
      reason: plan.refusal,
      expiresAt: plan.expiresAt,
    };
  });

  app.post<{ Body: { token?: string } }>("/api/link/confirm", async (request): Promise<AuthResponse> => {
    const session = await requireSession(request);
    actionLimits.linking.assert(session.userId);
    const linkToken = linkTokenOf(request.body?.token);
    const result = await transaction(async (db) => {
      const plan = await planLink(db, session, linkToken, true);
      if (plan.refusal === "same_account") throw conflict("This account is already linked to the profile", "same_account");
      if (plan.refusal === "no_identity") throw badRequest("Open the link inside Telegram or VK", "no_identity");
      if (plan.refusal === "provider_already_linked") throw conflict("Another account of this platform is already linked", "provider_already_linked");
      if (plan.refusal === "profile_in_use") {
        throw conflict("This account already has its own UniShare profile. Delete it first to link.", "identity_taken");
      }
      const identity = plan.identity!;
      // The identity moves to the owner's account; the caller's empty account goes away
      // (with its sessions, by cascade). The token is used up only now.
      await db.query(`update user_identities set user_id = $3 where provider = $1 and provider_user_id = $2`, [
        identity.provider, identity.providerUserId, plan.ownerId,
      ]);
      // The empty profile was the same person all along: its pending invite is not a new friend.
      await closeReferralsOfLeaving(db, session.userId, "merged", false);
      // An earlier account of this platform user, counted as the owner's invite and then deleted.
      await revokeSelfReferral(db, plan.ownerId, identity.provider, identity.providerUserId);
      await db.query(`delete from users where uid = $1`, [session.userId]);
      await db.query(`delete from link_tokens where token_hash = $1`, [hashToken(linkToken)]);
      const token = await createSession(plan.ownerId, session.client, db, identity);
      return { token, ownerId: plan.ownerId, provider: identity.provider };
    });
    // Sockets of the account that no longer exists, and a refresh for the owner's open clients.
    disconnectOtherSessions(session.userId, null);
    publish(result.ownerId, { type: "profile_updated" });
    return {
      token: result.token,
      profile: await loadMyProfile(result.ownerId),
      isNewUser: false,
      linked: result.provider === "telegram" || result.provider === "vk" ? result.provider : undefined,
    };
  });

  app.get("/api/auth/session", async (request) => {
    const session = await requireSession(request);
    const row = await queryOne<{ client: string }>(`select client from sessions where id = $1`, [session.sessionId]);
    return { userId: session.userId, client: row?.client };
  });
}
