import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  writeAtomicSync,
  writeAtomic,
  readJsonSync,
  readJsonAsync,
  backupCorruptFile,
} from '../utils/atomic-file.js';

describe('atomic-file', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'atomic-file-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function testPath(name: string): string {
    return path.join(tmpDir, name);
  }

  // =========================================================================
  // writeAtomicSync
  // =========================================================================

  describe('writeAtomicSync', () => {
    it('writes data to the target file', () => {
      const fp = testPath('test.json');
      writeAtomicSync(fp, '{"hello":"world"}');
      expect(fs.readFileSync(fp, 'utf-8')).toBe('{"hello":"world"}');
    });

    it('creates parent directories if they do not exist', () => {
      const fp = path.join(tmpDir, 'nested', 'deep', 'test.json');
      writeAtomicSync(fp, 'data');
      expect(fs.readFileSync(fp, 'utf-8')).toBe('data');
    });

    it('overwrites existing file atomically', () => {
      const fp = testPath('test.json');
      writeAtomicSync(fp, 'first');
      writeAtomicSync(fp, 'second');
      expect(fs.readFileSync(fp, 'utf-8')).toBe('second');
    });

    it('does not leave a .tmp file after successful write', () => {
      const fp = testPath('test.json');
      writeAtomicSync(fp, 'data');
      expect(fs.existsSync(`${fp}.tmp`)).toBe(false);
    });

    it('applies custom file mode (Unix only)', () => {
      const fp = testPath('restricted.json');
      writeAtomicSync(fp, 'secret', 0o600);
      // Windows ignores POSIX mode bits — only verify on Unix
      if (process.platform !== 'win32') {
        const stat = fs.statSync(fp);
        expect(stat.mode & 0o777).toBe(0o600);
      } else {
        expect(fs.readFileSync(fp, 'utf-8')).toBe('secret');
      }
    });
  });

  // =========================================================================
  // writeAtomic (async)
  // =========================================================================

  describe('writeAtomic', () => {
    it('writes data to the target file asynchronously', async () => {
      const fp = testPath('async.json');
      await writeAtomic(fp, '{"async":true}');
      expect(fs.readFileSync(fp, 'utf-8')).toBe('{"async":true}');
    });

    it('creates parent directories', async () => {
      const fp = path.join(tmpDir, 'async-nested', 'test.json');
      await writeAtomic(fp, 'data');
      expect(fs.readFileSync(fp, 'utf-8')).toBe('data');
    });

    it('does not leave a .tmp file after successful write', async () => {
      const fp = testPath('async.json');
      await writeAtomic(fp, 'data');
      expect(fs.existsSync(`${fp}.tmp`)).toBe(false);
    });
  });

  // =========================================================================
  // backupCorruptFile
  // =========================================================================

  describe('backupCorruptFile', () => {
    it('renames file to .bak', () => {
      const fp = testPath('corrupt.json');
      fs.writeFileSync(fp, 'bad data');
      backupCorruptFile(fp);
      expect(fs.existsSync(fp)).toBe(false);
      expect(fs.readFileSync(`${fp}.bak`, 'utf-8')).toBe('bad data');
    });

    it('does not throw if file does not exist', () => {
      const fp = testPath('nonexistent.json');
      expect(() => backupCorruptFile(fp)).not.toThrow();
    });

    it('overwrites previous .bak file', () => {
      const fp = testPath('corrupt.json');
      fs.writeFileSync(fp, 'first corruption');
      backupCorruptFile(fp);
      fs.writeFileSync(fp, 'second corruption');
      backupCorruptFile(fp);
      expect(fs.readFileSync(`${fp}.bak`, 'utf-8')).toBe('second corruption');
    });
  });

  // =========================================================================
  // readJsonSync
  // =========================================================================

  describe('readJsonSync', () => {
    it('reads and parses valid JSON', () => {
      const fp = testPath('valid.json');
      fs.writeFileSync(fp, JSON.stringify({ name: 'test', count: 42 }));
      const result = readJsonSync(fp, {});
      expect(result.data).toEqual({ name: 'test', count: 42 });
      expect(result.recovered).toBe(false);
    });

    it('returns default value for missing file', () => {
      const fp = testPath('missing.json');
      const result = readJsonSync(fp, { fallback: true });
      expect(result.data).toEqual({ fallback: true });
      expect(result.recovered).toBe(false);
    });

    it('backs up and returns default for corrupt JSON', () => {
      const fp = testPath('corrupt.json');
      fs.writeFileSync(fp, 'not valid json{{{');
      const result = readJsonSync(fp, { fallback: true });
      expect(result.data).toEqual({ fallback: true });
      expect(result.recovered).toBe(true);
      // Original file should be backed up
      expect(fs.existsSync(`${fp}.bak`)).toBe(true);
      expect(fs.readFileSync(`${fp}.bak`, 'utf-8')).toBe('not valid json{{{');
      // Original file should be gone (renamed to .bak)
      expect(fs.existsSync(fp)).toBe(false);
    });

    it('backs up and returns default when validator fails', () => {
      const fp = testPath('invalid-structure.json');
      fs.writeFileSync(fp, JSON.stringify({ wrong: 'structure' }));
      const result = readJsonSync(
        fp,
        { items: [] },
        (d) => typeof d === 'object' && d !== null && Array.isArray((d as any).items),
      );
      expect(result.data).toEqual({ items: [] });
      expect(result.recovered).toBe(true);
      expect(fs.existsSync(`${fp}.bak`)).toBe(true);
    });

    it('returns parsed data when validator passes', () => {
      const fp = testPath('valid-structure.json');
      fs.writeFileSync(fp, JSON.stringify({ items: [1, 2, 3] }));
      const result = readJsonSync(
        fp,
        { items: [] as number[] },
        (d) => typeof d === 'object' && d !== null && Array.isArray((d as any).items),
      );
      expect(result.data).toEqual({ items: [1, 2, 3] });
      expect(result.recovered).toBe(false);
    });

    it('handles empty file as corrupt', () => {
      const fp = testPath('empty.json');
      fs.writeFileSync(fp, '');
      const result = readJsonSync(fp, 'default');
      expect(result.data).toBe('default');
      expect(result.recovered).toBe(true);
    });

    it('does not create backup for missing file', () => {
      const fp = testPath('never-existed.json');
      readJsonSync(fp, {});
      expect(fs.existsSync(`${fp}.bak`)).toBe(false);
    });
  });

  // =========================================================================
  // readJsonAsync
  // =========================================================================

  describe('readJsonAsync', () => {
    it('reads and parses valid JSON asynchronously', async () => {
      const fp = testPath('async-valid.json');
      fs.writeFileSync(fp, JSON.stringify({ async: true }));
      const result = await readJsonAsync(fp, {});
      expect(result.data).toEqual({ async: true });
      expect(result.recovered).toBe(false);
    });

    it('returns default for missing file', async () => {
      const fp = testPath('async-missing.json');
      const result = await readJsonAsync(fp, { fallback: true });
      expect(result.data).toEqual({ fallback: true });
      expect(result.recovered).toBe(false);
    });

    it('backs up and returns default for corrupt JSON', async () => {
      const fp = testPath('async-corrupt.json');
      fs.writeFileSync(fp, '{broken');
      const result = await readJsonAsync(fp, []);
      expect(result.data).toEqual([]);
      expect(result.recovered).toBe(true);
      expect(fs.existsSync(`${fp}.bak`)).toBe(true);
    });

    it('supports validator callback', async () => {
      const fp = testPath('async-validate.json');
      fs.writeFileSync(fp, JSON.stringify({ tokens: ['a', 'b'] }));
      const result = await readJsonAsync(
        fp,
        { tokens: [] as string[] },
        (d) => typeof d === 'object' && d !== null && Array.isArray((d as any).tokens),
      );
      expect(result.data).toEqual({ tokens: ['a', 'b'] });
      expect(result.recovered).toBe(false);
    });

    it('backs up when validator fails', async () => {
      const fp = testPath('async-invalid.json');
      fs.writeFileSync(fp, JSON.stringify({ unexpected: true }));
      const result = await readJsonAsync(
        fp,
        { tokens: [] },
        (d) => typeof d === 'object' && d !== null && Array.isArray((d as any).tokens),
      );
      expect(result.data).toEqual({ tokens: [] });
      expect(result.recovered).toBe(true);
      expect(fs.existsSync(`${fp}.bak`)).toBe(true);
    });
  });

  // =========================================================================
  // Integration: atomic write + safe read round-trip
  // =========================================================================

  describe('round-trip integrity', () => {
    it('writeAtomicSync → readJsonSync preserves data', () => {
      const fp = testPath('roundtrip.json');
      const data = { version: 1, sessions: { 's1': { name: 'test' } } };
      writeAtomicSync(fp, JSON.stringify(data));
      const result = readJsonSync(fp, {});
      expect(result.data).toEqual(data);
      expect(result.recovered).toBe(false);
    });

    it('writeAtomic → readJsonAsync preserves data', async () => {
      const fp = testPath('roundtrip-async.json');
      const data = { tokens: [{ id: 'tok_1', role: 'admin' }] };
      await writeAtomic(fp, JSON.stringify(data));
      const result = await readJsonAsync(fp, {});
      expect(result.data).toEqual(data);
      expect(result.recovered).toBe(false);
    });

    it('survives simulated crash during write (orphaned .tmp is harmless)', () => {
      const fp = testPath('crash.json');
      // Write valid data first
      writeAtomicSync(fp, JSON.stringify({ good: 'data' }));
      // Simulate a crash mid-write: orphaned .tmp file
      fs.writeFileSync(`${fp}.tmp`, 'partial write');
      // Reading should still return the original data
      const result = readJsonSync(fp, {});
      expect(result.data).toEqual({ good: 'data' });
      expect(result.recovered).toBe(false);
    });
  });
});
