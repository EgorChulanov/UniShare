import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { PublicConfig } from "@unishare/shared";
import { config } from "./config";
import { query } from "./db";
import { HttpError, forbidden } from "./lib/errors";
import { API_CSP, PERMISSIONS_POLICY, contentSecurityPolicy, cspViolations, frameAncestors, inlineScriptHashes, recordCspReport } from "./lib/headers";
import { verifyMediaSignature } from "./lib/media";
import { SlidingWindowLimit } from "./lib/ratelimit";
import { robotsTxt, sitemapXml, withPublicUrl } from "./lib/seo";
import { storage, uploadsFreeBytes } from "./lib/storage";
import { probeAddresses, probeHost } from "./lib/netprobe";
import { requireSession } from "./auth/session";
import { activeAdmin } from "./admin";
import { realtimeStats } from "./realtime";
import { authRoutes } from "./routes/auth";
import { meRoutes } from "./routes/me";
import { feedRoutes } from "./routes/feed";
import { chatRoutes, sweepOrphanUploads } from "./routes/chats";
import { socialRoutes } from "./routes/social";
import { discoverRoutes } from "./routes/discover";
import { adminRoutes } from "./routes/admin";
import { steamRoutes } from "./routes/steam";
import { avatarRoutes } from "./routes/avatar";
import { platformRoutes } from "./routes/platforms";
import { referralRoutes } from "./routes/referrals";
import { telegramStatus, telegramWebhookHandler } from "./bot/telegram";

function webDistDir(): string | null {
  const candidates = [
    config.webDistDir,
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "dist"),
    resolve("web", "dist"),
    resolve("..", "web", "dist"),
  ].filter((value): value is string => Boolean(value));
  return candidates.find((dir) => existsSync(join(dir, "index.html"))) ?? null;
}

