// One API over Telegram Mini Apps, VK Mini Apps and the plain web (PWA).
// Screens never talk to Telegram/VK directly, so the same UI runs everywhere
// and a future native shell (Capacitor) only needs another adapter here.
import type { ClientPlatform } from "@unishare/shared";
import { isVkLaunch, vkBoot, type VkConfig } from "./vk-boot";

export type Haptic = "light" | "medium" | "heavy" | "selection" | "success" | "error" | "warning";
export type ColorScheme = "light" | "dark";

export interface SignInPayload {
  provider: "telegram" | "vk" | "web";
  /** Telegram initData or VK launch query string. */
  data?: string;
  vkUser?: { firstName?: string; lastName?: string; photoUrl?: string };
}

export interface GeoPoint {
  lat: number;
  lng: number;
  accuracy?: number;
}

/** navigator.geolocation; null when denied or unavailable. The API's own `timeout` starts only
 *  after permission is granted, so a slow answer to the browser prompt still counts; the long
 *  timer is only a safety net for engines that never call back. */
function browserLocation(timeout = 8000): Promise<GeoPoint | null> {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) return resolve(null);
    const timer = setTimeout(() => resolve(null), 60_000);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        clearTimeout(timer);
        resolve({ lat: position.coords.latitude, lng: position.coords.longitude, accuracy: position.coords.accuracy });
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
      { enableHighAccuracy: true, timeout, maximumAge: 30_000 },
    );
  });
}

export interface PlatformAdapter {
  kind: ClientPlatform;
  /** Raw OS hint (ios, android, tdesktop, mobile_web, ...). */
  os: string;
  init(): Promise<void>;
  signInPayload(): Promise<SignInPayload>;
  startParam(): string | null;
  languageCode(): string | null;
  colorScheme(): ColorScheme | null;
  onColorSchemeChange(listener: (scheme: ColorScheme) => void): void;
  applyColors(background: string, header: string): void;
  haptic(type: Haptic): void;
  setBackButton(visible: boolean, onClick: () => void): void;
  openLink(url: string): void;
  scanQr?(prompt: string): Promise<string | null>;
  share(params: { url: string; text: string; preparedMessageId?: string | null }): Promise<boolean>;
  requestNotifications?(vkGroupId?: number | null): Promise<boolean>;
  addToHomeScreen?(): Promise<boolean>;
  canAddToHomeScreen(): boolean;
  setClosingConfirmation(enabled: boolean): void;
  /** Device location for AirShare (null when unavailable or denied). */
  getLocation(): Promise<GeoPoint | null>;
  /**
   * Small flags that should follow the person, not the device (accepted terms): VK storage,
   * Telegram cloud storage, the browser's storage on the web. Empty string and null both mean "not set".
   */
  recall(key: string): Promise<string | null>;
  remember(key: string, value: string): Promise<void>;
  /** A link to the app opened while it is already running (VK brings back a cached app and sends only the new fragment). */
  onDeepLink?(listener: (payload: string) => void): void;
}

function localFlag(key: string): string | null {
  try {
    return localStorage.getItem(`unishare.${key}`) || null;
  } catch {
    return null;
  }
}

function setLocalFlag(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(`unishare.${key}`, value);
    else localStorage.removeItem(`unishare.${key}`);
  } catch {
    /* storage can be unavailable in some webviews */
  }
}

/** A dark page gets light status bar icons and the other way round. */
function isDarkColor(hex: string): boolean {
  const value = hex.replace("#", "");
  return (parseInt(value.slice(0, 2), 16) * 299 + parseInt(value.slice(2, 4), 16) * 587 + parseInt(value.slice(4, 6), 16) * 114) / 1000 < 128;
}

// ── Telegram ────────────────────────────────────────────────────────────────

