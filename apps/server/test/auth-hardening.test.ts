import { afterEach, describe, expect, it } from 'vitest'
import { DUMMY_PASSWORD_HASH, verifyPassword } from '../src/auth/password.js'
import { loadEnv } from '../src/env.js'
import { createRateLimiter } from '../src/util/rate-limit.js'
import { createTestContext, type TestContext } from './helpers.js'

let ctx: TestContext | undefined

afterEach(async () => {
  await ctx?.app.close()
  ctx = undefined
})

describe('auth hardening', () => {
  it('dummy hash is a real scrypt hash that no password matches', async () => {
    expect(DUMMY_PASSWORD_HASH).toMatch(/^scrypt\$16384\$8\$1\$/)
    expect(await verifyPassword('password123', DUMMY_PASSWORD_HASH)).toBe(false)
  })

  it('unknown username login pays the scrypt cost and matches wrong-password reply', async () => {
    ctx = await createTestContext()
    const started = Date.now()
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'nosuchuser', password: 'password123' },
    })
    const elapsed = Date.now() - started
    expect(unknown.statusCode).toBe(401)
    // scrypt N=16384 takes tens of ms; the old code answered in ~1ms,
    // revealing the username was unregistered.
    expect(elapsed).toBeGreaterThanOrEqual(20)
  })

  it('refresh is rate limited per IP', async () => {
    ctx = await createTestContext()
    let last = 0
    for (let i = 0; i < 31; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/auth/refresh',
        payload: { refreshToken: 'x'.repeat(20) },
      })
      last = res.statusCode
      if (i < 30) expect(res.statusCode).toBe(401)
    }
    expect(last).toBe(429)
  })

  it('login is rate limited per username across IPs', async () => {
    ctx = await createTestContext()
    let last = 0
    for (let i = 0; i < 21; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/auth/login',
        remoteAddress: `10.0.0.${i + 1}`,
        payload: { username: 'TargetUser', password: 'wrong-password' },
      })
      last = res.statusCode
    }
    expect(last).toBe(429)
  })

  it('spoofed X-Forwarded-For does not reset the IP login limit by default', async () => {
    ctx = await createTestContext()
    let last = 0
    for (let i = 0; i < 11; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
        payload: { username: `user${i}`, password: 'wrong-password' },
      })
      last = res.statusCode
    }
    expect(last).toBe(429)
  })

  it('TRUST_PROXY parses strictly and defaults off', () => {
    const base = { NODE_ENV: 'test', JWT_SECRET: 'x', BOOTSTRAP_INVITE: 'TEST-INVITE' }
    expect(loadEnv(base as NodeJS.ProcessEnv).trustProxy).toBe(false)
    expect(loadEnv({ ...base, TRUST_PROXY: 'true' } as NodeJS.ProcessEnv).trustProxy).toBe(true)
    expect(() =>
      loadEnv({ ...base, TRUST_PROXY: 'yes' } as NodeJS.ProcessEnv),
    ).toThrow(/TRUST_PROXY/)
  })

  it('rate limiter buckets stay bounded under key spam', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, maxBuckets: 100 })
    for (let i = 0; i < 500; i++) limiter.check(`key-${i}`)
    // Oldest keys were evicted, so key-0 is allowed again instead of the
    // map holding all 500 buckets.
    expect(limiter.check('key-0')).toBe(true)
    // A recent key is still tracked and limited.
    expect(limiter.check('key-499')).toBe(false)
  })
})
