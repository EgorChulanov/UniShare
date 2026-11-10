// HTTP/WebSocket contract between the UniShare API server and every client.
import type { DiscoveryKind, Platform } from "./catalog";
import type { PlatformAccount } from "./libraries";
import type { InviteTierId, MyInvites, ReferralFriend } from "./referrals";

export type AuthProvider = "telegram" | "vk" | "dev";
export type ClientPlatform = "telegram" | "vk" | "web";

export interface GameTag {
  name: string;
  coverUrl?: string | null;
  rawgId?: number | null;
  /** Steam app id when the cover/details come from the Steam store. */
  steamAppId?: number | null;
}

export interface Subscription {
  id: string;
  name: string;
  planName?: string | null;
  billingCycleId?: string | null;
  startedAt?: string | null;
  expiresAt?: string | null;
  autoRenew?: boolean | null;
}

/** Linked sign-in identity, shown with the platform icon in the profile. */
export interface LinkedIdentity {
  provider: "telegram" | "vk";
  username: string | null;
  displayName: string | null;
  /** Public profile URL (t.me/... or vk.com/id...). Only returned to the owner. */
  url: string | null;
  canMessage: boolean;
}

export interface MyProfile {
  uid: string;
  username: string | null;
  avatarUrl: string | null;
  status: string | null;
  platforms: Platform[];
  platformGames: Partial<Record<Platform, string[]>>;
  games: string[];
  wantedGames: string[];
  gameMetadata: Record<string, GameTag>;
  skills: string[];
  skillsDescription: string | null;
  hasSkillsProfile: boolean;
  subscriptions: Subscription[];
  language: string;
  allowDirectContact: boolean;
  onboardingComplete: boolean;
  rating: number;
  reviewCount: number;
  createdAt: string;
  identities: LinkedIdentity[];
  /** Can open the admin panel (users.is_admin). */
  isAdmin: boolean;
  /** Steam account linked for the library import, if any. */
  steam: SteamAccount | null;
  /** Handles of the player's platform accounts (PSN ID, gamertag, friend code, …). */
  platformAccounts: PlatformAccount[];
  /** Invite program: own count, tier and boost (see GET /api/me/referrals for the rest). */
  invites: MyInvites;
  /** Suggested values from the platform account for onboarding. */
  suggestions?: { username?: string | null; avatarUrl?: string | null };
}

/** Public card shown in the feed, chats, QR scans, and shared links. */
export interface ProfileCard {
  uid: string;
  username: string;
  avatarUrl: string | null;
  status: string | null;
  platforms: Platform[];
  platformGames: Partial<Record<Platform, GameTag[]>>;
  games: GameTag[];
  wantedGames: GameTag[];
  skills: string[];
  skillsDescription: string | null;
  subscriptions: Subscription[];
  rating: number;
  reviewCount: number;
  isOnline: boolean;
  lastSeen: string | null;
  /** Providers the user signed in with; used for the platform icons. */
  providers: ("telegram" | "vk")[];
  /** Platform handles. Only on GET /api/users/:uid, and only for the owner and people matched with them. */
  platformAccounts?: PlatformAccount[];
  /** Invite tier badge; null without one or when the owner hides it. The invite count is never public. */
  inviteTier?: InviteTierId | null;
}

export type ProfileUpdate = Partial<{
  username: string;
  avatarUrl: string | null;
  status: string | null;
  platforms: Platform[];
  platformGames: Partial<Record<Platform, string[]>>;
  wantedGames: string[];
  gameMetadata: Record<string, GameTag>;
  skills: string[];
  skillsDescription: string | null;
  hasSkillsProfile: boolean;
  subscriptions: Subscription[];
  language: string;
  allowDirectContact: boolean;
  onboardingComplete: boolean;
  showInviteBadge: boolean;
}>;

export interface AuthResponse {
  token: string;
  profile: MyProfile;
  isNewUser: boolean;
  /** Present when the request carried a link token that was applied. */
  linked?: "telegram" | "vk";
  /** Present when this sign-in attached the account to someone's invite. */
  invitedBy?: ReferralFriend | null;
}

export interface SwipeResult {
  matched: boolean;
  chatId: string | null;
}

export interface LikeRequestItem {
  id: string;
  kind: DiscoveryKind;
  createdAt: string;
  from: ProfileCard;
}

