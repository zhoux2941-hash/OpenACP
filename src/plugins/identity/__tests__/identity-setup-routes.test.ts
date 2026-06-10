import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import { createApiServer } from '../../api-server/server.js'
import { TokenStore } from '../../api-server/auth/token-store.js'
import { IdentityServiceImpl } from '../identity-service.js'
import type { IdentityStore } from '../store/identity-store.js'
import type { UserRecord, IdentityRecord, IdentityId } from '../types.js'
import { signToken } from '../../api-server/auth/jwt.js'
import { registerSetupRoutes } from '../routes/setup.js'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const JWT_SECRET = 'test-jwt-secret-32charslong!!!!!'
const API_SECRET = 'a'.repeat(64)

// ─── In-memory identity store — mirrors the pattern in identity-service.test.ts ───

function createMemoryStore(): IdentityStore {
  const users = new Map<string, UserRecord>()
  const identities = new Map<string, IdentityRecord>()
  const usernameIdx = new Map<string, string>()
  const sourceIdx = new Map<string, IdentityId>()

  return {
    getUser: async (id) => users.get(id),
    putUser: async (record) => { users.set(record.userId, record) },
    deleteUser: async (id) => { users.delete(id) },
    listUsers: async (filter) => {
      let all = [...users.values()]
      if (filter?.role) all = all.filter((u) => u.role === filter.role)
      if (filter?.source) {
        all = all.filter((u) => u.identities.some((id) => id.startsWith(`${filter.source}:`)))
      }
      return all
    },
    getIdentity: async (id) => identities.get(id),
    putIdentity: async (record) => { identities.set(record.identityId, record) },
    deleteIdentity: async (id) => { identities.delete(id) },
    getIdentitiesForUser: async (userId) => {
      const user = users.get(userId)
      if (!user) return []
      return user.identities
        .map((id) => identities.get(id))
        .filter((r): r is IdentityRecord => r !== undefined)
    },
    getUserIdByUsername: async (username) => usernameIdx.get(username.toLowerCase()),
    getIdentityIdBySource: async (source, platformId) =>
      sourceIdx.get(`${source}/${platformId}`),
    setUsernameIndex: async (username, userId) => { usernameIdx.set(username.toLowerCase(), userId) },
    deleteUsernameIndex: async (username) => { usernameIdx.delete(username.toLowerCase()) },
    setSourceIndex: async (source, platformId, identityId) => {
      sourceIdx.set(`${source}/${platformId}`, identityId)
    },
    deleteSourceIndex: async (source, platformId) => {
      sourceIdx.delete(`${source}/${platformId}`)
    },
    getUserCount: async () => users.size,
  }
}

