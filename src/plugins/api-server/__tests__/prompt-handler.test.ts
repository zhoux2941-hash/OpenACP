import { describe, it, expect } from 'vitest';
import { resolveDefaultResponseAdapterId } from '../routes/prompt-handler.js';
import { validateBase64 } from '../routes/attachment-utils.js';

describe('resolveDefaultResponseAdapterId', () => {
  it('returns "sse" when SSE adapter is connected', () => {
    const adapters = new Map([['sse', {}], ['telegram', {}]]);
    expect(resolveDefaultResponseAdapterId(adapters)).toBe('sse');
  });

  it('returns "sse" when only SSE adapter is connected', () => {
    const adapters = new Map([['sse', {}]]);
    expect(resolveDefaultResponseAdapterId(adapters)).toBe('sse');
  });

  it('returns "api" when no adapters are connected', () => {
    const adapters = new Map();
    expect(resolveDefaultResponseAdapterId(adapters)).toBe('api');
  });

  it('returns "api" when only non-SSE adapters are connected', () => {
    const adapters = new Map([['telegram', {}], ['slack', {}]]);
    expect(resolveDefaultResponseAdapterId(adapters)).toBe('api');
  });
});

describe('validateBase64', () => {
  it('accepts valid base64 with padding', () => {
    // "Hello" → SGVsbG8=
    expect(validateBase64('SGVsbG8=')).toBe(true);
  });

  it('accepts valid base64 without padding', () => {
    // "AB" → QUJD (no padding needed for 3-byte input)
    expect(validateBase64('QUJD')).toBe(true);
  });

  it('accepts valid base64 with double padding', () => {
    // "A" → QQ==
    expect(validateBase64('QQ==')).toBe(true);
  });

  it('accepts base64 with embedded whitespace', () => {
    // Some clients chunk base64 with newlines
    expect(validateBase64('SGVs\nbG8=')).toBe(true);
  });

  it('rejects empty string', () => {
    expect(validateBase64('')).toBe(false);
  });

  it('rejects string with only whitespace', () => {
    expect(validateBase64('   ')).toBe(false);
  });

  it('rejects invalid characters', () => {
    expect(validateBase64('SGVs!G8=')).toBe(false);
  });

  it('rejects incorrect padding length', () => {
    // Length not divisible by 4
    expect(validateBase64('SGVsbG8')).toBe(false);
  });

  it('rejects URL-safe base64 (different alphabet)', () => {
    // URL-safe uses - and _ instead of + and /
    expect(validateBase64('SGVs-G8=')).toBe(false);
  });
});
