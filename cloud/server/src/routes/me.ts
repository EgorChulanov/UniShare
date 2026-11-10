import type { FastifyInstance } from "fastify";
import { LIMITS, avatarUnlocked, telegramAppLink, vkAppLink, type LinkTokenResponse, type MyProfile, type ProfileUpdate } from "@unishare/shared";
import { config } from "../config";
import { query, queryOne, transaction } from "../db";
import { hashToken, randomToken, requireSession } from "../auth/session";
import { HttpError, badRequest, conflict, notFound } from "../lib/errors";
import { closeReferralsOfLeaving, grantNewcomerBoost, rememberIdentity } from "../referrals";
import { actionLimits, assertContentAllowed } from "../lib/moderation";
import { USER_COLUMNS, profileUpdateToColumns, toMyProfile, toProfileCard, type IdentityRow, type UserRow } from "../lib/profiles";
import { assertUploadSpace, detectImage, storage } from "../lib/storage";
import { disconnectOtherSessions, disconnectSessions } from "../realtime";
import { prepareProfileShare } from "../bot/telegram";
import { enrichUserCovers } from "../enrich";
import { loadPlatformAccounts } from "../lib/platform-accounts";
import { ownAvatarMatcher, ownUploadedAvatarKey, uploadedAvatarUrl } from "./avatar";

export async function loadMyProfile(userId: string): Promise<MyProfile> {
  const row = await queryOne<UserRow>(`select ${USER_COLUMNS} from users u where u.uid = $1`, [userId]);
  if (!row) throw notFound("Profile not found");
  const identities = await query<IdentityRow>(
    `select provider, provider_user_id, username, display_name, photo_url, can_message
     from user_identities where user_id = $1 order by created_at`,
    [userId],
  );
  return toMyProfile(row, identities, await loadPlatformAccounts(userId));
}

/**
 * Free text a profile patch adds to the public card besides username, status and the skills
 * description: skills, game names (owned and wanted) and subscription names. Only entries the
 * profile does not have yet are returned, so a rule added later never locks an old profile.
 */
export function newPublicTexts(columns: Record<string, unknown>, current: MyProfile): string[] {
  const known = new Set<string>();
  const remember = (value: string | null | undefined) => value && known.add(value.toLowerCase());
  current.skills.forEach(remember);
  current.games.forEach(remember);
  current.wantedGames.forEach(remember);
  Object.values(current.platformGames).forEach((games) => games?.forEach(remember));
  for (const subscription of current.subscriptions) {
    remember(subscription.name);
    remember(subscription.planName);
  }

  const texts: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value && !known.has(value.toLowerCase())) texts.push(value);
  };
  (columns.skills as string[] | undefined)?.forEach(add);
  (columns.games as string[] | undefined)?.forEach(add);
  (columns.wanted_games as string[] | undefined)?.forEach(add);
  if (typeof columns.subscriptions === "string") {
    for (const subscription of JSON.parse(columns.subscriptions) as { name?: string; planName?: string | null }[]) {
      add(subscription.name);
      add(subscription.planName);
    }
  }
  return texts;
}