describe('POST /identity/setup', () => {
  let server: Awaited<ReturnType<typeof createApiServer>>
  let tokenStore: TokenStore
  let identityService: IdentityServiceImpl
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-setup-test-'))
    const tokensFile = path.join(tmpDir, 'tokens.json')
    tokenStore = new TokenStore(tokensFile)
    await tokenStore.load()

    const memStore = createMemoryStore()
    identityService = new IdentityServiceImpl(memStore, () => {})

    server = await createApiServer({
      port: 0,
      host: '127.0.0.1',
      getSecret: () => API_SECRET,
      getJwtSecret: () => JWT_SECRET,
      tokenStore,
    })

    server.registerPlugin('/api/v1/identity', async (app) => {
      registerSetupRoutes(app, { service: identityService, tokenStore })
    })

    await server.app.ready()
  })

  afterEach(async () => {
    if (server) {
      await server.app.close()
    }
    tokenStore.destroy()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  /** Creates a stored token and returns its JWT + the stored token record. */
  function makeToken(name: string) {
    const stored = tokenStore.create({ role: 'member', name, expire: '1h' })
    const jwt = signToken(
      { sub: stored.id, role: 'member', rfd: Date.now() / 1000 + 86400 },
      JWT_SECRET,
      '1h',
    )
    return { stored, jwt }
  }

  // ─── Path 2: identitySecret re-link ───

  it('re-links new token to existing user via identitySecret', async () => {
    // Set up: old token with a linked user
    const { stored: oldToken, jwt: _oldJwt } = makeToken('old-token')
    const { user } = await identityService.createUserWithIdentity({
      displayName: 'Alice',
      source: 'api',
      platformId: oldToken.id,
    })
    tokenStore.setUserId(oldToken.id, user.userId)

    // New token — not yet linked
    const { stored: newToken, jwt: newJwt } = makeToken('new-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${newJwt}` },
      payload: { identitySecret: oldToken.identitySecret },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.displayName).toBe('Alice')
    expect(body.userId).toBe(user.userId)

    // New token must now be associated with the same user
    expect(tokenStore.getUserId(newToken.id)).toBe(user.userId)
  })

  it('returns 401 for unknown identitySecret', async () => {
    const { jwt } = makeToken('any-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { identitySecret: 'deadbeefdeadbeefdeadbeefdeadbeef' },
    })

    expect(response.statusCode).toBe(401)
    const body = JSON.parse(response.body)
    expect(body.error).toMatch(/invalid identity secret/i)
  })

  it('returns 401 if matching token has no linked identity', async () => {
    // Old token exists in the store but was never used to set up an identity
    const { stored: oldToken } = makeToken('unlinked-token')
    const { jwt: newJwt } = makeToken('new-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${newJwt}` },
      payload: { identitySecret: oldToken.identitySecret },
    })

    expect(response.statusCode).toBe(401)
    const body = JSON.parse(response.body)
    expect(body.error).toMatch(/no identity linked/i)
  })

  // ─── Race guards ───

  it('Path 2 returns existing user if token was already linked (race guard)', async () => {
    // Set up: old token with a linked user
    const { stored: oldToken } = makeToken('old-token')
    const { user } = await identityService.createUserWithIdentity({
      displayName: 'Alice',
      source: 'api',
      platformId: oldToken.id,
    })
    tokenStore.setUserId(oldToken.id, user.userId)

    // New token — pre-link it (simulating a concurrent request that won the race)
    const { stored: newToken, jwt: newJwt } = makeToken('new-token-raced')
    tokenStore.setUserId(newToken.id, user.userId)
    await identityService.createIdentity(user.userId, { source: 'api', platformId: newToken.id })

    // This request arrives after the race winner — should return existing user
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${newJwt}` },
      payload: { identitySecret: oldToken.identitySecret },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.userId).toBe(user.userId)
    expect(await identityService.getUserCount()).toBe(1)
  })

  // ─── Path 1: idempotent already-linked ───

  it('returns existing user when token is already linked (idempotent)', async () => {
    const { stored, jwt } = makeToken('already-linked')
    const { user } = await identityService.createUserWithIdentity({
      displayName: 'Bob',
      source: 'api',
      platformId: stored.id,
    })
    tokenStore.setUserId(stored.id, user.userId)

    // Calling setup again with displayName should return the existing user, not create a new one
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { displayName: 'Bob v2' },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.userId).toBe(user.userId)
    expect(body.displayName).toBe('Bob') // unchanged — idempotent

    // User count must not have changed
    expect(await identityService.getUserCount()).toBe(1)
  })

  // ─── Path 4: new user ───

  it('creates a new user with displayName and username', async () => {
    const { jwt } = makeToken('new-user-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { displayName: 'Carol', username: 'carol' },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.displayName).toBe('Carol')
    expect(body.username).toBe('carol')
    expect(body.userId).toMatch(/^u_/)

    // username lookup must work
    const fetched = await identityService.getUserByUsername('carol')
    expect(fetched).toBeDefined()
    expect(fetched?.displayName).toBe('Carol')
  })

  it('creates a new user with displayName only (username is optional)', async () => {
    const { jwt } = makeToken('no-username-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { displayName: 'Dave' },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.displayName).toBe('Dave')
    expect(body.username).toBeUndefined()
  })

  // ─── Path 5: 400 fallback ───

  it('returns 400 when body has no recognized path', async () => {
    const { jwt } = makeToken('empty-body-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwt}` },
      payload: {},
    })

    expect(response.statusCode).toBe(400)
    const body = JSON.parse(response.body)
    expect(body.error).toMatch(/displayName/i)
  })
})

