import type { FastifyRequest } from 'fastify'
import { errors } from '../util/errors.js'
import type { Repo, UserRecord } from '../db/repo.js'
import { authenticateAccessToken } from './session.js'

export async function requireUser(
  request: FastifyRequest,
  repo: Repo,
  jwtSecret: string,
): Promise<UserRecord> {
  const header = request.headers.authorization
  if (!header || !header.startsWith('Bearer ')) throw errors.unauthorized()
  const auth = await authenticateAccessToken(repo, header.slice('Bearer '.length), jwtSecret)
  if (!auth) throw errors.unauthorized('TOKEN_INVALID')
  return auth.user
}
