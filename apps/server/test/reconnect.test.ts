import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { AuthSession, ClientEvent, ServerEvent } from '@pm/shared'
import { authHeaders, createTestContext, register, type TestContext } from './helpers.js'

interface TestClient {
  closed: Promise<number>
  waitFor<T extends ServerEvent['t']>(
    type: T,
    predicate?: (event: Extract<ServerEvent, { t: T }>) => boolean,
  ): Promise<Extract<ServerEvent, { t: T }>>
  send(event: ClientEvent): void
  close(): void
}

let ctx: TestContext
let port: number
const open: TestClient[] = []

beforeEach(async () => {
  ctx = await createTestContext()
  await ctx.app.listen({ port: 0, host: '127.0.0.1' })
  const address = ctx.app.server.address()
  if (!address || typeof address === 'string') throw new Error('server has no port')
  port = address.port
})

afterEach(async () => {
  for (const client of open.splice(0)) client.close()
  await ctx.app.close()
  ctx.db.close()
})

function connect(token: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket?token=${encodeURIComponent(token)}`)
    const events: ServerEvent[] = []
    const closeState = { code: -1 }

    const closed = new Promise<number>((res) => {
      ws.on('close', (code) => {
        closeState.code = code
        res(code)
      })
    })

    const client: TestClient = {
      closed,
      async waitFor(type, predicate) {
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const found = events.find(
            (event) =>
              event.t === type &&
              (!predicate || predicate(event as Extract<ServerEvent, { t: typeof type }>))
          )
          if (found) return found as Extract<ServerEvent, { t: typeof type }>
          if (closeState.code !== -1) {
            throw new Error(`socket closed with ${closeState.code} while waiting for ${type}`)
          }
          await new Promise((r) => setTimeout(r, 10))
        }
        throw new Error(`timed out waiting for ${type}`)
      },
      send(event) {
        ws.send(JSON.stringify(event))
      },
      close() {
        if (ws.readyState <= WebSocket.OPEN) ws.close()
      },
    }

    ws.on('message', (raw) => {
      events.push(JSON.parse(raw.toString()) as ServerEvent)
    })
    ws.on('open', () => {
      open.push(client)
      resolve(client)
    })
    ws.on('error', reject)
  })
}

async function setUpUsers(): Promise<{ alice: AuthSession; bob: AuthSession; groupId: string }> {
  await ctx.repo.ensureInvite('INV-A', null)
  await ctx.repo.ensureInvite('INV-B', null)
  const alice = await register(ctx.app, 'alice', 'INV-A')
  const bob = await register(ctx.app, 'bob', 'INV-B')
  const conversations = await ctx.repo.listConversations(alice.user.id)
  return { alice, bob, groupId: conversations[0]!.id }
}

describe('reconnect catch-up', () => {
  it('uses /sync for an open chat and the conversation list after a reconnect', async () => {
    const { alice, bob, groupId } = await setUpUsers()

    const bobBefore = await connect(bob.accessToken)
    const readyBefore = await bobBefore.waitFor('ready')
    const oldCursor = readyBefore.cursors[groupId] ?? 0
    bobBefore.close()
    await bobBefore.closed

    const aliceSocket = await connect(alice.accessToken)
    await aliceSocket.waitFor('ready')
    aliceSocket.send({ t: 'send', clientId: 'away-1', conversationId: groupId, body: 'while away 1' })
    const first = await aliceSocket.waitFor('ack', (event) => event.clientId === 'away-1')
    aliceSocket.send({ t: 'send', clientId: 'away-2', conversationId: groupId, body: 'while away 2' })
    const second = await aliceSocket.waitFor('ack', (event) => event.clientId === 'away-2')

    const bobAfter = await connect(bob.accessToken)
    const readyAfter = await bobAfter.waitFor('ready')
    const group = readyAfter.conversations.find((conversation) => conversation.id === groupId)
    expect(group?.lastMessage?.body).toBe('while away 2')
    expect(group?.unreadCount).toBe(2)
    expect(group?.lastMessage?.id).toBe(second.message.id)
    expect(second.message.id).toBeGreaterThan(first.message.id)

    // Open chat: last known message for this conversation.
    const openSync = await ctx.app.inject({
      method: 'GET',
      url: `/sync?since=${oldCursor}&conversationId=${groupId}`,
      headers: authHeaders(bob),
    })
    expect(openSync.statusCode).toBe(200)
    const openBody = openSync.json<{ messages: { body: string }[]; cursor: number; reset: boolean }>()
    expect(openBody.messages.map((message) => message.body)).toEqual(['while away 1', 'while away 2'])
    expect(openBody.cursor).toBe(second.message.id)
    expect(openBody.reset).toBe(false)

    // Conversation list scope: no conversationId means every conversation the user is in.
    const listSync = await ctx.app.inject({
      method: 'GET',
      url: `/sync?since=${oldCursor}`,
      headers: authHeaders(bob),
    })
    expect(listSync.statusCode).toBe(200)
    const listBody = listSync.json<{ messages: { body: string }[]; cursor: number; reset: boolean }>()
    expect(listBody.messages.map((message) => message.body)).toEqual(['while away 1', 'while away 2'])
    expect(listBody.cursor).toBe(second.message.id)
    expect(listBody.reset).toBe(false)
  })

  it('resets a stale cursor for one conversation and for the whole list', async () => {
    const { alice, bob, groupId } = await setUpUsers()
    const first = await ctx.repo.insertMessage({
      conversationId: groupId,
      senderId: alice.user.id,
      body: 'one',
      clientId: 'stale-1',
    })
    const second = await ctx.repo.insertMessage({
      conversationId: groupId,
      senderId: alice.user.id,
      body: 'two',
      clientId: 'stale-2',
    })
    const staleSince = second.message.id + 100

    const openSync = await ctx.app.inject({
      method: 'GET',
      url: `/sync?since=${staleSince}&conversationId=${groupId}`,
      headers: authHeaders(bob),
    })
    expect(openSync.statusCode).toBe(200)
    const openBody = openSync.json<{ messages: { id: number }[]; cursor: number; reset: boolean }>()
    expect(openBody.reset).toBe(true)
    expect(openBody.messages.map((message) => message.id)).toEqual([first.message.id, second.message.id])
    expect(openBody.cursor).toBe(second.message.id)

    const listSync = await ctx.app.inject({
      method: 'GET',
      url: `/sync?since=${staleSince}`,
      headers: authHeaders(bob),
    })
    expect(listSync.statusCode).toBe(200)
    const listBody = listSync.json<{ messages: { id: number }[]; cursor: number; reset: boolean }>()
    expect(listBody.reset).toBe(true)
    expect(listBody.messages.map((message) => message.id)).toEqual([first.message.id, second.message.id])
    expect(listBody.cursor).toBe(second.message.id)
  })

  it('returns reset false when the cursor is zero and the server has no messages', async () => {
    const { bob, groupId } = await setUpUsers()
    const sync = await ctx.app.inject({
      method: 'GET',
      url: `/sync?since=0&conversationId=${groupId}`,
      headers: authHeaders(bob),
    })
    expect(sync.statusCode).toBe(200)
    expect(sync.json<{ messages: unknown[]; hasMore: boolean; cursor: number; reset: boolean }>()).toEqual({
      messages: [],
      hasMore: false,
      cursor: 0,
      reset: false,
    })
  })
})
