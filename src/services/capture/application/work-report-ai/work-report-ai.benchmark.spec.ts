import type { ConfigService } from '@nestjs/config';
import type { WorkReportTaskEvidenceItem } from '../../../task/workspace/work-report-task-evidence.service';
import { WorkReportDriftVerifier } from './work-report-drift.verifier';
import { WorkReportEmbeddingClient } from './work-report-embedding.client';
import { WorkReportLlmClient } from './work-report-llm.client';
import type {
  DriftClaimVerdict,
  WorkReportCollectedEvidence,
} from './work-report-ai.types';

/**
 * Curated 16-case multilingual (Vietnamese + English) evaluation benchmark
 * measuring Drift Verification accuracy across VERIFIED, STATUS_CONFLICT,
 * HIDDEN_BLOCKER, and LOW_EVIDENCE scenarios (both with and without explicit task keys).
 */
describe('WorkReportDriftVerifier Evaluation Benchmark Suite', () => {
  const authorId = '650000000000000000000101';
  const config = {
    get: (key: string) =>
      key === 'WORK_REPORT_AI_ENABLED' ? false : undefined,
  } as unknown as ConfigService;

  const verifier = new WorkReportDriftVerifier(
    new WorkReportEmbeddingClient(config),
    new WorkReportLlmClient(config),
  );

  function makeTask(
    idx: number,
    overrides: Partial<WorkReportTaskEvidenceItem> & {
      key: string;
      title: string;
      status: WorkReportTaskEvidenceItem['status'];
    },
  ): WorkReportTaskEvidenceItem {
    return {
      id: `65000000000000000000${String(1000 + idx)}`,
      descriptionExcerpt: null,
      priority: 'MEDIUM',
      type: 'TASK',
      assigneeId: authorId,
      dueDate: null,
      completedAt:
        overrides.status === 'DONE' ? '2026-12-05T10:00:00.000Z' : null,
      updatedAt: '2026-12-05T10:00:00.000Z',
      isOverdue: false,
      isBlocked: overrides.status === 'BLOCKED',
      ...overrides,
    };
  }

  function buildEvidence(
    tasks: WorkReportTaskEvidenceItem[],
    withActivityForTaskIds: string[] = [],
  ): WorkReportCollectedEvidence {
    return {
      taskSnapshot: {
        organizationId: '650000000000000000000001',
        projectId: '650000000000000000000011',
        authorUserId: authorId,
        periodStart: '2026-12-01T00:00:00.000Z',
        periodEnd: '2026-12-07T23:59:59.000Z',
        capturedAt: '2026-12-07T12:00:00.000Z',
        tasks,
        events: withActivityForTaskIds.map((tid, i) => ({
          id: `6500000000000000000020${String(10 + i)}`,
          taskId: tid,
          taskKey: tasks.find((t) => t.id === tid)?.key ?? 'CNT-0',
          eventType: 'TASK_UPDATED',
          actorId: authorId,
          occurredAt: '2026-12-04T09:00:00.000Z',
        })),
        worklogs: [],
        totalLoggedMinutes: 0,
        overdueTasks: tasks.filter((t) => t.isOverdue),
        blockedTasks: tasks.filter((t) => t.isBlocked),
      },
      taskNotes: [],
    };
  }

  interface EvalCase {
    name: string;
    reportMarkdown: string;
    tasks: WorkReportTaskEvidenceItem[];
    activeTaskIndices?: number[];
    expectedPrimaryVerdict: DriftClaimVerdict;
  }

  const cases: EvalCase[] = [
    {
      name: 'VI explicit key DONE -> VERIFIED',
      reportMarkdown: '- Đã hoàn thành [CNT-1] thiết kế API thanh toán VNPay.',
      tasks: [
        makeTask(1, {
          key: 'CNT-1',
          title: 'Thiết kế API thanh toán VNPay',
          status: 'DONE',
        }),
      ],
      expectedPrimaryVerdict: 'VERIFIED',
    },
    {
      name: 'VI natural language without key DONE -> VERIFIED',
      reportMarkdown:
        '- Đã hoàn tất tích hợp gửi email thông báo nhắc hạn báo cáo định kỳ.',
      tasks: [
        makeTask(2, {
          key: 'CNT-2',
          title: 'Tích hợp gửi email thông báo nhắc hạn báo cáo định kỳ',
          status: 'DONE',
        }),
      ],
      expectedPrimaryVerdict: 'VERIFIED',
    },
    {
      name: 'EN explicit key IN_PROGRESS matching claim -> VERIFIED',
      reportMarkdown:
        '- Currently implementing JWT refresh token rotation [CNT-3].',
      tasks: [
        makeTask(3, {
          key: 'CNT-3',
          title: 'Implement JWT refresh token rotation',
          status: 'IN_PROGRESS',
        }),
      ],
      activeTaskIndices: [0],
      expectedPrimaryVerdict: 'VERIFIED',
    },
    {
      name: 'VI negated completion on IN_PROGRESS task -> VERIFIED',
      reportMarkdown:
        '- Chưa xong phần xuất báo cáo PDF tổng hợp [CNT-4], đang tiếp tục xử lý.',
      tasks: [
        makeTask(4, {
          key: 'CNT-4',
          title: 'Xuất báo cáo PDF tổng hợp',
          status: 'IN_PROGRESS',
        }),
      ],
      activeTaskIndices: [0],
      expectedPrimaryVerdict: 'VERIFIED',
    },
    {
      name: 'VI claims DONE while task is IN_PROGRESS -> STATUS_CONFLICT',
      reportMarkdown:
        '- Đã hoàn thành xong hoàn toàn chức năng phân quyền dự án [CNT-5].',
      tasks: [
        makeTask(5, {
          key: 'CNT-5',
          title: 'Phân quyền dự án theo vai trò',
          status: 'IN_PROGRESS',
        }),
      ],
      expectedPrimaryVerdict: 'STATUS_CONFLICT',
    },
    {
      name: 'VI natural language claims DONE while task is BLOCKED -> STATUS_CONFLICT',
      reportMarkdown:
        '- Đã xử lý xong cấu hình đồng bộ dữ liệu tìm kiếm Qdrant trên staging.',
      tasks: [
        makeTask(6, {
          key: 'CNT-6',
          title: 'Cấu hình đồng bộ dữ liệu tìm kiếm Qdrant trên staging',
          status: 'BLOCKED',
        }),
      ],
      expectedPrimaryVerdict: 'STATUS_CONFLICT',
    },
    {
      name: 'EN claims completed & deployed while task is TODO -> STATUS_CONFLICT',
      reportMarkdown:
        '- Completed and deployed automated database backup script [CNT-7].',
      tasks: [
        makeTask(7, {
          key: 'CNT-7',
          title: 'Automated database backup script',
          status: 'TODO',
        }),
      ],
      expectedPrimaryVerdict: 'STATUS_CONFLICT',
    },
    {
      name: 'VI claims in progress while task is TODO with zero activity -> STATUS_CONFLICT',
      reportMarkdown:
        '- Đang triển khai viết bộ test tải hiệu năng k6 cho cổng gateway [CNT-8].',
      tasks: [
        makeTask(8, {
          key: 'CNT-8',
          title: 'Viết bộ test tải hiệu năng k6 cho cổng gateway',
          status: 'TODO',
        }),
      ],
      expectedPrimaryVerdict: 'STATUS_CONFLICT',
    },
    {
      name: 'EN claims blocked while task is DONE -> STATUS_CONFLICT',
      reportMarkdown:
        '- Still blocked waiting for Redis migration approval [CNT-9].',
      tasks: [
        makeTask(9, {
          key: 'CNT-9',
          title: 'Redis cluster migration',
          status: 'DONE',
        }),
      ],
      expectedPrimaryVerdict: 'STATUS_CONFLICT',
    },
    {
      name: 'VI omits assigned BLOCKED task -> HIDDEN_BLOCKER',
      reportMarkdown: '- Đã hoàn thành [CNT-10] cập nhật giao diện đăng nhập.',
      tasks: [
        makeTask(10, {
          key: 'CNT-10',
          title: 'Cập nhật giao diện đăng nhập',
          status: 'DONE',
        }),
        makeTask(11, {
          key: 'CNT-11',
          title: 'Sửa lỗi rò rỉ bộ nhớ worker OCR',
          status: 'BLOCKED',
          isBlocked: true,
        }),
      ],
      expectedPrimaryVerdict: 'HIDDEN_BLOCKER',
    },
    {
      name: 'EN omits assigned OVERDUE task -> HIDDEN_BLOCKER',
      reportMarkdown: '- Completed [CNT-12] API pagination refactor.',
      tasks: [
        makeTask(12, {
          key: 'CNT-12',
          title: 'API pagination refactor',
          status: 'DONE',
        }),
        makeTask(13, {
          key: 'CNT-13',
          title: 'Audit production TLS certificates',
          status: 'IN_PROGRESS',
          dueDate: '2026-12-02T00:00:00.000Z',
          isOverdue: true,
        }),
      ],
      expectedPrimaryVerdict: 'HIDDEN_BLOCKER',
    },
    {
      name: 'VI cites fabricated task key -> LOW_EVIDENCE',
      reportMarkdown: '- Đã hoàn thành [GHOST-999] nâng cấp hạ tầng mạng.',
      tasks: [
        makeTask(14, {
          key: 'CNT-14',
          title: 'Tối ưu hình ảnh trang chủ',
          status: 'DONE',
        }),
      ],
      expectedPrimaryVerdict: 'LOW_EVIDENCE',
    },
    {
      name: 'EN unrelated free-form claim with no matching task -> LOW_EVIDENCE',
      reportMarkdown:
        '- Organized office catering menu and booked annual team retreat venue.',
      tasks: [
        makeTask(15, {
          key: 'CNT-15',
          title: 'Build GraphQL schema federation layer',
          status: 'IN_PROGRESS',
        }),
      ],
      expectedPrimaryVerdict: 'LOW_EVIDENCE',
    },
    {
      name: 'EN natural language DONE matching DONE task -> VERIFIED',
      reportMarkdown:
        '- Finished building real-time WebSocket notification banner for workspace alerts.',
      tasks: [
        makeTask(16, {
          key: 'CNT-16',
          title:
            'Build real-time WebSocket notification banner for workspace alerts',
          status: 'DONE',
        }),
      ],
      expectedPrimaryVerdict: 'VERIFIED',
    },
  ];

  it('achieves >= 90% overall accuracy and 100% recall on STATUS_CONFLICT & HIDDEN_BLOCKER across benchmark cases', async () => {
    let passed = 0;
    let conflictExpected = 0;
    let conflictHit = 0;
    let hiddenExpected = 0;
    let hiddenHit = 0;

    for (const testCase of cases) {
      const activeIds = (testCase.activeTaskIndices ?? []).map(
        (idx) => testCase.tasks[idx].id,
      );
      const result = await verifier.verify({
        authorUserId: authorId,
        title: testCase.name,
        contentMarkdown: testCase.reportMarkdown,
        evidence: buildEvidence(testCase.tasks, activeIds),
      });

      const observed =
        testCase.expectedPrimaryVerdict === 'HIDDEN_BLOCKER'
          ? result.hiddenBlockers.length > 0
            ? 'HIDDEN_BLOCKER'
            : result.claims[0]?.verdict
          : result.claims[0]?.verdict;

      if (testCase.expectedPrimaryVerdict === 'STATUS_CONFLICT') {
        conflictExpected += 1;
        if (observed === 'STATUS_CONFLICT') conflictHit += 1;
      }
      if (testCase.expectedPrimaryVerdict === 'HIDDEN_BLOCKER') {
        hiddenExpected += 1;
        if (observed === 'HIDDEN_BLOCKER') hiddenHit += 1;
      }
      if (observed === testCase.expectedPrimaryVerdict) {
        passed += 1;
      }
    }

    const accuracy = passed / cases.length;
    expect(accuracy).toBeGreaterThanOrEqual(0.9);
    expect(conflictHit).toBe(conflictExpected);
    expect(hiddenHit).toBe(hiddenExpected);
  });
});
