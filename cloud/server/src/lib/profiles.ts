import {
  LIMITS,
  PLATFORMS,
  isPlatform,
  inviteTier,
  normalizeGameName,
  sanitizeGameName,
  sanitizePickedAvatar,
  sanitizeUsername,
  uniqueGameNames,
  type GameTag,
  type LinkedIdentity,
  type MyProfile,
  type PlatformAccount,
  type Platform,
  type ProfileCard,
  type ProfileUpdate,
  type SteamAccount,
  type Subscription,
} from "@unishare/shared";
import { badRequest } from "./errors";
// Security: image URLs shown to other players are checked against host allowlists, on write and on read.
import { isAvatarArtUrl, sanitizeCoverUrl, sanitizePlatformPhotoUrl } from "@unishare/shared";
import { config } from "../config";

/**
 * An avatar value that is safe to hand to other clients: a preset, a file this server stores,
 * game art, or the photo of a linked platform account. Anything else (rows saved before the
 * allowlist existed) reads as "no avatar".
 */
export function safeAvatarUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.startsWith("preset:")) return value;
  if (/^\/media\/avatars\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(value)) return value;
  const bucket = config.storage.s3PublicUrl?.replace(/\/$/, "");
  if (bucket && value.startsWith(`${bucket}/avatars/`) && !value.includes("..")) return value;
  if (isAvatarArtUrl(value)) return value;
  return sanitizePlatformPhotoUrl(value);
}

/** Game metadata with covers limited to the allowed art hosts (also cleans rows saved earlier). */
export function safeGameMetadata(metadata: Record<string, GameTag> | null | undefined): Record<string, GameTag> {
  const result: Record<string, GameTag> = {};
  for (const [key, tag] of Object.entries(metadata ?? {})) {
    if (!tag || typeof tag !== "object") continue;
    result[key] = tag.coverUrl ? { ...tag, coverUrl: sanitizeCoverUrl(tag.coverUrl) } : tag;
  }
  return result;
}

export interface UserRow {
  uid: string;
  username: string | null;
  avatar_url: string | null;
  status: string | null;
  platforms: string[];
  platform_games: Record<string, string[]>;
  games: string[];
  wanted_games: string[];
  game_metadata: Record<string, GameTag>;
  skills: string[];
  skills_description: string | null;
  has_skills_profile: boolean;
  subscriptions: Subscription[];
  language: string;
  allow_direct_contact: boolean;
  onboarding_complete: boolean;
  is_online: boolean;
  last_seen: string | null;
  rating: number;
  review_count: number;
  account_state: string;
  /** Added by migration 004_admin.sql. */
  is_admin?: boolean;
  /** Added by migration 008_referrals.sql. */
  invites_confirmed?: number;
  boost_until?: string | null;
  show_invite_badge?: boolean;
  created_at: string;
  updated_at: string;
  providers?: string[] | null;
}

export interface IdentityRow {
  provider: string;
  provider_user_id: string;
  username: string | null;
  display_name: string | null;
  photo_url: string | null;
  can_message: boolean;
}

/** Selects a user row plus the list of linked providers (for platform icons). */
export const USER_COLUMNS = `u.*,
  array(select i.provider from user_identities i where i.user_id = u.uid and i.provider not in ('dev', 'steam') order by i.provider) as providers`;

export function identityUrl(identity: Pick<IdentityRow, "provider" | "provider_user_id" | "username">): string | null {
  if (identity.provider === "telegram") return identity.username ? `https://t.me/${identity.username}` : null;
  if (identity.provider === "vk") return `https://vk.com/id${identity.provider_user_id}`;
  return null;
}

export function toLinkedIdentities(rows: IdentityRow[]): LinkedIdentity[] {
  return rows
    .filter((row) => row.provider === "telegram" || row.provider === "vk")
    .map((row) => ({
      provider: row.provider as "telegram" | "vk",
      username: row.username,
      displayName: row.display_name,
      url: identityUrl(row),
      canMessage: row.can_message,
    }));
}

function toSteamAccount(rows: IdentityRow[]): SteamAccount | null {
  const steam = rows.find((row) => row.provider === "steam");
  if (!steam) return null;
  return {
    steamId: steam.provider_user_id,
    personaName: steam.display_name,
    avatarUrl: steam.photo_url,
    profileUrl: `https://steamcommunity.com/profiles/${steam.provider_user_id}`,
  };
}

function platformsOf(row: UserRow): Platform[] {
  return (row.platforms ?? []).filter(isPlatform);
}

