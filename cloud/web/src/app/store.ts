import { create } from "zustand";
import {
  decodeDeepLink,
  parseAnyLink,
  type ChatMessage,
  type GameTag,
  type Platform,
  type ChatSummary,
  type DeepLink,
  type LikeRequestItem,
  type MyProfile,
  type ProfileCard,
  type PublicConfig,
  type RealtimeEvent,
  type AdminBug,
  type AdminReport,
  type LinkPreview,
} from "@unishare/shared";
import { ApiError, api, onUnauthorized, setToken } from "../lib/api";
import { realtime } from "../lib/realtime";
import { platform } from "../platform/platform";
import { invitesAvailable } from "../lib/invite";
import { detectLanguage, errorMessage, hasLanguagePreference, t, useI18n, type Language } from "../i18n/i18n";

export type Tab = "feed" | "chats" | "profile" | "search";

export type AdminView = { kind: "report"; report: AdminReport } | { kind: "bug"; bug: AdminBug } | { kind: "user"; uid: string };

export type Overlay =
  | { type: "profile"; uid: string; card?: ProfileCard; source?: "feed" }
  | { type: "chat"; chatId: string }
  | { type: "story"; index: number }
  | { type: "settings" }
  | { type: "edit" }
  | { type: "skills" }
  | { type: "airshare" }
  | { type: "game"; game: GameTag }
  | { type: "platform"; platform: Platform }
  | { type: "subscription"; name: string }
  | { type: "link" }
  | { type: "report"; uid: string; username: string }
  | { type: "rating"; chatId: string; uid: string; username: string }
  | { type: "transparency" }
  /** The admin panel; with `view`, one report, bug or user opened over it (so Back closes just that). */
  | { type: "admin"; view?: AdminView }
  | { type: "bug" }
  | { type: "steamImport" }
  /** A sheet of one platform card: its game picker, pasted list, copy from another platform or Xbox import (screens/LibrarySheets.tsx). */
  | { type: "library"; view: "games" | "paste" | "copy" | "xbox"; list: Platform | "wanted" }
  | { type: "avatar" }
  /** Invite program: the personal link, progress and invited friends (screens/InviteSheet.tsx). */
  | { type: "invite" }
  /** Terms, privacy policy or support page shown inside the app (screens/LegalSheet.tsx). */
  | { type: "legal"; doc: "terms" | "privacy" | "support" };

export type ThemeMode = "system" | "light" | "dark";

interface Toast {
  id: number;
  text: string;
  kind: "info" | "error" | "success";
}

type Phase = "booting" | "signed_out" | "signing_in" | "auth_error" | "ready";

/**
 * What a signed-out Telegram or VK launch shows in place of the website's sign-in page
 * (screens/PlatformGate.tsx): the rules to accept before an account exists, or the goodbye after
 * the account was deleted.
 */
export type Gate = "consent" | "goodbye";

/** A link token from an `l_<token>` deep link, waiting for the person to confirm or refuse it. */
export interface LinkOffer {
  token: string;
  preview: LinkPreview;
  busy: boolean;
}

/** Version of the terms a person accepted; a new value asks everyone again. */
const TERMS_VERSION = "2026-11";
const CONSENT_KEY = "consent";
/** Telegram and VK sign in again on every launch, so their session stays in memory; the website keeps it. */
const KEEP_SESSION = platform.kind === "web";

interface AppState {
  phase: Phase;
  authError: string | null;
  config: PublicConfig | null;
  profile: MyProfile | null;
  isNewUser: boolean;
  showGreeting: boolean;
  tab: Tab;
  /** Last non-search tab, shown as the collapsed tab bar while searching. */
  lastTab: Exclude<Tab, "search">;
  tabBarCollapsed: boolean;
  overlays: Overlay[];
  toasts: Toast[];
  themeMode: ThemeMode;
  systemScheme: "light" | "dark";
  online: boolean;
  chats: ChatSummary[];
  chatsLoaded: boolean;
  requests: LikeRequestItem[];
  messages: Record<string, ChatMessage[]>;
  typing: Record<string, number>;
  match: { chatId: string; partner: ProfileCard } | null;
  pendingLink: DeepLink | null;
  gate: Gate | null;
  linkOffer: LinkOffer | null;

