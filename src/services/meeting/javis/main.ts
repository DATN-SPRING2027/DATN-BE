import 'dotenv/config';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { JavisSession, type JavisConnection } from './javis.session';
import { LiveJavisBrain } from './live-javis.brain';

type WorkerSessionConfig = JavisConnection & { hostActorId?: string };

const sessions = new Map<string, JavisSession>();
const operations = new Map<string, Promise<void>>();
let shuttingDown = false;
const secret = process.env.JAVIS_WORKER_SECRET ?? '';
const host = process.env.JAVIS_WORKER_HOST ?? '127.0.0.1';
const port = Number(process.env.JAVIS_WORKER_PORT ?? '7890');
const maxSessions = Math.max(
  1,
  Math.min(64, Number(process.env.JAVIS_MAX_SESSIONS ?? '32') || 32),
);
const brainEnabled = process.env.JAVIS_BRAIN_ENABLED === 'true';
if (
  secret.length < 32 ||
  !['127.0.0.1', '::1'].includes(host) ||
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535
)
  throw new Error(
    'Javis requires a loopback bind, a valid port and a worker secret of at least 32 characters.',
  );

function authenticated(request: IncomingMessage): boolean {
  const provided = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return (
    provided.length === expected.length && timingSafeEqual(provided, expected)
  );
}
async function body(request: IncomingMessage): Promise<WorkerSessionConfig> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > 16_384) throw new Error('Body too large');
    chunks.push(bytes);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
    string,
    unknown
  >;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          'sessionId',
          'roomName',
          'serverUrl',
          'token',
          'hostActorId',
        ].includes(key),
    ) ||
    !['sessionId', 'roomName', 'serverUrl', 'token'].every(
      (key) => typeof value[key] === 'string',
    ) ||
    (value.hostActorId !== undefined &&
      (typeof value.hostActorId !== 'string' ||
        !/^[a-f\d]{24}$/i.test(value.hostActorId)))
  )
    throw new Error('Invalid session');
  if (
    !/^[a-f\d-]{36}$/i.test(value.sessionId as string) ||
    !/^meet-[a-f\d]{24}$/.test(value.roomName as string)
  )
    throw new Error('Invalid identity');
  const url = new URL(value.serverUrl as string);
  const configured = new URL(process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880');
  if (url.href !== configured.href || !['ws:', 'wss:'].includes(url.protocol))
    throw new Error('Unexpected media endpoint');
  return value as unknown as WorkerSessionConfig;
}

const server = createServer((request, response) => {
  void (async () => {
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    if (!authenticated(request)) {
      response.statusCode = 401;
      response.end('{"code":"UNAUTHORIZED"}');
      return;
    }
    if (shuttingDown && request.method === 'PUT') {
      response.statusCode = 503;
      response.end('{"code":"JAVIS_UNAVAILABLE"}');
      return;
    }
    if (request.url === '/health' && request.method === 'GET') {
      response.end(
        JSON.stringify({
          status: 'ok',
          sessions: sessions.size,
          brainConnected: brainEnabled,
        }),
      );
      return;
    }
    const id = /^\/sessions\/([a-f\d]{24})$/.exec(request.url ?? '')?.[1];
    if (!id || !['GET', 'PUT', 'DELETE'].includes(request.method ?? '')) {
      response.statusCode = 404;
      response.end('{"code":"NOT_FOUND"}');
      return;
    }
    if (request.method === 'GET') {
      const active = sessions.get(id);
      response.statusCode = active ? 200 : 404;
      response.end(JSON.stringify(active?.snapshot() ?? { code: 'NOT_FOUND' }));
      return;
    }
    const previous = operations.get(id) ?? Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        if (request.method === 'DELETE') {
          await sessions.get(id)?.close();
          sessions.delete(id);
          return;
        }
        const config = await body(request);
        if (shuttingDown) throw new Error('Worker is shutting down');
        if (config.roomName !== `meet-${id}`)
          throw new Error('Session room does not match meeting.');
        const existing = sessions.get(id);
        if (
          existing?.connection.sessionId === config.sessionId &&
          existing.snapshot().connected
        )
          return;
        await existing?.close();
        sessions.delete(id);
        if (shuttingDown) throw new Error('Worker is shutting down');
        if (sessions.size >= maxSessions) throw new Error('Worker at capacity');
        const brain = brainEnabled
          ? new LiveJavisBrain({
              meetingId: id,
              hostActorId: config.hostActorId,
              modelsRoot: process.env.JAVIS_MODELS_ROOT,
              backendBaseUrl: process.env.JAVIS_BE_INTERNAL_URL,
              workerSecret: secret,
              vieneuUrl:
                process.env.JAVIS_VIENEU_URL ?? 'http://127.0.0.1:8085',
              sidecarUrl: process.env.JAVIS_AUDIO_SIDECAR_URL,
              ttsProvider: (process.env.JAVIS_TTS_PROVIDER ?? 'auto') as
                'auto' | 'vieneu_rust' | 'vieneu' | 'edge' | 'azure' | 'piper',
              ttsVoice: process.env.JAVIS_TTS_VOICE ?? 'hai_dang',
              ttsSpeed: Number(process.env.JAVIS_TTS_SPEED ?? '1.0') || 1.0,
              azureKey: process.env.AZURE_SPEECH_KEY,
              azureRegion: process.env.AZURE_SPEECH_REGION ?? 'southeastasia',
              azureRefineEnabled:
                process.env.JAVIS_STT_REFINE_ENABLED === 'true',
            })
          : undefined;
        const session = new JavisSession(config, brain, () => {
          if (sessions.get(id) === session) sessions.delete(id);
        });
        sessions.set(id, session);
        try {
          await session.connect();
        } catch (error) {
          sessions.delete(id);
          await session.close();
          throw error;
        }
      });
    operations.set(id, operation);
    try {
      await operation;
      response.end(JSON.stringify({ ok: true, brainConnected: brainEnabled }));
    } finally {
      if (operations.get(id) === operation) operations.delete(id);
    }
  })().catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: 'javis_control_failed',
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
    if (!response.headersSent) response.statusCode = 503;
    response.end('{"code":"JAVIS_UNAVAILABLE"}');
  });
});
server.requestTimeout = 10_000;
server.headersTimeout = 5_000;
server.listen(port, host, () =>
  console.log(
    JSON.stringify({
      event: 'javis_worker_ready',
      host,
      port,
      brainConnected: brainEnabled,
    }),
  ),
);
async function shutdown() {
  shuttingDown = true;
  server.close();
  await Promise.allSettled(
    [...sessions.values()].map((session) => session.close()),
  );
  sessions.clear();
}
process.once('SIGINT', () => {
  void shutdown();
});
process.once('SIGTERM', () => {
  void shutdown();
});
