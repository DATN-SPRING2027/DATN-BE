import {
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type AudioFrame,
  type RemoteTrack,
} from '@livekit/rtc-node';
import { UnconfiguredJavisBrain, type JavisBrainPort } from './brain.port';

export interface JavisConnection {
  sessionId: string;
  roomName: string;
  serverUrl: string;
  token: string;
}

export class JavisSession {
  private readonly room = new Room();
  private readonly readers = new Map<
    string,
    ReadableStreamDefaultReader<AudioFrame>
  >();
  private readonly tasks = new Set<Promise<void>>();
  private readonly controller = new AbortController();
  private source?: AudioSource;
  private output?: LocalAudioTrack;
  private closed = false;
  private receivedFrames = 0;
  private readonly speakers = new Map<string, number>();
  constructor(
    readonly connection: JavisConnection,
    private readonly brain: JavisBrainPort = new UnconfiguredJavisBrain(),
    private readonly onClosed?: () => void,
  ) {}

  async connect(): Promise<void> {
    if (this.closed) throw new Error('Javis session is closed.');
    this.room.on(RoomEvent.TrackPublished, (publication, participant) => {
      if (
        /^user:[a-f\d]{24}$/.test(participant.identity) &&
        publication.kind === TrackKind.KIND_AUDIO
      )
        publication.setSubscribed(true);
    });
    this.room.on(
      RoomEvent.TrackSubscribed,
      (track, _publication, participant) => {
        if (
          track.kind !== TrackKind.KIND_AUDIO ||
          !/^user:[a-f\d]{24}$/.test(participant.identity)
        )
          return;
        const task = this.consume(track, participant.identity).catch(
          (error: unknown) => {
            if (!this.closed)
              console.error(
                JSON.stringify({
                  event: 'javis_audio_failed',
                  sessionId: this.connection.sessionId,
                  error: error instanceof Error ? error.name : 'unknown',
                }),
              );
          },
        );
        this.tasks.add(task);
        void task.finally(() => this.tasks.delete(task));
      },
    );
    this.room.on(RoomEvent.TrackUnsubscribed, (track) => {
      const reader = track.sid ? this.readers.get(track.sid) : undefined;
      if (reader) void reader.cancel().catch(() => undefined);
    });
    this.room.on(RoomEvent.Disconnected, () => {
      void this.close().catch((error: unknown) => {
        console.error(
          JSON.stringify({
            event: 'javis_close_failed',
            sessionId: this.connection.sessionId,
            error: error instanceof Error ? error.name : 'unknown',
          }),
        );
      });
    });
    await this.room.connect(this.connection.serverUrl, this.connection.token, {
      autoSubscribe: false,
      dynacast: false,
      dataStream: { maxPayloadByteLength: 16_384 },
    });
    if (this.closed) {
      await this.room.disconnect();
      throw new Error('Javis session closed while connecting.');
    }
    for (const participant of this.room.remoteParticipants.values()) {
      if (!/^user:[a-f\d]{24}$/.test(participant.identity)) continue;
      for (const publication of participant.trackPublications.values()) {
        if (publication.kind === TrackKind.KIND_AUDIO)
          publication.setSubscribed(true);
      }
    }
  }

  private async consume(
    track: RemoteTrack,
    participantIdentity: string,
  ): Promise<void> {
    const stream = new AudioStream(track, {
      sampleRate: 48_000,
      numChannels: 1,
      frameSizeMs: 20,
    });
    const reader = stream.getReader();
    const key = track.sid ?? participantIdentity;
    this.readers.set(key, reader);
    try {
      while (!this.closed) {
        const value = await reader.read();
        if (value.done) break;
        this.receivedFrames++;
        this.speakers.set(
          participantIdentity,
          (this.speakers.get(participantIdentity) ?? 0) + 1,
        );
        if (this.brain.connected)
          this.brain.receiveAudio({
            participantIdentity,
            receivedAt: Date.now(),
            pcm: value.value.data,
            sampleRate: value.value.sampleRate,
            channels: value.value.channels,
          });
      }
    } finally {
      this.readers.delete(key);
      reader.releaseLock();
    }
  }

  /** Future TTS/realtime output uses this same media path; accepts frames, never a provider URL. */
  async publishAudio(
    frames: AsyncIterable<AudioFrame>,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.closed || !this.room.localParticipant)
      throw new Error('Javis is not connected.');
    if (this.source) throw new Error('Javis is already speaking.');
    const source = new AudioSource(48_000, 1, 100);
    this.source = source;
    const track = LocalAudioTrack.createAudioTrack('javis-voice', source);
    this.output = track;
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;
    const abort = () => source.clearQueue();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await this.room.localParticipant.publishTrack(track, options);
      for await (const frame of frames) {
        if (this.closed || signal.aborted || this.controller.signal.aborted)
          break;
        if (
          frame.sampleRate !== 48_000 ||
          frame.channels !== 1 ||
          !Number.isInteger(frame.samplesPerChannel) ||
          frame.samplesPerChannel < 1 ||
          frame.samplesPerChannel > 4800 ||
          frame.data.length !== frame.samplesPerChannel
        )
          throw new Error('Expected bounded 48kHz mono PCM audio frames.');
        await source.captureFrame(frame);
      }
      if (!signal.aborted && !this.closed) await source.waitForPlayout();
    } finally {
      signal.removeEventListener('abort', abort);
      try {
        source.clearQueue();
        if (track.sid && this.room.isConnected)
          await this.room.localParticipant.unpublishTrack(track.sid);
      } finally {
        try {
          await track.close();
        } finally {
          try {
            await source.close();
          } finally {
            this.source = undefined;
            this.output = undefined;
          }
        }
      }
    }
  }

  stopSpeaking(): void {
    this.source?.clearQueue();
  }
  snapshot() {
    return {
      sessionId: this.connection.sessionId,
      connected: this.room.isConnected && !this.closed,
      brainConnected: this.brain.connected,
      receivedFrames: this.receivedFrames,
      speakers: Object.fromEntries(this.speakers),
    };
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.stopSpeaking();
    await Promise.allSettled(
      [...this.readers.values()].map((reader) => reader.cancel()),
    );
    try {
      await this.room.disconnect();
    } finally {
      await Promise.allSettled([...this.tasks]);
      try {
        await this.brain.close();
      } finally {
        this.onClosed?.();
      }
    }
  }
}
