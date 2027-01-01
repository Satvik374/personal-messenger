import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { WebSocket } from 'ws'
import { WebSocketServer } from 'ws'
import {
  parseClientEvent,
  WS_UNAUTHORIZED,
  type ServerEvent,
  type User,
} from '@pm/shared'
import { authenticateAccessToken, isSessionLive } from '../auth/session.js'
import { verifyAccessToken } from '../auth/tokens.js'
import type { Repo, UserRecord } from '../db/repo.js'
import type { PushService } from '../push/fcm.js'
import { createRateLimiter, type RateLimiter } from '../util/rate-limit.js'
import type { Hub } from './hub.js'

const MAX_BODY = 4000
const TYPING_THROTTLE_MS = 2000

/**
 * Websocket abuse bounds, keyed by user (not socket) so opening more
 * sockets does not multiply the allowance. Sends were unlimited: one
 * authenticated client could flood the database, every member's socket
 * and offline members' push notifications as fast as it could write
 * frames. 60 per 10s stays above the client's 50-message offline queue
 * flush while capping a flood at a trickle. The other frames are cheaper
 * but typing/read still cost a membership lookup (and read a database
 * write plus broadcast) each, so they share a 240/minute allowance —
 * far above the real client's ping (25s), typing (3s) and read traffic.
 */
const SEND_LIMIT = { windowMs: 10_000, max: 60 }
const FRAME_LIMIT = { windowMs: 60_000, max: 240 }

interface SocketLimiters {
  send: RateLimiter
  frame: RateLimiter
}

export interface SocketDeps {
  server: HttpServer
  repo: Repo
  hub: Hub
  push: PushService
  jwtSecret: string
  /** How often live sockets are pinged and their session revalidated. */
  sessionCheckMs?: number
}

const DEFAULT_SESSION_CHECK_MS = 60_000

function toUser(record: UserRecord): User {
  return {
    id: record.id,
    username: record.username,
    displayName: record.displayName,
    accent: record.accent,
    lastSeenAt: record.lastSeenAt,
  }
}

function send(socket: WebSocket, event: ServerEvent): void {
  if (socket.readyState !== 1) return
  try {
    socket.send(JSON.stringify(event))
  } catch {
    /* ignore: close handler cleans up */
  }
}

function preview(body: string): string {
  return body.length > 180 ? `${body.slice(0, 177)}...` : body
}

export function attachSocketServer(deps: SocketDeps): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  // One pair of limiters per server, shared by every socket: the buckets
  // are keyed by user id inside handleConnection.
  const limiters: SocketLimiters = {
    send: createRateLimiter(SEND_LIMIT),
    frame: createRateLimiter(FRAME_LIMIT),
  }

  deps.server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname !== '/socket') {
      socket.destroy()
      return
    }
    const claims = verifyAccessToken(url.searchParams.get('token') ?? '', deps.jwtSecret)
    wss.handleUpgrade(request, socket, head, (ws) => {
      // Completing the handshake then closing with 4401 lets clients distinguish
      // "your token is dead, sign in again" from a network failure.
      if (!claims) {
        ws.close(WS_UNAUTHORIZED, 'unauthorized')
        return
      }
      wss.emit('connection', ws, request)
    })
  })

  wss.on('connection', (ws, request) => {
    void handleConnection(ws, request, deps, limiters)
  })

  return wss
}

