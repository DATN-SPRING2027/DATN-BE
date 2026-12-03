import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { RoomServiceClient } from 'livekit-server-sdk';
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
const count = Number(process.env.MEETING_LOAD_PARTICIPANTS || 10),
  duration = Number(process.env.MEETING_LOAD_SECONDS || 120);
assert.ok(Number.isInteger(count) && count >= 2 && count <= 50);
assert.ok(Number.isInteger(duration) && duration >= 10 && duration <= 600);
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
const expectedVideoRoutes = Array.from({ length: count }, (_, receiver) =>
  Array.from(
    { length: visibleCameras },
    (_, offset) => `${receiver}:load-${(receiver + offset + 1) % count}`,
  ),
).flat();
const expectedAudioRoutes = Array.from({ length: count }, (_, receiver) =>
  Array.from({ length: count }, (_, publisher) => publisher)
    .filter((publisher) => publisher !== receiver)
    .map((publisher) => `${receiver}:load-${publisher}`),
).flat();
assert.ok(
  process.env.MEETING_LOAD_REPORT &&
    path.isAbsolute(process.env.MEETING_LOAD_REPORT),
  'Absolute report path required',
);
const name = `meet-load-${randomBytes(12).toString('hex')}`,
  output = process.env.MEETING_LOAD_REPORT,
  control = output + '.clients';
await mkdir(control, { recursive: false });
const client = new RoomServiceClient(
    config.apiUrl,
    config.apiKey,
    config.apiSecret,
  ),
  children = [],
  results = [],
  logs = [];
