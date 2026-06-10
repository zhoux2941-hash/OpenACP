/**
 * Shared utilities for safe JSON file persistence.
 *
 * Provides atomic writes (tmp + rename), structured read results that
 * distinguish missing files from corrupt data, and backup/cleanup helpers.
 * Used by all JSON-backed stores to enforce a consistent corruption
 * recovery strategy across the codebase.
 */

import fs from "node:fs";
import path from "node:path";
import type { Logger } from "./log.js";

/** Discriminated result of a safe JSON read. */
export type JsonReadResult<T> =
  | { status: "ok"; data: T }
  | { status: "missing" }
  | { status: "corrupt"; error: Error };

/**
 * Reads and parses a JSON file, distinguishing between missing and corrupt.
 *
 * - File not found (ENOENT) returns `{ status: 'missing' }`.
 * - Parse error or other read failure returns `{ status: 'corrupt', error }`.
 * - Valid JSON returns `{ status: 'ok', data }`.
 */
export function readJsonSafe<T>(filePath: string): JsonReadResult<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "corrupt", error: err as Error };
  }
  try {
    return { status: "ok", data: JSON.parse(raw) as T };
  } catch (err) {
    return { status: "corrupt", error: err as Error };
  }
}

/**
 * Writes JSON to disk atomically using a tmp-file-then-rename pattern.
 *
 * Creates parent directories if needed. On failure, attempts to clean up
 * the temporary file before rethrowing. The `opts.mode` parameter sets
 * file permissions (e.g. `0o600` for sensitive data).
 */
export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  opts?: { mode?: number },
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), {
      mode: opts?.mode,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Clean up orphaned tmp file on write failure
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already gone or never created */
    }
    throw err;
  }
}

/**
 * Renames a corrupt file to `.bak` for post-mortem diagnosis.
 *
 * Best-effort: logs the outcome but never throws. Overwrites any
 * existing `.bak` file (only the most recent corrupt copy is preserved).
 */
export function backupCorruptFile(filePath: string, logger: Logger): void {
  const bakPath = `${filePath}.bak`;
  try {
    fs.renameSync(filePath, bakPath);
    logger.warn({ filePath, bakPath }, "Backed up corrupt file for diagnosis");
  } catch (err) {
    logger.error(
      { filePath, err },
      "Failed to back up corrupt file",
    );
  }
}

/**
 * Deletes an orphaned `.tmp` file left by a prior interrupted atomic write.
 *
 * Safe to call unconditionally on startup — silently does nothing if no
 * `.tmp` file exists.
 */
export function cleanupOrphanedTmpFile(filePath: string): void {
  try {
    fs.unlinkSync(`${filePath}.tmp`);
  } catch {
    /* not present */
  }
}
