import type { Request } from 'express';
import { resolveExpectedOrganizationHeader } from '../../../common/http/organization-header';
import { assertCookieAuthCsrf } from '../../../common/security/csrf';
import type { AiChatRequestHeaders } from '../ai-chat.types';

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    const first = value.find((item) => item.trim().length > 0);
    return first?.trim();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

/**
 * Extracts authenticated identity / org / request-id headers for Wave 4 AI GET routes.
 * Mirrors `AiChatController.readHeaders`.
 */
export function readAiRequestHeaders(
  request: Request & { requestId?: string },
): AiChatRequestHeaders {
  return {
    authorization: headerValue(request.headers.authorization),
    cookie: headerValue(request.headers.cookie),
    csrfToken: headerValue(request.headers['x-csrf-token']),
    organizationId: resolveExpectedOrganizationHeader(request.headers),
    requestId:
      request.requestId ?? headerValue(request.headers['x-request-id']),
  };
}

/**
 * Extracts headers AND enforces CSRF validation on cookie-authenticated POST/PUT/PATCH/DELETE
 * AI endpoints (contract §5.2, C07 & C10).
 */
export function readAiMutationHeaders(
  request: Request & { requestId?: string },
): AiChatRequestHeaders {
  const headers = readAiRequestHeaders(request);
  assertCookieAuthCsrf(
    headers.authorization,
    headers.cookie,
    headers.csrfToken,
    'CSRF_INVALID',
  );
  return headers;
}