async function handleConnection(
  ws: WebSocket,
  request: IncomingMessage,
  deps: SocketDeps,
  limiters: SocketLimiters,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  // A well-formed token is not enough: its session chain must still be live,
  // so a logged-out session cannot reconnect with its last access token.
  const auth = await authenticateAccessToken(
    deps.repo,
    url.searchParams.get('token') ?? '',
    deps.jwtSecret,
  )
  if (!auth) {
    ws.close(WS_UNAUTHORIZED, 'unauthorized')
    return
  }
  const { user, claims } = auth

  const socketId = randomUUID()
  const conversations = await deps.repo.listConversations(user.id)
  const conversationIds = new Set(conversations.map((conversation) => conversation.id))

  deps.hub.add({ socketId, userId: user.id, socket: ws, conversationIds })

  const cursors: Record<string, number> = {}
  for (const conversation of conversations) {
    cursors[conversation.id] = conversation.lastMessage?.id ?? 0
  }
  send(ws, { t: 'ready', user: toUser(user), conversations, cursors })
  deps.hub.broadcastToConversations(conversationIds, {
    t: 'presence',
    userId: user.id,
    online: true,
    lastSeenAt: null,
  })

  // Presence is otherwise only fanned out when it changes, so tell the newcomer about
  // members who were already online; without this they stay "offline" until a change.
  const online = new Set(deps.hub.onlineUserIds())
  const announced = new Set<string>()
  for (const conversation of conversations) {
    for (const member of conversation.members) {
      if (member.id === user.id || announced.has(member.id) || !online.has(member.id)) continue
      announced.add(member.id)
      send(ws, { t: 'presence', userId: member.id, online: true, lastSeenAt: null })
    }
  }

  const typingTimers = new Map<string, number>()

  async function onFrame(raw: string): Promise<void> {
    const event = parseClientEvent(raw)
    if (!event) return

    if (event.t !== 'send' && !limiters.frame.check(user!.id)) {
      // Silently dropped: these frames have no clientId to fail, and an
      // error frame per excess frame would just be another flood.
      return
    }

    if (event.t === 'ping') {
      send(ws, { t: 'pong', ts: event.ts })
      return
    }

    if (event.t === 'typing') {
      if (!(await deps.repo.isMember(event.conversationId, user!.id))) return
      const previous = typingTimers.get(event.conversationId) ?? 0
      if (event.state && Date.now() - previous < TYPING_THROTTLE_MS) return
      typingTimers.set(event.conversationId, Date.now())
      deps.hub.broadcastToConversation(
        event.conversationId,
        { t: 'typing', conversationId: event.conversationId, userId: user!.id, state: event.state },
        socketId,
      )
      return
    }

    if (event.t === 'read') {
      if (!(await deps.repo.isMember(event.conversationId, user!.id))) return
      await deps.repo.markRead(event.conversationId, user!.id, event.messageId)
      deps.hub.broadcastToConversation(
        event.conversationId,
        {
          t: 'read',
          conversationId: event.conversationId,
          userId: user!.id,
          messageId: event.messageId,
        },
        socketId,
      )
      return
    }

    // event.t === 'send'
    if (!limiters.send.check(user!.id)) {
      // The clientId lets the client mark exactly this bubble failed
      // instead of retrying it into the same wall.
      send(ws, { t: 'error', code: 'RATE_LIMITED', clientId: event.clientId })
      return
    }
    const body = event.body.trim()
    if (!body || body.length > MAX_BODY) {
      send(ws, { t: 'error', code: 'VALIDATION', clientId: event.clientId })
      return
    }
    if (!(await deps.repo.isMember(event.conversationId, user!.id))) {
      send(ws, { t: 'error', code: 'NOT_A_MEMBER', clientId: event.clientId })
      return
    }

    const { message, duplicate } = await deps.repo.insertMessage({
      conversationId: event.conversationId,
      senderId: user!.id,
      body,
      clientId: event.clientId,
    })

    // The row is durable before anyone is told it exists, and the sender learns
    // the server id here, which is what resolves their optimistic bubble.
    send(ws, { t: 'ack', clientId: event.clientId, message })
    if (duplicate) return

    deps.hub.broadcastToConversation(event.conversationId, { t: 'msg', message }, socketId)

    const memberIds = await deps.repo.memberIds(event.conversationId)
    const offline = memberIds.filter((id) => id !== user!.id && !deps.hub.isOnline(id))
    if (offline.length === 0) return

    const tokens = await deps.repo.androidTokensForUsers(offline)
    if (tokens.length === 0) return
    void deps.push.sendMessage(
      tokens.map((entry) => entry.token),
      {
        title: user!.displayName,
        body: preview(body),
        conversationId: message.conversationId,
        messageId: message.id,
      },
    )
  }

  ws.on('message', (raw) => {
    void onFrame(raw.toString()).catch(() => {
      send(ws, { t: 'error', code: 'INTERNAL' })
    })
  })

  // A socket outlives its 15-minute access token, but not its session:
  // revalidate the session chain on a timer so logout and replay-revocation
  // close live sockets too. The same timer is the heartbeat — a socket that
  // misses a pong is dead (half-open TCP, sleeping phone) and is terminated
  // so presence does not claim its owner is online forever.
  let alive = true
  ws.on('pong', () => {
    alive = true
  })
  const sessionTimer = setInterval(() => {
    void (async () => {
      if (!alive) {
        ws.terminate()
        return
      }
      alive = false
      try {
        ws.ping()
      } catch {
        ws.terminate()
        return
      }
      if (!(await isSessionLive(deps.repo, claims.sid, user.id))) {
        ws.close(WS_UNAUTHORIZED, 'unauthorized')
      }
    })().catch(() => undefined)
  }, deps.sessionCheckMs ?? DEFAULT_SESSION_CHECK_MS)
  sessionTimer.unref()

  ws.on('error', () => {
    ws.close()
  })

  ws.on('close', () => {
    clearInterval(sessionTimer)
    void (async () => {
      deps.hub.remove(socketId)
      const seenAt = Date.now()
      await deps.repo.setLastSeen(user.id, seenAt)
      if (!deps.hub.isOnline(user.id)) {
        deps.hub.broadcastToConversations(conversationIds, {
          t: 'presence',
          userId: user.id,
          online: false,
          lastSeenAt: seenAt,
        })
      }
    })()
  })
}
