import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type RemoteParticipant,
  type RemoteTrack,
} from '@livekit/rtc-node';
import { UnconfiguredJavisBrain, type JavisBrainPort } from './brain.port';
import { createCosineFadeOutFrame } from './tts/speak-pipeline';

export const JAVIS_VOICE_TOPIC = 'javis.voice.v1';
export const JAVIS_COMMAND_TOPIC = 'javis.cmd.v1';
export const MEETING_CHAT_TOPIC = 'meeting.chat.v1';
export const MEETING_HAND_ATTRIBUTE = 'meeting.hand';
const MAX_VOICE_DATA_BYTES = 14_000; // Strictly below 16,384-byte dataStream limit (O5.1)
const PERSISTENT_QUEUE_MS = 60; // 3 x 20ms frames for <=60ms barge-in drain (O3.3)
const IDLE_PRIMING_THRESHOLD_MS = 5_000; // 20ms silence priming after >5s idle (O3.2)

function isHumanMicrophoneAudioPublication(publication?: {
  kind?: unknown;
  source?: unknown;
}): boolean {
  if (!publication || publication.kind !== TrackKind.KIND_AUDIO) return false;
  // Strictly ignore screen-share tab/system audio so shared demos/videos never trigger Javis!
  if (
    TrackSource.SOURCE_SCREENSHARE_AUDIO !== undefined &&
    publication.source === TrackSource.SOURCE_SCREENSHARE_AUDIO
  ) {
    return false;
  }
  return true;
}

export interface JavisConnection {
  sessionId: string;
  roomName: string;
  serverUrl: string;
  token: string;
  meetingId?: string;
  projectId?: string;
  organizationId?: string;
  hostActorId?: string;
}

