import type {
  AdminActionEntry,
  AdminBug,
  AdminOverview,
  AdminPage,
  AdminReport,
  AdminUserDetail,
  AdminUserRow,
  AuthResponse,
  BanState,
  BugReportInput,
  BugState,
  ReportActionInput,
  ChatDetails,
  ChatMessage,
  ChatSummary,
  AirShareResult,
  DiscoveryKind,
  GameDetails,
  GameSearchResult,
  LikeRequestItem,
  LinkTokenResponse,
  MyProfile,
  ProfileCard,
  ProfileUpdate,
  PublicConfig,
  ReferralSummary,
  Review,
  SearchResults,
  Story,
  SwipeResult,
} from "@unishare/shared";
import { storiesForVk } from "@unishare/shared";

import { platform } from "../platform/platform";
import { forgetInviteRef, inviteRef } from "./invite";

const TOKEN_KEY = "unishare.token";
/** Optional separate API origin (native shells); empty = same origin. */
const API_BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? "";

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

let token: string | null = null;
try {
  token = localStorage.getItem(TOKEN_KEY);
} catch {
  token = null;
}

export function getToken(): string | null {
  return token;
}

/** `persist: false` keeps the session in memory only: Telegram and VK sign in again on every launch (VK round). */
export function setToken(value: string | null, persist = true): void {
  token = value;
  if (!persist) return;
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage can be unavailable in some webviews */
  }
}

export function apiUrl(path: string): string {
  return path.startsWith("http") ? path : `${API_BASE}${path}`;
}

/** Media URLs from the API are relative; resolve them for <img>. */
export function mediaUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  return path.startsWith("/") ? apiUrl(path) : path;
}

let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler;
}

/** `keepalive` lets the request finish while the page is being closed or hidden. */
async function request<T>(method: string, path: string, body?: unknown, raw?: Blob, keepalive?: boolean): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (raw) {
    headers["Content-Type"] = raw.type || "image/jpeg";
    payload = raw;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(path), { method, headers, body: payload, keepalive });
  } catch {
    throw new ApiError(0, "network", "network");
  }
  const text = await response.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    if (response.status === 401 && token && !path.startsWith("/api/auth/")) unauthorizedHandler?.();
    throw new ApiError(response.status, data?.error ?? response.statusText, data?.code);
  }
  return data as T;
}

// VK round. Inside the VK client nothing may lead to the versions of the app outside VK (rule
// 4.1.8): the "one account everywhere" story and other stories that send people to Telegram are
// left out, and a matched partner's "Message on Telegram" button is not offered there.
const insideVk = platform.kind === "vk";
function storiesForHost(stories: Story[]): Story[] {
  return insideVk ? storiesForVk(stories) : stories;
}
function chatForHost(chat: ChatDetails): ChatDetails {
  return insideVk && chat.contacts ? { ...chat, contacts: chat.contacts.filter((contact) => contact.provider !== "telegram") } : chat;
}

/** A stored invite code is used up by the sign-in it was sent with. */
async function signedIn(response: Promise<AuthResponse>): Promise<AuthResponse> {
  const result = await response;
  forgetInviteRef();
  return result;
}