interface TelegramWebApp {
  initData: string;
  initDataUnsafe: { start_param?: string; user?: { language_code?: string } };
  platform: string;
  version: string;
  colorScheme: ColorScheme;
  isVersionAtLeast(version: string): boolean;
  ready(): void;
  expand(): void;
  requestFullscreen?(): void;
  disableVerticalSwipes?(): void;
  enableClosingConfirmation(): void;
  disableClosingConfirmation(): void;
  setHeaderColor(color: string): void;
  setBackgroundColor(color: string): void;
  setBottomBarColor?(color: string): void;
  onEvent(event: string, handler: (...args: unknown[]) => void): void;
  openLink(url: string, options?: { try_instant_view?: boolean }): void;
  openTelegramLink(url: string): void;
  showScanQrPopup(params: { text?: string }, callback?: (text: string) => boolean | void): void;
  closeScanQrPopup(): void;
  requestWriteAccess?(callback?: (allowed: boolean) => void): void;
  shareMessage?(id: string, callback?: (sent: boolean) => void): void;
  addToHomeScreen?(): void;
  safeAreaInset?: { top: number; bottom: number; left: number; right: number };
  contentSafeAreaInset?: { top: number; bottom: number; left: number; right: number };
  isFullscreen?: boolean;
  CloudStorage?: {
    getItem(key: string, callback: (error: string | null, value?: string) => void): void;
    setItem(key: string, value: string, callback?: (error: string | null) => void): void;
    removeItem(key: string, callback?: (error: string | null) => void): void;
  };
  LocationManager?: {
    isInited: boolean;
    isLocationAvailable: boolean;
    isAccessGranted?: boolean;
    init(callback?: () => void): void;
    getLocation(callback: (data: { latitude: number; longitude: number; horizontal_accuracy?: number | null } | null) => void): void;
  };
  BackButton: { show(): void; hide(): void; onClick(cb: () => void): void; offClick(cb: () => void): void };
  HapticFeedback: {
    impactOccurred(style: "light" | "medium" | "heavy" | "rigid" | "soft"): void;
    notificationOccurred(type: "error" | "success" | "warning"): void;
    selectionChanged(): void;
  };
}

declare global {
  interface Window {
    Telegram?: { WebApp: TelegramWebApp };
    TelegramWebviewProxy?: unknown;
  }
}

/**
 * A Telegram launch needs a Telegram container, not just a #tgWebAppData hash: anyone can put signed
 * init data of their own account into a link, and a browser that followed it would be signed in to
 * that account in place of its own (login fixation). Native clients inject TelegramWebviewProxy (old
 * Windows clients window.external.notify); Telegram Web opens the Mini App in an iframe, and the
 * server's frame-ancestors policy lets only Telegram and VK frame the app.
 */
