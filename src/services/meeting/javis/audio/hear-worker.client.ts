import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { BoundedSpeakerFrameQueue } from './audio-dsp';
import type { HearWorkerInbound, HearWorkerOutbound } from './hear-worker';

export interface HearWorkerUtteranceEvent {
  sessionId: string;
  participantIdentity: string;
  text: string;
  samples16k: Float32Array;
  startedAt: number;
  endedAt: number;
  priority: boolean;
  decodeMs: number;
  queueWaitMs: number;
  overlappedWith?: string[];
  sttConfidence?: number;
  sttProvider?: string;
  sttDegraded?: boolean;
}

export interface HearWorkerOnsetEvent {
  sessionId: string;
  participantIdentity: string;
  continuousSpeechMs: number;
}

export class HearWorkerClient {
  private readonly speakerQueues = new Map<string, BoundedSpeakerFrameQueue>();
  private readonly utteranceListeners = new Set<
    (ev: HearWorkerUtteranceEvent) => void
  >();
  private readonly onsetListeners = new Set<
    (ev: HearWorkerOnsetEvent) => void
  >();
  private readonly pendingStats = new Map<
    number,
    (val: Extract<HearWorkerOutbound, { type: 'stats_res' }>) => void
  >();
  private nextReqId = 1;
  private totalDroppedFrames = 0;
  private closed = false;

  private constructor(private readonly worker: Worker) {
    this.worker.on('message', (msg: HearWorkerOutbound) => {
      if (msg.type === 'utterance') {
        for (const fn of this.utteranceListeners) fn(msg);
      } else if (msg.type === 'speech_onset') {
        for (const fn of this.onsetListeners) fn(msg);
      } else if (msg.type === 'stats_res') {
        const resolve = this.pendingStats.get(msg.id);
        if (resolve) {
          this.pendingStats.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  static async start(modelsDir: string): Promise<HearWorkerClient> {
    const workerScript = path.resolve(__dirname, 'hear-worker.js');
    const worker = new Worker(workerScript, {
      workerData: { modelsDir },
    });
    await new Promise<void>((resolve, reject) => {
      const onMsg = (msg: HearWorkerOutbound) => {
        if (msg.type === 'ready') {
          cleanup();
          resolve();
        } else if (msg.type === 'error') {
          cleanup();
          reject(new Error(`HearWorker failed to start: ${msg.message}`));
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        worker.off('message', onMsg);
        worker.off('error', onErr);
      };
      worker.on('message', onMsg);
      worker.on('error', onErr);
    });
    return new HearWorkerClient(worker);
  }

  onUtterance(fn: (ev: HearWorkerUtteranceEvent) => void): () => void {
    this.utteranceListeners.add(fn);
    return () => this.utteranceListeners.delete(fn);
  }

  onSpeechOnset(fn: (ev: HearWorkerOnsetEvent) => void): () => void {
    this.onsetListeners.add(fn);
    return () => this.onsetListeners.delete(fn);
  }

  push20msFrame(
    sessionId: string,
    participantIdentity: string,
    pcm960: Int16Array,
    receivedAtMs: number,
  ): void {
    if (this.closed) return;
    const key = `${sessionId}:${participantIdentity}`;
    let q = this.speakerQueues.get(key);
    if (!q) {
      q = new BoundedSpeakerFrameQueue(6);
      this.speakerQueues.set(key, q);
    }
    const prevDropped = q.droppedFrames;
    const readyBatch = q.push20msFrame(pcm960);
    if (q.droppedFrames > prevDropped) {
      this.totalDroppedFrames += q.droppedFrames - prevDropped;
    }
    if (!readyBatch) return;
    const batch = q.shiftBatch();
    if (!batch) return;
    const copy = new Int16Array(batch);
    this.worker.postMessage(
      {
        type: 'audio_batch',
        sessionId,
        participantIdentity,
        pcm48k: copy,
        receivedAtMs,
      } satisfies HearWorkerInbound,
      [copy.buffer],
    );
  }

  setSpeakerAwake(
    sessionId: string,
    participantIdentity: string,
    awake: boolean,
  ): void {
    if (this.closed) return;
    this.worker.postMessage({
      type: 'set_awake',
      sessionId,
      participantIdentity,
      awake,
    } satisfies HearWorkerInbound);
  }

  setSessionLexicon(
    sessionId: string,
    lexicon: { prompt?: string; keyterms?: string[] },
  ): void {
    if (this.closed) return;
    this.worker.postMessage({
      type: 'set_lexicon',
      sessionId,
      prompt: lexicon.prompt,
      keyterms: lexicon.keyterms,
    } satisfies HearWorkerInbound);
  }

  removeSpeaker(sessionId: string, participantIdentity: string): void {
    const key = `${sessionId}:${participantIdentity}`;
    this.speakerQueues.get(key)?.clear();
    this.speakerQueues.delete(key);
    if (!this.closed) {
      this.worker.postMessage({
        type: 'remove_speaker',
        sessionId,
        participantIdentity,
      } satisfies HearWorkerInbound);
    }
  }

  removeSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const [key, q] of this.speakerQueues.entries()) {
      if (key.startsWith(prefix)) {
        q.clear();
        this.speakerQueues.delete(key);
      }
    }
    if (!this.closed) {
      this.worker.postMessage({
        type: 'remove_session',
        sessionId,
      } satisfies HearWorkerInbound);
    }
  }

  get droppedAudioFrames(): number {
    return this.totalDroppedFrames;
  }

  async getStats(): Promise<{
    droppedAudioFrames: number;
    workerRssMb: number;
    workerHeapMb: number;
    engine: Extract<HearWorkerOutbound, { type: 'stats_res' }>['stats'];
  }> {
    const id = this.nextReqId++;
    const res = await new Promise<
      Extract<HearWorkerOutbound, { type: 'stats_res' }>
    >((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStats.delete(id);
        reject(new Error('HearWorker stats timed out'));
      }, 3_000);
      this.pendingStats.set(id, (val) => {
        clearTimeout(timer);
        resolve(val);
      });
      this.worker.postMessage({
        type: 'stats_req',
        id,
      } satisfies HearWorkerInbound);
    });
    return {
      droppedAudioFrames: this.totalDroppedFrames,
      workerRssMb: res.rssMb,
      workerHeapMb: res.heapUsedMb,
      engine: res.stats,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.speakerQueues.clear();
    this.worker.postMessage({ type: 'shutdown' } satisfies HearWorkerInbound);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void this.worker.terminate().finally(() => resolve());
      }, 2_000);
      this.worker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