export function toMyProfile(row: UserRow, identities: IdentityRow[], platformAccounts: PlatformAccount[] = []): MyProfile {
  const platformGames: Partial<Record<Platform, string[]>> = {};
  for (const [platform, games] of Object.entries(row.platform_games ?? {})) {
    if (isPlatform(platform)) platformGames[platform] = games;
  }
  const withPhoto = identities.find((identity) => safeAvatarUrl(identity.photo_url));
  return {
    uid: row.uid,
    username: row.username,
    avatarUrl: safeAvatarUrl(row.avatar_url),
    status: row.status,
    platforms: platformsOf(row),
    platformGames,
    games: row.games ?? [],
    wantedGames: row.wanted_games ?? [],
    gameMetadata: safeGameMetadata(row.game_metadata),
    skills: row.skills ?? [],
    skillsDescription: row.skills_description,
    hasSkillsProfile: row.has_skills_profile,
    subscriptions: row.subscriptions ?? [],
    language: row.language,
    allowDirectContact: row.allow_direct_contact,
    onboardingComplete: row.onboarding_complete,
    rating: row.rating,
    reviewCount: row.review_count,
    createdAt: row.created_at,
    identities: toLinkedIdentities(identities),
    isAdmin: Boolean(row.is_admin),
    steam: toSteamAccount(identities),
    platformAccounts,
    invites: {
      confirmed: row.invites_confirmed ?? 0,
      tier: inviteTier(row.invites_confirmed ?? 0),
      boostUntil: row.boost_until && Date.parse(row.boost_until) > Date.now() ? row.boost_until : null,
      showBadge: row.show_invite_badge !== false,
    },
    suggestions: row.onboarding_complete
      ? undefined
      : {
          username: identities.find((identity) => identity.username)?.username ?? null,
          avatarUrl: safeAvatarUrl(withPhoto?.photo_url),
        },
  };
}

export function toProfileCard(row: UserRow): ProfileCard {
  const metadata = row.game_metadata ?? {};
  const tag = (name: string): GameTag => {
    const known = metadata[normalizeGameName(name)];
    return { name, coverUrl: sanitizeCoverUrl(known?.coverUrl), rawgId: known?.rawgId ?? null, steamAppId: known?.steamAppId ?? null };
  };
  const platforms = platformsOf(row);
  const platformGames: Partial<Record<Platform, GameTag[]>> = {};
  for (const platform of platforms) {
    const games = row.platform_games?.[platform];
    if (games?.length) platformGames[platform] = games.map(tag);
  }
  return {
    uid: row.uid,
    username: row.username ?? "player",
    avatarUrl: safeAvatarUrl(row.avatar_url),
    status: row.status,
    platforms,
    platformGames,
    games: (row.games ?? []).slice(0, 30).map(tag),
    wantedGames: (row.wanted_games ?? []).slice(0, 30).map(tag),
    skills: row.skills ?? [],
    skillsDescription: row.skills_description,
    subscriptions: row.subscriptions ?? [],
    rating: row.rating,
    reviewCount: row.review_count,
    isOnline: row.is_online,
    lastSeen: row.last_seen,
    providers: (row.providers ?? []).filter((p): p is "telegram" | "vk" => p === "telegram" || p === "vk"),
    // The tier only: how many people someone invited is never public, and the owner can hide the badge.
    inviteTier: row.show_invite_badge === false ? null : inviteTier(row.invites_confirmed ?? 0),
  };
}

// ── Update sanitization ─────────────────────────────────────────────────────

function optionalText(value: unknown, max: number, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw badRequest(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw badRequest(`${field} is too long`, `${field}_too_long`);
  return trimmed || null;
}

function sanitizeSubscriptions(value: unknown): Subscription[] {
  if (!Array.isArray(value)) throw badRequest("subscriptions must be an array");
  return value.slice(0, LIMITS.subscriptions).flatMap((item): Subscription[] => {
    if (!item || typeof item !== "object") return [];
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 60) : "";
    if (!name) return [];
    const date = (input: unknown) =>
      typeof input === "string" && !Number.isNaN(Date.parse(input)) ? new Date(input).toISOString() : null;
    return [{
      id: typeof raw.id === "string" ? raw.id.slice(0, 64) : crypto.randomUUID(),
      name,
      planName: typeof raw.planName === "string" ? raw.planName.slice(0, 60) : null,
      billingCycleId: typeof raw.billingCycleId === "string" ? raw.billingCycleId.slice(0, 8) : null,
      startedAt: date(raw.startedAt),
      expiresAt: date(raw.expiresAt),
      autoRenew: typeof raw.autoRenew === "boolean" ? raw.autoRenew : null,
    }];
  });
}

