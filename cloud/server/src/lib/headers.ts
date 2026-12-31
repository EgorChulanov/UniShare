// Security response headers: the Content-Security-Policy and its report sink.
//
// The policy has two jobs. frame-ancestors decides who may embed the app (Telegram
// Web and VK open Mini Apps in an iframe; nobody else should). The rest limits what
// an injected script could load or where it could send a stolen session token.
import { createHash } from "node:crypto";
import { imageHostSources } from "@unishare/shared";
import { config } from "../config";

/**
 * Sites that open the Mini App in an iframe:
 *  - Telegram Web (web.telegram.org and its mirrors); the native Telegram apps use a webview, not a frame;
 *  - VK desktop and mobile sites (vk.com, m.vk.com) and their vk.ru twins, which VK's docs ask to allow as well.
 * Odnoklassniki (ok.ru) can host VK Mini Apps too; add it with CSP_FRAME_ANCESTORS when that placement is enabled.
 */
const FRAME_ANCESTORS = [
  "'self'",
  "https://web.telegram.org",
  "https://*.telegram.org",
  "https://vk.com",
  "https://*.vk.com",
  "https://vk.ru",
  "https://*.vk.ru",
];

const SOURCE = /^(https:\/\/)?(\*\.)?[a-z0-9.-]+(:\d+)?$/i;

function extraSources(values: readonly string[]): string[] {
  return values.filter((value) => SOURCE.test(value)).map((value) => (value.startsWith("https://") ? value : `https://${value}`));
}

export function frameAncestors(): string {
  return `frame-ancestors ${[...FRAME_ANCESTORS, ...extraSources(config.security.frameAncestors)].join(" ")}`;
}

/** sha256 sources for the inline scripts of a page (the theme script in index.html). JSON data blocks are skipped. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1];
    if (/\bsrc\s*=/.test(attributes)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1]?.toLowerCase();
    if (type && type !== "module" && type !== "text/javascript") continue;
    hashes.push(`'sha256-${createHash("sha256").update(match[2]).digest("base64")}'`);
  }
  return hashes;
}

function origin(value: string | null | undefined): string | null {
  try {
    return value ? new URL(value).origin : null;
  } catch {
    return null;
  }
}

/**
 * The policy for the web client's page.
 * @param host the Host header of the request (for the WebSocket source), already validated
 */
export function contentSecurityPolicy(scriptHashes: readonly string[], host: string | null): string {
  const sockets = new Set<string>();
  const publicOrigin = origin(config.publicUrl);
  if (publicOrigin) sockets.add(publicOrigin.replace(/^http/, "ws"));
  if (host) {
    sockets.add(`wss://${host}`);
    if (!config.isProduction) sockets.add(`ws://${host}`);
  }
  const images = [
    "'self'",
    "data:",
    "blob:",
    ...imageHostSources(),
    ...[origin(config.storage.s3PublicUrl)].filter((value): value is string => Boolean(value)),
    ...extraSources(config.security.imageSources),
  ];
  const scripts = [
    "'self'",
    // telegram-web-app.js (Mini App SDK) and, on the website, telegram-widget.js.
    "https://telegram.org",
    ...scriptHashes,
    // The Telegram Login Widget calls its data-onauth handler through eval(); nothing else needs it.
    ...(config.telegram.loginWidget ? ["'unsafe-eval'"] : []),
  ];
  return [
    "default-src 'self'",
    `script-src ${scripts.join(" ")}`,
    // Inline styles cannot be avoided: the glass library and Telegram's SDK both inject <style> elements
    // at runtime and neither takes a nonce. Styles cannot read the session token or send requests.
    "style-src 'self' 'unsafe-inline'",
    `img-src ${images.join(" ")}`,
    "font-src 'self' data:",
    `connect-src 'self' ${[...sockets].join(" ")}`,
    "media-src 'self' blob:",
    // The Telegram Login Widget is an iframe from oauth.telegram.org.
    "frame-src 'self' https://oauth.telegram.org",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    frameAncestors(),
    "report-uri /api/csp-report",
  ].join("; ");
}

/** For JSON, media and other non-page responses: nothing may load from them or frame them. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export const PERMISSIONS_POLICY = [
  // AirShare and the QR scanner; everything else the app never asks for.
  "geolocation=(self)",
  "camera=(self)",
  "microphone=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "bluetooth=()",
  "midi=()",
  "display-capture=()",
  "browsing-topics=()",
].join(", ");

// ── Report sink ─────────────────────────────────────────────────────────────

interface Violation {
  directive: string;
  blocked: string;
  count: number;
  lastSeen: string;
}

const violations = new Map<string, Violation>();

function blockedSource(value: unknown): string {
  if (typeof value !== "string" || !value) return "unknown";
  try {
    return new URL(value).origin;
  } catch {
    // Keywords such as "inline", "eval" or "data".
    return value.slice(0, 40).replace(/[^\w:.-]/g, "");
  }
}

/**
 * Remembers what the policy blocked (or would block, in report-only mode) as "directive + origin"
 * counters. Never the full URL: report bodies come from browsers and are untrusted.
 */
export function recordCspReport(body: unknown): void {
  const reports = Array.isArray(body) ? body.map((item) => (item as { body?: unknown })?.body) : [(body as { "csp-report"?: unknown })?.["csp-report"] ?? body];
  for (const raw of reports.slice(0, 10)) {
    if (!raw || typeof raw !== "object") continue;
    const report = raw as Record<string, unknown>;
    const directiveValue = report["effective-directive"] ?? report.effectiveDirective ?? report["violated-directive"];
    const directive = typeof directiveValue === "string" ? directiveValue.split(" ")[0].slice(0, 40).replace(/[^a-z-]/gi, "") : "unknown";
    const blocked = blockedSource(report["blocked-uri"] ?? report.blockedURL);
    const key = `${directive} ${blocked}`;
    const known = violations.get(key);
    if (known) {
      known.count += 1;
      known.lastSeen = new Date().toISOString();
    } else if (violations.size < 200) {
      violations.set(key, { directive, blocked, count: 1, lastSeen: new Date().toISOString() });
      console.warn(`csp violation: ${key}`);
    }
  }
}

export function cspViolations(): Violation[] {
  return [...violations.values()].sort((a, b) => b.count - a.count);
}

export function resetCspViolations(): void {
  violations.clear();
}
