import { createRequire } from 'node:module';
import path from 'node:path';
import {
  computeRmsDbfs,
  Decimator48kTo16k,
  PreRollFloatRingBuffer,
} from './audio-dsp';
import {
  createSttPortFromEnv,
  type MeetingSttPort,
  type ResolvedSttProvider,
  type SttTranscriptionResult,
} from './stt.port';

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
  overlappedWith?: string[];
  sttConfidence?: number;
  sttProvider?: ResolvedSttProvider;
  sttDegraded?: boolean;
}

export interface SessionLexicon {
  prompt?: string;
  keyterms?: string[];
}

export interface HearEngineOptions {
  createVad: () => VadAdapter;
  decodeSamples: (
    samples16k: Float32Array,
    meta: DecodeSegmentMeta,
  ) => Promise<string | SttTranscriptionResult>;
  sttPort?: MeetingSttPort;
  preRollSamples?: number;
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
  overlappedWith: string[];
  enqueuedAt: number;
  resolve: () => void;
}

interface SpeakerState {
  readonly sessionId: string;
  readonly participantIdentity: string;
  readonly decimator: Decimator48kTo16k;
  readonly preRoll: PreRollFloatRingBuffer;
  readonly pending16k: number[];
  vad?: VadAdapter;
  wasDetected: boolean;
  pendingPreRoll: Float32Array | null;
  quietMs: number;
  continuousSpeechMs: number;
  awakePriority: boolean;
  lastReceivedAt: number;
}

interface RecentSpeechSpan {
  participantIdentity: string;
  startedAt: number;
  endedAt: number;
}

const VAD_WINDOW_SAMPLES = 512; // 32ms @ 16kHz
const DEFAULT_PREROLL_SAMPLES = 5_120; // 320ms @ 16kHz (preserves opening "Hey..." / "Javis..." syllable)

export class HearEngine {
  private readonly speakers = new Map<string, SpeakerState>();
  private readonly sessionLexicons = new Map<string, SessionLexicon>();
  private readonly recentSpansBySession = new Map<string, RecentSpeechSpan[]>();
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
  private readonly preRollSamples: number;

  constructor(private readonly options: HearEngineOptions) {
    this.rmsGateDbfs = options.rmsGateDbfs ?? -50;
    this.quietHoldMs = options.quietHoldMs ?? 480;
    this.maxPassiveQueue = options.maxPassiveQueue ?? 8;
    this.preRollSamples = Math.max(
      0,
      options.preRollSamples ?? DEFAULT_PREROLL_SAMPLES,
    );
  }

