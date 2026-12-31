// The first contact with VK. An inline script in index.html has usually sent VKWebAppInit already
// (before this bundle loaded) and kept VK's first answers: the theme, the insets, sometimes a new
// link. Here they are handed to vk-bridge and kept for the adapter in platform.ts, which starts later.
import bridge from "@vkontakte/vk-bridge";

interface EarlyVk {
  /** Raw bridge events caught before the bundle loaded: { type, data } and, on the web, frame settings. */
  events: unknown[];
  sent: boolean;
  stop(): void;
}

declare global {
  interface Window {
    __vkEarly?: EarlyVk;
  }
}

export function isVkLaunch(): boolean {
  const params = new URLSearchParams(window.location.search);
  return params.has("vk_app_id") && params.has("sign");
}

export interface VkInsets {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface VkConfig {
  appearance?: string;
  insets?: Partial<VkInsets>;
}

export type VkEvent =
  | { type: "config"; config: VkConfig }
  /** The text after # of a link opened while the app was already running (or kept in VK's cache). */
  | { type: "fragment"; fragment: string }
  | { type: "visibility"; visible: boolean };

type Listener = (event: VkEvent) => void;

let lastConfig: VkConfig | null = null;
let pendingFragment: string | null = null;
let listener: Listener | null = null;
/** VK can report one link twice (the bridge event and the frame's own hashchange). */
let lastFragment: { value: string; at: number } | null = null;

function fragmentOf(location: unknown): string | null {
  if (typeof location !== "string") return null;
  const value = location.includes("#") ? location.slice(location.indexOf("#") + 1) : location;
  return value.replace(/^#/, "") || null;
}

function emit(event: VkEvent): void {
  if (event.type === "config") lastConfig = { ...lastConfig, ...event.config };
  if (event.type === "fragment") {
    const now = Date.now();
    if (lastFragment && lastFragment.value === event.fragment && now - lastFragment.at < 1500) return;
    lastFragment = { value: event.fragment, at: now };
  }
  if (listener) listener(event);
  else if (event.type === "fragment") pendingFragment = event.fragment;
}

export const vkBoot = {
  bridge,
  /** Resolves when VK answered VKWebAppInit (or the wait ran out: outside VK the bridge never answers). */
  ready: Promise.resolve() as Promise<void>,
  config(): VkConfig | null {
    return lastConfig;
  },
  /** One listener (the adapter). A fragment that arrived earlier is delivered at once. */
  listen(next: Listener): void {
    listener = next;
    if (pendingFragment) {
      const fragment = pendingFragment;
      pendingFragment = null;
      next({ type: "fragment", fragment });
    }
  },
};

if (isVkLaunch()) {
  bridge.subscribe((event) => {
    const detail = event.detail as { type?: string; data?: unknown } | undefined;
    if (!detail?.type) return;
    const data = (detail.data ?? {}) as Record<string, unknown>;
    switch (detail.type) {
      case "VKWebAppUpdateConfig":
        emit({ type: "config", config: data as VkConfig });
        break;
      // A link to the app opened while it is running or cached: VK keeps the page and sends the new fragment.
      case "VKWebAppChangeFragment":
      case "VKWebAppLocationChanged": {
        const fragment = fragmentOf(data.location);
        if (fragment) emit({ type: "fragment", fragment });
        break;
      }
      case "VKWebAppViewHide":
        emit({ type: "visibility", visible: false });
        break;
      case "VKWebAppViewRestore":
        emit({ type: "visibility", visible: true });
        break;
    }
  });
  window.addEventListener("hashchange", () => {
    const fragment = fragmentOf(window.location.hash);
    if (fragment) emit({ type: "fragment", fragment });
  });
  const early = window.__vkEarly;
  if (early) {
    // Replayed as the events they were, so vk-bridge reads them too (on the web it learns its frame id from one).
    early.stop();
    const native = bridge.isWebView();
    for (const detail of early.events.splice(0)) {
      window.dispatchEvent(native ? new CustomEvent("VKWebAppEvent", { detail }) : new MessageEvent("message", { data: detail }));
    }
  }
  if (!early?.sent) {
    vkBoot.ready = Promise.race([
      bridge.send("VKWebAppInit").then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 2500)),
    ]);
  }
}
