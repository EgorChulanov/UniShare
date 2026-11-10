import { queryOne, type Queryable } from "../db";
import { badRequest, tooMany } from "./errors";
import { SlidingWindowLimit } from "./ratelimit";

/** Rejects text matching an active content rule (credentials, payment data, threats, abuse). */
export async function assertContentAllowed(texts: (string | null | undefined)[], db?: Queryable): Promise<void> {
  const values = texts.filter((text): text is string => typeof text === "string" && text.trim().length > 0);
  if (!values.length) return;
  const row = await queryOne<{ blocked: boolean }>(
    `select exists (
       select 1 from content_rules r, unnest($1::text[]) as t(value)
       where r.is_active and t.value ~* r.pattern
     ) as blocked`,
    [values],
    db,
  );
  if (row?.blocked) throw badRequest("Content violates community rules", "content_blocked");
}

const LIMITS = {
  messages: { table: "messages", column: "sender_id", window: "1 minute", windowMs: 60_000, max: 30 },
  likes: { table: "like_requests", column: "from_uid", window: "1 minute", windowMs: 60_000, max: 40 },
  swipes: { table: "swipe_decisions", column: "user_id", window: "1 minute", windowMs: 60_000, max: 120 },
  reports: { table: "reports", column: "reporter_id", window: "1 hour", windowMs: 3_600_000, max: 5 },
  reviews: { table: "reviews", column: "from_uid", window: "1 hour", windowMs: 3_600_000, max: 10 },
} as const;

type LimitKind = keyof typeof LIMITS;

// The database count alone is a check-then-insert race: parallel requests all read the
// same count and all pass. Each request first takes a slot here, synchronously (before
// any await), so a burst cannot exceed the limit; the count below keeps it across restarts.
const windows = Object.fromEntries(
  Object.entries(LIMITS).map(([kind, limit]) => [kind, new SlidingWindowLimit(limit.max, limit.windowMs)]),
) as Record<LimitKind, SlidingWindowLimit>;

/** Per-user write limits (port of enforce_user_write_rate_limit). */
export async function assertRateLimit(kind: LimitKind, userId: string, db?: Queryable): Promise<void> {
  if (!windows[kind].take(userId)) throw tooMany("Too many actions, please slow down");
  const limit = LIMITS[kind];
  const timeColumn = kind === "swipes" ? "updated_at" : "created_at";
  const row = await queryOne<{ count: number }>(
    `select count(*)::int as count from ${limit.table}
     where ${limit.column} = $1 and ${timeColumn} >= now() - interval '${limit.window}'`,
    [userId],
    db,
  );
  if ((row?.count ?? 0) >= limit.max) throw tooMany("Too many actions, please slow down");
}

/** Other per-user actions without a table to count: accepting requests, link previews, uploads. */
export const actionLimits = {
  /** POST /api/requests/:id/accept */
  accepts: new SlidingWindowLimit(60, 60_000),
  /** POST /api/blocks */
  blocks: new SlidingWindowLimit(30, 60_000),
  /** GET /api/link/preview and POST /api/link/confirm */
  linking: new SlidingWindowLimit(20, 10 * 60_000),
  /** POST /api/chats/:id/images, short and daily window */
  chatImages: new SlidingWindowLimit(20, 10 * 60_000),
  chatImagesDaily: new SlidingWindowLimit(200, 24 * 60 * 60_000),
  /** POST /api/me/avatar */
  avatars: new SlidingWindowLimit(10, 60 * 60_000),
};

/** Test helper: forget every in-memory window. */
export function resetRateLimits(): void {
  for (const limit of Object.values(windows)) limit.clear();
  for (const limit of Object.values(actionLimits)) limit.clear();
}