export const api = {
  config: () => request<PublicConfig>("GET", "/api/config"),

  // Every sign-in carries the invite code this launch arrived with, if any (`ref`, lib/invite.ts).
  authTelegram: (initData: string, linkToken?: string | null) =>
    signedIn(request<AuthResponse>("POST", "/api/auth/telegram", { initData, linkToken, ref: inviteRef() })),
  authTelegramWidget: (payload: Record<string, unknown>, linkToken?: string | null) =>
    signedIn(request<AuthResponse>("POST", "/api/auth/telegram-widget", { payload, linkToken, ref: inviteRef() })),
  authVk: (launchParams: string, user?: unknown, linkToken?: string | null) =>
    signedIn(request<AuthResponse>("POST", "/api/auth/vk", { launchParams, user, linkToken, ref: inviteRef() })),
  authDev: (name: string, linkToken?: string | null) =>
    signedIn(request<AuthResponse>("POST", "/api/auth/dev", { name, linkToken, ref: inviteRef() })),
  referrals: () => request<ReferralSummary>("GET", "/api/me/referrals"),
  logout: () => request<{ ok: true }>("POST", "/api/auth/logout"),

  me: () => request<MyProfile>("GET", "/api/me"),
  updateMe: (update: ProfileUpdate) => request<MyProfile>("PATCH", "/api/me", update),
  usernameAvailable: (username: string) =>
    request<{ available: boolean }>("GET", `/api/me/username-available?username=${encodeURIComponent(username)}`),
  uploadAvatar: (image: Blob) => request<{ avatarUrl: string }>("POST", "/api/me/avatar", undefined, image),
  // Avatar picker (AvatarPickerSheet): an original UniShare preset ("preset:<id>") or game art.
  pickAvatar: (avatarUrl: string) => request<{ avatarUrl: string }>("POST", "/api/me/avatar/pick", { avatarUrl }),
  deleteAccount:() => request<{ ok: true }>("DELETE", "/api/me"),
  linkToken: () => request<LinkTokenResponse>("POST", "/api/me/link-token"),
  unlink: (provider: "telegram" | "vk") => request<MyProfile>("DELETE", `/api/me/identities/${provider}`),
  // Security: a link token is applied only after the person confirms it (the dialog shows linkPreview first).
  linkPreview: (linkToken: string) =>
    request<import("@unishare/shared").LinkPreview>("GET", `/api/link/preview?token=${encodeURIComponent(linkToken)}`),
  linkConfirm: (linkToken: string) => request<AuthResponse>("POST", "/api/link/confirm", { token: linkToken }),
  /** Signs out every other device; `everywhere` also ends the current session. */
  logoutAll: (everywhere = false) => request<{ ok: true; revoked: number }>("POST", "/api/auth/logout-all", { everywhere }),
  setNotifications: (provider: "telegram" | "vk", allowed: boolean) =>
    request<MyProfile>("POST", "/api/me/notifications", { provider, allowed }),
  prepareTelegramShare: () => request<{ preparedMessageId: string | null }>("POST", "/api/me/share/telegram"),

  feed: (kind: DiscoveryKind, limit = 12, exclude: string[] = []) =>
    request<ProfileCard[]>("GET", `/api/feed?kind=${kind}&limit=${limit}&exclude=${exclude.join(",")}`),
  swipe: (targetId: string, kind: DiscoveryKind, decision: "like" | "dislike") =>
    request<SwipeResult>("POST", "/api/feed/swipe", { targetId, kind, decision }),
  undo: (targetId: string, kind: DiscoveryKind) => request<{ restored: boolean }>("POST", "/api/feed/undo", { targetId, kind }),
  user: (uid: string) => request<{ profile: ProfileCard; likedKinds: DiscoveryKind[] }>("GET", `/api/users/${uid}`),
  reviews: (uid: string) => request<Review[]>("GET", `/api/users/${uid}/reviews`),

  requests: () => request<LikeRequestItem[]>("GET", "/api/requests"),
  acceptRequest: (id: string) => request<{ chatId: string }>("POST", `/api/requests/${id}/accept`),
  declineRequest: (id: string) => request<{ ok: true }>("DELETE", `/api/requests/${id}`),

  chats: () => request<ChatSummary[]>("GET", "/api/chats"),
  chat: (id: string) => request<ChatDetails>("GET", `/api/chats/${id}`).then(chatForHost),
  messages: (id: string, before?: string) =>
    request<ChatMessage[]>("GET", `/api/chats/${id}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  sendMessage: (chatId: string, message: { id: string; text?: string; imageUrl?: string }) =>
    request<ChatMessage>("POST", `/api/chats/${chatId}/messages`, message),
  uploadChatImage: (chatId: string, image: Blob) => request<{ imageUrl: string }>("POST", `/api/chats/${chatId}/images`, undefined, image),
  markRead: (chatId: string) => request<{ ok: true }>("POST", `/api/chats/${chatId}/read`),
  hideChat: (chatId: string) => request<{ ok: true }>("DELETE", `/api/chats/${chatId}`),

  report: (subjectId: string, reason: string, details: string) =>
    request<{ ok: true }>("POST", "/api/reports", { subjectId, reason, details }),
  block: (userId: string) => request<{ ok: true }>("POST", "/api/blocks", { userId }),
  review: (toUid: string, chatId: string, rating: number, text: string) =>
    request<{ ok: true }>("POST", "/api/reviews", { toUid, chatId, rating, text }),

  stories: () => request<Story[]>("GET", "/api/stories").then(storiesForHost),
  viewStory: (id: string) => request<{ ok: true }>("POST", `/api/stories/${id}/view`),
  searchGames: (query: string) => request<GameSearchResult[]>("GET", `/api/games/search?q=${encodeURIComponent(query)}`),
  popularGames: () => request<GameSearchResult[]>("GET", "/api/games/popular"),
  gameDetails: (game: { name: string; steamAppId?: number | null; rawgId?: number | null }) => {
    const params = new URLSearchParams({ name: game.name });
    if (game.steamAppId) params.set("steamAppId", String(game.steamAppId));
    if (game.rawgId) params.set("rawgId", String(game.rawgId));
    return request<GameDetails>("GET", `/api/games/details?${params}`);
  },
  search: (query: string, platform?: string | null) => {
    const params = new URLSearchParams({ q: query });
    if (platform) params.set("platform", platform);
    return request<SearchResults>("GET", `/api/search?${params}`);
  },
  /** Everyone who has the game in their profile (not capped like the general search). */
  gamePlayers: (name: string) => request<ProfileCard[]>("GET", `/api/players?game=${encodeURIComponent(name)}`),
  /** `locating`: the location request is still pending, so the server matches nobody yet. */
  airsharePing: (location: { lat: number; lng: number; accuracy?: number } | null, locating = false) =>
    request<AirShareResult>("POST", "/api/airshare/ping", location ?? (locating ? { locating: true } : {})),
  // keepalive: sent when AirShare closes, often together with the page being hidden.
  airshareLeave: () => request<{ ok: true }>("DELETE", "/api/airshare", undefined, undefined, true),

  // Steam library import (SteamImportSheet): sign in through Steam, or a public profile link.
  steamConnect: () => request<import("@unishare/shared").SteamConnectResponse>("POST", "/api/steam/connect"),
  steamLibrary: () => request<import("@unishare/shared").SteamLibrary>("GET", "/api/steam/library"),
  steamResolve: (profile: string) => request<import("@unishare/shared").SteamLibrary>("POST", "/api/steam/resolve", { profile }),
  steamUnlink: () => request<MyProfile>("DELETE", "/api/steam"),

  // Per-platform libraries
  setPlatformAccount: (platform: string, handle: string) => request<MyProfile>("PUT", `/api/me/platform-accounts/${encodeURIComponent(platform)}`, { handle }),
  removePlatformAccount: (platform: string) => request<MyProfile>("DELETE", `/api/me/platform-accounts/${encodeURIComponent(platform)}`),
  platformPopular: (platform: string) => request<GameSearchResult[]>("GET", `/api/platforms/${encodeURIComponent(platform)}/popular`),
  platformSearch: (platform: string, query: string) =>
    request<GameSearchResult[]>("GET", `/api/platforms/${encodeURIComponent(platform)}/search?q=${encodeURIComponent(query)}`),
  matchGames: (names: string[], platform?: string | null) =>
    request<import("@unishare/shared").BulkMatchResponse>("POST", "/api/games/match", { names, platform: platform ?? undefined }),
  xboxResolve: (gamertag: string) => request<import("@unishare/shared").XboxLibrary>("POST", "/api/libraries/xbox/resolve", { gamertag }),

  // Bug reports (everyone) and the admin panel (users.is_admin only).
  reportBug: (input: BugReportInput) => request<{ ok: true; id: string }>("POST", "/api/bugs", input),
  admin: {
    overview: () => request<AdminOverview>("GET", "/api/admin/overview"),
    reports: (state: string, offset = 0) => request<AdminPage<AdminReport>>("GET", `/api/admin/reports?state=${state}&offset=${offset}`),
    report: (id: string) => request<AdminReport>("GET", `/api/admin/reports/${id}`),
    moderateReport: (id: string, input: ReportActionInput) => request<AdminReport>("POST", `/api/admin/reports/${id}`, input),
    bugs: (state: string, offset = 0) => request<AdminPage<AdminBug>>("GET", `/api/admin/bugs?state=${state}&offset=${offset}`),
    bug: (id: string) => request<AdminBug>("GET", `/api/admin/bugs/${id}`),
    setBugState: (id: string, state: BugState, note?: string) => request<AdminBug>("POST", `/api/admin/bugs/${id}`, { state, note }),
    users: (query: string, filter = "all", offset = 0) =>
      request<AdminPage<AdminUserRow>>("GET", `/api/admin/users?${new URLSearchParams({ q: query, filter, offset: String(offset) })}`),
    user: (uid: string) => request<AdminUserDetail>("GET", `/api/admin/users/${uid}`),
    ban: (uid: string, state: BanState, reason: string) => request<AdminUserDetail>("POST", `/api/admin/users/${uid}/ban`, { state, reason }),
    unban: (uid: string) => request<AdminUserDetail>("POST", `/api/admin/users/${uid}/unban`),
    setAdmin: (uid: string, isAdmin: boolean) => request<AdminUserDetail>("POST", `/api/admin/users/${uid}/admin`, { isAdmin }),
    actions: (offset = 0) => request<AdminPage<AdminActionEntry>>("GET", `/api/admin/actions?offset=${offset}`),
  },
};

/** Downscales an image to JPEG before upload (fast on mobile networks). */
export async function compressImage(file: Blob, maxSide = 1280, quality = 0.85): Promise<Blob> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return file;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? file), "image/jpeg", quality));
}