  static async createWithSherpaModels(
    modelsRoot: string,
    extra?: Partial<
      Pick<
        HearEngineOptions,
        | 'rmsGateDbfs'
        | 'quietHoldMs'
        | 'maxPassiveQueue'
        | 'onSpeechOnset'
        | 'sttPort'
        | 'preRollSamples'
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

    const sherpaAdapter: MeetingSttPort = {
      transcribe: async ({ samples16k }) => {
        const stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate: 16_000, samples: samples16k });
        const result = await recognizer.decodeAsync(stream);
        return {
          text: (result.text ?? '').trim(),
          provider: 'sherpa',
          degraded: false,
        };
      },
    };
    const sttPort = extra?.sttPort ?? createSttPortFromEnv(sherpaAdapter);

    return new HearEngine({
      ...extra,
      sttPort,
      createVad: () => {
        const vad = new sherpa.Vad(
          {
            sileroVad: {
              model: vadModelPath,
              threshold: 0.5,
              minSilenceDuration: 0.75, // Avoid chopping natural mid-sentence pauses before Attention Brain Semantic EOT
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
      decodeSamples: async (samples16k: Float32Array) =>
        sherpaAdapter.transcribe({ samples16k }),
    });
  }

  setSessionLexicon(sessionId: string, lexicon: SessionLexicon): void {
    this.sessionLexicons.set(sessionId, {
      prompt: lexicon.prompt,
      keyterms: lexicon.keyterms ? [...lexicon.keyterms] : undefined,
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
        preRoll: new PreRollFloatRingBuffer(
          Math.max(1, this.preRollSamples || 1),
        ),
        pending16k: [],
        wasDetected: false,
        pendingPreRoll: null,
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
      const preSnapshot =
        !state.wasDetected && this.preRollSamples > 0
          ? state.preRoll.snapshot()
          : null;
      state.vad.acceptWaveform(window);
      const detected = state.vad.isDetected();
      if (detected) {
        if (!state.wasDetected && preSnapshot && preSnapshot.length > 0) {
          state.pendingPreRoll = preSnapshot;
          state.preRoll.clear();
        }
        state.continuousSpeechMs += 32;
        this.options.onSpeechOnset?.(
          sessionId,
          participantIdentity,
          state.continuousSpeechMs,
        );
      } else {
        state.continuousSpeechMs = 0;
        if (this.preRollSamples > 0) {
          state.preRoll.push(window);
        }
      }
      state.wasDetected = detected;

      const segments = state.vad.drainSegments?.() ?? [];
      for (const seg of segments) {
        if (seg.samples.length < 4_480) {
          // < 280ms -> cough / keyboard click
          state.pendingPreRoll = null;
          continue;
        }
        let samples16k = seg.samples;
        if (state.pendingPreRoll && state.pendingPreRoll.length > 0) {
          const merged = new Float32Array(
            state.pendingPreRoll.length + seg.samples.length,
          );
          merged.set(state.pendingPreRoll, 0);
          merged.set(seg.samples, state.pendingPreRoll.length);
          samples16k = merged;
          state.pendingPreRoll = null;
        }
        const durMs = Math.round((samples16k.length / 16_000) * 1000);
        void this.enqueueSegment({
          sessionId,
          participantIdentity,
          samples16k,
          startedAt: Math.max(0, receivedAtMs - durMs),
          endedAt: receivedAtMs,
          priority: state.awakePriority,
        });
      }
    }
  }

  private recordSpanAndFindOverlaps(
    sessionId: string,
    participantIdentity: string,
    startedAt: number,
    endedAt: number,
  ): string[] {
    let spans = this.recentSpansBySession.get(sessionId);
    if (!spans) {
      spans = [];
      this.recentSpansBySession.set(sessionId, spans);
    }
    const cutoff = Math.max(0, endedAt - 30_000);
    while (spans.length > 0 && spans[0].endedAt < cutoff) {
      spans.shift();
    }
    const overlapped = new Set<string>();
    for (const s of spans) {
      if (s.participantIdentity === participantIdentity) continue;
      // Overlap if intervals intersect by at least 120ms (cross-talk)
      const overlapStart = Math.max(startedAt, s.startedAt);
      const overlapEnd = Math.min(endedAt, s.endedAt);
      if (overlapEnd - overlapStart >= 120) {
        overlapped.add(s.participantIdentity);
      }
    }
    spans.push({ participantIdentity, startedAt, endedAt });
    if (spans.length > 64) spans.shift();
    return [...overlapped];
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
      const overlappedWith = this.recordSpanAndFindOverlaps(
        input.sessionId,
        input.participantIdentity,
        input.startedAt,
        input.endedAt,
      );
      const item: QueuedSegment = {
        ...input,
        overlappedWith,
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
        st.preRoll.clear();
        st.pending16k.length = 0;
        this.speakers.delete(key);
      }
    }
    this.sessionLexicons.delete(sessionId);
    this.recentSpansBySession.delete(sessionId);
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
    const lexicon = this.sessionLexicons.get(next.sessionId);
    const decodePromise: Promise<string | SttTranscriptionResult> = this.options
      .sttPort
      ? this.options.sttPort.transcribe({
          samples16k: next.samples16k,
          prompt: lexicon?.prompt,
          keyterms: lexicon?.keyterms,
          language: 'vi',
        })
      : this.options.decodeSamples(next.samples16k, {
          sessionId: next.sessionId,
          participantIdentity: next.participantIdentity,
          startedAt: next.startedAt,
          endedAt: next.endedAt,
          priority: next.priority,
        });

    decodePromise
      .then((raw) => {
        const decodeMs = Math.round(performance.now() - t0);
        this.lastDecodeMs = decodeMs;
        this.decodeCount++;
        const isObj = typeof raw === 'object' && raw !== null;
        const text = (typeof raw === 'string' ? raw : raw.text).trim();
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
            ...(next.overlappedWith.length > 0
              ? { overlappedWith: next.overlappedWith }
              : {}),
            ...(isObj && raw.confidence !== undefined
              ? { sttConfidence: raw.confidence }
              : {}),
            ...(isObj
              ? { sttProvider: raw.provider, sttDegraded: raw.degraded }
              : {}),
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
