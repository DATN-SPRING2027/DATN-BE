import { randomUUID } from 'node:crypto';
import type {
  JavisAudioInput,
  JavisBrainPort,
  JavisCommandDataInput,
  JavisMeetingChatInput,
  JavisRoomSignals,
  JavisTextEvent,
  JavisTextRequest,
} from './brain.port';
import {
  HearWorkerClient,
  type HearWorkerOnsetEvent,
  type HearWorkerUtteranceEvent,
} from './audio/hear-worker.client';
import { buildDynamicRoomSttPrompt } from './audio/stt.port';
import {
  AzureCommandRefiner,
  RoomVoiceCoordinator,
  type AttentionEvalDecision,
  type AttentionEvalInput,
  type PresenceMode,
  type SpeechMode,
  type VoiceCommandRequest,
} from './coordinator/room-coordinator';
import {
  AzureOrPiperTtsEngine,
  extractSpokenBrief,
  normalizeVieNeuVoiceId,
  splitIntoSpeakableSentences,
  type MicroAckKind,
} from './tts/speak-pipeline';
import { projectTurnUiPayload } from './ui-projector';

const LOOPBACK_BACKEND_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * Unifies the Javis voice callback URL across Monolith (`src/bootstrap.ts`)
 * and Standalone Handover (`src/services/service-bootstrap.ts`), both of which
 * mount `POST /internal/meetings/:meetingId/javis/ask` outside their global
 * prefixes while keeping the endpoint strictly loopback-only.
 */
export function resolveLoopbackJavisAskUrl(
  baseUrl: string,
  meetingId: string,
): URL {
  const parsedBase = new URL(baseUrl);
  if (
    parsedBase.protocol !== 'http:' ||
    !LOOPBACK_BACKEND_HOSTS.has(parsedBase.hostname.toLowerCase()) ||
    parsedBase.username ||
    parsedBase.password
  ) {
    throw new Error(
      'JAVIS_BE_INTERNAL_URL must be an unauthenticated loopback HTTP URL.',
    );
  }
  const encodedMeetingId = encodeURIComponent(meetingId.trim());
  if (!encodedMeetingId) {
    throw new Error('Meeting ID is required for Javis internal callback.');
  }
  return new URL(
    `/internal/meetings/${encodedMeetingId}/javis/ask`,
    parsedBase.origin,
  );
}

export function resolveLoopbackJavisEvaluateUrl(
  baseUrl: string,
  meetingId: string,
): URL {
  const askUrl = resolveLoopbackJavisAskUrl(baseUrl, meetingId);
  return new URL(
    askUrl.pathname.replace(/\/ask$/, '/evaluate-turn'),
    askUrl.origin,
  );
}

export interface VoicePriorTurnDto {
  scope: 'ROOM' | 'PRIVATE';
  speakerName: string;
  query: string;
  answer: string;
  tsMs: number;
}

