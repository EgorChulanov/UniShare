// Invite program, client side: which invite code this launch arrived with, and whether the
// program is shown in this client. The server decides everything else (server/src/referrals.ts).
import { decodeDeepLink, normalizeInviteCode, type DeepLink, type PublicConfig } from "@unishare/shared";
import { platform } from "../platform/platform";

const STORAGE_KEY = "unishare.invite";
/** A visitor may read the landing page today and sign in next week. */
const KEEP_MS = 30 * 86_400_000;

function fromLaunch(): string | null {
  // Telegram startapp, the VK hash, ?startapp= on the web: all carry r_<code>.
  const link = decodeDeepLink(platform.startParam());
  if (link?.kind === "invite") return link.code;
  // The website link and the bot's own buttons: ?ref=<code>.
  try {
    return normalizeInviteCode(new URLSearchParams(window.location.search).get("ref"));
  } catch {
    return null;
  }
}

function stored(): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as { code?: unknown; at?: unknown };
    if (typeof value.at !== "number" || Date.now() - value.at > KEEP_MS) return null;
    return normalizeInviteCode(value.code);
  } catch {
    return null;
  }
}

/** The code to send with sign-in (`ref`), or undefined. On the web it survives until the person signs in. */
export function inviteRef(): string | undefined {
  const launched = fromLaunch();
  if (launched && platform.kind === "web") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ code: launched, at: Date.now() }));
    } catch {
      /* storage can be unavailable */
    }
  }
  return launched ?? (platform.kind === "web" ? stored() : null) ?? undefined;
}

/** After a successful sign-in the code has done its job. */
export function forgetInviteRef(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignored */
  }
}

/** For the website's "open in Telegram / VK" buttons: the invite travels with the visitor. */
export function inviteDeepLink(): DeepLink | undefined {
  const code = inviteRef();
  return code ? { kind: "invite", code } : undefined;
}

/** Inside the VK Mini App the program is shown only when the server says so (REFERRALS_VK). */
export function invitesAvailable(config: PublicConfig | null): boolean {
  if (!config?.referrals) return false;
  return platform.kind !== "vk" || config.referrals.vk;
}
