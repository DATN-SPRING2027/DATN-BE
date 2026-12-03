import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFile, readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  Room,
  RoomEvent,
  AudioSource,
  AudioFrame,
  AudioStream,
  VideoSource,
  VideoFrame,
  VideoStream,
  VideoBufferType,
  VideoCodec,
  LocalAudioTrack,
  LocalVideoTrack,
  TrackPublishOptions,
  TrackSource,
  TrackKind,
  dispose,
} from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

const require = createRequire(import.meta.url);
const {
  MeetingConfig,
} = require('../../dist/services/meeting/meeting.config.js');
const config = new MeetingConfig();
assert.ok(
  ['127.0.0.1', 'localhost', '[::1]'].includes(
    new URL(config.serverUrl).hostname,
  ),
  'Disposable loopback LiveKit only',
);
const count = Number(process.env.MEETING_LOAD_PARTICIPANTS || 10);
const durationSeconds = Number(process.env.MEETING_LOAD_SECONDS || 120);
assert.ok(Number.isInteger(count) && count >= 2 && count <= 50);
assert.ok(
  Number.isInteger(durationSeconds) &&
    durationSeconds >= 10 &&
    durationSeconds <= 600,
);
const subscriptionMode =
  process.env.MEETING_LOAD_VISIBLE_CAMERAS === undefined
    ? 'all-to-all'
    : 'visible-cameras';
const visibleCameras =
  subscriptionMode === 'all-to-all'
    ? count - 1
    : Number(process.env.MEETING_LOAD_VISIBLE_CAMERAS);
assert.ok(
  Number.isInteger(visibleCameras) &&
    visibleCameras >= 1 &&
    visibleCameras < count,
  'Visible cameras must be an integer from 1 to participants minus 1',
);
const visiblePublishers = (receiver) =>
  Array.from(
    { length: visibleCameras },
    (_, offset) => (receiver + offset + 1) % count,
  );
const workerIndex =
  process.env.MEETING_LOAD_WORKER_INDEX === undefined
    ? null
    : Number(process.env.MEETING_LOAD_WORKER_INDEX);
assert.ok(
  workerIndex === null ||
    (Number.isInteger(workerIndex) && workerIndex >= 0 && workerIndex < count),
);
const indices =
  workerIndex === null
    ? Array.from({ length: count }, (_, i) => i)
    : [workerIndex];
const expectedVideoRoutes = indices.flatMap((receiver) =>
  visiblePublishers(receiver).map(
    (publisher) => `${receiver}:load-${publisher}`,
  ),
);
const expectedAudioRoutes = indices.flatMap((receiver) =>
  Array.from({ length: count }, (_, publisher) => publisher)
    .filter((publisher) => publisher !== receiver)
    .map((publisher) => `${receiver}:load-${publisher}`),
);
const name =
  process.env.MEETING_LOAD_ROOM ||
  `meet-load-${randomBytes(12).toString('hex')}`;
assert.match(name, /^meet-load-[a-f0-9]{24}$/);
const client = new RoomServiceClient(
  config.apiUrl,
  config.apiKey,
  config.apiSecret,
);
const rooms = [],
  sources = [],
  tracks = [],
  readers = [],
  tasks = [],
  errors = [],
  videoCounts = new Map(),
  audioCounts = new Map(),
  audioSeconds = new Map(),
  latency = [],
  rtt = [],
  routeLatency = new Map(),
  lastVideoAt = new Map();
const pending = new Map();
const readerRecords = new Map();
const maximumReaderRecords =
  (expectedVideoRoutes.length + expectedAudioRoutes.length) * 2;
const maximumReaderEvents = 8;
const diagnosticTapsEnabled = process.env.MEETING_LOAD_DIAGNOSTIC_TAPS === '1';
let diagnosticTap;
let diagnosticTapReader;
let diagnosticSnapshotTask;
let readerRecordOverflow = 0;
let registryBeforeMeasurement;
const width = 640,
  height = 360,
  fps = 15,
  audioFrameSizeMs = 20,
  modulus = 2 ** 24;
const timestampDecoderStrategy = 'direct-I420-data-with-conversion-fallback';
const runtimeSampleIntervalMs = 5000;
const maximumRuntimeSamples =
  Math.ceil(((durationSeconds + 180) * 1000) / runtimeSampleIntervalMs) + 2;