  boot(): Promise<void>;
  signIn(): Promise<void>;
  /** The person accepted the terms on the consent screen: remember it and sign in. */
  acceptTerms(): Promise<void>;
  /** After DELETE /api/me: forget the session; inside Telegram and VK show the goodbye screen instead of signing in again. */
  accountDeleted(): void;
  /** Leaves the goodbye screen for the consent screen (a new profile needs a new agreement). */
  startOver(): void;
  /** Asks the server whose profile a link token belongs to and opens the confirmation dialog. */
  offerLink(token: string): Promise<void>;
  confirmLink(): Promise<void>;
  dismissLink(): void;
  /** A deep link that arrived while the app was already open. */
  receiveLink(link: DeepLink | null): void;
  signInDev(name: string): Promise<void>;
  signInTelegramWidget(payload: Record<string, unknown>): Promise<void>;
  completeSignIn(response: Awaited<ReturnType<typeof api.authTelegram>>): void;
  signOut(): Promise<void>;
  setProfile(profile: MyProfile): void;
  finishGreeting(): void;
  setTab(tab: Tab): void;
  push(overlay: Overlay): void;
  /** Swaps the top overlay (e.g. a profile for its chat) without adding a history entry. */
  replace(overlay: Overlay): void;
  pop(): void;
  /** Closes the top `count` overlays in one history step (e.g. a profile and the chat under it). */
  popOverlays(count: number): void;
  closeOverlay(): void;
  toast(text: string, kind?: Toast["kind"]): void;
  toastError(error: unknown): void;
  setThemeMode(mode: ThemeMode): void;
  setSystemScheme(scheme: "light" | "dark"): void;
  loadChats(): Promise<void>;
  loadRequests(): Promise<void>;
  setMessages(chatId: string, messages: ChatMessage[]): void;
  upsertMessage(message: ChatMessage): void;
  showMatch(chatId: string, partner: ProfileCard): void;
  dismissMatch(): void;
  openDeepLink(link: DeepLink): void;
}

