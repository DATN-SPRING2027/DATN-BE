import {
  isKnowledgeSyncRevoked,
  projectKnowledgeAvailability,
  sanitizeKnowledgeErrorCode,
  sanitizeKnowledgeErrorObject,
} from './knowledge-availability.projector';

describe('knowledge-availability.projector', () => {
  describe('sanitizeKnowledgeErrorCode', () => {
    it('maps raw provider exceptions, stack traces, and URLs to fixed safe codes without leaking details', () => {
      expect(
        sanitizeKnowledgeErrorCode(
          'SAG_UPLOAD_FAILED_503: upstream http://10.0.0.5:8000 ECONNREFUSED secret=abc',
        ),
      ).toBe('SAG_UNAVAILABLE');
      expect(
        sanitizeKnowledgeErrorCode('SAG_SEARCH_READY_TIMEOUT:PENDING'),
      ).toBe('SAG_TIMEOUT');
      expect(
        sanitizeKnowledgeErrorCode({
          code: 'MINERU_PARSE_ERROR',
          message: 'Traceback (most recent call last): pdf corrupt /var/tmp/x',
        }),
      ).toBe('SAG_PARSE_FAILED');
      expect(
        sanitizeKnowledgeErrorCode({ message: 'Entity extraction graph fail' }),
      ).toBe('SAG_EXTRACT_FAILED');
      expect(
        sanitizeKnowledgeErrorCode('SAG_INDEX_FAILED:Qdrant upsert failed'),
      ).toBe('SAG_INDEX_FAILED');
      expect(sanitizeKnowledgeErrorCode('ARTIFACT_BYTES_UNAVAILABLE')).toBe(
        'SAG_STORAGE_ERROR',
      );
      expect(
        sanitizeKnowledgeErrorCode('unexpected internal SQL stacktrace'),
      ).toBe('SAG_UNKNOWN_ERROR');
      expect(sanitizeKnowledgeErrorCode(null)).toBeNull();
    });

    it('never leaks raw provider strings in sanitizeKnowledgeErrorObject', () => {
      const sanitized = sanitizeKnowledgeErrorObject(
        'SAG_UPLOAD_FAILED_502: Bearer super-secret-token at http://internal-sag:8000',
      );
      expect(sanitized).toEqual({
        code: 'SAG_UNAVAILABLE',
        message: 'Knowledge processing service is temporarily unavailable.',
      });
      expect(JSON.stringify(sanitized)).not.toContain('super-secret-token');
      expect(JSON.stringify(sanitized)).not.toContain('internal-sag');
    });
  });

  describe('projectKnowledgeAvailability', () => {
    it('marks CONFIRMED Task Notes without reviewStatus=APPROVED as NOT_ELIGIBLE', () => {
      const availability = projectKnowledgeAvailability({
        entityKind: 'WORK_NOTE',
        reviewVerdict: 'PENDING_REVIEW',
        lifecycleStatus: 'CONFIRMED',
        currentVersion: 1,
        approvedVersion: null,
        canControlKnowledge: true,
      });
      expect(availability).toMatchObject({
        reviewVerdict: 'PENDING_REVIEW',
        indexState: 'NOT_ELIGIBLE',
        currentVersion: 1,
        approvedVersion: null,
        activeIndexedVersion: null,
        pendingVersion: null,
        canRetry: false,
        canRevoke: false,
      });
    });

    it('preserves live indexed v1 while v2 is DRAFT and never reports v2 as INDEXED', () => {
      const availability = projectKnowledgeAvailability({
        entityKind: 'PROJECT_DOCUMENT',
        reviewVerdict: 'DRAFT',
        currentVersion: 2,
        approvedVersion: 1,
        approvedKnowledgeSync: {
          version: 1,
          status: 'SEARCH_READY',
          searchStatus: 'SEARCH_READY',
          searchReady: true,
          progress: 100,
          syncedAt: '2026-12-08T10:00:00.000Z',
        },
        canControlKnowledge: true,
      });
      expect(availability).toMatchObject({
        reviewVerdict: 'DRAFT',
        indexState: 'INDEXED',
        currentVersion: 2,
        approvedVersion: 1,
        activeIndexedVersion: 1,
        pendingVersion: 2,
        progress: 100,
        canRetry: false,
        canRevoke: true,
      });
    });

    it('reports v1 as activeIndexedVersion while approved v2 is QUEUED', () => {
      const availability = projectKnowledgeAvailability({
        entityKind: 'PROJECT_DOCUMENT',
        reviewVerdict: 'APPROVED',
        currentVersion: 2,
        approvedVersion: 2,
        previousIndexedVersion: 1,
        approvedKnowledgeSync: {
          version: 2,
          status: 'QUEUED_OUTBOX',
          searchStatus: 'PENDING',
          searchReady: false,
          progress: 5,
        },
        outbox: {
          status: 'PENDING',
          attemptCount: 1,
          nextAttemptAt: '2026-12-08T10:05:00.000Z',
        },
        canControlKnowledge: true,
      });
      expect(availability).toMatchObject({
        reviewVerdict: 'APPROVED',
        indexState: 'QUEUED',
        currentVersion: 2,
        approvedVersion: 2,
        activeIndexedVersion: 1,
        pendingVersion: 2,
        attemptCount: 1,
        outboxStatus: 'PENDING',
        nextAttemptAt: '2026-12-08T10:05:00.000Z',
        canRetry: false,
        canRevoke: true,
      });
    });

    it('disables canRetry and canRevoke for REVOKED sources and for non-reviewers on FAILED sources', () => {
      const revoked = projectKnowledgeAvailability({
        entityKind: 'PROJECT_DOCUMENT',
        reviewVerdict: 'APPROVED',
        currentVersion: 1,
        approvedVersion: 1,
        approvedKnowledgeSync: {
          version: 1,
          status: 'REVOKED',
          searchStatus: 'REVOKED',
          searchReady: false,
        },
        canControlKnowledge: true,
      });
      expect(isKnowledgeSyncRevoked({ status: 'REVOKED' })).toBe(true);
      expect(revoked).toMatchObject({
        indexState: 'REVOKED',
        activeIndexedVersion: null,
        canRetry: false,
        canRevoke: false,
        sanitizedErrorCode: null,
      });

      const failedForMember = projectKnowledgeAvailability({
        entityKind: 'WORK_REPORT',
        reviewVerdict: 'APPROVED',
        currentVersion: 1,
        approvedVersion: 1,
        outbox: {
          status: 'FAILED',
          attemptCount: 5,
          lastError: 'SAG_UPLOAD_FAILED_503: ECONNREFUSED 127.0.0.1:8000',
        },
        canControlKnowledge: false,
      });
      expect(failedForMember).toMatchObject({
        indexState: 'FAILED',
        sanitizedErrorCode: 'SAG_UNAVAILABLE',
        attemptCount: 5,
        canRetry: false,
        canRevoke: false,
      });

      const failedForReviewer = projectKnowledgeAvailability({
        entityKind: 'WORK_REPORT',
        reviewVerdict: 'APPROVED',
        currentVersion: 1,
        approvedVersion: 1,
        outbox: {
          status: 'FAILED',
          attemptCount: 5,
          lastError: 'SAG_UPLOAD_FAILED_503: ECONNREFUSED 127.0.0.1:8000',
        },
        canControlKnowledge: true,
      });
      expect(failedForReviewer.canRetry).toBe(true);
      expect(failedForReviewer.canRevoke).toBe(true);
    });
  });
});