const entry = fileURLToPath(
  new URL('./meeting-load.integration.mjs', import.meta.url),
);
let failure;
try {
  await client.createRoom({
    name,
    maxParticipants: count,
    emptyTimeout: 180,
    departureTimeout: 10,
  });
  for (let index = 0; index < count; index++) {
    const log = createWriteStream(path.join(control, `client-${index}.log`));
    logs.push(log);
    const child = spawn(process.execPath, [entry], {
      cwd: process.cwd(),
      windowsHide: true,
      env: {
        ...process.env,
        MEETING_LOAD_WORKER_INDEX: String(index),
        MEETING_LOAD_ROOM: name,
        MEETING_LOAD_CONTROL_DIR: control,
        MEETING_LOAD_REPORT: path.join(control, `report-${index}.json`),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    results.push(
      new Promise((resolve) => {
        child.once('error', (error) =>
          resolve({ index, error: error.message }),
        );
        child.once('exit', (code, signal) => resolve({ index, code, signal }));
      }),
    );
    await delay(150);
  }
  const deadline = Date.now() + 120000;
  while (
    (await readdir(control)).filter((file) => /^ready-\d+\.json$/.test(file))
      .length < count
  ) {
    assert.ok(
      children.every((child) => child.exitCode === null),
      'A client exited during setup; inspect individual logs',
    );
    assert.ok(
      Date.now() < deadline,
      'Client publication setup exceeded120seconds',
    );
    await delay(200);
  }
  let participants = await client.listParticipants(name);
  const publicationDeadline = Date.now() + 10000;
  while (
    !participants.every((participant) => participant.tracks.length === 2) &&
    Date.now() < publicationDeadline
  ) {
    await delay(200);
    participants = await client.listParticipants(name);
  }
  console.log(
    JSON.stringify({
      phase: 'publication-readback',
      participants: participants.map((participant) => ({
        identity: participant.identity,
        tracks: participant.tracks.map((track) => ({
          type: track.type,
          source: track.source,
        })),
      })),
    }),
  );
  assert.equal(participants.length, count);
  assert.ok(
    participants.every((participant) => participant.tracks.length === 2),
    'Each connection must publish microphone and camera',
  );
  await writeFile(
    path.join(control, 'start.json'),
    JSON.stringify({ startAt: Date.now() + 3000 }),
  );
  console.log(
    JSON.stringify({
      phase: 'connected',
      connections: count,
      publications: count * 2,
      durationSeconds: duration,
      mode: 'one native process per participant',
      subscriptionMode,
      visibleCamerasPerReceiver: visibleCameras,
      expectedRemoteVideoStreams: expectedVideoRoutes.length,
      expectedRemoteAudioStreams: expectedAudioRoutes.length,
    }),
  );
  const exits = await Promise.race([
    Promise.all(results),
    delay((duration + 45) * 1000, undefined, { ref: false }).then(() => {
      throw new Error('Client measurement/cleanup deadline exceeded');
    }),
  ]);
  const reports = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      readFile(path.join(control, `report-${index}.json`), 'utf8').then(
        JSON.parse,
      ),
    ),
  );
  const measured = reports.find((report) => report.workerIndex === 0);
  assert.ok(measured, 'Receiver zero must return a measurement report');
  const tapDiagnostics = await Promise.all(
    reports.map((item, index) =>
      item.diagnosticTaps.enabled
        ? readFile(
            path.join(control, `report-${index}.json.taps.json`),
            'utf8',
          ).then(JSON.parse)
        : Promise.resolve(item.diagnosticTaps),
    ),
  );
  const runtimeMetrics = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      readFile(
        path.join(control, `report-${index}.json.runtime.json`),
        'utf8',
      ).then(JSON.parse),
    ),
  );
  const report = {
    scope:
      'single laptop loopback; one native process per participant; actual VP8/Opus encode/decode under explicit subscription mode; not WAN/browser-device proof',
    subscriptionMode,
    visibleCamerasPerReceiver: visibleCameras,
    connections: count,
    durationSeconds: duration,
    resolution: '640x360',
    fps: 15,
    simulcast: false,
    audioSampleRate: 48000,
    audioChannels: 1,
    audioFrameSizeMs: measured.audioFrameSizeMs,
    timestampDecoder: measured.timestampDecoder,
    perClientReaderSummary: reports.map((item) => ({
      workerIndex: item.workerIndex,
      beforeMeasurement:
        item.readerDiagnostics.registryBeforeMeasurement.summary,
      final: item.readerDiagnostics.finalSummary,
      recordOverflow: item.readerDiagnostics.recordOverflow,
    })),
    perClientDiagnosticTaps: tapDiagnostics.map((item, index) => ({
      workerIndex: index,
      ...item,
    })),
    perClientRuntimeMetrics: runtimeMetrics.map((item, index) => ({
      workerIndex: item.workerIndex,
      pid: item.pid,
      memoryUnits: item.memoryUnits,
      eventLoopLagUnits: item.eventLoopLagUnits,
      sampleIntervalMs: item.sampleIntervalMs,
      retainedSamples: item.samples.length,
      maximumRetainedSamples: item.maximumRetainedSamples,
      memoryPeaks: item.memoryPeaks,
      eventLoopLagMaxMs: item.eventLoopLagMaxMs,
      samplesFile: path.join(control, `report-${index}.json.runtime.json`),
    })),
    expectedRemoteStreams:
      subscriptionMode === 'all-to-all' ? count * (count - 1) : undefined,
    expectedRemoteVideoStreams: expectedVideoRoutes.length,
    expectedRemoteAudioStreams: expectedAudioRoutes.length,
    expectedVideoRoutes,
    expectedAudioRoutes,
    decodedVideoRoutes: reports.flatMap((item) => item.decodedVideoRoutes),
    decodedAudioRoutes: reports.flatMap((item) => item.decodedAudioRoutes),
    decodedVideoStreams: reports.reduce(
      (sum, item) => sum + item.decodedVideoStreams,
      0,
    ),
    decodedAudioStreams: reports.reduce(
      (sum, item) => sum + item.decodedAudioStreams,
      0,
    ),
    minimumVideoFps: Math.min(
      ...reports.map((item) => item.minimumVideoFramesPerStream / duration),
    ),
    minimumAudioDurationSeconds: Math.min(
      ...reports.map((item) => item.minimumDecodedAudioSeconds),
    ),
    longestVideoGapMs: Math.max(
      ...reports.map((item) => item.longestVideoGapMs),
    ),
    latencyMeasurementReceiver: 'load-0',
    decodedVideoLatency: measured.decodedVideoLatency,
    perRouteVideoLatency: measured.perRouteVideoLatency,
    dataChannelRtt: measured.dataChannelRtt,
    sentProbes: measured.sentProbes,
    unansweredProbes: measured.unansweredProbes,
    timestampExcluded: measured.timestampExcluded,
    disconnects: reports.reduce((sum, item) => sum + item.disconnects, 0),
    exits,
  };
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  assert.ok(
    reports.every(
      (item, index) =>
        item.workerIndex === index &&
        item.subscriptionMode === subscriptionMode &&
        item.visibleCamerasPerReceiver === visibleCameras &&
        item.durationSeconds === duration &&
        item.audioSampleRate === 48000 &&
        item.audioChannels === 1 &&
        item.audioFrameSizeMs === 20 &&
        item.timestampDecoder.strategy ===
          'direct-I420-data-with-conversion-fallback',
    ),
    'Every independent report must match this run configuration',
  );
  assert.ok(
    runtimeMetrics.every(
      (item, index) =>
        item.workerIndex === index &&
        item.samples.length > 0 &&
        item.samples.length <= item.maximumRetainedSamples,
    ),
    'Every independent client must retain bounded runtime samples',
  );
  assert.deepEqual(
    [...report.decodedVideoRoutes].sort(),
    [...expectedVideoRoutes].sort(),
    'Aggregate decoded video routes must exactly match the allowlists',
  );
  assert.deepEqual(
    [...report.decodedAudioRoutes].sort(),
    [...expectedAudioRoutes].sort(),
    'Aggregate decoded audio routes must exactly match all remote microphones',
  );
  assert.ok(
    exits.every((exit) => exit.code === 0),
    'Every independent client must satisfy its sustained media gates',
  );
} catch (error) {
  failure = error;
  throw error;
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.allSettled(results);
  for (const log of logs) log.end();
  try {
    await client.deleteRoom(name);
  } catch (error) {
    if (!failure) throw error;
  }
}
