import { describe, expect, it } from 'vitest'
import { createLocalDb } from '../src/db/client.js'
import { migrate } from '../src/db/migrate.js'
import { Repo } from '../src/db/repo.js'
import { KNOWN_PUBLIC_INVITE_CODES, loadEnv } from '../src/env.js'

const PRODUCTION_BASE = {
  NODE_ENV: 'production',
  JWT_SECRET: 'a'.repeat(64),
} as unknown as NodeJS.ProcessEnv

function productionEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...PRODUCTION_BASE, ...extra } as unknown as NodeJS.ProcessEnv
}

describe('production invite configuration', () => {
  it('refuses to start without an explicit invite code', () => {
    expect(() => loadEnv(productionEnv({}))).toThrow(/BOOTSTRAP_INVITE/)
  })

  it('refuses invite codes published in the repository', () => {
    for (const code of KNOWN_PUBLIC_INVITE_CODES) {
      expect(() => loadEnv(productionEnv({ BOOTSTRAP_INVITE: code }))).toThrow(
        /published in this repository/,
      )
    }
  })

  it('refuses a published code hiding in the extra invites', () => {
    expect(() =>
      loadEnv(
        productionEnv({
          BOOTSTRAP_INVITE: 'a-long-secret-invite-code',
          BOOTSTRAP_INVITES: 'another-long-secret-code,FRIENDS2026-2',
        }),
      ),
    ).toThrow(/published in this repository/)
  })

  it('refuses short invite codes', () => {
    expect(() => loadEnv(productionEnv({ BOOTSTRAP_INVITE: 'short-code' }))).toThrow(
      /at least 12 characters/,
    )
  })

  it('does not derive a predictable companion code in production', () => {
    const env = loadEnv(productionEnv({ BOOTSTRAP_INVITE: 'a-long-secret-invite-code' }))
    expect(env.bootstrapInvites).toEqual(['a-long-secret-invite-code'])
  })

  it('seeds explicitly listed extra codes in production', () => {
    const env = loadEnv(
      productionEnv({
        BOOTSTRAP_INVITE: 'a-long-secret-invite-code',
        BOOTSTRAP_INVITES: 'second-long-secret-code, third-long-secret-code',
      }),
    )
    expect(env.bootstrapInvites).toEqual([
      'a-long-secret-invite-code',
      'second-long-secret-code',
      'third-long-secret-code',
    ])
  })

  it('refuses a short or placeholder JWT secret in production', () => {
    const invite = { BOOTSTRAP_INVITE: 'a-long-secret-invite-code' }
    expect(() => loadEnv(productionEnv({ ...invite, JWT_SECRET: 'too-short' }))).toThrow(
      /JWT_SECRET must be at least 32 characters/,
    )
    expect(() =>
      loadEnv(
        productionEnv({
          ...invite,
          JWT_SECRET: 'development-only-insecure-secret-change-me',
        }),
      ),
    ).toThrow(/development placeholder/)
  })

  it('keeps the convenient defaults outside production', () => {
    const env = loadEnv({ NODE_ENV: 'development' } as unknown as NodeJS.ProcessEnv)
    expect(env.bootstrapInvites).toEqual(['FRIENDS2026', 'FRIENDS2026-2'])
  })
})

describe('revoking published invite codes', () => {
  it('deletes unused known codes but keeps consumed and custom invites', async () => {
    const db = createLocalDb(':memory:')
    try {
      await migrate(db)
      const repo = new Repo(db)
      await repo.ensureInvite('FRIENDS2026', null)
      await repo.ensureInvite('FRIENDS2026-2', null)
      await repo.ensureInvite('a-long-secret-invite-code', null)
      // Simulate the companion code having already admitted a real account.
      await repo.createUser({
        id: 'user-1',
        username: 'friend',
        displayName: 'Friend',
        passwordHash: 'unused-in-this-test',
        accent: '#000000',
      })
      expect(await repo.consumeInvite('FRIENDS2026-2', 'user-1')).toBe(true)

      const removed = await repo.deleteUnusedInvites(KNOWN_PUBLIC_INVITE_CODES)

      expect(removed).toBe(1)
      expect(await repo.findInvite('FRIENDS2026')).toBeNull()
      expect((await repo.findInvite('FRIENDS2026-2'))?.usedBy).toBe('user-1')
      expect(await repo.findInvite('a-long-secret-invite-code')).not.toBeNull()
    } finally {
      db.close()
    }
  })
})
