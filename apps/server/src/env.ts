import { randomBytes } from 'node:crypto'

export interface Env {
  port: number
  host: string
  nodeEnv: string
  tursoUrl: string
  tursoToken: string
  jwtSecret: string
  fcmServiceAccount: string
  bootstrapInvite: string
  /** BOOTSTRAP_INVITE plus any extra codes from BOOTSTRAP_INVITES, all seeded at startup. */
  bootstrapInvites: string[]
  accessTokenTtlSeconds: number
  refreshTokenTtlSeconds: number
  /**
   * Whether X-Forwarded-For may decide request.ip (rate-limit buckets).
   * Only safe behind a proxy that overwrites the header (e.g. Render);
   * on a directly exposed server any client could spoof a fresh IP per
   * request and walk around every IP rate limit. Default off.
   */
  trustProxy: boolean
}

const DEVELOPMENT_JWT_SECRET = 'development-only-insecure-secret-change-me'
const DEVELOPMENT_INVITE = 'FRIENDS2026'

/**
 * Invite codes that have appeared in this public repository (defaults,
 * examples, deployment blueprint). Anyone can read them, so they must never
 * admit an account in production; startup also deletes unused rows for them
 * that earlier versions may have seeded into the database.
 */
export const KNOWN_PUBLIC_INVITE_CODES: readonly string[] = [
  DEVELOPMENT_INVITE,
  `${DEVELOPMENT_INVITE}-2`,
  'change-me-invite-code',
]

const MIN_PRODUCTION_INVITE_LENGTH = 12
const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32

function missing(name: string): Error {
  return new Error(
    `Missing required environment variable ${name}. See apps/server/.env.example for the full list.`,
  )
}

function assertProductionInvite(code: string, name: string): void {
  if (KNOWN_PUBLIC_INVITE_CODES.includes(code)) {
    throw new Error(
      `${name} is set to an invite code published in this repository, so anyone could ` +
        'register with it. Set it to a long random code that is not committed anywhere.',
    )
  }
  if (code.length < MIN_PRODUCTION_INVITE_LENGTH) {
    throw new Error(
      `${name} must be at least ${MIN_PRODUCTION_INVITE_LENGTH} characters in production. ` +
        'Use a long random code and share it privately.',
    )
  }
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const nodeEnv = source.NODE_ENV ?? 'development'
  const isProduction = nodeEnv === 'production'

  let jwtSecret = source.JWT_SECRET ?? ''
  if (!jwtSecret) {
    if (isProduction) throw missing('JWT_SECRET')
    // Development only: a fixed secret so restarts do not invalidate local sessions.
    jwtSecret = DEVELOPMENT_JWT_SECRET
  } else if (isProduction) {
    if (jwtSecret === DEVELOPMENT_JWT_SECRET) {
      throw new Error('JWT_SECRET is set to the development placeholder. Generate a real secret.')
    }
    if (jwtSecret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
      throw new Error(
        `JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters in production.`,
      )
    }
  }

  const tursoUrl = source.TURSO_DATABASE_URL ?? ''
  const tursoToken = source.TURSO_AUTH_TOKEN ?? ''
  if (isProduction && tursoUrl && !tursoToken) throw missing('TURSO_AUTH_TOKEN')

  // Registration is invite-only and every new account joins the shared group,
  // so the invite code is effectively a password to the whole conversation.
  // Development keeps a convenient default; production must provide its own
  // secret code explicitly instead of silently seeding a published one.
  const configuredInvite = source.BOOTSTRAP_INVITE?.trim() ?? ''
  if (isProduction && !configuredInvite) throw missing('BOOTSTRAP_INVITE')
  const bootstrapInvite = configuredInvite || DEVELOPMENT_INVITE
  if (isProduction) assertProductionInvite(bootstrapInvite, 'BOOTSTRAP_INVITE')

  // Each invite admits one person. Development adds a numbered companion for
  // convenience; production only seeds extra codes listed explicitly, because
  // a predictable "<primary>-2" companion would let anyone who learns the
  // primary code register a second account.
  const extraInvites = (
    source.BOOTSTRAP_INVITES ?? (isProduction ? '' : `${bootstrapInvite}-2`)
  ).split(',')
  const bootstrapInvites = [...new Set(
    [bootstrapInvite, ...extraInvites].map((code) => code.trim()).filter(Boolean),
  )]
  if (isProduction) {
    for (const code of bootstrapInvites) assertProductionInvite(code, 'BOOTSTRAP_INVITES')
  }

  const trustProxyRaw = source.TRUST_PROXY?.trim().toLowerCase()
  if (trustProxyRaw !== undefined && !['true', '1', 'false', '0', ''].includes(trustProxyRaw)) {
    throw new Error('TRUST_PROXY must be true or false.')
  }

  return {
    trustProxy: trustProxyRaw === 'true' || trustProxyRaw === '1',
    port: Number(source.PORT ?? 8787),
    host: source.HOST ?? '0.0.0.0',
    nodeEnv,
    tursoUrl,
    tursoToken,
    jwtSecret,
    fcmServiceAccount: source.FCM_SERVICE_ACCOUNT_JSON ?? '',
    bootstrapInvite,
    bootstrapInvites,
    accessTokenTtlSeconds: 15 * 60,
    refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
  }
}

/** Random hex secret, used by the setup script and documented in the README. */
export function generateSecret(bytes = 32): string {
  return randomBytes(bytes).toString('hex')
}
