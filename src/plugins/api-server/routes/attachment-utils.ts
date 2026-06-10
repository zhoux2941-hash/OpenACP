import type { Attachment } from '../../../core/types.js';
import type { FileServiceInterface } from '../../../core/plugin/types.js';
import type { AttachmentInput } from '../schemas/sessions.js';
import { promises as fs } from 'node:fs';

/**
 * Check whether a string is valid standard base64 (RFC 4648).
 *
 * Rejects empty input, non-alphabet characters, and incorrect padding.
 * Catches common client bugs (e.g. sending raw binary or URL-safe base64)
 * before wasteful Buffer allocation.
 */
export function validateBase64(data: string): boolean {
  if (!data || data.length === 0) return false;
  // Strip whitespace — some clients chunk base64 with newlines
  const cleaned = data.replace(/\s/g, '');
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]*={0,2}$/.test(cleaned);
}

/**
 * Decode base64 attachment inputs and persist them via FileService.
 *
 * Cleans up already-written files if a subsequent write fails, so the caller
 * never observes a partially-saved set of attachments on disk.
 *
 * Error messages identify which attachment failed and its position in the batch,
 * so clients can diagnose issues without server log access.
 *
 * @throws {Error} if any individual save fails (after cleanup of previously
 *   written files in the same batch).
 */
export async function resolveAttachments(
  fileService: FileServiceInterface,
  sessionId: string,
  inputs: AttachmentInput[],
): Promise<Attachment[]> {
  const saved: Attachment[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const att = inputs[i];
    try {
      const buf = Buffer.from(att.data, 'base64');
      const attachment = await fileService.saveFile(sessionId, att.fileName, buf, att.mimeType);
      saved.push(attachment);
    } catch (err) {
      // Clean up any files already persisted in this batch to avoid orphans
      await Promise.allSettled(saved.map((a) => fs.unlink(a.filePath)));
      const reason = err instanceof Error ? err.message : 'unknown error';
      throw new Error(
        `Failed to save attachment '${att.fileName}' (${i + 1}/${inputs.length}): ${reason}`,
      );
    }
  }
  return saved;
}
