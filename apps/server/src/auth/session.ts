import type { Repo, SessionRecord, UserRecord } from '../db/repo.js'
import { verifyAccessToken, type AccessClaims } from './tokens.js'

/**
 * Refresh rotation retires the old session row and links it to its replacement
 * via `replaced_by`, so one sign-in is a chain of session rows. An access
 * token names the row that existed when it was minted; it stays valid while
 * following that chain ends at a live row. Logout and replay-revocation end
 * the chain with no live row, which is what makes revocation reach access
 * tokens and live sockets instead of only the refresh token.
 */
const MAX_CHAIN_LENGTH = 10_000

/** Follows `replaced_by` links to the current row of a session chain. */
export async function resolveSessionChain(
  repo: Repo,
  sessionId: string,
): Promise<SessionRecord | null> {
  const seen = new Set<string>()
  let current = await repo.findSessionById(sessionId)
  while (current?.replacedBy) {
    if (seen.has(current.id) || seen.size >= MAX_CHAIN_LENGTH) return null
    seen.add(current.id)
    current = await repo.findSessionById(current.replacedBy)
  }
  return current
}

/** True while the chain starting at `sessionId` ends at a live row for `userId`. */
export async function isSessionLive(
  repo: Repo,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const terminal = await resolveSessionChain(repo, sessionId)
  return Boolean(
    terminal &&
      terminal.userId === userId &&
      terminal.revokedAt === null &&
      terminal.expiresAt > Date.now(),
  )
}

/** Revokes the presented row and the live end of its chain (logout). */
export async function revokeSessionChain(repo: Repo, sessionId: string): Promise<void> {
  const terminal = await resolveSessionChain(repo, sessionId)
  await repo.revokeSession(sessionId)
  if (terminal && terminal.id !== sessionId) await repo.revokeSession(terminal.id)
}

export interface AuthenticatedAccess {
  user: UserRecord
  claims: AccessClaims
}

/**
 * Verifies an access token *and* that its session chain is still live, so a
 * logged-out or replay-revoked session stops working immediately instead of
 * at access-token expiry. `ignoreExpiration` is for revalidating a socket
 * that was authenticated when it connected: sockets already outlive the
 * 15-minute access token, but they must not outlive the session.
 */
export async function authenticateAccessToken(
  repo: Repo,
  token: string,
  jwtSecret: string,
  options: { ignoreExpiration?: boolean } = {},
): Promise<AuthenticatedAccess | null> {
  const claims = verifyAccessToken(token, jwtSecret, options)
  if (!claims) return null
  if (!(await isSessionLive(repo, claims.sid, claims.sub))) return null
  const user = await repo.findUserById(claims.sub)
  if (!user) return null
  return { user, claims }
}
