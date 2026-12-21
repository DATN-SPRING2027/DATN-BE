/** Kept provider-independent: the meeting transport never imports an AI provider. */
export interface JavisRosterEntry {
  actorId: string;
  name: string;
  role?: string;
}

export interface JavisRollingUtterance {
  seq: number;
  actorId: string;
  speakerName: string;
  timestampIso: string;
  text: string;
  source?: 'voice' | 'chat';
  startedAtMs?: number;
  endedAtMs?: number;
  overlappedWith?: string[];
}

export interface JavisMeetingChatInput {
  participantIdentity: string;
  participantName?: string;
  messageId: string;
  content: string;
  sentAt: number;
}

export interface JavisRoomSignals {
  activeScreenSharer?: { identity: string; name?: string } | null;
  raisedHands: Array<{ identity: string; name?: string }>;
}

export interface JavisPendingProposal {
  proposalId: string;
  actorId: string;
  summary: string;
}

export interface JavisTextRequest {
  requestId: string;
  meetingId: string;
  actorId: string;
  scope: 'ROOM' | 'PRIVATE';
  text: string;
  projectId?: string;
  organizationId?: string;
  speakerName?: string;
  channelProfile?: 'meeting_voice' | 'meeting_private_text';
  roster?: JavisRosterEntry[];
  rollingContext?: JavisRollingUtterance[];
  pendingProposal?: JavisPendingProposal | null;
}

export interface JavisAudioInput {
  participantIdentity: string;
  participantName?: string;
  receivedAt: number;
  pcm: Int16Array;
  sampleRate: number;
  channels: number;
}

export interface JavisCommandDataInput {
  participantIdentity: string;
  participantName?: string;
  payload: Record<string, unknown>;
}

export type JavisTextEvent =
  | {
      type: 'status';
      state: 'thinking' | 'tool_started' | 'verifying';
      toolName?: string;
    }
  | { type: 'delta'; text: string }
  | {
      type: 'proposal';
      proposalId: string;
      actorId: string;
      summary: string;
      expiresAt: string;
    }
  | {
      type: 'done';
      fullText?: string;
      citations?: Record<string, unknown>[];
      degraded?: boolean;
    };

export interface JavisBrainPort {
  readonly connected: boolean;
  respond(
    request: JavisTextRequest,
    signal: AbortSignal,
  ): AsyncIterable<JavisTextEvent>;
  /** Consume synchronously or copy only into a bounded processor-owned buffer. */
  receiveAudio(input: JavisAudioInput): void;
  receiveDataCommand?(input: JavisCommandDataInput): void;
  receiveMeetingChat?(input: JavisMeetingChatInput): void;
  syncRoomSignals?(signals: JavisRoomSignals): void;
  removeParticipant?(participantIdentity: string): void;
  syncRoomParticipants?(
    participants: Array<{ identity: string; name?: string }>,
  ): void;
  attachSessionTransport?(transport: {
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
  }): void;
  close(): Promise<void>;
}

export class JavisBrainUnavailableError extends Error {
  constructor() {
    super('Javis brain is not configured.');
    this.name = 'JavisBrainUnavailableError';
  }
}

export class UnconfiguredJavisBrain implements JavisBrainPort {
  readonly connected = false;
  respond(
    _request: JavisTextRequest,
    _signal: AbortSignal,
  ): AsyncIterable<JavisTextEvent> {
    void _request;
    void _signal;
    return {
      [Symbol.asyncIterator]() {
        return { next: () => Promise.reject(new JavisBrainUnavailableError()) };
      },
    };
  }
  receiveAudio(_input: JavisAudioInput): void {
    void _input;
    // No audio is retained or sent anywhere while no brain is configured.
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}
