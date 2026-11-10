// Invite program ("Зови своих"): who invited whom, when an invite counts, and what it gives.
// Rules and numbers live in shared/src/referrals.ts. Everything here is decided on the server
// from signed identities; the only thing a client can say is whose code it arrived with.
import { randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import {
  INVITE_CODE_ALPHABET,
  INVITE_RULES,
  avatarUnlocked,
  inviteTier,
  nextInviteTier,
  telegramAppLink,
  vkAppLink,
  webLink,
  type AdminReferralStats,
  type AdminUserReferrals,
  type ClientPlatform,
  type DeepLink,
  type InviteTierId,
  type ReferralFriend,
  type ReferralFriendRow,
  type ReferralSummary,
} from "@unishare/shared";
import { config } from "./config";
import { query, queryOne, transaction, type Queryable } from "./db";
import { hashToken } from "./auth/session";
import { safeAvatarUrl } from "./lib/profiles";
import { blockedPair } from "./lib/sql";
import { publish } from "./realtime";
import { notifyReferral } from "./notify";

/** Whether the program runs for sessions of this client (REFERRALS_VK switches the VK Mini App). */
export function referralsEnabledFor(client: ClientPlatform): boolean {
  return client !== "vk" || config.referrals.vk;
}

/** Keyed hash of a platform account. Only this is kept about who was already counted. */
export function identityKey(provider: string, providerUserId: string): string {
  return hashToken(`identity:${provider}:${providerUserId}`);
}

function randomCode(): string {
  let code = "";
  for (let index = 0; index < 8; index += 1) code += INVITE_CODE_ALPHABET[randomInt(INVITE_CODE_ALPHABET.length)];
  return code;
}

/** The account's invite code, created on first use. */
export async function ensureInviteCode(userId: string): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const existing = await queryOne<{ invite_code: string | null }>(`select invite_code from users where uid = $1`, [userId]);
    if (!existing) throw new Error("User not found");
    if (existing.invite_code) return existing.invite_code;
    try {
      await query(`update users set invite_code = $2 where uid = $1 and invite_code is null`, [userId, randomCode()]);
    } catch (error) {
      // Another account already has this code (31^8 values): try the next one.
      if ((error as { code?: string }).code !== "23505") throw error;
    }
  }
  throw new Error("Could not create an invite code");
}

export function inviteLinks(code: string, client: ClientPlatform): ReferralSummary["links"] {
  const link: DeepLink = { kind: "invite", code };
  const vk = config.vk.appId && config.referrals.vk ? vkAppLink(config.vk.appId, link) : null;
  // Inside VK only the VK link is shown: a catalogued mini app may not send its audience elsewhere.
  if (client === "vk") return { telegram: null, vk, web: null };
  return {
    telegram: config.telegram.botUsername ? telegramAppLink(config.telegram.botUsername, config.telegram.appShortName, link) : null,
    vk,
    web: webLink(config.publicUrl, link),
  };
}

// ── Attribution at sign-in ──────────────────────────────────────────────────

interface AttachInput {
  userId: string;
  provider: "telegram" | "vk" | "dev";
  providerUserId: string;
  client: ClientPlatform;
  code: string;
}

/**
 * Attaches the signing-in account to the owner of `code`. Runs inside the sign-in transaction,
 * in a savepoint: whatever goes wrong here, sign-in itself succeeds. Returns the inviter when a
 * referral was created, null when the code is unknown or the account does not qualify:
 *  - the inviter must be an active account with a finished profile, not frozen, and another account;
 *  - the invited account has not finished onboarding and has no referral yet (first link wins);
 *  - this platform account was never counted before, is not a deleted account coming back and was
 *    not unlinked from somebody's profile.
 */
export async function attachReferral(db: PoolClient, input: AttachInput): Promise<ReferralFriend | null> {
  if (!referralsEnabledFor(input.client)) return null;
  await db.query(`savepoint referral_attach`);
  try {
    const friend = await attach(db, input);
    await db.query(`release savepoint referral_attach`);
    return friend;
  } catch (error) {
    await db.query(`rollback to savepoint referral_attach`);
    console.warn("referral attach failed:", (error as Error).message);
    return null;
  }
}