export interface ChatSummary {
  id: string;
  kind: DiscoveryKind;
  partner: ProfileCard;
  lastMessage: string;
  lastMessageAt: string;
  lastSenderId: string | null;
  unread: number;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  senderId: string;
  text: string | null;
  imageUrl: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface DirectContact {
  provider: "telegram" | "vk";
  url: string;
  label: string;
}

export interface ChatDetails extends ChatSummary {
  canReview: boolean;
  /** Ways to reach the partner outside UniShare, if they opted in. */
  contacts: DirectContact[];
}

export interface Story {
  id: string;
  title: string;
  subtitle: string;
  body: string;
  imageUrl: string | null;
  symbol: string;
  accentHex: string;
  ctaTitle: string | null;
  ctaUrl: string | null;
  publishedAt: string;
  isSeen: boolean;
}

export interface Review {
  id: string;
  fromUid: string;
  fromUsername: string | null;
  rating: number;
  text: string | null;
  createdAt: string;
}

export interface GameSearchResult {
  /** RAWG id (positive), Steam app id when source is "steam", or a negative catalog id. */
  id: number;
  name: string;
  backgroundImage: string | null;
  released: string | null;
  source?: "rawg" | "steam" | "catalog";
  steamAppId?: number | null;
}

/** Full game card (search → game sheet), see docs/assets/store-mockups/iphone-5.jpg. */
export interface GameDetails {
  name: string;
  image: string | null;
  rating: number | null;
  playtimeHours: number | null;
  platforms: string[];
  genres: string[];
  released: string | null;
  about: string | null;
  source: "rawg" | "steam" | "wikipedia" | "catalog";
}

/** In-app search: users, games and platforms (iphone-4.jpg). */
export interface SearchResults {
  users: ProfileCard[];
  games: GameSearchResult[];
  platforms: Platform[];
}

/** AirShare: people who opened AirShare nearby at the same time. */
export interface AirShareResult {
  profiles: ProfileCard[];
}

export interface PublicConfig {
  telegramBotUsername: string | null;
  telegramAppShortName: string | null;
  /** Whether the website offers the Telegram Login Widget (the bot's domain is set in BotFather). */
  telegramLoginWidget: boolean;
  /** Whether importing a Steam library is available (STEAM_API_KEY is set). */
  steamImport: boolean;
  /** Whether importing Xbox games by gamertag is available (OPENXBL_API_KEY is set). */
  xboxImport?: boolean;
  vkAppId: number | null;
  /** Community that sends VK notifications (VKWebAppAllowMessagesFromGroup). */
  vkGroupId: number | null;
  publicUrl: string;
  supportEmail: string;
  privacyUrl: string;
  termsUrl: string;
  devAuth: boolean;
  /** Invite program: `vk` says whether it is shown inside the VK Mini App (REFERRALS_VK). */
  referrals?: { vk: boolean };
}

export interface LinkTokenResponse {
  token: string;
  expiresAt: string;
  telegramUrl: string | null;
  vkUrl: string | null;
}

// Security: account linking is confirmed explicitly (GET /api/link/preview, POST /api/link/confirm).
/** What the confirmation dialog shows before a link token is applied. */
export interface LinkPreview {
  /** The UniShare profile the token belongs to. */
  owner: { username: string; avatarUrl: string | null; providers: ("telegram" | "vk")[] };
  /** The sign-in method of the current session that would be attached to it. */
  provider: "telegram" | "vk" | null;
  /** Name of the current platform account (for "link @name to ..."). */
  identityName: string | null;
  canLink: boolean;
  /**
   * Why linking is refused: "same_account" (already linked), "provider_already_linked" (the profile has
   * another account of this platform), "profile_in_use" (this account already has its own profile and data),
   * "no_identity" (the session was not created through Telegram or VK).
   */
  reason: "same_account" | "provider_already_linked" | "profile_in_use" | "no_identity" | null;
  expiresAt: string;
}

export interface ApiErrorBody {
  error: string;
  code?: string;
}

/** Server → client realtime events delivered over /api/ws. */
/** A Steam account linked through Steam sign-in (OpenID); used only to import the game library. */
export interface SteamAccount {
  steamId: string;
  personaName: string | null;
  avatarUrl: string | null;
  profileUrl: string;
}

export type RealtimeEvent =
  | { type: "message"; message: ChatMessage }
  | { type: "chat"; chat: ChatSummary }
  | { type: "chat_removed"; chatId: string }
  | { type: "read"; chatId: string; readerId: string; readAt: string }
  | { type: "request"; request: LikeRequestItem }
  | { type: "match"; chatId: string; partner: ProfileCard }
  | { type: "presence"; uid: string; isOnline: boolean }
  | { type: "typing"; chatId: string; uid: string }
  /** The own profile changed on the server (e.g. Steam linked); the client reloads /api/me. */
  | { type: "profile_updated" }
  /** An invite of this account was confirmed. */
  | { type: "referral"; friend: ReferralFriend; confirmed: number; tier: InviteTierId | null; tierReached: boolean; boostUntil: string | null };

/** Client → server realtime events. */
export type RealtimeCommand =
  | { type: "typing"; chatId: string }
  | { type: "visibility"; visible: boolean }
  | { type: "ping" };
