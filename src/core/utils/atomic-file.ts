/**
 * Atomic file I/O utilities for persistent JSON stores.
 *
 * Establishes consistent corruption-recovery guarantees across all stores:
 *
 * 1. **Atomic writes** — data is written to a `.tmp` file first, then renamed
 *    into place. A crash mid-write leaves the previous file intact.
 * 2. **Corruption detection** — JSON parse failures and structural validation
 *    failures are caught on load.
 * 3. **Backup before reset** — a corrupt file is renamed to `<file>.bak` before
 *    the store resets to its default state. The backup preserves the corrupt
 *    data for potential manual recovery.
 * 4. **Consistent logging** — every corruption event is logged with the file
 *    path and error details. No silent data loss.
 *
 * Stores that use these helpers get all four guarantees for free.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createChildLogger } from './log.js';

const log = createChildLogger({ module: 'atomic-file' });

// ---------------------------------------------------------------------------
// Atomic write
// ---------------------------------------------------------------------------

/**
 * Write data to a file atomically: write to `<filePath>.tmp`, then rename.
 *
 * If the process is killed before the rename, the original file at `filePath`
 * remains untouched and the `.tmp` file is orphaned (safe to clean on next load).
 *
 * @param mode - File permissions, defaults to 0o644. Use 0o600 for sensitive data.
 */
export function writeAtomicSync(filePath: string, data: string, mode: number = 0o644): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, data, { mode });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Async version of {@link writeAtomicSync}.
 */
export async function writeAtomic(filePath: string, data: string, mode: number = 0o644): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  await writeFile(tmpPath, data, { mode });
  await fs.promises.rename(tmpPath, filePath);
}

// ---------------------------------------------------------------------------
// Corruption backup
// ---------------------------------------------------------------------------

/**
 * Rename a corrupt file to `<filePath>.bak` for manual recovery.
 *
 * Best-effort: if the rename fails (e.g., permission denied), the error is
 * logged but not thrown — the caller should proceed with its default state.
 * If a previous `.bak` exists it is overwritten.
 */
export function backupCorruptFile(filePath: string): void {
  try {
    fs.renameSync(filePath, `${filePath}.bak`);
    log.info({ path: filePath, backup: `${filePath}.bak` }, 'Corrupt file backed up');
  } catch (bakErr) {
    log.warn({ path: filePath, err: bakErr }, 'Failed to back up corrupt file');
  }
}

// ---------------------------------------------------------------------------
// Safe JSON read
// ---------------------------------------------------------------------------

/** Result of a safe JSON read, including a flag for whether corruption was detected. */
export interface JsonReadResult<T> {
  data: T;
  /** True if the file was corrupt/invalid and the default was returned (a backup was created). */
  recovered: boolean;
}

/**
 * Read and parse a JSON file synchronously with corruption recovery.
 *
 * - **Missing file**: returns `defaultValue` (normal first-run scenario).
 * - **Corrupt JSON**: backs up the file to `<filePath>.bak`, logs a warning,
 *   returns `defaultValue`.
 * - **Valid JSON but fails `validate`**: same as corrupt — backup + warn + default.
 *
 * This ensures no store ever silently loses data or runs with corrupt state.
 *
 * @param defaultValue - Value to return when the file is missing or corrupt.
 * @param validate     - Optional structural validator. Return `false` to treat
 *                       the parsed data as corrupt (backup + default).
 */
export function readJsonSync<T>(
  filePath: string,
  defaultValue: T,
  validate?: (data: unknown) => boolean,
): JsonReadResult<T> {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (validate && !validate(parsed)) {
      log.warn({ path: filePath }, 'JSON file has invalid structure, backing up');
      backupCorruptFile(filePath);
      return { data: defaultValue, recovered: true };
    }
    return { data: parsed as T, recovered: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { data: defaultValue, recovered: false };
    }
    log.warn({ path: filePath, err }, 'Failed to parse JSON file, backing up');
    backupCorruptFile(filePath);
    return { data: defaultValue, recovered: true };
  }
}

/**
 * Async version of {@link readJsonSync}.
 */
export async function readJsonAsync<T>(
  filePath: string,
  defaultValue: T,
  validate?: (data: unknown) => boolean,
): Promise<JsonReadResult<T>> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (validate && !validate(parsed)) {
      log.warn({ path: filePath }, 'JSON file has invalid structure, backing up');
      backupCorruptFile(filePath);
      return { data: defaultValue, recovered: true };
    }
    return { data: parsed as T, recovered: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { data: defaultValue, recovered: false };
    }
    log.warn({ path: filePath, err }, 'Failed to parse JSON file, backing up');
    backupCorruptFile(filePath);
    return { data: defaultValue, recovered: true };
  }
}