async function attach(db: PoolClient, input: AttachInput): Promise<ReferralFriend | null> {
  const inviter = (await db.query<{ uid: string; username: string | null; avatar_url: string | null }>(
    `select uid, username::text as username, avatar_url from users
     where invite_code = $1 and account_state = 'active' and onboarding_complete and not referrals_frozen`,
    [input.code],
  )).rows[0];
  if (!inviter || inviter.uid === input.userId) return null;

  const invitee = (await db.query<{ fresh: boolean }>(
    `select (not u.onboarding_complete and not exists (select 1 from referrals r where r.invitee_id = u.uid)) as fresh
     from users u where u.uid = $1`,
    [input.userId],
  )).rows[0];
  if (!invitee?.fresh) return null;

  const key = identityKey(input.provider, input.providerUserId);
  // A deleted account coming back, or a sign-in method someone unlinked from their own profile.
  const returning = await db.query(`select 1 from account_tombstones where identity_key = $1`, [key]);
  if (returning.rowCount) return null;

  const created = await db.query(
    `insert into referrals (inviter_id, invitee_id, invitee_key, provider, client)
     values ($1, $2, $3, $4, $5) on conflict do nothing returning id`,
    [inviter.uid, input.userId, key, input.provider, input.client],
  );
  if (!created.rowCount) return null;
  return { uid: inviter.uid, username: inviter.username ?? "player", avatarUrl: safeAvatarUrl(inviter.avatar_url) };
}

// ── Onboarding ──────────────────────────────────────────────────────────────

/** Called once, when a profile is finished: every newcomer starts with a short boost, an invited one with a longer one. */
export async function grantNewcomerBoost(userId: string): Promise<void> {
  await query(
    `update users u set boost_until = greatest(coalesce(u.boost_until, now()),
       now() + make_interval(days => case when exists (
         select 1 from referrals r where r.invitee_id = u.uid and r.status = 'pending'
       ) then $2::int else $3::int end))
     where u.uid = $1`,
    [userId, INVITE_RULES.invitedBoostDays, INVITE_RULES.newcomerBoostDays],
  );
}

// ── Confirmation ────────────────────────────────────────────────────────────

interface Confirmation {
  inviterId: string;
  /** The two accounts block each other: the reward counts, nothing about the friend is sent. */
  blocked: boolean;
  friend: ReferralFriend;
  confirmed: number;
  tier: InviteTierId | null;
  tierReached: boolean;
  boostUntil: string | null;
}

/**
 * Confirms the pending invite of `inviteeId` when the rule is met: an active account with a
 * finished profile that made INVITE_RULES.swipesToConfirm swipes or came back at least
 * INVITE_RULES.returnAfterHours after signing up. `seenNow` is for a caller that is itself proof
 * of a visit (sign-in). An inviter over the caps, frozen or restricted keeps the invite pending.
 * Returns true when the invite was confirmed by this call.
 */