function isTelegramLaunch(): boolean {
  if (window.TelegramWebviewProxy) return true;
  const external = window.external as { notify?: unknown } | undefined;
  if (external && typeof external.notify === "function") return true;
  if (!/tgWebApp(Data|Platform|Version)/.test(window.location.hash)) return false;
  let framed = false;
  try {
    framed = window.parent != null && window.parent !== window;
  } catch {
    framed = true;
  }
  if (!framed) return false;
  // Chromium and Safari name the embedding page; Firefox does not and relies on frame-ancestors alone.
  const parentOrigin = window.location.ancestorOrigins?.[0];
  return !parentOrigin || /^https:\/\/([a-z0-9-]+\.)*telegram\.org$/.test(parentOrigin);
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

/** Raw Mini App protocol (core.telegram.org/api/web-events) for when the SDK script is unavailable. */
function postTelegramEvent(eventType: string, eventData: unknown = ""): void {
  const data = JSON.stringify(eventData);
  const proxy = window.TelegramWebviewProxy as { postEvent?: (type: string, data: string) => void } | undefined;
  if (proxy?.postEvent) proxy.postEvent(eventType, data);
  else window.parent?.postMessage(JSON.stringify({ eventType, eventData }), "*");
}

/** Minimal WebApp object built from the launch hash: enough to sign in and run. */
function telegramShim(): TelegramWebApp {
  const hash = new URLSearchParams(window.location.hash.slice(1));
  const initData = hash.get("tgWebAppData") ?? "";
  const initParams = new URLSearchParams(initData);
  let user: { language_code?: string } | undefined;
  try {
    user = JSON.parse(initParams.get("user") ?? "null") ?? undefined;
  } catch {
    user = undefined;
  }
  let theme: { bg_color?: string } = {};
  try {
    theme = JSON.parse(hash.get("tgWebAppThemeParams") ?? "{}");
  } catch {
    theme = {};
  }
  const bg = theme.bg_color?.replace("#", "") ?? "000000";
  const dark = (parseInt(bg.slice(0, 2), 16) * 299 + parseInt(bg.slice(2, 4), 16) * 587 + parseInt(bg.slice(4, 6), 16) * 114) / 1000 < 128;
  const noop = () => undefined;
  return {
    initData,
    initDataUnsafe: { start_param: initParams.get("start_param") ?? undefined, user },
    platform: hash.get("tgWebAppPlatform") ?? "unknown",
    version: "6.0",
    colorScheme: dark ? "dark" : "light",
    isVersionAtLeast: () => false,
    ready: () => postTelegramEvent("web_app_ready"),
    expand: () => postTelegramEvent("web_app_expand"),
    enableClosingConfirmation: noop,
    disableClosingConfirmation: noop,
    setHeaderColor: noop,
    setBackgroundColor: noop,
    onEvent: noop,
    openLink: (url) => window.open(url, "_blank"),
    openTelegramLink: (url) => postTelegramEvent("web_app_open_tg_link", { path_full: url.replace(/^https:\/\/t\.me/, "") }),
    showScanQrPopup: noop,
    closeScanQrPopup: noop,
    BackButton: { show: noop, hide: noop, onClick: noop, offClick: noop },
    HapticFeedback: { impactOccurred: noop, notificationOccurred: noop, selectionChanged: noop },
  };
}

function telegramAdapter(): PlatformAdapter & { start(): Promise<void> } {
  let tg: TelegramWebApp;
  let backHandler: (() => void) | null = null;
  let started: Promise<void> | null = null;
  const startFromHash = new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppStartParam");

  const updateInsets = () => {
    const root = document.documentElement.style;
    root.setProperty("--tg-safe-top", `${tg.safeAreaInset?.top ?? 0}px`);
    root.setProperty("--tg-safe-bottom", `${tg.safeAreaInset?.bottom ?? 0}px`);
    root.setProperty("--tg-content-top", `${tg.contentSafeAreaInset?.top ?? 0}px`);
  };

  return {
    kind: "telegram",
    os: "",
    // Runs once: boot() is called again after an auth error, and the event handlers must not pile up.
    init() {
      started ??= this.start();
      return started;
    },
    async start() {
      if (!window.Telegram?.WebApp) {
        await Promise.race([
          loadScript("https://telegram.org/js/telegram-web-app.js?59"),
          new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 6000)),
        ]).catch(() => undefined);
      }
      tg = window.Telegram?.WebApp ?? telegramShim();
      this.os = tg.platform;
      tg.ready();
      tg.expand();
      if (tg.isVersionAtLeast("7.7")) tg.disableVerticalSwipes?.();
      // Full-screen, app-like experience on phones (Bot API 8.0+).
      if (tg.isVersionAtLeast("8.0") && (tg.platform === "ios" || tg.platform === "android")) {
        try {
          tg.requestFullscreen?.();
        } catch {
          /* older clients */
        }
      }
      updateInsets();
      tg.onEvent("safeAreaChanged", updateInsets);
      tg.onEvent("contentSafeAreaChanged", updateInsets);
      tg.onEvent("fullscreenChanged", updateInsets);
      tg.onEvent("viewportChanged", updateInsets);
      // Bot API 8.0: the Mini App was minimized or brought back.
      tg.onEvent("deactivated", () => window.dispatchEvent(new CustomEvent("unishare:visibility", { detail: false })));
      tg.onEvent("activated", () => window.dispatchEvent(new CustomEvent("unishare:visibility", { detail: true })));
    },
    async signInPayload() {
      return { provider: "telegram", data: tg.initData };
    },
    startParam() {
      // Bot inline buttons (web_app) open the URL as is: their deep link is the ?startapp= query.
      return tg?.initDataUnsafe.start_param ?? startFromHash ?? new URLSearchParams(window.location.search).get("startapp");
    },
    languageCode() {
      return tg?.initDataUnsafe.user?.language_code ?? null;
    },
    colorScheme() {
      return tg?.colorScheme ?? null;
    },
    onColorSchemeChange(listener) {
      tg.onEvent("themeChanged", () => listener(tg.colorScheme));
    },
    applyColors(background, header) {
      try {
        tg.setBackgroundColor(background);
        tg.setHeaderColor(header);
        if (tg.isVersionAtLeast("7.10")) tg.setBottomBarColor?.(background);
      } catch {
        /* unsupported colors on old clients */
      }
    },
    haptic(type) {
      const h = tg?.HapticFeedback;
      if (!h || !tg.isVersionAtLeast("6.1")) return;
      if (type === "selection") h.selectionChanged();
      else if (type === "success" || type === "error" || type === "warning") h.notificationOccurred(type);
      else h.impactOccurred(type);
    },
    setBackButton(visible, onClick) {
      if (!tg.isVersionAtLeast("6.1")) return;
      if (backHandler) tg.BackButton.offClick(backHandler);
      backHandler = null;
      if (visible) {
        backHandler = onClick;
        tg.BackButton.onClick(onClick);
        tg.BackButton.show();
      } else {
        tg.BackButton.hide();
      }
    },
    openLink(url) {
      if (/^https:\/\/t\.me\//.test(url)) tg.openTelegramLink(url);
      else tg.openLink(url);
    },
    scanQr(prompt) {
      if (!tg.isVersionAtLeast("6.4")) return Promise.resolve(null);
      return new Promise((resolve) => {
        let done = false;
        tg.showScanQrPopup({ text: prompt }, (text) => {
          if (done) return true;
          done = true;
          resolve(text);
          return true;
        });
        tg.onEvent("scanQrPopupClosed", () => {
          if (!done) {
            done = true;
            resolve(null);
          }
        });
      });
    },
    async share({ url, text, preparedMessageId }) {
      if (preparedMessageId && tg.shareMessage && tg.isVersionAtLeast("8.0")) {
        return new Promise((resolve) => tg.shareMessage!(preparedMessageId, (sent) => resolve(sent)));
      }
      tg.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`);
      return true;
    },
    requestNotifications() {
      return new Promise((resolve) => {
        if (!tg.requestWriteAccess || !tg.isVersionAtLeast("6.9")) return resolve(false);
        tg.requestWriteAccess((allowed) => resolve(allowed));
      });
    },
    async addToHomeScreen() {
      if (!tg.addToHomeScreen || !tg.isVersionAtLeast("8.0")) return false;
      tg.addToHomeScreen();
      return true;
    },
    canAddToHomeScreen() {
      return Boolean(tg?.addToHomeScreen && tg.isVersionAtLeast("8.0") && (tg.platform === "ios" || tg.platform === "android"));
    },
    setClosingConfirmation(enabled) {
      if (!tg?.isVersionAtLeast("6.2")) return;
      if (enabled) tg.enableClosingConfirmation();
      else tg.disableClosingConfirmation();
    },
    async getLocation() {
      const manager = tg?.LocationManager;
      if (!manager || !tg.isVersionAtLeast("8.0")) return browserLocation();
      // Telegram's answer is final: after "Deny" (or with location unavailable) the browser
      // must not ask a second time.
      return new Promise<GeoPoint | null>((resolve) => {
        let settled = false;
        const finish = (point: GeoPoint | null) => {
          settled = true;
          clearTimeout(timer);
          resolve(point);
        };
        let timer = setTimeout(() => finish(null), 10_000);
        const read = () => {
          if (settled) return;
          clearTimeout(timer);
          if (!manager.isLocationAvailable) return finish(null);
          // Telegram may show its permission popup now; the time spent on it must not count.
          timer = setTimeout(() => finish(null), manager.isAccessGranted ? 10_000 : 60_000);
          manager.getLocation((data) => finish(data ? { lat: data.latitude, lng: data.longitude, accuracy: data.horizontal_accuracy ?? undefined } : null));
        };
        if (manager.isInited) read();
        else manager.init(read);
      });
    },
    recall(key) {
      const cloud = tg?.isVersionAtLeast("6.9") ? tg.CloudStorage : undefined;
      if (!cloud) return Promise.resolve(localFlag(key));
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(localFlag(key)), 2500);
        try {
          cloud.getItem(key, (error, value) => {
            clearTimeout(timer);
            resolve(error ? localFlag(key) : value || localFlag(key));
          });
        } catch {
          clearTimeout(timer);
          resolve(localFlag(key));
        }
      });
    },
    async remember(key, value) {
      setLocalFlag(key, value);
      const cloud = tg?.isVersionAtLeast("6.9") ? tg.CloudStorage : undefined;
      try {
        if (value) cloud?.setItem(key, value);
        else cloud?.removeItem(key);
      } catch {
        /* the local copy is enough */
      }
    },
  };
}

// ── VK ──────────────────────────────────────────────────────────────────────

/** VK Bridge promises never settle outside VK clients; cap the wait. */
function withTimeout<T>(promise: Promise<T>, ms = 2500): Promise<T | null> {
  return Promise.race([promise.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

/** Sites the app itself sends people to (Steam sign-in and its privacy page): opened as they are. */
const VK_DIRECT_HOSTS = /(^|\.)(steamcommunity\.com|steampowered\.com)$/;

function vkAdapter(): PlatformAdapter {
  const launch = window.location.search.slice(1);
  const params = new URLSearchParams(launch);
  const vkPlatform = params.get("vk_platform") ?? "";
  // The VK apps for Android and iOS (and VK Messenger); m.vk.com and vk.com run the app in a browser frame.
  const native = /^mobile_(android|iphone|ipad)/.test(vkPlatform);
  const ios = /^mobile_(iphone|ipad)/.test(vkPlatform);
  const { bridge } = vkBoot;
  const root = document.documentElement;
  let scheme: ColorScheme | null = null;
  const schemeListeners: ((scheme: ColorScheme) => void)[] = [];
  let deepLinkListener: ((payload: string) => void) | null = null;
  let started: Promise<void> | null = null;
  let canPin = false;
  let swipeBack: boolean | null = null;
  // Keyboard: VK reports it in insets.bottom. Some WebViews also shrink the page, so only the part
  // of the keyboard that still covers the page is added as bottom padding.
  let insets = { top: 0, bottom: 0 };
  let fullHeight = window.innerHeight;
  let fullWidth = window.innerWidth;

  // In the mobile clients VK draws its own menu and close buttons over the top right corner of the
  // app (cabinet option "Поверх окна"). styles/vk.css keeps our own controls out of that corner.
  // If the cabinet is switched to "Над окном", add ?controls=above to the app URL there.
  if (native && params.get("controls") !== "above") root.dataset.vkCapsule = "1";
  // The page title of the website names the other places the app runs in; VK shows its own header.
  document.title = "UniShare";

  const applyInsets = () => {
    if (window.innerWidth !== fullWidth) {
      // Rotation: start measuring again.
      fullWidth = window.innerWidth;
      fullHeight = window.innerHeight;
    }
    fullHeight = Math.max(fullHeight, window.innerHeight);
    const viewport = window.visualViewport;
    // What the on-screen keyboard hides of the layout viewport (iOS keeps the page size and shrinks the visual viewport).
    const covered = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    const keyboard = insets.bottom > 120;
    const reported = keyboard ? Math.max(0, insets.bottom - (fullHeight - window.innerHeight)) : insets.bottom;
    const bottom = Math.max(reported, covered > 120 ? covered : 0);
    root.style.setProperty("--vk-inset-top", `${Math.max(0, insets.top)}px`);
    root.style.setProperty("--vk-inset-bottom", `${Math.round(bottom)}px`);
  };

  const applyConfig = (config: VkConfig | null) => {
    if (!config) return;
    if (config.insets) {
      insets = { top: Number(config.insets.top) || 0, bottom: Number(config.insets.bottom) || 0 };
      applyInsets();
    }
    const appearance = config.appearance;
    if ((appearance === "dark" || appearance === "light") && appearance !== scheme) {
      scheme = appearance;
      schemeListeners.forEach((listener) => listener(appearance));
    }
  };
  // The first VKWebAppUpdateConfig may already be here: vk-boot.ts asked for it before the bundle loaded.
  applyConfig(vkBoot.config());

  return {
    kind: "vk",
    os: vkPlatform,
    // Runs once: boot() is called again after an auth error.
    init() {
      started ??= (async () => {
        vkBoot.listen((event) => {
          if (event.type === "config") applyConfig(event.config);
          else if (event.type === "fragment") deepLinkListener?.(event.fragment);
          else window.dispatchEvent(new CustomEvent("unishare:visibility", { detail: event.visible }));
        });
        window.addEventListener("resize", applyInsets);
        window.visualViewport?.addEventListener("resize", applyInsets);
        window.visualViewport?.addEventListener("scroll", applyInsets);
        await vkBoot.ready;
        applyConfig(vkBoot.config());
        if (/android/.test(vkPlatform) && native) {
          void withTimeout(bridge.send("VKWebAppAddToHomeScreenInfo")).then((info) => {
            canPin = Boolean(info?.is_feature_supported && !info.is_added_to_home_screen);
          });
        }
      })();
      return started;
    },
    async signInPayload() {
      const info = await withTimeout(bridge.send("VKWebAppGetUserInfo"));
      return {
        provider: "vk",
        data: launch,
        vkUser: info ? { firstName: info.first_name, lastName: info.last_name, photoUrl: info.photo_200 } : undefined,
      };
    },
    startParam() {
      // VK passes the text after # in location.hash and, in some launches, only as the last query parameter "hash".
      return window.location.hash.slice(1) || params.get("hash") || null;
    },
    onDeepLink(listener) {
      deepLinkListener = listener;
    },
    languageCode() {
      return params.get("vk_language");
    },
    colorScheme() {
      return scheme;
    },
    onColorSchemeChange(listener) {
      schemeListeners.push(listener);
    },
    applyColors(background) {
      // Only the mobile clients have a status bar to paint. The icons follow OUR theme (the page
      // colour), which the person may have set against VK's own theme.
      if (!native) return;
      const settings = { status_bar_style: isDarkColor(background) ? ("light" as const) : ("dark" as const), action_bar_color: background, navigation_bar_color: background };
      void vkBoot.ready.then(() => bridge.send("VKWebAppSetViewSettings", settings)).catch(() => undefined);
    },
    haptic(type) {
      // The browser versions reject every Taptic call.
      if (!native) return;
      if (type === "selection") void bridge.send("VKWebAppTapticSelectionChanged").catch(() => undefined);
      else if (type === "success" || type === "error" || type === "warning") void bridge.send("VKWebAppTapticNotificationOccurred", { type }).catch(() => undefined);
      else void bridge.send("VKWebAppTapticImpactOccurred", { style: type }).catch(() => undefined);
    },
    setBackButton(visible) {
      // Android: the system Back walks the WebView history, which the router already follows.
      // iOS: the edge swipe closes the whole app unless VK is told to treat it as "back" while one
      // of our screens is open.
      if (!ios || swipeBack === visible) return;
      swipeBack = visible;
      void bridge.send("VKWebAppSetSwipeSettings", { history: visible }).catch(() => undefined);
    },
    openLink(url) {
      let target: URL;
      try {
        target = new URL(url, window.location.href);
      } catch {
        return;
      }
      const web = target.protocol === "https:" || target.protocol === "http:";
      const direct = !web || target.origin === window.location.origin || /(^|\.)vk\.(com|ru|me)$/.test(target.hostname) || VK_DIRECT_HOSTS.test(target.hostname);
      // Other sites open through VK's own "leaving VK" page (platform rule 2.5.4).
      const href = direct ? target.href : `https://vk.com/away.php?to=${encodeURIComponent(target.href)}`;
      // A real link pressed inside the tap handler: the VK clients catch it and open their in-app
      // browser, where window.open may do nothing in a WebView.
      const anchor = document.createElement("a");
      anchor.href = href;
      if (web) anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    },
    async scanQr() {
      const result = await bridge.send("VKWebAppOpenCodeReader").catch(() => null);
      return result?.code_data ?? null;
    },
    async share({ url }) {
      const result = await bridge.send("VKWebAppShare", { link: url }).catch(() => null);
      return Boolean(result);
    },
    async requestNotifications(groupId) {
      if (!groupId) return false;
      const result = await bridge.send("VKWebAppAllowMessagesFromGroup", { group_id: groupId }).catch(() => null);
      return Boolean(result?.result);
    },
    async addToHomeScreen() {
      const result = await bridge.send("VKWebAppAddToHomeScreen").catch(() => null);
      if (result?.result) canPin = false;
      return Boolean(result?.result);
    },
    canAddToHomeScreen() {
      return canPin;
    },
    setClosingConfirmation() {
      /* not available */
    },
    async getLocation() {
      // available: 0 or a "User denied" error (client error 4) means the user said no: don't ask
      // again through the browser. Only an unsupported or unanswered bridge call falls back.
      // The long wait leaves time for VK's own permission popup.
      const result = await withTimeout(
        bridge.send("VKWebAppGetGeodata").then(
          (data): GeoPoint | "denied" =>
            data.available ? { lat: Number(data.lat), lng: Number(data.long), accuracy: Number((data as { accuracy?: number }).accuracy) || undefined } : "denied",
          (error: { error_type?: string; error_data?: { error_code?: number } }) =>
            error?.error_type === "client_error" && error.error_data?.error_code === 4 ? ("denied" as const) : null,
        ),
        30_000,
      );
      if (result === "denied") return null;
      return result ?? browserLocation();
    },
    // VK storage belongs to the VK account, so the answer is the same on every device; the browser's
    // storage is often blocked inside the VK frame and serves only as a fallback.
    async recall(key) {
      const result = await withTimeout(bridge.send("VKWebAppStorageGet", { keys: [`unishare_${key}`] }));
      return result?.keys?.[0]?.value || localFlag(key);
    },
    async remember(key, value) {
      setLocalFlag(key, value);
      await withTimeout(bridge.send("VKWebAppStorageSet", { key: `unishare_${key}`, value }));
    },
  };
}