const THEME_KEY = "unishare.theme";
function storedTheme(): ThemeMode {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

let toastId = 0;
let historyDepth = 0;
/** Overlays the next popstate closes: more than one after popOverlays(n). */
let pendingPops = 0;
/** Tags this page load's history entries; entries left from before a reload count as depth 0. */
const historyLoad = Math.random().toString(36).slice(2);
/** boot() can run again (retry, ban): platform listeners are attached once. */
let platformWired = false;
/** From an `l_<token>` deep link. Never sent with sign-in: it is offered in a dialog once the person is signed in to their own account. */
let pendingLinkToken: string | null = null;
let lastReauth = 0;

export const useApp = create<AppState>((set, get) => ({
  phase: "booting",
  authError: null,
  config: null,
  profile: null,
  isNewUser: false,
  showGreeting: false,
  tab: "feed",
  lastTab: "feed",
  tabBarCollapsed: false,
  overlays: [],
  toasts: [],
  themeMode: storedTheme(),
  // Known before boot on the web and inside VK (its first config arrives ahead of the bundle).
  systemScheme: platform.colorScheme() ?? "dark",
  online: true,
  chats: [],
  chatsLoaded: false,
  requests: [],
  messages: {},
  typing: {},
  match: null,
  pendingLink: null,
  gate: null,
  linkOffer: null,

  async boot() {
    await platform.init().catch(() => undefined);
    const scheme = platform.colorScheme();
    if (scheme) set({ systemScheme: scheme });
    if (!platformWired) {
      platformWired = true;
      platform.onColorSchemeChange((value) => set({ systemScheme: value }));
      platform.onDeepLink?.((payload) => get().receiveLink(decodeDeepLink(payload)));
    }
    // Until sign-in, the platform's language; the account's own language replaces it afterwards.
    if (!hasLanguagePreference()) useI18n.getState().setLanguage(detectLanguage(platform.languageCode()), false);

    const startLink = decodeDeepLink(platform.startParam());
    // An invite link opens nothing: its code travels with the sign-in request (lib/invite.ts).
    set({ pendingLink: startLink && startLink.kind !== "link" && startLink.kind !== "invite" ? startLink : null });
    if (startLink?.kind === "link") pendingLinkToken = startLink.token;

    // A session kept by the browser belongs to the website; a Telegram or VK launch never uses it.
    if (!KEEP_SESSION) setToken(null, false);

    onUnauthorized(() => {
      setToken(null, KEEP_SESSION);
      realtime.stop();
      set({ profile: null, tab: "feed", lastTab: "feed", tabBarCollapsed: false, overlays: [], linkOffer: null });
      if (KEEP_SESSION) {
        set({ phase: "signed_out" });
        return;
      }
      // Telegram and VK: the launch data usually still signs in (the session was ended elsewhere).
      // One try per minute, so a server that keeps answering 401 ends on the error screen.
      const now = Date.now();
      if (now - lastReauth < 60_000) {
        set({ phase: "auth_error", authError: t("auth.failed") });
        return;
      }
      lastReauth = now;
      void get().signIn();
    });

    const config = await api.config().catch(() => null);
    set({ config });

    // Telegram and VK: no account is created until the person has accepted the rules.
    if (platform.kind !== "web" && (await platform.recall(CONSENT_KEY).catch(() => null)) !== TERMS_VERSION) {
      set({ phase: "signed_out", gate: "consent" });
      return;
    }
    await get().signIn();
  },

  async signIn() {
    try {
      set({ phase: "signing_in", gate: null });
      const payload = await platform.signInPayload();
      if (payload.provider === "telegram" && payload.data) {
        get().completeSignIn(await api.authTelegram(payload.data));
        return;
      }
      if (payload.provider === "vk" && payload.data) {
        get().completeSignIn(await api.authVk(payload.data, payload.vkUser));
        return;
      }
      // Web: reuse the stored session.
      const profile = await api.me();
      set({ profile, phase: "ready" });
      afterSignIn(profile);
    } catch (error) {
      if (platform.kind === "web" && (error as ApiError).status === 401) {
        set({ phase: "signed_out" });
        return;
      }
      if (platform.kind === "web" && !(error instanceof ApiError && error.code === "network")) {
        set({ phase: "signed_out" });
        return;
      }
      set({ phase: "auth_error", authError: errorMessage(error) });
    }
  },

  async signInDev(name) {
    set({ phase: "signing_in" });
    try {
      get().completeSignIn(await api.authDev(name));
    } catch (error) {
      set({ phase: "signed_out" });
      get().toastError(error);
    }
  },

  async signInTelegramWidget(payload) {
    set({ phase: "signing_in" });
    try {
      get().completeSignIn(await api.authTelegramWidget(payload));
    } catch (error) {
      set({ phase: "signed_out" });
      get().toastError(error);
    }
  },

  async acceptTerms() {
    void platform.remember(CONSENT_KEY, TERMS_VERSION).catch(() => undefined);
    await get().signIn();
  },

  accountDeleted() {
    setToken(null, KEEP_SESSION);
    realtime.stop();
    pendingLinkToken = null;
    if (platform.kind === "web") {
      window.location.reload();
      return;
    }
    // A reload would sign in again from the launch data and create a fresh account at once.
    // The agreement is withdrawn too: the next launch starts from the consent screen.
    void platform.remember(CONSENT_KEY, "").catch(() => undefined);
    set({
      profile: null,
      phase: "signed_out",
      gate: "goodbye",
      chats: [],
      chatsLoaded: false,
      requests: [],
      messages: {},
      overlays: [],
      pendingLink: null,
      linkOffer: null,
      tab: "feed",
      lastTab: "feed",
      tabBarCollapsed: false,
    });
    syncBackButton();
  },

  startOver() {
    set({ gate: "consent" });
  },

  async offerLink(token) {
    pendingLinkToken = null;
    try {
      const preview = await api.linkPreview(token);
      set({ linkOffer: { token, preview, busy: false } });
    } catch (error) {
      get().toastError(error);
    }
  },

  async confirmLink() {
    const offer = get().linkOffer;
    if (!offer || offer.busy) return;
    set({ linkOffer: { ...offer, busy: true } });
    try {
      const response = await api.linkConfirm(offer.token);
      // The answer is a session for the profile the token belongs to; the empty account this
      // device was signed in to is gone together with its session.
      realtime.stop();
      set({ linkOffer: null, chats: [], chatsLoaded: false, requests: [], messages: {}, overlays: [] });
      get().completeSignIn(response);
    } catch (error) {
      // A refused confirm leaves the token valid; only an expired one closes the dialog.
      set({ linkOffer: (error as ApiError).code === "link_expired" ? null : { ...offer, busy: false } });
      get().toastError(error);
    }
  },

  dismissLink() {
    set({ linkOffer: null });
  },

  receiveLink(link) {
    if (!link || link.kind === "invite") return;
    const state = get();
    if (link.kind === "link") {
      if (state.phase === "ready") void state.offerLink(link.token);
      else pendingLinkToken = link.token;
      return;
    }
    if (state.phase === "ready" && state.profile?.onboardingComplete) state.openDeepLink(link);
    else set({ pendingLink: link });
  },

  completeSignIn(response) {
    setToken(response.token, KEEP_SESSION);
    // One language for the app, the stories and the bot's messages: the account's, unless this
    // device has a language chosen in Settings, which then becomes the account's too.
    const ui = useI18n.getState().language;
    if (!hasLanguagePreference() && response.profile.language) {
      useI18n.getState().setLanguage(response.profile.language as Language, false);
    } else if (response.profile.language !== ui) {
      void api
        .updateMe({ language: ui })
        .then((profile) => get().setProfile(profile))
        .catch(() => undefined);
    }
    set({
      profile: response.profile,
      isNewUser: response.isNewUser,
      phase: "ready",
      showGreeting: response.profile.onboardingComplete && !sessionStorageFlag("greeted"),
    });
    if (response.linked) get().toast(t("profile.link.done", response.linked === "vk" ? "ВКонтакте" : "Telegram"), "success");
    afterSignIn(response.profile);
  },

  async signOut() {
    await api.logout().catch(() => undefined);
    setToken(null, KEEP_SESSION);
    realtime.stop();
    set({
      profile: null,
      phase: "signed_out",
      // Inside Telegram and VK the next sign-in is the person's own tap, not an automatic one.
      gate: platform.kind === "web" ? null : "consent",
      authError: null,
      chats: [],
      requests: [],
      messages: {},
      overlays: [],
      tab: "feed",
      lastTab: "feed",
      tabBarCollapsed: false,
    });
    syncBackButton();
  },

  setProfile(profile) {
    const finishedOnboarding = profile.onboardingComplete && get().profile?.onboardingComplete === false;
    set({ profile });
    // Deep links opened before onboarding (e.g. a scanned QR) continue afterwards.
    const link = get().pendingLink;
    if (finishedOnboarding && link) {
      set({ pendingLink: null });
      setTimeout(() => get().openDeepLink(link), 1900);
    }
  },

  finishGreeting() {
    setSessionFlag("greeted");
    set({ showGreeting: false });
  },

  setTab(tab) {
    if (get().tab !== tab) platform.haptic("light");
    set({ tab, tabBarCollapsed: false, ...(tab === "search" ? {} : { lastTab: tab }) });
  },

  push(overlay) {
    set((state) => ({ overlays: [...state.overlays, overlay] }));
    historyDepth += 1;
    history.pushState({ unishareOverlay: historyDepth, unishareLoad: historyLoad }, "");
    syncBackButton();
  },

  replace(overlay) {
    if (!get().overlays.length) return get().push(overlay);
    // The history entry of the replaced overlay now belongs to the new one.
    set((state) => ({ overlays: [...state.overlays.slice(0, -1), overlay] }));
    syncBackButton();
  },

  pop() {
    // Close through history so the system back gesture stays in sync.
    if (historyDepth > 0) history.back();
    else get().closeOverlay();
  },

  popOverlays(count) {
    const steps = Math.min(count, get().overlays.length);
    if (steps <= 0) return;
    if (historyDepth >= steps) {
      pendingPops = steps;
      history.go(-steps);
    } else for (let index = 0; index < steps; index += 1) get().closeOverlay();
  },

  closeOverlay() {
    set((state) => ({ overlays: state.overlays.slice(0, -1) }));
    syncBackButton();
  },

  toast(text, kind = "info") {
    const id = ++toastId;
    set((state) => ({ toasts: [...state.toasts.slice(-2), { id, text, kind }] }));
    if (kind === "error") platform.haptic("error");
    if (kind === "success") platform.haptic("success");
    setTimeout(() => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })), 3200);
  },

  toastError(error) {
    get().toast(errorMessage(error), "error");
  },

  setThemeMode(mode) {
    try {
      if (mode === "system") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, mode);
    } catch {
      /* ignored */
    }
    set({ themeMode: mode });
  },

  setSystemScheme(scheme) {
    set({ systemScheme: scheme });
  },

  async loadChats() {
    try {
      const chats = await api.chats();
      set({ chats, chatsLoaded: true });
    } catch (error) {
      set({ chatsLoaded: true });
      if ((error as ApiError).status !== 401) console.warn(error);
    }
  },

  async loadRequests() {
    const requests = await api.requests().catch(() => get().requests);
    set({ requests });
  },

  setMessages(chatId, messages) {
    set((state) => ({ messages: { ...state.messages, [chatId]: messages } }));
  },

  upsertMessage(message) {
    set((state) => {
      const list = state.messages[message.chatId];
      if (!list) return {};
      const index = list.findIndex((item) => item.id === message.id);
      const next = index >= 0 ? list.map((item, i) => (i === index ? message : item)) : [...list, message];
      return { messages: { ...state.messages, [message.chatId]: next } };
    });
  },

  showMatch(chatId, partner) {
    // FeedView.swift shows a toast-style confirmation and moves on.
    platform.haptic("success");
    set({ match: { chatId, partner } });
    get().toast(`${t("feed.swipe.match")} · ${partner.username}`, "success");
    void get().loadChats();
  },

  dismissMatch() {
    set({ match: null });
  },

  openDeepLink(link) {
    const state = get();
    if (link.kind === "profile") {
      if (link.uid === state.profile?.uid) state.setTab("profile");
      else state.push({ type: "profile", uid: link.uid });
    } else if (link.kind === "chat") {
      state.setTab("chats");
      state.push({ type: "chat", chatId: link.chatId });
    } else if (link.kind === "screen") {
      if (link.screen === "nearby") state.push({ type: "airshare" });
      else if (link.screen === "admin") {
        // From the bot's admin notifications; ignored for everyone else.
        if (state.profile?.isAdmin) state.push({ type: "admin" });
      } else if (link.screen === "invite") {
        // From the bot's /invite and the "friend joined" notice.
        if (invitesAvailable(state.config)) state.push({ type: "invite" });
      } else state.setTab(link.screen);
    }
  },
}));