export async function evaluateReferral(inviteeId: string, seenNow = false): Promise<boolean> {
  // Almost every caller has no pending invite: one indexed lookup and out.
  const pending = await queryOne(`select 1 from referrals where invitee_id = $1 and status = 'pending'`, [inviteeId]);
  if (!pending) return false;

  const outcome = await transaction(async (db): Promise<Confirmation | null> => {
    const referral = (await db.query<{ id: string; inviter_id: string }>(
      `select id, inviter_id from referrals where invitee_id = $1 and status = 'pending' for update`,
      [inviteeId],
    )).rows[0];
    if (!referral) return null;
    const invitee = (await db.query<{ uid: string; username: string | null; avatar_url: string | null; qualified: boolean }>(
      `select u.uid, u.username::text as username, u.avatar_url,
         (u.onboarding_complete and u.account_state = 'active' and (
            (select count(*) from (select 1 from swipe_decisions d where d.user_id = u.uid limit $3) s) >= $3
            or greatest(u.last_seen, case when u.is_online or $4 then now() end) >= r.created_at + make_interval(hours => $5::int)
         )) as qualified
       from users u join referrals r on r.id = $2
       where u.uid = $1`,
      [inviteeId, referral.id, INVITE_RULES.swipesToConfirm, seenNow, INVITE_RULES.returnAfterHours],
    )).rows[0];
    if (!invitee?.qualified) return null;
    // After a block in either direction the inviter learns nothing new about the friend.
    const blocked = (await db.query<{ blocked: boolean }>(
      `select ${blockedPair("$1::uuid", "$2::uuid")} as blocked`,
      [referral.inviter_id, inviteeId],
    )).rows[0].blocked;

    const inviter = (await db.query<{ account_state: string; referrals_frozen: boolean; invites_confirmed: number }>(
      `select account_state, referrals_frozen, invites_confirmed from users where uid = $1 for update`,
      [referral.inviter_id],
    )).rows[0];
    if (!inviter || inviter.account_state !== "active" || inviter.referrals_frozen) return null;
    const recent = (await db.query<{ day: number; month: number }>(
      `select count(*) filter (where confirmed_at > now() - interval '1 day')::int as day,
              count(*) filter (where confirmed_at > now() - interval '30 days')::int as month
       from referrals where inviter_id = $1 and status = 'confirmed'`,
      [referral.inviter_id],
    )).rows[0];
    if (recent.day >= INVITE_RULES.dailyCap || recent.month >= INVITE_RULES.monthlyCap) return null;

    await db.query(`update referrals set status = 'confirmed', confirmed_at = now() where id = $1`, [referral.id]);
    const updated = (await db.query<{ invites_confirmed: number; boost_until: string | null }>(
      `update users set
         invites_confirmed = (select count(*) from referrals where inviter_id = $1 and status = 'confirmed'),
         boost_until = least(greatest(coalesce(boost_until, now()), now()) + make_interval(days => $2::int),
                             now() + make_interval(days => $3::int))
       where uid = $1 returning invites_confirmed, boost_until`,
      [referral.inviter_id, INVITE_RULES.boostDaysPerInvite, INVITE_RULES.boostMaxDaysAhead],
    )).rows[0];
    const tier = inviteTier(updated.invites_confirmed);
    return {
      inviterId: referral.inviter_id,
      blocked,
      friend: { uid: invitee.uid, username: invitee.username ?? "player", avatarUrl: safeAvatarUrl(invitee.avatar_url) },
      confirmed: updated.invites_confirmed,
      tier,
      tierReached: tier !== inviteTier(inviter.invites_confirmed),
      boostUntil: updated.boost_until,
    };
  });
  if (!outcome) return false;

  if (outcome.blocked) {
    // The reward still counts; the inviter's app just reloads the profile, with no name in it.
    publish(outcome.inviterId, { type: "profile_updated" });
    return true;
  }
  publish(outcome.inviterId, {
    type: "referral",
    friend: outcome.friend,
    confirmed: outcome.confirmed,
    tier: outcome.tier,
    tierReached: outcome.tierReached,
    boostUntil: outcome.boostUntil,
  });
  notifyReferral(outcome.inviterId, outcome.friend.username, outcome.tierReached ? outcome.tier : null);
  return true;
}

// ── Reversal and clean-up ───────────────────────────────────────────────────

/**
 * Recounts an inviter's confirmed invites after some were taken away: the counter (and with it the
 * badge), `removed` × boost days (never below now), and a tier avatar the account no longer qualifies for.
 */
async function syncRewards(db: Queryable, inviterId: string, removed: number): Promise<void> {
  const row = (await db.query<{ invites_confirmed: number; avatar_url: string | null }>(
    `update users set
       invites_confirmed = (select count(*) from referrals where inviter_id = $1 and status = 'confirmed'),
       boost_until = case when boost_until is null then null
                          else greatest(boost_until - make_interval(days => $2::int), now()) end
     where uid = $1 returning invites_confirmed, avatar_url`,
    [inviterId, removed * INVITE_RULES.boostDaysPerInvite],
  )).rows[0];
  if (row && !avatarUnlocked(row.avatar_url, row.invites_confirmed)) {
    await db.query(`update users set avatar_url = null where uid = $1`, [inviterId]);
  }
}

/**
 * The invited account was banned or suspended: its invite no longer counts. Runs inside the ban
 * transaction. Unbanning restores nothing. Returns the inviter to refresh, if their rewards changed.
 */
export async function revokeReferralOfBanned(db: Queryable, inviteeId: string): Promise<string | null> {
  const referral = (await db.query<{ id: string; inviter_id: string; status: string }>(
    `select id, inviter_id, status from referrals where invitee_id = $1 and status in ('pending', 'confirmed') for update`,
    [inviteeId],
  )).rows[0];
  if (!referral) return null;
  await db.query(`update referrals set status = 'revoked', reason = 'invitee_banned', closed_at = now() where id = $1`, [referral.id]);
  if (referral.status !== "confirmed") return null;
  await syncRewards(db, referral.inviter_id, 1);
  return referral.inviter_id;
}

/**
 * A platform account is being linked to `ownerId`'s profile. If that account was once counted as
 * the owner's own invite (a second account of the same person, since deleted), the invite is taken
 * back with its rewards. Runs inside the link transaction.
 */
