import {
  AcousticEchoFilter,
  AzureCommandRefiner,
  detectWakeWordCommand,
  RollingContextBuffer,
  RoomVoiceCoordinator,
} from './room-coordinator';

describe('Phase V2 Wake-Word, Echo Filter, Rolling Context & Room Arbiter (O2.1 - O2.6, O4.3)', () => {
  const USER_A = 'user:aaaaaaaaaaaaaaaaaaaaaaaa';
  const USER_B = 'user:bbbbbbbbbbbbbbbbbbbbbbbb';
  const USER_C = 'user:cccccccccccccccccccccccc';
  const HOST_ID = 'deadbeefdeadbeefdeadbeef';
  const USER_HOST = `user:${HOST_ID}`;

  it('O2.1: matches empirical Vietnamese Zipformer wake-word variants and rejects 3rd-person mentions (FAR=0)', () => {
    const positives = [
      'Hây gia vít kiểm tra tiến độ dự án.',
      'THUÊ RA VÍ TẠO GIÚP ANH MỘT CÔNG VIỆC MỚI',
      'TÊ GIA VÍ KIỂM TRA KIẾN ĐỘ DỰ ÁN',
      'RA VÍ ƠI CHUYỂN CÔNG VIỆC SANG ĐANG LÀM NHÉ',
      'Ê da vít xem ai đang giữ nhiều task mở nhất',
      'Tạo giúp anh một công việc kiểm thử mới nhé Jarvis',
      'Hây gia vít',
      'Jarvis ơi',
    ];
    for (const p of positives) {
      const res = detectWakeWordCommand(p);
      expect(res.matched).toBe(true);
    }

    // Bare wake-word vs wake-word + body
    expect(detectWakeWordCommand('Hây gia vít').body).toBe('');
    expect(
      detectWakeWordCommand('Hây gia vít kiểm tra tiến độ dự án').body,
    ).toContain('kiểm tra tiến độ dự án');

    const negatives = [
      'Hôm qua anh mới tích hợp con Jarvis vào phòng họp.',
      'Mọi người thấy tính năng gia vít mới chạy ổn không?',
      'Lấy tiền ra ví trả tiền cà phê cho anh em nhé.',
      'Con da vít bên dự án kia đang bảo trì rồi.',
      'Bàn tiếp về cấu hình Redis và MongoDB đi mọi người.',
    ];
    for (const n of negatives) {
      expect(detectWakeWordCommand(n).matched).toBe(false);
    }
  });

  it('O2.2: isolates 1.5s hesitation across interleaved speakers without cross-talk', async () => {
    const dispatched: { actorId: string; text: string; pcmLen: number }[] = [];
    let awakeChimes = 0;

    const coord = new RoomVoiceCoordinator({
      meetingId: '660000000000000000000001',
      hostActorId: HOST_ID,
      onAwakeChime: () => {
        awakeChimes++;
      },
      onExecuteCommand: (cmd) => {
        dispatched.push({
          actorId: cmd.actorId,
          text: cmd.text,
          pcmLen: cmd.samples16k.length,
        });
        return Promise.resolve();
      },
    });

    // t=1000ms: User A says bare wake-word "Hây gia vít"
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Anh A',
      text: 'Hây gia vít',
      samples16k: new Float32Array(8000).fill(0.1),
      startedAt: 500,
      endedAt: 1000,
    });
    expect(awakeChimes).toBe(1);
    expect(dispatched).toHaveLength(0);

    // t=1800ms: User B says "ừ đúng rồi" while User A pauses thinking
    await coord.handleUtterance({
      participantIdentity: USER_B,
      speakerName: 'Chị B',
      text: 'ừ đúng rồi tiến độ hơi gấp',
      samples16k: new Float32Array(6000).fill(0.2),
      startedAt: 1400,
      endedAt: 1800,
    });
    expect(dispatched).toHaveLength(0);

    // t=2600ms: User A finishes command "tạo task kiểm tra Redis"
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Anh A',
      text: 'tạo task kiểm tra Redis',
      samples16k: new Float32Array(12000).fill(0.1),
      startedAt: 2100,
      endedAt: 2600,
    });

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].actorId).toBe('aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(dispatched[0].text).toBe('tạo task kiểm tra Redis');
    expect(dispatched[0].pcmLen).toBe(20000);
    // User B's background remark is preserved in rolling context, not mixed into User A's command
    expect(
      coord
        .getRollingContext()
        .some((u) => u.actorId === 'bbbbbbbbbbbbbbbbbbbbbbbb'),
    ).toBe(true);
    coord.dispose();
  });

  it('O2.3: suppresses acoustic speakerphone echo up to playoutEndedAt + 1500ms', () => {
    const echo = new AcousticEchoFilter();
    echo.recordSpokenSentence(
      'Dự án hiện có bảy mươi tư công việc đã hoàn thành.',
      1000,
    );
    echo.markPlayoutFinished(3500);

    // At t=4200ms (700ms after playout ended, within 1500ms tail): laptop mic picks up echo
    expect(
      echo.isEcho('hiện có bảy mươi tư công việc đã hoàn thành', 4200),
    ).toBe(true);
    // Non-matching human reply during tail is NOT suppressed
    expect(
      echo.isEcho('tạo thêm giúp anh một công việc kiểm thử mới', 4200),
    ).toBe(false);
    // After 1500ms tail expires (t=5500ms), identical phrase spoken by human is allowed
    expect(
      echo.isEcho('Dự án hiện có bảy mươi tư công việc đã hoàn thành.', 5500),
    ).toBe(false);
  });

  it('O2.4 & O2.5: enforces single-flight floor control and Smart Barge-In (requester/host/stop-phrase only)', async () => {
    let abortedFirst = false;
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      finishFirst = r;
    });
    const order: string[] = [];

    const coord = new RoomVoiceCoordinator({
      meetingId: '660000000000000000000001',
      hostActorId: HOST_ID,
      onExecuteCommand: async (cmd, signal) => {
        order.push(cmd.actorId);
        if (cmd.actorId === 'aaaaaaaaaaaaaaaaaaaaaaaa') {
          coord.markSpeakingState(true, cmd.actorId);
          signal.addEventListener(
            'abort',
            () => {
              abortedFirst = true;
              finishFirst();
            },
            { once: true },
          );
          await firstDone;
          coord.markSpeakingState(false);
        }
      },
    });

    // User A starts command 1; User B queues command 2 right behind
    const p1 = coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'A',
      text: 'Hây gia vít báo cáo tổng quan dự án',
      samples16k: new Float32Array(8000),
      startedAt: 100,
      endedAt: 900,
    });
    const p2 = coord.handleUtterance({
      participantIdentity: USER_B,
      speakerName: 'B',
      text: 'Hây gia vít xem danh sách handover',
      samples16k: new Float32Array(8000),
      startedAt: 300,
      endedAt: 1100,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaa']);

    // Bystander User C speaking 500ms MUST NOT barge-in!
    coord.handleSpeechOnset(USER_C, 500);
    expect(abortedFirst).toBe(false);

    // Host or Requester speaking >= 400ms MUST trigger Smart Barge-In!
    coord.handleSpeechOnset(USER_HOST, 420);
    expect(abortedFirst).toBe(true);

    await Promise.all([p1, p2]);
    expect(order).toEqual([
      'aaaaaaaaaaaaaaaaaaaaaaaa',
      'bbbbbbbbbbbbbbbbbbbbbbbb',
    ]);
    coord.dispose();
  });

  it('O2.6: AzureCommandRefiner skips cleanly when busy or on 429 cooldown and falls back to Zipformer', async () => {
    let calls = 0;
    const refiner = new AzureCommandRefiner({
      apiKey: 'fake-key',
      region: 'southeastasia',
      timeoutMs: 500,
      cooldownMs: 60_000,
      transport: () => {
        calls++;
        const err = new Error('HTTP 429 Too Many Requests') as Error & {
          statusCode?: number;
        };
        err.statusCode = 429;
        return Promise.reject(err);
      },
    });

    const first = await refiner.refineOrFallback(
      new Float32Array(8000),
      'kiểm tra tiến độ dự án',
      ['JARVIS', 'BE'],
    );
    expect(first.text).toBe('kiểm tra tiến độ dự án');
    expect(first.degraded).toBe(true);
    expect(calls).toBe(1);

    // Second call during 429 cooldown must skip transport in 0ms
    const second = await refiner.refineOrFallback(
      new Float32Array(8000),
      'tạo công việc mới',
      ['JARVIS'],
    );
    expect(second.text).toBe('tạo công việc mới');
    expect(calls).toBe(1);
  });

  it('O4.3: blocks Voice Confirmation Hijacking from non-owner speakers while allowing owner confirmation', async () => {
    const executed: { actorId: string; text: string }[] = [];
    let hijackBlocked = 0;

    const coord = new RoomVoiceCoordinator({
      meetingId: '660000000000000000000001',
      hostActorId: HOST_ID,
      onConfirmHijackBlocked: () => {
        hijackBlocked++;
      },
      onExecuteCommand: (cmd) => {
        executed.push({ actorId: cmd.actorId, text: cmd.text });
        return Promise.resolve();
      },
    });

    coord.registerPendingProposal({
      proposalId: 'prop-999',
      actorId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      summary: 'continuum_transition_task(DONE)',
      expiresAtMs: Date.now() + 60_000,
    });

    // Attacker / other colleague User B says "ừ xác nhận đi" -> MUST BE BLOCKED!
    await coord.handleUtterance({
      participantIdentity: USER_B,
      speakerName: 'B',
      text: 'ừ xác nhận đi',
      samples16k: new Float32Array(4000),
      startedAt: 1000,
      endedAt: 1600,
    });
    expect(hijackBlocked).toBe(1);
    expect(executed).toHaveLength(0);

    // Real owner User A says "ừ xác nhận đi" -> ALLOWED!
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'A',
      text: 'ừ xác nhận đi',
      samples16k: new Float32Array(4000),
      startedAt: 2000,
      endedAt: 2600,
    });
    expect(executed).toHaveLength(1);
    expect(executed[0]).toEqual({
      actorId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      text: 'xác nhận',
    });

    const rolling = new RollingContextBuffer(3, 500);
    rolling.append({
      actorId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      speakerName: 'A',
      timestampIso: '2026-12-03T08:00:00Z',
      text: 'câu 1',
    });
    expect(rolling.snapshot()).toHaveLength(1);
    coord.dispose();
  });

  it('PR #167 P1: spoken cancel consumes pending proposal immediately and spoken confirm never triggers PRIVATE drafts', async () => {
    const executed: Array<{
      actorId: string;
      text: string;
      proposalId?: string;
    }> = [];
    const coord = new RoomVoiceCoordinator({
      meetingId: '660000000000000000000001',
      hostActorId: HOST_ID,
      onExecuteCommand: (cmd) => {
        executed.push({
          actorId: cmd.actorId,
          text: cmd.text,
          proposalId: cmd.pendingProposal?.proposalId,
        });
        return Promise.resolve();
      },
    });

    // 1. PRIVATE proposal must NEVER be confirmed by spoken room speech!
    coord.registerPendingProposal({
      proposalId: 'prop-priv-1',
      actorId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      scope: 'PRIVATE',
      summary: 'Private note',
      expiresAtMs: Date.now() + 60_000,
    });
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'A',
      text: 'xác nhận đi',
      samples16k: new Float32Array(4000),
      startedAt: 1000,
      endedAt: 1500,
    });
    expect(executed).toHaveLength(0);
    expect(coord.getPendingProposalById('prop-priv-1')).not.toBeNull();

    // 2. Spoken cancel on ROOM proposal consumes it immediately so a later spoken "xác nhận" does nothing!
    coord.registerPendingProposal({
      proposalId: 'prop-room-1',
      actorId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      scope: 'ROOM',
      summary: 'Room task',
      expiresAtMs: Date.now() + 60_000,
    });
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'A',
      text: 'hủy bỏ đi',
      samples16k: new Float32Array(4000),
      startedAt: 2000,
      endedAt: 2500,
    });
    expect(executed).toEqual([
      {
        actorId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        text: 'hủy',
        proposalId: 'prop-room-1',
      },
    ]);
    expect(coord.getPendingProposal()).toBeNull();

    // Subsequent spoken "xác nhận" from same owner must NOT execute the cancelled proposal!
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'A',
      text: 'xác nhận đi',
      samples16k: new Float32Array(4000),
      startedAt: 3000,
      endedAt: 3500,
    });
    expect(executed).toHaveLength(1);
    coord.dispose();
  });

  it('Human Turn-Taking: supports 1-on-1 natural speech without Hey Javis, 40s follow-up window in group rooms, mid-sentence mention, and closes follow-up when addressing another colleague', async () => {
    const dispatched: Array<{ actorId: string; text: string }> = [];
    const coord = new RoomVoiceCoordinator({
      meetingId: '660000000000000000000002',
      hostActorId: HOST_ID,
      followUpWindowMs: 40_000,
      onExecuteCommand: (cmd) => {
        dispatched.push({ actorId: cmd.actorId, text: cmd.text });
        return Promise.resolve();
      },
    });

    // 1. Solo 1-on-1 mode (1 human in room): speaks naturally WITHOUT "Hey Javis"
    coord.setHumanParticipantCount(1);
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Nguyễn An',
      text: 'Kiểm tra giúp mình tiến độ sprint hiện tại',
      samples16k: new Float32Array(8000),
      startedAt: 1000,
      endedAt: 2200,
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].text).toContain('tiến độ sprint');

    // Pure 1-word filler "ừ" in 1-on-1 mode is ignored politely
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Nguyễn An',
      text: 'ừ',
      samples16k: new Float32Array(2000),
      startedAt: 2500,
      endedAt: 2800,
    });
    expect(dispatched).toHaveLength(1);

    // 2. Second human joins room (group mode = 2 humans)
    coord.setHumanParticipantCount(2);
    // Register colleague Trần Minh in roster via passive speech (ignored because Minh wasn't in follow-up window)
    await coord.handleUtterance({
      participantIdentity: USER_B,
      speakerName: 'Trần Minh',
      text: 'Mình vừa vào phòng họp mọi người nhé',
      samples16k: new Float32Array(6000),
      startedAt: 3000,
      endedAt: 4000,
    });
    expect(dispatched).toHaveLength(1);

    // User A is STILL inside their 40s Active Follow-Up Window -> asks follow-up WITHOUT "Hey Javis"!
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Nguyễn An',
      text: 'Thế còn công việc nào đang bị trễ hạn không',
      samples16k: new Float32Array(8000),
      startedAt: 4500,
      endedAt: 5800,
    });
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1].text).toContain('trễ hạn');

    // User A now addresses colleague Minh by name -> closes follow-up window immediately (does NOT trigger Javis!)
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Nguyễn An',
      text: 'Minh ơi ông xem lại phần API thanh toán nhé',
      samples16k: new Float32Array(8000),
      startedAt: 6200,
      endedAt: 7500,
    });
    expect(dispatched).toHaveLength(2);

    // Subsequent unaddressed sentence from User A after switching to Minh stays passive
    await coord.handleUtterance({
      participantIdentity: USER_A,
      speakerName: 'Nguyễn An',
      text: 'Chiều nay mình deploy bản staging luôn',
      samples16k: new Float32Array(8000),
      startedAt: 8000,
      endedAt: 9200,
    });
    expect(dispatched).toHaveLength(2);

    // 3. Mid-sentence natural mention in group room triggers cleanly
    expect(
      detectWakeWordCommand(
        'Cho anh hỏi xíu Javis ơi sprint này ai đang giữ nhiều việc nhất',
      ).matched,
    ).toBe(true);

    coord.dispose();
  });
});