function sessionStorageFlag(key: string): boolean {
  try {
    return sessionStorage.getItem(`unishare.${key}`) === "1";
  } catch {
    return false;
  }
}

function setSessionFlag(key: string) {
  try {
    sessionStorage.setItem(`unishare.${key}`, "1");
  } catch {
    /* ignored */
  }
}

function syncBackButton() {
  const visible = useApp.getState().overlays.length > 0;
  platform.setBackButton(visible, () => useApp.getState().pop());
}

window.addEventListener("popstate", (event) => {
  // history.go(-n) arrives as one event, from popOverlays or from a jump in the
  // browser's back menu: close every overlay above the entry we landed on.
  let steps = pendingPops;
  pendingPops = 0;
  if (!steps) {
    const state = event.state as { unishareOverlay?: unknown; unishareLoad?: unknown } | null;
    const target = state?.unishareLoad === historyLoad && typeof state.unishareOverlay === "number" ? state.unishareOverlay : 0;
    steps = historyDepth > target ? historyDepth - target : 1;
  }
  for (let index = 0; index < steps; index += 1) {
    if (historyDepth > 0) historyDepth -= 1;
    if (useApp.getState().overlays.length) useApp.getState().closeOverlay();
  }
});

function afterSignIn(profile: MyProfile) {
  realtime.start();
  const state = useApp.getState();
  void state.loadChats();
  void state.loadRequests();
  if (profile.onboardingComplete && state.pendingLink) {
    const link = state.pendingLink;
    useApp.setState({ pendingLink: null });
    setTimeout(() => useApp.getState().openDeepLink(link), 50);
  }
  // An account-linking link is only ever offered: the dialog names the profile and waits for a tap.
  if (pendingLinkToken) void state.offerLink(pendingLinkToken);
}