export async function revokeSelfReferral(db: Queryable, ownerId: string, provider: string, providerUserId: string): Promise<void> {
  const referral = (await db.query<{ id: string; status: string }>(
    `select id, status from referrals
     where invitee_key = $1 and inviter_id = $2 and status in ('pending', 'confirmed') for update`,
    [identityKey(provider, providerUserId), ownerId],
  )).rows[0];
  if (!referral) return;
  await db.query(`update referrals set status = 'revoked', reason = 'merged', closed_at = now() where id = $1`, [referral.id]);
  if (referral.status === "confirmed") await syncRewards(db, ownerId, 1);
}

/**
 * Before an account row is deleted. A pending invite ends (`reason`: the person left, or the empty
 * profile was merged into another account); a confirmed one stays counted. With `tombstone`, the
 * platform accounts are remembered by hash so that registering again is not a new friend.
 */
export async function closeReferralsOfLeaving(db: Queryable, userId: string, reason: "deleted" | "merged", tombstone: boolean): Promise<void> {
  await db.query(
    `update referrals set status = $2, reason = $3, closed_at = now() where invitee_id = $1 and status = 'pending'`,
    [userId, reason === "merged" ? "rejected" : "expired", reason],
  );
  if (!tombstone) return;
  const identities = (await db.query<{ provider: string; provider_user_id: string }>(
    `select provider, provider_user_id from user_identities where user_id = $1 and provider in ('telegram', 'vk', 'dev')`,
    [userId],
  )).rows;
  for (const identity of identities) await rememberIdentity(db, identity.provider, identity.provider_user_id);
}

/** A sign-in method was unlinked from a profile: signing up with it again is the same person, not a friend. */
export async function rememberIdentity(db: Queryable, provider: string, providerUserId: string): Promise<void> {
  await db.query(
    `insert into account_tombstones (identity_key) values ($1) on conflict (identity_key) do update set deleted_at = now()`,
    [identityKey(provider, providerUserId)],
  );
}

/** Periodic work: late confirmations (the return path, invites that waited for a cap), expiry, old tombstones. */
export async function referralHousekeeping(): Promise<{ confirmed: number; expired: number }> {
  const expired = await query(
    `update referrals set status = 'expired', reason = 'timeout', closed_at = now()
     where status = 'pending' and created_at < now() - make_interval(days => $1::int) returning id`,
    [INVITE_RULES.confirmWindowDays],
  );
  const candidates = await query<{ invitee_id: string }>(
    `select r.invitee_id from referrals r join users u on u.uid = r.invitee_id
     where r.status = 'pending' and u.onboarding_complete and u.account_state = 'active'
     order by r.created_at limit 500`,
  );
  let confirmed = 0;
  for (const row of candidates) {
    if (await evaluateReferral(row.invitee_id).catch(() => false)) confirmed += 1;
  }
  await query(`delete from account_tombstones where deleted_at < now() - make_interval(days => $1::int)`, [INVITE_RULES.tombstoneDays]);
  return { confirmed, expired: expired.length };
}

// ── What the owner sees ─────────────────────────────────────────────────────

const VISIBLE_STATES: Record<string, ReferralFriendRow["state"]> = {
  pending: "pending",
  confirmed: "confirmed",
  expired: "expired",
  revoked: "revoked",
};