export interface VoiceTurnBackendRequest {
  sessionId: string;
  actorId: string;
  speakerName?: string;
  scope: 'ROOM' | 'PRIVATE';
  query: string;
  speechMode?: SpeechMode;
  needsClarification?: boolean;
  activeScreenSharer?: string;
  participants?: string[];
  priorTurns?: VoicePriorTurnDto[];
  rollingContext: Array<{
    speakerId: string;
    speakerName: string;
    tsMs: number;
    text: string;
    source?: 'voice' | 'chat';
    overlappedWith?: string[];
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
  vieneuUrl?: string;
  sidecarUrl?: string;
  ttsProvider?: 'auto' | 'vieneu_rust' | 'vieneu' | 'edge' | 'azure' | 'piper';
  ttsVoice?: string;
  ttsSpeed?: number;
  presenceMode?: PresenceMode;
  attentionBrainEnabled?: boolean;
  azureKey?: string;
  azureRegion?: string;
  azureRefineEnabled?: boolean;
  hearClient?: HearWorkerClient;
  evaluateAttentionTurn?: (
    input: AttentionEvalInput,
  ) => Promise<AttentionEvalDecision>;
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
  private readonly roomPriorTurns: VoicePriorTurnDto[] = [];
  private readonly privatePriorTurnsByActor = new Map<
    string,
    VoicePriorTurnDto[]
  >();
  private activeTurnAbort: AbortController | null = null;
  private listeningResetTimer: NodeJS.Timeout | null = null;
  private activeVoice: string;
  private activeSpeed: number;
  private closed = false;

  constructor(private readonly options: LiveJavisBrainOptions) {
    this.activeVoice = normalizeVieNeuVoiceId(options.ttsVoice ?? 'hai_dang');
    this.activeSpeed = Math.max(
      0.8,
      Math.min(1.3, Number(options.ttsSpeed ?? 1.0) || 1.0),
    );
    const refiner = new AzureCommandRefiner({
      sidecarUrl: options.sidecarUrl,
      apiKey: options.azureRefineEnabled ? options.azureKey : undefined,
      region: options.azureRegion ?? 'southeastasia',
    });
    const useAttentionBrain =
      Boolean(options.evaluateAttentionTurn) ||
      (options.attentionBrainEnabled !== false &&
        Boolean(options.backendBaseUrl?.trim()));
    this.coordinator = new RoomVoiceCoordinator({
      meetingId: options.meetingId,
      hostActorId: options.hostActorId ?? '',
      presenceMode: options.presenceMode ?? 'ACTIVE_COHOST',
      refiner,
      ...(useAttentionBrain
        ? {
            evaluateAttentionTurn:
              options.evaluateAttentionTurn ??
              ((inp) => this.callBackendAttentionEval(inp)),
          }
        : {}),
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
        void this.publishState('LISTENING', 'ROOM', actorId, 'hearing');
        void this.playStaticFiller('chime_awake');
      },
      onWaitingIncomplete: (actorId) => {
        void this.publishState(
          'LISTENING',
          'ROOM',
          actorId,
          'waiting_incomplete',
        );
      },
      onResumeInterrupted: async (actorId, _speakerName, remainingSpoken) => {
        if (!remainingSpoken.trim() || this.closed || !this.transport) return;
        const ctrl = new AbortController();
        this.activeTurnAbort = ctrl;
        try {
          await this.speakSingleText(
            remainingSpoken,
            actorId,
            ctrl.signal,
            randomUUID(),
          );
        } finally {
          if (this.activeTurnAbort === ctrl) this.activeTurnAbort = null;
          this.coordinator.markSpeakingState(false);
          await this.publishState('IDLE', 'ROOM');
        }
      },
      onTranscribing: (actorId) => {
        this.clearListeningResetTimer();
        void this.publishState('THINKING', 'ROOM', actorId, 'transcribing');
      },
      onPassiveUtterance: () => {
        if (!this.activeTurnAbort) {
          this.clearListeningResetTimer();
          void this.publishState('IDLE', 'ROOM');
        }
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
            speechMode: cmd.speechMode,
            needsClarification: cmd.needsClarification,
            attentionLatencyMs: cmd.attentionLatencyMs,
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
      vieneuUrl: options.vieneuUrl,
      sidecarUrl: options.sidecarUrl,
      ttsProvider: options.ttsProvider ?? 'auto',
      ttsVoice: this.activeVoice,
      ttsSpeed: this.activeSpeed,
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
      if (
        !this.activeTurnAbort &&
        ev.continuousSpeechMs >= 160 &&
        this.coordinator.isListeningToParticipant(ev.participantIdentity)
      ) {
        const actorId = ev.participantIdentity.replace(/^user:/i, '');
        if (!this.listeningResetTimer) {
          void this.publishState('LISTENING', 'ROOM', actorId, 'hearing');
        }
        this.armListeningResetTimer();
      }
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
        overlappedWith: ev.overlappedWith,
        sttConfidence: ev.sttConfidence,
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
    void this.publishConfigSnapshot();
  }

  syncRoomParticipants(
    participants: Array<{ identity: string; name?: string }>,
  ): void {
    this.coordinator.setHumanParticipantCount(participants.length);
    for (const p of participants) {
      const actorId = p.identity.replace(/^user:/i, '').toLowerCase();
      if (p.name && p.name.trim()) {
        this.participantNames.set(p.identity, p.name.trim());
        this.coordinator.registerRosterParticipant(actorId, p.name.trim());
      }
    }
    if (this.hearClient && this.transport) {
      const lexicon = buildDynamicRoomSttPrompt({
        participants: this.collectRoomParticipantNames(),
      });
      this.hearClient.setSessionLexicon(this.transport.sessionId, lexicon);
    }
  }

  receiveMeetingChat(input: JavisMeetingChatInput): void {
    if (this.closed) return;
    const actorId = input.participantIdentity.replace(/^user:/i, '');
    const speakerName =
      input.participantName ||
      this.participantNames.get(input.participantIdentity) ||
      actorId;
    this.coordinator.appendChatMessage(
      actorId,
      speakerName,
      input.content,
      input.sentAt,
    );
  }

  syncRoomSignals(signals: JavisRoomSignals): void {
    if (this.closed) return;
    this.coordinator.setRoomSignals(signals);
  }

  receiveAudio(input: JavisAudioInput): void {
    if (this.closed || !this.hearClient || !this.transport) return;
    if (input.participantName) {
      this.participantNames.set(
        input.participantIdentity,
        input.participantName,
      );
      this.coordinator.registerRosterParticipant(
        input.participantIdentity.replace(/^user:/i, ''),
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

    if (rawType === 'javis.cmd.ptt') {
      const active = Boolean(input.payload.active);
      this.coordinator.setPushToTalkActive(actorId, active);
      if (active) {
        await this.publishState('LISTENING', 'ROOM', actorId, 'hearing');
      } else if (!this.activeTurnAbort) {
        await this.publishState('IDLE', 'ROOM');
      }
      return;
    }

    if (rawType === 'javis.cmd.resume') {
      const saved = this.coordinator.consumeInterruptedSpoken();
      if (saved) {
        const ctrl = new AbortController();
        this.activeTurnAbort = ctrl;
        try {
          await this.speakSingleText(
            saved.remainingSpoken,
            actorId,
            ctrl.signal,
            randomUUID(),
          );
        } finally {
          if (this.activeTurnAbort === ctrl) this.activeTurnAbort = null;
          this.coordinator.markSpeakingState(false);
          await this.publishState('IDLE', 'ROOM');
        }
      }
      return;
    }

    if (rawType === 'javis.cmd.set_config') {
      const nextMode = input.payload.presenceMode;
      const isHost =
        !this.options.hostActorId ||
        actorId.toLowerCase() === this.options.hostActorId.toLowerCase();
      if (
        isHost &&
        typeof nextMode === 'string' &&
        (nextMode === 'ACTIVE_COHOST' ||
          nextMode === 'ON_DEMAND_MENTION' ||
          nextMode === 'SILENT_SCRIBE' ||
          nextMode === 'PUSH_TO_TALK')
      ) {
        this.coordinator.setPresenceMode(nextMode);
      }
      if (
        typeof input.payload.voice === 'string' &&
        input.payload.voice.trim()
      ) {
        this.activeVoice = normalizeVieNeuVoiceId(input.payload.voice);
      }
      if (
        typeof input.payload.speed === 'number' &&
        Number.isFinite(input.payload.speed)
      ) {
        this.activeSpeed = Math.max(0.8, Math.min(1.3, input.payload.speed));
      }
      await this.publishConfigSnapshot();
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
      ...(entry.source ? { source: entry.source } : {}),
      ...(entry.overlappedWith ? { overlappedWith: entry.overlappedWith } : {}),
    }));
  }

  private collectRoomParticipantNames(currentSpeakerName?: string): string[] {
    const names = new Set<string>();
    if (currentSpeakerName && currentSpeakerName.trim()) {
      names.add(currentSpeakerName.trim());
    }
    for (const name of this.participantNames.values()) {
      if (name && name.trim()) names.add(name.trim());
    }
    for (const r of this.coordinator.getRoster()) {
      if (r.name && r.name.trim()) names.add(r.name.trim());
    }
    return [...names].slice(0, 40);
  }

  private collectPriorTurnsForScope(
    scope: 'ROOM' | 'PRIVATE',
    actorId: string,
  ): VoicePriorTurnDto[] {
    if (scope === 'ROOM') {
      return this.roomPriorTurns.slice(-6);
    }
    const priv = this.privatePriorTurnsByActor.get(actorId) ?? [];
    return [...this.roomPriorTurns, ...priv]
      .sort((a, b) => a.tsMs - b.tsMs)
      .slice(-8);
  }

  private recordCompletedTurn(
    scope: 'ROOM' | 'PRIVATE',
    actorId: string,
    speakerName: string,
    query: string,
    answer: string,
  ): void {
    const cleanQ = query.trim().slice(0, 600);
    const cleanA = answer.trim().slice(0, 1200);
    if (!cleanQ || !cleanA) return;
    const entry: VoicePriorTurnDto = {
      scope,
      speakerName: speakerName || actorId,
      query: cleanQ,
      answer: cleanA,
      tsMs: Date.now(),
    };
    if (scope === 'ROOM') {
      this.roomPriorTurns.push(entry);
      if (this.roomPriorTurns.length > 8) this.roomPriorTurns.shift();
      return;
    }
    const list = this.privatePriorTurnsByActor.get(actorId) ?? [];
    list.push(entry);
    if (list.length > 8) list.shift();
    this.privatePriorTurnsByActor.set(actorId, list);
  }

  private async speakSingleText(
    text: string,
    actorId: string,
    signal: AbortSignal,
    turnId?: string,
    sentenceIndex = 0,
  ): Promise<void> {
    if (!this.transport || signal.aborted || !text.trim()) return;
    this.coordinator.echoFilter.recordSpokenSentence(text);
    this.coordinator.markSpeakingState(true, actorId);
    await this.publishState('SPEAKING', 'ROOM', actorId);
    if (turnId) {
      await this.transport.publishVoiceData({
        v: 1,
        type: 'javis.caption',
        turnId,
        scope: 'ROOM',
        sentence: text.trim(),
        index: sentenceIndex,
        ttsProvider: this.tts.activeProvider,
        ttsDegraded: this.tts.lastDegraded,
        tsMs: Date.now(),
      });
    }
    const frameIter = this.options.ttsSynthesize
      ? this.options.ttsSynthesize(text, signal)
      : this.synthesizeFramesOnly(text, signal);
    await this.transport.speakFrames(frameIter, signal);
  }

  private async runTurn(
    input: {
      actorId: string;
      speakerName: string;
      scope: 'ROOM' | 'PRIVATE';
      query: string;
      speechMode?: SpeechMode;
      needsClarification?: boolean;
      attentionLatencyMs?: number;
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
    const turnStartMs = performance.now();
    const dest =
      input.scope === 'PRIVATE' ? [`user:${input.actorId}`] : undefined;
    const requestedSpeechMode: SpeechMode = input.speechMode ?? 'brief';
    const allowVoiceOut =
      input.scope === 'ROOM' &&
      requestedSpeechMode !== 'visual_only' &&
      this.coordinator.getPresenceMode() !== 'SILENT_SCRIBE';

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
    this.clearListeningResetTimer();
    await this.publishState(
      'THINKING',
      input.scope,
      input.actorId,
      'thinking',
      dest,
    );

    let fillerPlayed = false;
    let fillerPromise: Promise<void> | null = null;
    let deltaBuffer = '';
    let streamedLeadSentence: string | null = null;
    let streamedLeadPromise: Promise<void> | null = null;
    const queuedSpokenSentences: string[] = [];
    let spokenPlayChain: Promise<void> = Promise.resolve();
    let spokenPlayedCount = 0;
    let cortexTtfsMs: number | null = null;
    let firstSpokenMs: number | null = null;

    try {
      const stream = await this.openBackendSse(
        {
          sessionId: this.transport.sessionId,
          actorId: input.actorId,
          speakerName: input.speakerName,
          scope: input.scope,
          query: input.query,
          speechMode: requestedSpeechMode,
          ...(input.needsClarification ? { needsClarification: true } : {}),
          ...(this.coordinator.getActiveScreenSharerName()
            ? {
                activeScreenSharer:
                  this.coordinator.getActiveScreenSharerName() ?? undefined,
              }
            : {}),
          participants: this.collectRoomParticipantNames(input.speakerName),
          priorTurns: this.collectPriorTurnsForScope(
            input.scope,
            input.actorId,
          ),
          // Allow one-way ROOM -> PRIVATE context so private 'Only you' questions understand the live room discussion!
          rollingContext: this.mapRollingContext(),
          pendingProposal: input.pendingProposal ?? null,
        },
        turnAbort.signal,
      );

      let finalOutput = '';
      let finalSpokenScript = '';
      let finalSpeechMode: SpeechMode = requestedSpeechMode;
      let finalCitations: unknown[] = [];
      let finalSessionCitations: unknown[] = [];
      let finalSteps: Array<Record<string, unknown>> = [];

      for await (const ev of parseSseStream(stream, turnAbort.signal)) {
        if (turnAbort.signal.aborted) break;
        if (cortexTtfsMs === null) {
          cortexTtfsMs = Math.round(performance.now() - turnStartMs);
        }
        if (ev.event === 'tool.started') {
          deltaBuffer = '';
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
          await this.publishState(
            'THINKING',
            input.scope,
            input.actorId,
            toolName === 'search_context'
              ? 'searching_docs'
              : 'querying_project',
            dest,
          );
          if (allowVoiceOut && !fillerPlayed) {
            fillerPlayed = true;
            const ackKind: MicroAckKind =
              toolName === 'search_context' ? 'ack_docs' : 'ack_ops';
            fillerPromise = this.playContextAck(ackKind, turnAbort.signal);
            await fillerPromise;
          }
        } else if (ev.event === 'spoken.sentence' && allowVoiceOut) {
          // Meet AI v2 Dual-Channel: Cortex v2 emits curated, Wave 3.5-verified spoken sentences live!
          const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
          const sentenceText =
            typeof payload.sentence === 'string' ? payload.sentence.trim() : '';
          const sentenceIdx =
            typeof payload.index === 'number'
              ? payload.index
              : queuedSpokenSentences.length;
          if (sentenceText) {
            if (firstSpokenMs === null) {
              firstSpokenMs = Math.round(performance.now() - turnStartMs);
            }
            queuedSpokenSentences.push(sentenceText);
            spokenPlayChain = spokenPlayChain
              .catch(() => undefined)
              .then(async () => {
                if (turnAbort.signal.aborted) return;
                if (fillerPromise) await fillerPromise.catch(() => undefined);
                if (turnAbort.signal.aborted) return;
                await this.speakSingleText(
                  sentenceText,
                  input.actorId,
                  turnAbort.signal,
                  turnId,
                  sentenceIdx,
                );
                if (!turnAbort.signal.aborted) {
                  spokenPlayedCount++;
                }
              });
          }
        } else if (
          ev.event === 'message.delta' &&
          allowVoiceOut &&
          queuedSpokenSentences.length === 0 &&
          streamedLeadSentence === null
        ) {
          const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
          const delta = typeof payload.delta === 'string' ? payload.delta : '';
          if (delta) {
            if (deltaBuffer.length === 0) {
              await this.publishState(
                'THINKING',
                input.scope,
                input.actorId,
                'synthesizing',
                dest,
              );
            }
            deltaBuffer += delta;
            const leadMatch =
              /^\s*([^\r\n]{24,}?(?<!\b[A-ZĐ])(?<!\d)[.!?…]+(?!\d))\s+\S/u.exec(
                deltaBuffer,
              );
            if (leadMatch && !/[\u4e00-\u9fff]/.test(leadMatch[1])) {
              const leadText = leadMatch[1].trim();
              streamedLeadSentence = leadText;
              streamedLeadPromise = (async () => {
                if (fillerPromise) await fillerPromise.catch(() => undefined);
                await this.speakSingleText(
                  leadText,
                  input.actorId,
                  turnAbort.signal,
                  turnId,
                  0,
                );
              })();
            }
          }
        } else if (ev.event === 'run.completed') {
          const payload = (ev.data.payload ?? {}) as Record<string, unknown>;
          finalOutput =
            typeof payload.output === 'string' ? payload.output : '';
          finalSpokenScript =
            typeof payload.spoken_script === 'string'
              ? payload.spoken_script.trim()
              : '';
          if (
            payload.speech_mode === 'brief' ||
            payload.speech_mode === 'deep' ||
            payload.speech_mode === 'visual_only'
          ) {
            finalSpeechMode = payload.speech_mode;
          }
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
        {
          ...(projectedTurn as unknown as Record<string, unknown>),
          speechMode: finalSpeechMode,
          ...(finalSpokenScript ? { spokenScript: finalSpokenScript } : {}),
        },
        dest,
      );

      this.recordCompletedTurn(
        input.scope,
        input.actorId,
        input.speakerName,
        input.query,
        finalOutput,
      );

      // Speak aloud ONLY in shared ROOM scope when speech_mode != visual_only!
      if (
        allowVoiceOut &&
        finalSpeechMode !== 'visual_only' &&
        !turnAbort.signal.aborted
      ) {
        if (queuedSpokenSentences.length > 0) {
          // Wait for already-streamed curated <spoken> sentences to finish playout
          await spokenPlayChain;
        } else {
          const spokenBrief =
            finalSpokenScript ||
            extractSpokenBrief(finalOutput, {
              maxSentences: finalSpeechMode === 'deep' ? 4 : 2,
              stripListItems: true,
            });
          const sents = splitIntoSpeakableSentences(spokenBrief);
          if (sents.length > 0) {
            queuedSpokenSentences.push(...sents);
          }

          if (streamedLeadPromise && streamedLeadSentence) {
            await streamedLeadPromise;
            spokenPlayedCount = 1;
            if (!turnAbort.signal.aborted) {
              const remainder = spokenBrief.startsWith(streamedLeadSentence)
                ? spokenBrief.slice(streamedLeadSentence.length).trim()
                : sents
                    .slice(1)
                    .map((s) => (/[.!?…]$/u.test(s) ? s : `${s}.`))
                    .join(' ')
                    .trim();
              if (remainder.length > 4) {
                await this.speakSingleText(
                  remainder,
                  input.actorId,
                  turnAbort.signal,
                  turnId,
                  1,
                );
                if (!turnAbort.signal.aborted) {
                  spokenPlayedCount = queuedSpokenSentences.length;
                }
              }
            }
          } else if (spokenBrief) {
            if (firstSpokenMs === null) {
              firstSpokenMs = Math.round(performance.now() - turnStartMs);
            }
            await this.speakSingleText(
              spokenBrief,
              input.actorId,
              turnAbort.signal,
              turnId,
              0,
            );
            if (!turnAbort.signal.aborted) {
              spokenPlayedCount = queuedSpokenSentences.length;
            }
          }
        }
        this.coordinator.markSpeakingState(false);
      }

      // Emit structured V2V telemetry waterfall for observability
      console.log(
        JSON.stringify({
          event: 'javis_v2v_telemetry',
          meetingId: this.options.meetingId,
          turnId,
          scope: input.scope,
          speechMode: finalSpeechMode,
          attentionMs: input.attentionLatencyMs ?? null,
          cortexTtfsMs,
          firstSpokenMs,
          totalTurnMs: Math.round(performance.now() - turnStartMs),
          ttsProvider: this.tts.activeProvider,
          ttsDegraded: this.tts.lastDegraded,
        }),
      );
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
      // If interrupted mid-speech via barge-in, preserve remaining spoken sentences for "nói tiếp đi"
      if (
        turnAbort.signal.aborted &&
        queuedSpokenSentences.length > spokenPlayedCount
      ) {
        const remaining = queuedSpokenSentences
          .slice(spokenPlayedCount)
          .join(' ')
          .trim();
        if (remaining.length > 4) {
          this.coordinator.setInterruptedSpoken(remaining, input.actorId);
        }
      }
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (this.activeTurnAbort === turnAbort) {
        this.activeTurnAbort = null;
      }
      if (input.scope === 'ROOM') {
        this.coordinator.markSpeakingState(false);
      }
      await this.publishState('IDLE', input.scope, undefined, undefined, dest);
    }
  }

  private async *synthesizeFramesOnly(
    answerText: string,
    signal: AbortSignal,
  ): AsyncGenerator<Int16Array> {
    for await (const item of this.tts.synthesizeStream(answerText, signal, {
      voice: this.activeVoice,
      speed: this.activeSpeed,
    })) {
      if (signal.aborted) return;
      this.coordinator.echoFilter.recordSpokenSentence(item.sentence);
      yield item.pcm960;
    }
  }

  private async playContextAck(
    kind: MicroAckKind,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.transport) return;
    const legacyFillerMap: Record<
      MicroAckKind,
      'filler_checking' | 'filler_searching' | 'filler_confirm_needed'
    > = {
      ack_ops: 'filler_checking',
      ack_docs: 'filler_searching',
      ack_analyze: 'filler_checking',
      ack_confirm: 'filler_confirm_needed',
    };
    if (this.options.fillerLoader) {
      await this.playStaticFiller(legacyFillerMap[kind], signal);
      return;
    }
    const activeSig = signal ?? new AbortController().signal;
    const frames = await this.tts.getOrSynthesizeMicroAck(kind, activeSig, {
      voice: this.activeVoice,
      speed: this.activeSpeed,
    });
    if (frames.length === 0 || activeSig.aborted) return;
    await this.playPcmFrameList(frames, activeSig);
  }

  private async playPcmFrameList(
    frames: Int16Array[],
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.transport || frames.length === 0 || signal.aborted) return;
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
    await this.transport.speakFrames(toAsync(frames), signal);
  }

  private async callBackendAttentionEval(
    input: AttentionEvalInput,
  ): Promise<AttentionEvalDecision> {
    if (!this.transport) {
      return {
        action: 'HUMAN_TO_HUMAN',
        confidence: 0,
        resolvedQuery: '',
        speechMode: 'brief',
        needsClarification: false,
        reason: 'no_transport',
        degraded: true,
      };
    }
    const baseUrl =
      this.options.backendBaseUrl?.trim() ||
      process.env.JAVIS_BE_INTERNAL_URL?.trim() ||
      'http://127.0.0.1:3001';
    const evalUrl = resolveLoopbackJavisEvaluateUrl(
      baseUrl,
      this.options.meetingId,
    );
    const secret =
      this.options.workerSecret ?? process.env.JAVIS_WORKER_SECRET ?? '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_500);
    try {
      const res = await fetch(evalUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sessionId: this.transport.sessionId,
          actorId: input.actorId,
          speakerName: input.speakerName,
          presenceMode: input.presenceMode,
          roomMode: input.roomMode,
          participants: input.participants,
          activeScreenSharer: input.activeScreenSharer,
          aiState: input.aiState,
          secondsSinceLastReply: input.secondsSinceLastReply,
          lastAddressedSpeaker: input.lastAddressedSpeaker,
          hasPendingProposal: input.hasPendingProposal,
          proposalOwnerId: input.proposalOwnerId,
          proposalOwnerName: input.proposalOwnerName,
          proposalSummary: input.proposalSummary,
          recentDialogue: input.recentDialogue,
          pendingBuffer: input.pendingBuffer,
          currentUtterance: input.currentUtterance,
          overlappedWith: input.overlappedWith,
          sttConfidence: input.sttConfidence,
          isPushToTalk: input.isPushToTalk,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        return {
          action: 'HUMAN_TO_HUMAN',
          confidence: 0,
          resolvedQuery: '',
          speechMode: 'brief',
          needsClarification: false,
          reason: `eval_http_${res.status}`,
          degraded: true,
        };
      }
      const raw = (await res.json()) as {
        action?: AttentionEvalDecision['action'];
        confidence?: number;
        resolved_query?: string;
        speech_mode?: SpeechMode;
        needs_clarification?: boolean;
        reason?: string;
        degraded?: boolean;
        latency_ms?: number;
      };
      return {
        action: raw.action ?? 'HUMAN_TO_HUMAN',
        confidence: typeof raw.confidence === 'number' ? raw.confidence : 0,
        resolvedQuery: raw.resolved_query ?? '',
        speechMode: raw.speech_mode ?? 'brief',
        needsClarification: Boolean(raw.needs_clarification),
        reason: raw.reason ?? '',
        degraded: Boolean(raw.degraded),
        latencyMs: raw.latency_ms,
      };
    } catch {
      return {
        action: 'HUMAN_TO_HUMAN',
        confidence: 0,
        resolvedQuery: '',
        speechMode: 'brief',
        needsClarification: false,
        reason: 'eval_network_error',
        degraded: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async publishConfigSnapshot(): Promise<void> {
    if (!this.transport) return;
    await this.transport.publishVoiceData({
      v: 1,
      type: 'javis.config',
      scope: 'ROOM',
      presenceMode: this.coordinator.getPresenceMode(),
      voice: this.activeVoice,
      speed: this.activeSpeed,
      ttsProvider: this.tts.activeProvider,
      ttsDegraded: this.tts.lastDegraded,
      tsMs: Date.now(),
    });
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
      this.options.backendBaseUrl?.trim() ||
      process.env.JAVIS_BE_INTERNAL_URL?.trim() ||
      'http://127.0.0.1:3001';
    const callbackUrl = resolveLoopbackJavisAskUrl(
      baseUrl,
      this.options.meetingId,
    );
    const secret =
      this.options.workerSecret ?? process.env.JAVIS_WORKER_SECRET ?? '';
    const res = await fetch(callbackUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(req),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Internal BE voice ask failed with HTTP ${res.status}`);
    }
    return res.body;
  }

  private armListeningResetTimer(): void {
    if (this.listeningResetTimer) clearTimeout(this.listeningResetTimer);
    this.listeningResetTimer = setTimeout(() => {
      this.listeningResetTimer = null;
      if (!this.activeTurnAbort && !this.closed) {
        void this.publishState('IDLE', 'ROOM');
      }
    }, 2_800);
    this.listeningResetTimer.unref?.();
  }

  private clearListeningResetTimer(): void {
    if (this.listeningResetTimer) {
      clearTimeout(this.listeningResetTimer);
      this.listeningResetTimer = null;
    }
  }

  private async publishState(
    state: 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING',
    scope: 'ROOM' | 'PRIVATE',
    activeSpeakerId?: string,
    detail?: string,
    destinationIdentities?: string[],
  ): Promise<void> {
    if (!this.transport) return;
    await this.transport.publishVoiceData(
      {
        v: 1,
        type: 'javis.state',
        state,
        scope,
        activeSpeakerId: activeSpeakerId ?? null,
        ...(detail ? { detail } : {}),
        tsMs: Date.now(),
      },
      destinationIdentities,
    );
  }

  private abortActiveOutput(): void {
    this.clearListeningResetTimer();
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
