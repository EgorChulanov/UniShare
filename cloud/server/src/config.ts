// Runtime configuration from environment variables (see cloud/.env.example).
import { createHmac } from "node:crypto";

function optional(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function flag(name: string, fallback = false): boolean {
  const value = optional(name);
  if (value === null) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function integer(name: string, fallback: number): number {
  const value = optional(name);
  if (value === null) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be an integer`);
  return parsed;
}

const publicUrl = (optional("PUBLIC_URL") ?? "http://localhost:8080").replace(/\/$/, "");
const isProduction = process.env.NODE_ENV === "production";

// Security: secrets an installed .env may lack get a safe value instead of an open door.
const sessionSecret = optional("SESSION_SECRET") ?? (isProduction ? "" : "dev-session-secret-change-me");
/** A missing TELEGRAM_WEBHOOK_SECRET is derived from SESSION_SECRET, so the webhook is never unauthenticated. */
function derivedSecret(label: string): string | null {
  // Never from the built-in development secret: that one is public.
  return optional("SESSION_SECRET") ? createHmac("sha256", sessionSecret).update(label).digest("hex").slice(0, 48) : null;
}
/** ADMIN_CLAIM_CODE shorter than this is ignored (it could be guessed through the bot). */
export const ADMIN_CLAIM_CODE_MIN = 16;
const rawClaimCode = optional("ADMIN_CLAIM_CODE");

export const config = {
  isProduction,
  port: integer("PORT", 8080),
  host: optional("HOST") ?? "0.0.0.0",
  publicUrl,
  databaseUrl: optional("DATABASE_URL") ?? "postgres://unishare:unishare@localhost:5432/unishare",
  databaseSsl: flag("DATABASE_SSL"),
  /** Secret used to derive session and link token hashes. */
  sessionSecret,
  sessionDays: integer("SESSION_DAYS", 60),
  /** Absolute session lifetime: the sliding expiry cannot keep a token alive longer than this. */
  sessionMaxDays: integer("SESSION_MAX_DAYS", 180),
  /** Development-only login without Telegram/VK (never enable in production). */
  devAuth: flag("DEV_AUTH", !isProduction),
  webDistDir: optional("WEB_DIST_DIR"),

  telegram: {
    botToken: optional("TELEGRAM_BOT_TOKEN"),
    botUsername: optional("TELEGRAM_BOT_USERNAME"),
    /** Optional Mini App short name created with /newapp (t.me/<bot>/<name>). */
    appShortName: optional("TELEGRAM_APP_SHORT_NAME"),
    /** Show the Telegram Login Widget on the website; it only works once BotFather /setdomain points at PUBLIC_URL. */
    loginWidget: flag("TELEGRAM_LOGIN_WIDGET"),
    webhookSecret: optional("TELEGRAM_WEBHOOK_SECRET") ?? derivedSecret("telegram-webhook"),
    /** False when the secret above was derived because TELEGRAM_WEBHOOK_SECRET is not set. */
    webhookSecretConfigured: Boolean(optional("TELEGRAM_WEBHOOK_SECRET")),
    /** Alternative Bot API endpoint (e.g. a relay) if api.telegram.org is unreachable from the server. */
    apiRoot: optional("TELEGRAM_API_ROOT"),
    /** "webhook" in production behind HTTPS, "polling" for local development. */
    // Local runs default to "off" so a dev machine never steals the production webhook.
    mode: (optional("TELEGRAM_BOT_MODE") ?? (isProduction ? "webhook" : "off")) as "webhook" | "polling" | "off",
    initDataMaxAgeSeconds: integer("TELEGRAM_INIT_DATA_MAX_AGE", 24 * 60 * 60),
  },

  vk: {
    appId: optional("VK_APP_ID") ? integer("VK_APP_ID", 0) : null,
    /** "Защищённый ключ" of the VK Mini App, used to verify launch params. */
    appSecret: optional("VK_APP_SECRET"),
    /** Optional community that sends notifications (messages.send). */
    groupId: optional("VK_GROUP_ID") ? integer("VK_GROUP_ID", 0) : null,
    groupToken: optional("VK_GROUP_TOKEN"),
    callbackSecret: optional("VK_CALLBACK_SECRET"),
    callbackConfirmation: optional("VK_CALLBACK_CONFIRMATION"),
    /** How old signed launch params may be (vk_ts); VK issues fresh ones on every launch. */
    launchMaxAgeSeconds: integer("VK_LAUNCH_MAX_AGE", 24 * 60 * 60),
  },

  security: {
    /**
     * Content-Security-Policy rollout: "report" sends the full policy as Report-Only (frame-ancestors is
     * always enforced), "enforce" enforces all of it, "off" sends neither.
     */
    cspMode: (["report", "enforce", "off"].includes(optional("CSP_MODE") ?? "") ? optional("CSP_MODE") : "report") as "report" | "enforce" | "off",
    /** Extra origins allowed to embed the app besides Telegram and VK (space or comma separated, e.g. https://ok.ru). */
    frameAncestors: (optional("CSP_FRAME_ANCESTORS") ?? "").split(/[\s,]+/).filter(Boolean),
    /** Extra image hosts for the policy's img-src (space or comma separated), e.g. a CDN used in stories. */
    imageSources: (optional("CSP_IMG_SRC") ?? "").split(/[\s,]+/).filter(Boolean),
    /** Uploads are refused while the uploads disk has less free space than this (local storage only; 0 = no check). */
    uploadsMinFreeMb: integer("UPLOADS_MIN_FREE_MB", 500),
  },

  storage: {
    driver: (optional("STORAGE_DRIVER") ?? "local") as "local" | "s3",
    localDir: optional("STORAGE_LOCAL_DIR") ?? "./data/uploads",
    s3Endpoint: optional("S3_ENDPOINT") ?? "https://storage.yandexcloud.net",
    s3Region: optional("S3_REGION") ?? "ru-central1",
    s3Bucket: optional("S3_BUCKET"),
    s3AccessKey: optional("S3_ACCESS_KEY_ID"),
    s3SecretKey: optional("S3_SECRET_ACCESS_KEY"),
    /** Public base URL of the bucket for avatars (e.g. https://storage.yandexcloud.net/<bucket>). */
    s3PublicUrl: optional("S3_PUBLIC_URL"),
  },

  rawgApiKey: optional("RAWG_API_KEY"),
  supportEmail: optional("SUPPORT_EMAIL") ?? "official@egorchulanov.ru",

  admin: {
    /** One-time code that turns the account sending it (bot command /admin <code>) into an admin. */
    claimCode: rawClaimCode && rawClaimCode.length >= ADMIN_CLAIM_CODE_MIN ? rawClaimCode : null,
    /** Folder with the nightly pg_dump files (the compose "backups" volume, mounted read-only). */
    backupsDir: optional("BACKUPS_DIR"),
  },

  steam: {
    /** Steam Web API key (https://steamcommunity.com/dev/apikey); enables importing a Steam library. */
    apiKey: optional("STEAM_API_KEY"),
  },
  referrals: {
    /**
     * Whether the invite program is shown inside the VK Mini App and counts people who join there.
     * Off by default: VK asks for approval of incentivised invites (docs/API.md, "Invite program").
     */
    vk: flag("REFERRALS_VK"),
  },
  xbox: {
    /** OpenXBL key (https://xbl.io); enables importing Xbox games by gamertag. */
    openXblKey: optional("OPENXBL_API_KEY"),
  },
  privacyUrl: optional("PRIVACY_URL") ?? `${publicUrl}/legal/privacy.html`,
  termsUrl: optional("TERMS_URL") ?? `${publicUrl}/legal/terms.html`,
  /** Comma-separated origins allowed for CORS (empty = same origin only). */
  corsOrigins: (optional("CORS_ORIGINS") ?? "").split(",").map((v) => v.trim()).filter(Boolean),
} as const;

export function assertProductionConfig(): void {
  if (!config.isProduction) return;
  const problems: string[] = [];
  if (config.sessionSecret.length < 32) problems.push("SESSION_SECRET must contain at least 32 characters");
  if (config.devAuth) problems.push("DEV_AUTH must be disabled in production");
  if (!config.publicUrl.startsWith("https://")) problems.push("PUBLIC_URL must use https:// (Telegram and VK require HTTPS)");
  if (!config.telegram.botToken && !config.vk.appSecret) problems.push("Configure TELEGRAM_BOT_TOKEN and/or VK_APP_SECRET");
  if (config.storage.driver === "s3" && (!config.storage.s3Bucket || !config.storage.s3AccessKey || !config.storage.s3SecretKey)) {
    problems.push("S3 storage requires S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
  }
  if (problems.length) throw new Error(`Invalid production configuration:\n- ${problems.join("\n- ")}`);
  for (const warning of configWarnings()) console.warn(`SECURITY WARNING: ${warning}`);
}

/**
 * Settings that are unsafe but must not stop a running installation from booting after an update:
 * each has a safe fallback, and the operator is told what to add to .env.
 */
export function configWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  const value = (name: string) => env[name]?.trim() || null;
  const secret = value("SESSION_SECRET");
  if (secret && new Set(secret).size < 10) {
    warnings.push("SESSION_SECRET looks weak (few distinct characters). Generate one with: openssl rand -hex 32");
  }
  const botMode = value("TELEGRAM_BOT_MODE") ?? "webhook";
  if (value("TELEGRAM_BOT_TOKEN") && botMode === "webhook") {
    const webhookSecret = value("TELEGRAM_WEBHOOK_SECRET");
    if (!webhookSecret) {
      warnings.push("TELEGRAM_WEBHOOK_SECRET is not set; a secret derived from SESSION_SECRET is used. Add TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 16) to .env");
    } else if (webhookSecret.length < 16) {
      warnings.push("TELEGRAM_WEBHOOK_SECRET is shorter than 16 characters. Use: openssl rand -hex 16");
    }
  }
  const claimCode = value("ADMIN_CLAIM_CODE");
  if (claimCode && claimCode.length < ADMIN_CLAIM_CODE_MIN) {
    warnings.push(`ADMIN_CLAIM_CODE is shorter than ${ADMIN_CLAIM_CODE_MIN} characters and is ignored. Use: openssl rand -hex 16`);
  }
  if ((value("VK_GROUP_TOKEN") || value("VK_GROUP_ID")) && !value("VK_CALLBACK_SECRET")) {
    warnings.push("VK_CALLBACK_SECRET is not set: /vk/callback refuses message_allow / message_deny events until it is");
  }
  const cspMode = value("CSP_MODE");
  if (cspMode && !["report", "enforce", "off"].includes(cspMode)) warnings.push("CSP_MODE must be report, enforce or off; using report");
  if (/\.(sslip|nip)\.io(:\d+)?(\/|$)/i.test(value("PUBLIC_URL") ?? "")) {
    warnings.push("PUBLIC_URL is an sslip.io name tied to the VM address. Move to your own domain (docs/SECURITY.md)");
  }
  return warnings;
}
