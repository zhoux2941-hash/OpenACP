import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { TokenStore } from '../auth/token-store.js'
import { createApiServer } from '../server.js'
import type { ApiServerInstance } from '../server.js'
import { ExchangeCodeBodySchema } from '../schemas/auth.js'
import { issueTokenFromStore } from '../routes/auth.js'
import { AuthError } from '../middleware/error-handler.js'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const SECRET = 'test-secret-token-exchange'
const JWT_SECRET = 'test-jwt-secret-32charslong!!!!!'

describe('POST /exchange', () => {
  let server: ApiServerInstance
  let store: TokenStore
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-exchange-test-'))
    const tokensPath = path.join(tmpDir, 'tokens.json')
    store = new TokenStore(tokensPath)
    await store.load()

    server = await createApiServer({
      port: 0,
      host: '127.0.0.1',
      getSecret: () => SECRET,
      getJwtSecret: () => JWT_SECRET,
      tokenStore: store,
    })

    // Register exchange endpoint with no auth — mirrors production setup in index.ts
    server.registerPlugin('/api/v1/auth', async (app) => {
      app.post('/exchange', async (request, reply) => {
        const body = ExchangeCodeBodySchema.parse(request.body)
        const result = store.exchangeCode(body.code)
        if (!result.ok) {
          const errorMap: Record<string, [string, string]> = {
            not_found: ['CODE_INVALID', 'Code is invalid'],
            used: ['CODE_USED', 'Code has already been used'],
            expired: ['CODE_EXPIRED', 'Code has expired'],
            revoked: ['CODE_REVOKED', 'Code has been revoked'],
          }
          const [code, message] = errorMap[result.reason]
          throw new AuthError(code, message, 401)
        }
        const tokenInfo = issueTokenFromStore(store, {
          role: result.code.role,
          name: result.code.name,
          expire: result.code.expire,
          scopes: result.code.scopes,
        }, JWT_SECRET)
        return reply.send(tokenInfo)
      })
    }, { auth: false })

    await server.app.ready()
  })

  afterEach(async () => {
    await server.stop()
    await store.flush()
    store.destroy()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('returns JWT on valid code', async () => {
    // Create a one-time code directly via token store
    const created = store.createCode({ role: 'operator', name: 'cli-session', expire: '24h' })

    const res = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { code: created.code },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.accessToken).toBeDefined()
    expect(typeof body.accessToken).toBe('string')
    expect(body.tokenId).toMatch(/^tok_/)
    expect(body.expiresAt).toBeDefined()
    expect(body.refreshDeadline).toBeDefined()
  })

  it('returns CODE_INVALID for unknown code', async () => {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { code: 'a'.repeat(32) },
    })

    expect(res.statusCode).toBe(401)
    const body = res.json()
    expect(body.error.code).toBe('CODE_INVALID')
  })

  it('returns CODE_USED for already-used code', async () => {
    // Create a code and exchange it once to mark it as used
    const created = store.createCode({ role: 'admin', name: 'one-time', expire: '24h' })

    const first = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { code: created.code },
    })
    expect(first.statusCode).toBe(200)

    // Second exchange must fail with CODE_USED
    const second = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { code: created.code },
    })
    expect(second.statusCode).toBe(401)
    const body = second.json()
    expect(body.error.code).toBe('CODE_USED')
  })

  it('returns CODE_EXPIRED for expired code', async () => {
    const realNow = Date.now()
    const created = store.createCode({ role: 'operator', name: 'expiry-test', expire: '24h' })

    const expiredTime = realNow + 30 * 60 * 1000 + 1_000
    vi.spyOn(Date, 'now').mockReturnValue(expiredTime)
    try {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/exchange',
        payload: { code: created.code },
      })

      expect(res.statusCode).toBe(401)
      const body = res.json()
      expect(body.error.code).toBe('CODE_EXPIRED')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('returns CODE_REVOKED for revoked code', async () => {
    const created = store.createCode({ role: 'operator', name: 'revoke-test', expire: '24h' })
    store.revokeCode(created.code)

    const res = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { code: created.code },
    })

    expect(res.statusCode).toBe(401)
    const body = res.json()
    expect(body.error.code).toBe('CODE_REVOKED')
  })

  it('exchange response includes identitySecret as 32-char hex', async () => {
    const created = store.createCode({ role: 'operator', name: 'secret-test', expire: '24h' })

    const res = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { code: created.code },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.identitySecret).toBeDefined()
    expect(body.identitySecret).toMatch(/^[0-9a-f]{32}$/)
  })
})
