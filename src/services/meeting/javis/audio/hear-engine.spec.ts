import fs from 'node:fs';
import path from 'node:path';
import { HearEngine, type RecognizedUtterance } from './hear-engine';

describe('Phase V1 HearEngine & Observation Gates (O1.4 - O1.6 + Live Zipformer)', () => {
  it('O1.4 & O1.6: allocates zero VAD contexts for 48 silent speakers and cleans up on speaker/session removal', () => {
    let vadCreated = 0;
    const engine = new HearEngine({
      createVad: () => {
        vadCreated++;
        return {
          acceptWaveform: () => undefined,
          isDetected: () => false,
          reset: () => undefined,
        };
      },
      decodeSamples: () => Promise.resolve('xin chào'),
    });

    const quietFrame = new Int16Array(1920).fill(5); // ~ -76 dBFS (< -50 dBFS gate)
    for (let s = 0; s < 48; s++) {
      engine.ingest40msBatch(
        'meet-1',
        `user:${s.toString(16).padStart(24, '0')}`,
        quietFrame,
        1000,
      );
    }
    expect(vadCreated).toBe(0);
    expect(engine.stats().activeVadSpeakers).toBe(0);

    // 2 active speakers cross -50 dBFS
    const loudFrame = new Int16Array(1920);
    for (let i = 0; i < loudFrame.length; i++) {
      loudFrame[i] = Math.round(Math.sin(i * 0.2) * 8000);
    }
    engine.ingest40msBatch(
      'meet-1',
      'user:aaaaaaaaaaaaaaaaaaaaaaaa',
      loudFrame,
      1040,
    );
    engine.ingest40msBatch(
      'meet-1',
      'user:bbbbbbbbbbbbbbbbbbbbbbbb',
      loudFrame,
      1040,
    );
    expect(vadCreated).toBe(2);
    expect(engine.stats().activeVadSpeakers).toBe(2);

    engine.removeSpeaker('meet-1', 'user:aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(engine.stats().activeVadSpeakers).toBe(1);

    engine.removeSession('meet-1');
    expect(engine.stats().activeVadSpeakers).toBe(0);
  });

  it('O1.5: prioritizes awake-speaker utterances ahead of passive backlog at concurrency=1', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callIdx = 0;

    const engine = new HearEngine({
      createVad: () => ({
        acceptWaveform: () => undefined,
        isDetected: () => true,
        reset: () => undefined,
      }),
      decodeSamples: async (_samples, meta) => {
        callIdx++;
        if (callIdx === 1) await firstGate;
        order.push(`${meta.participantIdentity}:${meta.priority ? 'P' : 'N'}`);
        return `text-${callIdx}`;
      },
      maxPassiveQueue: 3,
    });

    const emitted: RecognizedUtterance[] = [];
    engine.onUtterance((u) => emitted.push(u));

    const seg = new Float32Array(8000).fill(0.1);
    // 1st starts immediately (in-flight)
    const p1 = engine.enqueueSegment({
      sessionId: 'm1',
      participantIdentity: 'user:111111111111111111111111',
      samples16k: seg,
      startedAt: 100,
      endedAt: 600,
      priority: false,
    });
    // Queue 2 passive items + 1 awake priority item while 1st is in-flight
    const p2 = engine.enqueueSegment({
      sessionId: 'm1',
      participantIdentity: 'user:222222222222222222222222',
      samples16k: seg,
      startedAt: 200,
      endedAt: 700,
      priority: false,
    });
    const p3 = engine.enqueueSegment({
      sessionId: 'm1',
      participantIdentity: 'user:333333333333333333333333',
      samples16k: seg,
      startedAt: 250,
      endedAt: 750,
      priority: false,
    });
    const pAwake = engine.enqueueSegment({
      sessionId: 'm1',
      participantIdentity: 'user:999999999999999999999999',
      samples16k: seg,
      startedAt: 300,
      endedAt: 800,
      priority: true,
    });

    releaseFirst();
    await Promise.all([p1, p2, p3, pAwake]);

    expect(order[0]).toBe('user:111111111111111111111111:N');
    expect(order[1]).toBe('user:999999999999999999999999:P');
    expect(emitted).toHaveLength(4);
  });

  it('Live end-to-end: streams 48kHz Int16 speech frames through DSP + Silero VAD + Zipformer-vi-30M-int8', async () => {
    const modelsRoot = path.resolve(process.cwd(), '.data/javis-models');
    const wavPath = path.join(
      modelsRoot,
      'sherpa-onnx-zipformer-vi-30M-int8-2026-02-09',
      'test_wavs',
      '1.wav',
    );
    if (!fs.existsSync(wavPath)) {
      return;
    }
    const engine = await HearEngine.createWithSherpaModels(modelsRoot);
    const utterances: RecognizedUtterance[] = [];
    engine.onUtterance((u) => utterances.push(u));

    // Read 16kHz test wav, upsample 3x -> 48kHz Int16 to simulate real LiveKit 48kHz mono PCM, plus 900ms trailing silence
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sherpa = require('sherpa-onnx-node') as {
      readWave: (p: string) => { samples: Float32Array; sampleRate: number };
    };
    const wav16 = sherpa.readWave(wavPath);
    const up48 = new Int16Array(wav16.samples.length * 3 + 48_000);
    for (let i = 0; i < wav16.samples.length; i++) {
      const s = Math.max(
        -32768,
        Math.min(32767, Math.round(wav16.samples[i] * 32767)),
      );
      up48[i * 3] = s;
      up48[i * 3 + 1] = s;
      up48[i * 3 + 2] = s;
    }

    let nowMs = 1_000;
    for (let offset = 0; offset + 1920 <= up48.length; offset += 1920) {
      engine.ingest40msBatch(
        'meet-live',
        'user:6ad6bc44a331093723e438fd',
        up48.subarray(offset, offset + 1920),
        nowMs,
      );
      nowMs += 40;
    }
    await engine.drain();

    expect(utterances.length).toBeGreaterThanOrEqual(1);
    expect(utterances[0].text.toUpperCase()).toContain('KHỐNG CHẾ');
    engine.removeSession('meet-live');
  }, 30_000);
});
