import type { ConfigService } from '@nestjs/config';
import { SensitiveDataBlockedException } from '../work-note-agent/security/llm-security-gateway';
import {
  WorkReportDraftSynthesizer,
  enforceGroundedCitations,
} from './work-report-draft.synthesizer';
import { WorkReportDriftVerifier } from './work-report-drift.verifier';
import {
  WorkReportEmbeddingClient,
  computeLocalHashedEmbedding,
  cosineSimilarity,
} from './work-report-embedding.client';
import { WorkReportLlmClient } from './work-report-llm.client';
import { WorkReportPeriodPulseService } from './work-report-period-pulse.service';
import type { WorkReportCollectedEvidence } from './work-report-ai.types';

function mockConfig(values: Record<string, unknown>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

describe('Work Report AI Core (Embedding, LLM Security, Auto-Draft, Drift Verifier, Period Pulse)', () => {
  const orgId = '650000000000000000000001';
  const projectId = '650000000000000000000011';
  const authorId = '650000000000000000000101';
  const taskDoneId = '650000000000000000001001';
  const taskInProgressId = '650000000000000000001002';
  const taskBlockedId = '650000000000000000001003';

  const baseEvidence: WorkReportCollectedEvidence = {
    taskSnapshot: {
      organizationId: orgId,
      projectId,
      authorUserId: authorId,
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2026-12-07T23:59:59.000Z',
      capturedAt: '2026-12-07T12:00:00.000Z',
      tasks: [
        {
          id: taskDoneId,
          key: 'CNT-101',
          title: 'Xây dựng API đăng nhập OAuth Google cho người dùng',
          descriptionExcerpt: 'Tích hợp callback OAuth2 và kiểm tra state CSRF',
          status: 'DONE',
          priority: 'HIGH',
          type: 'TASK',
          assigneeId: authorId,
          dueDate: '2026-12-06T00:00:00.000Z',
          completedAt: '2026-12-05T15:00:00.000Z',
          updatedAt: '2026-12-05T15:00:00.000Z',
          isOverdue: false,
          isBlocked: false,
        },
        {
          id: taskInProgressId,
          key: 'CNT-102',
          title: 'Tối ưu truy vấn bảng báo cáo doanh thu tháng',
          descriptionExcerpt:
            'Thêm compound index MongoDB và cursor pagination',
          status: 'IN_PROGRESS',
          priority: 'MEDIUM',
          type: 'TASK',
          assigneeId: authorId,
          dueDate: '2026-12-10T00:00:00.000Z',
          completedAt: null,
          updatedAt: '2026-12-06T10:00:00.000Z',
          isOverdue: false,
          isBlocked: false,
        },
        {
          id: taskBlockedId,
          key: 'CNT-103',
          title: 'Cấu hình webhook thanh toán Stripe trên staging',
          descriptionExcerpt:
            'Đang chờ cấp quyền secret key từ đối tác thanh toán',
          status: 'BLOCKED',
          priority: 'HIGH',
          type: 'BUG',
          assigneeId: authorId,
          dueDate: '2026-12-03T00:00:00.000Z',
          completedAt: null,
          updatedAt: '2026-12-04T08:00:00.000Z',
          isOverdue: true,
          isBlocked: true,
        },
      ],
      events: [
        {
          id: '650000000000000000002001',
          taskId: taskDoneId,
          taskKey: 'CNT-101',
          eventType: 'TASK_STATUS_TRANSITIONED',
          actorId: authorId,
          fromStatus: 'IN_PROGRESS',
          toStatus: 'DONE',
          occurredAt: '2026-12-05T15:00:00.000Z',
        },
        {
          id: '650000000000000000002002',
          taskId: taskBlockedId,
          taskKey: 'CNT-103',
          eventType: 'TASK_STATUS_TRANSITIONED',
          actorId: authorId,
          fromStatus: 'IN_PROGRESS',
          toStatus: 'BLOCKED',
          reason: 'Chưa có khóa sandbox từ đội tài chính',
          occurredAt: '2026-12-04T08:00:00.000Z',
        },
      ],
      worklogs: [
        {
          id: '650000000000000000003001',
          taskId: taskDoneId,
          taskKey: 'CNT-101',
          authorId,
          minutes: 240,
          note: 'Hoàn tất OAuth callback và unit test',
          loggedAt: '2026-12-05T14:00:00.000Z',
        },
        {
          id: '650000000000000000003002',
          taskId: taskInProgressId,
          taskKey: 'CNT-102',
          authorId,
          minutes: 120,
          note: 'Đo hiệu năng aggregation pipeline',
          loggedAt: '2026-12-06T09:00:00.000Z',
        },
      ],
      totalLoggedMinutes: 360,
      overdueTasks: [],
      blockedTasks: [],
    },
    taskNotes: [
      {
        id: '6500000000000000000040aa',
        citationCode: 'NOTE-0040AA',
        taskId: taskDoneId,
        taskKey: 'CNT-101',
        title: 'Ghi chú bảo mật state OAuth',
        excerpt: 'Sử dụng HttpOnly cookie nonce cho state callback.',
        createdAt: '2026-12-05T14:30:00.000Z',
      },
    ],
  };
  baseEvidence.taskSnapshot.overdueTasks = [baseEvidence.taskSnapshot.tasks[2]];
  baseEvidence.taskSnapshot.blockedTasks = [baseEvidence.taskSnapshot.tasks[2]];

  describe('WorkReportEmbeddingClient & Local Fallback', () => {
    it('computes higher cosine similarity for semantically matching Vietnamese phrases without GPU', () => {
      const claim = computeLocalHashedEmbedding(
        'Đã hoàn thành tính năng đăng nhập OAuth Google cho người dùng',
      );
      const relatedTask = computeLocalHashedEmbedding(
        'CNT-101 Xây dựng API đăng nhập OAuth Google cho người dùng Tích hợp callback OAuth2',
      );
      const unrelatedTask = computeLocalHashedEmbedding(
        'CNT-103 Cấu hình webhook thanh toán Stripe trên staging',
      );

      expect(cosineSimilarity(claim, relatedTask)).toBeGreaterThan(
        cosineSimilarity(claim, unrelatedTask),
      );
      expect(cosineSimilarity(claim, relatedTask)).toBeGreaterThan(0.35);
    });

    it('blocks private keys via WorkNoteLlmSecurityGateway before calling remote embedding API', async () => {
      const fetchMock = jest.fn();
      const client = new WorkReportEmbeddingClient(
        mockConfig({
          WORK_REPORT_AI_ENABLED: true,
          WORK_REPORT_AI_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
          WORK_REPORT_AI_EMBEDDING_API_KEY: 'sk-test-placeholder',
          WORK_REPORT_AI_EMBEDDING_MODEL: 'text-embedding-3-small',
          WORKNOTE_SECURITY_GATEWAY_MODE: 'enforce',
        }),
        fetchMock,
      );

      await expect(
        client.embedBatch([
          '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAnFakeSecretKeyBody\n-----END RSA PRIVATE KEY-----',
        ]),
      ).rejects.toThrow(SensitiveDataBlockedException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('falls back to local vectors when remote embedding API returns 503', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      });
      const client = new WorkReportEmbeddingClient(
        mockConfig({
          WORK_REPORT_AI_ENABLED: true,
          WORK_REPORT_AI_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
          WORK_REPORT_AI_EMBEDDING_API_KEY: 'sk-test-placeholder',
          WORK_REPORT_AI_EMBEDDING_MODEL: 'text-embedding-3-small',
        }),
        fetchMock,
      );

      const res = await client.embedBatch(['Tối ưu truy vấn báo cáo']);
      expect(res.backend).toBe('LOCAL_HASHED_NGRAM');
      expect(res.vectors).toHaveLength(1);
      expect(res.vectors[0]?.length).toBe(512);
    });

    it('chunks batches >128 texts and preserves every vector in exact 1-to-1 input order even when API returns out-of-order indices', async () => {
      const inputs = Array.from({ length: 160 }, (_, idx) => `item-${idx}`);
      const fetchMock = jest
        .fn()
        .mockImplementation((_url: unknown, init?: { body?: string }) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            input: string[];
          };
          const chunk = parsed.input;
          // Return chunk entries in reversed order with explicit `index`
          const data = chunk
            .map((text, idx) => {
              const idNum = Number(text.replace('item-', ''));
              return { index: idx, embedding: [idNum, idNum + 0.5] };
            })
            .reverse();
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ data }),
          });
        });

      const client = new WorkReportEmbeddingClient(
        mockConfig({
          WORK_REPORT_AI_ENABLED: true,
          WORK_REPORT_AI_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
          WORK_REPORT_AI_EMBEDDING_API_KEY: 'sk-test-placeholder',
          WORK_REPORT_AI_EMBEDDING_MODEL: 'text-embedding-3-small',
        }),
        fetchMock,
      );

      const res = await client.embedBatch(inputs);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(res.backend).toBe('REMOTE_API');
      expect(res.vectors).toHaveLength(160);
      expect(res.vectors[0]).toEqual([0, 0.5]);
      expect(res.vectors[127]).toEqual([127, 127.5]);
      expect(res.vectors[128]).toEqual([128, 128.5]);
      expect(res.vectors[159]).toEqual([159, 159.5]);
    });

    it('falls back uniformly to local vectors across all inputs if remote API returns duplicate indices', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            data: [
              { index: 0, embedding: [1, 0] },
              { index: 0, embedding: [0, 1] },
            ],
          }),
      });
      const client = new WorkReportEmbeddingClient(
        mockConfig({
          WORK_REPORT_AI_ENABLED: true,
          WORK_REPORT_AI_EMBEDDING_BASE_URL: 'https://embed.example.com/v1',
          WORK_REPORT_AI_EMBEDDING_API_KEY: 'sk-test-placeholder',
          WORK_REPORT_AI_EMBEDDING_MODEL: 'text-embedding-3-small',
        }),
        fetchMock,
      );

      const res = await client.embedBatch(['Alpha task', 'Beta task']);
      expect(res.backend).toBe('LOCAL_HASHED_NGRAM');
      expect(res.vectors).toHaveLength(2);
      expect(res.vectors[0]).toHaveLength(512);
      expect(res.vectors[1]).toHaveLength(512);
    });
  });

  describe('WorkReportDraftSynthesizer', () => {
    it('synthesizes grounded Markdown draft with real [TASK-xx] and [NOTE-xx] citations in symbolic fallback mode', async () => {
      const llm = new WorkReportLlmClient(
        mockConfig({ WORK_REPORT_AI_ENABLED: false }),
      );
      const synthesizer = new WorkReportDraftSynthesizer(llm);

      const draft = await synthesizer.synthesize({
        reportId: '650000000000000000009001',
        projectId,
        authorUserId: authorId,
        authorName: 'Nguyễn Văn A',
        reportScope: 'MEMBER',
        frequency: 'WEEKLY',
        periodStart: '2026-12-01T00:00:00.000Z',
        periodEnd: '2026-12-07T23:59:59.000Z',
        language: 'vi',
        evidence: baseEvidence,
      });

      expect(draft.mode).toBe('SYMBOLIC_FALLBACK');
      expect(draft.contentMarkdown).toContain('[CNT-101]');
      expect(draft.contentMarkdown).toContain('[CNT-102]');
      expect(draft.contentMarkdown).toContain('[CNT-103]');
      expect(draft.contentMarkdown).toContain('[NOTE-0040AA]');
      expect(draft.evidenceSummary.totalLoggedMinutes).toBe(360);
      expect(draft.evidenceSummary.tasksBlockedCount).toBe(1);
    });

    it('strips hallucinated task/note citation codes from LLM output', () => {
      const allowed = new Set(['CNT-101', 'NOTE-0040AA']);
      const cleaned = enforceGroundedCitations(
        '- Đã hoàn thành [CNT-101] và [FAKE-999] theo ghi chú [NOTE-0040AA] và [NOTE-FFFFFF].',
        allowed,
      );
      expect(cleaned).toContain('[CNT-101]');
      expect(cleaned).toContain('[NOTE-0040AA]');
      expect(cleaned).not.toContain('[FAKE-999]');
      expect(cleaned).not.toContain('[NOTE-FFFFFF]');
    });

    it('deduplicates tasks that are both active (IN_REVIEW) and overdue in Next Steps', async () => {
      const llm = new WorkReportLlmClient(
        mockConfig({ WORK_REPORT_AI_ENABLED: false }),
      );
      const synthesizer = new WorkReportDraftSynthesizer(llm);
      const overdueInReviewTask = {
        ...baseEvidence.taskSnapshot.tasks[1],
        id: '650000000000000000001099',
        key: 'PULSE-9',
        title: 'Fix duplicate ticket event on flaky 3G',
        status: 'IN_REVIEW' as const,
        dueDate: '2026-10-31T00:00:00.000Z',
        isOverdue: true,
        isBlocked: false,
      };
      const customEvidence: WorkReportCollectedEvidence = {
        taskSnapshot: {
          ...baseEvidence.taskSnapshot,
          tasks: [overdueInReviewTask],
          events: [],
          worklogs: [],
          overdueTasks: [overdueInReviewTask],
          blockedTasks: [],
        },
        taskNotes: [],
      };

      const draft = await synthesizer.synthesize({
        reportId: '650000000000000000009002',
        projectId,
        authorUserId: authorId,
        authorName: 'Member 1',
        reportScope: 'MEMBER',
        frequency: 'WEEKLY',
        periodStart: '2026-12-01T00:00:00.000Z',
        periodEnd: '2026-12-07T23:59:59.000Z',
        language: 'en',
        evidence: customEvidence,
      });

      const nextStepsSection = draft.contentMarkdown.split('## Next Steps')[1];
      const matches = nextStepsSection?.match(/\[PULSE-9\]/g) ?? [];
      expect(matches).toHaveLength(1);
    });
  });

  describe('WorkReportDriftVerifier', () => {
    const embeddingClient = new WorkReportEmbeddingClient(
      mockConfig({ WORK_REPORT_AI_ENABLED: false }),
    );
    const llmClient = new WorkReportLlmClient(
      mockConfig({ WORK_REPORT_AI_ENABLED: false }),
    );
    const verifier = new WorkReportDriftVerifier(embeddingClient, llmClient);

    it('maps natural-language claims without task keys, detects STATUS_CONFLICT and HIDDEN_BLOCKER, and extracts verifiedTaskIds', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        title: 'Báo cáo tuần 1 tháng 12',
        contentMarkdown: [
          '## Công việc đã làm',
          '- Đã hoàn thành API đăng nhập OAuth Google cho người dùng và kiểm thử callback.',
          '- Đã hoàn thành xong toàn bộ tối ưu truy vấn bảng báo cáo doanh thu tháng.',
          '- Hỗ trợ khách hàng đổi logo sự kiện nội bộ không nằm trong backlog.',
        ].join('\n'),
        evidence: baseEvidence,
      });

      expect(result.counts.verified).toBe(1);
      expect(result.counts.statusConflict).toBe(1);
      expect(result.counts.hiddenBlocker).toBe(1);
      expect(result.counts.lowEvidence).toBe(1);
      expect(result.overallVerdict).toBe('HIGH_DRIFT');

      const oauthClaim = result.claims.find((c) =>
        c.claimText.includes('OAuth Google'),
      );
      expect(oauthClaim?.verdict).toBe('VERIFIED');
      expect(oauthClaim?.matchedTaskKey).toBe('CNT-101');

      const revenueClaim = result.claims.find((c) =>
        c.claimText.includes('báo cáo doanh thu'),
      );
      expect(revenueClaim?.verdict).toBe('STATUS_CONFLICT');
      expect(revenueClaim?.matchedTaskKey).toBe('CNT-102');
      expect(revenueClaim?.matchedTaskStatus).toBe('IN_PROGRESS');

      expect(result.hiddenBlockers).toHaveLength(1);
      expect(result.hiddenBlockers[0]?.taskKey).toBe('CNT-103');
      expect(result.hiddenBlockers[0]?.isBlocked).toBe(true);

      // Only VERIFIED task IDs may be propagated to SAG typed_links
      expect(result.verifiedTaskIds).toEqual([taskDoneId]);
    });

    it('does not flag HIDDEN_BLOCKER when the blocked/overdue task is mentioned in the report', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        title: 'Báo cáo tuần đầy đủ',
        contentMarkdown: [
          '## Hoàn thành',
          '- Đã xong [CNT-101] đăng nhập OAuth Google.',
          '## Đang triển khai',
          '- Đang tiếp tục tối ưu truy vấn bảng báo cáo doanh thu [CNT-102].',
          '## Vướng mắc',
          '- Đang bị chặn ở cấu hình webhook thanh toán Stripe trên staging [CNT-103] vì chờ khóa sandbox.',
        ].join('\n'),
        evidence: baseEvidence,
      });

      expect(result.counts.statusConflict).toBe(0);
      expect(result.counts.hiddenBlocker).toBe(0);
      expect(result.overallVerdict).toBe('ALIGNED');
      expect(result.verifiedTaskIds).toEqual(
        expect.arrayContaining([taskDoneId, taskInProgressId, taskBlockedId]),
      );
    });

    it('classifies unknown explicit task keys like [GHOST-999] as LOW_EVIDENCE and emits English explanations when language=en', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        language: 'en',
        title: 'Periodic Work Report (2026-12-01 → 2026-12-07)',
        contentMarkdown: [
          '## Completed Work',
          '- Completed [CNT-101] OAuth Google login API.',
          '- Completed [CNT-102] monthly revenue report query optimization.',
          '- Completed [GHOST-999] Upgrade Redis Cluster to latest major version.',
        ].join('\n'),
        evidence: baseEvidence,
      });

      const ghostClaim = result.claims.find((c) =>
        c.claimText.includes('GHOST-999'),
      );
      expect(ghostClaim?.verdict).toBe('LOW_EVIDENCE');
      expect(ghostClaim?.matchedTaskKey).toBeUndefined();
      expect(ghostClaim?.explanation).toContain('does not exist');

      const conflictClaim = result.claims.find((c) =>
        c.claimText.includes('CNT-102'),
      );
      expect(conflictClaim?.verdict).toBe('STATUS_CONFLICT');
      expect(conflictClaim?.explanation).toContain('currently IN_PROGRESS');

      const verifiedClaim = result.claims.find((c) =>
        c.claimText.includes('CNT-101'),
      );
      expect(verifiedClaim?.verdict).toBe('VERIFIED');
      expect(verifiedClaim?.explanation).toContain('Matches [CNT-101]');

      expect(result.hiddenBlockers).toHaveLength(1);
      expect(result.hiddenBlockers[0]?.reason).toContain(
        'omitted from the report',
      );
    });

    it('returns LOW_EVIDENCE when a valid Task Note code is cited for an unrelated claim', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        language: 'vi',
        title: 'Báo cáo tuần',
        contentMarkdown: [
          '## Công việc đã làm',
          '- Thiết kế banner quảng cáo sự kiện ra mắt sản phẩm mới [NOTE-0040AA].',
        ].join('\n'),
        evidence: baseEvidence,
      });

      expect(result.claims).toHaveLength(1);
      expect(result.claims[0]?.verdict).toBe('LOW_EVIDENCE');
      expect(result.claims[0]?.matchedNoteCode).toBe('NOTE-0040AA');
      expect(result.verifiedTaskIds).toEqual([]);
    });

    it('returns VERIFIED when a valid Task Note code genuinely supports the claim content', async () => {
      const noteOnlyEvidence: WorkReportCollectedEvidence = {
        ...baseEvidence,
        taskSnapshot: {
          ...baseEvidence.taskSnapshot,
          tasks: [],
          events: [],
          worklogs: [],
          overdueTasks: [],
          blockedTasks: [],
        },
      };
      const result = await verifier.verify({
        authorUserId: authorId,
        language: 'vi',
        title: 'Báo cáo tuần',
        contentMarkdown: [
          '## Công việc đã làm',
          '- Đã áp dụng HttpOnly cookie nonce cho state callback OAuth [NOTE-0040AA].',
        ].join('\n'),
        evidence: noteOnlyEvidence,
      });

      expect(result.claims).toHaveLength(1);
      expect(result.claims[0]?.verdict).toBe('VERIFIED');
      expect(result.claims[0]?.matchedNoteCode).toBe('NOTE-0040AA');
    });

    it('evaluates every cited task in a multi-task claim and flags STATUS_CONFLICT when one task is not DONE', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        language: 'vi',
        title: 'Báo cáo tuần',
        contentMarkdown: [
          '## Công việc đã làm',
          '- Đã hoàn thành [CNT-101] và [CNT-102] đúng kế hoạch.',
        ].join('\n'),
        evidence: baseEvidence,
      });

      expect(result.claims).toHaveLength(1);
      expect(result.claims[0]?.verdict).toBe('STATUS_CONFLICT');
      expect(result.claims[0]?.matchedTaskKey).toBe('CNT-102');
      expect(result.claims[0]?.matchedTaskStatus).toBe('IN_PROGRESS');
      expect(result.verifiedTaskIds).not.toContain(taskInProgressId);
    });

    it('verifies a multi-task claim when distinct clauses accurately reflect each task status', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        language: 'vi',
        title: 'Báo cáo tuần',
        contentMarkdown: [
          '## Tiến độ',
          '- Đã hoàn thành [CNT-101], còn [CNT-102] đang triển khai và [CNT-103] đang bị nghẽn.',
        ].join('\n'),
        evidence: baseEvidence,
      });

      expect(result.claims).toHaveLength(1);
      expect(result.claims[0]?.verdict).toBe('VERIFIED');
      expect(result.verifiedTaskIds).toEqual(
        expect.arrayContaining([taskDoneId, taskInProgressId, taskBlockedId]),
      );
      expect(result.hiddenBlockers).toHaveLength(0);
    });

    it('flags LOW_EVIDENCE when a multi-task claim mixes a real task with a non-existent task key', async () => {
      const result = await verifier.verify({
        authorUserId: authorId,
        language: 'en',
        title: 'Periodic Work Report',
        contentMarkdown: [
          '## Completed Work',
          '- Completed [CNT-101] and [GHOST-999].',
        ].join('\n'),
        evidence: baseEvidence,
      });

      expect(result.claims).toHaveLength(1);
      expect(result.claims[0]?.verdict).toBe('LOW_EVIDENCE');
      expect(result.claims[0]?.explanation).toContain('[GHOST-999]');
    });
  });

  describe('WorkReportPeriodPulseService', () => {
    it('clusters semantically overlapping blockers across multiple members and produces Leader Draft Seed', async () => {
      const embeddingClient = new WorkReportEmbeddingClient(
        mockConfig({ WORK_REPORT_AI_ENABLED: false }),
      );
      const llmClient = new WorkReportLlmClient(
        mockConfig({ WORK_REPORT_AI_ENABLED: false }),
      );
      const pulseService = new WorkReportPeriodPulseService(
        embeddingClient,
        llmClient,
      );

      const pulse = await pulseService.buildPeriodPulse({
        projectId,
        periodStart: '2026-12-01T00:00:00.000Z',
        periodEnd: '2026-12-07T23:59:59.000Z',
        language: 'vi',
        projectTasks: baseEvidence.taskSnapshot.tasks,
        memberReports: [
          {
            reportId: '650000000000000000008001',
            memberId: authorId,
            memberName: 'An Nguyễn',
            status: 'PENDING_REVIEW',
            title: 'Báo cáo An',
            contentMarkdown:
              '## Vướng mắc\n- Bị nghẽn cấu hình webhook thanh toán Stripe trên staging [CNT-103] do timeout kết nối.',
          },
          {
            reportId: '650000000000000000008002',
            memberId: '650000000000000000000102',
            memberName: 'Bình Trần',
            status: 'APPROVED',
            title: 'Báo cáo Bình',
            contentMarkdown:
              '## Blockers\n- Lỗi timeout kết nối webhook thanh toán Stripe trên môi trường staging làm chậm test tích hợp.',
          },
        ],
      });

      expect(pulse.coverage.totalReports).toBe(2);
      expect(pulse.coverage.submittedCount).toBe(2);
      expect(pulse.blockerClusters.length).toBeGreaterThanOrEqual(1);
      expect(pulse.blockerClusters[0]?.memberCount).toBe(2);
      expect(pulse.blockerClusters[0]?.severity).toBe('HIGH');
      expect(pulse.leaderDraftSeed.title).toContain('2026-12-01');
      expect(pulse.leaderDraftSeed.contentMarkdown).toContain('CNT-101');
    });
  });
});