// ── Web / PWA ──────────────────────────────────────────────────────────────

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

function webAdapter(): PlatformAdapter {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  let installPrompt: InstallPromptEvent | null = null;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as InstallPromptEvent;
  });

  return {
    kind: "web",
    os: /iphone|ipad/i.test(navigator.userAgent) ? "ios" : /android/i.test(navigator.userAgent) ? "android" : "desktop",
    async init() {
      if ("serviceWorker" in navigator && import.meta.env.PROD) {
        navigator.serviceWorker.register("/sw.js").catch(() => undefined);
      }
    },
    async signInPayload() {
      return { provider: "web" };
    },
    startParam() {
      const params = new URLSearchParams(window.location.search);
      const fromQuery = params.get("startapp") ?? params.get("tgWebAppStartParam");
      if (fromQuery) return fromQuery;
      const profile = /^\/u\/([0-9a-f-]{36})/i.exec(window.location.pathname);
      return profile ? `u_${profile[1].replace(/-/g, "")}` : null;
    },
    languageCode() {
      return navigator.language ?? null;
    },
    colorScheme() {
      return media.matches ? "dark" : "light";
    },
    onColorSchemeChange(listener) {
      media.addEventListener("change", () => listener(media.matches ? "dark" : "light"));
    },
    applyColors(background) {
      document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.setAttribute("content", background));
    },
    haptic(type) {
      if (!("vibrate" in navigator)) return;
      const pattern = { light: 8, selection: 5, medium: 14, heavy: 22, success: [10, 40, 18], warning: [18, 30, 18], error: [30, 40, 30] }[type];
      try {
        navigator.vibrate(pattern as number | number[]);
      } catch {
        /* ignored */
      }
    },
    setBackButton() {
      /* browser back → history */
    },
    openLink(url) {
      window.open(url, "_blank", "noopener");
    },
    async share({ url, text }) {
      if (navigator.share) {
        try {
          await navigator.share({ url, text, title: "UniShare" });
          return true;
        } catch {
          return false;
        }
      }
      await navigator.clipboard?.writeText(url).catch(() => undefined);
      return true;
    },
    async addToHomeScreen() {
      if (!installPrompt) return false;
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      installPrompt = null;
      return choice.outcome === "accepted";
    },
    canAddToHomeScreen() {
      return Boolean(installPrompt);
    },
    setClosingConfirmation() {
      /* not needed */
    },
    getLocation() {
      return browserLocation();
    },
    async recall(key) {
      return localFlag(key);
    },
    async remember(key, value) {
      setLocalFlag(key, value);
    },
  };
}

export const platform: PlatformAdapter = isTelegramLaunch() ? telegramAdapter() : isVkLaunch() ? vkAdapter() : webAdapter();
// For styles that apply inside one host only (styles/vk.css).
document.documentElement.dataset.platform = platform.kind;
