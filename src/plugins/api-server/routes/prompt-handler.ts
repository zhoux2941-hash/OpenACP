import type { FastifyRequest, FastifyReply } from 'fastify';
import type { OpenACPCore } from '../../../core/core.js';
import type { Session } from '../../../core/sessions/session.js';
import type { Attachment } from '../../../core/types.js';
import {
  AuthError,
  BadRequestError,
  NotFoundError,
  ServiceUnavailableError,
} from '../middleware/error-handler.js';
import { SessionIdParamSchema, PromptBodySchema } from '../schemas/sessions.js';
import { resolveAttachments, validateBase64 } from './attachment-utils.js';

/** Fully resolved prompt ready for dispatch — no further validation needed. */
export interface ResolvedPrompt {
  session: Session;
  text: string;
  attachments?: Attachment[];
  /** Always 'api' — the identity namespace for API-originated requests. */
  channelId: string;
  userId: string;
  /** Where to route agent responses. null = suppress, undefined = same as source. */
  responseAdapterId: string | null | undefined;
  externalTurnId?: string;
}

/**
 * Options that differ between the API endpoint and SSE endpoint.
 * The shared handler uses these to adapt to each endpoint's semantics.
 */
export interface PromptResolutionOptions {
  /** Response adapter when client omits it. API: dynamic; SSE: always 'sse'. */
  defaultResponseAdapterId: string;
  /** API endpoint supports lazy resume from disk; SSE requires a live session. */
  allowLazyResume: boolean;
}

/**
 * Determine the best default response adapter for API-originated prompts.
 *
 * Returns 'sse' when the SSE adapter is connected (most API clients consume
 * events via SSE); falls back to 'api' for headless sessions that do not
 * need event delivery to a specific adapter.
 */
export function resolveDefaultResponseAdapterId(
  adapters: Map<string, unknown>,
): string {
  return adapters.has('sse') ? 'sse' : 'api';
}

/**
 * Validate the request, resolve the session, check adapter references, decode
 * attachments, and extract identity — everything needed before dispatching a prompt.
 *
 * Shared between the API endpoint (`/api/v1/sessions/:id/prompt`) and the SSE
 * endpoint (`/api/v1/sse/sessions/:id/prompt`) so both paths enforce identical
 * validation and routing semantics.
 *
 * @throws {NotFoundError} if session does not exist
 * @throws {BadRequestError} if session is terminated, adapter refs are invalid,
 *   or attachment data is malformed
 * @throws {ServiceUnavailableError} if attachments are sent but file-service is not loaded
 */
export async function resolvePrompt(
  core: OpenACPCore,
  request: FastifyRequest<{ Params: { sessionId: string } }>,
  _reply: FastifyReply,
  opts: PromptResolutionOptions,
): Promise<ResolvedPrompt> {
  const { sessionId: rawId } = SessionIdParamSchema.parse(request.params);
  const sessionId = decodeURIComponent(rawId);

  // Resolve session — lazy resume from disk (API) or memory-only (SSE)
  const session = opts.allowLazyResume
    ? await core.getOrResumeSessionById(sessionId)
    : core.sessionManager.getSession(sessionId);

  if (!session) {
    throw new NotFoundError('SESSION_NOT_FOUND', `Session "${sessionId}" not found`);
  }

  if (
    session.status === 'cancelled' ||
    session.status === 'finished' ||
    session.status === 'error'
  ) {
    throw new BadRequestError('SESSION_TERMINATED', `Session is ${session.status}`);
  }

  const body = PromptBodySchema.parse(request.body);

  // Validate adapter references. 'api' is a pseudo-adapter (identity namespace) — always valid.
  if (
    body.sourceAdapterId &&
    body.sourceAdapterId !== 'api' &&
    !core.adapters.has(body.sourceAdapterId)
  ) {
    throw new BadRequestError(
      'ADAPTER_NOT_CONNECTED',
      `sourceAdapterId '${body.sourceAdapterId}' is not a connected adapter. ` +
        `Available: ${Array.from(core.adapters.keys()).join(', ') || 'none'}`,
    );
  }
  if (
    body.responseAdapterId !== undefined &&
    body.responseAdapterId !== null &&
    !core.adapters.has(body.responseAdapterId)
  ) {
    throw new BadRequestError(
      'ADAPTER_NOT_CONNECTED',
      `responseAdapterId '${body.responseAdapterId}' is not a connected adapter. ` +
        `Available: ${Array.from(core.adapters.keys()).join(', ') || 'none'}`,
    );
  }

  // Attachments: early file-service check, validate base64 before any disk writes
  let attachments: Attachment[] | undefined;
  if (body.attachments?.length) {
    let fileService;
    try {
      fileService = core.fileService;
    } catch {
      throw new ServiceUnavailableError(
        'FILE_SERVICE_UNAVAILABLE',
        'File attachments are not supported: file-service plugin is not loaded',
      );
    }

    for (const att of body.attachments) {
      if (!validateBase64(att.data)) {
        throw new BadRequestError(
          'INVALID_ATTACHMENT_DATA',
          `Attachment '${att.fileName}' contains invalid base64 data`,
        );
      }
    }

    attachments = await resolveAttachments(fileService, sessionId, body.attachments);
  }

  const userId = (request as any).auth?.tokenId ?? 'api';

  // Response routing: explicit body value wins (including null = suppress),
  // otherwise fall back to the endpoint's default adapter.
  const responseAdapterId =
    body.responseAdapterId !== undefined
      ? body.responseAdapterId
      : opts.defaultResponseAdapterId;

  return {
    session,
    text: body.prompt,
    attachments,
    channelId: 'api',
    userId,
    responseAdapterId,
    externalTurnId: body.turnId,
  };
}

/**
 * Dispatch a fully-resolved prompt to the session and return the standard
 * response envelope.
 *
 * @throws {AuthError} (403) if a middleware plugin blocks the message
 */
export async function executePrompt(
  core: OpenACPCore,
  resolved: ResolvedPrompt,
  sessionId: string,
): Promise<{ ok: true; sessionId: string; queueDepth: number; turnId: string }> {
  const result = await core.handleMessageInSession(
    resolved.session,
    {
      channelId: resolved.channelId,
      userId: resolved.userId,
      text: resolved.text,
      attachments: resolved.attachments,
    },
    // Use 'api' as channelId so auto-register creates identity with source='api',
    // matching POST /identity/setup. Response routing still uses responseAdapterId
    // because 'api' is not an adapter — it's just the identity namespace.
    { channelUser: { channelId: resolved.channelId, userId: resolved.userId } },
    {
      externalTurnId: resolved.externalTurnId,
      responseAdapterId: resolved.responseAdapterId,
    },
  );

  // null = middleware blocked the message (e.g. security plugin rejected it)
  if (!result) {
    throw new AuthError(
      'MESSAGE_BLOCKED',
      'Message was blocked by a middleware plugin.',
      403,
    );
  }

  return { ok: true, sessionId, queueDepth: result.queueDepth, turnId: result.turnId };
}
