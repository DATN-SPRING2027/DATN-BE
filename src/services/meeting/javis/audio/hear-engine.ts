import { createRequire } from 'node:module';
import path from 'node:path';
import { computeRmsDbfs, Decimator48kTo16k } from './audio-dsp';

const nodeRequire = createRequire(__filename);

export interface VadExtractedSegment {
  samples: Float32Array;
  startSample: number;
}

export interface VadAdapter {
  acceptWaveform(samples512: Float32Array): void;
  isDetected(): boolean;
  drainSegments?(): VadExtractedSegment[];
  flush?(): void;
  reset(): void;
}

export interface DecodeSegmentMeta {
  sessionId: string;
  participantIdentity: string;
  startedAt: number;
  endedAt: number;
  priority: boolean;
}

export interface RecognizedUtterance extends DecodeSegmentMeta {
  text: string;
  samples16k: Float32Array;
  decodeMs: number;
  queueWaitMs: number;
}

export interface HearEngineOptions {
  createVad: () => VadAdapter;
  decodeSamples: (
    samples16k: Float32Array,
    meta: DecodeSegmentMeta,
  ) => Promise<string>;
  rmsGateDbfs?: number;
  quietHoldMs?: number;
  maxPassiveQueue?: number;
  onSpeechOnset?: (
    sessionId: string,
    participantIdentity: string,
    continuousSpeechMs: number,
  ) => void;
}

interface QueuedSegment extends DecodeSegmentMeta {
  samples16k: Float32Array;
  enqueuedAt: number;
  resolve: () => void;
}

interface SpeakerState {
  readonly sessionId: string;
  readonly participantIdentity: string;
  readonly decimator: Decimator48kTo16k;
  readonly pending16k: number[];
  vad?: VadAdapter;
  quietMs: number;
  continuousSpeechMs: number;
  awakePriority: boolean;
  lastReceivedAt: number;
}

const VAD_WINDOW_SAMPLES = 512; // 32ms @ 16kHz

export class HearEngine {
  private readonly speakers = new Map<string, SpeakerState>();
  private readonly priorityQueue: QueuedSegment[] = [];
  private readonly passiveQueue: QueuedSegment[] = [];
  private readonly listeners = new Set<(u: RecognizedUtterance) => void>();
  private decoding = false;
  private decodeCount = 0;
  private droppedUtterances = 0;
  private lastDecodeMs = 0;
  private lastQueueWaitMs = 0;
  private readonly rmsGateDbfs: number;
  private readonly quietHoldMs: number;
  private readonly maxPassiveQueue: number;

  constructor(private readonly options: HearEngineOptions) {
    this.rmsGateDbfs = options.rmsGateDbfs ?? -50;
    this.quietHoldMs = options.quietHoldMs ?? 480;
    this.maxPassiveQueue = options.maxPassiveQueue ?? 8;
  }