/** Opens any scanned/pasted UniShare link; returns false if it is not one. */
export function openAnyLink(input: string): boolean {
  const link = parseAnyLink(input);
  if (!link) return false;
  useApp.getState().openDeepLink(link);
  return true;
}

// ── Realtime → store ────────────────────────────────────────────────────────

function handleEvent(event: RealtimeEvent) {
  const state = useApp.getState();
  const me = state.profile?.uid;
  switch (event.type) {
    case "message": {
      state.upsertMessage(event.message);
      if (event.message.senderId !== me) {
        useApp.setState((s) => {
          const typing = { ...s.typing };
          delete typing[event.message.chatId];
          return { typing };
        });
      }
      break;
    }
    case "chat": {
      useApp.setState((s) => ({
        chats: [event.chat, ...s.chats.filter((chat) => chat.id !== event.chat.id)].sort(
          (a, b) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt),
        ),
      }));
      break;
    }
    case "chat_removed":
      useApp.setState((s) => ({ chats: s.chats.filter((chat) => chat.id !== event.chatId) }));
      break;
    case "read":
      useApp.setState((s) => {
        const list = s.messages[event.chatId];
        if (!list) return {};
        return {
          messages: {
            ...s.messages,
            [event.chatId]: list.map((message) => (message.senderId === me && !message.readAt ? { ...message, readAt: event.readAt } : message)),
          },
        };
      });
      break;
    case "request":
      useApp.setState((s) => ({ requests: [event.request, ...s.requests.filter((r) => r.id !== event.request.id)] }));
      platform.haptic("light");
      break;
    case "match":
      useApp.setState((s) => ({ requests: s.requests.filter((r) => r.from.uid !== event.partner.uid) }));
      state.showMatch(event.chatId, event.partner);
      break;
    case "typing":
      useApp.setState((s) => ({ typing: { ...s.typing, [event.chatId]: Date.now() } }));
      setTimeout(() => {
        useApp.setState((s) => {
          if (Date.now() - (s.typing[event.chatId] ?? 0) < 3500) return {};
          const typing = { ...s.typing };
          delete typing[event.chatId];
          return { typing };
        });
      }, 4000);
      break;
    case "profile_updated":
      void api.me().then((profile) => useApp.getState().setProfile(profile)).catch(() => undefined);
      break;
    case "referral": {
      // A friend's invite was confirmed: say so, refresh the own tier and boost, and let an open Invite sheet reload.
      // Where the program is not shown (VK without REFERRALS_VK), only the profile is refreshed.
      if (!invitesAvailable(state.config)) {
        void api.me().then((profile) => useApp.getState().setProfile(profile)).catch(() => undefined);
        break;
      }
      platform.haptic("success");
      state.toast(
        event.tierReached && event.tier ? t("invite.toast.tier", event.friend.username, t(`invite.tier.${event.tier}`)) : t("invite.toast.joined", event.friend.username),
        "success",
      );
      void api.me().then((profile) => useApp.getState().setProfile(profile)).catch(() => undefined);
      window.dispatchEvent(new CustomEvent("unishare:referral"));
      break;
    }
    case "presence":
      break;
  }
}

