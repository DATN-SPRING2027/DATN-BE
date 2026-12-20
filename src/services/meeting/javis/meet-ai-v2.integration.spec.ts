import {
  RoomVoiceCoordinator,
  type AttentionEvalDecision,
  type AttentionEvalInput,
  type VoiceCommandRequest,
} from './coordinator/room-coordinator';
import { LiveJavisBrain } from './live-javis.brain';

const MEETING_ID = '6ad88b71ed7cd148fcd0e621';
const HOST_ID = '6ad88b6fed7cd148fcd0e616';
const SPEAKER_B_ID = '6ad88b6fed7cd148fcd0e617';
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('Meet AI v2 P3: Cognitive Attention Coordinator + Dual-Channel Spoken/Visual Brain', () => {
  it('merges WAIT_INCOMPLETE fragments, blocks non-owner CONFIRM_PROPOSAL hijack, enforces SILENT_SCRIBE & PUSH_TO_TALK, and resumes interrupted speech', async () => {
    const executed: VoiceCommandRequest[] = [];
    const evalInputs: AttentionEvalInput[] = [];
    const resumed: string[] = [];
    let waitingCount = 0;
    let hijackBlockedCount = 0;

    const decisions: AttentionEvalDecision[] = [
      {
        action: 'WAIT_INCOMPLETE',
        confidence: 0.88,
        resolvedQuery: '',
        speechMode: 'brief',
        needsClarification: false,
        reason: 'hesitation mid-sentence',
      },
      {
        action: 'ADDRESS_AI',
        confidence: 0.94,
        resolvedQuery: 'Kiểm tra các task ưu tiên cao đang trễ hạn',
        speechMode: 'deep',
        needsClarification: false,
        reason: 'completed request',
      },
      {
        action: 'CONFIRM_PROPOSAL',
        confidence: 0.97,
        resolvedQuery: '',
        speechMode: 'brief',
        needsClarification: false,
        reason: 'speaker B tried to confirm',
      },
      {
        action: 'RESUME_AI',
        confidence: 0.95,
        resolvedQuery: '',
        speechMode: 'brief',
        needsClarification: false,
        reason: 'user asked to continue',
      },
    ];

    const coordinator = new RoomVoiceCoordinator({
      meetingId: MEETING_ID,
      hostActorId: HOST_ID,
      evaluateAttentionTurn: (inp) => {
        evalInputs.push(inp);
        return Promise.resolve(decisions.shift()!);
      },
      onWaitingIncomplete: () => {
        waitingCount++;
      },
      onConfirmHijackBlocked: () => {
        hijackBlockedCount++;
      },
      onResumeInterrupted: (_actorId, _name, remaining) => {
        resumed.push(remaining);
      },
      onExecuteCommand: (cmd) => {
        executed.push(cmd);
        return Promise.resolve();
      },
    });

    // Inject meeting text chat + screen sharer signal into room context
    coordinator.appendChatMessage(
      HOST_ID,
      'Thắng',
      'https://example.test/kms-v2',
      1_700_000_000_000,
    );
    coordinator.setRoomSignals({
      activeScreenSharer: { identity: `user:${HOST_ID}`, name: 'Thắng' },
    });

    // 1. Hesitant utterance 1 -> WAIT_INCOMPLETE
    await coordinator.handleUtterance({
      participantIdentity: `user:${HOST_ID}`,
      speakerName: 'Thắng',
      text: 'Javis ơi em xem giúp anh...',
      samples16k: new Float32Array(1600),
      startedAt: 1000,
      endedAt: 2000,
    });
    expect(waitingCount).toBe(1);
    expect(executed).toHaveLength(0);
    expect(evalInputs[0].activeScreenSharer).toBe('Thắng');
    expect(evalInputs[0].recentDialogue[0].source).toBe('chat');

    // 2. Completion fragment -> merged & dispatched with speechMode='deep'
    await coordinator.handleUtterance({
      participantIdentity: `user:${HOST_ID}`,
      speakerName: 'Thắng',
      text: 'mấy task ưu tiên cao đang trễ hạn',
      samples16k: new Float32Array(1600),
      startedAt: 2800,
      endedAt: 4000,
    });
    expect(evalInputs[1].pendingBuffer).toBe('Javis ơi em xem giúp anh...');
    expect(executed).toHaveLength(1);
    expect(executed[0].text).toBe('Kiểm tra các task ưu tiên cao đang trễ hạn');
    expect(executed[0].speechMode).toBe('deep');

    // 3. Anti-Hijack: Speaker B tries to confirm Host's proposal -> strictly blocked
    coordinator.registerPendingProposal({
      proposalId: 'prop-1',
      actorId: HOST_ID,
      scope: 'ROOM',
      summary: 'Tạo task mới',
      expiresAtMs: Date.now() + 60_000,
    });
    await coordinator.handleUtterance({
      participantIdentity: `user:${SPEAKER_B_ID}`,
      speakerName: 'Minh',
      text: 'Đồng ý tạo luôn đi',
      samples16k: new Float32Array(1600),
      startedAt: 5000,
      endedAt: 6000,
    });
    expect(hijackBlockedCount).toBe(1);
    expect(executed).toHaveLength(1);

    // 4. Interrupted speech continuation ("ừ nói tiếp đi")
    coordinator.setInterruptedSpoken(
      'Ngoài ra còn 2 đầu việc đang chờ review.',
      HOST_ID,
    );
    await coordinator.handleUtterance({
      participantIdentity: `user:${HOST_ID}`,
      speakerName: 'Thắng',
      text: 'Ừ nói tiếp đi',
      samples16k: new Float32Array(1600),
      startedAt: 7000,
      endedAt: 8000,
    });
    expect(evalInputs[3].aiState).toBe('INTERRUPTED');
    expect(resumed).toEqual(['Ngoài ra còn 2 đầu việc đang chờ review.']);

    // 5. SILENT_SCRIBE mode stays completely silent (0 eval calls, 0 executions)
    const callsBeforeSilent = evalInputs.length;
    coordinator.setPresenceMode('SILENT_SCRIBE');
    await coordinator.handleUtterance({
      participantIdentity: `user:${HOST_ID}`,
      speakerName: 'Thắng',
      text: 'Javis đọc báo cáo giúp anh',
      samples16k: new Float32Array(1600),
      startedAt: 9000,
      endedAt: 10000,
    });
    expect(evalInputs.length).toBe(callsBeforeSilent);
    expect(executed).toHaveLength(1);

    // 6. PUSH_TO_TALK mode ignores open mic, dispatches directly on explicit PTT!
    coordinator.setPresenceMode('PUSH_TO_TALK');
    await coordinator.handleUtterance({
      participantIdentity: `user:${HOST_ID}`,
      speakerName: 'Thắng',
      text: 'Javis ơi nghe không',
      samples16k: new Float32Array(1600),
      startedAt: 11000,
      endedAt: 12000,
    });
    expect(executed).toHaveLength(1);

    coordinator.setPushToTalkActive(HOST_ID, true);
    await coordinator.handleUtterance({
      participantIdentity: `user:${HOST_ID}`,
      speakerName: 'Thắng',
      text: 'Tóm tắt nhanh tiến độ hôm nay',
      samples16k: new Float32Array(1600),
      startedAt: 12500,
      endedAt: 13500,
    });
    expect(executed).toHaveLength(2);
    expect(executed[1].text).toBe('Tóm tắt nhanh tiến độ hôm nay');

    coordinator.dispose();
  });

  it('LiveJavisBrain streams curated spoken.sentence live with javis.caption, honors visual_only silence, and enforces Host-only presenceMode changes', async () => {
    const spokenTexts: string[] = [];
    const dataPackets: Array<Record<string, unknown>> = [];

    const sseDualStream = (speechMode: 'brief' | 'visual_only') => {
      const events =
        speechMode === 'brief'
          ? [
              'event: spoken.sentence\ndata: {"payload":{"sentence":"Dự án có 4 đầu việc mở, trong đó 2 việc ưu tiên cao.","index":0,"speech_mode":"brief"}}\n\n',
              'event: spoken.sentence\ndata: {"payload":{"sentence":"Mình đã ghim bảng chi tiết trên màn hình.","index":1,"speech_mode":"brief"}}\n\n',
              `event: run.completed\ndata: ${JSON.stringify({
                payload: {
                  output:
                    '### Bảng công việc\n| Mã | Trạng thái |\n| DATN-KI8-1 | TODO [R1] |',
                  spoken_script:
                    'Dự án có 4 đầu việc mở, trong đó 2 việc ưu tiên cao. Mình đã ghim bảng chi tiết trên màn hình.',
                  speech_mode: 'brief',
                  citations: [],
                  steps: [],
                },
              })}\n\n`,
            ]
          : [
              `event: run.completed\ndata: ${JSON.stringify({
                payload: {
                  output: '### Bảng chi tiết\n- Task 1 [R1]',
                  spoken_script: '',
                  speech_mode: 'visual_only',
                  citations: [],
                  steps: [],
                },
              })}\n\n`,
            ];
      return new ReadableStream<Uint8Array>({
        start(ctrl) {
          const enc = new TextEncoder();
          for (const e of events) ctrl.enqueue(enc.encode(e));
          ctrl.close();
        },
      });
    };

    let nextMode: 'brief' | 'visual_only' = 'brief';
    const brain = new LiveJavisBrain({
      meetingId: MEETING_ID,
      hostActorId: HOST_ID,
      askBackendStream: () => Promise.resolve(sseDualStream(nextMode)),
      ttsSynthesize: async function* (text: string) {
        spokenTexts.push(text);
        await Promise.resolve();
        yield new Int16Array(960).fill(500);
      },
    });

    brain.attachSessionTransport({
      sessionId: SESSION_ID,
      speakFrames: async (frames) => {
        for await (const frame of frames) {
          expect(frame.length).toBeGreaterThan(0);
        }
      },
      stopSpeaking: jest.fn(),
      publishVoiceData: (payload) => {
        dataPackets.push(payload);
        return Promise.resolve();
      },
    });

    // 1. Dual-channel brief turn: speaks ONLY the 2 curated spoken.sentence payloads (NEVER raw Markdown table!)
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Thắng',
      payload: {
        v: 1,
        type: 'javis.cmd.ask',
        scope: 'ROOM',
        text: 'Tổng hợp task dự án',
      },
    });

    expect(spokenTexts).toEqual([
      'Dự án có 4 đầu việc mở, trong đó 2 việc ưu tiên cao.',
      'Mình đã ghim bảng chi tiết trên màn hình.',
    ]);
    const captions = dataPackets.filter((p) => p.type === 'javis.caption');
    expect(captions).toHaveLength(2);
    expect(captions[0].sentence).toBe(
      'Dự án có 4 đầu việc mở, trong đó 2 việc ưu tiên cao.',
    );

    // 2. visual_only turn: emits 0 TTS audio while publishing full visual turn card!
    spokenTexts.length = 0;
    nextMode = 'visual_only';
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Thắng',
      payload: {
        v: 1,
        type: 'javis.cmd.ask',
        scope: 'ROOM',
        text: 'Ghim bảng lên màn hình thôi đừng đọc',
      },
    });
    expect(spokenTexts).toEqual([]);

    // 3. Non-host cannot change room presenceMode; Host CAN change presenceMode + voice!
    await brain.handleDataCommandAsync({
      participantIdentity: `user:${SPEAKER_B_ID}`,
      participantName: 'Minh',
      payload: {
        v: 1,
        type: 'javis.cmd.set_config',
        presenceMode: 'SILENT_SCRIBE',
        voice: 'Ngọc Huyền',
      },
    });
    const lastCfg1 = [...dataPackets]
      .reverse()
      .find((p) => p.type === 'javis.config');
    expect(lastCfg1?.presenceMode).toBe('ACTIVE_COHOST'); // Non-host rejected!
    expect(lastCfg1?.voice).toBe('ngoc_huyen');

    await brain.handleDataCommandAsync({
      participantIdentity: `user:${HOST_ID}`,
      participantName: 'Thắng',
      payload: {
        v: 1,
        type: 'javis.cmd.set_config',
        presenceMode: 'ON_DEMAND_MENTION',
        speed: 1.1,
      },
    });
    const lastCfg2 = [...dataPackets]
      .reverse()
      .find((p) => p.type === 'javis.config');
    expect(lastCfg2?.presenceMode).toBe('ON_DEMAND_MENTION');
    expect(lastCfg2?.speed).toBe(1.1);

    await brain.close();
  });
});