  static async createWithSherpaModels(
    modelsRoot: string,
    extra?: Partial<
      Pick<
        HearEngineOptions,
        'rmsGateDbfs' | 'quietHoldMs' | 'maxPassiveQueue' | 'onSpeechOnset'
      >
    >,
  ): Promise<HearEngine> {
    // sherpa-onnx-node is a native CommonJS addon; require() avoids VM dynamic-import flags in Jest & CJS runtime.

    const sherpa = nodeRequire(
      'sherpa-onnx-node',
    ) as typeof import('sherpa-onnx-node');
    const vadModelPath = path.join(modelsRoot, 'silero_vad.onnx');
    const zipDir = path.join(
      modelsRoot,
      'sherpa-onnx-zipformer-vi-30M-int8-2026-02-09',
    );
    const recognizer = await sherpa.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: 16_000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: path.join(zipDir, 'encoder.int8.onnx'),
          decoder: path.join(zipDir, 'decoder.onnx'),
          joiner: path.join(zipDir, 'joiner.int8.onnx'),
        },
        tokens: path.join(zipDir, 'tokens.txt'),
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
    });

    return new HearEngine({
      ...extra,
      createVad: () => {
        const vad = new sherpa.Vad(
          {
            sileroVad: {
              model: vadModelPath,
              threshold: 0.5,
              minSilenceDuration: 0.6,
              minSpeechDuration: 0.28,
              windowSize: VAD_WINDOW_SAMPLES,
              maxSpeechDuration: 15,
            },
            sampleRate: 16_000,
            numThreads: 1,
            provider: 'cpu',
          },
          30,
        );
        return {
          acceptWaveform: (s: Float32Array) => vad.acceptWaveform(s),
          isDetected: () => vad.isDetected(),
          drainSegments: () => {
            const out: VadExtractedSegment[] = [];
            while (!vad.isEmpty()) {
              const seg = vad.front(false);
              vad.pop();
              out.push({ samples: seg.samples, startSample: seg.start });
            }
            return out;
          },
          flush: () => vad.flush(),
          reset: () => {
            vad.clear();
            vad.reset();
          },
        };
      },
      decodeSamples: async (samples16k: Float32Array) => {
        const stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate: 16_000, samples: samples16k });
        const result = await recognizer.decodeAsync(stream);
        return (result.text ?? '').trim();
      },
    });
  }

  onUtterance(listener: (u: RecognizedUtterance) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setSpeakerAwake(
    sessionId: string,
    participantIdentity: string,
    awake: boolean,
  ): void {
    const st = this.speakers.get(`${sessionId}:${participantIdentity}`);
    if (st) st.awakePriority = awake;
  }

  ingest40msBatch(
    sessionId: string,
    participantIdentity: string,
    pcm48k: Int16Array,
    receivedAtMs: number,
  ): void {
    const key = `${sessionId}:${participantIdentity}`;
    let state = this.speakers.get(key);
    const db = computeRmsDbfs(pcm48k);
    const batchDurationMs = Math.round((pcm48k.length / 48_000) * 1000);

    // Fast path: muted/quiet speaker that has never activated VAD consumes 0 DSP/ONNX
    if (!state && db < this.rmsGateDbfs) {
      return;
    }

    if (!state) {
      state = {
        sessionId,
        participantIdentity,
        decimator: new Decimator48kTo16k(),
        pending16k: [],
        quietMs: 0,
        continuousSpeechMs: 0,
        awakePriority: false,
        lastReceivedAt: receivedAtMs,
      };
      this.speakers.set(key, state);
    }
    state.lastReceivedAt = receivedAtMs;

    if (db < this.rmsGateDbfs) {
      state.quietMs += batchDurationMs;
      // If already quiet > quietHoldMs and VAD is not mid-speech, skip FIR + ONNX completely
      if (state.quietMs > this.quietHoldMs && !state.vad?.isDetected()) {
        return;
      }
    } else {
      state.quietMs = 0;
    }

    if (!state.vad) {
      state.vad = this.options.createVad();
    }

    const downsampled = state.decimator.process(pcm48k);
    for (let i = 0; i < downsampled.length; i++) {
      state.pending16k.push(downsampled[i]);
    }

    while (state.pending16k.length >= VAD_WINDOW_SAMPLES) {
      const window = new Float32Array(
        state.pending16k.splice(0, VAD_WINDOW_SAMPLES),
      );
      state.vad.acceptWaveform(window);
      if (state.vad.isDetected()) {
        state.continuousSpeechMs += 32;
        this.options.onSpeechOnset?.(
          sessionId,
          participantIdentity,
          state.continuousSpeechMs,
        );
      } else {
        state.continuousSpeechMs = 0;
      }

      const segments = state.vad.drainSegments?.() ?? [];
      for (const seg of segments) {
        if (seg.samples.length < 4_480) {
          // < 280ms -> cough / keyboard click
          continue;
        }
        const durMs = Math.round((seg.samples.length / 16_000) * 1000);
        void this.enqueueSegment({
          sessionId,
          participantIdentity,
          samples16k: seg.samples,
          startedAt: Math.max(0, receivedAtMs - durMs),
          endedAt: receivedAtMs,
          priority: state.awakePriority,
        });
      }
    }
  }

  enqueueSegment(input: {
    sessionId: string;
    participantIdentity: string;
    samples16k: Float32Array;
    startedAt: number;
    endedAt: number;
    priority: boolean;
  }): Promise<void> {
    return new Promise<void>((resolve) => {
      const item: QueuedSegment = {
        ...input,
        enqueuedAt: performance.now(),
        resolve,
      };
      if (input.priority) {
        this.priorityQueue.push(item);
      } else {
        if (this.passiveQueue.length >= this.maxPassiveQueue) {
          const evicted = this.passiveQueue.shift();
          evicted?.resolve();
          this.droppedUtterances++;
        }
        this.passiveQueue.push(item);
      }
      this.pumpQueue();
    });
  }

  async drain(): Promise<void> {
    for (const st of this.speakers.values()) {
      if (st.vad) {
        st.vad.flush?.();
        const segments = st.vad.drainSegments?.() ?? [];
        for (const seg of segments) {
          if (seg.samples.length >= 4_480) {
            const durMs = Math.round((seg.samples.length / 16_000) * 1000);
            void this.enqueueSegment({
              sessionId: st.sessionId,
              participantIdentity: st.participantIdentity,
              samples16k: seg.samples,
              startedAt: Math.max(0, st.lastReceivedAt - durMs),
              endedAt: st.lastReceivedAt,
              priority: st.awakePriority,
            });
          }
        }
      }
    }
    while (
      this.decoding ||
      this.priorityQueue.length > 0 ||
      this.passiveQueue.length > 0
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  removeSpeaker(sessionId: string, participantIdentity: string): void {
    const key = `${sessionId}:${participantIdentity}`;
    const st = this.speakers.get(key);
    if (st) {
      st.vad?.reset();
      st.decimator.reset();
      st.pending16k.length = 0;
      this.speakers.delete(key);
    }
  }

  removeSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const [key, st] of this.speakers.entries()) {
      if (key.startsWith(prefix)) {
        st.vad?.reset();
        st.decimator.reset();
        st.pending16k.length = 0;
        this.speakers.delete(key);
      }
    }
  }

  stats() {
    let activeVadSpeakers = 0;
    for (const st of this.speakers.values()) {
      if (st.vad) activeVadSpeakers++;
    }
    return {
      trackedSpeakers: this.speakers.size,
      activeVadSpeakers,
      priorityQueued: this.priorityQueue.length,
      passiveQueued: this.passiveQueue.length,
      decodeCount: this.decodeCount,
      droppedUtterances: this.droppedUtterances,
      lastDecodeMs: this.lastDecodeMs,
      lastQueueWaitMs: this.lastQueueWaitMs,
    };
  }

  private pumpQueue(): void {
    if (this.decoding) return;
    const next = this.priorityQueue.shift() ?? this.passiveQueue.shift();
    if (!next) return;
    this.decoding = true;
    const queueWaitMs = Math.round(performance.now() - next.enqueuedAt);
    this.lastQueueWaitMs = queueWaitMs;

    const t0 = performance.now();
    this.options
      .decodeSamples(next.samples16k, {
        sessionId: next.sessionId,
        participantIdentity: next.participantIdentity,
        startedAt: next.startedAt,
        endedAt: next.endedAt,
        priority: next.priority,
      })
      .then((rawText) => {
        const decodeMs = Math.round(performance.now() - t0);
        this.lastDecodeMs = decodeMs;
        this.decodeCount++;
        const text = rawText.trim();
        if (text) {
          const utterance: RecognizedUtterance = {
            sessionId: next.sessionId,
            participantIdentity: next.participantIdentity,
            startedAt: next.startedAt,
            endedAt: next.endedAt,
            priority: next.priority,
            text,
            samples16k: next.samples16k,
            decodeMs,
            queueWaitMs,
          };
          for (const listener of this.listeners) {
            listener(utterance);
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.decoding = false;
        next.resolve();
        this.pumpQueue();
      });
  }
}
