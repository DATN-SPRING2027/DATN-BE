import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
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
  dispose,
} from '@livekit/rtc-node';

const require = createRequire(import.meta.url);
const {
  MeetingConfig,
} = require('../../dist/services/meeting/meeting.config.js');
const {
  MeetingMedia,
} = require('../../dist/services/meeting/meeting.media.js');
const {
  JavisSession,
} = require('../../dist/services/meeting/javis/javis.session.js');
const {
  MAX_HUMAN_PARTICIPANTS,
} = require('../../dist/services/meeting/meeting.types.js');
const config = new MeetingConfig();
assert.ok(
  ['127.0.0.1', 'localhost', '[::1]'].includes(
    new URL(config.serverUrl).hostname,
  ),
  'Run media integration only against disposable local LiveKit',
);
const media = new MeetingMedia(config);
const id = randomBytes(12).toString('hex');
const roomName = `meet-${id}`;
const humans = [],
  readers = [];
let javis, source, track;
let returnedFrames = 0;
let oldToken;

async function until(predicate, label) {
  const deadline = Date.now() + 12_000;
  while (!predicate() && Date.now() < deadline) await delay(50);
  assert.ok(predicate(), label);
}

async function* tone(frames = 60) {
  for (let index = 0; index < frames; index++) {
    const frame = AudioFrame.create(48_000, 1, 960);
    for (let sample = 0; sample < frame.data.length; sample++)
      frame.data[sample] = Math.round(
        Math.sin(2 * Math.PI * 440 * ((index * 960 + sample) / 48_000)) * 3000,
      );
    yield frame;
  }
}

try {
  await media.ensureRoom(roomName);
  for (let i = 0; i < MAX_HUMAN_PARTICIPANTS; i++) {
    const room = new Room();
    humans.push(room);
    const token = await media.token(
      roomName,
      `user:${randomBytes(12).toString('hex')}`,
      `Media test ${i + 1}`,
    );
    if (i === 0) {
      oldToken = token;
      room.on(RoomEvent.TrackSubscribed, (remote, _pub, participant) => {
        if (
          participant.identity !== 'javis' ||
          remote.kind !== TrackKind.KIND_AUDIO
        )
          return;
        const reader = new AudioStream(remote, {
          sampleRate: 48_000,
          numChannels: 1,
        }).getReader();
        readers.push(reader);
        void (async () => {
          while (true) {
            const item = await reader.read();
            if (item.done) break;
            returnedFrames++;
          }
        })().catch(() => undefined);
      });
    }
    await room.connect(config.serverUrl, token, {
      autoSubscribe: i === 0,
      dynacast: false,
    });
  }
  assert.equal(
    (await media.participants(roomName)).filter((p) => !p.isAgent).length,
    MAX_HUMAN_PARTICIPANTS,
  );
  const seventh = new Room();
  humans.push(seventh);
  const seventhToken = await media.token(
    roomName,
    `user:${randomBytes(12).toString('hex')}`,
    'Over capacity',
  );
  await assert.rejects(
    () => seventh.connect(config.serverUrl, seventhToken),
    'An additional human must be rejected without Javis',
  );

  javis = new JavisSession({
    sessionId: randomUUID(),
    roomName,
    serverUrl: config.serverUrl,
    token: await media.token(roomName, 'javis', 'Javis', true),
  });
  await javis.connect();
  const actual = await media.participants(roomName);
  assert.equal(actual.length, MAX_HUMAN_PARTICIPANTS + 1);
  assert.equal(actual.filter((p) => p.isAgent).length, 1);
  assert.equal(javis.snapshot().brainConnected, false);
  await assert.rejects(
    () => seventh.connect(config.serverUrl, seventhToken),
    'An additional human must also be rejected with Javis',
  );

  source = new AudioSource(48_000, 1, 100);
  track = LocalAudioTrack.createAudioTrack('human-media-test', source);
  const options = new TrackPublishOptions();
  options.source = TrackSource.SOURCE_MICROPHONE;
  await humans[0].localParticipant.publishTrack(track, options);
  await delay(500);
  for await (const frame of tone()) await source.captureFrame(frame);
  await source.waitForPlayout();
  await until(
    () => javis.snapshot().receivedFrames > 0,
    'Javis must receive real decoded human audio',
  );
  await javis.publishAudio(tone(), new AbortController().signal);
  await until(
    () => returnedFrames > 0,
    'A human must receive Javis published PCM audio',
  );

  const report = {
    status: 'passed',
    hardHumanCapacity: MAX_HUMAN_PARTICIPANTS,
    agentKindExcludedFromCapacity: true,
    humanToJavisFrames: javis.snapshot().receivedFrames,
    javisToHumanFrames: returnedFrames,
    brainConnected: false,
  };
  oldToken = await media.token(
    roomName,
    'user:' + randomBytes(12).toString('hex'),
    'Valid old token probe',
  );
  assert.ok(
    JSON.parse(Buffer.from(oldToken.split('.')[1], 'base64url').toString())
      .exp >
      Date.now() / 1000,
    'probe token must still be valid',
  );
  await media.closeRoom(roomName);
  const rejoin = new Room();
  humans.push(rejoin);
  await assert.rejects(
    () => rejoin.connect(config.serverUrl, oldToken),
    'Old valid token must not recreate deleted room',
  );
  console.log(
    JSON.stringify({ ...report, oldTokenCannotRecreateEndedRoom: true }),
  );
} finally {
  await Promise.allSettled(readers.map((reader) => reader.cancel()));
  await javis?.close();
  await Promise.allSettled(humans.map((room) => room.disconnect()));
  await track?.close();
  await source?.close();
  await media.closeRoom(roomName);
  dispose();
}