realtime.subscribe(handleEvent);
// A ban closes the socket: signing in again shows the "account suspended" screen.
realtime.onDisabled(() => void useApp.getState().boot());
realtime.onStatus((connected) => {
  useApp.setState({ online: connected });
  // Catch up on anything missed while disconnected.
  if (connected && useApp.getState().phase === "ready") {
    void useApp.getState().loadChats();
    void useApp.getState().loadRequests();
  }
});

// Polling fallback when the WebSocket cannot connect (strict proxies).
setInterval(() => {
  const state = useApp.getState();
  if (state.phase === "ready" && !realtime.connected && document.visibilityState === "visible") {
    void state.loadChats();
    void state.loadRequests();
  }
}, 20_000);

export function useUnreadCount(): number {
  return useApp((state) => state.chats.reduce((sum, chat) => sum + chat.unread, 0) + state.requests.length);
}

export function resolvedTheme(state: Pick<AppState, "themeMode" | "systemScheme">): "light" | "dark" {
  return state.themeMode === "system" ? state.systemScheme : state.themeMode;
}


/** iOS 26-style tab bar minimisation: collapse while scrolling down, expand on scroll up. */
export function collapseOnScroll() {
  let last = 0;
  return (event: { currentTarget: HTMLElement }) => {
    const top = event.currentTarget.scrollTop;
    const delta = top - last;
    last = top;
    const collapsed = useApp.getState().tabBarCollapsed;
    if (top < 40 && collapsed) useApp.setState({ tabBarCollapsed: false });
    else if (delta > 6 && top > 80 && !collapsed) useApp.setState({ tabBarCollapsed: true });
    else if (delta < -6 && collapsed) useApp.setState({ tabBarCollapsed: false });
  };
}
