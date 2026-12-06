import { ConfigService } from '@nestjs/config';
import {
  ProposalStore,
  ProposalStoreError,
  type ProposalKvBackend,
} from '../../../integrations/ai-engine/ipc/proposal.store';
import { projectTurnUiPayload } from './ui-projector';

class MemProposalKv implements ProposalKvBackend {
  private readonly store = new Map<string, string>();
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }
  setPx(key: string, value: string): Promise<void> {
    this.store.set(key, value);
    return Promise.resolve();
  }
  setNxPx(key: string, value: string): Promise<boolean> {
    if (this.store.has(key)) return Promise.resolve(false);
    this.store.set(key, value);
    return Promise.resolve(true);
  }
  del(key: string): Promise<void> {
    this.store.delete(key);
    return Promise.resolve();
  }
}

describe('Phase U1 Proposal Patch-Commit Guard & Compact UI Block Projector (OU.1)', () => {
  const ACTOR_ID = '6ad88b6fed7cd148fcd0e616';
  const ORG_ID = '6ad88b71ed7cd148fcd0e619';
  const PROJECT_ID = '6ad88b71ed7cd148fcd0e620';

  it('OU.1c: ProposalStore allows owner field edits via writesOverride while blocking tool swap & locking projectId', async () => {
    const store = new ProposalStore(new ConfigService(), new MemProposalKv());
    const created = await store.create({
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      threadId: 'meeting-voice:m1:a1',
      summary: 'continuum_create_task(Sửa lỗi viên bay)',
      writes: [
        {
          name: 'continuum_create_task',
          args: {
            projectId: PROJECT_ID,
            title: 'Sửa lỗi viên bay',
            priority: 'MEDIUM',
          },
        },
      ],
    });

    // 1. Attempt to swap tool name -> MUST reject with PROPOSAL_FORBIDDEN!
    await expect(
      store.commit({
        proposalId: created.proposalId,
        actorId: ACTOR_ID,
        organizationId: ORG_ID,
        writesOverride: [
          {
            name: 'continuum_delete_task',
            args: { projectId: PROJECT_ID, taskId: '123' },
          },
        ],
        preflightFn: () => Promise.resolve({ ok: true, items: [{ ok: true }] }),
        executeFn: () => Promise.resolve({ ok: true, data: {} }),
      }),
    ).rejects.toThrow(ProposalStoreError);

    // 2. Legitimate inline edit of title + priority (even if malicious projectId was passed, projectId stays locked!)
    let executedArgs: Record<string, unknown> = {};
    const committed = await store.commit({
      proposalId: created.proposalId,
      actorId: ACTOR_ID,
      organizationId: ORG_ID,
      writesOverride: [
        {
          name: 'continuum_create_task',
          args: {
            projectId: 'ffffffffffffffffffffffff',
            title: 'Sửa lỗi cổng VNPAY',
            priority: 'HIGH',
          },
        },
      ],
      preflightFn: (writes) => {
        expect(writes[0].args.projectId).toBe(PROJECT_ID);
        return Promise.resolve({ ok: true, items: [{ ok: true }] });
      },
      executeFn: (write) => {
        executedArgs = write.args;
        return Promise.resolve({
          ok: true,
          data: { id: 'task-118', key: 'BE-118', title: write.args.title },
        });
      },
    });

    expect(committed.alreadyCommitted).toBe(false);
    expect(executedArgs.projectId).toBe(PROJECT_ID);
    expect(executedArgs.title).toBe('Sửa lỗi cổng VNPAY');
    expect(executedArgs.priority).toBe('HIGH');
  });

  it('OU.1d: projectTurnUiPayload builds KPI strip, compact task list, rich citations, and receipt card within <=12KB', () => {
    const fiftyTasks = Array.from({ length: 50 }, (_, idx) => ({
      id: `6ad88b71ed7cd148fcd0e6${String(idx).padStart(2, '0')}`,
      key: `BE-${100 + idx}`,
      title: `Tối ưu phân hệ thanh toán bước ${idx + 1} với mô tả chi tiết khá dài để kiểm tra giới hạn gói tin`,
      status:
        idx % 3 === 0 ? 'BLOCKED' : idx % 2 === 0 ? 'IN_PROGRESS' : 'DONE',
      priority: idx % 4 === 0 ? 'HIGH' : 'MEDIUM',
      dueDate: '2026-12-10',
    }));

    const projected = projectTurnUiPayload({
      turnId: 'turn-u1',
      scope: 'ROOM',
      speakerId: ACTOR_ID,
      speakerName: 'Nguyễn An',
      output:
        'Sprint 4 có 50 công việc, trong đó 17 việc bị chặn [R1, R2] theo quy định kiến trúc [1] và trao đổi vừa rồi [S1].',
      citations: [
        {
          n: 1,
          document_id: '6ad88b71ed7cd148fcd0e699',
          document_name: 'Kiến trúc Hệ thống Thanh toán',
          heading: '3.2 Cổng VNPAY',
          snippet: 'Mọi giao dịch timeout sau 15 giây phải đối soát tự động.',
        },
        {
          ref: 'R1',
          provenance: 'operational_live',
          tool: 'continuum_get_project_task_summary',
          summary: JSON.stringify({
            total: 50,
            overdue: 4,
            byStatus: [
              { key: 'DONE', count: 16 },
              { key: 'IN_PROGRESS', count: 17 },
              { key: 'BLOCKED', count: 17 },
            ],
          }),
        },
        {
          ref: 'R2',
          provenance: 'operational_live',
          tool: 'continuum_list_tasks',
          summary: JSON.stringify({ items: fiftyTasks }),
        },
      ],
      sessionCitations: [
        {
          ref: 'S1',
          snippet:
            '[Trần Minh @ 1020ms]: Cổng VNPAY đang trả mã 504 ở sandbox.',
        },
      ],
      steps: [
        {
          kind: 'operational_proposal',
          status: 'committed',
          proposal_id: 'prop-99',
          summary: 'continuum_create_task(Sửa lỗi VNPAY)',
          results: [
            {
              name: 'continuum_create_task',
              ok: true,
              data: {
                id: '6ad88b71ed7cd148fcd0e688',
                key: 'BE-210',
                title: 'Sửa lỗi VNPAY',
                status: 'TODO',
                priority: 'HIGH',
              },
            },
          ],
        },
      ],
    });

    const byteLength = new TextEncoder().encode(
      JSON.stringify(projected),
    ).byteLength;
    expect(byteLength).toBeLessThanOrEqual(12_288);
    expect(projected.uiBlocks.some((b) => b.kind === 'kpi_strip')).toBe(true);
    expect(projected.uiBlocks.some((b) => b.kind === 'task_list')).toBe(true);
    expect(projected.uiBlocks.some((b) => b.kind === 'receipt_list')).toBe(
      true,
    );
    expect(projected.citationMap['1']?.title).toContain('Kiến trúc');
    expect(projected.citationMap['R1']?.kind).toBe('operational');
    expect(projected.citationMap['S1']?.kind).toBe('session');
  });

  it('auto-derives kpi_strip metrics directly from continuum_list_tasks items when summary tool was not called separately', () => {
    const projected = projectTurnUiPayload({
      turnId: 'turn-list-kpi',
      scope: 'ROOM',
      speakerId: '6ad88b6fed7cd148fcd0e616',
      speakerName: 'Leader',
      output: 'Hiện dự án có 3 công việc [R1].',
      citations: [
        {
          ref: 'R1',
          provenance: 'operational_live',
          tool: 'continuum_list_tasks',
          summary: JSON.stringify({
            items: [
              { id: '1', key: 'K-1', title: 'Task 1', status: 'DONE' },
              { id: '2', key: 'K-2', title: 'Task 2', status: 'IN_PROGRESS' },
              { id: '3', key: 'K-3', title: 'Task 3', status: 'BLOCKED' },
            ],
          }),
        },
      ],
    });
    const kpi = projected.uiBlocks.find((b) => b.kind === 'kpi_strip');
    expect(kpi).toBeDefined();
    if (kpi?.kind === 'kpi_strip') {
      expect(kpi.metrics.find((m) => m.key === 'total')?.count).toBe(3);
      expect(kpi.metrics.find((m) => m.key === 'done')?.count).toBe(1);
      expect(kpi.metrics.find((m) => m.key === 'in_progress')?.count).toBe(1);
      expect(kpi.metrics.find((m) => m.key === 'blocked')?.count).toBe(1);
    }
  });

  it('recovers task_list items cleanly even when operational summary string was truncated mid-JSON', () => {
    const rawTruncated = `${JSON.stringify({
      items: [
        {
          id: 't1',
          key: 'DATN-KI8-1',
          title: 'Kiến trúc hệ thống',
          status: 'IN_PROGRESS',
          priority: 'HIGH',
        },
        {
          id: 't2',
          key: 'DATN-KI8-2',
          title: 'Tích hợp Workspace API',
          status: 'TODO',
          priority: 'MEDIUM',
        },
      ],
    }).slice(0, -2)},{"id":"t3","key":"DATN-KI8-3","title":"Cut... [truncated]`;

    const projected = projectTurnUiPayload({
      turnId: 'turn-trunc',
      scope: 'ROOM',
      speakerId: ACTOR_ID,
      speakerName: 'Leader',
      output: 'Dự án có 2 công việc chính [R1].',
      citations: [
        {
          ref: 'R1',
          provenance: 'operational_live',
          tool: 'continuum_list_tasks',
          summary: rawTruncated,
        },
      ],
    });

    const taskList = projected.uiBlocks.find((b) => b.kind === 'task_list');
    expect(taskList).toBeDefined();
    if (taskList?.kind === 'task_list') {
      expect(taskList.items).toHaveLength(2);
      expect(taskList.items[0].key).toBe('DATN-KI8-1');
    }
    expect(projected.uiBlocks.some((b) => b.kind === 'kpi_strip')).toBe(true);
  });
});
