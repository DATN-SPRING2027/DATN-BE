import { parentPort, workerData } from 'node:worker_threads';
import { HearEngine } from './hear-engine';

export type HearWorkerInbound =
  | {
      type: 'audio_batch';
      sessionId: string;
      participantIdentity: string;
      pcm48k: Int16Array;
      receivedAtMs: number;
    }
  | {
      type: 'set_awake';
      sessionId: string;
      participantIdentity: string;
      awake: boolean;
    }
  | {
      type: 'set_lexicon';
      sessionId: string;
      prompt?: string;
      keyterms?: string[];
    }
  | { type: 'remove_speaker'; sessionId: string; participantIdentity: string }
  | { type: 'remove_session'; sessionId: string }
  | { type: 'stats_req'; id: number }
  | { type: 'shutdown' };

export type HearWorkerOutbound =
  | { type: 'ready' }
  | {
      type: 'speech_onset';
      sessionId: string;
      participantIdentity: string;
      continuousSpeechMs: number;
    }
  | {
      type: 'utterance';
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
  | {
      type: 'stats_res';
      id: number;
      stats: ReturnType<HearEngine['stats']>;
      rssMb: number;
      heapUsedMb: number;
    }
  | { type: 'error'; message: string };

async function bootstrapWorker(): Promise<void> {
  if (!parentPort) return;
  const port = parentPort;
  const modelsDir = (workerData as { modelsDir: string }).modelsDir;
  let lastOnsetEmit = 0;

  const engine = await HearEngine.createWithSherpaModels(modelsDir, {
    onSpeechOnset: (sessionId, participantIdentity, continuousSpeechMs) => {
      // Emit onset milestones (e.g. >= 384ms for Smart Barge-In) without spamming every 32ms
      const now = performance.now();
      if (continuousSpeechMs >= 384 && now - lastOnsetEmit >= 120) {
        lastOnsetEmit = now;
        port.postMessage({
          type: 'speech_onset',
          sessionId,
          participantIdentity,
          continuousSpeechMs,
        } satisfies HearWorkerOutbound);
      }
    },
  });

  engine.onUtterance((u) => {
    const copy = new Float32Array(u.samples16k);
    port.postMessage(
      {
        type: 'utterance',
        sessionId: u.sessionId,
        participantIdentity: u.participantIdentity,
        text: u.text,
        samples16k: copy,
        startedAt: u.startedAt,
        endedAt: u.endedAt,
        priority: u.priority,
        decodeMs: u.decodeMs,
        queueWaitMs: u.queueWaitMs,
        ...(u.overlappedWith ? { overlappedWith: u.overlappedWith } : {}),
        ...(u.sttConfidence !== undefined
          ? { sttConfidence: u.sttConfidence }
          : {}),
        ...(u.sttProvider ? { sttProvider: u.sttProvider } : {}),
        ...(u.sttDegraded !== undefined ? { sttDegraded: u.sttDegraded } : {}),
      } satisfies HearWorkerOutbound,
      [copy.buffer],
    );
  });

  port.on('message', (msg: HearWorkerInbound) => {
    switch (msg.type) {
      case 'audio_batch':
        engine.ingest40msBatch(
          msg.sessionId,
          msg.participantIdentity,
          msg.pcm48k,
          msg.receivedAtMs,
        );
        break;
      case 'set_awake':
        engine.setSpeakerAwake(
          msg.sessionId,
          msg.participantIdentity,
          msg.awake,
        );
        break;
      case 'set_lexicon':
        engine.setSessionLexicon(msg.sessionId, {
          prompt: msg.prompt,
          keyterms: msg.keyterms,
        });
        break;
      case 'remove_speaker':
        engine.removeSpeaker(msg.sessionId, msg.participantIdentity);
        break;
      case 'remove_session':
        engine.removeSession(msg.sessionId);
        break;
      case 'stats_req': {
        const mem = process.memoryUsage();
        port.postMessage({
          type: 'stats_res',
          id: msg.id,
          stats: engine.stats(),
          rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
          heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
        } satisfies HearWorkerOutbound);
        break;
      }
      case 'shutdown':
        void engine.drain().finally(() => process.exit(0));
        break;
    }
  });

  port.postMessage({ type: 'ready' } satisfies HearWorkerOutbound);
}

if (parentPort) {
  bootstrapWorker().catch((err: unknown) => {
    parentPort?.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    } satisfies HearWorkerOutbound);
    process.exit(1);
  });
}
