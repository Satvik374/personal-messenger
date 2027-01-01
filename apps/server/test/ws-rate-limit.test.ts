import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { AuthSession, ClientEvent, ServerEvent } from '@pm/shared'
import { createTestContext, register, type TestContext } from './helpers.js'

interface TestClient {
  events: ServerEvent[]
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
    const client: TestClient = {
      events,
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

async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function setUpTwoUsers(): Promise<{
  alice: AuthSession
  bob: AuthSession
  groupId: string
}> {
  await ctx.repo.ensureInvite('INV-A', null)
  await ctx.repo.ensureInvite('INV-B', null)
  const alice = await register(ctx.app, 'alice', 'INV-A')
  const bob = await register(ctx.app, 'bob', 'INV-B')
  const conversations = await ctx.repo.listConversations(alice.user.id)
  return { alice, bob, groupId: conversations[0]!.id }
}

const acks = (client: TestClient) => client.events.filter((event) => event.t === 'ack')
const errors = (client: TestClient) => client.events.filter((event) => event.t === 'error')

describe('websocket rate limits', () => {
  it('caps message sends per user and rejects the excess without storing it', async () => {
    const { alice, bob, groupId } = await setUpTwoUsers()
    const aliceSocket = await connect(alice.accessToken)
    const bobSocket = await connect(bob.accessToken)
    await waitUntil(
      () => aliceSocket.events.some((e) => e.t === 'ready') && bobSocket.events.some((e) => e.t === 'ready'),
      'ready frames',
    )

    // 61 sends inside the window: the first 60 are the allowance (above the
    // client's 50-message offline queue flush), the 61st must be refused.
    for (let i = 0; i < 61; i += 1) {
      aliceSocket.send({ t: 'send', clientId: `flood-${i}`, conversationId: groupId, body: `m${i}` })
    }
    await waitUntil(() => acks(aliceSocket).length + errors(aliceSocket).length >= 61, '61 replies')

    expect(acks(aliceSocket)).toHaveLength(60)
    expect(errors(aliceSocket)).toEqual([
      { t: 'error', code: 'RATE_LIMITED', clientId: 'flood-60' },
    ])

    // The refused message was neither stored nor broadcast.
    const stored = await ctx.repo.getMessages(groupId, { limit: 200 })
    expect(stored.messages).toHaveLength(60)
    await waitUntil(
      () => bobSocket.events.filter((e) => e.t === 'msg').length >= 60,
      '60 broadcasts',
    )
    expect(bobSocket.events.filter((e) => e.t === 'msg')).toHaveLength(60)

    // The limit is per user: bob can still send while alice is capped.
    bobSocket.send({ t: 'send', clientId: 'bob-1', conversationId: groupId, body: 'still here' })
    await waitUntil(() => acks(bobSocket).length >= 1, 'bob ack')
    expect(errors(bobSocket)).toHaveLength(0)
  })

  it('shares the send allowance across all sockets of one user', async () => {
    const { alice, groupId } = await setUpTwoUsers()
    const first = await connect(alice.accessToken)
    const second = await connect(alice.accessToken)
    await waitUntil(
      () => first.events.some((e) => e.t === 'ready') && second.events.some((e) => e.t === 'ready'),
      'ready frames',
    )

    // Opening a second socket must not double the allowance.
    for (let i = 0; i < 30; i += 1) {
      first.send({ t: 'send', clientId: `a-${i}`, conversationId: groupId, body: `a${i}` })
      second.send({ t: 'send', clientId: `b-${i}`, conversationId: groupId, body: `b${i}` })
    }
    await waitUntil(() => acks(first).length + acks(second).length >= 60, '60 acks')

    second.send({ t: 'send', clientId: 'one-too-many', conversationId: groupId, body: 'x' })
    await waitUntil(() => errors(second).length >= 1, 'rate limited error')
    expect(errors(second)).toEqual([
      { t: 'error', code: 'RATE_LIMITED', clientId: 'one-too-many' },
    ])
  })

  it('caps read/typing/ping frames so they cannot flood the database', async () => {
    const { alice, bob, groupId } = await setUpTwoUsers()
    const aliceSocket = await connect(alice.accessToken)
    const bobSocket = await connect(bob.accessToken)
    await waitUntil(
      () => aliceSocket.events.some((e) => e.t === 'ready') && bobSocket.events.some((e) => e.t === 'ready'),
      'ready frames',
    )

    // Each read frame is a database write plus a broadcast; 241 of them
    // inside a minute must stop at the 240 allowance.
    for (let i = 0; i < 241; i += 1) {
      aliceSocket.send({ t: 'read', conversationId: groupId, messageId: i + 1 })
    }
    const readCount = () => bobSocket.events.filter((e) => e.t === 'read').length
    await waitUntil(() => readCount() >= 240, '240 read broadcasts')
    // Give a wrongly-forwarded 241st frame time to arrive before asserting.
    await new Promise((r) => setTimeout(r, 300))
    expect(readCount()).toBe(240)
  })
})
