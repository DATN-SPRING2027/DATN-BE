/** Kept provider-independent: the meeting transport never imports an AI provider. */
export interface JavisTextRequest {
  requestId: string;
  meetingId: string;
  actorId: string;
  scope: 'ROOM' | 'PRIVATE';
  text: string;
}

export interface JavisAudioInput {
  participantIdentity: string;
  receivedAt: number;
  pcm: Int16Array;
  sampleRate: number;
  channels: number;
}

export type JavisTextEvent = { type: 'delta'; text: string } | { type: 'done' };

export interface JavisBrainPort {
  readonly connected: boolean;
  respond(
    request: JavisTextRequest,
    signal: AbortSignal,
  ): AsyncIterable<JavisTextEvent>;
  /** Consume synchronously or copy only into a bounded processor-owned buffer. */
  receiveAudio(input: JavisAudioInput): void;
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
