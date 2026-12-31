// WebSocket hub: pushes chat messages, matches and presence to every open
// client of a user (Telegram, VK and web sessions at the same time).
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { RealtimeCommand, RealtimeEvent } from "@unishare/shared";
import { resolveSession, validSessionIds } from "./auth/session";
import { query } from "./db";

/** Limits that keep one client from exhausting the process (tests lower some of them). */
export const REALTIME_LIMITS = {
  /** Open sockets per account; a further connection is refused with 429. */
  socketsPerUser: 8,
  /** Open sockets in total; beyond it new connections get 503. */
  socketsTotal: 10_000,
  /** Frames a socket may send per window; the rest of the window is ignored. */
  framesPerWindow: 40,
  /** Frames per window after which the socket is closed (1008): no real client gets here. */
  framesBeforeClose: 400,
  frameWindowMs: 10_000,
  /** One typing notice per chat per socket in this period reaches the listeners. */
  typingIntervalMs: 2_000,
  /** A client that does not read is cut off once this much is queued for it. */
  maxBufferedBytes: 1024 * 1024,
  /** How often open sockets are checked against the sessions table. */
  sessionCheckMs: 60_000,
};

interface Connection {
  userId: string;
  sessionId: string;
}

const sockets = new Map<string, Set<WebSocket>>();
const connections = new Map<WebSocket, Connection>();
const typingListeners = new Set<(userId: string, chatId: string) => void>();

/** Sockets whose app is minimized or in the background (Telegram keeps them open). */
const hiddenSockets = new WeakSet<WebSocket>();

/** Close codes the clients know: 4001 the session ended (sign in again), 4003 the account is disabled. */
export const CLOSE_SESSION_ENDED = 4001;
export const CLOSE_ACCOUNT_DISABLED = 4003;

/** True when the user has UniShare open on screen; notifications are then shown in-app. */
export function isConnected(userId: string): boolean {
  for (const socket of sockets.get(userId) ?? []) {
    if (!hiddenSockets.has(socket)) return true;
  }
  return false;
}

export function publish(userId: string, event: RealtimeEvent): void {
  const targets = sockets.get(userId);
  if (!targets) return;
  const payload = JSON.stringify(event);
  for (const socket of targets) {
    if (socket.readyState !== socket.OPEN) continue;
    // Back-pressure: a client that stopped reading must not grow the queue without bound.
    if (socket.bufferedAmount > REALTIME_LIMITS.maxBufferedBytes) {
      socket.terminate();
      continue;
    }
    socket.send(payload);
  }
}

/**
 * Closes every open socket of a user (after a ban). Their sessions are deleted
 * first, so the client's reconnect attempts are refused with 401.
 */
export function disconnectUser(userId: string): void {
  for (const socket of sockets.get(userId) ?? []) socket.close(CLOSE_ACCOUNT_DISABLED, "Account disabled");
}

/** Closes the sockets opened with these sessions (logout, unlinked sign-in method, sign out everywhere). */
export function disconnectSessions(sessionIds: Iterable<string>): void {
  const ended = new Set(sessionIds);
  if (!ended.size) return;
  for (const [socket, connection] of connections) {
    if (ended.has(connection.sessionId)) socket.close(CLOSE_SESSION_ENDED, "Session ended");
  }
}

/** Closes every socket of a user except those of one session (null: all of them). */
export function disconnectOtherSessions(userId: string, keepSessionId: string | null): void {
  for (const socket of sockets.get(userId) ?? []) {
    if (connections.get(socket)?.sessionId !== keepSessionId) socket.close(CLOSE_SESSION_ENDED, "Session ended");
  }
}

export function onTyping(listener: (userId: string, chatId: string) => void): void {
  typingListeners.add(listener);
}

/** Number of open sockets (admin health). */
export function realtimeStats(): { sockets: number; users: number } {
  return { sockets: connections.size, users: sockets.size };
}

async function setPresence(userId: string, isOnline: boolean): Promise<void> {
  await query(`update users set is_online = $2, last_seen = now() where uid = $1`, [userId, isOnline]).catch(() => undefined);
}

/** Closes sockets whose session was deleted or expired, or whose account is no longer active. */
export async function sweepEndedSessions(): Promise<number> {
  const ids = [...new Set([...connections.values()].map((connection) => connection.sessionId))];
  let closed = 0;
  for (let index = 0; index < ids.length; index += 2000) {
    const chunk = ids.slice(index, index + 2000);
    const valid = await validSessionIds(chunk);
    const ended = chunk.filter((id) => !valid.has(id));
    closed += ended.length;
    disconnectSessions(ended);
  }
  return closed;
}