function truncateDataChannelPayload(
  payload: Record<string, unknown>,
): Uint8Array {
  const encoder = new TextEncoder();
  const raw = encoder.encode(JSON.stringify(payload));
  if (raw.byteLength <= MAX_VOICE_DATA_BYTES) return raw;

  // Compact citations/answer safely so packet never silently exceeds LiveKit 16KB cap (O5.1)
  const clone: Record<string, unknown> = { ...payload, truncated: true };
  if (Array.isArray(clone.citations)) {
    clone.citations = (clone.citations as Record<string, unknown>[])
      .slice(0, 6)
      .map((c) => ({
        ref: c.ref ?? c.n,
        provenance: c.provenance,
        tool: c.tool,
        doc_title:
          typeof c.doc_title === 'string' ? c.doc_title.slice(0, 100) : null,
        summary:
          typeof c.summary === 'string' ? c.summary.slice(0, 180) : undefined,
      }));
  }
  if (typeof clone.answer === 'string' && clone.answer.length > 3000) {
    clone.answer = `${clone.answer.slice(0, 2980)}…`;
  }
  const compact = encoder.encode(JSON.stringify(clone));
  if (compact.byteLength <= MAX_VOICE_DATA_BYTES) return compact;
  return encoder.encode(
    JSON.stringify({
      type: payload.type ?? 'turn',
      id: payload.id,
      scope: payload.scope,
      actorId: payload.actorId,
      answer:
        typeof payload.answer === 'string' ? payload.answer.slice(0, 1500) : '',
      truncated: true,
    }),
  );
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
  private persistentSource?: AudioSource;
  private persistentTrack?: LocalAudioTrack;
  private persistentPlayChain: Promise<void> = Promise.resolve();
  private lastSpokenAtMs = 0;
  private lastEmittedSample = 0;
  private activeScreenSharer: { identity: string; name?: string } | null = null;
  private closed = false;
  private receivedFrames = 0;
  private readonly speakers = new Map<string, number>();
  constructor(
    readonly connection: JavisConnection,
    private readonly brain: JavisBrainPort = new UnconfiguredJavisBrain(),
    private readonly onClosed?: () => void,
  ) {
    this.brain.attachSessionTransport?.({
      sessionId: this.connection.sessionId,
      speakFrames: (frames, signal) => this.speakFrames(frames, signal),
      stopSpeaking: () => this.stopSpeaking(),
      publishVoiceData: (payload, destinationIdentities) =>
        this.publishVoiceData(payload, destinationIdentities),
    });
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('Javis session is closed.');
    this.room.on(RoomEvent.TrackPublished, (publication, participant) => {
      if (!/^user:[a-f\d]{24}$/.test(participant.identity)) return;
      if (isHumanMicrophoneAudioPublication(publication)) {
        publication.setSubscribed(true);
      }
      if (
        TrackSource.SOURCE_SCREENSHARE !== undefined &&
        publication.source === TrackSource.SOURCE_SCREENSHARE
      ) {
        this.activeScreenSharer = {
          identity: participant.identity,
          name: participant.name,
        };
        this.syncRoomSignals();
      }
    });
    if (RoomEvent.TrackUnpublished) {
      this.room.on(RoomEvent.TrackUnpublished, (publication, participant) => {
        if (
          TrackSource.SOURCE_SCREENSHARE !== undefined &&
          publication.source === TrackSource.SOURCE_SCREENSHARE &&
          this.activeScreenSharer?.identity === participant.identity
        ) {
          this.activeScreenSharer = null;
          this.syncRoomSignals();
        }
      });
    }
    this.room.on(
      RoomEvent.TrackSubscribed,
      (track, publication, participant) => {
        if (
          track.kind !== TrackKind.KIND_AUDIO ||
          !/^user:[a-f\d]{24}$/.test(participant.identity) ||
          (TrackSource.SOURCE_SCREENSHARE_AUDIO !== undefined &&
            publication?.source === TrackSource.SOURCE_SCREENSHARE_AUDIO)
        )
          return;
        const task = this.consume(
          track,
          participant.identity,
          participant.name,
        ).catch((error: unknown) => {
          if (!this.closed)
            console.error(
              JSON.stringify({
                event: 'javis_audio_failed',
                sessionId: this.connection.sessionId,
                error: error instanceof Error ? error.name : 'unknown',
              }),
            );
        });
        this.tasks.add(task);
        void task.finally(() => this.tasks.delete(task));
      },
    );
    this.room.on(RoomEvent.TrackUnsubscribed, (track) => {
      const reader = track.sid ? this.readers.get(track.sid) : undefined;
      if (reader) void reader.cancel().catch(() => undefined);
    });
    if (RoomEvent.ParticipantConnected) {
      this.room.on(RoomEvent.ParticipantConnected, () => {
        this.syncRoomParticipants();
        this.syncRoomSignals();
      });
    }
    if (RoomEvent.ParticipantDisconnected) {
      this.room.on(
        RoomEvent.ParticipantDisconnected,
        (participant: RemoteParticipant) => {
          if (participant?.identity) {
            this.brain.removeParticipant?.(participant.identity);
            if (this.activeScreenSharer?.identity === participant.identity) {
              this.activeScreenSharer = null;
            }
          }
          this.syncRoomParticipants();
          this.syncRoomSignals();
        },
      );
    }
    if (RoomEvent.ParticipantAttributesChanged) {
      this.room.on(RoomEvent.ParticipantAttributesChanged, () => {
        this.syncRoomSignals();
      });
    }
    if (RoomEvent.DataReceived) {
      this.room.on(
        RoomEvent.DataReceived,
        (
          payload: Uint8Array,
          participant?: RemoteParticipant,
          _kind?: unknown,
          topic?: string,
        ) => {
          // O5.2: Trust ONLY SFU-verified canonical human participant identities!
          if (
            this.closed ||
            !participant?.identity ||
            !/^user:[a-f\d]{24}$/.test(participant.identity) ||
            payload.byteLength > 10_000
          ) {
            return;
          }
          if (topic === JAVIS_COMMAND_TOPIC && payload.byteLength <= 8_192) {
            try {
              const parsed: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(payload),
              );
              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
              ) {
                this.brain.receiveDataCommand?.({
                  participantIdentity: participant.identity,
                  participantName: participant.name,
                  payload: parsed as Record<string, unknown>,
                });
              }
            } catch {
              // Malformed untrusted client packet is ignored cleanly.
            }
            return;
          }
          if (topic === MEETING_CHAT_TOPIC) {
            try {
              const parsed: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(payload),
              );
              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
              ) {
                const msg = parsed as Record<string, unknown>;
                if (
                  typeof msg.id === 'string' &&
                  msg.id.length > 0 &&
                  msg.id.length <= 100 &&
                  typeof msg.content === 'string' &&
                  msg.content.trim().length > 0 &&
                  msg.content.length <= 2000 &&
                  typeof msg.sentAt === 'number' &&
                  Number.isFinite(msg.sentAt)
                ) {
                  this.brain.receiveMeetingChat?.({
                    participantIdentity: participant.identity,
                    participantName: participant.name,
                    messageId: msg.id,
                    content: msg.content.trim(),
                    sentAt: msg.sentAt,
                  });
                }
              }
            } catch {
              // Malformed meeting chat packet is ignored cleanly.
            }
          }
        },
      );
    }
    if (RoomEvent.Reconnecting) {
      this.room.on(RoomEvent.Reconnecting, () => {
        console.warn(
          JSON.stringify({
            event: 'javis_room_reconnecting',
            sessionId: this.connection.sessionId,
          }),
        );
      });
    }
    if (RoomEvent.Reconnected) {
      this.room.on(RoomEvent.Reconnected, () => {
        console.log(
          JSON.stringify({
            event: 'javis_room_reconnected',
            sessionId: this.connection.sessionId,
          }),
        );
        this.subscribeExistingHumanMicrophones();
        this.syncRoomParticipants();
        this.syncRoomSignals();
      });
    }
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
    this.subscribeExistingHumanMicrophones();
    this.syncRoomParticipants();
    this.syncRoomSignals();
  }

  private subscribeExistingHumanMicrophones(): void {
    for (const participant of this.room.remoteParticipants.values()) {
      if (!/^user:[a-f\d]{24}$/.test(participant.identity)) continue;
      for (const publication of participant.trackPublications.values()) {
        if (isHumanMicrophoneAudioPublication(publication)) {
          publication.setSubscribed(true);
        }
        if (
          TrackSource.SOURCE_SCREENSHARE !== undefined &&
          publication.source === TrackSource.SOURCE_SCREENSHARE
        ) {
          this.activeScreenSharer = {
            identity: participant.identity,
            name: participant.name,
          };
        }
      }
    }
  }

  private syncRoomSignals(): void {
    const raisedHands: Array<{ identity: string; name?: string }> = [];
    for (const p of this.room.remoteParticipants.values()) {
      if (!/^user:[a-f\d]{24}$/i.test(p.identity)) continue;
      const attrs = (p as { attributes?: Record<string, string> }).attributes;
      if (attrs?.[MEETING_HAND_ATTRIBUTE] === 'raised') {
        raisedHands.push({ identity: p.identity, name: p.name });
      }
    }
    this.brain.syncRoomSignals?.({
      activeScreenSharer: this.activeScreenSharer,
      raisedHands,
    });
  }

  private syncRoomParticipants(): void {
    const list: Array<{ identity: string; name?: string }> = [];
    for (const p of this.room.remoteParticipants.values()) {
      if (/^user:[a-f\d]{24}$/i.test(p.identity)) {
        list.push({ identity: p.identity, name: p.name });
      }
    }
    this.brain.syncRoomParticipants?.(list);
  }

  private async consume(
    track: RemoteTrack,
    participantIdentity: string,
    participantName?: string,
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
            participantName,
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

  /**
   * Persistent zero-renegotiation 48kHz mono PCM voice playout (O3.2, O3.3, O4.5):
   * publishes `javis-voice` once per room session, injects 20ms priming frame after >5s idle,
   * serializes micro-fillers & verified answers cleanly, and drains within <=60ms on abort.
   */
  async speakFrames(
    frames: AsyncIterable<Int16Array>,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.closed || !this.room.localParticipant) {
      throw new Error('Javis is not connected.');
    }
    const run = this.persistentPlayChain
      .catch(() => undefined)
      .then(async () => {
        if (this.closed || signal.aborted || this.controller.signal.aborted) {
          return;
        }
        const source = await this.ensurePersistentTrack();
        const onAbort = () => this.softClearSource(source);
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const now = Date.now();
          if (now - this.lastSpokenAtMs > IDLE_PRIMING_THRESHOLD_MS) {
            const silence = new Int16Array(960);
            await source.captureFrame(
              new AudioFrame(silence, 48_000, 1, silence.length),
            );
          }
          for await (const pcm of frames) {
            if (
              this.closed ||
              signal.aborted ||
              this.controller.signal.aborted
            ) {
              break;
            }
            if (pcm.length < 1 || pcm.length > 4_800) {
              throw new Error('Expected bounded 48kHz mono PCM audio frames.');
            }
            this.lastEmittedSample = pcm[pcm.length - 1] ?? 0;
            await source.captureFrame(
              new AudioFrame(pcm, 48_000, 1, pcm.length),
            );
            this.lastSpokenAtMs = Date.now();
          }
          if (!signal.aborted && !this.closed) {
            await source.waitForPlayout();
            this.lastEmittedSample = 0;
            this.lastSpokenAtMs = Date.now();
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      });
    this.persistentPlayChain = run;
    await run;
  }

  private async ensurePersistentTrack(): Promise<AudioSource> {
    if (this.persistentSource && this.persistentTrack) {
      return this.persistentSource;
    }
    if (!this.room.localParticipant) {
      throw new Error('Javis is not connected.');
    }
    const source = new AudioSource(48_000, 1, PERSISTENT_QUEUE_MS);
    const track = LocalAudioTrack.createAudioTrack('javis-voice', source);
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;
    try {
      await this.room.localParticipant.publishTrack(track, options);
      this.persistentSource = source;
      this.persistentTrack = track;
      return source;
    } catch (err) {
      await track.close().catch(() => undefined);
      await source.close().catch(() => undefined);
      throw err;
    }
  }

  async publishVoiceData(
    payload: Record<string, unknown>,
    destinationIdentities?: string[],
  ): Promise<void> {
    if (
      this.closed ||
      !this.room.isConnected ||
      !this.room.localParticipant ||
      typeof this.room.localParticipant.publishData !== 'function'
    ) {
      return;
    }
    const bytes = truncateDataChannelPayload(payload);
    await this.room.localParticipant.publishData(bytes, {
      reliable: true,
      topic: JAVIS_VOICE_TOPIC,
      ...(destinationIdentities && destinationIdentities.length > 0
        ? { destination_identities: destinationIdentities }
        : {}),
    });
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

  private softClearSource(source: AudioSource): void {
    source.clearQueue();
    const last = this.lastEmittedSample;
    this.lastEmittedSample = 0;
    if (last !== 0 && !this.closed) {
      const fade = createCosineFadeOutFrame(last, 720); // 15ms cosine fade-out
      void source
        .captureFrame(new AudioFrame(fade, 48_000, 1, fade.length))
        .catch(() => undefined);
    }
  }

  stopSpeaking(): void {
    this.source?.clearQueue();
    if (this.persistentSource) {
      this.softClearSource(this.persistentSource);
    }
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
    const pTrack = this.persistentTrack;
    const pSource = this.persistentSource;
    this.persistentTrack = undefined;
    this.persistentSource = undefined;
    if (pTrack?.sid && this.room.isConnected && this.room.localParticipant) {
      await this.room.localParticipant
        .unpublishTrack(pTrack.sid)
        .catch(() => undefined);
    }
    if (pTrack) await pTrack.close().catch(() => undefined);
    if (pSource) await pSource.close().catch(() => undefined);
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
