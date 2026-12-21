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

  it('forwards Cortex v2 cognitive tiers (cortex_fast and cortex_deep) and provider usage', async () => {
    const encoder = new TextEncoder();
    for (const tier of ['cortex_fast', 'cortex_deep'] as const) {
      const rawSse =
        'event: run.completed\n' +
        'data: ' +
        JSON.stringify({
          payload: {
            message_id: `msg-${tier}`,
            output: 'Đã xác minh [1].',
            answer_status: 'answered',
            cognitive_tier: tier,
            usage: {
              requests: 3,
              input_tokens: 2400,
              output_tokens: 350,
              cached_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 2750,
            },
            citations: [],
          },
        }) +
        '\n\n';
      const frames: AiChatSseFrame[] = [];
      for await (const frame of transformSagSseStream(
        streamFromByteChunks([encoder.encode(rawSse)]),
        { threadId: `t-${tier}` },
      )) {
        frames.push(frame);
      }
      const completed = frames.find((f) => f.event === 'completed');
      expect(completed?.event).toBe('completed');
      if (completed?.event === 'completed') {
        expect(completed.data.cognitiveTier).toBe(tier);
        expect(completed.data.usage?.totalTokens).toBe(2750);
      }
    }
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

  it('W35-07/W35-08: maps stream.progress to non-sensitive whitelisted progress frames, ignores malformed phases, and maps verified delta + answerDisposition + timings', async () => {
    const encoder = new TextEncoder();
    const rawSse =
      'event: stream.progress\n' +
      'data: {"type":"stream.progress","payload":{"phase":"searching_knowledge","label":"LEAKED_SECRET_DOC_TITLE_SHOULD_NOT_PASS","elapsed_ms":35}}\n\n' +
      'event: stream.progress\n' +
      'data: {"type":"stream.progress","payload":{"phase":"unknown_injected_phase","label":"drop me","elapsed_ms":40}}\n\n' +
      'event: stream.progress\n' +
      'data: {"type":"stream.progress","payload":{"phase":"verifying_answer","label":"secret","elapsed_ms":190}}\n\n' +
      'event: message.delta\n' +
      'data: {"type":"message.delta","payload":{"role":"assistant","delta":"Verified sentence [1].","verified":true,"verification_tier":"deterministic_sentence_block"}}\n\n' +
      'event: run.completed\n' +
      'data: ' +
      JSON.stringify({
        type: 'run.completed',
        payload: {
          message_id: 'msg-w35-1',
          output: 'Verified sentence [1].',
          answer_status: 'answered',
          answer_disposition: 'partial_answered',
          citations: [],
          steps: [],
          timings: {
            retrieval_ms: 88,
            first_progress_ms: 35,
            first_raw_provider_token_ms: 140,
            first_verified_answer_ms: 215,
            e2e_ms: 260,
            cancellation_ms: null,
          },
        },
      }) +
      '\n\n';

    const frames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([encoder.encode(rawSse)]),
      { threadId: 't-w35' },
    )) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      {
        event: 'progress',
        data: {
          phase: 'searching_knowledge',
          label: 'Searching project knowledge',
          elapsedMs: 35,
        },
      },
      {
        event: 'progress',
        data: {
          phase: 'verifying_answer',
          label: 'Verifying citations and grounding',
          elapsedMs: 190,
        },
      },
      {
        event: 'delta',
        data: {
          text: 'Verified sentence [1].',
          verified: true,
          verificationTier: 'deterministic_sentence_block',
        },
      },
      {
        event: 'completed',
        data: {
          messageId: 'msg-w35-1',
          content: 'Verified sentence [1].',
          answerStatus: 'answered',
          answerDisposition: 'partial_answered',
          citations: [],
          sessionCitations: [],
          retrievalSteps: [],
          timings: {
            retrievalMs: 88,
            firstProgressMs: 35,
            firstRawProviderTokenMs: 140,
            firstVerifiedAnswerMs: 215,
            e2eMs: 260,
            cancellationMs: null,
          },
        },
      },
    ]);
    expect(JSON.stringify(frames)).not.toContain('LEAKED_SECRET_DOC_TITLE');
  });

  it('W35-07/W35-08: enforces answerDisposition/no_answer consistency, revoked fail-closed redaction, duplicate terminal suppression, and signal abort cancellation', async () => {
    const encoder = new TextEncoder();

    // 1) cited_abstention ALWAYS forces answerStatus='no_answer' + preserves sanitized abstentionExplanation;
    //    malformed JSON frames & duplicate run.completed inside the same chunk are dropped.
    const citedAbstentionChunk = encoder.encode(
      'event: stream.progress\ndata: {malformed-json\n\n' +
        'event: run.completed\ndata: ' +
        JSON.stringify({
          type: 'run.completed',
          payload: {
            message_id: 'msg-abstain',
            output:
              'The available knowledge base does not contain enough traceable evidence to answer this question.',
            answer_status: 'answered',
            answer_disposition: 'cited_abstention',
            no_answer_reason: 'insufficient_evidence',
            abstention_explanation:
              'Document [1] covers auth only, not billing (token=sk-leak123456).',
            citations: [],
            steps: [],
          },
        }) +
        '\n\n' +
        'event: run.completed\ndata: {"type":"run.completed","payload":{"message_id":"msg-dup","output":"SHOULD_BE_DROPPED"}}\n\n',
    );
    const abstainFrames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([citedAbstentionChunk]),
      { threadId: 't-abstain' },
    )) {
      abstainFrames.push(frame);
    }
    expect(abstainFrames).toHaveLength(1);
    expect(abstainFrames[0]).toMatchObject({
      event: 'completed',
      data: {
        messageId: 'msg-abstain',
        answerStatus: 'no_answer',
        answerDisposition: 'cited_abstention',
        noAnswerReason: 'insufficient_evidence',
      },
    });
    if (abstainFrames[0]?.event === 'completed') {
      expect(abstainFrames[0].data.abstentionExplanation).toContain(
        'Document [1] covers auth only',
      );
      expect(abstainFrames[0].data.abstentionExplanation).not.toContain(
        'sk-leak123456',
      );
    }

    // 2) run.cancelled with revoked_by_security_guard maps to SOURCE_REVOKED_IN_FLIGHT + timings
    const revokedCancel = encoder.encode(
      'event: run.cancelled\ndata: ' +
        JSON.stringify({
          type: 'run.cancelled',
          payload: {
            message_id: 'msg-rev-cancel',
            revoked_by_security_guard: true,
            timings: {
              retrieval_ms: 45,
              first_progress_ms: 15,
              first_raw_provider_token_ms: null,
              first_verified_answer_ms: null,
              e2e_ms: 120,
              cancellation_ms: 120,
            },
          },
        }) +
        '\n\n',
    );
    const cancelFrames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([revokedCancel]),
      { threadId: 't-rev-cancel' },
    )) {
      cancelFrames.push(frame);
    }
    expect(cancelFrames).toEqual([
      {
        event: 'failed',
        data: {
          code: 'SOURCE_REVOKED_IN_FLIGHT',
          message:
            'This response was withheld because one or more referenced knowledge sources were revoked or are no longer authorized.',
          retryable: false,
          revokedBySecurityGuard: true,
          messageId: 'msg-rev-cancel',
          timings: {
            retrievalMs: 45,
            firstProgressMs: 15,
            firstRawProviderTokenMs: null,
            firstVerifiedAnswerMs: null,
            e2eMs: 120,
            cancellationMs: 120,
          },
        },
      },
    ]);

    // 3) Signal abort cancels blocked reader promptly without synthesizing STREAM_INTERRUPTED
    const cancelSpy = jest.fn();
    const hangingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: stream.progress\ndata: {"type":"stream.progress","payload":{"phase":"searching_knowledge","elapsed_ms":10}}\n\n',
          ),
        );
      },
      cancel: cancelSpy,
    });
    const abortController = new AbortController();
    const abortFrames: AiChatSseFrame[] = [];
    for await (const frame of transformSagSseStream(hangingStream, {
      threadId: 't-abort',
      signal: abortController.signal,
    })) {
      abortFrames.push(frame);
      if (frame.event === 'progress') {
        abortController.abort();
      }
    }
    expect(abortFrames).toHaveLength(1);
    expect(abortFrames[0]?.event).toBe('progress');
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // 4) mapSagMessage preserves answerDisposition and enforces revoked_by_security_guard fail-closed redaction
    const persistedAbstain = mapSagMessage({
      id: 'msg-hist-abstain',
      role: 'assistant',
      content:
        'The available knowledge base does not contain enough traceable evidence to answer this question.',
      status: 'ok',
      answer_status: 'answered',
      answer_disposition: 'cited_abstention',
      no_answer_reason: 'insufficient_evidence',
      abstention_explanation: 'Only deployment notes exist in [1].',
      citations: [],
      steps: [],
      created_at: '2026-12-14T00:00:00Z',
    });
    expect(persistedAbstain).toMatchObject({
      answerStatus: 'no_answer',
      answerDisposition: 'cited_abstention',
      noAnswerReason: 'insufficient_evidence',
      abstentionExplanation: 'Only deployment notes exist in [1].',
    });

    const persistedRevoked = mapSagMessage({
      id: 'msg-hist-revoked',
      role: 'assistant',
      content: 'Redacted by guard',
      status: 'ok',
      revoked_by_security_guard: true,
      abstention_explanation: 'SHOULD_NOT_APPEAR',
      citations: [
        { n: 1, source_id: 's1', document_id: 'd1', document_name: 'Secret' },
      ],
      steps: [],
      created_at: '2026-12-14T00:00:00Z',
    });
    expect(persistedRevoked).toMatchObject({
      answerStatus: 'no_answer',
      answerDisposition: 'pure_abstention',
      revokedBySecurityGuard: true,
      citations: [],
      sessionCitations: [],
    });
    expect(persistedRevoked?.abstentionExplanation).toBeUndefined();
  });

  it('preserves operational [R#] citations without falsely triggering revokedBySecurityGuard while staying fail-closed on malformed doc citations', async () => {
    const encoder = new TextEncoder();
    const opCompleted = encoder.encode(
      'event: run.completed\n' +
        'data: {"version":1,"type":"run.completed","run_id":"r-op","sequence":5,"payload":{' +
        '"output":"Dự án hiện có 4 task đang hoạt động [R1].",' +
        '"answer_status":"answered",' +
        '"citations":[{"ref":"R1","provenance":"operational_live","tool":"continuum_list_tasks","summary":"total=4"}],' +
        '"steps":[{"kind":"tool","name":"execute_code","label":"Truy vấn dữ liệu vận hành dự án","ms":1200,"count":1,"details":{"refs":["R1"]}}]' +
        '}}\n\n',
    );
    const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
    for await (const frame of transformSagSseStream(
      streamFromByteChunks([opCompleted]),
      { threadId: 't-op' },
    )) {
      frames.push(frame);
    }
    const doneFrame = frames.find((f) => f.event === 'completed');
    expect(doneFrame).toBeDefined();
    expect(doneFrame?.data.content).toContain('4 task');
    expect(doneFrame?.data.answerStatus).toBe('answered');
    expect(doneFrame?.data.revokedBySecurityGuard).toBeUndefined();

    const persistedOp = mapSagMessage({
      id: 'msg-op-1',
      role: 'assistant',
      content: 'Dự án hiện có 4 task [R1].',
      status: 'ok',
      answer_status: 'answered',
      citations: [
        {
          ref: 'R1',
          provenance: 'operational_live',
          tool: 'continuum_list_tasks',
        },
      ],
      steps: [],
      created_at: '2026-12-20T00:00:00Z',
    });
    expect(persistedOp?.answerStatus).toBe('answered');
    expect(persistedOp?.revokedBySecurityGuard).toBeUndefined();
    expect(persistedOp?.content).toContain('4 task');
  });
});