export async function meRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/me", async (request) => {
    const session = await requireSession(request);
    return loadMyProfile(session.userId);
  });

  app.patch<{ Body: ProfileUpdate }>("/api/me", async (request) => {
    const session = await requireSession(request);
    const body = request.body ?? {};
    // Besides presets and game art, the avatar may only be a photo this account already owns.
    const isOwnAvatar = typeof body.avatarUrl === "string" ? await ownAvatarMatcher(session.userId) : undefined;
    const columns = profileUpdateToColumns(body, isOwnAvatar);
    const current = await loadMyProfile(session.userId);

    // Tier avatars open with the invite tier (shared/src/avatars.ts), whatever the client sends.
    if (typeof columns.avatar_url === "string" && !avatarUnlocked(columns.avatar_url, current.invites.confirmed)) {
      throw new HttpError(403, "This avatar is not unlocked yet", "avatar_locked");
    }
    const finishing = columns.onboarding_complete === true && !current.onboardingComplete;
    const username = (columns.username as string | undefined) ?? current.username;
    if (finishing || columns.onboarding_complete === true) {
      if (!username) throw badRequest("Choose a username first", "invalid_username");
      const platforms = (columns.platforms as string[] | undefined) ?? current.platforms;
      if (!platforms.length) throw badRequest("Select at least one platform", "platform_required");
    }
    await assertContentAllowed([
      columns.username as string | undefined,
      columns.status as string | undefined,
      columns.skills_description as string | undefined,
      // Everything else on the public card that is free text.
      ...newPublicTexts(columns, current),
    ]);

    const entries = Object.entries(columns);
    if (entries.length) {
      const assignments = entries.map(([column], index) => {
        const cast = ["platform_games", "game_metadata", "subscriptions"].includes(column) ? "::jsonb" : "";
        return `${column} = $${index + 2}${cast}`;
      });
      try {
        await query(`update users set ${assignments.join(", ")} where uid = $1`, [session.userId, ...entries.map(([, value]) => value)]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw conflict("This username is already taken", "username_taken");
        throw error;
      }
      // A platform switched off takes its account handle (a contact detail matches see) with it.
      if ("platforms" in columns) {
        await query(`delete from platform_accounts where user_id = $1 and not (platform = any($2::text[]))`, [session.userId, columns.platforms]);
      }
      if (finishing) await grantNewcomerBoost(session.userId);
      // Artwork for newly added games is looked up in the background.
      if ("platform_games" in columns || "wanted_games" in columns) void enrichUserCovers(session.userId);
    }
    return loadMyProfile(session.userId);
  });

  app.get<{ Querystring: { username?: string } }>("/api/me/username-available", async (request) => {
    const session = await requireSession(request);
    const username = String(request.query.username ?? "").trim();
    const row = await queryOne<{ taken: boolean }>(
      `select exists (select 1 from users where username = $1 and uid <> $2) as taken`,
      [username, session.userId],
    );
    return { available: !row?.taken };
  });

  app.post(
    "/api/me/avatar",
    {
      bodyLimit: LIMITS.avatarBytes,
      // Before the body is read: the session and the per-account upload rate.
      onRequest: async (request) => {
        const session = await requireSession(request);
        actionLimits.avatars.assert(session.userId);
      },
    },
    async (request) => {
    const session = await requireSession(request);
    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0) throw badRequest("Send the image as the request body");
    const image = detectImage(body);
    if (!image) throw badRequest("Only JPEG, PNG and WebP images are supported", "unsupported_image");
    await assertUploadSpace(body.length);
    const key = `avatars/${session.userId}-${Date.now().toString(36)}.${image.extension}`;
    await storage.put(key, body, image.contentType);

    const previous = await queryOne<{ avatar_url: string | null }>(`select avatar_url from users where uid = $1`, [session.userId]);
    const avatarUrl = uploadedAvatarUrl(key);
    await query(`update users set avatar_url = $2 where uid = $1`, [session.userId, avatarUrl]);
    const previousKey = ownUploadedAvatarKey(session.userId, previous?.avatar_url);
    if (previousKey && previousKey !== key) void storage.remove([previousKey]).catch(() => undefined);
    return { avatarUrl };
    },
  );

  app.delete("/api/me", async (request) => {
    const session = await requireSession(request);
    const chatIds = await query<{ id: string }>(
      `select id from chats where user_low = $1 or user_high = $1`,
      [session.userId],
    );
    const avatar = await queryOne<{ avatar_url: string | null }>(`select avatar_url from users where uid = $1`, [session.userId]);
    await transaction(async (db) => {
      // Invite program: a pending invite ends, and coming back later is not a "new friend".
      await closeReferralsOfLeaving(db, session.userId, "deleted", true);
      await db.query(`delete from users where uid = $1`, [session.userId]);
    });
    disconnectOtherSessions(session.userId, null);
    const keys = chatIds.map((chat) => `chats/${chat.id}`);
    const avatarKey = ownUploadedAvatarKey(session.userId, avatar?.avatar_url);
    if (avatarKey) keys.push(avatarKey);
    void storage.remove(keys).catch(() => undefined);
    return { ok: true };
  });

  // ── Cross-platform account linking ────────────────────────────────────────

  app.post("/api/me/link-token", async (request): Promise<LinkTokenResponse> => {
    const session = await requireSession(request);
    // The other side confirms the link by this profile's name and avatar, so there must be a profile to show.
    const owner = await queryOne<{ onboarding_complete: boolean }>(`select onboarding_complete from users where uid = $1`, [session.userId]);
    if (!owner?.onboarding_complete) throw badRequest("Finish your profile before linking another account", "finish_profile_first");
    const token = randomToken(24);
    const expires = await transaction(async (db) => {
      await db.query(`delete from link_tokens where user_id = $1 or expires_at < now()`, [session.userId]);
      const row = (await db.query<{ expires_at: string }>(
        `insert into link_tokens (token_hash, user_id, expires_at) values ($1, $2, now() + interval '15 minutes') returning expires_at`,
        [hashToken(token), session.userId],
      )).rows[0];
      return row.expires_at;
    });
    const link = { kind: "link" as const, token };
    return {
      token,
      expiresAt: expires,
      telegramUrl: config.telegram.botUsername ? telegramAppLink(config.telegram.botUsername, config.telegram.appShortName, link) : null,
      vkUrl: config.vk.appId ? vkAppLink(config.vk.appId, link) : null,
    };
  });

  app.delete<{ Params: { provider: string } }>("/api/me/identities/:provider", async (request) => {
    const session = await requireSession(request);
    const provider = request.params.provider;
    if (provider !== "telegram" && provider !== "vk") throw badRequest("Unknown provider");
    const revoked: string[] = [];
    await transaction(async (db) => {
      const count = (await db.query<{ count: number }>(
        // A linked Steam account (library import) is not a way to sign in.
        `select count(*)::int as count from user_identities where user_id = $1 and provider <> 'steam'`,
        [session.userId],
      )).rows[0].count;
      if (count <= 1) throw badRequest("You cannot unlink the only sign-in method", "last_identity");
      const removed = await db.query<{ provider_user_id: string }>(
        `delete from user_identities where user_id = $1 and provider = $2 returning provider_user_id`,
        [session.userId, provider],
      );
      // Invite program: signing up again with the unlinked account is the same person.
      for (const row of removed.rows) await rememberIdentity(db, provider, row.provider_user_id);
      // Sessions created through the removed sign-in method end with it. Sessions older than
      // migration 006 do not say how they were created, so they end too. The caller stays signed in.
      const ended = await db.query<{ id: string }>(
        `delete from sessions
         where user_id = $1 and id <> $2 and (provider = $3 or provider is null)
         returning id`,
        [session.userId, session.sessionId, provider],
      );
      // A pending link token could re-attach an account right after this.
      await db.query(`delete from link_tokens where user_id = $1`, [session.userId]);
      revoked.push(...ended.rows.map((row) => row.id));
    });
    disconnectSessions(revoked);
    return loadMyProfile(session.userId);
  });

  /** Called after Telegram.WebApp.requestWriteAccess or VKWebAppAllowMessagesFromGroup. */
  app.post<{ Body: { provider?: string; allowed?: boolean } }>("/api/me/notifications", async (request) => {
    const session = await requireSession(request);
    const provider = request.body?.provider;
    if (provider !== "telegram" && provider !== "vk") throw badRequest("Unknown provider");
    await query(
      `update user_identities set can_message = $3 where user_id = $1 and provider = $2`,
      [session.userId, provider, Boolean(request.body.allowed)],
    );
    return loadMyProfile(session.userId);
  });

  /** Prepares a Telegram inline message for WebApp.shareMessage. */
  app.post("/api/me/share/telegram", async (request) => {
    const session = await requireSession(request);
    const row = await queryOne<UserRow & { telegram_id: string | null }>(
      `select ${USER_COLUMNS}, (select provider_user_id from user_identities where user_id = u.uid and provider = 'telegram') as telegram_id
       from users u where u.uid = $1`,
      [session.userId],
    );
    if (!row?.telegram_id) return { preparedMessageId: null };
    const preparedMessageId = await prepareProfileShare(Number(row.telegram_id), toProfileCard(row), row.language);
    return { preparedMessageId };
  });
}