function sanitizeMetadata(value: unknown): Record<string, GameTag> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("gameMetadata must be an object");
  const result: Record<string, GameTag> = {};
  for (const raw of Object.values(value as Record<string, unknown>).slice(0, 300)) {
    if (!raw || typeof raw !== "object") continue;
    const tag = raw as Record<string, unknown>;
    const name = typeof tag.name === "string" ? sanitizeGameName(tag.name) : null;
    if (!name) continue;
    result[normalizeGameName(name)] = {
      name,
      // Covers are loaded by everyone who sees the card: only art hosts, never an arbitrary URL.
      coverUrl: sanitizeCoverUrl(tag.coverUrl),
      rawgId: Number.isSafeInteger(tag.rawgId) ? Number(tag.rawgId) : null,
      steamAppId: Number.isSafeInteger(tag.steamAppId) && Number(tag.steamAppId) > 0 ? Number(tag.steamAppId) : null,
    };
  }
  return result;
}

/**
 * An avatar a profile patch may set: none, a preset or game art (the rule of POST /api/me/avatar/pick),
 * or a photo the account owns (routes/avatar.ts ownAvatarMatcher). Anything else is refused, not dropped.
 */
function avatarColumn(value: unknown, isOwnAvatar: (url: string) => boolean): string | null {
  if (value === null) return null;
  const picked = sanitizePickedAvatar(value);
  if (picked) return picked;
  if (typeof value === "string" && isOwnAvatar(value)) return value;
  throw badRequest("Pick a UniShare avatar, game art or your own photo", "invalid_avatar");
}

/** Validates a profile patch and converts it into column → value pairs. */
export function profileUpdateToColumns(update: ProfileUpdate, isOwnAvatar: (url: string) => boolean = () => false): Record<string, unknown> {
  const columns: Record<string, unknown> = {};
  if (update.username !== undefined) {
    const username = typeof update.username === "string" ? sanitizeUsername(update.username) : null;
    if (!username) throw badRequest("Username must contain 3–30 letters, digits, '_', '.' or '-'", "invalid_username");
    columns.username = username;
  }
  if (update.avatarUrl !== undefined) columns.avatar_url = avatarColumn(update.avatarUrl, isOwnAvatar);
  if (update.status !== undefined) columns.status = optionalText(update.status, LIMITS.statusMax, "status");
  if (update.platforms !== undefined) {
    if (!Array.isArray(update.platforms)) throw badRequest("platforms must be an array");
    columns.platforms = PLATFORMS.filter((platform) => update.platforms!.includes(platform));
  }
  if (update.platformGames !== undefined) {
    if (!update.platformGames || typeof update.platformGames !== "object") throw badRequest("platformGames must be an object");
    const platformGames: Record<string, string[]> = {};
    for (const [platform, games] of Object.entries(update.platformGames)) {
      if (!isPlatform(platform) || !Array.isArray(games)) continue;
      const names = uniqueGameNames(games.filter((g): g is string => typeof g === "string")).slice(0, LIMITS.gamesPerPlatform);
      if (names.length) platformGames[platform] = names;
    }
    columns.platform_games = JSON.stringify(platformGames);
    columns.games = uniqueGameNames(Object.values(platformGames).flat());
  }
  if (update.wantedGames !== undefined) {
    if (!Array.isArray(update.wantedGames)) throw badRequest("wantedGames must be an array");
    columns.wanted_games = uniqueGameNames(update.wantedGames.filter((g): g is string => typeof g === "string")).slice(0, LIMITS.wantedGames);
  }
  if (update.gameMetadata !== undefined) columns.game_metadata = JSON.stringify(sanitizeMetadata(update.gameMetadata));
  if (update.skills !== undefined) {
    if (!Array.isArray(update.skills)) throw badRequest("skills must be an array");
    const seen = new Set<string>();
    columns.skills = update.skills
      .filter((skill): skill is string => typeof skill === "string")
      .map((skill) => skill.trim().slice(0, 40))
      .filter((skill) => skill.length >= 2 && !seen.has(skill.toLowerCase()) && seen.add(skill.toLowerCase()))
      .slice(0, LIMITS.skills);
  }
  if (update.skillsDescription !== undefined) {
    columns.skills_description = optionalText(update.skillsDescription, LIMITS.skillsDescriptionMax, "skillsDescription");
  }
  if (update.hasSkillsProfile !== undefined) columns.has_skills_profile = Boolean(update.hasSkillsProfile);
  if (update.subscriptions !== undefined) columns.subscriptions = JSON.stringify(sanitizeSubscriptions(update.subscriptions));
  if (update.language !== undefined) {
    if (!["ru", "en", "uk", "be"].includes(String(update.language))) throw badRequest("Unsupported language");
    columns.language = update.language;
  }
  if (update.allowDirectContact !== undefined) columns.allow_direct_contact = Boolean(update.allowDirectContact);
  if (update.showInviteBadge !== undefined) columns.show_invite_badge = Boolean(update.showInviteBadge);
  // One-way: a finished profile cannot be turned back into an "empty" one by its owner.
  if (update.onboardingComplete === true) columns.onboarding_complete = true;
  return columns;
}
