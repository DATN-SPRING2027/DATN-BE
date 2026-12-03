import { BadRequestException } from '@nestjs/common';
import {
  parseMeetingTitle,
  parseMeetingPagination,
  parseObjectId,
} from './meeting.validation';

describe('meeting request validation', () => {
  it('normalizes a title and rejects additional fields', () => {
    expect(parseMeetingTitle({ title: '  Đồng bộ sprint  ' })).toBe(
      'Đồng bộ sprint',
    );
    expect(() =>
      parseMeetingTitle({ title: 'Hello', createdBy: 'forged' }),
    ).toThrow(BadRequestException);
  });
  it.each([
    null,
    [],
    {},
    { title: '' },
    { title: 'x'.repeat(121) },
    { title: 12 },
  ])('rejects invalid title %p', (value) => {
    expect(() => parseMeetingTitle(value)).toThrow(BadRequestException);
  });
  it('bounds and validates pagination before repository access', () => {
    expect(parseMeetingPagination({})).toEqual({ limit: 20 });
    expect(
      parseMeetingPagination({ limit: '6', afterId: 'a'.repeat(24) }),
    ).toEqual({ limit: 6, afterId: 'a'.repeat(24) });
    for (const value of ['0', '101', '1.5', '1e2', ['2']])
      expect(() => parseMeetingPagination({ limit: value })).toThrow(
        BadRequestException,
      );
    expect(() => parseMeetingPagination({ sort: 'evil' })).toThrow(
      BadRequestException,
    );
    expect(() => parseObjectId('not-an-id')).toThrow(BadRequestException);
  });
  it('filters meeting status on the server and rejects unknown or repeated values', () => {
    expect(parseMeetingPagination({ status: 'OPEN' })).toEqual({
      limit: 20,
      status: 'OPEN',
    });
    expect(
      parseMeetingPagination({
        status: 'ENDED',
        limit: '2',
        afterId: 'a'.repeat(24),
      }),
    ).toEqual({ limit: 2, status: 'ENDED', afterId: 'a'.repeat(24) });
    for (const status of ['ALL', 'open', '', ['OPEN', 'ENDED'], 1])
      expect(() => parseMeetingPagination({ status })).toThrow(
        BadRequestException,
      );
  });
});
