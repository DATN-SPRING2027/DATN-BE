import {
  AudioSource,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  type AudioFrame,
} from '@livekit/rtc-node';
import { JavisSession } from './javis.session';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate as settle } from 'node:timers/promises';

jest.mock('dotenv/config', () => ({}));

jest.mock('@livekit/rtc-node', () => ({
  Room: jest.fn(),
  AudioFrame: jest.fn(
    (
      data: Int16Array,
      sampleRate: number,
      channels: number,
      samplesPerChannel: number,
    ) => ({ data, sampleRate, channels, samplesPerChannel }),
  ),
  AudioSource: jest.fn(),
  LocalAudioTrack: { createAudioTrack: jest.fn() },
  TrackPublishOptions: jest.fn(),
  TrackSource: {
    SOURCE_MICROPHONE: 1,
    SOURCE_SCREENSHARE: 3,
    SOURCE_SCREENSHARE_AUDIO: 4,
  },
  TrackKind: { KIND_AUDIO: 1, KIND_VIDEO: 2 },
  RoomEvent: {
    TrackPublished: 'trackPublished',
    TrackUnpublished: 'trackUnpublished',
    TrackSubscribed: 'trackSubscribed',
    TrackUnsubscribed: 'trackUnsubscribed',
    ParticipantConnected: 'participantConnected',
    ParticipantDisconnected: 'participantDisconnected',
    ParticipantAttributesChanged: 'participantAttributesChanged',
    DataReceived: 'dataReceived',
    Reconnecting: 'reconnecting',
    Reconnected: 'reconnected',
    Disconnected: 'disconnected',
  },
}));

function fixture() {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const room = {
    isConnected: true,
    remoteParticipants: new Map(),
    on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
    }),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    localParticipant: {
      publishTrack: jest.fn().mockResolvedValue(undefined),
      unpublishTrack: jest.fn().mockResolvedValue(undefined),
      publishData: jest.fn().mockResolvedValue(undefined),
    },
  };
  jest.mocked(Room).mockReturnValue(room as unknown as Room);
  const source = {
    clearQueue: jest.fn(),
    captureFrame: jest.fn().mockResolvedValue(undefined),
    waitForPlayout: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
  };
  jest.mocked(AudioSource).mockReturnValue(source as unknown as AudioSource);
  const track = {
    sid: 'track-id',
    close: jest.fn().mockResolvedValue(undefined),
  };
  jest
    .spyOn(LocalAudioTrack, 'createAudioTrack')
    .mockReturnValue(track as unknown as LocalAudioTrack);
  const brain = {
    connected: false,
    respond: jest.fn(),
    receiveAudio: jest.fn(),
    receiveMeetingChat: jest.fn(),
    syncRoomSignals: jest.fn(),
    syncRoomParticipants: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
  };
  const onClosed = jest.fn();
  const session = new JavisSession(
    {
      sessionId: 'session-id',
      roomName: 'meet-test',
      serverUrl: 'ws://localhost:7880',
      token: 'test-only-token',
    },
    brain,
    onClosed,
  );
  return { session, room, source, track, brain, onClosed, handlers };
}

