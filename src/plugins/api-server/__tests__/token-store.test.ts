import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TokenStore } from '../auth/token-store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('TokenStore', () => {
  let store: TokenStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'token-store-'));
    store = new TokenStore(join(tmpDir, 'tokens.json'));
    await store.load();
  });

  afterEach(async () => {
    store.destroy();
    await store.flush();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('creates a token with generated ID', () => {
    const token = store.create({ role: 'admin', name: 'test-token', expire: '24h' });
    expect(token.id).toMatch(/^tok_/);
    expect(token.name).toBe('test-token');
    expect(token.role).toBe('admin');
    expect(token.revoked).toBe(false);
  });

  it('refresh deadline is 7 days from creation', () => {
    const token = store.create({ role: 'admin', name: 'test', expire: '24h' });
    const created = new Date(token.createdAt).getTime();
    const deadline = new Date(token.refreshDeadline).getTime();
    expect(deadline - created).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('gets a token by ID', () => {
    const created = store.create({ role: 'viewer', name: 'get-test', expire: '1h' });
    const found = store.get(created.id);
    expect(found).toBeDefined();
    expect(found!.id).toBe(created.id);
  });

  it('returns undefined for unknown token ID', () => {
    expect(store.get('tok_nonexistent')).toBeUndefined();
  });

  it('revokes a token', () => {
    const token = store.create({ role: 'admin', name: 'revoke-test', expire: '24h' });
    store.revoke(token.id);
    expect(store.get(token.id)!.revoked).toBe(true);
  });

  it('lists all non-revoked tokens', () => {
    store.create({ role: 'admin', name: 'tok-1', expire: '24h' });
    store.create({ role: 'viewer', name: 'tok-2', expire: '24h' });
    const tok3 = store.create({ role: 'operator', name: 'tok-3', expire: '24h' });
    store.revoke(tok3.id);
    expect(store.list()).toHaveLength(2);
  });

  it('updates lastUsedAt', () => {
    const token = store.create({ role: 'admin', name: 'used-test', expire: '24h' });
    expect(token.lastUsedAt).toBeUndefined();
    store.updateLastUsed(token.id);
    expect(store.get(token.id)!.lastUsedAt).toBeDefined();
  });

  it('persists to disk and loads back', async () => {
    store.create({ role: 'admin', name: 'persist-test', expire: '24h' });
    await store.save();
    const store2 = new TokenStore(join(tmpDir, 'tokens.json'));
    await store2.load();
    expect(store2.list()).toHaveLength(1);
    expect(store2.list()[0].name).toBe('persist-test');
  });

  it('cleanup removes tokens past refresh deadline', () => {
    const token = store.create({ role: 'admin', name: 'expired', expire: '24h' });
    const stored = store.get(token.id)!;
    (stored as any).refreshDeadline = new Date(Date.now() - 1000).toISOString();
    store.cleanup();
    expect(store.get(token.id)).toBeUndefined();
  });

  // ─── Phase 1: revoke() sets revokedAt ───

  it('revoke() sets revokedAt timestamp', () => {
    const token = store.create({ role: 'admin', name: 'revoke-ts', expire: '24h' });
    expect(store.get(token.id)!.revokedAt).toBeUndefined();
    store.revoke(token.id);
    const revoked = store.get(token.id)!;
    expect(revoked.revoked).toBe(true);
    expect(revoked.revokedAt).toBeDefined();
    // Should be very recent
    expect(Date.now() - new Date(revoked.revokedAt!).getTime()).toBeLessThan(5000);
  });

  // ─── Phase 1: getByIdentitySecretForRelink() ───

  describe('getByIdentitySecretForRelink', () => {
    it('finds active (non-revoked) token by identitySecret', () => {
      const token = store.create({ role: 'admin', name: 'active', expire: '24h' });
      const found = store.getByIdentitySecretForRelink(token.identitySecret);
      expect(found).toBeDefined();
      expect(found!.id).toBe(token.id);
    });

    it('finds recently-revoked token within 24h grace period', () => {
      const token = store.create({ role: 'admin', name: 'revoked-grace', expire: '24h' });
      store.setUserId(token.id, 'u_testuser');
      store.revoke(token.id);
      // revokedAt is just now — well within 24h grace
      const found = store.getByIdentitySecretForRelink(token.identitySecret);
      expect(found).toBeDefined();
      expect(found!.id).toBe(token.id);
      expect(found!.revoked).toBe(true);
    });

    it('rejects revoked token past 24h grace period', () => {
      const token = store.create({ role: 'admin', name: 'revoked-expired', expire: '24h' });
      store.setUserId(token.id, 'u_testuser');
      store.revoke(token.id);
      // Backdate revokedAt to 25 hours ago
      const stored = store.get(token.id)!;
      stored.revokedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      const found = store.getByIdentitySecretForRelink(token.identitySecret);
      expect(found).toBeUndefined();
    });

    it('rejects revoked token with no linked userId', () => {
      const token = store.create({ role: 'admin', name: 'no-user', expire: '24h' });
      // Never called setUserId — no identity linked
      store.revoke(token.id);
      const found = store.getByIdentitySecretForRelink(token.identitySecret);
      expect(found).toBeUndefined();
    });

    it('returns undefined for unknown identitySecret', () => {
      expect(store.getByIdentitySecretForRelink('deadbeef'.repeat(4))).toBeUndefined();
    });
  });

  // ─── Phase 2: cleanup preservation ───

  describe('cleanup preservation', () => {
    it('preserves identitySecret→userId when cleaning up a linked token', () => {
      const token = store.create({ role: 'admin', name: 'linked', expire: '24h' });
      store.setUserId(token.id, 'u_preserved');
      const secret = token.identitySecret;
      // Force token past refresh deadline
      const stored = store.get(token.id)!;
      stored.refreshDeadline = new Date(Date.now() - 1000).toISOString();
      store.cleanup();
      // Token record should be gone
      expect(store.get(token.id)).toBeUndefined();
      // But preserved mapping should exist
      expect(store.getPreservedUserId(secret)).toBe('u_preserved');
    });

    it('does NOT preserve tokens without userId', () => {
      const token = store.create({ role: 'admin', name: 'unlinked', expire: '24h' });
      const secret = token.identitySecret;
      const stored = store.get(token.id)!;
      stored.refreshDeadline = new Date(Date.now() - 1000).toISOString();
      store.cleanup();
      expect(store.get(token.id)).toBeUndefined();
      expect(store.getPreservedUserId(secret)).toBeUndefined();
    });

    it('purges expired preservation records (>30 days)', () => {
      const token = store.create({ role: 'admin', name: 'old-preserved', expire: '24h' });
      store.setUserId(token.id, 'u_old');
      const secret = token.identitySecret;
      const stored = store.get(token.id)!;
      stored.refreshDeadline = new Date(Date.now() - 1000).toISOString();
      store.cleanup();
      expect(store.getPreservedUserId(secret)).toBe('u_old');
      // Manually backdate the preservation record to 31 days ago
      const record = (store as any).preservedIdentities.get(secret);
      record.expiresAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      // Run cleanup again to purge expired records
      store.cleanup();
      expect(store.getPreservedUserId(secret)).toBeUndefined();
    });

    it('resolveIdentitySecret finds preserved identity after token cleanup', () => {
      const token = store.create({ role: 'admin', name: 'resolve-test', expire: '24h' });
      store.setUserId(token.id, 'u_resolved');
      const secret = token.identitySecret;
      const stored = store.get(token.id)!;
      stored.refreshDeadline = new Date(Date.now() - 1000).toISOString();
      store.cleanup();
      // Token is gone but resolveIdentitySecret should find the preserved mapping
      const result = store.resolveIdentitySecret(secret);
      expect(result).toBeDefined();
      expect(result!.userId).toBe('u_resolved');
      expect(result!.id).toMatch(/^preserved:/);
    });

    it('resolveIdentitySecret prefers live token over preserved', () => {
      const token = store.create({ role: 'admin', name: 'live', expire: '24h' });
      store.setUserId(token.id, 'u_live');
      const secret = token.identitySecret;
      const result = store.resolveIdentitySecret(secret);
      expect(result).toBeDefined();
      expect(result!.id).toBe(token.id); // live token ID, not preserved:...
      expect(result!.userId).toBe('u_live');
    });

    it('preservedIdentities survive save/load round-trip', async () => {
      const token = store.create({ role: 'admin', name: 'persist-preserved', expire: '24h' });
      store.setUserId(token.id, 'u_persist');
      const secret = token.identitySecret;
      const stored = store.get(token.id)!;
      stored.refreshDeadline = new Date(Date.now() - 1000).toISOString();
      store.cleanup();
      await store.flush();
      // Load into a new store
      const store2 = new TokenStore(join(tmpDir, 'tokens.json'));
      await store2.load();
      expect(store2.getPreservedUserId(secret)).toBe('u_persist');
    });
  });
});
