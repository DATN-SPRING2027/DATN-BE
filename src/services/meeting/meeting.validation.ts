import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';

function invalid(message: string): never {
  throw new BadRequestException({ code: 'VALIDATION_FAILED', message });
}

export function parseObjectId(value: unknown): Types.ObjectId {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
    invalid('Invalid resource identifier.');
  }
  return new Types.ObjectId(value);
}

export function emptyMeetingBody(body: unknown): void {
  if (body === undefined) return;
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).length > 0
  )
    invalid('Request body must be an empty object.');
}

export function parseMeetingTitle(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    invalid('Provide a meeting title.');
  const record = body as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== 'title') ||
    typeof record.title !== 'string'
  )
    invalid('Provide only a meeting title.');
  const title = record.title.trim();
  if (
    title.length < 1 ||
    title.length > 120 ||
    [...title].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    invalid('Title must contain 1–120 printable characters.');
  return title;
}

export function parseMeetingPagination(query: Record<string, unknown>): {
  limit: number;
  afterId?: string;
  status?: 'OPEN' | 'ENDED';
} {
  if (
    Object.keys(query).some(
      (key) => !['limit', 'afterId', 'status'].includes(key),
    )
  )
    invalid('Unsupported meeting query parameter.');
  const raw = query.limit;
  if (raw !== undefined && (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)))
    invalid('Limit must be an integer from 1 to 100.');
  const limit = raw === undefined ? 20 : Number(raw);
  if (limit < 1 || limit > 100)
    invalid('Limit must be an integer from 1 to 100.');
  if (
    query.status !== undefined &&
    query.status !== 'OPEN' &&
    query.status !== 'ENDED'
  )
    invalid('Status must be OPEN or ENDED.');
  const status = query.status;
  if (query.afterId !== undefined)
    return {
      limit,
      afterId: parseObjectId(query.afterId).toHexString(),
      ...(status ? { status } : {}),
    };
  return { limit, ...(status ? { status } : {}) };
}
