import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { AiChatService } from './ai-chat.service';
import {
  type AiChatSseFrame,
  mapSagCitation,
  mapSagMessage,
  mapSagSharedAnswer,
  sanitizeContinuumActorDisplayName,
  sanitizeContinuumActorHeaderName,
} from './ai-chat.types';
import { transformSagSseStream } from './ai-chat-sse.parser';
import type { AiEngineClient } from './ai-engine.port';
import { WorkNotesService } from '../../services/capture/application/work-notes.service';
import type { AuthenticationApplicationService } from '../../services/iam/application/authentication/authentication.application.service';
import type { HandoverIamScopeService } from '../../services/iam/application/projects/handover-iam-scope.service';
import type { IamActorContextService } from '../../services/iam/application/projects/iam-actor-context.service';
import type { ProjectService } from '../../services/iam/application/projects/project.service';
import type { PlatformAdministrationRepository } from '../../services/iam/application/platform/platform-administration.repository';

describe('AiChatService', () => {
  const actor = {
    id: '507f1f77bcf86cd799439011',
    email: 'member@continuum.ai',
    name: 'Nguyễn Văn Thắng\r\nĐức',
    organizationId: '507f1f77bcf86cd799439022',
    roles: ['MEMBER'],
  };
  const project = {
    id: '507f1f77bcf86cd799439033',
    organizationId: '507f1f77bcf86cd799439022',
    name: 'Continuum Core',
    code: 'CORE',
    status: 'ACTIVE' as const,
  };

  function setup() {
    const getCurrentIdentity = jest.fn().mockResolvedValue(actor);
    const getProject = jest.fn().mockResolvedValue(project);
    const resolveProjectActorContext = jest.fn(
      async (input: {
        actor: typeof actor;
        projectId: string;
        organizationHeader?: string;
      }) => {
        if (
          input.organizationHeader &&
          input.organizationHeader !== input.actor.organizationId
        ) {
          throw new NotFoundException({ code: 'PROJECT_NOT_FOUND' });
        }
        const proj = (await getProject(
          input.actor,
          input.projectId,
        )) as typeof project;
        if (proj.status !== 'ACTIVE') {
          throw new NotFoundException({ code: 'PROJECT_NOT_FOUND' });
        }
        return {
          actor: input.actor,
          project: {
            ...proj,
            visibility: 'PRIVATE',
          },
          isProjectMember: true,
          isProjectLeader: false,
          isOrganizationAdmin: input.actor.roles.includes('ADMIN'),
        };
      },
    );
    const listActiveMemberProjects = jest.fn().mockResolvedValue([
      {
        id: project.id,
        organizationId: project.organizationId,
        name: project.name,
        code: project.code,
        status: 'ACTIVE' as const,
        visibility: 'PRIVATE' as const,
      },
    ]);
    const requestMock = jest.fn();
    const requestStreamMock = jest.fn();

    const auth = {
      getCurrentIdentity,
    } as unknown as AuthenticationApplicationService;
    const projects = {
      get: getProject,
    } as unknown as ProjectService;
    const aiEngine: AiEngineClient = {
      request: requestMock,
      requestStream: requestStreamMock,
    };
    const actorContext = {
      resolveProjectActorContext,
      listActiveMemberProjects,
    } as unknown as IamActorContextService;
    const service = new AiChatService(
      auth,
      projects,
      aiEngine,
      undefined,
      undefined,
      undefined,
      actorContext,
    );
    return {
      service,
      getCurrentIdentity,
      getProject,
      resolveProjectActorContext,
      listActiveMemberProjects,
      requestMock,
      requestStreamMock,
    };
  }

  it('keeps the request ID on each SAG SSE call outside the identity-scoped session cache', async () => {
    const { service, getCurrentIdentity, requestMock, requestStreamMock } =
      setup();
    getCurrentIdentity
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce({ ...actor, id: '507f1f77bcf86cd799439044' });
    requestMock
      .mockResolvedValueOnce({ status: 200, body: { access_token: 'a.p.s' } })
      .mockResolvedValueOnce({ status: 200, body: { id: 'agent_1' } })
      .mockResolvedValueOnce({ status: 200, body: { access_token: 'b.p.s' } })
      .mockResolvedValueOnce({ status: 200, body: { id: 'agent_2' } });
    requestStreamMock.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        contentType: 'text/event-stream',
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
      }),
    );
    const headers = { authorization: 'Bearer continuum-a' };

    await service.openAskStream(
      { ...headers, requestId: 'req-ask' },
      project.id,
      'thread-1',
      { query: 'Hello' },
    );
    await service.openRegenerateStream(
      { ...headers, requestId: 'req-regenerate' },
      project.id,
      'thread-1',
      'message-1',
    );
    await service.openAskStream(
      { authorization: 'Bearer continuum-b', requestId: 'req-other' },
      project.id,
      'thread-2',
      { query: 'Hello' },
    );
    await service.openAskStream(headers, project.id, 'thread-1', {
      query: 'Hello again',
    });

    const upstreamHeaders = [
      { Authorization: 'Bearer a.p.s', 'x-request-id': 'req-ask' },
      { Authorization: 'Bearer a.p.s', 'x-request-id': 'req-regenerate' },
      { Authorization: 'Bearer b.p.s', 'x-request-id': 'req-other' },
      { Authorization: 'Bearer a.p.s' },
    ];
    expect(requestStreamMock).toHaveBeenCalledTimes(upstreamHeaders.length);
    upstreamHeaders.forEach((expectedHeaders, index) => {
      expect(requestStreamMock).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          headers: { ...expectedHeaders, 'X-Continuum-Rag-Trace': '1' },
        }),
      );
    });
    expect(requestMock).toHaveBeenCalledTimes(4);
  });

  it('never touches SAG when authentication or Project access fails', async () => {
    const { service, getCurrentIdentity, getProject, requestMock } = setup();
    getCurrentIdentity.mockRejectedValueOnce(new UnauthorizedException());
    await expect(
      service.listThreads({ cookie: 'continuum_access=bad' }, project.id, {
        limit: 20,
        offset: 0,
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(requestMock).not.toHaveBeenCalled();

    getProject.mockRejectedValueOnce(new NotFoundException());
    await expect(
      service.listThreads(
        { cookie: 'continuum_access=ok' },
        '507f1f77bcf86cd799439099',
        { limit: 20, offset: 0 },
      ),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    getProject.mockRejectedValueOnce(new ForbiddenException());
    await expect(
      service.createThread({ cookie: 'continuum_access=ok' }, project.id, {
        title: 'Test',
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('mints Project-scoped SAG JWT server-side, sanitizes actor name, and maps threads & ECCE messages safely', async () => {
    const { service, requestMock } = setup();
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'header.payload.signature' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_default_1' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          items: [
            {
              id: 'm1',
              thread_id: 't1',
              role: 'user',
              content: 'Chốt dùng PostgreSQL cho SAG nhé?',
              citations: [],
              steps: [],
              prompt_preview: '',
              status: 'ok',
              created_at: '2026-10-28T10:00:00Z',
            },
            {
              id: 'm2',
              thread_id: 't1',
              role: 'assistant',
              content: 'Đã xác nhận dùng PostgreSQL [1] và ghi nhớ phiên [S1].',
              prompt_preview: 'DO_NOT_LEAK_SYSTEM_PROMPT',
              status: 'ok',
              created_at: '2026-10-28T10:00:05Z',
              citations: [
                {
                  n: 1,
                  source_id: 'src-db',
                  source_name: 'DB Spec',
                  document_id: 'doc-db',
                  document_name: 'Database Architecture',
                  page_from: 2,
                  page_to: 2,
                  snippet: 'SAG uses PostgreSQL + Qdrant.',
                  mapped: true,
                  claim_level: 'claim',
                },
              ],
              steps: [
                {
                  kind: 'session_context',
                  step: 0,
                  name: 'session_context',
                  mode: 'on',
                  ms: 18,
                  session_citations: [
                    {
                      ref: 'S1',
                      source: 'selected_group',
                      group_id: 'g1',
                      turn_ids: ['m1'],
                      turn_range: [1, 1],
                      summary_excerpt: 'User confirmed PostgreSQL for SAG.',
                      mapped: true,
                      claim_level: 'claim',
                    },
                  ],
                },
                {
                  kind: 'tool',
                  step: 1,
                  name: 'search_context',
                  label: 'Search Project Knowledge',
                  ms: 95,
                  count: 4,
                  arguments: { raw_internal_filter: 'secret' },
                },
              ],
            },
          ],
          next_cursor: 'cursor_abc',
          has_more: true,
        },
      });

    const page = await service.listMessages(
      { authorization: 'Bearer continuum-jwt' },
      project.id,
      't1',
      { limit: 40, cursor: undefined },
    );

    expect(requestMock).toHaveBeenNthCalledWith(1, {
      path: '/api/v1/auth/continuum-login',
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Name': 'Nguyen Van Thang Duc',
        'X-Continuum-Organization-Id': project.organizationId,
        'X-Continuum-Project-Id': project.id,
      },
      body: { displayName: 'Nguyễn Văn Thắng Đức' },
    });

    expect(page).toEqual({
      items: [
        {
          id: 'm1',
          role: 'user',
          content: 'Chốt dùng PostgreSQL cho SAG nhé?',
          status: 'ok',
          citations: [],
          sessionCitations: [],
          retrievalSteps: [],
          createdAt: '2026-10-28T10:00:00Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          content: 'Đã xác nhận dùng PostgreSQL [1] và ghi nhớ phiên [S1].',
          status: 'ok',
          createdAt: '2026-10-28T10:00:05Z',
          citations: [
            {
              number: 1,
              sourceId: 'src-db',
              sourceName: 'DB Spec',
              documentId: 'doc-db',
              documentName: 'Database Architecture',
              label: 'Database Architecture',
              snippet: 'SAG uses PostgreSQL + Qdrant.',
              pageFrom: 2,
              pageTo: 2,
              mapped: true,
              claimLevel: 'claim',
            },
          ],
          sessionCitations: [
            {
              ref: 'S1',
              source: 'selected_group',
              groupId: 'g1',
              turnIds: ['m1'],
              turnRange: [1, 1],
              summaryExcerpt: 'User confirmed PostgreSQL for SAG.',
              mapped: true,
              claimLevel: 'claim',
            },
          ],
          retrievalSteps: [
            {
              kind: 'session_context',
              label: 'Session Memory (ECCE)',
              durationMs: 18,
              mode: 'on',
            },
            {
              kind: 'tool',
              label: 'Search Project Knowledge',
              durationMs: 95,
              count: 4,
            },
          ],
        },
      ],
      nextCursor: 'cursor_abc',
      hasMore: true,
    });
    expect(JSON.stringify(page)).not.toContain('DO_NOT_LEAK_SYSTEM_PROMPT');
    expect(JSON.stringify(page)).not.toContain('raw_internal_filter');
    expect(JSON.stringify(page)).not.toContain('header.payload.signature');
  });

  it('enriches completed stream event with persisted sessionCitations when SAG completes a turn', async () => {
    const { service, requestMock, requestStreamMock } = setup();
    const encoder = new TextEncoder();
    const sagStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: run.started\ndata: {"run_id":"r1","payload":{"user_message_id":"u1"}}\n\n' +
              'event: message.delta\ndata: {"payload":{"role":"assistant","delta":"Theo [S1], dùng Postgres."}}\n\n' +
              'event: run.completed\ndata: {"payload":{"message_id":"m-new","output":"Theo [S1], dùng Postgres.","answer_status":"answered","citations":[]}}\n\n',
          ),
        );
        controller.close();
      },
    });

    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'h.p.s' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_1' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          items: [
            {
              id: 'm-new',
              thread_id: 't1',
              role: 'assistant',
              content: 'Theo [S1], dùng Postgres.',
              status: 'ok',
              created_at: '2026-10-28T10:01:00Z',
              citations: [],
              steps: [
                {
                  kind: 'session_context',
                  step: 0,
                  name: 'session_context',
                  mode: 'on',
                  ms: 12,
                  session_citations: [
                    {
                      ref: 'S1',
                      source: 'recent_continuity',
                      group_id: null,
                      turn_ids: ['u0'],
                      turn_range: [1, 1],
                      summary_excerpt: 'Turn u0 chose Postgres.',
                      mapped: true,
                      claim_level: 'claim',
                    },
                  ],
                },
              ],
            },
          ],
          next_cursor: null,
          has_more: false,
        },
      });
    requestStreamMock.mockResolvedValueOnce({
      status: 200,
      contentType: 'text/event-stream',
      stream: sagStream,
    });

    const opened = await service.openAskStream(
      { authorization: 'Bearer continuum-jwt' },
      project.id,
      't1',
      { query: 'Nhắc lại lựa chọn DB?' },
      new AbortController().signal,
    );

    const events = [];
    for await (const ev of opened) {
      events.push(ev);
    }

    const completed = events.find((e) => e.event === 'completed');
    expect(completed).toEqual({
      event: 'completed',
      data: {
        messageId: 'm-new',
        content: 'Theo [S1], dùng Postgres.',
        answerStatus: 'answered',
        citations: [],
        sessionCitations: [
          {
            ref: 'S1',
            source: 'recent_continuity',
            groupId: null,
            turnIds: ['u0'],
            turnRange: [1, 1],
            summaryExcerpt: 'Turn u0 chose Postgres.',
            mapped: true,
            claimLevel: 'claim',
          },
        ],
        retrievalSteps: [
          {
            kind: 'session_context',
            label: 'Session Memory (ECCE)',
            durationMs: 12,
            mode: 'on',
          },
        ],
      },
    });
  });

  it('rejects malformed SAG login tokens with BadGatewayException', async () => {
    const { service, requestMock } = setup();
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: { access_token: 'not-a-jwt' },
    });
    await expect(
      service.listThreads({ authorization: 'Bearer ok' }, project.id, {
        limit: 20,
        offset: 0,
      }),
    ).rejects.toThrow(BadGatewayException);
  });

  it('normalizes real SAG session_memory citations (message_ids, primary_message_id, turn_ordinals) and filters mapped=false pool items', async () => {
    expect(sanitizeContinuumActorHeaderName('🚀✨')).toBe('Continuum user');
    expect(sanitizeContinuumActorDisplayName('🚀✨')).toBe('Continuum user');
    expect(sanitizeContinuumActorDisplayName('  KeyT  ')).toBe('KeyT');
    expect(sanitizeContinuumActorDisplayName('Trần Kim Thắng\r\n')).toBe(
      'Trần Kim Thắng',
    );

    const { service, requestMock } = setup();
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'h.p.s' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_real' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          items: [
            {
              id: 'm-ans',
              thread_id: 't1',
              role: 'assistant',
              content: 'Đã chốt kiến trúc theo [S1].',
              status: 'ok',
              created_at: '2026-10-28T12:00:00Z',
              citations: [],
              steps: [
                {
                  kind: 'session_context',
                  step: 0,
                  name: 'session_context',
                  mode: 'on',
                  ms: 21,
                  audit: {
                    selected_groups: [
                      {
                        citation_tag: 'S1',
                        primary_turn_id: 'msg-u2',
                        included_turn_ids: ['msg-u1', 'msg-u2'],
                      },
                    ],
                    recent_turn_ids: ['msg-u7', 'msg-u8'],
                  },
                  session_citations: [
                    {
                      kind: 'session_memory',
                      ref: 'S1',
                      primary_message_id: 'msg-u2',
                      message_ids: ['msg-u1', 'msg-u2'],
                      turn_ordinals: [1, 2],
                      epistemic_status: 'CONFIRMED',
                      sha256: 'abc123',
                      cited_source_ids: [],
                      mapped: true,
                      claim_level: 'claim',
                    },
                    {
                      kind: 'session_memory',
                      ref: 'S2',
                      primary_message_id: 'msg-u8',
                      message_ids: ['msg-u7', 'msg-u8'],
                      turn_ordinals: [7, 8],
                      epistemic_status: 'INFO',
                      sha256: 'def456',
                      cited_source_ids: [],
                      mapped: false,
                      claim_level: 'run',
                    },
                  ],
                },
              ],
            },
          ],
          next_cursor: null,
          has_more: false,
        },
      });

    const page = await service.listMessages(
      { authorization: 'Bearer ok' },
      project.id,
      't1',
      { limit: 40 },
    );

    expect(page.items[0]?.sessionCitations).toEqual([
      {
        ref: 'S1',
        source: 'selected_group',
        groupId: 'S1',
        turnIds: ['msg-u2', 'msg-u1'],
        turnRange: [1, 2],
        summaryExcerpt: 'Turns #1–#2 · CONFIRMED',
        mapped: true,
        claimLevel: 'claim',
      },
    ]);
  });

  it('caches resolved SAG session across consecutive calls while still enforcing Continuum RBAC on every request', async () => {
    const { service, getCurrentIdentity, getProject, requestMock } = setup();
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'cached.jwt.token' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_cached' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: [],
      })
      .mockResolvedValueOnce({
        status: 201,
        body: {
          id: 't-new',
          title: 'Cached thread',
          created_at: '2026-10-28T12:00:00Z',
          updated_at: '2026-10-28T12:00:00Z',
        },
      });

    await service.listThreads({ authorization: 'Bearer ok' }, project.id, {
      limit: 20,
      offset: 0,
    });
    await service.createThread({ authorization: 'Bearer ok' }, project.id, {
      title: 'Cached thread',
    });

    // Only 4 SAG HTTP calls total (login + agents/default + GET threads + POST threads), NOT 6!
    expect(requestMock).toHaveBeenCalledTimes(4);
    expect(getCurrentIdentity).toHaveBeenCalledTimes(2);
    expect(getProject).toHaveBeenCalledTimes(2);

    // Revoking project access immediately blocks the next call even with a warm SAG cache
    getProject.mockRejectedValueOnce(new ForbiddenException());
    await expect(
      service.listThreads({ authorization: 'Bearer ok' }, project.id, {
        limit: 20,
        offset: 0,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(requestMock).toHaveBeenCalledTimes(4);
  });

  it('manages single-vote feedback, creates shares with 201/200 preservation, and streams regenerations with lineage metadata', async () => {
    const { service, requestMock, requestStreamMock } = setup();
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'act.jwt.token' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_1' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          message_id: 'm2',
          rating: 'DISLIKE',
          reason_category: 'INACCURATE',
          reason_text: 'Sai công thức tính KPI.',
          updated_at: '2026-10-30T10:00:00Z',
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          feedback: {
            message_id: 'm2',
            rating: 'LIKE',
            reason_category: null,
            reason_text: null,
            updated_at: '2026-10-30T10:02:00Z',
          },
        },
      })
      .mockResolvedValueOnce({ status: 204, body: undefined })
      .mockResolvedValueOnce({
        status: 201,
        body: {
          id: 'sh_1',
          project_id: project.id,
          message_id: 'm2',
          created_at: '2026-10-30T10:03:00Z',
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          items: [
            {
              id: 'm3',
              thread_id: 't1',
              reply_to_message_id: 'm1',
              regenerated_from_message_id: 'm2',
              role: 'assistant',
              content: 'Bản trả lời mới [1].',
              status: 'ok',
              created_at: '2026-10-30T10:05:00Z',
              citations: [],
              steps: [],
            },
          ],
          next_cursor: null,
          has_more: false,
        },
      });

    const savedDislike = await service.putOwnFeedback(
      { authorization: 'Bearer ok' },
      project.id,
      't1',
      'm2',
      {
        rating: 'DISLIKE',
        reasonCategory: 'INACCURATE',
        reasonText: 'Sai công thức tính KPI.',
      },
    );
    expect(savedDislike).toEqual({
      messageId: 'm2',
      rating: 'DISLIKE',
      reasonCategory: 'INACCURATE',
      reasonText: 'Sai công thức tính KPI.',
      updatedAt: '2026-10-30T10:00:00Z',
    });

    const ownLike = await service.getOwnFeedback(
      { authorization: 'Bearer ok' },
      project.id,
      't1',
      'm2',
    );
    expect(ownLike).toEqual({
      feedback: {
        messageId: 'm2',
        rating: 'LIKE',
        updatedAt: '2026-10-30T10:02:00Z',
      },
    });

    await service.deleteOwnFeedback(
      { authorization: 'Bearer ok' },
      project.id,
      't1',
      'm2',
    );

    const shareCreated = await service.createShare(
      { authorization: 'Bearer ok' },
      project.id,
      't1',
      'm2',
    );
    expect(shareCreated).toEqual({
      status: 201,
      share: {
        id: 'sh_1',
        projectId: project.id,
        messageId: 'm2',
        createdAt: '2026-10-30T10:03:00Z',
      },
    });

    const encoder = new TextEncoder();
    const rawSse = [
      'event: run.started\ndata: {"run_id":"r2","type":"run.started","payload":{"user_message_id":"m1"}}\n\n',
      'event: run.completed\ndata: {"run_id":"r2","type":"run.completed","payload":{"message_id":"m3","reply_to_message_id":"m1","regenerated_from_message_id":"m2","output":"Bản trả lời mới [1].","answer_status":"answered","citations":[]}}\n\n',
    ].join('');
    requestStreamMock.mockResolvedValueOnce({
      status: 200,
      contentType: 'text/event-stream',
      stream: new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(encoder.encode(rawSse));
          ctrl.close();
        },
      }),
    });

    const frames = [];
    for await (const frame of await service.openRegenerateStream(
      { authorization: 'Bearer ok' },
      project.id,
      't1',
      'm2',
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual([
      {
        event: 'started',
        data: { runId: 'r2', threadId: 't1', userMessageId: 'm1' },
      },
      {
        event: 'completed',
        data: {
          messageId: 'm3',
          replyToMessageId: 'm1',
          regeneratedFromMessageId: 'm2',
          content: 'Bản trả lời mới [1].',
          answerStatus: 'answered',
          citations: [],
          sessionCitations: [],
          retrievalSteps: [],
        },
      },
    ]);
  });

  it('enforces ACTIVE Project membership for shared answers (denying non-member Org Managers and non-member PUBLIC viewers with safe 404)', async () => {
    const getCurrentIdentity = jest.fn().mockResolvedValue({
      ...actor,
      roles: ['ADMIN'],
    });
    const resolveProjectActorContext = jest.fn();
    const requestMock = jest.fn();
    const service = new AiChatService(
      { getCurrentIdentity } as unknown as AuthenticationApplicationService,
      { get: jest.fn() } as unknown as ProjectService,
      { request: requestMock, requestStream: jest.fn() },
      {
        resolveProjectActorContext,
      } as unknown as HandoverIamScopeService,
    );

    // Org ADMIN (Manager) in a PUBLIC project WITHOUT active project membership -> MUST get safe 404 without touching SAG!
    resolveProjectActorContext.mockResolvedValueOnce({
      userId: actor.id,
      userName: actor.name,
      organizationId: project.organizationId,
      projectId: project.id,
      projectVisibility: 'PUBLIC',
      isProjectMember: false,
      isProjectLeader: false,
      canAdministerCoordinator: true,
    });
    await expect(
      service.readSharedAnswer(
        { authorization: 'Bearer manager' },
        project.id,
        'sh_1',
      ),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    // Non-ObjectId projectId -> safe 404 without leaking validation details
    await expect(
      service.readSharedAnswer(
        { authorization: 'Bearer manager' },
        'legacy-non-objectid',
        'sh_1',
      ),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    // Active member of exact Project -> calls SAG with scoped BFF headers and sanitizes payload
    resolveProjectActorContext.mockResolvedValueOnce({
      userId: actor.id,
      userName: actor.name,
      organizationId: project.organizationId,
      projectId: project.id,
      projectVisibility: 'PRIVATE',
      isProjectMember: true,
      isProjectLeader: false,
      canAdministerCoordinator: false,
    });
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        share: {
          id: 'sh_1',
          project_id: project.id,
          message_id: 'm2',
          created_at: '2026-10-30T10:03:00Z',
        },
        question: { content: 'Quy trình bàn giao?' },
        answer: {
          id: 'm2',
          content: 'Theo tài liệu [1].',
          prompt_preview: 'MUST_NEVER_LEAK',
          steps: [{ kind: 'thinking', raw: 'secret' }],
          citations: [
            {
              n: 1,
              source_id: 'src-1',
              document_id: 'doc-1',
              document_name: 'Handover Guide',
              snippet: 'Bước 1...',
            },
          ],
        },
      },
    });

    const shared = await service.readSharedAnswer(
      { authorization: 'Bearer member' },
      project.id,
      'sh_1',
    );
    expect(requestMock).toHaveBeenCalledWith({
      path: `/api/v1/projects/${project.id}/shares/sh_1`,
      method: 'GET',
      headers: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Organization-Id': project.organizationId,
        'X-Continuum-Tenant-Id': project.organizationId,
        'X-Continuum-Project-Id': project.id,
        'X-Continuum-Security-Partition': project.id,
      },
    });
    expect(shared).toEqual({
      share: {
        id: 'sh_1',
        projectId: project.id,
        messageId: 'm2',
        createdAt: '2026-10-30T10:03:00Z',
      },
      question: { content: 'Quy trình bàn giao?' },
      answer: {
        id: 'm2',
        content: 'Theo tài liệu [1].',
        citations: [
          {
            number: 1,
            sourceId: 'src-1',
            documentId: 'doc-1',
            documentName: 'Handover Guide',
            label: 'Handover Guide',
            snippet: 'Bước 1...',
          },
        ],
      },
    });
  });

  it('validates Organization/Project relationship on Platform AI feedback queries and maps totals + rows', async () => {
    const findOrganization = jest.fn();
    const findProject = jest.fn();
    const requestMock = jest.fn();
    const service = new AiChatService(
      {
        getCurrentIdentity: jest.fn(),
      } as unknown as AuthenticationApplicationService,
      { get: jest.fn() } as unknown as ProjectService,
      { request: requestMock, requestStream: jest.fn() },
      undefined,
      {
        findOrganization,
        findProject,
      } as unknown as PlatformAdministrationRepository,
    );

    // Mismatched projectId vs organizationId -> 400 BadRequestException without calling SAG
    findOrganization.mockResolvedValueOnce({ id: project.organizationId });
    findProject.mockResolvedValueOnce({
      id: project.id,
      organization: {
        id: '507f1f77bcf86cd799439099',
        name: 'Other',
        slug: 'other',
      },
    });
    await expect(
      service.listPlatformFeedback({
        organizationId: project.organizationId,
        projectId: project.id,
        limit: 20,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(requestMock).not.toHaveBeenCalled();

    // Matching organizationId + projectId -> calls SAG and maps camelCase page without voter identity
    findOrganization.mockResolvedValueOnce({ id: project.organizationId });
    findProject.mockResolvedValueOnce({
      id: project.id,
      organization: { id: project.organizationId, name: 'Core', slug: 'core' },
    });
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        totals: { likes: 5, dislikes: 2 },
        items: [
          {
            id: 'fb_1',
            organization_id: project.organizationId,
            project_id: project.id,
            message_id: 'm2',
            voter_subject: 'MUST_NEVER_LEAK',
            rating: 'DISLIKE',
            reason_category: 'OTHER',
            reason_text: 'Thiếu trích dẫn chương 3.',
            created_at: '2026-10-30T10:00:00Z',
            updated_at: '2026-10-30T10:00:00Z',
          },
        ],
        next_cursor: 'cur.sig',
      },
    });

    const page = await service.listPlatformFeedback({
      organizationId: project.organizationId,
      projectId: project.id,
      rating: 'DISLIKE',
      limit: 20,
    });
    expect(page).toEqual({
      totals: { likes: 5, dislikes: 2 },
      items: [
        {
          id: 'fb_1',
          organizationId: project.organizationId,
          projectId: project.id,
          messageId: 'm2',
          rating: 'DISLIKE',
          reasonCategory: 'OTHER',
          reasonText: 'Thiếu trích dẫn chương 3.',
          createdAt: '2026-10-30T10:00:00Z',
          updatedAt: '2026-10-30T10:00:00Z',
        },
      ],
      nextCursor: 'cur.sig',
    });
  });

  it('rejects answer actions when Project is ARCHIVED even if a SAG session was previously cached (Finding #5)', async () => {
    const { service, getProject, requestMock, requestStreamMock } = setup();

    // Warm session cache while ACTIVE
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'header.payload.signature' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_default_1' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { feedback: null },
      });
    await service.getOwnFeedback(
      { authorization: 'Bearer continuum-jwt' },
      project.id,
      't1',
      'm2',
    );
    requestMock.mockClear();

    // Archive project -> every answer-action session endpoint fails closed with 404 NotFoundException
    const archivedProject = { ...project, status: 'ARCHIVED' as const };
    getProject.mockResolvedValue(archivedProject);

    await expect(
      service.createShare(
        { authorization: 'Bearer continuum-jwt' },
        project.id,
        't1',
        'm2',
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      service.putOwnFeedback(
        { authorization: 'Bearer continuum-jwt' },
        project.id,
        't1',
        'm2',
        { rating: 'LIKE' },
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      service.deleteOwnFeedback(
        { authorization: 'Bearer continuum-jwt' },
        project.id,
        't1',
        'm2',
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      service.getOwnFeedback(
        { authorization: 'Bearer continuum-jwt' },
        project.id,
        't1',
        'm2',
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      service.openRegenerateStream(
        { authorization: 'Bearer continuum-jwt' },
        project.id,
        't1',
        'm2',
      ),
    ).rejects.toThrow(NotFoundException);

    expect(requestMock).not.toHaveBeenCalled();
    expect(requestStreamMock).not.toHaveBeenCalled();
  });

  it('keeps BFF OpenAPI FeedbackInput conditional allOf rules in sync with approved spec (Finding #9)', () => {
    const raw = readFileSync(
      resolve(__dirname, '../../../docs/openapi/ai-chat-sag.openapi.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as {
      components?: {
        schemas?: {
          FeedbackInput?: { allOf?: unknown[] };
        };
      };
    };
    const allOf = parsed.components?.schemas?.FeedbackInput?.allOf;
    expect(Array.isArray(allOf)).toBe(true);
    expect(allOf).toHaveLength(3);
  });

  it('authorizes active Project read access on generateMindMap, forwards BFF scope headers, and validates tree/citation invariants', async () => {
    const { service, getCurrentIdentity, getProject, requestMock } = setup();

    // Unauthenticated -> 401 without calling SAG
    getCurrentIdentity.mockRejectedValueOnce(new UnauthorizedException());
    await expect(
      service.generateMindMap({ cookie: 'bad' }, project.id, {}),
    ).rejects.toThrow(UnauthorizedException);
    expect(requestMock).not.toHaveBeenCalled();

    // Missing/forbidden project -> 403/404 without calling SAG
    getProject.mockRejectedValueOnce(new ForbiddenException());
    await expect(
      service.generateMindMap({ authorization: 'Bearer ok' }, project.id, {}),
    ).rejects.toThrow(ForbiddenException);
    expect(requestMock).not.toHaveBeenCalled();

    // Archived project -> safe 404 without calling SAG
    getProject.mockResolvedValueOnce({
      ...project,
      status: 'ARCHIVED' as const,
    });
    await expect(
      service.generateMindMap({ authorization: 'Bearer ok' }, project.id, {}),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    // Active project -> calls POST /api/v1/projects/:id/mind-map with verified Continuum BFF headers and sanitizes payload
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        projectId: project.id,
        topic: 'Bàn giao hệ thống',
        status: 'ready',
        generationMode: 'outline_fallback',
        fallbackReason: 'LLM_UNAVAILABLE',
        scopeFingerprint: 'f'.repeat(64),
        coverage: {
          accessibleReadyDocumentCount: 3,
          usedDocumentCount: 2,
          omittedDocumentCount: 1,
          pendingDocumentCount: 1,
          truncatedDocumentCount: 0,
          evidenceUnitCount: 8,
        },
        tree: {
          id: 'root',
          label: 'Continuum Core',
          summary: 'Sơ đồ theo mục lục tài liệu',
          citationNumbers: [],
          children: [
            {
              id: 'branch_1',
              label: 'Quy trình bàn giao',
              summary: 'Chi tiết checklist bàn giao',
              citationNumbers: [1],
              children: [],
            },
          ],
        },
        citations: [
          {
            number: 1,
            sourceId: 'src-1',
            documentId: '507f1f77bcf86cd799439088',
            documentName: 'Handover Guide.pdf',
            versionNo: 2,
            heading: '1. Quy trình bàn giao',
            snippet: 'Checklist bàn giao gồm 5 bước xác minh.',
            pageFrom: 3,
            pageTo: 4,
          },
        ],
        generatedAt: '2026-10-30T16:10:00Z',
      },
    });

    const mindMap = await service.generateMindMap(
      { authorization: 'Bearer ok' },
      project.id,
      { topic: 'Bàn giao hệ thống' },
    );

    expect(requestMock).toHaveBeenCalledWith({
      path: `/api/v1/projects/${project.id}/mind-map`,
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Organization-Id': project.organizationId,
        'X-Continuum-Tenant-Id': project.organizationId,
        'X-Continuum-Project-Id': project.id,
        'X-Continuum-Security-Partition': project.id,
      },
      body: { topic: 'Bàn giao hệ thống' },
    });
    expect(mindMap.generationMode).toBe('outline_fallback');
    expect(mindMap.fallbackReason).toBe('LLM_UNAVAILABLE');
    expect(mindMap.tree?.children[0]?.citationNumbers).toEqual([1]);
    expect(mindMap.citations[0]?.documentId).toBe('507f1f77bcf86cd799439088');

    // Malformed upstream tree (e.g. ready status with null tree, or depth > 3) fails closed with 502 BadGatewayException
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        projectId: project.id,
        topic: null,
        status: 'ready',
        generationMode: 'llm',
        fallbackReason: null,
        scopeFingerprint: 'f'.repeat(64),
        coverage: {
          accessibleReadyDocumentCount: 1,
          usedDocumentCount: 1,
          omittedDocumentCount: 0,
          pendingDocumentCount: 0,
          truncatedDocumentCount: 0,
          evidenceUnitCount: 2,
        },
        tree: null,
        citations: [],
        generatedAt: '2026-10-30T16:10:00Z',
      },
    });
    await expect(
      service.generateMindMap({ authorization: 'Bearer ok' }, project.id, {}),
    ).rejects.toThrow(BadGatewayException);
  });

  it('fetches persisted Project MindMap via getMindMap, maps uninitialized and cached flags, and forwards refresh on generateMindMap', async () => {
    const { service, getProject, requestMock } = setup();

    // Archived project fails closed with 404 before calling SAG
    getProject.mockResolvedValueOnce({
      ...project,
      status: 'ARCHIVED' as const,
    });
    await expect(
      service.getMindMap({ authorization: 'Bearer ok' }, project.id),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    // Uninitialized snapshot response maps cleanly with null tree
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        projectId: project.id,
        topic: null,
        status: 'uninitialized',
        generationMode: 'none',
        fallbackReason: null,
        scopeFingerprint: 'a'.repeat(64),
        cached: false,
        hasSourceUpdates: false,
        coverage: {
          accessibleReadyDocumentCount: 3,
          usedDocumentCount: 0,
          omittedDocumentCount: 0,
          pendingDocumentCount: 0,
          truncatedDocumentCount: 0,
          evidenceUnitCount: 0,
        },
        tree: null,
        citations: [],
        generatedAt: '2026-10-31T05:30:00Z',
      },
    });
    const uninitialized = await service.getMindMap(
      { authorization: 'Bearer ok' },
      project.id,
    );
    expect(requestMock).toHaveBeenCalledWith({
      path: `/api/v1/projects/${project.id}/mind-map`,
      method: 'GET',
      headers: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Organization-Id': project.organizationId,
        'X-Continuum-Tenant-Id': project.organizationId,
        'X-Continuum-Project-Id': project.id,
        'X-Continuum-Security-Partition': project.id,
      },
    });
    expect(uninitialized.status).toBe('uninitialized');
    expect(uninitialized.cached).toBe(false);
    expect(uninitialized.hasSourceUpdates).toBe(false);
    expect(uninitialized.tree).toBeNull();

    // Cached ready snapshot with topic and hasSourceUpdates=true
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        projectId: project.id,
        topic: 'Kiến trúc Microservice',
        status: 'ready',
        generationMode: 'llm',
        fallbackReason: null,
        scopeFingerprint: 'b'.repeat(64),
        cached: true,
        hasSourceUpdates: true,
        coverage: {
          accessibleReadyDocumentCount: 4,
          usedDocumentCount: 3,
          omittedDocumentCount: 1,
          pendingDocumentCount: 0,
          truncatedDocumentCount: 0,
          evidenceUnitCount: 9,
        },
        tree: {
          id: 'root',
          label: 'Kiến trúc Microservice',
          summary: 'Tổng quan kiến trúc',
          citationNumbers: [],
          children: [],
        },
        citations: [],
        generatedAt: '2026-10-31T05:31:00Z',
      },
    });
    const saved = await service.getMindMap(
      { authorization: 'Bearer ok' },
      project.id,
      'Kiến trúc Microservice',
    );
    expect(requestMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: `/api/v1/projects/${project.id}/mind-map?topic=${encodeURIComponent('Kiến trúc Microservice')}`,
        method: 'GET',
      }),
    );
    expect(saved.status).toBe('ready');
    expect(saved.cached).toBe(true);
    expect(saved.hasSourceUpdates).toBe(true);

    // generateMindMap forwards explicit refresh boolean
    requestMock.mockResolvedValueOnce({
      status: 200,
      body: {
        projectId: project.id,
        topic: null,
        status: 'empty',
        generationMode: 'none',
        fallbackReason: null,
        scopeFingerprint: '0'.repeat(64),
        cached: false,
        hasSourceUpdates: false,
        coverage: {
          accessibleReadyDocumentCount: 0,
          usedDocumentCount: 0,
          omittedDocumentCount: 0,
          pendingDocumentCount: 0,
          truncatedDocumentCount: 0,
          evidenceUnitCount: 0,
        },
        tree: null,
        citations: [],
        generatedAt: '2026-10-31T05:32:00Z',
      },
    });
    await service.generateMindMap({ authorization: 'Bearer ok' }, project.id, {
      refresh: false,
    });
    expect(requestMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        body: { refresh: false },
      }),
    );
  });

  it('keeps BFF OpenAPI MindMap route and schemas synchronized with approved contract', () => {
    const raw = readFileSync(
      resolve(__dirname, '../../../docs/openapi/ai-chat-sag.openapi.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as {
      paths?: Record<
        string,
        {
          get?: { operationId?: string };
          post?: { operationId?: string };
        }
      >;
      components?: {
        schemas?: Record<string, unknown>;
      };
    };
    expect(
      parsed.paths?.['/api/v1/ai-chat/projects/{projectId}/mind-map']?.get
        ?.operationId,
    ).toBe('getAiChatMindMap');
    expect(
      parsed.paths?.['/api/v1/ai-chat/projects/{projectId}/mind-map']?.post
        ?.operationId,
    ).toBe('generateAiChatMindMap');
    expect(parsed.components?.schemas?.GenerateMindMapRequest).toBeDefined();
    expect(parsed.components?.schemas?.MindMapCoverage).toBeDefined();
    expect(parsed.components?.schemas?.MindMapNode).toBeDefined();
    expect(parsed.components?.schemas?.MindMapResponse).toBeDefined();
  });

  it('prefers public_document_id for Continuum deep-linking and preserves multiline Markdown/diagram snippets and chunkId in mapSagCitation', () => {
    const multilineDiagram = [
      '6. Trực Quan Hóa Vũ Trụ Tri Thức 3D',
      '> ⭐ ĐIỂM NHẤN CỐT LÕI',
      '```',
      '┌───────────────────────┐',
      '│ 3D KNOWLEDGE PIPELINE │',
      '└───────────────────────┘',
      '```',
    ].join('\n');

    const mapped = mapSagCitation({
      n: 4,
      source_id: 'src-fe',
      source_name: 'Frontend Docs',
      document_id: 'sag-internal-uuid-999',
      public_document_id: '507f1f77bcf86cd799439011',
      document_name: '02_FRONTEND_NEXTJS.md',
      chunk_id: 'su_chunk_4',
      section_path: 'Architecture > 6. 3D Universe',
      version_no: 1,
      heading: 'Architecture > 6. 3D Universe',
      snippet: multilineDiagram,
      page_from: 1,
      page_to: 1,
    });

    expect(mapped).toEqual({
      number: 4,
      sourceId: 'src-fe',
      sourceName: 'Frontend Docs',
      documentId: '507f1f77bcf86cd799439011',
      sagDocumentId: 'sag-internal-uuid-999',
      documentName: '02_FRONTEND_NEXTJS.md',
      chunkId: 'su_chunk_4',
      sectionPath: 'Architecture > 6. 3D Universe',
      versionNo: 1,
      heading: 'Architecture > 6. 3D Universe',
      snippet: multilineDiagram,
      label: '02_FRONTEND_NEXTJS.md · Architecture > 6. 3D Universe',
      pageFrom: 1,
      pageTo: 1,
    });
  });

  it('branches a thread at a target message over active Project scope, maps lineage & inherited flags, and evicts session cache on failure', async () => {
    const { service, getProject, requestMock } = setup();

    // Archived / non-ACTIVE Project fails closed with safe 404 before touching SAG
    getProject.mockResolvedValueOnce({ ...project, status: 'ARCHIVED' });
    await expect(
      service.branchThread(
        { authorization: 'Bearer ok' },
        project.id,
        'thread_parent_1',
        'msg_assist_2',
        {},
      ),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    // Successful branch maps lineage fields (including tombstoned null parent metadata) and isInherited messages
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'header.payload.signature' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_default_1' },
      })
      .mockResolvedValueOnce({
        status: 201,
        body: {
          id: 'thread_branch_1',
          title: 'Branch · Architecture Q&A',
          is_branched: true,
          parent_thread_id: 'thread_parent_1',
          parent_thread_title: 'Architecture Q&A',
          branch_point_message_id: 'msg_assist_2',
          created_at: '2026-10-31T10:00:00Z',
          updated_at: '2026-10-31T10:00:00Z',
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          items: [
            {
              id: 'msg_assist_2',
              thread_id: 'thread_parent_1',
              role: 'assistant',
              content: 'Inherited answer [1]',
              is_inherited: true,
              citations: [],
              steps: [],
              status: 'ok',
              created_at: '2026-10-31T09:59:00Z',
            },
          ],
          next_cursor: null,
          has_more: false,
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: [
          {
            id: 'thread_branch_1',
            title: 'Branch · Architecture Q&A',
            is_branched: true,
            parent_thread_id: null,
            parent_thread_title: null,
            branch_point_message_id: 'msg_assist_2',
            created_at: '2026-10-31T10:00:00Z',
            updated_at: '2026-10-31T10:00:00Z',
          },
        ],
      });

    const branched = await service.branchThread(
      { authorization: 'Bearer ok' },
      project.id,
      'thread_parent_1',
      'msg_assist_2',
      { title: 'Branch · Architecture Q&A' },
    );
    expect(requestMock).toHaveBeenNthCalledWith(3, {
      path: '/api/v1/agents/agent_default_1/threads/thread_parent_1/messages/msg_assist_2/branch',
      method: 'POST',
      headers: { Authorization: 'Bearer header.payload.signature' },
      body: { title: 'Branch · Architecture Q&A' },
    });
    expect(branched).toEqual({
      id: 'thread_branch_1',
      title: 'Branch · Architecture Q&A',
      isBranched: true,
      parentThreadId: 'thread_parent_1',
      parentThreadTitle: 'Architecture Q&A',
      branchPointMessageId: 'msg_assist_2',
      createdAt: '2026-10-31T10:00:00Z',
      updatedAt: '2026-10-31T10:00:00Z',
    });

    const msgPage = await service.listMessages(
      { authorization: 'Bearer ok' },
      project.id,
      'thread_branch_1',
      { limit: 40 },
    );
    expect(msgPage.items[0]?.isInherited).toBe(true);

    // Tombstoned parent returns isBranched=true with null parentThreadId & parentThreadTitle
    const threadsAfterParentDelete = await service.listThreads(
      { authorization: 'Bearer ok' },
      project.id,
      { limit: 20, offset: 0 },
    );
    expect(threadsAfterParentDelete[0]).toEqual({
      id: 'thread_branch_1',
      title: 'Branch · Architecture Q&A',
      isBranched: true,
      parentThreadId: null,
      parentThreadTitle: null,
      branchPointMessageId: 'msg_assist_2',
      createdAt: '2026-10-31T10:00:00Z',
      updatedAt: '2026-10-31T10:00:00Z',
    });

    // Malformed lineage identifiers in upstream payload are sanitized to null
    requestMock.mockResolvedValueOnce({
      status: 201,
      body: {
        id: 'thread_branch_sanitized',
        title: 'Sanitized Branch',
        is_branched: true,
        parent_thread_id: '../evil/parent',
        parent_thread_title: 'Should Be Cleared',
        branch_point_message_id: 'bad/msg',
        created_at: '2026-10-31T10:00:00Z',
        updated_at: '2026-10-31T10:00:00Z',
      },
    });
    const sanitizedBranch = await service.branchThread(
      { authorization: 'Bearer ok' },
      project.id,
      'thread_parent_1',
      'msg_assist_2',
      {},
    );
    expect(sanitizedBranch.isBranched).toBe(true);
    expect(sanitizedBranch.parentThreadId).toBeNull();
    expect(sanitizedBranch.parentThreadTitle).toBeNull();
    expect(sanitizedBranch.branchPointMessageId).toBeNull();

    // Invalid upstream payload throws BadGatewayException
    requestMock.mockResolvedValueOnce({ status: 201, body: { invalid: true } });
    await expect(
      service.branchThread(
        { authorization: 'Bearer ok' },
        project.id,
        'thread_parent_1',
        'msg_assist_2',
        {},
      ),
    ).rejects.toThrow(BadGatewayException);
  });

  it('keeps BFF OpenAPI branch route and lineage schemas synchronized with approved contract', () => {
    const raw = readFileSync(
      resolve(__dirname, '../../../docs/openapi/ai-chat-sag.openapi.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as {
      paths?: Record<string, { post?: { operationId?: string } }>;
      components?: {
        schemas?: Record<string, { properties?: Record<string, unknown> }>;
      };
    };
    expect(
      parsed.paths?.[
        '/api/v1/ai-chat/projects/{projectId}/threads/{threadId}/messages/{messageId}/branch'
      ]?.post?.operationId,
    ).toBe('branchAiChatThread');
    expect(parsed.components?.schemas?.BranchThread).toBeDefined();
    expect(
      parsed.components?.schemas?.Thread?.properties?.isBranched,
    ).toBeDefined();
    expect(
      parsed.components?.schemas?.Thread?.properties?.parentThreadId,
    ).toBeDefined();
    expect(
      parsed.components?.schemas?.Message?.properties?.isInherited,
    ).toBeDefined();
  });

  it('SEC-AUTH-001: denies non-member PUBLIC and non-member Org ADMIN PRIVATE access on AI Chat, Mind-Map, and Universe without touching SAG', async () => {
    const { service, resolveProjectActorContext, requestMock } = setup();

    // Non-member accessing a PUBLIC project -> MUST get 404 without calling SAG
    resolveProjectActorContext.mockResolvedValueOnce({
      actor,
      project: {
        ...project,
        visibility: 'PUBLIC',
      },
      isProjectMember: false,
      isProjectLeader: false,
      isOrganizationAdmin: false,
    });
    await expect(
      service.listThreads({ authorization: 'Bearer non-member' }, project.id, {
        limit: 20,
        offset: 0,
      }),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();

    // Non-member Org ADMIN accessing a PRIVATE project Mind-Map -> MUST get 404 without calling SAG
    resolveProjectActorContext.mockResolvedValueOnce({
      actor: { ...actor, roles: ['ADMIN'] },
      project: { ...project, visibility: 'PRIVATE' as const },
      isProjectMember: false,
      isProjectLeader: false,
      isOrganizationAdmin: true,
    });
    await expect(
      service.generateMindMap(
        { authorization: 'Bearer non-member-admin' },
        project.id,
        {},
      ),
    ).rejects.toThrow(NotFoundException);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('SEC-AUTH-001: restricts all-projects scope ("all") strictly to joined ACTIVE member projects for ADMIN and rejects Leader/Member', async () => {
    const projA = {
      id: '507f1f77bcf86cd799439033',
      organizationId: actor.organizationId,
      name: 'Continuum Core',
      code: 'CORE',
      status: 'ACTIVE' as const,
      visibility: 'PRIVATE' as const,
    };
    const projB = {
      id: '507f1f77bcf86cd799439044',
      organizationId: actor.organizationId,
      name: 'Continuum Mobile',
      code: 'MOB',
      status: 'ACTIVE' as const,
      visibility: 'PUBLIC' as const,
    };
    const getCurrentIdentity = jest.fn();
    const listActiveMemberProjects = jest
      .fn()
      .mockResolvedValue([projB, projA]);
    const requestMock = jest.fn();
    const service = new AiChatService(
      { getCurrentIdentity } as unknown as AuthenticationApplicationService,
      { get: jest.fn(), list: jest.fn() } as unknown as ProjectService,
      { request: requestMock, requestStream: jest.fn() },
      undefined,
      undefined,
      undefined,
      {
        resolveProjectActorContext: jest.fn(),
        listActiveMemberProjects,
      } as unknown as IamActorContextService,
    );

    // 1. Member is forbidden from using "all"
    getCurrentIdentity.mockResolvedValueOnce({
      ...actor,
      roles: ['MEMBER'],
    });
    await expect(
      service.listThreads({ authorization: 'Bearer member' }, 'all', {
        limit: 20,
        offset: 0,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(requestMock).not.toHaveBeenCalled();

    // 2. Team Leader is forbidden from using "all"
    getCurrentIdentity.mockResolvedValueOnce({
      ...actor,
      roles: ['TEAM_LEADER'],
    });
    await expect(
      service.createThread({ authorization: 'Bearer leader' }, 'all', {
        title: 'Leader attempt',
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(requestMock).not.toHaveBeenCalled();

    // 3. Organization Manager (ADMIN) succeeds with sorted joined ACTIVE member allowed_project_ids
    getCurrentIdentity.mockResolvedValueOnce({
      ...actor,
      roles: ['ADMIN'],
    });
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: { access_token: 'all.jwt.token' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { id: 'agent_default_1' },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: [
          {
            id: 't_all_1',
            title: 'Tổng hợp toàn bộ dự án',
            created_at: '2026-11-05T10:00:00Z',
            updated_at: '2026-11-05T10:00:00Z',
          },
        ],
      });

    const threads = await service.listThreads(
      { authorization: 'Bearer manager' },
      'all',
      { limit: 20, offset: 0 },
    );
    expect(threads).toHaveLength(1);
    expect(requestMock).toHaveBeenNthCalledWith(1, {
      path: '/api/v1/auth/continuum-login',
      method: 'POST',
      headers: {
        'X-Continuum-User-Id': actor.id,
        'X-Continuum-Name': 'Nguyen Van Thang Duc',
        'X-Continuum-Organization-Id': actor.organizationId,
        'X-Continuum-Project-Id': 'all',
      },
      body: {
        displayName: 'Nguyễn Văn Thắng Đức',
        allowed_project_ids: [projA.id, projB.id],
      },
    });
  });

  it('supports exactly 256 active member projects in "all" scope and throws BadRequestException when member has 257 active projects', async () => {
    const buildProjects = (count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const hexSuffix = (idx + 1).toString(16).padStart(6, '0');
        return {
          id: `507f1f77bcf86cd799${hexSuffix}`,
          organizationId: actor.organizationId,
          name: `Project ${idx + 1}`,
          code: `PRJ-${idx + 1}`,
          status: 'ACTIVE' as const,
          visibility: 'PRIVATE' as const,
        };
      });

    const getCurrentIdentity = jest.fn().mockResolvedValue({
      ...actor,
      roles: ['ADMIN'],
    });

    // Case 1: 256 active member projects -> succeeds with all 256 projects
    const projects256 = buildProjects(256);
    const service256 = new AiChatService(
      { getCurrentIdentity } as unknown as AuthenticationApplicationService,
      { get: jest.fn(), list: jest.fn() } as unknown as ProjectService,
      { request: jest.fn(), requestStream: jest.fn() },
      undefined,
      undefined,
      undefined,
      {
        resolveProjectActorContext: jest.fn(),
        listActiveMemberProjects: jest.fn().mockResolvedValue(projects256),
      } as unknown as IamActorContextService,
    );

    const ctx256 = await service256.resolveAllProjectsManagerContext({
      authorization: 'Bearer manager',
    });
    expect(ctx256.projects).toHaveLength(256);
    expect(ctx256.projects[255]?.id).toBe(projects256[255]?.id);

    // Case 2: 257 active member projects -> throws explicit BadRequestException (never silently drops 257th project)
    const projects257 = buildProjects(257);
    const request257 = jest.fn();
    const service257 = new AiChatService(
      { getCurrentIdentity } as unknown as AuthenticationApplicationService,
      { get: jest.fn(), list: jest.fn() } as unknown as ProjectService,
      { request: request257, requestStream: jest.fn() },
      undefined,
      undefined,
      undefined,
      {
        resolveProjectActorContext: jest.fn(),
        listActiveMemberProjects: jest.fn().mockResolvedValue(projects257),
      } as unknown as IamActorContextService,
    );

    await expect(
      service257.resolveAllProjectsManagerContext({
        authorization: 'Bearer manager',
      }),
    ).rejects.toMatchObject({
      response: {
        code: 'AI_CHAT_ALL_PROJECTS_LIMIT_EXCEEDED',
      },
    });

    await expect(
      service257.listThreads({ authorization: 'Bearer manager' }, 'all', {
        limit: 20,
        offset: 0,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(request257).not.toHaveBeenCalled();
  });

  it('preserves verified owning projectId on citations in mapSagCitation', () => {
    const mapped = mapSagCitation({
      n: 1,
      source_id: 'src_alpha',
      source_name: 'Alpha Docs',
      project_id: '507f1f77bcf86cd799439033',
      document_id: 'sag-doc-uuid-1',
      public_document_id: '507f1f77bcf86cd799439011',
      document_name: 'architecture.md',
      chunk_id: 'su_1',
      snippet: 'Excerpt text',
    });
    expect(mapped).not.toBeNull();
    expect(mapped?.projectId).toBe('507f1f77bcf86cd799439033');
    expect(mapped?.documentId).toBe('507f1f77bcf86cd799439011');
  });

  it('G07: enriches getKnowledgeUniverseUnit with continuumSource under live viewer ACL and redacts revoked content', async () => {
    const projectId = '507f1f77bcf86cd799439033';
    const organizationId = '507f1f77bcf86cd799439022';
    const userId = '507f1f77bcf86cd799439011';
    const jwt = 'header.payload.signature';

    const auth = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: userId,
        email: 'member@acme.io',
        name: 'Mina Member',
        organizationId,
        roles: ['MEMBER'],
      }),
    };
    const actorContext = {
      resolveProjectActorContext: jest.fn().mockResolvedValue({
        actor: {
          id: userId,
          email: 'member@acme.io',
          name: 'Mina Member',
          organizationId,
          roles: ['MEMBER'],
        },
        project: {
          id: projectId,
          organizationId,
          name: 'Alpha',
          code: 'ALP',
          status: 'ACTIVE',
          visibility: 'PRIVATE',
        },
        isProjectMember: true,
        isLeader: false,
        isManager: false,
        joinedAt: '2026-10-01T00:00:00.000Z',
        canReview: false,
      }),
    };

    const sagUnitBody = {
      id: 'ku_1',
      label: 'Secret Unit Label',
      heading: 'Confidential Architecture Heading',
      document_id: 'sag-doc-uuid-1',
      document_name: 'secret-architecture.pdf',
      source_name: 'Secret Source Partition',
      version_no: 2,
      project_id: projectId,
      content: 'Authoritative architecture section.',
      preview: 'Authoritative architecture',
      entities: ['SecretEntityA', 'SecretEntityB'],
      evidence: [{ block_id: 'blk_1', text: 'Evidence snippet' }],
      evidence_count: 3,
      synapses: [
        {
          target_unit_id: 'ku_2',
          target_label: 'Linked Secret',
          shared_entities: ['SecretEntityA'],
        },
      ],
      cross_doc_synapse_count: 2,
    };

    const aiEngine = {
      request: jest.fn((req: { path: string }) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({ status: 200, body: { access_token: jwt } });
        }
        if (req.path === '/api/v1/agents/default') {
          return Promise.resolve({ status: 200, body: { id: 'agent_1' } });
        }
        return Promise.resolve({ status: 200, body: sagUnitBody });
      }),
    };

    const resolveContinuumSourceBySagDocumentId = jest.fn();
    const service = new AiChatService(
      auth as never,
      {} as never,
      aiEngine as never,
      undefined,
      undefined,
      undefined,
      actorContext as never,
      undefined,
      undefined,
      { resolveContinuumSourceBySagDocumentId } as never,
    );

    // 1. Authorized document source -> continuumSource attached
    resolveContinuumSourceBySagDocumentId.mockResolvedValueOnce({
      outcome: 'AUTHORIZED',
      source: {
        kind: 'PROJECT_DOCUMENT',
        id: '507f1f77bcf86cd799439099',
        version: 2,
        title: 'Architecture Spec',
        status: 'APPROVED',
        isRevoked: false,
      },
    });
    const enriched = (await service.getKnowledgeUniverseUnit(
      { authorization: 'Bearer tok' },
      projectId,
      'ku_1',
      'v1',
    )) as Record<string, unknown>;
    expect(enriched.continuumSource).toEqual({
      kind: 'PROJECT_DOCUMENT',
      id: '507f1f77bcf86cd799439099',
      version: 2,
      title: 'Architecture Spec',
      status: 'APPROVED',
      isRevoked: false,
    });
    expect(enriched.content).toBe('Authoritative architecture section.');

    // 2a. External / non-Continuum SAG source -> continuumSource omitted cleanly and SAG body preserved
    resolveContinuumSourceBySagDocumentId.mockResolvedValueOnce({
      outcome: 'NOT_CONTINUUM_SOURCE',
    });
    const externalUnit = (await service.getKnowledgeUniverseUnit(
      { authorization: 'Bearer tok' },
      projectId,
      'ku_1',
      'v1',
    )) as Record<string, unknown>;
    expect(externalUnit).not.toHaveProperty('continuumSource');
    expect(externalUnit.content).toBe('Authoritative architecture section.');

    // 2b. Denied Continuum source (e.g. peer private Work Report) -> fail closed with 403, NEVER leak SAG body
    resolveContinuumSourceBySagDocumentId.mockResolvedValueOnce({
      outcome: 'DENIED',
    });
    await expect(
      service.getKnowledgeUniverseUnit(
        { authorization: 'Bearer tok' },
        projectId,
        'ku_1',
        'v1',
      ),
    ).rejects.toThrow(ForbiddenException);

    // 2c. Resolver lookup error (DB unavailable / timeout) -> fail closed with 503, NEVER fall back to returning SAG body
    resolveContinuumSourceBySagDocumentId.mockRejectedValueOnce(
      new Error('Mongo topology closed'),
    );
    await expect(
      service.getKnowledgeUniverseUnit(
        { authorization: 'Bearer tok' },
        projectId,
        'ku_1',
        'v1',
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    // 3. Revoked source -> ALL content/metadata redacted (label, heading, document_name, source_name, entities, synapses, evidence), isRevoked: true, zero leaks
    resolveContinuumSourceBySagDocumentId.mockResolvedValueOnce({
      outcome: 'AUTHORIZED',
      source: {
        kind: 'PROJECT_DOCUMENT',
        id: '507f1f77bcf86cd799439099',
        version: 2,
        status: 'REVOKED',
        isRevoked: true,
      },
    });
    const revoked = (await service.getKnowledgeUniverseUnit(
      { authorization: 'Bearer tok' },
      projectId,
      'ku_1',
      'v1',
    )) as Record<string, unknown>;
    expect(revoked.label).toBe('');
    expect(revoked.heading).toBe('');
    expect(revoked.document_name).toBe('');
    expect(revoked.source_name).toBe('');
    expect(revoked.content).toBe('');
    expect(revoked.preview).toBe('');
    expect(revoked.entities).toEqual([]);
    expect(revoked.evidence).toEqual([]);
    expect(revoked.evidence_count).toBe(0);
    expect(revoked.synapses).toEqual([]);
    expect(revoked.cross_doc_synapse_count).toBe(0);
    const revokedJson = JSON.stringify(revoked);
    expect(revokedJson).not.toContain('Secret Unit Label');
    expect(revokedJson).not.toContain('Confidential Architecture Heading');
    expect(revokedJson).not.toContain('secret-architecture.pdf');
    expect(revokedJson).not.toContain('Secret Source Partition');
    expect(revokedJson).not.toContain('SecretEntityA');
    expect(revokedJson).not.toContain('Linked Secret');
    expect(revoked.continuumSource).toEqual({
      kind: 'PROJECT_DOCUMENT',
      id: '507f1f77bcf86cd799439099',
      version: 2,
      status: 'REVOKED',
      isRevoked: true,
    });
  });

  it('Round 2 P1: filters unauthorized peer Work Reports and revoked sources from getKnowledgeUniverseCluster, prunes dangling/blocked edges in one batch, filters unit synapses, and fails closed with 503 on resolver error', async () => {
    const projectId = '507f1f77bcf86cd799439033';
    const organizationId = '507f1f77bcf86cd799439022';
    const userId = '507f1f77bcf86cd799439011';
    const jwt = 'header.payload.signature';

    const auth = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: userId,
        email: 'member@acme.io',
        name: 'Mina Member',
        organizationId,
        roles: ['MEMBER'],
      }),
    };
    const actorContext = {
      resolveProjectActorContext: jest.fn().mockResolvedValue({
        actor: {
          id: userId,
          email: 'member@acme.io',
          name: 'Mina Member',
          organizationId,
          roles: ['MEMBER'],
        },
        project: {
          id: projectId,
          organizationId,
          name: 'Alpha',
          code: 'ALP',
          status: 'ACTIVE',
          visibility: 'PRIVATE',
        },
        isProjectMember: true,
        isLeader: false,
        isManager: false,
        joinedAt: '2026-10-01T00:00:00.000Z',
        canReview: false,
      }),
    };

    const sagClusterBody = {
      project_id: projectId,
      tree_version: 'v1',
      node_id: 'node_1',
      scope_key: `project:${projectId}`,
      total: 4,
      total_units: 4,
      units: [
        {
          id: 'u_doc_ok',
          label: 'Public Architecture Doc',
          preview: 'Approved architecture preview',
          document_id: 'sag-doc-ok',
          version_no: 1,
          document_name: 'architecture.pdf',
          source_name: 'Architecture',
        },
        {
          id: 'u_peer_report',
          label: 'PEER PRIVATE REPORT TITLE',
          preview: 'PEER PRIVATE REPORT PREVIEW SECRET',
          document_id: 'sag-peer-report',
          version_no: 1,
          document_name: 'peer-weekly-report.md',
          source_name: 'Peer Weekly Report',
        },
        {
          id: 'u_revoked_note',
          label: 'REVOKED TASK NOTE TITLE',
          preview: 'REVOKED TASK NOTE PREVIEW SECRET',
          document_id: 'sag-revoked-note',
          version_no: 1,
          document_name: 'revoked-note.md',
          source_name: 'Revoked Note',
        },
        {
          id: 'u_external',
          label: 'External Knowledge Doc',
          preview: 'External non-Continuum preview',
          document_id: 'sag-external-doc',
          version_no: 1,
          document_name: 'external.md',
          source_name: 'External',
        },
      ],
      edges: [
        {
          source: 'u_doc_ok',
          target: 'u_external',
          weight: 0.9,
          source_document_id: 'sag-doc-ok',
          target_document_id: 'sag-external-doc',
          source_document_name: 'architecture.pdf',
          target_document_name: 'external.md',
        },
        {
          source: 'u_doc_ok',
          target: 'u_peer_report',
          weight: 0.8,
          source_document_id: 'sag-doc-ok',
          target_document_id: 'sag-peer-report',
          target_document_name: 'peer-weekly-report.md',
        },
        {
          source: 'u_revoked_note',
          target: 'u_external',
          weight: 0.7,
          source_document_id: 'sag-revoked-note',
          target_document_id: 'sag-external-doc',
        },
        {
          // Edge to an off-page peer private report unit (only detectable via target_document_id!)
          source: 'u_doc_ok',
          target: 'u_offpage_peer_report',
          weight: 0.6,
          source_document_id: 'sag-doc-ok',
          target_document_id: 'sag-offpage-peer-report',
          target_document_name: 'offpage-peer-secret.md',
        },
      ],
    };

    const sagUnitWithSynapses = {
      id: 'u_doc_ok',
      label: 'Public Architecture Doc',
      heading: 'Architecture',
      document_id: 'sag-doc-ok',
      version_no: 1,
      project_id: projectId,
      content: 'Architecture body',
      preview: 'Architecture body',
      cross_doc_synapse_count: 2,
      synapses: [
        {
          target_unit_id: 'u_external',
          target_label: 'External Knowledge Doc',
          target_document_id: 'sag-external-doc',
          cross_document: true,
        },
        {
          target_unit_id: 'u_peer_report',
          target_label: 'PEER PRIVATE REPORT TITLE',
          target_preview: 'PEER PRIVATE REPORT PREVIEW SECRET',
          target_document_id: 'sag-peer-report',
          cross_document: true,
        },
      ],
    };

    const aiEngine = {
      request: jest.fn((req: { path: string }) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({ status: 200, body: { access_token: jwt } });
        }
        if (req.path === '/api/v1/agents/default') {
          return Promise.resolve({ status: 200, body: { id: 'agent_1' } });
        }
        if (req.path.startsWith('/api/v1/universe/knowledge/cluster')) {
          return Promise.resolve({ status: 200, body: sagClusterBody });
        }
        return Promise.resolve({ status: 200, body: sagUnitWithSynapses });
      }),
    };

    const batchResolutionMap = new Map([
      [
        'sag-doc-ok',
        {
          outcome: 'AUTHORIZED' as const,
          source: {
            kind: 'PROJECT_DOCUMENT' as const,
            id: '507f1f77bcf86cd799439099',
            version: 1,
            title: 'Public Architecture Doc',
            status: 'APPROVED',
            isRevoked: false,
          },
        },
      ],
      ['sag-peer-report', { outcome: 'DENIED' as const }],
      ['sag-offpage-peer-report', { outcome: 'DENIED' as const }],
      [
        'sag-revoked-note',
        {
          outcome: 'AUTHORIZED' as const,
          source: {
            kind: 'WORK_NOTE' as const,
            id: '507f1f77bcf86cd799439088',
            version: 1,
            status: 'REVOKED',
            isRevoked: true,
          },
        },
      ],
      ['sag-external-doc', { outcome: 'NOT_CONTINUUM_SOURCE' as const }],
    ]);

    const resolveContinuumSourcesBySagDocumentIds = jest
      .fn()
      .mockResolvedValue(batchResolutionMap);
    const resolveContinuumSourceBySagDocumentId = jest.fn().mockResolvedValue({
      outcome: 'AUTHORIZED',
      source: {
        kind: 'PROJECT_DOCUMENT',
        id: '507f1f77bcf86cd799439099',
        version: 1,
        title: 'Public Architecture Doc',
        status: 'APPROVED',
        isRevoked: false,
      },
    });

    const service = new AiChatService(
      auth as never,
      {} as never,
      aiEngine as never,
      undefined,
      undefined,
      undefined,
      actorContext as never,
      undefined,
      undefined,
      {
        resolveContinuumSourceBySagDocumentId,
        resolveContinuumSourcesBySagDocumentIds,
      } as never,
    );

    const cluster = (await service.getKnowledgeUniverseCluster(
      { authorization: 'Bearer tok' },
      projectId,
      { treeVersion: 'v1', nodeId: 'node_1', limit: 24 },
    )) as {
      units: Array<{ id: string }>;
      edges: Array<{ source: string; target: string }>;
      total: number;
      total_units: number;
    };

    // Single batched resolver call (NEVER N+1 per unit!)
    expect(resolveContinuumSourcesBySagDocumentIds).toHaveBeenCalledTimes(1);
    expect(resolveContinuumSourceBySagDocumentId).not.toHaveBeenCalled();

    // Only authorized doc + external unit remain; peer report & revoked note are stripped
    expect(cluster.units.map((u) => u.id)).toEqual(['u_doc_ok', 'u_external']);
    // Only the safe edge remains; dangling edges to filtered/off-page blocked docs are pruned
    expect(cluster.edges).toHaveLength(1);
    expect(cluster.edges[0]).toMatchObject({
      source: 'u_doc_ok',
      target: 'u_external',
    });
    expect(cluster.total).toBe(2);
    expect(cluster.total_units).toBe(2);
    const serialized = JSON.stringify(cluster);
    expect(serialized).not.toContain('PEER PRIVATE REPORT');
    expect(serialized).not.toContain('REVOKED TASK NOTE');
    expect(serialized).not.toContain('offpage-peer-secret');

    // Unit detail also filters unauthorized cross-doc synapses
    const unitDetail = (await service.getKnowledgeUniverseUnit(
      { authorization: 'Bearer tok' },
      projectId,
      'u_doc_ok',
      'v1',
    )) as {
      synapses: Array<{ target_unit_id: string }>;
      cross_doc_synapse_count: number;
    };
    expect(unitDetail.synapses.map((s) => s.target_unit_id)).toEqual([
      'u_external',
    ]);
    expect(unitDetail.cross_doc_synapse_count).toBe(1);
    expect(JSON.stringify(unitDetail)).not.toContain('PEER PRIVATE REPORT');

    // Resolver error on cluster -> fail closed with 503 (NEVER return raw SAG units!)
    resolveContinuumSourcesBySagDocumentIds.mockRejectedValueOnce(
      new Error('Mongo connection reset'),
    );
    await expect(
      service.getKnowledgeUniverseCluster(
        { authorization: 'Bearer tok' },
        projectId,
        { treeVersion: 'v1', nodeId: 'node_1', limit: 24 },
      ),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('Round 2 Review Finding #5: enforces cross-project scope on single-project unit & cluster, filters cross-project units even when sagDocIds is empty, and fails closed when batch map omits a docId key', async () => {
    const projectId = '507f1f77bcf86cd799439033';
    const foreignProjectId = '507f1f77bcf86cd799439099';
    const organizationId = '507f1f77bcf86cd799439022';
    const userId = '507f1f77bcf86cd799439011';
    const jwt = 'header.payload.signature';

    const auth = {
      getCurrentIdentity: jest.fn().mockResolvedValue({
        id: userId,
        email: 'member@acme.io',
        name: 'Mina Member',
        organizationId,
        roles: ['MEMBER'],
      }),
    };
    const actorContext = {
      resolveProjectActorContext: jest.fn().mockResolvedValue({
        actor: {
          id: userId,
          email: 'member@acme.io',
          name: 'Mina Member',
          organizationId,
          roles: ['MEMBER'],
        },
        project: {
          id: projectId,
          organizationId,
          name: 'Alpha',
          code: 'ALP',
          status: 'ACTIVE',
          visibility: 'PRIVATE',
        },
        isProjectMember: true,
        isLeader: false,
        isManager: false,
        joinedAt: '2026-10-01T00:00:00.000Z',
        canReview: false,
      }),
    };

    let nextSagBody: unknown = {};
    const aiEngine = {
      request: jest.fn((req: { path: string }) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({ status: 200, body: { access_token: jwt } });
        }
        if (req.path === '/api/v1/agents/default') {
          return Promise.resolve({ status: 200, body: { id: 'agent_1' } });
        }
        return Promise.resolve({ status: 200, body: nextSagBody });
      }),
    };

    const resolveContinuumSourceBySagDocumentId = jest.fn().mockResolvedValue({
      outcome: 'NOT_CONTINUUM_SOURCE',
    });
    const resolveContinuumSourcesBySagDocumentIds = jest
      .fn()
      .mockResolvedValue(
        new Map([
          ['sag-present', { outcome: 'NOT_CONTINUUM_SOURCE' as const }],
        ]),
      );

    const service = new AiChatService(
      auth as never,
      {} as never,
      aiEngine as never,
      undefined,
      undefined,
      undefined,
      actorContext as never,
      undefined,
      undefined,
      {
        resolveContinuumSourceBySagDocumentId,
        resolveContinuumSourcesBySagDocumentIds,
      } as never,
    );

    // 1. Single-project getKnowledgeUniverseUnit rejects foreign project_id with 403
    nextSagBody = {
      id: 'u_foreign',
      project_id: foreignProjectId,
      document_id: 'sag-foreign',
      content: 'Foreign secret',
    };
    await expect(
      service.getKnowledgeUniverseUnit(
        { authorization: 'Bearer tok' },
        projectId,
        'u_foreign',
        'v1',
      ),
    ).rejects.toThrow(ForbiddenException);

    // 2. Single-project getKnowledgeUniverseCluster rejects foreign top-level project_id with 403
    nextSagBody = {
      project_id: foreignProjectId,
      units: [],
      edges: [],
    };
    await expect(
      service.getKnowledgeUniverseCluster(
        { authorization: 'Bearer tok' },
        projectId,
        { treeVersion: 'v1', nodeId: 'n1', limit: 24 },
      ),
    ).rejects.toThrow(ForbiddenException);

    // 3. Cluster with sagDocIds.length === 0 STILL drops cross-project units and prunes their edges
    nextSagBody = {
      project_id: projectId,
      total: 2,
      units: [
        { id: 'u_local', project_id: projectId, label: 'Local' },
        { id: 'u_foreign', project_id: foreignProjectId, label: 'Foreign' },
      ],
      edges: [{ source: 'u_local', target: 'u_foreign', weight: 0.8 }],
    };
    const noDocCluster = (await service.getKnowledgeUniverseCluster(
      { authorization: 'Bearer tok' },
      projectId,
      { treeVersion: 'v1', nodeId: 'n1', limit: 24 },
    )) as { units: Array<{ id: string }>; edges: unknown[]; total: number };
    expect(noDocCluster.units.map((u) => u.id)).toEqual(['u_local']);
    expect(noDocCluster.edges).toEqual([]);
    expect(noDocCluster.total).toBe(1);

    // 4. Cluster fails closed if resolver map omits a document_id key
    nextSagBody = {
      project_id: projectId,
      total: 2,
      units: [
        { id: 'u_ok', document_id: 'sag-present', label: 'Present' },
        {
          id: 'u_missing',
          document_id: 'sag-omitted',
          label: 'Omitted Secret',
        },
      ],
      edges: [
        {
          source: 'u_ok',
          target: 'u_missing',
          source_document_id: 'sag-present',
          target_document_id: 'sag-omitted',
        },
      ],
    };
    const omittedKeyCluster = (await service.getKnowledgeUniverseCluster(
      { authorization: 'Bearer tok' },
      projectId,
      { treeVersion: 'v1', nodeId: 'n1', limit: 24 },
    )) as { units: Array<{ id: string }>; edges: unknown[] };
    expect(omittedKeyCluster.units.map((u) => u.id)).toEqual(['u_ok']);
    expect(omittedKeyCluster.edges).toEqual([]);
    expect(JSON.stringify(omittedKeyCluster)).not.toContain('Omitted Secret');
  });

  describe('W35-02 (GAP-SEC-01 & GAP-SEC-07): Fail-Closed SSE, Thread History, and Shared Answer Reauthorization', () => {
    const sseOrgId = '507f1f77bcf86cd799439022';
    const sseProjectId = '507f1f77bcf86cd799439033';
    const sseOtherProjectId = '507f1f77bcf86cd799439044';
    const sseUserId = '507f1f77bcf86cd799439011';
    const sseActor = {
      id: sseUserId,
      email: 'member@continuum.ai',
      name: 'Mina Member',
      organizationId: sseOrgId,
      roles: ['MEMBER'],
    };

    function createSseStream(rawEvents: string): ReadableStream<Uint8Array> {
      const encoder = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(rawEvents));
          controller.close();
        },
      });
    }

    function createSecurityHarness() {
      const getCurrentIdentity = jest.fn().mockResolvedValue(sseActor);
      const resolveProjectActorContext = jest.fn().mockResolvedValue({
        actor: sseActor,
        project: {
          id: sseProjectId,
          organizationId: sseOrgId,
          name: 'Alpha',
          code: 'ALP',
          status: 'ACTIVE' as const,
          visibility: 'PRIVATE' as const,
        },
        isProjectMember: true,
        isLeader: false,
        isManager: false,
        joinedAt: '2026-10-01T00:00:00.000Z',
        canReview: false,
      });
      const listActiveMemberProjects = jest.fn().mockResolvedValue([
        {
          id: sseProjectId,
          organizationId: sseOrgId,
          name: 'Alpha',
          code: 'ALP',
          status: 'ACTIVE' as const,
          visibility: 'PRIVATE' as const,
        },
        {
          id: sseOtherProjectId,
          organizationId: sseOrgId,
          name: 'Beta',
          code: 'BET',
          status: 'ACTIVE' as const,
          visibility: 'PRIVATE' as const,
        },
      ]);
      const requestMock = jest.fn(
        (req: { path: string }): Promise<{ status: number; body: unknown }> => {
          if (req.path === '/api/v1/auth/continuum-login') {
            return Promise.resolve({
              status: 200,
              body: { access_token: 'h.p.s' },
            });
          }
          if (req.path === '/api/v1/agents/default') {
            return Promise.resolve({
              status: 200,
              body: { id: 'agent_sec_1' },
            });
          }
          return Promise.resolve({
            status: 200,
            body: { items: [], next_cursor: null, has_more: false },
          });
        },
      );
      const requestStreamMock = jest.fn();
      const resolveContinuumSourcesBySagDocumentIds = jest.fn();

      const service = new AiChatService(
        { getCurrentIdentity } as unknown as AuthenticationApplicationService,
        { get: jest.fn() } as unknown as ProjectService,
        {
          request: requestMock as unknown as AiEngineClient['request'],
          requestStream: requestStreamMock,
        },
        undefined,
        undefined,
        undefined,
        {
          resolveProjectActorContext,
          listActiveMemberProjects,
        } as unknown as IamActorContextService,
        undefined,
        undefined,
        { resolveContinuumSourcesBySagDocumentIds } as never,
      );

      return {
        service,
        getCurrentIdentity,
        resolveProjectActorContext,
        listActiveMemberProjects,
        requestMock,
        requestStreamMock,
        resolveContinuumSourcesBySagDocumentIds,
      };
    }

    it('PASSES authorized SSE controls intact and flushes buffered thought + delta frames in order', async () => {
      const {
        service,
        requestStreamMock,
        resolveContinuumSourcesBySagDocumentIds,
      } = createSecurityHarness();

      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-approved',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439081',
                version: 2,
                title: 'Deployment Runbook',
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
          [
            'sag-report-approved',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'WORK_REPORT',
                id: '507f1f77bcf86cd799439082',
                version: 1,
                title: 'Weekly Status',
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
          ['sag-external-doc', { outcome: 'NOT_CONTINUUM_SOURCE' }],
        ]),
      );

      const rawSse =
        'event: run.started\ndata: {"run_id":"run-ok","payload":{"user_message_id":"u1"}}\n\n' +
        'event: reasoning.delta\ndata: {"turn":1,"payload":{"role":"assistant","delta":"Checking approved runbook."}}\n\n' +
        'event: message.delta\ndata: {"payload":{"role":"assistant","delta":"Deploy via Helm [1][2][3]."}}\n\n' +
        'event: run.completed\ndata: ' +
        JSON.stringify({
          payload: {
            message_id: 'm-ok',
            reply_to_message_id: 'u1',
            output: 'Deploy via Helm [1][2][3].',
            answer_status: 'answered',
            citations: [
              {
                n: 1,
                source_id: 's1',
                document_id: 'sag-doc-approved',
                public_document_id: '507f1f77bcf86cd799439081',
                document_name: 'Deployment Runbook',
                version_no: 2,
                project_id: sseProjectId,
              },
              {
                n: 2,
                source_id: 's2',
                document_id: 'sag-report-approved',
                document_name: 'Weekly Status',
                version_no: 1,
              },
              {
                n: 3,
                source_id: 's3',
                document_id: 'sag-external-doc',
                document_name: 'External Guide',
              },
            ],
            steps: [
              {
                kind: 'tool',
                name: 'search_context',
                label: 'Search Knowledge',
                ms: 42,
                count: 3,
              },
            ],
          },
        }) +
        '\n\n';

      requestStreamMock.mockResolvedValueOnce({
        status: 200,
        contentType: 'text/event-stream',
        stream: createSseStream(rawSse),
      });

      const frames = [];
      for await (const frame of await service.openAskStream(
        { authorization: 'Bearer valid-jwt' },
        sseProjectId,
        'thread-ok',
        { query: 'How do we deploy?' },
      )) {
        frames.push(frame);
      }

      expect(resolveContinuumSourcesBySagDocumentIds).toHaveBeenCalledTimes(1);
      expect(frames.map((f) => f.event)).toEqual([
        'started',
        'step',
        'thought',
        'delta',
        'completed',
      ]);
      const completed = frames.find((f) => f.event === 'completed');
      expect(completed?.event).toBe('completed');
      if (completed?.event === 'completed') {
        expect(completed.data.answerStatus).toBe('answered');
        expect(completed.data.content).toBe('Deploy via Helm [1][2][3].');
        expect(completed.data.citations).toHaveLength(3);
        expect(completed.data.revokedBySecurityGuard).toBeUndefined();
      }
    });

    it('fails closed on SSE when ANY cited source is revoked mid-stream: drops ALL buffered delta/thought frames, clears citations & sessionCitations, and strips revoked titles from retrievalSteps', async () => {
      const {
        service,
        requestStreamMock,
        resolveContinuumSourcesBySagDocumentIds,
      } = createSecurityHarness();

      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-ok',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439081',
                version: 1,
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
          [
            'sag-doc-revoked',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439089',
                version: 1,
                status: 'REVOKED',
                isRevoked: true,
              },
            },
          ],
        ]),
      );

      const rawSse =
        'event: run.started\ndata: {"run_id":"run-rev","payload":{"user_message_id":"u1"}}\n\n' +
        'event: tool.completed\ndata: {"tool_call_id":"tc1","payload":{"name":"search_context","label":"Read Secret Bridge Spec","duration_ms":35,"details":{"count":2,"result_summary":"Matched CANARY-RESULT-SUMMARY-88B8"}}}\n\n' +
        'event: reasoning.delta\ndata: {"turn":1,"payload":{"role":"assistant","delta":"Found CANARY-THOUGHT-88B8 in revoked doc."}}\n\n' +
        'event: message.delta\ndata: {"payload":{"role":"assistant","delta":"The bridge code is CANARY-VER-RACE-REVOKED-88B8 [1][2]."}}\n\n' +
        'event: run.completed\ndata: ' +
        JSON.stringify({
          payload: {
            message_id: 'm-rev',
            reply_to_message_id: 'u1',
            output: 'The bridge code is CANARY-VER-RACE-REVOKED-88B8 [1][2].',
            answer_status: 'answered',
            citations: [
              {
                n: 1,
                source_id: 's1',
                document_id: 'sag-doc-ok',
                document_name: 'Public Guide.md',
                version_no: 1,
              },
              {
                n: 2,
                source_id: 's2',
                document_id: 'sag-doc-revoked',
                public_document_id: '507f1f77bcf86cd799439089',
                document_name: 'Confidential Bridge Spec.pdf',
                version_no: 1,
                snippet: 'CANARY-VER-RACE-REVOKED-88B8',
              },
            ],
            steps: [
              {
                kind: 'session_context',
                mode: 'on',
                ms: 5,
                session_citations: [
                  {
                    ref: 'S1',
                    source: 'selected_group',
                    group_id: 'g1',
                    turn_ids: ['u0'],
                    summary_excerpt: 'Prior turn mentioning bridge.',
                    mapped: true,
                  },
                ],
              },
              {
                kind: 'tool',
                name: 'search_context',
                label: 'Read Confidential Bridge Spec.pdf',
                ms: 35,
                count: 2,
                result_summary: 'Matched CANARY-RESULT-SUMMARY-88B8',
              },
              {
                kind: 'thinking',
                ms: 15,
                thought: 'Found CANARY-THOUGHT-88B8 in revoked doc.',
              },
            ],
          },
        }) +
        '\n\n';

      requestStreamMock.mockResolvedValueOnce({
        status: 200,
        contentType: 'text/event-stream',
        stream: createSseStream(rawSse),
      });

      const frames = [];
      for await (const frame of await service.openAskStream(
        { authorization: 'Bearer valid-jwt' },
        sseProjectId,
        'thread-rev',
        { query: 'What is the bridge code?' },
      )) {
        frames.push(frame);
      }

      // ZERO unverified delta or thought frames crossed the wire!
      expect(frames.filter((f) => f.event === 'delta')).toHaveLength(0);
      expect(frames.filter((f) => f.event === 'thought')).toHaveLength(0);

      const completed = frames.find((f) => f.event === 'completed');
      expect(completed?.event).toBe('completed');
      if (completed?.event === 'completed') {
        expect(completed.data.answerStatus).toBe('no_answer');
        expect(completed.data.noAnswerReason).toBe('source_revoked_in_flight');
        expect(completed.data.revokedBySecurityGuard).toBe(true);
        expect(completed.data.degraded).toBe(true);
        expect(completed.data.degradedReason).toBe('SECURITY_GUARD_REVOKED');
        expect(completed.data.citations).toEqual([]);
        expect(completed.data.sessionCitations).toEqual([]);
        expect(completed.data.retrievalSteps.every((s) => !s.thought)).toBe(
          true,
        );
        expect(
          completed.data.retrievalSteps.every((s) => !s.resultSummary),
        ).toBe(true);
      }

      const serialized = JSON.stringify(frames);
      expect(serialized).not.toContain('CANARY-VER-RACE-REVOKED-88B8');
      expect(serialized).not.toContain('CANARY-THOUGHT-88B8');
      expect(serialized).not.toContain('CANARY-RESULT-SUMMARY-88B8');
      expect(serialized).not.toContain('Confidential Bridge Spec.pdf');
    });

    it('fails closed on SSE for DENIED peer Work Report, ineligible WORK_NOTE (GAP-SEC-07), multi-version revocation (v1 revoked + v2 approved), foreign project citation, and resolver failure', async () => {
      const {
        service,
        requestStreamMock,
        resolveContinuumSourcesBySagDocumentIds,
      } = createSecurityHarness();

      const cases: Array<{
        label: string;
        citations: unknown[];
        resolverSetup: () => void;
        expectedReason: string;
      }> = [
        {
          label: 'DENIED peer Work Report',
          citations: [
            { n: 1, source_id: 's1', document_id: 'sag-peer-report' },
          ],
          resolverSetup: () => {
            resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
              new Map([['sag-peer-report', { outcome: 'DENIED' }]]),
            );
          },
          expectedReason: 'source_revoked_in_flight',
        },
        {
          label: 'Ineligible Tier-4 WORK_NOTE (GAP-SEC-07)',
          citations: [
            { n: 1, source_id: 's1', document_id: 'sag-task-note-tier4' },
          ],
          resolverSetup: () => {
            resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
              new Map([
                [
                  'sag-task-note-tier4',
                  {
                    outcome: 'AUTHORIZED',
                    source: {
                      kind: 'WORK_NOTE',
                      id: '507f1f77bcf86cd799439088',
                      version: 1,
                      status: 'APPROVED',
                      isRevoked: false,
                    },
                  },
                ],
              ]),
            );
          },
          expectedReason: 'source_revoked_in_flight',
        },
        {
          label: 'Foreign projectId citation',
          citations: [
            {
              n: 1,
              source_id: 's1',
              document_id: 'sag-foreign-doc',
              project_id: sseOtherProjectId,
            },
          ],
          resolverSetup: () => {},
          expectedReason: 'source_revoked_in_flight',
        },
        {
          label:
            'Same sagDocumentId cited at BOTH revoked v1 and approved v2 (multi-version fidelity)',
          citations: [
            {
              n: 1,
              source_id: 's1',
              document_id: 'sag-multi-ver',
              version_no: 2,
            },
            {
              n: 2,
              source_id: 's1',
              document_id: 'sag-multi-ver',
              version_no: 1,
            },
          ],
          resolverSetup: () => {
            resolveContinuumSourcesBySagDocumentIds.mockImplementationOnce(
              (args: { sagVersionNosByDocumentId?: Map<string, number> }) => {
                const ver =
                  args.sagVersionNosByDocumentId?.get('sag-multi-ver');
                return Promise.resolve(
                  new Map([
                    [
                      'sag-multi-ver',
                      {
                        outcome: 'AUTHORIZED',
                        source: {
                          kind: 'PROJECT_DOCUMENT',
                          id: '507f1f77bcf86cd799439095',
                          version: ver ?? 2,
                          status: ver === 1 ? 'REVOKED' : 'APPROVED',
                          isRevoked: ver === 1,
                        },
                      },
                    ],
                  ]),
                );
              },
            );
            resolveContinuumSourcesBySagDocumentIds.mockImplementationOnce(
              (args: { sagVersionNosByDocumentId?: Map<string, number> }) => {
                const ver =
                  args.sagVersionNosByDocumentId?.get('sag-multi-ver');
                return Promise.resolve(
                  new Map([
                    [
                      'sag-multi-ver',
                      {
                        outcome: 'AUTHORIZED',
                        source: {
                          kind: 'PROJECT_DOCUMENT',
                          id: '507f1f77bcf86cd799439095',
                          version: ver ?? 1,
                          status: ver === 1 ? 'REVOKED' : 'APPROVED',
                          isRevoked: ver === 1,
                        },
                      },
                    ],
                  ]),
                );
              },
            );
          },
          expectedReason: 'source_revoked_in_flight',
        },
        {
          label: 'Resolver lookup failure (MongoDB unavailable)',
          citations: [{ n: 1, source_id: 's1', document_id: 'sag-doc-outage' }],
          resolverSetup: () => {
            resolveContinuumSourcesBySagDocumentIds.mockRejectedValueOnce(
              new Error('Mongo topology closed'),
            );
          },
          expectedReason: 'source_authorization_unavailable',
        },
      ];

      for (const testCase of cases) {
        testCase.resolverSetup();
        const rawSse =
          `event: message.delta\ndata: {"payload":{"role":"assistant","delta":"CANARY-SECRET-${testCase.label}"}}\n\n` +
          `event: run.completed\ndata: ${JSON.stringify({
            payload: {
              message_id: `m-${testCase.label}`,
              reply_to_message_id: 'u1',
              output: `CANARY-SECRET-${testCase.label}`,
              answer_status: 'answered',
              citations: testCase.citations,
              steps: [{ kind: 'tool', name: 'search', ms: 10 }],
            },
          })}\n\n`;
        requestStreamMock.mockResolvedValueOnce({
          status: 200,
          contentType: 'text/event-stream',
          stream: createSseStream(rawSse),
        });

        const frames = [];
        for await (const frame of await service.openRegenerateStream(
          { authorization: 'Bearer valid-jwt' },
          sseProjectId,
          'thread-cases',
          'm-prev',
        )) {
          frames.push(frame);
        }

        expect(frames.filter((f) => f.event === 'delta')).toHaveLength(0);
        const completed = frames.find((f) => f.event === 'completed');
        expect(completed?.event).toBe('completed');
        if (completed?.event === 'completed') {
          expect(completed.data.answerStatus).toBe('no_answer');
          expect(completed.data.noAnswerReason).toBe(testCase.expectedReason);
          expect(completed.data.revokedBySecurityGuard).toBe(true);
          expect(completed.data.citations).toEqual([]);
        }
        expect(JSON.stringify(frames)).not.toContain('CANARY-SECRET-');
      }
    });

    it('fails closed on SSE when project membership or all-projects scope is revoked mid-stream and evicts cached SAG session', async () => {
      const {
        service,
        getCurrentIdentity,
        resolveProjectActorContext,
        listActiveMemberProjects,
        requestMock,
        requestStreamMock,
      } = createSecurityHarness();

      // 1) Single-project membership revoked mid-stream (passes at openAskStream, fails at completed)
      resolveProjectActorContext
        .mockResolvedValueOnce({
          actor: sseActor,
          project: {
            id: sseProjectId,
            organizationId: sseOrgId,
            name: 'Alpha',
            code: 'ALP',
            status: 'ACTIVE',
            visibility: 'PRIVATE',
          },
          isProjectMember: true,
          isLeader: false,
          isManager: false,
        })
        .mockResolvedValueOnce({
          actor: sseActor,
          project: {
            id: sseProjectId,
            organizationId: sseOrgId,
            name: 'Alpha',
            code: 'ALP',
            status: 'ACTIVE',
            visibility: 'PRIVATE',
          },
          isProjectMember: false,
          isLeader: false,
          isManager: false,
        });

      const rawSse =
        'event: message.delta\ndata: {"payload":{"role":"assistant","delta":"CANARY-REVOKED-MEMBER-SECRET"}}\n\n' +
        'event: run.completed\ndata: {"payload":{"message_id":"m-mem","reply_to_message_id":"u1","output":"CANARY-REVOKED-MEMBER-SECRET","answer_status":"answered","citations":[],"steps":[{"kind":"tool","name":"search","ms":10}]}}\n\n';

      requestStreamMock.mockResolvedValueOnce({
        status: 200,
        contentType: 'text/event-stream',
        stream: createSseStream(rawSse),
      });

      const frames = [];
      for await (const frame of await service.openAskStream(
        { authorization: 'Bearer valid-jwt' },
        sseProjectId,
        'thread-mem',
        { query: 'Summarize secret roadmap' },
      )) {
        frames.push(frame);
      }

      expect(frames.filter((f) => f.event === 'delta')).toHaveLength(0);
      const completed = frames.find((f) => f.event === 'completed');
      expect(completed?.event).toBe('completed');
      if (completed?.event === 'completed') {
        expect(completed.data.answerStatus).toBe('no_answer');
        expect(completed.data.noAnswerReason).toBe(
          'membership_revoked_in_flight',
        );
        expect(completed.data.revokedBySecurityGuard).toBe(true);
        expect(completed.data.degradedReason).toBe('MEMBERSHIP_REVOKED');
        expect(completed.data.citations).toEqual([]);
      }
      expect(JSON.stringify(frames)).not.toContain(
        'CANARY-REVOKED-MEMBER-SECRET',
      );
      // Must NOT fetch SAG /messages after membership failed!
      expect(
        requestMock.mock.calls.some((call) =>
          String((call[0] as { path?: string })?.path ?? '').includes(
            '/messages',
          ),
        ),
      ).toBe(false);

      // 2) Manager "all"-projects scope shrinks mid-stream ([Alpha, Beta] -> [Alpha]) -> fails closed!
      const adminActor = { ...sseActor, roles: ['ADMIN'] };
      getCurrentIdentity.mockResolvedValue(adminActor);
      listActiveMemberProjects
        .mockResolvedValueOnce([
          {
            id: sseProjectId,
            organizationId: sseOrgId,
            name: 'Alpha',
            code: 'ALP',
            status: 'ACTIVE',
            visibility: 'PRIVATE',
          },
          {
            id: sseOtherProjectId,
            organizationId: sseOrgId,
            name: 'Beta',
            code: 'BET',
            status: 'ACTIVE',
            visibility: 'PRIVATE',
          },
        ])
        .mockResolvedValueOnce([
          {
            id: sseProjectId,
            organizationId: sseOrgId,
            name: 'Alpha',
            code: 'ALP',
            status: 'ACTIVE',
            visibility: 'PRIVATE',
          },
        ]);

      requestStreamMock.mockResolvedValueOnce({
        status: 200,
        contentType: 'text/event-stream',
        stream: createSseStream(rawSse),
      });

      const allFrames = [];
      for await (const frame of await service.openAskStream(
        { authorization: 'Bearer admin-jwt' },
        'all',
        'thread-all',
        { query: 'Summarize Beta' },
      )) {
        allFrames.push(frame);
      }
      expect(allFrames.filter((f) => f.event === 'delta')).toHaveLength(0);
      const allCompleted = allFrames.find((f) => f.event === 'completed');
      expect(allCompleted?.event).toBe('completed');
      if (allCompleted?.event === 'completed') {
        expect(allCompleted.data.answerStatus).toBe('no_answer');
        expect(allCompleted.data.noAnswerReason).toBe(
          'membership_revoked_in_flight',
        );
        expect(allCompleted.data.revokedBySecurityGuard).toBe(true);
      }
      expect(JSON.stringify(allFrames)).not.toContain(
        'CANARY-REVOKED-MEMBER-SECRET',
      );
    });

    it('redacts persisted thread history messages in listMessages in one batch when cited sources are revoked, DENIED, or WORK_NOTE, and throws 503 on resolver outage', async () => {
      const { service, requestMock, resolveContinuumSourcesBySagDocumentIds } =
        createSecurityHarness();

      const sagHistoryBody = {
        items: [
          {
            id: 'u1',
            role: 'user',
            content: 'Show project specs',
            status: 'ok',
            citations: [],
            steps: [],
            created_at: '2026-12-14T08:00:00Z',
          },
          {
            id: 'a-ok',
            role: 'assistant',
            content: 'Authorized Architecture answer [1].',
            status: 'ok',
            citations: [
              {
                n: 1,
                source_id: 's1',
                document_id: 'sag-doc-ok',
                document_name: 'Architecture.md',
                version_no: 1,
              },
            ],
            steps: [],
            created_at: '2026-12-14T08:00:02Z',
          },
          {
            id: 'a-revoked',
            role: 'assistant',
            content: 'CANARY-HISTORY-REVOKED-DOC [1].',
            status: 'ok',
            citations: [
              {
                n: 1,
                source_id: 's2',
                document_id: 'sag-doc-revoked',
                document_name: 'Revoked Secret Spec.pdf',
                snippet: 'CANARY-HISTORY-SNIPPET',
                version_no: 1,
              },
            ],
            steps: [
              {
                kind: 'tool',
                name: 'search',
                label: 'Revoked Secret Spec.pdf',
                ms: 20,
                result_summary: 'CANARY-STEP-SUMMARY',
              },
            ],
            created_at: '2026-12-14T08:01:00Z',
          },
          {
            id: 'a-note',
            role: 'assistant',
            content: 'CANARY-HISTORY-TASK-NOTE [1].',
            status: 'ok',
            citations: [
              {
                n: 1,
                source_id: 's3',
                document_id: 'sag-task-note',
                document_name: 'Task Note.md',
                version_no: 1,
              },
            ],
            steps: [],
            created_at: '2026-12-14T08:02:00Z',
          },
        ],
        next_cursor: null,
        has_more: false,
      };

      requestMock.mockImplementation((req: { path: string }) => {
        if (req.path === '/api/v1/auth/continuum-login') {
          return Promise.resolve({
            status: 200,
            body: { access_token: 'h.p.s' },
          });
        }
        if (req.path === '/api/v1/agents/default') {
          return Promise.resolve({ status: 200, body: { id: 'agent_sec_1' } });
        }
        return Promise.resolve({ status: 200, body: sagHistoryBody });
      });

      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-ok',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439081',
                version: 1,
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
          [
            'sag-doc-revoked',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439089',
                version: 1,
                status: 'REVOKED',
                isRevoked: true,
              },
            },
          ],
          [
            'sag-task-note',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'WORK_NOTE',
                id: '507f1f77bcf86cd799439088',
                version: 1,
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
        ]),
      );

      const page = await service.listMessages(
        { authorization: 'Bearer valid-jwt' },
        sseProjectId,
        'thread-hist',
        { limit: 20 },
      );

      expect(resolveContinuumSourcesBySagDocumentIds).toHaveBeenCalledTimes(1);
      expect(page.items).toHaveLength(4);
      expect(page.items[0]?.content).toBe('Show project specs');
      expect(page.items[1]?.content).toBe(
        'Authorized Architecture answer [1].',
      );
      expect(page.items[1]?.citations).toHaveLength(1);
      expect(page.items[1]?.revokedBySecurityGuard).toBeUndefined();

      expect(page.items[2]?.revokedBySecurityGuard).toBe(true);
      expect(page.items[2]?.citations).toEqual([]);
      expect(page.items[2]?.sessionCitations).toEqual([]);
      expect(page.items[2]?.retrievalSteps[0]?.label).toBe(
        'Knowledge Retrieval',
      );
      expect(page.items[2]?.retrievalSteps[0]?.resultSummary).toBeUndefined();

      expect(page.items[3]?.revokedBySecurityGuard).toBe(true);
      expect(page.items[3]?.citations).toEqual([]);

      const serialized = JSON.stringify(page);
      expect(serialized).not.toContain('CANARY-HISTORY-REVOKED-DOC');
      expect(serialized).not.toContain('CANARY-HISTORY-SNIPPET');
      expect(serialized).not.toContain('CANARY-STEP-SUMMARY');
      expect(serialized).not.toContain('Revoked Secret Spec.pdf');
      expect(serialized).not.toContain('CANARY-HISTORY-TASK-NOTE');

      // Resolver outage -> 503 ServiceUnavailableException (never leaks unverified history!)
      resolveContinuumSourcesBySagDocumentIds.mockRejectedValueOnce(
        new Error('Mongo read timeout'),
      );
      await expect(
        service.listMessages(
          { authorization: 'Bearer valid-jwt' },
          sseProjectId,
          'thread-hist',
          { limit: 20 },
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('reauthorizes readSharedAnswer against the viewing principal live ACL and redacts revoked or unauthorized shared answers fail-closed', async () => {
      const { service, requestMock, resolveContinuumSourcesBySagDocumentIds } =
        createSecurityHarness();

      const makeSharePayload = (
        shareProjectId: string,
        docId: string,
        answerText: string,
      ) => ({
        share: {
          id: 'sh_sec_1',
          project_id: shareProjectId,
          message_id: 'm_shared',
          created_at: '2026-12-14T08:10:00Z',
        },
        question: { content: 'Share question?' },
        answer: {
          id: 'm_shared',
          content: answerText,
          citations: [
            {
              n: 1,
              source_id: 's1',
              document_id: docId,
              document_name: 'Peer Private Report.md',
              snippet: 'CANARY-SHARED-SNIPPET',
              version_no: 1,
            },
          ],
        },
      });

      // 1) Peer member viewing a Leader-created share citing a DENIED private Work Report -> redacted fail-closed
      requestMock.mockResolvedValueOnce({
        status: 200,
        body: makeSharePayload(
          sseProjectId,
          'sag-peer-private-report',
          'CANARY-SHARED-PRIVATE-REPORT [1].',
        ),
      });
      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([['sag-peer-private-report', { outcome: 'DENIED' }]]),
      );

      const redactedShare = await service.readSharedAnswer(
        { authorization: 'Bearer peer-member-jwt' },
        sseProjectId,
        'sh_sec_1',
      );
      expect(redactedShare.answer.revokedBySecurityGuard).toBe(true);
      expect(redactedShare.answer.citations).toEqual([]);
      expect(JSON.stringify(redactedShare)).not.toContain(
        'CANARY-SHARED-PRIVATE-REPORT',
      );
      expect(JSON.stringify(redactedShare)).not.toContain(
        'CANARY-SHARED-SNIPPET',
      );

      // 2) Cross-project share.projectId mismatch -> safe 404 NotFoundException
      requestMock.mockResolvedValueOnce({
        status: 200,
        body: makeSharePayload(
          sseOtherProjectId,
          'sag-doc-ok',
          'Foreign project secret',
        ),
      });
      await expect(
        service.readSharedAnswer(
          { authorization: 'Bearer peer-member-jwt' },
          sseProjectId,
          'sh_foreign',
        ),
      ).rejects.toThrow(NotFoundException);

      // 3) Resolver failure -> 503 ServiceUnavailableException fail-closed
      requestMock.mockResolvedValueOnce({
        status: 200,
        body: makeSharePayload(sseProjectId, 'sag-doc-outage', 'Secret text'),
      });
      resolveContinuumSourcesBySagDocumentIds.mockRejectedValueOnce(
        new Error('Mongo unreachable'),
      );
      await expect(
        service.readSharedAnswer(
          { authorization: 'Bearer peer-member-jwt' },
          sseProjectId,
          'sh_outage',
        ),
      ).rejects.toThrow(ServiceUnavailableException);

      // 4) Authorized viewer + approved non-revoked PROJECT_DOCUMENT -> passes untouched
      requestMock.mockResolvedValueOnce({
        status: 200,
        body: makeSharePayload(
          sseProjectId,
          'sag-doc-approved',
          'Approved shared guide [1].',
        ),
      });
      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-approved',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439081',
                version: 1,
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
        ]),
      );
      const allowedShare = await service.readSharedAnswer(
        { authorization: 'Bearer peer-member-jwt' },
        sseProjectId,
        'sh_ok',
      );
      expect(allowedShare.answer.content).toBe('Approved shared guide [1].');
      expect(allowedShare.answer.citations).toHaveLength(1);
      expect(allowedShare.answer.revokedBySecurityGuard).toBeUndefined();
    });

    it('W35-07/W35-08: forwards non-sensitive progress frames immediately, holds deltas until verified, propagates answerDisposition+timings, and aborts upstream on client disconnect or mid-stream revocation', async () => {
      const {
        service,
        requestStreamMock,
        resolveContinuumSourcesBySagDocumentIds,
      } = createSecurityHarness();

      // Case A: Non-sensitive progress streams immediately BEFORE completed; deltas stay held until live verification passes
      const encoder = new TextEncoder();
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const liveStream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      requestStreamMock.mockResolvedValueOnce({ stream: liveStream });
      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-w35-ok',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439081',
                version: 1,
                status: 'APPROVED',
                isRevoked: false,
              },
            },
          ],
        ]),
      );

      const genA = await service.openAskStream(
        { authorization: 'Bearer peer-member-jwt' },
        sseProjectId,
        'thr_w35_prog',
        { query: 'Summarize architecture decisions' },
      );

      streamController.enqueue(
        encoder.encode(
          'event: stream.progress\ndata: {"type":"stream.progress","payload":{"phase":"searching_knowledge","label":"TOP_SECRET_DOC_NAME","elapsed_ms":24}}\n\n' +
            'event: message.delta\ndata: {"type":"message.delta","payload":{"role":"assistant","delta":"Verified answer [1].","verified":true,"verification_tier":"post_verification_buffered"}}\n\n',
        ),
      );

      // First pulled frame MUST be the non-sensitive progress event BEFORE completed even arrives
      const firstResult = await genA.next();
      expect(firstResult.done).toBe(false);
      expect(firstResult.value).toEqual({
        event: 'progress',
        data: {
          phase: 'searching_knowledge',
          label: 'Searching project knowledge',
          elapsedMs: 24,
        },
      });
      expect(JSON.stringify(firstResult.value)).not.toContain(
        'TOP_SECRET_DOC_NAME',
      );

      // Now send run.completed with answer_disposition + timings
      streamController.enqueue(
        encoder.encode(
          `event: run.completed\ndata: ${JSON.stringify({
            type: 'run.completed',
            payload: {
              message_id: 'msg_w35_ok',
              reply_to_message_id: 'u_w35_ok',
              output: 'Verified answer [1].',
              answer_status: 'answered',
              answer_disposition: 'answered',
              citations: [
                {
                  n: 1,
                  source_id: 'src-1',
                  document_id: 'sag-doc-w35-ok',
                  document_name: 'Architecture Guide',
                  version_no: 1,
                },
              ],
              steps: [{ kind: 'answer', ms: 90 }],
              timings: {
                retrieval_ms: 42,
                first_progress_ms: 24,
                first_raw_provider_token_ms: 110,
                first_verified_answer_ms: 150,
                e2e_ms: 180,
                cancellation_ms: null,
              },
            },
          })}\n\n`,
        ),
      );
      streamController.close();

      const remainingA: AiChatSseFrame[] = [];
      for await (const frame of genA) {
        remainingA.push(frame);
      }
      expect(remainingA.map((f) => f.event)).toEqual(['delta', 'completed']);
      const completedA = remainingA.find((f) => f.event === 'completed');
      expect(completedA?.event).toBe('completed');
      if (completedA?.event === 'completed') {
        expect(completedA.data.answerStatus).toBe('answered');
        expect(completedA.data.answerDisposition).toBe('answered');
        expect(completedA.data.timings).toMatchObject({
          retrievalMs: 42,
          firstProgressMs: 24,
          firstRawProviderTokenMs: 110,
          sagFirstVerifiedAnswerMs: 150,
          cancellationMs: null,
        });
        expect(
          completedA.data.timings!.firstVerifiedAnswerMs,
        ).toBeGreaterThanOrEqual(150);
        expect(completedA.data.timings!.e2eMs).toBeGreaterThanOrEqual(180);
      }

      // Case B: Mid-stream revocation aborts upstream AbortSignal, releases ZERO deltas, sets pure_abstention + cancellationMs
      let capturedRevokeSignal: AbortSignal | undefined;
      requestStreamMock.mockImplementationOnce(
        (req: { signal?: AbortSignal }) => {
          capturedRevokeSignal = req.signal;
          return Promise.resolve({
            stream: createSseStream(
              'event: stream.progress\ndata: {"type":"stream.progress","payload":{"phase":"verifying_answer","elapsed_ms":30}}\n\n' +
                'event: message.delta\ndata: {"type":"message.delta","payload":{"role":"assistant","delta":"CANARY-UNRELEASED-REVOKED-PROSE"}}\n\n' +
                `event: run.completed\ndata: ${JSON.stringify({
                  type: 'run.completed',
                  payload: {
                    message_id: 'msg_w35_revoked',
                    reply_to_message_id: 'u_w35_rev',
                    output: 'CANARY-UNRELEASED-REVOKED-PROSE [1]',
                    answer_status: 'answered',
                    abstention_explanation: 'CANARY-EXPLANATION-LEAK',
                    citations: [
                      {
                        n: 1,
                        source_id: 'src-rev',
                        document_id: 'sag-doc-revoked-now',
                        document_name: 'Revoked Doc',
                        version_no: 1,
                      },
                    ],
                    steps: [{ kind: 'answer', ms: 80 }],
                    timings: {
                      retrieval_ms: 40,
                      first_progress_ms: 30,
                      first_raw_provider_token_ms: 90,
                      first_verified_answer_ms: 130,
                      e2e_ms: 150,
                      cancellation_ms: null,
                    },
                  },
                })}\n\n`,
            ),
          });
        },
      );
      resolveContinuumSourcesBySagDocumentIds.mockResolvedValueOnce(
        new Map([
          [
            'sag-doc-revoked-now',
            {
              outcome: 'AUTHORIZED',
              source: {
                kind: 'PROJECT_DOCUMENT',
                id: '507f1f77bcf86cd799439082',
                version: 1,
                status: 'APPROVED',
                isRevoked: true,
              },
            },
          ],
        ]),
      );

      const genB = await service.openAskStream(
        { authorization: 'Bearer peer-member-jwt' },
        sseProjectId,
        'thr_w35_rev',
        { query: 'Leak revoked doc?' },
      );
      const framesB: AiChatSseFrame[] = [];
      for await (const frame of genB) {
        framesB.push(frame);
      }
      expect(framesB.map((f) => f.event)).toEqual(['progress', 'completed']);
      expect(capturedRevokeSignal?.aborted).toBe(true);
      expect(JSON.stringify(framesB)).not.toContain(
        'CANARY-UNRELEASED-REVOKED-PROSE',
      );
      expect(JSON.stringify(framesB)).not.toContain('CANARY-EXPLANATION-LEAK');
      const completedB = framesB.find((f) => f.event === 'completed');
      expect(completedB?.event).toBe('completed');
      if (completedB?.event === 'completed') {
        expect(completedB.data.revokedBySecurityGuard).toBe(true);
        expect(completedB.data.answerStatus).toBe('no_answer');
        expect(completedB.data.answerDisposition).toBe('pure_abstention');
        expect(completedB.data.noAnswerReason).toBe('source_revoked_in_flight');
        expect(completedB.data.citations).toEqual([]);
        expect(completedB.data.abstentionExplanation).toBeUndefined();
        expect(completedB.data.timings?.firstVerifiedAnswerMs).toBeNull();
        expect(typeof completedB.data.timings?.cancellationMs).toBe('number');
      }

      // Case C: External client AbortController disconnect aborts linked upstream AbortSignal cleanly
      let capturedDisconnectSignal: AbortSignal | undefined;
      const clientAbort = new AbortController();
      requestStreamMock.mockImplementationOnce(
        (req: { signal?: AbortSignal }) => {
          capturedDisconnectSignal = req.signal;
          return Promise.resolve({
            stream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    'event: stream.progress\ndata: {"type":"stream.progress","payload":{"phase":"searching_knowledge","elapsed_ms":12}}\n\n',
                  ),
                );
              },
            }),
          });
        },
      );
      const genC = await service.openAskStream(
        { authorization: 'Bearer peer-member-jwt' },
        sseProjectId,
        'thr_w35_disc',
        { query: 'Long query cancelled by user' },
        clientAbort.signal,
      );
      const firstC = await genC.next();
      expect(firstC.value).toMatchObject({
        event: 'progress',
        data: { phase: 'searching_knowledge' },
      });
      expect(capturedDisconnectSignal?.aborted).toBe(false);
      clientAbort.abort();
      expect(capturedDisconnectSignal?.aborted).toBe(true);
      const endC = await genC.next();
      expect(endC.done).toBe(true);
    });

    it('BE-01/BE-02/BE-03: preserves approved v1 during v2 draft, fails closed on malformed citations, and measures BE-released firstVerifiedAnswerMs', async () => {
      // BE-01: Approved v1 remains APPROVED while parent document has v2 in DRAFT/PENDING_REVIEW; v2 DRAFT and ARCHIVED stay revoked.
      const proto = WorkNotesService.prototype as unknown as {
        evaluateResolvedProjectDocumentVersion: (
          matchedVersion: Record<string, unknown>,
          parentDoc: Record<string, unknown>,
        ) => {
          outcome: string;
          source?: { status?: string; isRevoked?: boolean; version?: number };
        };
        evaluateResolvedProjectDocument: (
          matchedDoc: Record<string, unknown>,
        ) => {
          outcome: string;
          source?: { status?: string; isRevoked?: boolean; version?: number };
        };
      };

      const parentDraftV2 = {
        _id: '507f1f77bcf86cd799439101',
        title: 'API Spec',
        status: 'DRAFT',
        latestApprovedVersionNumber: 1,
        currentVersionNumber: 2,
        knowledgeSync: { version: 1, status: 'SYNCED' },
      };
      expect(
        proto.evaluateResolvedProjectDocumentVersion(
          { versionNumber: 1, status: 'APPROVED', title: 'API Spec v1' },
          parentDraftV2,
        ),
      ).toMatchObject({
        outcome: 'AUTHORIZED',
        source: { version: 1, status: 'APPROVED', isRevoked: false },
      });
      expect(
        proto.evaluateResolvedProjectDocumentVersion(
          { versionNumber: 1, status: '', title: 'API Spec v1' },
          { ...parentDraftV2, status: 'PENDING_REVIEW' },
        ),
      ).toMatchObject({
        outcome: 'AUTHORIZED',
        source: { version: 1, status: 'APPROVED', isRevoked: false },
      });
      expect(
        proto.evaluateResolvedProjectDocumentVersion(
          { versionNumber: 2, status: 'DRAFT' },
          parentDraftV2,
        ),
      ).toMatchObject({
        outcome: 'AUTHORIZED',
        source: { version: 2, status: 'REVOKED', isRevoked: true },
      });
      expect(
        proto.evaluateResolvedProjectDocumentVersion(
          { versionNumber: 1, status: 'APPROVED' },
          { ...parentDraftV2, status: 'ARCHIVED' },
        ),
      ).toMatchObject({
        outcome: 'AUTHORIZED',
        source: { version: 1, status: 'ARCHIVED', isRevoked: true },
      });
      expect(
        proto.evaluateResolvedProjectDocument(parentDraftV2),
      ).toMatchObject({
        outcome: 'AUTHORIZED',
        source: { version: 1, status: 'APPROVED', isRevoked: false },
      });
      expect(
        proto.evaluateResolvedProjectDocument({
          ...parentDraftV2,
          knowledgeSync: { version: 2 },
        }),
      ).toMatchObject({
        outcome: 'AUTHORIZED',
        source: { version: 2, status: 'REVOKED', isRevoked: true },
      });

      // BE-02: Malformed citation entry in SSE / history / shared answer MUST fail closed (never drop silently and pass prose!)
      const malformedMsg = mapSagMessage({
        id: 'm-malformed',
        role: 'assistant',
        content: 'CANARY-MALFORMED-HISTORY-PROSE',
        status: 'ok',
        answer_status: 'answered',
        created_at: '2026-12-14T10:00:00Z',
        citations: [{ n: 1, document_id: '', source_id: '' }],
      });
      expect(malformedMsg?.revokedBySecurityGuard).toBe(true);
      expect(malformedMsg?.noAnswerReason).toBe('malformed_citation_contract');
      expect(malformedMsg?.content).toBe('');
      expect(malformedMsg?.citations).toEqual([]);

      const malformedShared = mapSagSharedAnswer({
        share: {
          id: 'sh-malformed',
          project_id: sseProjectId,
          message_id: 'm-malformed',
          created_at: '2026-12-14T10:00:00Z',
        },
        question: { content: 'Q' },
        answer: {
          id: 'a-malformed',
          content: 'CANARY-MALFORMED-SHARE-PROSE',
          citations: 'not-an-array',
        },
      });
      expect(malformedShared?.answer.revokedBySecurityGuard).toBe(true);
      expect(malformedShared?.answer.content).toBe('');
      expect(malformedShared?.answer.citations).toEqual([]);

      const sseMalformedFrames: AiChatSseFrame[] = [];
      for await (const frame of transformSagSseStream(
        createSseStream(
          `event: run.completed\ndata: ${JSON.stringify({
            type: 'run.completed',
            payload: {
              message_id: 'm-sse-malformed',
              output: 'CANARY-MALFORMED-SSE-PROSE',
              answer_status: 'answered',
              citations: [{ bad_field: 123 }],
            },
          })}\n\n`,
        ),
        { threadId: 'thr_malformed' },
      )) {
        sseMalformedFrames.push(frame);
      }
      const parsedMalformedSse = sseMalformedFrames.find(
        (f) => f.event === 'completed',
      );
      expect(parsedMalformedSse?.event).toBe('completed');
      if (parsedMalformedSse?.event === 'completed') {
        expect(parsedMalformedSse.data.revokedBySecurityGuard).toBe(true);
        expect(parsedMalformedSse.data.noAnswerReason).toBe(
          'malformed_citation_contract',
        );
        expect(parsedMalformedSse.data.content).toBe('');
        expect(parsedMalformedSse.data.citations).toEqual([]);
      }
      const validEmptyMsg = mapSagMessage({
        id: 'm-valid-empty',
        role: 'assistant',
        content: 'General reply',
        status: 'ok',
        answer_status: 'answered',
        created_at: '2026-12-14T10:00:00Z',
        citations: [],
      });
      expect(validEmptyMsg?.revokedBySecurityGuard).toBeUndefined();
      expect(validEmptyMsg?.content).toBe('General reply');

      // BE-03: Delayed BE reauthorization advances firstVerifiedAnswerMs past upstream sagFirstVerifiedAnswerMs
      const {
        service,
        requestStreamMock,
        resolveContinuumSourcesBySagDocumentIds,
      } = createSecurityHarness();
      requestStreamMock.mockResolvedValueOnce({
        stream: createSseStream(
          'event: message.delta\ndata: {"type":"message.delta","payload":{"role":"assistant","delta":"Verified BE-03 answer [1]."}}\n\n' +
            `event: run.completed\ndata: ${JSON.stringify({
              type: 'run.completed',
              payload: {
                message_id: 'msg_be03_delay',
                reply_to_message_id: 'u_be03',
                output: 'Verified BE-03 answer [1].',
                answer_status: 'answered',
                citations: [
                  {
                    n: 1,
                    source_id: 'src-ok',
                    document_id: 'sag-doc-be03',
                    document_name: 'Spec',
                    version_no: 1,
                  },
                ],
                steps: [],
                timings: {
                  retrieval_ms: 10,
                  first_progress_ms: 5,
                  first_raw_provider_token_ms: 15,
                  first_verified_answer_ms: 20,
                  e2e_ms: 25,
                  cancellation_ms: null,
                },
              },
            })}\n\n`,
        ),
      });
      resolveContinuumSourcesBySagDocumentIds.mockImplementationOnce(
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return new Map([
            [
              'sag-doc-be03',
              {
                outcome: 'AUTHORIZED',
                source: {
                  kind: 'PROJECT_DOCUMENT',
                  id: '507f1f77bcf86cd799439099',
                  version: 1,
                  status: 'APPROVED',
                  isRevoked: false,
                },
              },
            ],
          ]);
        },
      );
      const genDelay = await service.openAskStream(
        { authorization: 'Bearer peer-member-jwt' },
        sseProjectId,
        'thr_be03',
        { query: 'Measure BE-03 verified release latency' },
      );
      const framesDelay: AiChatSseFrame[] = [];
      for await (const frame of genDelay) {
        framesDelay.push(frame);
      }
      const completedDelay = framesDelay.find((f) => f.event === 'completed');
      expect(completedDelay?.event).toBe('completed');
      if (completedDelay?.event === 'completed') {
        expect(completedDelay.data.timings?.sagFirstVerifiedAnswerMs).toBe(20);
        expect(
          completedDelay.data.timings?.firstVerifiedAnswerMs,
        ).toBeGreaterThanOrEqual(50);
      }
    });
  });
});