describe('Javis transport lifecycle', () => {
  beforeEach(() => jest.clearAllMocks());

  it('disconnects and rejects a connection that completes after close', async () => {
    const f = fixture();
    f.room.isConnected = false;
    let finishConnect!: () => void;
    f.room.connect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishConnect = () => {
            f.room.isConnected = true;
            resolve();
          };
        }),
    );
    let nativeDisconnects = 0;
    f.room.disconnect.mockImplementation(() => {
      if (f.room.isConnected) nativeDisconnects++;
      f.room.isConnected = false;
      return Promise.resolve();
    });
    const connecting = f.session.connect();
    const rejected = expect(connecting).rejects.toThrow('closed');
    await f.session.close();
    finishConnect();
    await rejected;
    expect(nativeDisconnects).toBe(1);
    expect(f.room.isConnected).toBe(false);
    expect(f.onClosed).toHaveBeenCalledTimes(1);
  });

  it('rejects connect on an already-closed session before native connection', async () => {
    const f = fixture();
    await f.session.close();
    await expect(f.session.connect()).rejects.toThrow('closed');
    expect(f.room.connect).not.toHaveBeenCalled();
  });

  it('subscribes only to audio from a canonical human identity', async () => {
    const f = fixture();
    await f.session.connect();
    const subscribe = jest.fn();
    const published = f.handlers.get(RoomEvent.TrackPublished)!;
    published(
      { kind: TrackKind.KIND_VIDEO, setSubscribed: subscribe },
      { identity: `user:${'a'.repeat(24)}` },
    );
    published(
      { kind: TrackKind.KIND_AUDIO, setSubscribed: subscribe },
      { identity: 'user:forged' },
    );
    expect(subscribe).not.toHaveBeenCalled();
    published(
      { kind: TrackKind.KIND_AUDIO, setSubscribed: subscribe },
      { identity: `user:${'a'.repeat(24)}` },
    );
    expect(subscribe).toHaveBeenCalledWith(true);
    expect(f.room.connect).toHaveBeenCalledWith(
      'ws://localhost:7880',
      'test-only-token',
      expect.objectContaining({ autoSubscribe: false }),
    );
    await f.session.close();
  });

  it.each([0, -1, 4801, Number.NaN, 1.5])(
    'rejects an invalid PCM frame size %p before capture and releases output',
    async (samplesPerChannel) => {
      const f = fixture();
      async function* frames() {
        yield await Promise.resolve({
          sampleRate: 48_000,
          channels: 1,
          samplesPerChannel,
          data: new Int16Array(1),
        } as AudioFrame);
      }
      await expect(
        f.session.publishAudio(frames(), new AbortController().signal),
      ).rejects.toThrow('Expected bounded');
      expect(f.source.captureFrame).not.toHaveBeenCalled();
      expect(f.track.close).toHaveBeenCalled();
      expect(f.source.close).toHaveBeenCalled();
      await f.session.close();
    },
  );

  it('closes the brain and releases the session even when disconnect fails', async () => {
    const f = fixture();
    f.room.disconnect.mockRejectedValue(new Error('native disconnect failed'));
    await expect(f.session.close()).rejects.toThrow('native disconnect failed');
    expect(f.brain.close).toHaveBeenCalledTimes(1);
    expect(f.onClosed).toHaveBeenCalledTimes(1);
  });

  it.each(['unpublish', 'track', 'source'])(
    'releases every output resource and permits another output after %s cleanup fails',
    async (failure) => {
      const f = fixture();
      const error = new Error(`${failure} cleanup failed`);
      if (failure === 'unpublish')
        f.room.localParticipant.unpublishTrack.mockRejectedValueOnce(error);
      if (failure === 'track') f.track.close.mockRejectedValueOnce(error);
      if (failure === 'source') f.source.close.mockRejectedValueOnce(error);
      async function* frames() {
        yield await Promise.resolve({
          sampleRate: 48_000,
          channels: 1,
          samplesPerChannel: 960,
          data: new Int16Array(960),
        } as AudioFrame);
      }
      await expect(
        f.session.publishAudio(frames(), new AbortController().signal),
      ).rejects.toThrow(error);
      expect(f.track.close).toHaveBeenCalledTimes(1);
      expect(f.source.close).toHaveBeenCalledTimes(1);
      await expect(
        f.session.publishAudio(frames(), new AbortController().signal),
      ).resolves.toBeUndefined();
      await f.session.close();
    },
  );

  it('O3.2 & O3.3 & O5.4: reuses one persistent LocalAudioTrack across utterances, primes after >5s idle, and sends snake_case destination_identities for PRIVATE data', async () => {
    const f = fixture();
    await f.session.connect();

    async function* utterance() {
      await Promise.resolve();
      yield new Int16Array(960).fill(500);
    }

    // 1st utterance after cold idle -> 1 priming silence frame + 1 speech frame = 2 captureFrame calls, 1 publishTrack
    await f.session.speakFrames(utterance(), new AbortController().signal);
    expect(f.room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    expect(f.source.captureFrame).toHaveBeenCalledTimes(2);

    // Immediate 2nd utterance (<5s idle) -> 0 priming frames + 1 speech frame = 3 total captureFrame calls, STILL 1 publishTrack!
    await f.session.speakFrames(utterance(), new AbortController().signal);
    expect(f.room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    expect(f.source.captureFrame).toHaveBeenCalledTimes(3);

    // Private unicast DataChannel packet uses exact @livekit/rtc-node snake_case `destination_identities`
    await f.session.publishVoiceData(
      { type: 'turn', scope: 'PRIVATE', answer: 'Riêng tư' },
      ['user:aaaaaaaaaaaaaaaaaaaaaaaa'],
    );
    expect(f.room.localParticipant.publishData).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.objectContaining({
        reliable: true,
        topic: 'javis.voice.v1',
        destination_identities: ['user:aaaaaaaaaaaaaaaaaaaaaaaa'],
      }),
    );

    await f.session.close();
    expect(f.room.localParticipant.unpublishTrack).toHaveBeenCalledWith(
      'track-id',
    );
  });

  it('Meet AI v2 P1: ignores SOURCE_SCREEN_SHARE_AUDIO, forwards meeting.chat.v1 & room signals, and applies 15ms soft fade-out on barge-in', async () => {
    const f = fixture();
    await f.session.connect();
    const userId = `user:${'b'.repeat(24)}`;

    // 1. Screen-share tab audio MUST NOT be subscribed!
    const subscribeScreenAudio = jest.fn();
    const published = f.handlers.get(RoomEvent.TrackPublished)!;
    published(
      {
        kind: TrackKind.KIND_AUDIO,
        source: 4,
        setSubscribed: subscribeScreenAudio,
      },
      { identity: userId, name: 'Thắng' },
    );
    expect(subscribeScreenAudio).not.toHaveBeenCalled();

    // 2. Screen-share video publication updates activeScreenSharer signal
    published(
      { kind: TrackKind.KIND_VIDEO, source: 3, setSubscribed: jest.fn() },
      { identity: userId, name: 'Thắng' },
    );
    expect(f.brain.syncRoomSignals).toHaveBeenLastCalledWith({
      activeScreenSharer: { identity: userId, name: 'Thắng' },
      raisedHands: [],
    });

    // 3. Meeting text chat topic is forwarded into brain context
    const onData = f.handlers.get(RoomEvent.DataReceived)!;
    const chatPacket = new TextEncoder().encode(
      JSON.stringify({
        id: 'chat-1',
        content: 'Link tài liệu KMS: https://example.test/kms',
        sentAt: 1700000000000,
      }),
    );
    onData(
      chatPacket,
      { identity: userId, name: 'Thắng' },
      undefined,
      'meeting.chat.v1',
    );
    expect(f.brain.receiveMeetingChat).toHaveBeenCalledWith({
      participantIdentity: userId,
      participantName: 'Thắng',
      messageId: 'chat-1',
      content: 'Link tài liệu KMS: https://example.test/kms',
      sentAt: 1700000000000,
    });

    // 4. Barge-in stopSpeaking emits a 15ms cosine fade-out frame after clearQueue
    const abortCtrl = new AbortController();
    let hold!: () => void;
    async function* longUtterance() {
      yield new Int16Array(960).fill(8000);
      await new Promise<void>((r) => {
        hold = r;
      });
    }
    const speakPromise = f.session.speakFrames(
      longUtterance(),
      abortCtrl.signal,
    );
    await settle();
    const callsBeforeStop = f.source.captureFrame.mock.calls.length;
    abortCtrl.abort();
    hold();
    await speakPromise;
    expect(f.source.clearQueue).toHaveBeenCalled();
    expect(f.source.captureFrame.mock.calls.length).toBeGreaterThan(
      callsBeforeStop,
    );
    const fadeArgs = f.source.captureFrame.mock.calls.at(-1) as
      [AudioFrame] | undefined;
    const fadeCall = fadeArgs?.[0];
    expect(fadeCall?.data[0]).toBeGreaterThan(7900);
    expect(fadeCall?.data[719]).toBe(0);

    // 5. Reconnected event does NOT close the session
    const onReconnected = f.handlers.get(RoomEvent.Reconnected)!;
    onReconnected();
    expect(f.session.snapshot().connected).toBe(true);

    await f.session.close();
  });
});

