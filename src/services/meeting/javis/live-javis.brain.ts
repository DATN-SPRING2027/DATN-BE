import { randomUUID } from 'node:crypto';
import type {
  JavisAudioInput,
  JavisBrainPort,
  JavisCommandDataInput,
  JavisTextEvent,
  JavisTextRequest,
} from './brain.port';
import {
  HearWorkerClient,
  type HearWorkerOnsetEvent,
  type HearWorkerUtteranceEvent,
} from './audio/hear-worker.client';
import {
  AzureCommandRefiner,
  RoomVoiceCoordinator,
  type VoiceCommandRequest,
} from './coordinator/room-coordinator';
import { AzureOrPiperTtsEngine } from './tts/speak-pipeline';
import { projectTurnUiPayload } from './ui-projector';

export interface VoiceTurnBackendRequest {
  sessionId: string;
  actorId: string;
  speakerName?: string;
  scope: 'ROOM' | 'PRIVATE';
  query: string;
  rollingContext: Array<{
    speakerId: string;
    speakerName: string;
    tsMs: number;
    text: string;
  }>;
  pendingProposal?: {
    proposalId: string;
    summary: string;
    expiresAt?: string;
    patchedWrites?: Array<{ name: string; args: Record<string, unknown> }>;
  } | null;
}

export interface LiveJavisBrainOptions {
  meetingId: string;
  hostActorId?: string;
  modelsRoot?: string;
  backendBaseUrl?: string;
  workerSecret?: string;
  azureKey?: string;
  azureRegion?: string;
  azureRefineEnabled?: boolean;
  hearClient?: HearWorkerClient;
  askBackendStream?: (
    req: VoiceTurnBackendRequest,
    signal: AbortSignal,
  ) => Promise<ReadableStream<Uint8Array>>;
  ttsSynthesize?: (
    answerText: string,
    signal: AbortSignal,
  ) => AsyncIterable<Int16Array>;
  fillerLoader?: (
    name:
      | 'chime_awake'
      | 'filler_checking'
      | 'filler_searching'
      | 'filler_confirm_needed',
  ) => Int16Array[];
}

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

let sharedHearClientPromise: Promise<HearWorkerClient> | null = null;

function getSharedHearWorkerClient(
  modelsRoot: string,
): Promise<HearWorkerClient> {
  if (!sharedHearClientPromise) {
    sharedHearClientPromise = HearWorkerClient.start(modelsRoot).catch(
      (err) => {
        sharedHearClientPromise = null;
        throw err;
      },
    );
  }
  return sharedHearClientPromise;
}