const runtimeStarted = performance.now();
const runtimeSamples = [];
const memoryPeaks = { rss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 };
const eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 });
let eventLoopLagMaxMs = 0;
let running = true,
  measuring = false,
  measurementFinished = false,
  disconnects = 0,
  publishedVideoFrames = 0,
  publishedAudioFrames = 0,
  sentProbes = 0,
  timestampCandidates = 0,
  timestampExcluded = 0,
  timestampDirectI420Frames = 0,
  timestampConvertedFrames = 0,
  longestVideoGapMs = 0;
function runtimeSnapshot() {
  return {
    pid: process.pid,
    workerIndex,
    sampleIntervalMs: runtimeSampleIntervalMs,
    maximumRetainedSamples: maximumRuntimeSamples,
    memoryUnits: 'bytes',
    eventLoopLagUnits: 'milliseconds',
    memoryPeaks,
    eventLoopLagMaxMs,
    samples: runtimeSamples,
  };
}
function sampleRuntime(phase) {
  const memory = process.memoryUsage();
  for (const key of Object.keys(memoryPeaks))
    memoryPeaks[key] = Math.max(memoryPeaks[key], memory[key]);
  const lag = eventLoopMonitor.count
    ? {
        samples: eventLoopMonitor.count,
        p50Ms: eventLoopMonitor.percentile(50) / 1e6,
        p95Ms: eventLoopMonitor.percentile(95) / 1e6,
        maxMs: eventLoopMonitor.max / 1e6,
      }
    : { samples: 0, p50Ms: null, p95Ms: null, maxMs: null };
  eventLoopLagMaxMs = Math.max(eventLoopLagMaxMs, lag.maxMs ?? 0);
  if (runtimeSamples.length >= maximumRuntimeSamples) runtimeSamples.shift();
  runtimeSamples.push({
    at: new Date().toISOString(),
    elapsedMs: performance.now() - runtimeStarted,
    phase,
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
    eventLoopLag: lag,
  });
  eventLoopMonitor.reset();
  if (process.env.MEETING_LOAD_REPORT)
    writeFileSync(
      process.env.MEETING_LOAD_REPORT + '.runtime.json',
      JSON.stringify(runtimeSnapshot()),
    );
}
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ??
    null
  );
};
const summary = (values) => ({
  samples: values.length,
  p50Ms: percentile(values, 0.5),
  p95Ms: percentile(values, 0.95),
  p99Ms: percentile(values, 0.99),
  maxMs: values.length ? values.reduce((a, b) => Math.max(a, b), 0) : null,
});
async function token(index) {
  const access = new AccessToken(config.apiKey, config.apiSecret, {
    identity: `load-${index}`,
    ttl: 600,
  });
  access.addGrant({
    room: name,
    roomJoin: true,
    roomCreate: false,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  return access.toJwt();
}
function decodeVideoTimestamp(incoming) {
  const direct = incoming.type === VideoBufferType.I420;
  const frame = direct ? incoming : incoming.convert(VideoBufferType.I420);
  if (
    frame.type !== VideoBufferType.I420 ||
    !Number.isInteger(frame.width) ||
    frame.width < 24 ||
    !Number.isInteger(frame.height) ||
    frame.height < 6 ||
    frame.data.length < frame.width * frame.height
  )
    throw new Error('Invalid I420 frame for video timestamp decoding');
  if (direct) timestampDirectI420Frames++;
  else timestampConvertedFrames++;
  let stamp = 0;
  for (let bit = 0; bit < 24; bit++) {
    const x = Math.floor(((bit + 0.5) * frame.width) / 24);
    const y = Math.floor(frame.height / 6);
    stamp = stamp * 2 + (frame.data[y * frame.width + x] > 128 ? 1 : 0);
  }
  return stamp;
}
function readerPhase() {
  return !running
    ? 'cleanup'
    : measuring
      ? 'measurement'
      : measurementFinished
        ? 'after-measurement'
        : 'warmup';
}
function readerEvent(record, type) {
  if (!record) return;
  if (record.events.length >= maximumReaderEvents) {
    record.omittedEvents++;
    return;
  }
  record.events.push({
    type,
    phase: readerPhase(),
    at: new Date().toISOString(),
    elapsedMs: performance.now() - runtimeStarted,
  });
}
function attachReader(index, track, publication, participant, factory) {
  const publicationSid = publication?.sid ?? track.sid ?? null;
  const kind = track.kind === TrackKind.KIND_VIDEO ? 'VIDEO' : 'AUDIO';
  const key = `${index}:${participant.identity}:${kind}:${publicationSid}`;
  let record = readerRecords.get(key);
  if (!record && readerRecords.size < maximumReaderRecords) {
    record = {
      receiver: index,
      identity: participant.identity,
      kind,
      publicationSid,
      trackSid: track.sid ?? null,
      attachAttempts: 0,
      attached: false,
      observedFrames: 0,
      measurementFrames: 0,
      constructorFailures: 0,
      firstFramePhase: null,
      eofPhase: null,
      events: [],
      omittedEvents: 0,
    };
    readerRecords.set(key, record);
  } else if (!record) readerRecordOverflow++;
  if (record) record.attachAttempts++;
  readerEvent(record, 'attach-attempt');
  try {
    const reader = factory();
    if (record) record.attached = true;
    readerEvent(record, 'attached');
    return { reader, record };
  } catch (error) {
    if (record) {
      record.constructorFailures++;
      record.constructorError = `${error.name}: ${error.message}`.slice(0, 240);
    }
    readerEvent(record, 'constructor-failure');
    errors.push(`${kind.toLowerCase()}-constructor:${error.message}`);
    return { reader: null, record };
  }
}
function observeReaderFrame(record, value) {
  if (!record) return;
  record.observedFrames++;
  record.lastFrameElapsedMs = performance.now() - runtimeStarted;
  record.lastFrameUnixMs = Date.now();
  record.lastFramePhase = readerPhase();
  if (record.firstFramePhase === null) {
    record.firstFramePhase = readerPhase();
    record.firstFrameFormat =
      record.kind === 'VIDEO'
        ? {
            width: value.frame.width,
            height: value.frame.height,
            type: value.frame.type,
          }
        : {
            sampleRate: value.sampleRate,
            channels: value.channels,
            samplesPerChannel: value.samplesPerChannel,
          };
    readerEvent(record, 'first-frame');
  }
  if (measuring && record.measurementFrames++ === 0)
    readerEvent(record, 'first-measurement-frame');
}
function readerSummary(registry) {
  return Object.fromEntries(
    ['VIDEO', 'AUDIO'].map((kind) => {
      const records = [...readerRecords.values()].filter(
        (r) => r.kind === kind,
      );
      const publications = registry.filter((p) => p.kind === kind);
      return [
        kind,
        {
          registryPublications: publications.length,
          registryTracksPresent: publications.filter((p) => p.trackPresent)
            .length,
          attachedRecords: records.filter((r) => r.attached).length,
          firstFrameRecords: records.filter((r) => r.observedFrames > 0).length,
          measurementFrameRecords: records.filter(
            (r) => r.measurementFrames > 0,
          ).length,
          eofRecords: records.filter((r) => r.eofPhase !== null).length,
          constructorFailures: records.reduce(
            (sum, r) => sum + r.constructorFailures,
            0,
          ),
        },
      ];
    }),
  );
}
function snapshotPublicRegistry() {
  const entries = rooms.flatMap((room, position) =>
    [...room.remoteParticipants.values()].flatMap((participant) =>
      [...participant.trackPublications.values()].map((publication) => ({
        receiver: indices[position],
        identity: participant.identity,
        kind: publication.kind === TrackKind.KIND_VIDEO ? 'VIDEO' : 'AUDIO',
        publicationSid: publication.sid ?? null,
        trackSid: publication.track?.sid ?? null,
        trackPresent: Boolean(publication.track),
        subscribed: publication.subscribed,
      })),
    ),
  );
  return {
    observedAt: new Date().toISOString(),
    entries,
    summary: readerSummary(entries),
  };
}
function diagnosticTapSnapshot() {
  return {
    enabled: diagnosticTapsEnabled,
    maximumTapsPerProcess: 1,
    maximumRtcSnapshots: 2,
    stallThresholdMs: 1000,
    snapshotIntervalMs: 5000,
    tap: diagnosticTap ?? null,
  };
}
async function captureTapRtc(label, room, original) {
  if (diagnosticTap.rtcSnapshots.length >= 2) return;
  const snapshot = {
    label,
    requestedAt: new Date().toISOString(),
    usable: false,
    videoEntries: 0,
    video: [],
  };
  try {
    const stats = await room.getRtcStats();
    const video = [...stats.publisherStats, ...stats.subscriberStats]
      .map((entry) =>
        entry.stats.case === 'inboundRtp' ? entry.stats.value : undefined,
      )
      .filter((entry) => entry?.stream.kind === 'video');
    if (video.length === 0)
      throw new Error(
        'Diagnostic RTC snapshot contains no inbound video entries',
      );
    snapshot.videoEntries = video.length;
    snapshot.omittedVideoEntries = Math.max(0, video.length - count * 2);
    snapshot.video = video.slice(0, count * 2).map((entry) => ({
      id: entry.rtc.id,
      timestamp: String(entry.rtc.timestamp),
      ssrc: entry.stream.ssrc,
      trackIdentifier: entry.inbound.trackIdentifier,
      bytesReceived: entry.inbound.bytesReceived.toString(),
      packetsReceived: entry.received.packetsReceived.toString(),
      packetsLost: entry.received.packetsLost.toString(),
      framesReceived: entry.inbound.framesReceived.toString(),
      framesDecoded: entry.inbound.framesDecoded,
      keyFramesDecoded: entry.inbound.keyFramesDecoded,
      frameWidth: entry.inbound.frameWidth,
      frameHeight: entry.inbound.frameHeight,
    }));
    snapshot.usable = true;
  } catch (error) {
    snapshot.error = `${error.name}: ${error.message}`.slice(0, 240);
  }
  snapshot.observedAt = new Date().toISOString();
  snapshot.phase = readerPhase();
  snapshot.original = {
    observedFrames: original.observedFrames,
    measurementFrames: original.measurementFrames,
    lastFrameElapsedMs: original.lastFrameElapsedMs,
    lastFramePhase: original.lastFramePhase,
  };
  diagnosticTap.rtcSnapshots.push(snapshot);
}
function maybeStartDiagnosticTap(measurementStarted) {
  if (
    !diagnosticTapsEnabled ||
    diagnosticTap ||
    !measuring ||
    performance.now() - measurementStarted <= 1000
  )
    return;
  const elapsedMs = performance.now() - runtimeStarted;
  for (const record of readerRecords.values()) {
    if (
      record.kind !== 'VIDEO' ||
      !record.attached ||
      record.observedFrames === 0 ||
      record.eofPhase !== null ||
      elapsedMs - record.lastFrameElapsedMs <= 1000
    )
      continue;
    const room = rooms[indices.indexOf(record.receiver)];
    const publication = room?.remoteParticipants
      .get(record.identity)
      ?.trackPublications.get(record.publicationSid);
    if (!publication?.track || publication.track.sid !== record.trackSid)
      continue;
    diagnosticTap = {
      receiver: record.receiver,
      identity: record.identity,
      publicationSid: record.publicationSid,
      trackSid: publication.track.sid,
      requestedAt: new Date().toISOString(),
      originalGapMs: elapsedMs - record.lastFrameElapsedMs,
      observedFrames: 0,
      measurementFrames: 0,
      status: 'BASELINE_PENDING',
      rtcSnapshots: [],
    };
    const track = publication.track;
    diagnosticSnapshotTask = (async () => {
      await captureTapRtc('baseline-before-tap', room, record);
      if (
        running &&
        measuring &&
        performance.now() - runtimeStarted - record.lastFrameElapsedMs > 1000
      ) {
        try {
          diagnosticTapReader = new VideoStream(track).getReader();
          readers.push(diagnosticTapReader);
          diagnosticTap.status = 'ATTACHED';
          diagnosticTap.attachedAt = new Date().toISOString();
          const reader = diagnosticTapReader;
          tasks.push(
            (async () => {
              while (running) {
                const item = await reader.read();
                if (item.done) {
                  diagnosticTap.eofPhase = readerPhase();
                  break;
                }
                diagnosticTap.observedFrames++;
                if (measuring) diagnosticTap.measurementFrames++;
                diagnosticTap.firstFrameAt ??= new Date().toISOString();
                diagnosticTap.lastFrameElapsedMs =
                  performance.now() - runtimeStarted;
              }
            })().catch((error) => {
              diagnosticTap.readerError =
                `${error.name}: ${error.message}`.slice(0, 240);
            }),
          );
        } catch (error) {
          diagnosticTap.status = 'CONSTRUCTOR_FAILED';
          diagnosticTap.constructorError =
            `${error.name}: ${error.message}`.slice(0, 240);
        }
      } else diagnosticTap.status = 'NO_LONGER_STALLED';
      await delay(5000);
      await captureTapRtc('follow-up', room, record);
    })();
    tasks.push(diagnosticSnapshotTask);
    return;
  }
}
function finalizeDiagnosticTapCleanup(cancellationResults) {
  if (!diagnosticTap) return;
  const cleanup = { complete: true };
  if (diagnosticTapReader) {
    cleanup.cancelStatus =
      cancellationResults[readers.indexOf(diagnosticTapReader)]?.status;
    cleanup.complete = cleanup.cancelStatus === 'fulfilled';
    try {
      diagnosticTapReader.releaseLock();
      cleanup.readerLockReleased = true;
    } catch (error) {
      cleanup.complete = false;
      cleanup.error = `${error.name}: ${error.message}`.slice(0, 240);
    }
  }
  diagnosticTap.cleanup = cleanup;
}
function readTrack(index, track, publication, participant) {
  const key = `${index}:${participant.identity}`;
  if (track.kind === TrackKind.KIND_VIDEO) {
    const { reader, record } = attachReader(
      index,
      track,
      publication,
      participant,
      () => new VideoStream(track).getReader(),
    );
    if (!reader) return;
    readers.push(reader);
    tasks.push(
      (async () => {
        while (running) {
          const item = await reader.read();
          if (item.done) {
            if (record) record.eofPhase = readerPhase();
            readerEvent(record, 'eof');
            break;
          }
          observeReaderFrame(record, item.value);
          if (!measuring) continue;
          videoCounts.set(key, (videoCounts.get(key) || 0) + 1);
          const now = performance.now(),
            previous = lastVideoAt.get(key);
          if (previous !== undefined)
            longestVideoGapMs = Math.max(longestVideoGapMs, now - previous);
          lastVideoAt.set(key, now);
          // Timestamp is carried in large luminance bars, surviving actual VP8 encode/decode.
          if (index === 0) {
            timestampCandidates++;
            const stamp = decodeVideoTimestamp(item.value.frame);
            const elapsed =
              ((Date.now() % modulus) - stamp + modulus) % modulus;
            if (elapsed < 10000) {
              latency.push(elapsed);
              const values = routeLatency.get(key) || [];
              values.push(elapsed);
              routeLatency.set(key, values);
            } else timestampExcluded++;
          }
        }
      })().catch((error) => {
        readerEvent(record, 'reader-error');
        if (running) errors.push(`video:${error.message}`);
      }),
    );
  } else if (track.kind === TrackKind.KIND_AUDIO) {
    const { reader, record } = attachReader(
      index,
      track,
      publication,
      participant,
      () =>
        new AudioStream(track, {
          sampleRate: 48000,
          numChannels: 1,
          frameSizeMs: audioFrameSizeMs,
        }).getReader(),
    );
    if (!reader) return;
    readers.push(reader);
    tasks.push(
      (async () => {
        while (running) {
          const item = await reader.read();
          if (item.done) {
            if (record) record.eofPhase = readerPhase();
            readerEvent(record, 'eof');
            break;
          }
          observeReaderFrame(record, item.value);
          if (measuring) {
            audioCounts.set(key, (audioCounts.get(key) || 0) + 1);
            audioSeconds.set(
              key,
              (audioSeconds.get(key) || 0) +
                item.value.samplesPerChannel / item.value.sampleRate,
            );
          }
        }
      })().catch((error) => {
        readerEvent(record, 'reader-error');
        if (running) errors.push(`audio:${error.message}`);
      }),
    );
  }
}
function frame(index, tick) {
  const data = new Uint8Array((width * height * 3) / 2),
    stamp = Date.now() % modulus;
  data.fill(128, width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      data[y * width + x] =
        y < height / 3
          ? (stamp >>> (23 - Math.floor((x * 24) / width))) & 1
            ? 235
            : 16
          : 32 +
            ((Math.floor(x / 8) * 19 +
              Math.floor(y / 8) * 13 +
              tick * 7 +
              index * 23) %
              190);
  return new VideoFrame(data, width, height, VideoBufferType.I420);
}
let report;
eventLoopMonitor.enable();
sampleRuntime('startup');
const runtimeSampler = setInterval(
  () => sampleRuntime(measuring ? 'measurement' : 'setup'),
  runtimeSampleIntervalMs,
);
runtimeSampler.unref();
try {
  if (workerIndex === null)
    await client.createRoom({
      name,
      maxParticipants: count,
      emptyTimeout: 120,
      departureTimeout: 10,
    });
  for (const index of indices) {
    const room = new Room();
    rooms.push(room);
    const visible = new Set(visiblePublishers(index));
    const subscribe = (publication, participant) => {
      const match = /^load-(\d+)$/.exec(participant.identity);
      const publisher = match ? Number(match[1]) : -1;
      publication.setSubscribed(
        publisher >= 0 &&
          publisher < count &&
          publisher !== index &&
          (publication.kind === TrackKind.KIND_AUDIO ||
            (publication.kind === TrackKind.KIND_VIDEO &&
              visible.has(publisher))),
      );
    };
    if (subscriptionMode === 'visible-cameras')
      room.on(RoomEvent.TrackPublished, subscribe);
    room.on(RoomEvent.TrackSubscribed, (...args) => readTrack(index, ...args));
    room.on(RoomEvent.Disconnected, () => {
      if (running) disconnects++;
    });
    room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      if (
        index === 1 &&
        participant?.identity === 'load-0' &&
        topic === 'load-ping'
      )
        void room.localParticipant
          .publishData(payload, {
            reliable: false,
            topic: 'load-echo',
            destination_identities: ['load-0'],
          })
          .catch((error) => errors.push(error.message));
      if (
        index === 0 &&
        participant?.identity === 'load-1' &&
        topic === 'load-echo'
      ) {
        const id = new TextDecoder().decode(payload),
          sent = pending.get(id);
        if (sent !== undefined) {
          rtt.push(performance.now() - sent);
          pending.delete(id);
        }
      }
    });
    await room.connect(config.serverUrl, await token(index), {
      autoSubscribe: subscriptionMode === 'all-to-all',
      dynacast: true,
    });
    if (subscriptionMode === 'visible-cameras')
      for (const participant of room.remoteParticipants.values())
        for (const publication of participant.trackPublications.values())
          subscribe(publication, participant);
  }
  // Feed sources while publishing: native video publication needs actual frames to negotiate.
  const pumpingStarted = performance.now();
  tasks.push(
    (async () => {
      let tick = 0;
      while (running) {
        for (let index = 0; index < sources.length; index++) {
          sources[index].video.captureFrame(frame(index, tick));
          if (measuring) publishedVideoFrames++;
        }
        tick++;
        await delay(
          Math.max(0, pumpingStarted + (tick * 1000) / fps - performance.now()),
        );
      }
    })().catch((error) => {
      if (running) errors.push(error.message);
    }),
  );
  tasks.push(
    (async () => {
      let tick = 0;
      while (running) {
        const audio = AudioFrame.create(48000, 1, 960);
        for (let sample = 0; sample < 960; sample++)
          audio.data[sample] = Math.round(
            Math.sin(2 * Math.PI * 440 * ((tick * 960 + sample) / 48000)) *
              1500,
          );
        await Promise.all(
          sources.map((source) => source.audio.captureFrame(audio)),
        );
        if (measuring) publishedAudioFrames += sources.length;
        tick++;
        await delay(
          Math.max(0, pumpingStarted + tick * 20 - performance.now()),
        );
      }
    })().catch((error) => {
      if (running) errors.push(error.message);
    }),
  );
  for (let position = 0; position < indices.length; position++) {
    const index = indices[position];
    const audio = new AudioSource(48000, 1, 100),
      video = new VideoSource(width, height);
    sources.push({ audio, video });
    const audioTrack = LocalAudioTrack.createAudioTrack(
        'load-microphone',
        audio,
      ),
      videoTrack = LocalVideoTrack.createVideoTrack('load-camera', video);
    tracks.push(audioTrack, videoTrack);
    await rooms[position].localParticipant.publishTrack(
      audioTrack,
      new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
        dtx: false,
        red: true,
      }),
    );
    await rooms[position].localParticipant.publishTrack(
      videoTrack,
      new TrackPublishOptions({
        source: TrackSource.SOURCE_CAMERA,
        videoCodec: VideoCodec.VP8,
        videoEncoding: { maxBitrate: 500000, maxFramerate: fps },
        simulcast: false,
      }),
    );
  }
  if (workerIndex !== null) {
    const control = process.env.MEETING_LOAD_CONTROL_DIR;
    assert.ok(control && path.isAbsolute(control));
    await writeFile(
      path.join(control, `ready-${workerIndex}.json`),
      JSON.stringify({ index: workerIndex }),
    );
    let startAt;
    const deadline = Date.now() + 120000;
    while (!startAt && Date.now() < deadline) {
      try {
        startAt = JSON.parse(
          await readFile(path.join(control, 'start.json'), 'utf8'),
        ).startAt;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await delay(100);
      }
    }
    assert.ok(startAt, 'Parent measurement barrier timed out');
    await delay(Math.max(0, startAt - Date.now()));
  }
  assert.equal((await client.listParticipants(name)).length, count);
  await delay(3000);
  registryBeforeMeasurement = snapshotPublicRegistry();
  console.log(
    JSON.stringify({
      phase: 'connected',
      connections: count,
      publications: count * 2,
      resolution: `${width}x${height}`,
      fps,
      durationSeconds,
      subscriptionMode,
      visibleCamerasPerReceiver: visibleCameras,
    }),
  );
  const started = performance.now();
  for (const route of expectedVideoRoutes) lastVideoAt.set(route, started);
  measuring = true;
  let nextProbe = started;
  while (performance.now() - started < durationSeconds * 1000) {
    if (diagnosticTapsEnabled) maybeStartDiagnosticTap(started);
    if (
      (workerIndex === null || workerIndex === 0) &&
      performance.now() >= nextProbe
    ) {
      const id = String(sentProbes++);
      pending.set(id, performance.now());
      await rooms[0].localParticipant.publishData(
        new TextEncoder().encode(id),
        {
          reliable: false,
          topic: 'load-ping',
          destination_identities: ['load-1'],
        },
      );
      nextProbe += 500;
    }
    await delay(25);
  }
  measuring = false;
  measurementFinished = true;
  const measurementEnd = performance.now();
  for (const last of lastVideoAt.values())
    longestVideoGapMs = Math.max(longestVideoGapMs, measurementEnd - last);
  await delay(1000);
  if (diagnosticSnapshotTask) await diagnosticSnapshotTask;
  const stats = await Promise.all(rooms.map((room) => room.getRtcStats()));
  const registryAtEnd = snapshotPublicRegistry();
  sampleRuntime('measurement-complete');
  const expectedVideoStreams = expectedVideoRoutes.length;
  const expectedAudioStreams = expectedAudioRoutes.length;
  report = {
    scope:
      'single laptop loopback native WebRTC; all publish, all remote audio decoded, cameras follow explicit subscription mode; not WAN or browser-device proof',
    subscriptionMode,
    visibleCamerasPerReceiver: visibleCameras,
    connections: indices.length,
    workerIndex,
    durationSeconds,
    resolution: `${width}x${height}`,
    fps,
    simulcast: false,
    audioSampleRate: 48000,
    audioChannels: 1,
    audioFrameSizeMs,
    timestampDecoder: {
      strategy: timestampDecoderStrategy,
      directI420Frames: timestampDirectI420Frames,
      convertedFrames: timestampConvertedFrames,
    },
    runtimeMetrics: runtimeSnapshot(),
    readerDiagnostics: {
      maximumRecords: maximumReaderRecords,
      maximumEventsPerRecord: maximumReaderEvents,
      recordOverflow: readerRecordOverflow,
      registryBeforeMeasurement,
      registryAtEnd,
      finalSummary: registryAtEnd.summary,
      records: [...readerRecords.values()],
    },
    diagnosticTaps: diagnosticTapSnapshot(),
    publishedVideoFrames,
    publishedAudioFrames,
    expectedRemoteVideoStreams: expectedVideoStreams,
    expectedRemoteAudioStreams: expectedAudioStreams,
    expectedVideoRoutes,
    expectedAudioRoutes,
    decodedVideoRoutes: [...videoCounts.keys()],
    decodedAudioRoutes: [...audioCounts.keys()],
    decodedVideoStreams: videoCounts.size,
    decodedAudioStreams: audioCounts.size,
    videoFramesReceived: [...videoCounts.values()].reduce((a, b) => a + b, 0),
    audioFramesReceived: [...audioCounts.values()].reduce((a, b) => a + b, 0),
    minimumVideoFramesPerStream: Math.min(...videoCounts.values()),
    minimumAudioFramesPerStream: Math.min(...audioCounts.values()),
    minimumDecodedAudioSeconds: Math.min(...audioSeconds.values()),
    longestVideoGapMs,
    latencyMeasurementReceiver:
      workerIndex === null || workerIndex === 0 ? 'load-0' : null,
    timestampCandidates,
    timestampExcluded,
    decodedVideoLatency: summary(latency),
    perRouteVideoLatency: [...routeLatency].map(([route, values]) => ({
      route,
      ...summary(values),
    })),
    dataChannelRtt: summary(rtt),
    sentProbes,
    unansweredProbes: pending.size,
    disconnects,
    errors,
  };
  if (process.env.MEETING_LOAD_REPORT) {
    await writeFile(
      process.env.MEETING_LOAD_REPORT,
      JSON.stringify(report, null, 2),
    );
    await writeFile(
      process.env.MEETING_LOAD_REPORT + '.rtc.json',
      JSON.stringify(
        stats,
        (_, value) => (typeof value === 'bigint' ? value.toString() : value),
        2,
      ),
    );
  }
  console.log(JSON.stringify(report));
  assert.equal(disconnects, 0, 'No unexpected disconnects');
  assert.equal(errors.length, 0, 'No media reader errors');
  assert.equal(
    videoCounts.size,
    expectedVideoStreams,
    'Every selected remote camera must actually decode',
  );
  assert.deepEqual(
    [...videoCounts.keys()].sort(),
    [...expectedVideoRoutes].sort(),
    'Decoded video routes must exactly match the selected camera allowlist',
  );
  assert.equal(
    audioCounts.size,
    expectedAudioStreams,
    'Every remote microphone must actually decode',
  );
  assert.deepEqual(
    [...audioCounts.keys()].sort(),
    [...expectedAudioRoutes].sort(),
    'Decoded audio routes must exactly match every other participant',
  );
  assert.ok(
    report.minimumVideoFramesPerStream >= durationSeconds * fps * 0.8,
    'Every video route must sustain at least80% targetfps',
  );
  assert.ok(
    report.minimumDecodedAudioSeconds >= durationSeconds * 0.8,
    'Every audio route must decode at least80% measurement duration',
  );
  assert.ok(
    longestVideoGapMs < 1000,
    'No measured video stall may exceed1second',
  );
  assert.equal(timestampExcluded, 0, 'No silently excluded timestamp samples');
  if (workerIndex === null || workerIndex === 0) {
    assert.equal(
      routeLatency.size,
      visibleCameras,
      'Every selected sender must have measured video latency',
    );
    assert.deepEqual(
      [...routeLatency.keys()].sort(),
      expectedVideoRoutes.filter((route) => route.startsWith('0:')).sort(),
      'Video latency routes must exactly match receiver zero camera allowlist',
    );
    assert.ok(
      report.perRouteVideoLatency.every((route) => route.p95Ms < 250),
      'Every measured route video p95 must stay below250ms',
    );
    assert.ok(
      sentProbes >= Math.floor(durationSeconds * 2 * 0.9),
      'Probe cadence must sustain at least90% of the target two per second',
    );
    assert.ok(
      report.dataChannelRtt.samples >= Math.ceil(sentProbes * 0.99),
      'At least99% of sent probes must produce measured RTT samples',
    );
    assert.ok(
      Number.isFinite(report.dataChannelRtt.p95Ms) &&
        report.dataChannelRtt.p95Ms < 150,
      'Local data RTT p95 must stay below150ms',
    );
    assert.ok(
      pending.size <= Math.floor(sentProbes * 0.01),
      'At most1% missing probes',
    );
  }
} finally {
  clearInterval(runtimeSampler);
  running = false;
  sampleRuntime('cleanup-start');
  await Promise.allSettled(rooms.map((room) => room.disconnect()));
  const readerCancellationResults = await Promise.allSettled(
    readers.map((reader) => reader.cancel()),
  );
  await Promise.allSettled(tracks.map((track) => track.close()));
  await Promise.allSettled(
    sources.flatMap((source) => [source.audio.close(), source.video.close()]),
  );
  await Promise.allSettled(tasks);
  finalizeDiagnosticTapCleanup(readerCancellationResults);
  if (diagnosticTapsEnabled && process.env.MEETING_LOAD_REPORT)
    writeFileSync(
      process.env.MEETING_LOAD_REPORT + '.taps.json',
      JSON.stringify(diagnosticTapSnapshot()),
    );
  if (workerIndex === null) await client.deleteRoom(name);
  dispose();
  sampleRuntime('cleanup-complete');
  eventLoopMonitor.disable();
}
