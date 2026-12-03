import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  RunCapabilityStore,
  type CapabilityKvBackend,
} from '../../../integrations/ai-engine/run-capability.store';
import { ROOM_VOICE_PERSONAL_TOOL_DENYLIST } from '../../../integrations/ai-engine/ipc/operational-catalog.helpers';
import { MeetingJavisVoiceService } from '../meeting-javis-voice.service';
import { LiveJavisBrain } from './live-javis.brain';

class MemoryCapKv implements CapabilityKvBackend {
  private readonly map = new Map<string, string>();
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.map.get(key) ?? null);
  }
  setPx(key: string, value: string): Promise<void> {
    this.map.set(key, value);
    return Promise.resolve();
  }
  del(key: string): Promise<void> {
    this.map.delete(key);
    return Promise.resolve();
  }
}

const ORG_ID = '6ad88b71ed7cd148fcd0e619';
const PROJECT_ID = '6ad88b71ed7cd148fcd0e620';
const MEETING_ID = '6ad88b71ed7cd148fcd0e621';
const HOST_ID = '6ad88b6fed7cd148fcd0e616';
const SPEAKER_B_ID = '6ad88b6fed7cd148fcd0e617';
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('Phase V4 Voice ACL Gate, RunCapability voiceScope & LiveJavisBrain (O4.1 - O4.5)', () => {
  it('O4.2: RunCapabilityStore persists voiceScope (ROOM | PRIVATE) and ROOM_VOICE_PERSONAL_TOOL_DENYLIST blocks continuum_notifications', async () => {
    const config = new ConfigService({
      OPERATIONAL_IPC_ENABLED: true,
      JWT_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
    });
    const store = new RunCapabilityStore(config, new MemoryCapKv());
    const minted = await store.mint({
      actorId: HOST_ID,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      allowedProjectIds: [PROJECT_ID],
      threadId: `meeting-voice:${MEETING_ID}:${HOST_ID}`,
      authorizationHeader: 'Bearer test.jwt.token',
      voiceScope: 'ROOM',
    });

    const resolved = await store.resolve(minted.capability);
    expect(resolved?.voiceScope).toBe('ROOM');
    expect(
      ROOM_VOICE_PERSONAL_TOOL_DENYLIST.has('continuum_notifications'),
    ).toBe(true);
  });

  it('O4.1 & O4.3: MeetingJavisVoiceService rejects revoked/kicked member before calling SAG and mints speaker-scoped capability when active', async () => {
    const config = new ConfigService({
      OPERATIONAL_IPC_ENABLED: true,
      JWT_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
      AI_SERVICE_BASE_URL: 'http://127.0.0.1:8000',
      SAG_BFF_SERVICE_TOKEN: 's'.repeat(40),
    });
    const capStore = new RunCapabilityStore(config, new MemoryCapKv());
    const repository = {
      find: jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(MEETING_ID),
        organizationId: new Types.ObjectId(ORG_ID),
        projectId: new Types.ObjectId(PROJECT_ID),
        status: 'OPEN',
        javisSessionId: SESSION_ID,
      }),
    };
    const iam = {
      mintShortLivedMeetingActorBearer: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          bearerHeader: 'Bearer live-speaker-jwt',
          name: 'Trần Minh',
        }),
    };

    const fetchCalls: Array<{ url: string; headers: Record<string, string> }> =
      [];
    const fakeFetch = jest.fn(
      (url: string | URL, init?: RequestInit): Promise<Response> => {
        fetchCalls.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        const sseBody =
          'event: run.completed\ndata: {"payload":{"output":"Có 5 task đang mở [R1].","citations":[],"steps":[]}}\n\n';
        return Promise.resolve(
          new Response(sseBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      },
    );

    const svc = new MeetingJavisVoiceService(
      config,
      repository as never,
      iam as never,
      capStore,
      fakeFetch as typeof fetch,
    );

    // 1. Revoked / kicked mid-meeting speaker -> rejected 403 BEFORE SAG fetch!
    await expect(
      svc.openSagVoiceStream(MEETING_ID, {
        sessionId: SESSION_ID,
        actorId: SPEAKER_B_ID,
        scope: 'ROOM',
        query: 'Kiểm tra tiến độ sprint',
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(fetchCalls).toHaveLength(0);

    // 2. Active speaker -> mints speaker-scoped capability & streams SSE from SAG
    const upstream = await svc.openSagVoiceStream(MEETING_ID, {
      sessionId: SESSION_ID,
      actorId: SPEAKER_B_ID,
      scope: 'ROOM',
      query: 'Kiểm tra tiến độ sprint',
    });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].headers['X-Continuum-User-Id']).toBe(SPEAKER_B_ID);
    expect(fetchCalls[0].headers['X-Continuum-Project-Id']).toBe(PROJECT_ID);
    expect(fetchCalls[0].headers['X-Continuum-Run-Capability']).toBeTruthy();

    const text = await upstream.response.text();
    await upstream.cleanup();
    expect(text).toContain('run.completed');
  });

  it('O4.5 & O5.4: LiveJavisBrain plays micro-filler on tool.started, speaks verified ROOM answer, and sends PRIVATE replies strictly to requester without speaking aloud', async () => {
    const spokenBatches: number[] = [];
    const dataEvents: Array<{
      payload: Record<string, unknown>;
      dest?: string[];
    }> = [];

    const sseStreamFor = (scope: 'ROOM' | 'PRIVATE') => {
      const chunks = [
        'event: tool.started\ndata: {"payload":{"name":"execute_code"}}\n\n',
        `event: run.completed\ndata: ${JSON.stringify({
          payload: {
            output:
              scope === 'ROOM'
                ? 'Dự án còn 3 công việc cần xử lý [R1].'
                : 'Bạn có 2 thông báo cá nhân chưa đọc [R1].',
            citations: [{ n: 1, title: 'Sprint Board' }],
            steps: [
              {
                kind: 'operational_proposal',
                status: 'pending',
                proposal_id: 'prop-77',
                summary: 'continuum_transition_task(DONE)',
                expires_at: new Date(Date.now() + 300_000).toISOString(),
              },
            ],
          },
        })}\n\n`,
      ];
      return new ReadableStream<Uint8Array>({
        start(ctrl) {
          const enc = new TextEncoder();
          for (const c of chunks) ctrl.enqueue(enc.encode(c));
          ctrl.close();
        },
      });
    };

    const brain = new LiveJavisBrain({
      meetingId: MEETING_ID,
      hostActorId: HOST_ID,
      askBackendStream: (req) => Promise.resolve(sseStreamFor(req.scope)),
      ttsSynthesize: async function* (answerText: string) {
        await Promise.resolve();
        expect(answerText).toContain('[R1]');
        yield new Int16Array(960).fill(900);
      },
      fillerLoader: () => [new Int16Array(960).fill(300)],
    });

    brain.attachSessionTransport({
      sessionId: SESSION_ID,
      speakFrames: async (frames) => {
        let count = 0;
        for await (const f of frames) {
          if (f.length > 0) count++;
        }
        spokenBatches.push(count);
      },
      stopSpeaking: jest.fn(),
      publishVoiceData: (payload, dest) => {
        dataEvents.push({ payload, dest });
        return Promise.resolve();
      },
    });

    // 1. Trigger ROOM query via DataChannel `javis.cmd.v1`
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Nguyễn An',
      payload: {
        v: 1,
        type: 'javis.cmd.ask',
        scope: 'ROOM',
        text: 'Kiểm tra công việc còn tồn đọng',
      },
    });

    // Micro-filler batch (1) + synthesized verified answer batch (1) = 2 playouts!
    expect(spokenBatches).toEqual([1, 1]);
    expect(
      dataEvents.some(
        (e) => e.payload.type === 'javis.proposal.pending' && !e.dest,
      ),
    ).toBe(true);

    // 2. Trigger PRIVATE query -> MUST send destinationIdentities=['user:SPEAKER_B_ID'] and NEVER speak aloud!
    spokenBatches.length = 0;
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${SPEAKER_B_ID}`,
      participantName: 'Trần Minh',
      payload: {
        v: 1,
        type: 'javis.cmd.ask',
        scope: 'PRIVATE',
        text: 'Xem thông báo cá nhân của tôi',
      },
    });

    expect(spokenBatches).toEqual([]); // Zero room audio playout for PRIVATE turns!
    const privateFinal = dataEvents.find(
      (e) =>
        e.payload.type === 'javis.turn.final' && e.payload.scope === 'PRIVATE',
    );
    expect(privateFinal?.dest).toEqual([`user:${SPEAKER_B_ID}`]);

    await brain.close();
  });

  it('PR #167 P1: rejects stale proposalId clicks and keeps PRIVATE proposal decisions isolated from ROOM', async () => {
    const receivedReqs: Array<{
      scope: 'ROOM' | 'PRIVATE';
      query: string;
      proposalId?: string;
    }> = [];
    const dataEvents: Array<{
      payload: Record<string, unknown>;
      dest?: string[];
    }> = [];
    const spokenBatches: number[] = [];

    let turnCount = 0;
    const sseFor = (output: string, proposalId?: string) =>
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          const enc = new TextEncoder();
          const steps = proposalId
            ? [
                {
                  kind: 'operational_proposal',
                  status: 'pending',
                  proposal_id: proposalId,
                  summary: `draft-${proposalId}`,
                  expires_at: new Date(Date.now() + 300_000).toISOString(),
                },
              ]
            : [];
          ctrl.enqueue(
            enc.encode(
              `event: run.completed\ndata: ${JSON.stringify({
                payload: { output, citations: [], steps },
              })}\n\n`,
            ),
          );
          ctrl.close();
        },
      });

    const brain = new LiveJavisBrain({
      meetingId: MEETING_ID,
      hostActorId: HOST_ID,
      askBackendStream: (req) => {
        turnCount++;
        receivedReqs.push({
          scope: req.scope,
          query: req.query,
          proposalId: req.pendingProposal?.proposalId,
        });
        if (turnCount === 1) {
          return Promise.resolve(sseFor('Draft A ready', 'prop-A'));
        }
        if (turnCount === 2) {
          return Promise.resolve(sseFor('Draft B ready', 'prop-B'));
        }
        if (turnCount === 3) {
          return Promise.resolve(sseFor('Private draft P ready', 'prop-P'));
        }
        return Promise.resolve(sseFor('Executed cleanly [R1]'));
      },
      ttsSynthesize: async function* () {
        await Promise.resolve();
        yield new Int16Array(960).fill(500);
      },
      fillerLoader: () => [],
    });

    brain.attachSessionTransport({
      sessionId: SESSION_ID,
      speakFrames: async (frames) => {
        let count = 0;
        for await (const f of frames) {
          if (f.length > 0) count++;
        }
        spokenBatches.push(count);
      },
      stopSpeaking: jest.fn(),
      publishVoiceData: (payload, dest) => {
        dataEvents.push({ payload, dest });
        return Promise.resolve();
      },
    });

    // Stage ROOM draft A, then replace it with ROOM draft B
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Host',
      payload: { v: 1, type: 'javis.cmd.ask', scope: 'ROOM', text: 'Draft A' },
    });
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Host',
      payload: { v: 1, type: 'javis.cmd.ask', scope: 'ROOM', text: 'Draft B' },
    });

    // Stale click for prop-A MUST be rejected and MUST NOT execute or clear prop-B!
    const beforeStale = receivedReqs.length;
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Host',
      payload: {
        v: 1,
        type: 'javis.cmd.proposal_action',
        scope: 'ROOM',
        proposalId: 'prop-A',
        action: 'confirm',
      },
    });
    expect(receivedReqs).toHaveLength(beforeStale);

    // Stage a PRIVATE draft P for SPEAKER_B
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${SPEAKER_B_ID}`,
      participantName: 'Minh',
      payload: {
        v: 1,
        type: 'javis.cmd.ask',
        scope: 'PRIVATE',
        text: 'Private draft P',
      },
    });

    // Attempt to confirm prop-P over ROOM scope MUST be rejected!
    const beforeWrongScope = receivedReqs.length;
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${SPEAKER_B_ID}`,
      participantName: 'Minh',
      payload: {
        v: 1,
        type: 'javis.cmd.proposal_action',
        scope: 'ROOM',
        proposalId: 'prop-P',
        action: 'confirm',
      },
    });
    expect(receivedReqs).toHaveLength(beforeWrongScope);

    // Confirm prop-P over PRIVATE scope executes strictly in PRIVATE with 0 room audio!
    spokenBatches.length = 0;
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${SPEAKER_B_ID}`,
      participantName: 'Minh',
      payload: {
        v: 1,
        type: 'javis.cmd.proposal_action',
        scope: 'PRIVATE',
        proposalId: 'prop-P',
        action: 'confirm',
      },
    });
    expect(receivedReqs.at(-1)).toMatchObject({
      scope: 'PRIVATE',
      proposalId: 'prop-P',
    });
    expect(spokenBatches).toEqual([]);

    // prop-B is STILL intact and confirms cleanly with its matching ID!
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Host',
      payload: {
        v: 1,
        type: 'javis.cmd.proposal_action',
        scope: 'ROOM',
        proposalId: 'prop-B',
        action: 'confirm',
      },
    });
    expect(receivedReqs.at(-1)).toMatchObject({
      scope: 'ROOM',
      proposalId: 'prop-B',
    });

    await brain.close();
  });
});