async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<ParsedSseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundaryIdx = buffer.indexOf('\n\n');
      let crlfIdx = buffer.indexOf('\r\n\r\n');
      while (boundaryIdx !== -1 || crlfIdx !== -1) {
        const useCrlf =
          crlfIdx !== -1 && (boundaryIdx === -1 || crlfIdx < boundaryIdx);
        const splitAt = useCrlf ? crlfIdx : boundaryIdx;
        const sepLen = useCrlf ? 4 : 2;
        const rawBlock = buffer.slice(0, splitAt);
        buffer = buffer.slice(splitAt + sepLen);

        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of rawBlock.split(/\r?\n/)) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length > 0) {
          try {
            const parsed = JSON.parse(dataLines.join('\n')) as Record<
              string,
              unknown
            >;
            yield { event: eventName, data: parsed };
          } catch {
            // Skip non-JSON ping comments/frames
          }
        }
        boundaryIdx = buffer.indexOf('\n\n');
        crlfIdx = buffer.indexOf('\r\n\r\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class LiveJavisBrain implements JavisBrainPort {
  readonly connected = true;
  private transport: {
    sessionId: string;
    speakFrames: (
      frames: AsyncIterable<Int16Array>,
      signal: AbortSignal,
    ) => Promise<void>;
    stopSpeaking: () => void;
    publishVoiceData: (
      payload: Record<string, unknown>,
      destinationIdentities?: string[],
    ) => Promise<void>;
  } | null = null;

  private readonly coordinator: RoomVoiceCoordinator;
  private readonly tts: AzureOrPiperTtsEngine;
  private hearClient: HearWorkerClient | null = null;
  private unsubUtterance: (() => void) | null = null;
  private unsubOnset: (() => void) | null = null;
  private readonly participantNames = new Map<string, string>();
  private activeTurnAbort: AbortController | null = null;
  private closed = false;

  constructor(private readonly options: LiveJavisBrainOptions) {
    const refiner = new AzureCommandRefiner({
      apiKey: options.azureRefineEnabled ? options.azureKey : undefined,
      region: options.azureRegion ?? 'southeastasia',
    });
    this.coordinator = new RoomVoiceCoordinator({
      meetingId: options.meetingId,
      hostActorId: options.hostActorId ?? '',
      refiner,
      onAwakeStateChange: (participantIdentity, awake) => {
        if (this.hearClient && this.transport) {
          this.hearClient.setSpeakerAwake(
            this.transport.sessionId,
            participantIdentity,
            awake,
          );
        }
      },
      onAwakeChime: (actorId) => {
        void this.publishState('LISTENING', 'ROOM', actorId);
        void this.playStaticFiller('chime_awake');
      },
      onConfirmHijackBlocked: (attemptedActorId) => {
        if (!this.transport) return;
        void this.transport.publishVoiceData({
          v: 1,
          type: 'javis.turn.final',
          turnId: randomUUID(),
          scope: 'ROOM',
          speakerId: attemptedActorId,
          output:
            'Chỉ thành viên khởi tạo đề xuất mới có quyền xác nhận thao tác này.',
          citations: [],
          tsMs: Date.now(),
        });
      },
      onExecuteCommand: async (
        cmd: VoiceCommandRequest,
        signal: AbortSignal,
      ) => {
        await this.runTurn(
          {
            actorId: cmd.actorId,
            speakerName: cmd.speakerName,
            scope: 'ROOM',
            query: cmd.text,
            pendingProposal: cmd.pendingProposal
              ? {
                  proposalId: cmd.pendingProposal.proposalId,
                  summary: cmd.pendingProposal.summary,
                  expiresAt: new Date(
                    cmd.pendingProposal.expiresAtMs,
                  ).toISOString(),
                }
              : null,
          },
          signal,
        );
      },
    });
    this.tts = new AzureOrPiperTtsEngine({
      azureKey: options.azureKey,
      azureRegion: options.azureRegion ?? 'southeastasia',
      modelsRoot: options.modelsRoot,
    });

    if (options.hearClient) {
      this.bindHearClient(options.hearClient);
    } else if (options.modelsRoot) {
      void getSharedHearWorkerClient(options.modelsRoot)
        .then((client) => {
          if (!this.closed) this.bindHearClient(client);
        })
        .catch(() => undefined);
    }
  }

  private bindHearClient(client: HearWorkerClient): void {
    this.hearClient = client;
    this.unsubOnset = client.onSpeechOnset((ev: HearWorkerOnsetEvent) => {
      if (!this.transport || ev.sessionId !== this.transport.sessionId) return;
      this.coordinator.handleSpeechOnset(
        ev.participantIdentity,
        ev.continuousSpeechMs,
      );
    });
    this.unsubUtterance = client.onUtterance((ev: HearWorkerUtteranceEvent) => {
      if (!this.transport || ev.sessionId !== this.transport.sessionId) return;
      const speakerName =
        this.participantNames.get(ev.participantIdentity) ||
        ev.participantIdentity.replace(/^user:/, '');
      void this.coordinator.handleUtterance({
        participantIdentity: ev.participantIdentity,
        speakerName,
        text: ev.text,
        samples16k: ev.samples16k,
        startedAt: ev.startedAt,
        endedAt: ev.endedAt,
      });
    });
  }

  attachSessionTransport(transport: {
    sessionId: string;
    speakFrames: (
      frames: AsyncIterable<Int16Array>,
      signal: AbortSignal,
    ) => Promise<void>;
    stopSpeaking: () => void;
    publishVoiceData: (
      payload: Record<string, unknown>,
      destinationIdentities?: string[],
    ) => Promise<void>;
  }): void {
    this.transport = transport;
  }

  receiveAudio(input: JavisAudioInput): void {
    if (this.closed || !this.hearClient || !this.transport) return;
    if (input.participantName) {
      this.participantNames.set(
        input.participantIdentity,
        input.participantName,
      );
    }
    this.hearClient.push20msFrame(
      this.transport.sessionId,
      input.participantIdentity,
      input.pcm,
      input.receivedAt,
    );
  }

  removeParticipant(participantIdentity: string): void {
    this.participantNames.delete(participantIdentity);
    if (this.hearClient && this.transport) {
      this.hearClient.removeSpeaker(
        this.transport.sessionId,
        participantIdentity,
      );
    }
  }

  receiveDataCommand(input: JavisCommandDataInput): void {
    void this.handleDataCommandAsync(input);
  }

  async handleDataCommandAsync(input: JavisCommandDataInput): Promise<void> {
    if (this.closed || !this.transport) return;
    const actorId = input.participantIdentity.replace(/^user:/, '');
    const speakerName =
      input.participantName ||
      this.participantNames.get(input.participantIdentity) ||
      actorId;
    const rawType =
      typeof input.payload.type === 'string' ? input.payload.type : '';
    const scope: 'ROOM' | 'PRIVATE' =
      input.payload.scope === 'PRIVATE' ? 'PRIVATE' : 'ROOM';

    if (rawType === 'javis.cmd.stop') {
      this.abortActiveOutput();
      this.coordinator.abortActiveSpeech();
      this.coordinator.markSpeakingState(false);
      await this.publishState('IDLE', 'ROOM');
      return;
    }

    if (
      rawType === 'javis.cmd.proposal_action' &&
      (input.payload.action === 'confirm' || input.payload.action === 'cancel')
    ) {
      const requestedProposalId =
        typeof input.payload.proposalId === 'string'
          ? input.payload.proposalId.trim()
          : '';
      const pending = requestedProposalId
        ? this.coordinator.getPendingProposalById(requestedProposalId)
        : null;
      if (!pending) {
        await this.transport.publishVoiceData(
          {
            v: 1,
            type: 'javis.turn.final',
            turnId: randomUUID(),
            scope: 'PRIVATE',
            speakerId: actorId,
            speakerName,
            output:
              'Đề xuất thao tác này không còn hiệu lực hoặc đã được thay thế bởi bản nháp mới hơn.',
            citations: [],
            tsMs: Date.now(),
          },
          [input.participantIdentity],
        );
        return;
      }
      if (pending.actorId !== actorId) {
        await this.transport.publishVoiceData(
          {
            v: 1,
            type: 'javis.turn.final',
            turnId: randomUUID(),
            scope: 'PRIVATE',
            speakerId: actorId,
            speakerName,
            output:
              'Chỉ thành viên khởi tạo đề xuất mới có quyền xác nhận hoặc hủy thao tác này.',
            citations: [],
            tsMs: Date.now(),
          },
          [input.participantIdentity],
        );
        return;
      }
      const pendingScope: 'ROOM' | 'PRIVATE' = pending.scope ?? 'ROOM';
      if (pendingScope === 'PRIVATE' && scope !== 'PRIVATE') {
        await this.transport.publishVoiceData(
          {
            v: 1,
            type: 'javis.turn.final',
            turnId: randomUUID(),
            scope: 'PRIVATE',
            speakerId: actorId,
            speakerName,
            output:
              'Bản nháp riêng tư chỉ có thể được xác nhận hoặc hủy từ kênh riêng của bạn.',
            citations: [],
            tsMs: Date.now(),
          },
          [input.participantIdentity],
        );
        return;
      }
      const replyWord =
        input.payload.action === 'confirm' ? 'xác nhận' : 'hủy bỏ';
      const rawPatched = Array.isArray(input.payload.patchedWrites)
        ? input.payload.patchedWrites.filter(
            (w): w is { name: string; args: Record<string, unknown> } =>
              Boolean(w) &&
              typeof w === 'object' &&
              typeof (w as { name?: unknown }).name === 'string' &&
              Boolean((w as { args?: unknown }).args) &&
              typeof (w as { args?: unknown }).args === 'object',
          )
        : undefined;
      const consumed = this.coordinator.consumePendingProposal(
        pending.proposalId,
      );
      if (!consumed) return;
      await this.runTurn({
        actorId,
        speakerName,
        scope: pendingScope,
        query: replyWord,
        pendingProposal: {
          proposalId: consumed.proposalId,
          summary: consumed.summary,
          expiresAt: new Date(consumed.expiresAtMs).toISOString(),
          ...(rawPatched && rawPatched.length > 0
            ? { patchedWrites: rawPatched }
            : {}),
        },
      });
      return;
    }

    if (rawType === 'javis.cmd.ask') {
      const text =
        typeof input.payload.text === 'string' ? input.payload.text.trim() : '';
      if (!text || text.length > 2000) return;
      await this.runTurn({
        actorId,
        speakerName,
        scope,
        query: text,
      });
    }
  }

  async *respond(
    request: JavisTextRequest,
    signal: AbortSignal,
  ): AsyncIterable<JavisTextEvent> {
    if (!this.transport) return;
    const stream = await this.openBackendSse(
      {
        sessionId: this.transport.sessionId,
        actorId: request.actorId,
        speakerName: request.speakerName,
        scope: request.scope,
        query: request.text,
        rollingContext: this.mapRollingContext(),
        pendingProposal: request.pendingProposal
          ? {
              proposalId: request.pendingProposal.proposalId,
              summary: request.pendingProposal.summary,
            }
          : null,
      },
      signal,
    );
    yield { type: 'status', state: 'thinking' };
    for await (const ev of parseSseStream(stream, signal)) {
      if (ev.event === 'tool.started') {
        const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
        yield {
          type: 'status',
          state: 'tool_started',
          toolName:
            typeof payload.name === 'string' ? payload.name : 'execute_code',
        };
      } else if (ev.event === 'message.delta') {
        const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
        if (typeof payload.delta === 'string' && payload.delta) {
          yield { type: 'delta', text: payload.delta };
        }
      } else if (ev.event === 'run.completed') {
        const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
        yield {
          type: 'done',
          fullText: typeof payload.output === 'string' ? payload.output : '',
          citations: Array.isArray(payload.citations)
            ? (payload.citations as Record<string, unknown>[])
            : [],
          degraded: Boolean(payload.degraded),
        };
      }
    }
  }

  private mapRollingContext() {
    return this.coordinator.getRollingContext().map((entry) => ({
      speakerId: entry.actorId,
      speakerName: entry.speakerName,
      tsMs: Date.parse(entry.timestampIso) || 0,
      text: entry.text,
    }));
  }

  private async runTurn(
    input: {
      actorId: string;
      speakerName: string;
      scope: 'ROOM' | 'PRIVATE';
      query: string;
      pendingProposal?: {
        proposalId: string;
        summary: string;
        expiresAt?: string;
        patchedWrites?: Array<{ name: string; args: Record<string, unknown> }>;
      } | null;
    },
    externalSignal?: AbortSignal,
  ): Promise<void> {
    if (this.closed || !this.transport) return;
    this.abortActiveOutput();
    const turnAbort = new AbortController();
    const onExternalAbort = () => this.abortActiveOutput();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    this.activeTurnAbort = turnAbort;
    const turnId = randomUUID();
    const dest =
      input.scope === 'PRIVATE' ? [`user:${input.actorId}`] : undefined;

    await this.transport.publishVoiceData(
      {
        v: 1,
        type: 'javis.turn.user',
        turnId,
        scope: input.scope,
        speakerId: input.actorId,
        speakerName: input.speakerName,
        query: input.query,
        tsMs: Date.now(),
      },
      dest,
    );
    if (input.scope === 'ROOM') {
      await this.publishState('THINKING', 'ROOM', input.actorId);
    }

    let fillerPlayed = false;
    try {
      const stream = await this.openBackendSse(
        {
          sessionId: this.transport.sessionId,
          actorId: input.actorId,
          speakerName: input.speakerName,
          scope: input.scope,
          query: input.query,
          rollingContext:
            input.scope === 'ROOM' ? this.mapRollingContext() : [],
          pendingProposal: input.pendingProposal ?? null,
        },
        turnAbort.signal,
      );

      let finalOutput = '';
      let finalCitations: unknown[] = [];
      let finalSessionCitations: unknown[] = [];
      let finalSteps: Array<Record<string, unknown>> = [];

      for await (const ev of parseSseStream(stream, turnAbort.signal)) {
        if (turnAbort.signal.aborted) break;
        if (ev.event === 'tool.started') {
          const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
          const toolName =
            typeof payload.name === 'string' ? payload.name : 'execute_code';
          await this.transport.publishVoiceData(
            {
              v: 1,
              type: 'javis.tool.status',
              turnId,
              scope: input.scope,
              toolName,
              tsMs: Date.now(),
            },
            dest,
          );
          if (input.scope === 'ROOM' && !fillerPlayed) {
            fillerPlayed = true;
            const fillerName =
              toolName === 'search_context'
                ? 'filler_searching'
                : 'filler_checking';
            await this.playStaticFiller(fillerName, turnAbort.signal);
          }
        } else if (ev.event === 'run.completed') {
          const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
          finalOutput =
            typeof payload.output === 'string' ? payload.output : '';
          finalCitations = Array.isArray(payload.citations)
            ? payload.citations
            : [];
          finalSessionCitations = Array.isArray(payload.session_citations)
            ? payload.session_citations
            : [];
          finalSteps = Array.isArray(payload.steps)
            ? (payload.steps as Array<Record<string, unknown>>)
            : [];
        } else if (ev.event === 'run.failed') {
          const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
          const errObj = (payload.error ?? {}) as Record<string, unknown>;
          finalOutput =
            typeof errObj.message === 'string'
              ? errObj.message
              : 'Xin lỗi, tôi gặp sự cố tạm thời khi xử lý yêu cầu.';
        }
      }

      if (turnAbort.signal.aborted || !finalOutput) return;

      for (const step of finalSteps) {
        if (
          step?.kind === 'operational_proposal' &&
          step?.status === 'pending' &&
          typeof step.proposal_id === 'string'
        ) {
          const expiresIso =
            typeof step.expires_at === 'string'
              ? step.expires_at
              : new Date(Date.now() + 600_000).toISOString();
          const summary =
            typeof step.summary === 'string'
              ? step.summary
              : 'Thao tác cần xác nhận';
          this.coordinator.registerPendingProposal({
            proposalId: step.proposal_id,
            actorId: input.actorId,
            scope: input.scope,
            summary,
            expiresAtMs: Date.parse(expiresIso) || Date.now() + 600_000,
          });
          await this.transport.publishVoiceData(
            {
              v: 1,
              type: 'javis.proposal.pending',
              turnId,
              scope: input.scope,
              proposalId: step.proposal_id,
              actorId: input.actorId,
              speakerName: input.speakerName,
              summary,
              writes: Array.isArray(step.writes)
                ? step.writes.slice(0, 10)
                : [],
              preflight: Array.isArray(step.preflight)
                ? step.preflight.slice(0, 10)
                : [],
              expiresAt: expiresIso,
              tsMs: Date.now(),
            },
            dest,
          );
        }
      }

      const projectedTurn = projectTurnUiPayload({
        turnId,
        scope: input.scope,
        speakerId: input.actorId,
        speakerName: input.speakerName,
        output: finalOutput,
        citations: finalCitations,
        sessionCitations: finalSessionCitations,
        steps: finalSteps,
      });

      await this.transport.publishVoiceData(
        projectedTurn as unknown as Record<string, unknown>,
        dest,
      );

      // Speak aloud ONLY in shared ROOM scope — NEVER broadcast PRIVATE answers on the audio track!
      if (input.scope === 'ROOM' && !turnAbort.signal.aborted) {
        this.coordinator.echoFilter.recordSpokenSentence(finalOutput);
        this.coordinator.markSpeakingState(true, input.actorId);
        await this.publishState('SPEAKING', 'ROOM', input.actorId);
        const frameIter = this.options.ttsSynthesize
          ? this.options.ttsSynthesize(finalOutput, turnAbort.signal)
          : this.synthesizeFramesOnly(finalOutput, turnAbort.signal);
        await this.transport.speakFrames(frameIter, turnAbort.signal);
        this.coordinator.markSpeakingState(false);
      }
    } catch {
      if (!turnAbort.signal.aborted && this.transport) {
        await this.transport.publishVoiceData(
          {
            v: 1,
            type: 'javis.turn.final',
            turnId,
            scope: input.scope,
            speakerId: input.actorId,
            speakerName: input.speakerName,
            output: 'Xin lỗi, hiện chưa thể kết nối tới bộ não xử lý.',
            citations: [],
            tsMs: Date.now(),
          },
          dest,
        );
      }
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (this.activeTurnAbort === turnAbort) {
        this.activeTurnAbort = null;
      }
      if (input.scope === 'ROOM') {
        this.coordinator.markSpeakingState(false);
        await this.publishState('IDLE', 'ROOM');
      }
    }
  }

  private async *synthesizeFramesOnly(
    answerText: string,
    signal: AbortSignal,
  ): AsyncGenerator<Int16Array> {
    for await (const item of this.tts.synthesizeStream(answerText, signal)) {
      if (signal.aborted) return;
      this.coordinator.echoFilter.recordSpokenSentence(item.sentence);
      yield item.pcm960;
    }
  }

  private async playStaticFiller(
    fillerName:
      | 'chime_awake'
      | 'filler_checking'
      | 'filler_searching'
      | 'filler_confirm_needed',
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.transport) return;
    const frames = this.options.fillerLoader
      ? this.options.fillerLoader(fillerName)
      : this.tts.loadStaticFillerFrames(fillerName);
    if (frames.length === 0) return;
    const activeSig = signal ?? new AbortController().signal;
    const toAsync = (list: Int16Array[]): AsyncIterable<Int16Array> => ({
      [Symbol.asyncIterator]() {
        let idx = 0;
        return {
          next() {
            if (idx < list.length) {
              return Promise.resolve({ value: list[idx++], done: false });
            }
            return Promise.resolve({
              value: undefined as unknown as Int16Array,
              done: true,
            });
          },
        };
      },
    });
    await this.transport.speakFrames(toAsync(frames), activeSig);
  }

  private async openBackendSse(
    req: VoiceTurnBackendRequest,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    if (this.options.askBackendStream) {
      return this.options.askBackendStream(req, signal);
    }
    const baseUrl =
      this.options.backendBaseUrl ??
      process.env.JAVIS_BE_INTERNAL_URL ??
      'http://127.0.0.1:3001';
    const secret =
      this.options.workerSecret ?? process.env.JAVIS_WORKER_SECRET ?? '';
    const res = await fetch(
      new URL(
        `/api/v1/internal/meetings/${this.options.meetingId}/javis/ask`,
        baseUrl,
      ),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(req),
        signal,
      },
    );
    if (!res.ok || !res.body) {
      throw new Error(`Internal BE voice ask failed with HTTP ${res.status}`);
    }
    return res.body;
  }

  private async publishState(
    state: 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING',
    scope: 'ROOM' | 'PRIVATE',
    activeSpeakerId?: string,
  ): Promise<void> {
    if (!this.transport) return;
    await this.transport.publishVoiceData({
      v: 1,
      type: 'javis.state',
      state,
      scope,
      activeSpeakerId: activeSpeakerId ?? null,
      tsMs: Date.now(),
    });
  }

  private abortActiveOutput(): void {
    if (this.activeTurnAbort) {
      this.activeTurnAbort.abort();
      this.activeTurnAbort = null;
    }
    this.transport?.stopSpeaking();
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.abortActiveOutput();
    this.coordinator.abortActiveSpeech();
    this.unsubOnset?.();
    this.unsubUtterance?.();
    this.unsubOnset = null;
    this.unsubUtterance = null;
    if (this.hearClient && this.transport) {
      this.hearClient.removeSession(this.transport.sessionId);
    }
    return Promise.resolve();
  }
}
