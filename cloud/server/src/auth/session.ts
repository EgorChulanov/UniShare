import { createHmac, randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { ClientPlatform } from "@unishare/shared";
import { config } from "../config";
import { query, queryOne, type Queryable } from "../db";
import { unauthorized } from "../lib/errors";

/** Tokens are random; only their keyed hash is stored. */
export function hashToken(token: string): string {
  return createHmac("sha256", config.sessionSecret).update(token).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** The sign-in method a session was created through (null for sessions older than migration 006). */
export interface SessionIdentity {
  provider: string;
  providerUserId: string;
}

/**
 * Telegram and VK clients sign in on every launch; the least recently used sessions beyond this
 * are dropped. Counted per client, so Mini App launches never push out the website's saved session.
 */
const SESSIONS_PER_CLIENT = 30;

export async function createSession(userId: string, client: ClientPlatform, db?: Queryable, identity?: SessionIdentity | null): Promise<string> {
  const token = randomToken();
  await query(
    `insert into sessions (user_id, token_hash, client, expires_at, provider, provider_user_id)
     values ($1, $2, $3, now() + make_interval(days => $4), $5, $6)`,
    [userId, hashToken(token), client, config.sessionDays, identity?.provider ?? null, identity?.providerUserId ?? null],
    db,
  );
  await query(
    `delete from sessions where id in (
       select id from sessions where user_id = $1 and client = $3 order by last_used_at desc, created_at desc offset $2
     )`,
    [userId, SESSIONS_PER_CLIENT, client],
    db,
  );
  return token;
}

export interface SessionInfo {
  userId: string;
  sessionId: string;
  client: ClientPlatform;
  /** Null for sessions created before sessions recorded their sign-in method. */
  identity: SessionIdentity | null;
}

const touchCache = new Map<string, number>();

export async function resolveSession(token: string | null | undefined): Promise<SessionInfo | null> {
  if (!token || token.length < 20 || token.length > 200) return null;
  const row = await queryOne<{
    id: string; user_id: string; client: ClientPlatform; account_state: string; provider: string | null; provider_user_id: string | null;
  }>(
    // The sliding expiry is capped by an absolute lifetime: a token cannot be kept alive forever.
    `select s.id, s.user_id, s.client, u.account_state, s.provider, s.provider_user_id
     from sessions s join users u on u.uid = s.user_id
     where s.token_hash = $1 and s.expires_at > now() and s.created_at > now() - make_interval(days => $2)`,
    [hashToken(token), config.sessionMaxDays],
  );
  if (!row || row.account_state !== "active") return null;

  // Slide the expiry at most once per hour per session.
  const last = touchCache.get(row.id) ?? 0;
  if (Date.now() - last > 3_600_000) {
    if (touchCache.size > 50_000) touchCache.clear();
    touchCache.set(row.id, Date.now());
    void query(
      `update sessions set last_used_at = now(), expires_at = now() + make_interval(days => $2) where id = $1`,
      [row.id, config.sessionDays],
    ).catch(() => undefined);
  }
  return {
    userId: row.user_id,
    sessionId: row.id,
    client: row.client,
    identity: row.provider && row.provider_user_id ? { provider: row.provider, providerUserId: row.provider_user_id } : null,
  };
}

/** Which of these session ids are still valid (the realtime hub re-checks its open sockets with it). */
export async function validSessionIds(sessionIds: string[]): Promise<Set<string>> {
  if (!sessionIds.length) return new Set();
  const rows = await query<{ id: string }>(
    `select s.id from sessions s join users u on u.uid = s.user_id
     where s.id = any($1::uuid[]) and s.expires_at > now() and s.created_at > now() - make_interval(days => $2)
       and u.account_state = 'active'`,
    [sessionIds, config.sessionMaxDays],
  );
  return new Set(rows.map((row) => row.id));
}

export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  return null;
}

// One lookup per request: the upload routes check the session before the body is read
// (app.ts) and the handler asks again.
const resolved = new WeakMap<FastifyRequest, Promise<SessionInfo | null>>();

export async function requireSession(request: FastifyRequest): Promise<SessionInfo> {
  let pending = resolved.get(request);
  if (!pending) {
    pending = resolveSession(bearerToken(request));
    resolved.set(request, pending);
  }
  const session = await pending;
  if (!session) throw unauthorized();
  return session;
}