describe('Javis worker admission lifecycle', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  function worker() {
    process.env.JAVIS_WORKER_SECRET = 'w'.repeat(32);
    process.env.JAVIS_WORKER_HOST = '127.0.0.1';
    process.env.JAVIS_WORKER_PORT = '7890';
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    const server = { listen: jest.fn(), close: jest.fn() };
    let handle!: (req: IncomingMessage, res: ServerResponse) => void;
    let connect!: jest.SpiedFunction<JavisSession['connect']>;
    const previousSignals = new Set(process.listeners('SIGTERM'));
    const previousInterrupts = new Set(process.listeners('SIGINT'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(http, 'createServer').mockImplementation((listener) => {
      handle = listener as typeof handle;
      return server as unknown as http.Server;
    });
    jest.isolateModules(() => {
      const { JavisSession: Session } =
        jest.requireActual<typeof import('./javis.session')>('./javis.session');
      connect = jest
        .spyOn(Session.prototype, 'connect')
        .mockResolvedValue(undefined);
      jest.spyOn(Session.prototype, 'close').mockResolvedValue(undefined);
      jest.spyOn(Session.prototype, 'snapshot').mockReturnValue({
        sessionId: 'test',
        connected: true,
        brainConnected: false,
        receivedFrames: 0,
        speakers: {},
      });
      jest.requireActual('./main');
    });
    const shutdown = process
      .listeners('SIGTERM')
      .find((listener) => !previousSignals.has(listener))!;
    process.removeListener('SIGTERM', shutdown);
    for (const listener of process.listeners('SIGINT'))
      if (!previousInterrupts.has(listener))
        process.removeListener('SIGINT', listener);

    function config(id: string) {
      return {
        sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        roomName: `meet-${id}`,
        serverUrl: 'ws://127.0.0.1:7880',
        token: 'test-only-token',
      };
    }
    function request(method: string, path: string, stream?: Readable) {
      const id = path.split('/').at(-1)!;
      const req = Object.assign(
        stream ?? Readable.from([Buffer.from(JSON.stringify(config(id)))]),
        {
          method,
          url: path,
          headers: { authorization: `Bearer ${'w'.repeat(32)}` },
        },
      );
      return new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve) => {
          const response = {
            statusCode: 200,
            setHeader: jest.fn(),
            end: (payload: string) => {
              resolve({
                status: response.statusCode,
                body: JSON.parse(payload) as Record<string, unknown>,
              });
            },
          };
          handle(req as IncomingMessage, response as unknown as ServerResponse);
        },
      );
    }
    return { request, connect, shutdown, server, config };
  }

  it('admits only one of two different rooms racing for slot 32', async () => {
    const f = worker();
    const id = (index: number) => index.toString(16).padStart(24, '0');
    for (let i = 1; i <= 31; i++)
      expect((await f.request('PUT', `/sessions/${id(i)}`)).status).toBe(200);
    const results = await Promise.all([
      f.request('PUT', `/sessions/${id(32)}`),
      f.request('PUT', `/sessions/${id(33)}`),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 503]);
    expect((await f.request('GET', '/health')).body.sessions).toBe(32);
    expect(f.connect).toHaveBeenCalledTimes(32);
  });

  it('rejects new and body-pending PUTs after shutdown begins', async () => {
    const f = worker();
    const id = 'a'.repeat(24);
    const body = new PassThrough();
    const pending = f.request('PUT', `/sessions/${id}`, body);
    await settle();
    f.shutdown('SIGTERM');
    expect((await f.request('PUT', `/sessions/${'b'.repeat(24)}`)).status).toBe(
      503,
    );
    body.end(JSON.stringify(f.config(id)));
    expect((await pending).status).toBe(503);
    expect(f.connect).not.toHaveBeenCalled();
    expect((await f.request('GET', '/health')).body.sessions).toBe(0);
    expect(f.server.close).toHaveBeenCalledTimes(1);
  });
});