export async function referralSummary(userId: string, client: ClientPlatform): Promise<ReferralSummary> {
  const code = await ensureInviteCode(userId);
  // Opening the sheet is one of the moments a waiting invite gets checked.
  const waiting = await query<{ invitee_id: string }>(
    `select r.invitee_id from referrals r join users u on u.uid = r.invitee_id
     where r.inviter_id = $1 and r.status = 'pending' and u.onboarding_complete order by r.created_at limit 20`,
    [userId],
  );
  for (const row of waiting) await evaluateReferral(row.invitee_id).catch(() => false);

  const [me, rows, invitedBy] = await Promise.all([
    queryOne<{ invites_confirmed: number; boost_until: string | null; show_invite_badge: boolean; referrals_frozen: boolean; pending: number }>(
      `select invites_confirmed, boost_until, show_invite_badge, referrals_frozen,
         (select count(*)::int from referrals r where r.inviter_id = u.uid and r.status = 'pending') as pending
       from users u where u.uid = $1`,
      [userId],
    ),
    // Only the friend's public name and avatar, and only once they have a profile and while it is visible.
    query<{ id: string; status: string; created_at: string; confirmed_at: string | null; uid: string | null; username: string | null; avatar_url: string | null; visible: boolean | null }>(
      `select r.id, r.status, r.created_at, r.confirmed_at, u.uid, u.username::text as username, u.avatar_url,
              (u.onboarding_complete and u.account_state = 'active' and not ${blockedPair("$1", "u.uid")}) as visible
       from referrals r left join users u on u.uid = r.invitee_id
       where r.inviter_id = $1 and r.status <> 'rejected'
       order by r.created_at desc limit 50`,
      [userId],
    ),
    queryOne<{ uid: string; username: string | null; avatar_url: string | null }>(
      `select u.uid, u.username::text as username, u.avatar_url
       from referrals r join users u on u.uid = r.inviter_id
       where r.invitee_id = $1 and r.status in ('pending', 'confirmed') and u.account_state = 'active'
         and not ${blockedPair("$1", "u.uid")}`,
      [userId],
    ),
  ]);
  const confirmed = me?.invites_confirmed ?? 0;
  const boostMs = me?.boost_until ? Date.parse(me.boost_until) - Date.now() : 0;
  return {
    code,
    links: inviteLinks(code, client),
    confirmed,
    pending: me?.pending ?? 0,
    tier: inviteTier(confirmed),
    next: nextInviteTier(confirmed),
    boostUntil: boostMs > 0 ? me!.boost_until : null,
    boostDaysLeft: boostMs > 0 ? Math.ceil(boostMs / 86_400_000) : 0,
    showBadge: me?.show_invite_badge ?? true,
    frozen: me?.referrals_frozen ?? false,
    invitedBy: invitedBy ? { uid: invitedBy.uid, username: invitedBy.username ?? "player", avatarUrl: safeAvatarUrl(invitedBy.avatar_url) } : null,
    friends: rows.map((row) => ({
      id: row.id,
      state: VISIBLE_STATES[row.status] ?? "expired",
      joinedAt: row.created_at,
      confirmedAt: row.confirmed_at,
      user: row.uid && row.visible && row.username ? { uid: row.uid, username: row.username, avatarUrl: safeAvatarUrl(row.avatar_url) } : null,
    })),
  };
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function adminReferralStats(): Promise<AdminReferralStats> {
  const row = await queryOne<Record<string, number>>(
    `select
       (select count(*)::int from referrals) as total,
       (select count(*)::int from referrals where status = 'pending') as pending,
       (select count(*)::int from referrals where status = 'confirmed') as confirmed,
       (select count(*)::int from referrals where status = 'revoked') as revoked,
       (select count(*)::int from referrals where status = 'confirmed' and confirmed_at > now() - interval '1 day') as confirmed_24h,
       (select count(*)::int from referrals where created_at > now() - interval '7 days') as invited_7d,
       (select count(*)::int from users where boost_until > now()) as boosted_now,
       (select count(*)::int from users where invites_confirmed > 0) as inviters`,
  );
  return {
    total: row?.total ?? 0,
    pending: row?.pending ?? 0,
    confirmed: row?.confirmed ?? 0,
    revoked: row?.revoked ?? 0,
    confirmed24h: row?.confirmed_24h ?? 0,
    invited7d: row?.invited_7d ?? 0,
    boostedNow: row?.boosted_now ?? 0,
    inviters: row?.inviters ?? 0,
  };
}

export async function adminUserReferrals(uid: string): Promise<AdminUserReferrals> {
  const [row, invitedBy] = await Promise.all([
    queryOne<{ invite_code: string | null; invites_confirmed: number; boost_until: string | null; referrals_frozen: boolean; pending: number; revoked: number }>(
      `select u.invite_code, u.invites_confirmed, u.boost_until, u.referrals_frozen,
         (select count(*)::int from referrals r where r.inviter_id = u.uid and r.status = 'pending') as pending,
         (select count(*)::int from referrals r where r.inviter_id = u.uid and r.status = 'revoked') as revoked
       from users u where u.uid = $1`,
      [uid],
    ),
    queryOne<{ uid: string; username: string | null; status: string }>(
      `select u.uid, u.username::text as username, r.status
       from referrals r join users u on u.uid = r.inviter_id where r.invitee_id = $1`,
      [uid],
    ),
  ]);
  return {
    code: row?.invite_code ?? null,
    confirmed: row?.invites_confirmed ?? 0,
    pending: row?.pending ?? 0,
    revoked: row?.revoked ?? 0,
    tier: inviteTier(row?.invites_confirmed ?? 0),
    boostUntil: row?.boost_until && Date.parse(row.boost_until) > Date.now() ? row.boost_until : null,
    frozen: row?.referrals_frozen ?? false,
    invitedBy: invitedBy ? { uid: invitedBy.uid, username: invitedBy.username, state: invitedBy.status } : null,
  };
}
