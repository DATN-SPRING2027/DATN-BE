import { transformSagSseStream } from './ai-chat-sse.parser';
import { type AiChatSseFrame, mapSagMessage } from './ai-chat.types';

function streamFromByteChunks(
  chunks: Uint8Array[],
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (chunk) {
        controller.enqueue(chunk);
        index += 1;
      } else {
        controller.close();
      }
    },
  });
}

describe('transformSagSseStream', () => {
  it('passes internal diagnostics to the server collector while excluding it from browser frames', async () => {
    const diagnostics = {
      coverage: 'complete',
      messages: [{ role: 'system', content: 'PRIVATE PROMPT' }],
      sources: [],
    };
    const raw = `event: run.completed\ndata: ${JSON.stringify({ payload: { message_id: 'm1', output: 'Answer', _diagnostics: diagnostics } })}\n\n`;
    const onDiagnostics = jest.fn();
    const output: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([new TextEncoder().encode(raw)]),
      { threadId: 'thread1', onDiagnostics },
    ))
      output.push(frame);
    expect(onDiagnostics).toHaveBeenCalledWith(diagnostics);
    expect(JSON.stringify(output)).not.toContain('PRIVATE PROMPT');
    expect(JSON.stringify(output)).not.toContain('_diagnostics');
  });
  it('reassembles split multi-byte Vietnamese UTF-8 chunks, strips prompt_preview/tool internals, and emits whitelisted events', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      'event: run.started\r\n' +
      'data: {"run_id":"run-1","payload":{"user_message_id":"msg-u1","tools":["search_context"]}}\r\n\r\n' +
      'event: tool.completed\r\n' +
      'data: {"turn":1,"payload":{"name":"search_context","label":"Tìm kiếm kho tri thức","duration_ms":142,"arguments":{"secret_sql":"SELECT *"},"details":{"count":3}}}\r\n\r\n' +
      'event: message.delta\r\n' +
      'data: {"payload":{"role":"assistant","delta":"Kiến trúc hệ thống tuân thủ chuẩn bảo mật [1, S1]."}}\r\n\r\n' +
      'event: run.completed\r\n' +
      'data: ' +
      JSON.stringify({
        payload: {
          message_id: 'msg-a1',
          output: 'Kiến trúc hệ thống tuân thủ chuẩn bảo mật [1, S1].',
          answer_status: 'answered',
          prompt_preview: 'SYSTEM SECRET PROMPT DO NOT LEAK',
          citations: [
            {
              n: 1,
              source_id: 'src-1',
              source_name: 'Architecture Docs',
              document_id: 'doc-1',
              document_name: 'SAG Spec v2.4',
              version_no: 2,
              heading: 'Zero Trust BFF',
              snippet: 'All browser calls pass through BFF.',
              page_from: 3,
              page_to: 4,
              mapped: true,
              claim_level: 'claim',
              internal_secret: 'never-forward',
            },
          ],
        },
      }) +
      '\r\n\r\n';

    const fullBytes = encoder.encode(rawSse);
    const byteChunks: Uint8Array[] = [];
    for (let offset = 0; offset < fullBytes.length; offset += 11) {
      byteChunks.push(fullBytes.subarray(offset, offset + 11));
    }

    const collected: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks(byteChunks),
      { threadId: 'thread-1' },
    )) {
      collected.push(frame);
    }

    expect(collected).toEqual([
      {
        event: 'started',
        data: {
          runId: 'run-1',
          threadId: 'thread-1',
          userMessageId: 'msg-u1',
        },
      },
      {
        event: 'step',
        data: {
          kind: 'tool',
          label: 'Tìm kiếm kho tri thức',
          durationMs: 142,
          count: 3,
        },
      },
      {
        event: 'delta',
        data: {
          text: 'Kiến trúc hệ thống tuân thủ chuẩn bảo mật [1, S1].',
        },
      },
      {
        event: 'completed',
        data: {
          messageId: 'msg-a1',
          content: 'Kiến trúc hệ thống tuân thủ chuẩn bảo mật [1, S1].',
          answerStatus: 'answered',
          citations: [
            {
              number: 1,
              sourceId: 'src-1',
              sourceName: 'Architecture Docs',
              documentId: 'doc-1',
              documentName: 'SAG Spec v2.4',
              versionNo: 2,
              heading: 'Zero Trust BFF',
              snippet: 'All browser calls pass through BFF.',
              label: 'SAG Spec v2.4 · Zero Trust BFF',
              pageFrom: 3,
              pageTo: 4,
              mapped: true,
              claimLevel: 'claim',
            },
          ],
          sessionCitations: [],
          retrievalSteps: [
            {
              kind: 'tool',
              label: 'Tìm kiếm kho tri thức',
              durationMs: 142,
              count: 3,
            },
          ],
        },
      },
    ]);

    const serialized = JSON.stringify(collected);
    expect(serialized).not.toContain('SYSTEM SECRET PROMPT');
    expect(serialized).not.toContain('secret_sql');
    expect(serialized).not.toContain('never-forward');
  });

  it('emits at most one terminal failed event with sanitized message and synthesizes STREAM_INTERRUPTED on unexpected EOF', async () => {
    const encoder = new TextEncoder();
    const truncated = encoder.encode(
      'event: message.delta\ndata: {"payload":{"role":"assistant","delta":"Partial"}}\n\n',
    );
    const truncatedFrames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([truncated]),
      { threadId: 't1' },
    )) {
      truncatedFrames.push(frame);
    }
    expect(truncatedFrames).toEqual([
      { event: 'delta', data: { text: 'Partial' } },
      {
        event: 'failed',
        data: {
          code: 'STREAM_INTERRUPTED',
          message: 'AI response stream ended unexpectedly. Please try again.',
          retryable: true,
        },
      },
    ]);

    const duplicateFailure = encoder.encode(
      'event: run.failed\n' +
        'data: {"payload":{"message_id":"m-err","error":{"code":"LLM_TIMEOUT","message":"Traceback (most recent call last): internal key=sk-12345","retryable":true}}}\n\n' +
        'event: run.failed\n' +
        'data: {"payload":{"error":{"code":"SECOND","message":"second","retryable":false}}}\n\n',
    );
    const failedFrames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([duplicateFailure]),
      { threadId: 't1' },
    )) {
      failedFrames.push(frame);
    }
    expect(failedFrames).toHaveLength(1);
    expect(failedFrames[0]).toEqual({
      event: 'failed',
      data: {
        code: 'LLM_TIMEOUT',
        message: 'AI generation timed out. Please try again.',
        retryable: true,
        messageId: 'm-err',
      },
    });
    expect(JSON.stringify(failedFrames)).not.toContain('sk-12345');
  });

  it('normalizes lowercase search_unavailable failure code from SAG and maps whitelisted errorCode on persisted failed messages', async () => {
    const encoder = new TextEncoder();
    const searchOutage = encoder.encode(
      'event: run.failed\n' +
        'data: {"payload":{"message_id":"m-search-err","error":{"code":"search_unavailable","message":"Qdrant connection refused at 127.0.0.1:6333","retryable":true}}}\n\n',
    );
    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([searchOutage]),
      { threadId: 't-search' },
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual([
      {
        event: 'failed',
        data: {
          code: 'SEARCH_UNAVAILABLE',
          message:
            'Knowledge search index is temporarily unavailable. Please try again.',
          retryable: true,
          messageId: 'm-search-err',
        },
      },
    ]);
    expect(JSON.stringify(frames)).not.toContain('6333');

    const persistedFailed = mapSagMessage({
      id: 'm-search-err',
      role: 'assistant',
      content: '',
      status: 'failed',
      error: {
        code: 'search_unavailable',
        message: 'Qdrant internal error',
      },
      citations: [],
      steps: [],
      created_at: '2026-10-30T07:00:00Z',
    });
    expect(persistedFailed?.errorCode).toBe('SEARCH_UNAVAILABLE');
  });

  it('streams real-time execution trace steps (session_context, thinking, tool running->completed, answer synthesis) and extracts sessionCitations on completion', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      'event: run.started\n' +
      'data: {"run_id":"run-live-1","payload":{"user_message_id":"msg-u2","session_context":{"mode":"on","ms":42}}}\n\n' +
      'event: turn.started\n' +
      'data: {"turn":1,"payload":{"message_count":2,"tool_count":1}}\n\n' +
      'event: message.completed\n' +
      'data: {"turn":1,"payload":{"message":{"role":"assistant","content":"PRIVATE_COT"},"duration_ms":210,"has_tool_calls":true}}\n\n' +
      'event: tool.started\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"call-99","name":"search_context","label":"Tìm trong kho tri thức","arguments":{"query":"secret internal query"}}}\n\n' +
      'event: tool.completed\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"call-99","name":"search_context","duration_ms":640,"details":{"count":5}}}\n\n' +
      'event: turn.started\n' +
      'data: {"turn":2,"payload":{"message_count":4,"tool_count":1}}\n\n' +
      'event: message.completed\n' +
      'data: {"turn":2,"payload":{"message":{"role":"assistant","content":"Final [1] [S1]."},"duration_ms":1180,"has_tool_calls":false}}\n\n' +
      'event: message.delta\n' +
      'data: {"turn":2,"payload":{"role":"assistant","delta":"Final [1] [S1]."}}\n\n' +
      'event: run.completed\n' +
      'data: ' +
      JSON.stringify({
        payload: {
          message_id: 'msg-a2',
          reply_to_message_id: 'msg-u2',
          output: 'Final [1] [S1].',
          answer_status: 'answered',
          citations: [],
          steps: [
            {
              kind: 'session_context',
              mode: 'on',
              ms: 42,
              audit: { selected_groups: [{ citation_tag: 'S1' }] },
              session_citations: [
                {
                  ref: 'S1',
                  source: 'selected_group',
                  group_id: 'grp-1',
                  turn_ids: ['msg-prev-1'],
                  summary_excerpt: 'Prior sprint handover agreement.',
                  mapped: true,
                  claim_level: 'claim',
                },
              ],
            },
            { kind: 'thinking', step: 1, ms: 210 },
            {
              kind: 'tool',
              step: 1,
              name: 'search_context',
              label: 'Tìm trong kho tri thức',
              ms: 640,
              count: 5,
            },
            { kind: 'answer', step: 2, ms: 1180 },
          ],
        },
      }) +
      '\n\n';

    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([encoder.encode(rawSse)]),
      { threadId: 'thread-live' },
    )) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      {
        event: 'started',
        data: {
          runId: 'run-live-1',
          threadId: 'thread-live',
          userMessageId: 'msg-u2',
        },
      },
      {
        event: 'step',
        data: {
          id: 'session-context',
          status: 'completed',
          kind: 'session_context',
          label: 'Session Memory (ECCE)',
          durationMs: 42,
          mode: 'on',
        },
      },
      {
        event: 'step',
        data: {
          id: 'model-turn-1',
          status: 'running',
          kind: 'thinking',
          label: 'Reasoning',
          durationMs: 0,
        },
      },
      {
        event: 'step',
        data: {
          id: 'model-turn-1',
          status: 'completed',
          kind: 'thinking',
          label: 'Reasoning',
          durationMs: 210,
        },
      },
      {
        event: 'step',
        data: {
          id: 'tool-call-99',
          status: 'running',
          kind: 'tool',
          label: 'Tìm trong kho tri thức',
          durationMs: 0,
        },
      },
      {
        event: 'step',
        data: {
          id: 'tool-call-99',
          status: 'completed',
          kind: 'tool',
          label: 'Tìm trong kho tri thức',
          durationMs: 640,
          count: 5,
        },
      },
      {
        event: 'step',
        data: {
          id: 'model-turn-2',
          status: 'running',
          kind: 'answer',
          label: 'Answer Synthesis',
          durationMs: 0,
        },
      },
      {
        event: 'step',
        data: {
          id: 'model-turn-2',
          status: 'completed',
          kind: 'answer',
          label: 'Answer Synthesis',
          durationMs: 1180,
        },
      },
      {
        event: 'delta',
        data: { text: 'Final [1] [S1].' },
      },
      {
        event: 'completed',
        data: {
          messageId: 'msg-a2',
          replyToMessageId: 'msg-u2',
          content: 'Final [1] [S1].',
          answerStatus: 'answered',
          citations: [],
          sessionCitations: [
            {
              ref: 'S1',
              source: 'selected_group',
              groupId: 'grp-1',
              turnIds: ['msg-prev-1'],
              summaryExcerpt: 'Prior sprint handover agreement.',
              mapped: true,
              claimLevel: 'claim',
            },
          ],
          retrievalSteps: [
            {
              kind: 'session_context',
              label: 'Session Memory (ECCE)',
              durationMs: 42,
              mode: 'on',
            },
            {
              kind: 'thinking',
              label: 'Reasoning',
              durationMs: 210,
            },
            {
              kind: 'tool',
              label: 'Tìm trong kho tri thức',
              durationMs: 640,
              count: 5,
            },
            {
              kind: 'answer',
              label: 'Answer Synthesis',
              durationMs: 1180,
            },
          ],
        },
      },
    ]);

    const serialized = JSON.stringify(frames);
    expect(serialized).not.toContain('PRIVATE_COT');
    expect(serialized).not.toContain('secret internal query');
  });

  it('marks failed tool steps with status failed while stripping internal tool error messages', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      'event: tool.started\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"call-err","name":"get_entity","label":"Tra cứu thực thể"}}\n\n' +
      'event: tool.failed\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"call-err","name":"get_entity","duration_ms":65,"error":{"message":"Postgres DSN postgres://admin:secret@10.0.0.5"}}}\n\n' +
      'event: run.completed\n' +
      'data: {"payload":{"message_id":"msg-a3","output":"Fallback","answer_status":"no_answer","citations":[]}}\n\n';

    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([encoder.encode(rawSse)]),
      { threadId: 'thread-err' },
    )) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      {
        event: 'step',
        data: {
          id: 'tool-call-err',
          status: 'running',
          kind: 'tool',
          label: 'Tra cứu thực thể',
          durationMs: 0,
        },
      },
      {
        event: 'step',
        data: {
          id: 'tool-call-err',
          status: 'failed',
          kind: 'tool',
          label: 'Tra cứu thực thể',
          durationMs: 65,
        },
      },
      {
        event: 'completed',
        data: {
          messageId: 'msg-a3',
          content: 'Fallback',
          answerStatus: 'no_answer',
          citations: [],
          sessionCitations: [],
          retrievalSteps: [
            {
              status: 'failed',
              kind: 'tool',
              label: 'Tra cứu thực thể',
              durationMs: 65,
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(frames)).not.toContain('10.0.0.5');
    expect(JSON.stringify(frames)).not.toContain('admin:secret');

    const persistedWithFailedTool = mapSagMessage({
      id: 'msg-a3',
      role: 'assistant',
      content: 'Fallback',
      status: 'ok',
      citations: [],
      steps: [
        {
          kind: 'tool',
          step: 1,
          name: 'get_entity',
          label: 'Tra cứu thực thể',
          ms: 65,
          error: 'Postgres DSN postgres://admin:secret@10.0.0.5',
        },
      ],
      created_at: '2026-10-30T08:00:00Z',
    });
    expect(persistedWithFailedTool?.retrievalSteps).toEqual([
      {
        status: 'failed',
        kind: 'tool',
        label: 'Tra cứu thực thể',
        durationMs: 65,
      },
    ]);
    expect(JSON.stringify(persistedWithFailedTool)).not.toContain(
      'admin:secret',
    );
  });

  it('forwards Cognitive V2 diagnostic metadata (cognitiveTier, partial, degraded, noAnswerReason) and OODA progress steps', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      ': ping\n\n' +
      'event: tool.completed\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"ooda-step-1","name":"ooda_plan","label":"Phân tích & lập kế hoạch điều tra (2 ý)","duration_ms":420,"details":{"count":2}}}\n\n' +
      'event: run.completed\n' +
      'data: ' +
      JSON.stringify({
        payload: {
          message_id: 'msg-ooda-1',
          reply_to_message_id: 'msg-u1',
          output: 'Kết luận đã xác minh [1]. Tài liệu chưa nêu phần B.',
          answer_status: 'answered',
          partial: true,
          cognitive_tier: 'tier2_deep_ooda',
          degraded: false,
          no_answer_reason: null,
          citations: [],
        },
      }) +
      '\n\n';

    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([encoder.encode(rawSse)]),
      { threadId: 't-ooda' },
    )) {
      frames.push(frame);
    }

    const completed = frames.find((f) => f.event === 'completed');
    expect(completed).toEqual({
      event: 'completed',
      data: {
        messageId: 'msg-ooda-1',
        replyToMessageId: 'msg-u1',
        content: 'Kết luận đã xác minh [1]. Tài liệu chưa nêu phần B.',
        answerStatus: 'answered',
        partial: true,
        cognitiveTier: 'tier2_deep_ooda',
        citations: [],
        sessionCitations: [],
        retrievalSteps: [
          {
            kind: 'tool',
            label: 'Phân tích & lập kế hoạch điều tra (2 ý)',
            durationMs: 420,
            count: 2,
          },
        ],
      },
    });
  });

  it('forwards transparent cognitive phases, subTools, refs, and sanitized retryReason without leaking raw exceptions', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      'event: turn.started\n' +
      'data: {"turn":1,"payload":{"tool_count":3,"phase":"plan"}}\n\n' +
      'event: message.completed\n' +
      'data: {"turn":1,"payload":{"message":{"role":"assistant"},"has_tool_calls":true,"duration_ms":320,"phase":"plan","sub_tools":["continuum_get_task"]}}\n\n' +
      'event: tool.completed\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"tc-1","name":"execute_code","label":"Thực thi truy vấn vận hành","duration_ms":190,"details":{"count":0,"sub_tools":["continuum_get_task"],"error":"MCP_INVALID_ARGUMENTS: postgres://admin:secret@10.0.0.5","error_category":"invalid_argument"}}}\n\n' +
      'event: turn.started\n' +
      'data: {"turn":2,"payload":{"tool_count":3,"phase":"replan_error"}}\n\n' +
      'event: tool.completed\n' +
      'data: {"turn":2,"payload":{"tool_call_id":"tc-2","name":"execute_code","label":"Thực thi truy vấn vận hành","duration_ms":410,"details":{"count":2,"sub_tools":["continuum_list_tasks","continuum_list_project_members"],"refs":["[R1]","[R2]"]}}}\n\n' +
      'event: run.completed\n' +
      'data: {"payload":{"message_id":"msg-tr-1","output":"Done [R1].","answer_status":"answered","citations":[],"steps":[]}}\n\n';

    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([encoder.encode(rawSse)]),
      { threadId: 't-trans' },
    )) {
      frames.push(frame);
    }

    const turn2Start = frames.find(
      (f) => f.event === 'step' && f.data.id === 'model-turn-2',
    );
    expect(turn2Start).toEqual({
      event: 'step',
      data: {
        id: 'model-turn-2',
        status: 'running',
        kind: 'thinking',
        label: 'Reasoning',
        durationMs: 0,
        phase: 'replan_error',
      },
    });
    const completed = frames.find((f) => f.event === 'completed');
    expect(completed?.event).toBe('completed');
    if (completed?.event === 'completed') {
      expect(completed.data.retrievalSteps).toEqual([
        {
          kind: 'thinking',
          label: 'Reasoning',
          durationMs: 320,
          phase: 'plan',
          subTools: ['continuum_get_task'],
        },
        {
          status: 'failed',
          kind: 'tool',
          label: 'Thực thi truy vấn vận hành',
          durationMs: 190,
          count: 0,
          subTools: ['continuum_get_task'],
          retryReason: 'invalid_argument',
        },
        {
          kind: 'tool',
          label: 'Thực thi truy vấn vận hành',
          durationMs: 410,
          count: 2,
          subTools: ['continuum_list_tasks', 'continuum_list_project_members'],
          refs: ['R1', 'R2'],
        },
      ]);
    }
    expect(JSON.stringify(frames)).not.toContain('admin:secret');
  });

  it('streams sanitized live thought deltas, attaches final thought and tool resultSummary, and redacts credentials/hosts', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      'event: turn.started\n' +
      'data: {"turn":1,"payload":{"tool_count":2,"phase":"plan"}}\n\n' +
      'event: reasoning.delta\n' +
      'data: {"turn":1,"payload":{"role":"assistant","delta":"Người dùng hỏi mục tiêu dự án; cần đọc get_project và tài liệu trước. "}}\n\n' +
      'event: reasoning.delta\n' +
      'data: {"turn":1,"payload":{"role":"assistant","delta":"Không để lộ postgres://admin:secret@10.0.0.5 hay sk-secret123456."}}\n\n' +
      'event: message.completed\n' +
      'data: {"turn":1,"payload":{"message":{"role":"assistant"},"has_tool_calls":true,"duration_ms":420,"phase":"plan","sub_tools":["continuum_get_project"],"thought":"Người dùng hỏi mục tiêu dự án; kiểm tra get_project và tài liệu trước (không lộ postgres://admin:secret@10.0.0.5)."}}\n\n' +
      'event: tool.completed\n' +
      'data: {"turn":1,"payload":{"tool_call_id":"tc-sum-1","name":"execute_code","label":"Thực thi truy vấn vận hành","duration_ms":210,"details":{"count":2,"sub_tools":["continuum_get_project","continuum_list_documents"],"result_summary":"project: Đồ án tốt nghiệp – Kỳ 8 · docs (4) via 10.0.0.5"}}}\n\n' +
      'event: run.completed\n' +
      'data: ' +
      JSON.stringify({
        payload: {
          message_id: 'msg-thought-1',
          output: 'Dự án đang triển khai Đồ án tốt nghiệp – Kỳ 8 [R1].',
          answer_status: 'answered',
          citations: [],
          steps: [
            {
              kind: 'thinking',
              step: 1,
              ms: 420,
              phase: 'plan',
              sub_tools: ['continuum_get_project'],
              thought:
                'Người dùng hỏi mục tiêu dự án; kiểm tra get_project trước (sk-secret123456).',
            },
            {
              kind: 'tool',
              step: 1,
              name: 'execute_code',
              label: 'Thực thi truy vấn vận hành',
              ms: 210,
              count: 2,
              details: {
                sub_tools: [
                  'continuum_get_project',
                  'continuum_list_documents',
                ],
                result_summary:
                  'project: Đồ án tốt nghiệp – Kỳ 8 · docs (4) via postgres://admin:secret@10.0.0.5',
              },
            },
          ],
        },
      }) +
      '\n\n';

    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([encoder.encode(rawSse)]),
      { threadId: 't-thought' },
    )) {
      frames.push(frame);
    }

    const thoughtFrames = frames.filter((f) => f.event === 'thought');
    expect(thoughtFrames).toHaveLength(2);
    expect(thoughtFrames[0]).toEqual({
      event: 'thought',
      data: {
        stepId: 'model-turn-1',
        text: 'Người dùng hỏi mục tiêu dự án; cần đọc get_project và tài liệu trước. ',
      },
    });
    expect(thoughtFrames[1]?.event).toBe('thought');
    if (thoughtFrames[1]?.event === 'thought') {
      expect(thoughtFrames[1].data.text).toContain('[redacted]@');
      expect(thoughtFrames[1].data.text).toContain('[redacted-secret]');
    }

    const completed = frames.find((f) => f.event === 'completed');
    expect(completed?.event).toBe('completed');
    if (completed?.event === 'completed') {
      expect(completed.data.retrievalSteps[0]?.thought).toContain(
        'Người dùng hỏi mục tiêu dự án',
      );
      expect(completed.data.retrievalSteps[1]?.resultSummary).toContain(
        'project: Đồ án tốt nghiệp – Kỳ 8',
      );
    }

    const serialized = JSON.stringify(frames);
    expect(serialized).not.toContain('admin:secret');
    expect(serialized).not.toContain('10.0.0.5');
    expect(serialized).not.toContain('sk-secret123456');

    const persisted = mapSagMessage({
      id: 'msg-thought-1',
      role: 'assistant',
      content: 'Done.',
      status: 'ok',
      citations: [],
      steps: [
        {
          kind: 'thinking',
          step: 1,
          ms: 300,
          thought: 'Phân tích câu hỏi với password=topsecret',
        },
        {
          kind: 'tool',
          step: 1,
          name: 'search_context',
          label: 'Tìm trong kho tri thức',
          ms: 150,
          count: 4,
          details: {
            result_summary: '4: Security Faq, Runbook Rollout',
          },
        },
      ],
      created_at: '2026-12-06T10:00:00Z',
    });
    expect(persisted?.retrievalSteps[0]?.thought).toBe(
      'Phân tích câu hỏi với password=[redacted]',
    );
    expect(persisted?.retrievalSteps[1]?.resultSummary).toBe(
      '4: Security Faq, Runbook Rollout',
    );
    expect(JSON.stringify(persisted)).not.toContain('topsecret');
  });
});