describe('POST /identity/setup — merge and unlink integration', () => {
  let server: Awaited<ReturnType<typeof createApiServer>>
  let tokenStore: TokenStore
  let identityService: IdentityServiceImpl
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-merge-test-'))
    const tokensFile = path.join(tmpDir, 'tokens.json')
    tokenStore = new TokenStore(tokensFile)
    await tokenStore.load()

    const memStore = createMemoryStore()
    // Wire up event-driven tokenStore sync (mimics what identity/index.ts does)
    identityService = new IdentityServiceImpl(memStore, (event, data) => {
      if (event === 'identity:userMerged') {
        const { keptUserId, mergedUserId } = data as { keptUserId: string; mergedUserId: string }
        tokenStore.reassignUserId(mergedUserId, keptUserId)
      }
      if (event === 'identity:unlinked') {
        const { identityId, newUserId } = data as { identityId: string; newUserId: string }
        if ((identityId as string).startsWith('api:')) {
          const tokenId = (identityId as string).slice(4)
          tokenStore.setUserId(tokenId, newUserId)
        }
      }
    })

    server = await createApiServer({
      port: 0,
      host: '127.0.0.1',
      getSecret: () => API_SECRET,
      getJwtSecret: () => JWT_SECRET,
      tokenStore,
    })

    server.registerPlugin('/api/v1/identity', async (app) => {
      registerSetupRoutes(app, { service: identityService, tokenStore })
    })

    await server.app.ready()
  })

  afterEach(async () => {
    if (server) await server.app.close()
    tokenStore.destroy()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeToken(name: string) {
    const stored = tokenStore.create({ role: 'member', name, expire: '1h' })
    const jwt = signToken(
      { sub: stored.id, role: 'member', rfd: Date.now() / 1000 + 86400 },
      JWT_SECRET,
      '1h',
    )
    return { stored, jwt }
  }

  it('updates tokenStore userId after merge — no duplicate user on next setup', async () => {
    // Set up two users with tokens
    const { stored: tokA, jwt: jwtA } = makeToken('token-a')
    const { user: userA } = await identityService.createUserWithIdentity({
      displayName: 'Alice',
      source: 'api',
      platformId: tokA.id,
    })
    tokenStore.setUserId(tokA.id, userA.userId)

    const { stored: tokB, jwt: jwtB } = makeToken('token-b')
    const { user: userB } = await identityService.createUserWithIdentity({
      displayName: 'Bob',
      source: 'api',
      platformId: tokB.id,
    })
    tokenStore.setUserId(tokB.id, userB.userId)

    // Merge Bob into Alice (Alice is older, survives)
    const idA = `api:${tokA.id}` as any
    const idB = `api:${tokB.id}` as any
    await identityService.link(idA, idB)

    // TokenStore should now point both tokens to Alice
    expect(tokenStore.getUserId(tokA.id)).toBe(userA.userId)
    expect(tokenStore.getUserId(tokB.id)).toBe(userA.userId)

    // Calling /setup with Bob's token should return Alice (not create a duplicate)
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwtB}` },
      payload: { displayName: 'Should not create' },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.userId).toBe(userA.userId)
    expect(body.displayName).toBe('Alice')

    // User count should still be 1
    expect(await identityService.getUserCount()).toBe(1)
  })

  it('updates tokenStore userId after unlink of api: identity', async () => {
    // Create a user with two api identities
    const { stored: tokA } = makeToken('token-a')
    const { user } = await identityService.createUserWithIdentity({
      displayName: 'Alice',
      source: 'api',
      platformId: tokA.id,
    })
    tokenStore.setUserId(tokA.id, user.userId)

    const { stored: tokB } = makeToken('token-b')
    await identityService.createIdentity(user.userId, {
      source: 'api',
      platformId: tokB.id,
    })
    tokenStore.setUserId(tokB.id, user.userId)

    // Unlink tokB's identity from Alice
    const idB = `api:${tokB.id}` as any
    await identityService.unlink(idB)

    // tokB should now point to the new user, not Alice
    const newUserId = tokenStore.getUserId(tokB.id)
    expect(newUserId).toBeDefined()
    expect(newUserId).not.toBe(user.userId)

    // tokA should still point to Alice
    expect(tokenStore.getUserId(tokA.id)).toBe(user.userId)
  })
})

describe('POST /identity/reclaim and 409 improvement', () => {
  let server: Awaited<ReturnType<typeof createApiServer>>
  let tokenStore: TokenStore
  let identityService: IdentityServiceImpl
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-reclaim-test-'))
    const tokensFile = path.join(tmpDir, 'tokens.json')
    tokenStore = new TokenStore(tokensFile)
    await tokenStore.load()

    const memStore = createMemoryStore()
    identityService = new IdentityServiceImpl(memStore, () => {})

    server = await createApiServer({
      port: 0,
      host: '127.0.0.1',
      getSecret: () => API_SECRET,
      getJwtSecret: () => JWT_SECRET,
      tokenStore,
    })

    server.registerPlugin('/api/v1/identity', async (app) => {
      registerSetupRoutes(app, { service: identityService, tokenStore })
    })

    await server.app.ready()
  })

  afterEach(async () => {
    if (server) await server.app.close()
    tokenStore.destroy()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeToken(name: string, role: string = 'member') {
    const stored = tokenStore.create({ role, name, expire: '1h' })
    const jwt = signToken(
      { sub: stored.id, role, rfd: Date.now() / 1000 + 86400 },
      JWT_SECRET,
      '1h',
    )
    return { stored, jwt }
  }

  it('admin can reclaim an orphaned user for a new token', async () => {
    // Create admin user
    const { stored: adminToken, jwt: adminJwt } = makeToken('admin-token', 'admin')
    const { user: admin } = await identityService.createUserWithIdentity({
      displayName: 'Admin',
      source: 'api',
      platformId: adminToken.id,
    })
    tokenStore.setUserId(adminToken.id, admin.userId)

    // Create orphaned user (token was revoked, no active token points to them)
    const { user: orphan } = await identityService.createUserWithIdentity({
      displayName: 'Orphan Alice',
      username: 'alice',
      source: 'api',
      platformId: 'tok_revoked_old',
    })

    // New token for Alice — not yet linked
    const { stored: newToken } = makeToken('alice-new-token')

    // Admin reclaims orphan for new token
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/reclaim',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { userId: orphan.userId, forTokenId: newToken.id },
    })

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body.userId).toBe(orphan.userId)
    expect(body.displayName).toBe('Orphan Alice')

    // New token should now be linked to Alice
    expect(tokenStore.getUserId(newToken.id)).toBe(orphan.userId)
  })

  it('non-admin cannot use /reclaim', async () => {
    // First user is auto-promoted to admin — create a throwaway admin first
    await identityService.createUserWithIdentity({
      displayName: 'Admin',
      source: 'telegram',
      platformId: 'admin-placeholder',
    })

    const { stored: memberToken, jwt: memberJwt } = makeToken('member-token')
    const { user: member } = await identityService.createUserWithIdentity({
      displayName: 'Member',
      source: 'api',
      platformId: memberToken.id,
    })
    tokenStore.setUserId(memberToken.id, member.userId)

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/reclaim',
      headers: { authorization: `Bearer ${memberJwt}` },
      payload: { userId: 'u_whatever' },
    })

    expect(response.statusCode).toBe(403)
  })

  it('returns 404 for non-existent userId', async () => {
    const { stored: adminToken, jwt: adminJwt } = makeToken('admin-token', 'admin')
    const { user: admin } = await identityService.createUserWithIdentity({
      displayName: 'Admin',
      source: 'api',
      platformId: adminToken.id,
    })
    tokenStore.setUserId(adminToken.id, admin.userId)

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/reclaim',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { userId: 'u_nonexistent' },
    })

    expect(response.statusCode).toBe(404)
  })

  it('409 on username conflict includes conflictUserId and hint', async () => {
    // Create existing user with username
    await identityService.createUserWithIdentity({
      displayName: 'Alice',
      username: 'alice',
      source: 'telegram',
      platformId: '123',
    })

    const { jwt } = makeToken('new-token')

    const response = await server.app.inject({
      method: 'POST',
      url: '/api/v1/identity/setup',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { displayName: 'New Alice', username: 'alice' },
    })

    expect(response.statusCode).toBe(409)
    const body = JSON.parse(response.body)
    expect(body.error).toMatch(/already taken/i)
    expect(body.conflictUserId).toMatch(/^u_/)
    expect(body.hint).toMatch(/reclaim/i)
  })
})