/** JSON bodies; the upload routes raise it per route. */
const BODY_LIMIT = 1024 * 1024;
/** Bodies above this are only read for signed-in callers. */
const ANONYMOUS_BODY_LIMIT = 16 * 1024;
const HOST_HEADER = /^[a-z0-9.-]+(:\d{1,5})?$/i;

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    // Request lines are noise in production; errors are still logged.
    logger: { level: "warn" },
    trustProxy: true,
    bodyLimit: BODY_LIMIT,
    // A client must finish sending its request within a minute and may not hold an idle
    // connection for more than two (Fastify's default is no limit at all). WebSockets are
    // not affected: the hub takes the socket over and clears its timeout.
    requestTimeout: 60_000,
    connectionTimeout: 120_000,
  });

  // Images are uploaded as raw bodies (the client compresses them first).
  app.addContentTypeParser(/^image\/(jpeg|png|webp)$/, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  // Browsers post policy violations as their own JSON types.
  app.addContentTypeParser(/^application\/(csp-report|reports\+json)$/, { parseAs: "string" }, (_request, body, done) => {
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(null, null);
    }
  });

  const largeBodies = new SlidingWindowLimit(60, 60_000);
  // Request bodies are buffered before a handler runs. Without this check anyone could make
  // the server hold megabytes per connection: a large or unsized body is read only after the
  // session is verified. Sign-in and the webhooks are small and have their own limits.
  app.addHook("onRequest", async (request) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const path = request.url.split("?")[0];
    if (!path.startsWith("/api/") || path.startsWith("/api/auth/") || path === "/api/csp-report") return;
    const length = Number(request.headers["content-length"] ?? 0);
    const unsized = request.headers["transfer-encoding"] !== undefined;
    const routeLimit = request.routeOptions.bodyLimit ?? BODY_LIMIT;
    if (routeLimit > BODY_LIMIT || length > ANONYMOUS_BODY_LIMIT || unsized) {
      const session = await requireSession(request);
      // Even a signed-in account gets a ceiling on how many large bodies the server reads for it.
      largeBodies.assert(session.userId);
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.status).send({ error: error.message, code: error.code });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: (error as Error).message, code: (error as { code?: string }).code });
    }
    const pgCode = (error as { code?: string }).code;
    // 22021: a NUL byte in a text value (PostgreSQL cannot store it): bad input, not a server fault.
    if (pgCode === "23514" || pgCode === "22001" || pgCode === "22P02" || pgCode === "22021") {
      return reply.status(400).send({ error: "Invalid value", code: "invalid_value" });
    }
    // A foreign key to a row that does not exist (an unknown user or chat id), not a server fault.
    if (pgCode === "23503") return reply.status(404).send({ error: "Not found", code: "not_found" });
    request.log.error(error);
    return reply.status(500).send({ error: "Internal server error" });
  });

  // Filled in when the web client is served: the hashes of index.html's inline scripts.
  let pageScriptHashes: string[] = [];

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    reply.header("Permissions-Policy", PERMISSIONS_POLICY);
    // Keeps a popup this site opened (Telegram login) connected, and cuts other sites' handle on it.
    // Browsers ignore it for framed documents, so Mini Apps in Telegram Web and VK are unaffected.
    reply.header("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    const path = request.url.split("?")[0];
    // Profiles, chats and tokens must not be kept by a browser or a proxy; media sets its own caching.
    if (path.startsWith("/api/") && !reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
    // X-Frame-Options is deliberately absent: it cannot express "Telegram and VK only".
    if (config.security.cspMode !== "off" && !reply.hasHeader("Content-Security-Policy")) {
      const isPage = String(reply.getHeader("content-type") ?? "").startsWith("text/html");
      if (!isPage) {
        reply.header("Content-Security-Policy", API_CSP);
      } else {
        const host = typeof request.headers.host === "string" && HOST_HEADER.test(request.headers.host) ? request.headers.host : null;
        const policy = contentSecurityPolicy(pageScriptHashes, host);
        if (config.security.cspMode === "enforce") {
          reply.header("Content-Security-Policy", policy);
        } else {
          // First rollout: who may frame the app is enforced, the rest is only reported.
          reply.header("Content-Security-Policy", frameAncestors());
          reply.header("Content-Security-Policy-Report-Only", policy);
        }
      }
    }
    if (config.corsOrigins.length) {
      const origin = request.headers.origin;
      if (origin && config.corsOrigins.includes(origin)) {
        reply.header("Access-Control-Allow-Origin", origin);
        reply.header("Vary", "Origin");
      }
    }
    return payload;
  });

  if (config.corsOrigins.length) {
    app.options("/api/*", async (request, reply) => {
      reply
        .header("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
        .header("Access-Control-Allow-Headers", "Authorization,Content-Type")
        .header("Access-Control-Max-Age", "86400")
        .status(204)
        .send();
    });
  }

  // Liveness for Docker, Caddy and uptime monitors. Details live behind the admin session below.
  app.get("/health", async () => {
    await query("select 1");
    return { ok: true };
  });

  // Bot routing state and the outbound probe: useful to the operator, a map for anyone else.
  const probeLimit = new SlidingWindowLimit(4, 60_000);
  let probing = false;
  app.get<{ Querystring: { probe?: string; ips?: string } }>("/api/admin/health", async (request) => {
    const session = await requireSession(request);
    if (!(await activeAdmin(session.userId))) throw forbidden();
    await query("select 1");
    const wantsProbe = request.query.probe === "1";
    if (wantsProbe) {
      // Each probe opens a dozen outbound TLS connections: one at a time, a few per minute.
      probeLimit.assert("probe");
      if (probing) throw new HttpError(429, "A probe is already running", "rate_limited");
    }
    probing = wantsProbe || probing;
    try {
      return {
        ok: true,
        telegram: config.telegram.botToken
          ? {
              mode: config.telegram.mode,
              configured: telegramStatus.configured,
              route: telegramStatus.route,
              error: telegramStatus.error,
              checkedAt: telegramStatus.checkedAt,
              webhookSecretConfigured: config.telegram.webhookSecretConfigured,
            }
          : null,
        realtime: realtimeStats(),
        uploadsFreeBytes: await uploadsFreeBytes(),
        csp: { mode: config.security.cspMode, violations: cspViolations().slice(0, 50) },
        // ?probe=1 checks outbound reachability of the Bot API (DNS, IPv4/IPv6, TLS).
        probe: wantsProbe ? await probeHost(new URL(config.telegram.apiRoot ?? "https://api.telegram.org").hostname) : undefined,
        // ?probe=1&ips=a,b checks alternative Telegram addresses (Telegram ranges only).
        probeAlternatives:
          wantsProbe && request.query.ips ? await probeAddresses("api.telegram.org", request.query.ips.split(",").slice(0, 12)) : undefined,
      };
    } finally {
      if (wantsProbe) probing = false;
    }
  });

  // Where browsers send Content-Security-Policy violations. Counted per directive and origin.
  const cspReportLimit = new SlidingWindowLimit(30, 60_000);
  app.post("/api/csp-report", { bodyLimit: ANONYMOUS_BODY_LIMIT }, async (request, reply) => {
    if (cspReportLimit.take(request.ip)) recordCspReport(request.body);
    return reply.status(204).send();
  });

  app.get("/api/config", async (): Promise<PublicConfig> => ({
    telegramBotUsername: config.telegram.botUsername,
    telegramAppShortName: config.telegram.appShortName,
    telegramLoginWidget: config.telegram.loginWidget && Boolean(config.telegram.botUsername),
    steamImport: Boolean(config.steam.apiKey),
    xboxImport: Boolean(config.xbox.openXblKey),
    vkAppId: config.vk.appId,
    vkGroupId: config.vk.groupId,
    publicUrl: config.publicUrl,
    supportEmail: config.supportEmail,
    privacyUrl: config.privacyUrl,
    termsUrl: config.termsUrl,
    devAuth: config.devAuth,
    referrals: { vk: config.referrals.vk },
  }));

  await app.register(authRoutes);
  await app.register(meRoutes);
  await app.register(feedRoutes);
  await app.register(chatRoutes);
  await app.register(socialRoutes);
  await app.register(discoverRoutes);
  await app.register(adminRoutes);
  await app.register(steamRoutes);
  await app.register(avatarRoutes);
  await app.register(platformRoutes);
  await app.register(referralRoutes);

  // ── Media ─────────────────────────────────────────────────────────────────

  app.get<{ Params: { file: string } }>("/media/avatars/:file", async (request, reply) => {
    // A plain file name only: the decoded parameter may contain "/" or "..".
    if (!/^[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(request.params.file)) return reply.status(404).send({ error: "Not found" });
    const object = await storage.get(`avatars/${request.params.file}`);
    if (!object) return reply.status(404).send({ error: "Not found" });
    return reply.header("Cache-Control", "public, max-age=31536000, immutable").type(object.contentType).send(object.body);
  });

  app.get<{ Params: { chatId: string; file: string }; Querystring: { exp?: string; sig?: string } }>(
    "/api/media/chats/:chatId/:file",
    async (request, reply) => {
      const path = `/api/media/chats/${request.params.chatId}/${request.params.file}`;
      if (!verifyMediaSignature(path, request.query.exp, request.query.sig)) return reply.status(403).send({ error: "Link expired" });
      const object = await storage.get(`chats/${request.params.chatId}/${request.params.file}`);
      if (!object) return reply.status(404).send({ error: "Not found" });
      return reply.header("Cache-Control", "private, max-age=86400").type(object.contentType).send(object.body);
    },
  );

  // ── Bots ──────────────────────────────────────────────────────────────────

  const telegramHandler = telegramWebhookHandler();
  // The handler checks X-Telegram-Bot-Api-Secret-Token. In production the secret always exists
  // (config derives one when TELEGRAM_WEBHOOK_SECRET is missing); without any secret the route
  // is not registered at all rather than accepting updates from anyone.
  if (telegramHandler && config.telegram.mode === "webhook" && (config.telegram.webhookSecret || !config.isProduction)) {
    app.post("/telegram/webhook", { bodyLimit: 256 * 1024 }, telegramHandler);
  }

  // VK Callback API: confirmation and message permission changes.
  app.post<{ Body: { type?: string; group_id?: number; secret?: string; object?: { user_id?: number } } }>("/vk/callback", { bodyLimit: 64 * 1024 }, async (request, reply) => {
    const body = request.body && typeof request.body === "object" ? request.body : {};
    // Nothing to call back about until the community is configured.
    if (!config.vk.groupId) return reply.status(404).send("not configured");
    if (body.group_id !== config.vk.groupId) return reply.status(403).send("forbidden");
    // The confirmation string only proves to VK that this server belongs to the community.
    if (body.type === "confirmation") return reply.type("text/plain").send(config.vk.callbackConfirmation ?? "");
    // Events change who may be messaged: they need the secret set in the community's Callback API
    // settings. Without VK_CALLBACK_SECRET they are refused, never accepted unauthenticated.
    if (!config.vk.callbackSecret || typeof body.secret !== "string" || !safeEqual(body.secret, config.vk.callbackSecret)) {
      return reply.status(403).send("forbidden");
    }
    const userId = body.object?.user_id;
    if ((body.type === "message_allow" || body.type === "message_deny") && Number.isSafeInteger(userId) && Number(userId) > 0) {
      await query(
        `update user_identities set can_message = $2 where provider = 'vk' and provider_user_id = $1`,
        [String(userId), body.type === "message_allow"],
      );
    }
    return reply.type("text/plain").send("ok");
  });

  // ── Web client (Telegram/VK Mini App and website) ─────────────────────────

  const dist = webDistDir();
  if (dist) {
    const assetsDir = join(dist, "assets") + sep;
    await app.register(fastifyStatic, {
      root: dist,
      wildcard: false,
      index: false,
      setHeaders(response, filePath) {
        if (filePath.startsWith(assetsDir)) {
          // Build output with a content hash in the name: safe to keep forever.
          response.header("Cache-Control", "public, max-age=31536000, immutable");
        } else if (/(^|[\\/])(sw\.js|manifest\.webmanifest)$/.test(filePath)) {
          // The worker and the manifest must be re-checked, or an update never reaches installed clients.
          response.header("Cache-Control", "no-cache");
        } else if (/\.(woff2?|ttf|svg|png|jpg|webp|ico)$/.test(filePath)) {
          // Icons, the logo and fonts keep their names when they change: a day, not a year.
          response.header("Cache-Control", "public, max-age=86400");
        }
      },
    });
    const indexHtml = withPublicUrl(readFileSync(join(dist, "index.html"), "utf8"), config.publicUrl);
    pageScriptHashes = inlineScriptHashes(indexHtml);
    // Every file of the build has its own route (registered above). Whatever reaches this handler
    // is not a file: the request path is never looked up on disk, so it cannot be used to learn
    // which files exist in the container.
    app.get("/*", async (request, reply) => {
      const path = request.url.split("?")[0];
      if (path.startsWith("/api/") || path.startsWith("/media/")) return reply.status(404).send({ error: "Not found" });
      // Crawler files name the public domain, so they are built here rather than shipped in dist.
      if (path === "/robots.txt") return reply.type("text/plain; charset=utf-8").send(robotsTxt(config.publicUrl));
      if (path === "/sitemap.xml") return reply.type("application/xml; charset=utf-8").send(sitemapXml(config.publicUrl));
      // A missing script, stylesheet, image or any other file is a 404, never the app page:
      // a stale client asking for an old chunk must not get HTML back (and cache it as a script).
      const lastSegment = path.slice(path.lastIndexOf("/") + 1);
      if (/^\/(assets|fonts|icons|brand|brands|legal)\//.test(path) || lastSegment.includes(".") || path.includes("..") || path.includes("\\")) {
        return reply.status(404).header("Cache-Control", "no-store").type("text/plain; charset=utf-8").send("Not found");
      }
      return reply.header("Cache-Control", "no-cache").type("text/html; charset=utf-8").send(indexHtml);
    });
  } else {
    app.get("/", async () => ({
      name: "UniShare API",
      hint: "Build the web client (npm run build --workspace web) to serve the Mini App from this server.",
    }));
  }

  // Photos that were uploaded to a chat and never sent are removed after an hour.
  const sweep = () => void sweepOrphanUploads().catch(() => undefined);
  const firstSweep = setTimeout(sweep, 60_000);
  const sweeper = setInterval(sweep, 15 * 60_000);
  firstSweep.unref();
  sweeper.unref();
  app.addHook("onClose", async () => {
    clearTimeout(firstSweep);
    clearInterval(sweeper);
  });

  return app;
}
