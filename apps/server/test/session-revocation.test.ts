import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { AuthSession } from '@pm/shared'
import { signAccessToken } from '../src/auth/tokens.js'
import { authHeaders, createTestContext, register, type TestContext } from './helpers.js'

let ctx: TestContext
const sockets: WebSocket[] = []

beforeEach(async () => {
  ctx = await createTestContext()
})

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close()
  await ctx.app.close()
  ctx.db.close()
})

async function me(session: AuthSession): Promise<number> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: '/me',
    headers: authHeaders(session),
  })
  return response.statusCode
}

async function listen(): Promise<number> {
  await ctx.app.listen({ port: 0, host: '127.0.0.1' })
  const address = ctx.app.server.address()
  if (!address || typeof address === 'string') throw new Error('server has no port')
  return address.port
}

function connect(port: number, token: string): { ws: WebSocket; closed: Promise<number> } {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/socket?token=${encodeURIComponent(token)}`)
  sockets.push(ws)
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
  return { ws, closed }
}

describe('session revocation reaches access tokens', () => {
  it('logout immediately invalidates the access token', async () => {
    const session = await register(ctx.app, 'alice')
    expect(await me(session)).toBe(200)

    const logout = await ctx.app.inject({
      method: 'POST',
      url: '/auth/logout',
      payload: { refreshToken: session.refreshToken },
    })
    expect(logout.statusCode).toBe(200)
    expect(await me(session)).toBe(401)
  })

  it('refresh rotation keeps the previous access token valid until it expires', async () => {
    const session = await register(ctx.app, 'alice')
    const refreshed = await ctx.app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    })
    expect(refreshed.statusCode).toBe(200)
    const rotated = refreshed.json<AuthSession>()

    // The client may still be holding the pre-refresh access token (and a live
    // socket opened with it); rotation alone must not sign it out.
    expect(await me(session)).toBe(200)
    expect(await me(rotated)).toBe(200)
  })

  it('replaying a retired refresh token invalidates every access token', async () => {
    const session = await register(ctx.app, 'alice')
    const refreshed = await ctx.app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    })
    const rotated = refreshed.json<AuthSession>()
    expect(await me(rotated)).toBe(200)

    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    })
    expect(replay.statusCode).toBe(401)
    expect(await me(session)).toBe(401)
    expect(await me(rotated)).toBe(401)
  })

  it('rejects an access token whose session does not exist', async () => {
    const session = await register(ctx.app, 'alice')
    const forged = signAccessToken(
      { userId: session.user.id, sessionId: 'no-such-session' },
      ctx.env.jwtSecret,
      900,
    )
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${forged}` },
    })
    expect(response.statusCode).toBe(401)
  })

  it('refuses a socket for a logged-out session', async () => {
    const session = await register(ctx.app, 'alice')
    await ctx.app.inject({
      method: 'POST',
      url: '/auth/logout',
      payload: { refreshToken: session.refreshToken },
    })
    const port = await listen()
    const { closed } = connect(port, session.accessToken)
    await expect(closed).resolves.toBe(4401)
  })

  it('closes a live socket when its session is logged out', async () => {
    const session = await register(ctx.app, 'alice')
    const port = await listen()
    const { ws, closed } = connect(port, session.accessToken)
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })

    await ctx.app.inject({
      method: 'POST',
      url: '/auth/logout',
      payload: { refreshToken: session.refreshToken },
    })
    await expect(closed).resolves.toBe(4401)
  })
})