function refuse(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function attachRealtime(server: Server): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/ws") {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get("token");
    // Node removes its own error listener before "upgrade": a reset while the
    // session is looked up would otherwise crash the process.
    const onSocketError = () => socket.destroy();
    socket.on("error", onSocketError);
    if (connections.size >= REALTIME_LIMITS.socketsTotal) return refuse(socket, "503 Service Unavailable");
    resolveSession(token)
      .then((session) => {
        if (!session) return refuse(socket, "401 Unauthorized");
        if (socket.destroyed) return;
        if ((sockets.get(session.userId)?.size ?? 0) >= REALTIME_LIMITS.socketsPerUser) return refuse(socket, "429 Too Many Requests");
        socket.removeListener("error", onSocketError);
        wss.handleUpgrade(request, socket, head, (ws) => {
          const userId = session.userId;
          const set = sockets.get(userId) ?? new Set();
          const firstConnection = set.size === 0;
          set.add(ws);
          sockets.set(userId, set);
          connections.set(ws, { userId, sessionId: session.sessionId });
          if (firstConnection) void setPresence(userId, true);

          let alive = true;
          ws.on("pong", () => (alive = true));
          const heartbeat = setInterval(() => {
            if (!alive) return ws.terminate();
            alive = false;
            ws.ping();
          }, 30_000);

          // Protocol errors (a frame above maxPayload, invalid UTF-8) close the socket;
          // without a listener the "error" event would crash the process.
          ws.on("error", () => ws.terminate());

          // Per-socket frame budget: a flood is dropped before it is parsed.
          let windowStart = Date.now();
          let frames = 0;
          const typedAt = new Map<string, number>();

          ws.on("message", (raw) => {
            const now = Date.now();
            if (now - windowStart >= REALTIME_LIMITS.frameWindowMs) {
              windowStart = now;
              frames = 0;
            }
            frames += 1;
            if (frames > REALTIME_LIMITS.framesBeforeClose) {
              if (frames === REALTIME_LIMITS.framesBeforeClose + 1) {
                ws.close(1008, "Too many messages");
                // A flooding client may never finish the close handshake.
                setTimeout(() => ws.terminate(), 1_000).unref();
              }
              return;
            }
            if (frames > REALTIME_LIMITS.framesPerWindow) return;

            let parsed: unknown;
            try {
              parsed = JSON.parse(raw.toString());
            } catch {
              return;
            }
            // Only objects are commands: `null`, numbers, strings and arrays are ignored.
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
            const command = parsed as RealtimeCommand;
            if (command.type === "ping" && ws.bufferedAmount <= REALTIME_LIMITS.maxBufferedBytes) ws.send(JSON.stringify({ type: "pong" }));
            if (command.type === "visibility") {
              if (command.visible) hiddenSockets.delete(ws);
              else hiddenSockets.add(ws);
            }
            if (command.type === "typing" && typeof command.chatId === "string" && command.chatId.length <= 64) {
              // The partner's indicator lasts a few seconds: more often than this adds nothing.
              if (now - (typedAt.get(command.chatId) ?? 0) < REALTIME_LIMITS.typingIntervalMs) return;
              if (typedAt.size >= 32) typedAt.clear();
              typedAt.set(command.chatId, now);
              for (const listener of typingListeners) listener(userId, command.chatId);
            }
          });

          ws.on("close", () => {
            clearInterval(heartbeat);
            connections.delete(ws);
            const current = sockets.get(userId);
            current?.delete(ws);
            if (current && current.size === 0) {
              sockets.delete(userId);
              void setPresence(userId, false);
            }
          });
        });
      })
      .catch(() => socket.destroy());
  });

  // A socket outlives the HTTP request that authenticated it: re-check the sessions periodically,
  // so an expired or deleted session (and anything the explicit disconnects missed) stops receiving.
  const sessionCheck = setInterval(() => void sweepEndedSessions().catch(() => undefined), REALTIME_LIMITS.sessionCheckMs);
  sessionCheck.unref();

  return () => {
    clearInterval(sessionCheck);
    for (const set of sockets.values()) for (const ws of set) ws.close(1001, "Server shutting down");
    wss.close();
  };
}
