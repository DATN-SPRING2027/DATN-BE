import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const nodeRequire = createRequire(__filename);

/**
 * Reassembles arbitrary-length (including odd-byte!) raw 48kHz 16-bit LE mono PCM chunks
 * into exact 960-sample (20ms) Int16Array frames without MSB/LSB endianness swaps.
 */
export class PcmFrameAssembler {
  private carryByte: number | null = null;
  private readonly sampleBuf: Int16Array;
  private samplePos = 0;

  constructor(private readonly samplesPerFrame = 960) {
    this.sampleBuf = new Int16Array(samplesPerFrame);
  }

  pushChunk(chunk: Uint8Array): Int16Array[] {
    if (chunk.length === 0) return [];
    const out: Int16Array[] = [];
    let offset = 0;

    if (this.carryByte !== null) {
      const sample = this.readInt16LE(this.carryByte, chunk[0]);
      this.carryByte = null;
      offset = 1;
      this.appendSample(sample, out);
    }

    const endEven = offset + ((chunk.length - offset) & ~1);
    while (offset < endEven) {
      const sample = this.readInt16LE(chunk[offset], chunk[offset + 1]);
      offset += 2;
      this.appendSample(sample, out);
    }

    if (offset < chunk.length) {
      this.carryByte = chunk[offset];
    }

    return out;
  }

  flush(): Int16Array | null {
    this.carryByte = null;
    if (this.samplePos === 0) return null;
    const tail = new Int16Array(this.samplesPerFrame);
    tail.set(this.sampleBuf.subarray(0, this.samplePos), 0);
    this.samplePos = 0;
    return tail;
  }

  reset(): void {
    this.carryByte = null;
    this.samplePos = 0;
  }

  private appendSample(sample: number, out: Int16Array[]): void {
    this.sampleBuf[this.samplePos++] = sample;
    if (this.samplePos >= this.samplesPerFrame) {
      out.push(new Int16Array(this.sampleBuf));
      this.samplePos = 0;
    }
  }

  private readInt16LE(lo: number, hi: number): number {
    const u16 = (lo & 0xff) | ((hi & 0xff) << 8);
    return u16 >= 0x8000 ? u16 - 0x10000 : u16;
  }
}

const BRACKET_CITE_RE =
  /\[\s*(?:[RS]?\d+(?:\s*[,;、]\s*[RS]?\d+)*)\s*\](?!\()/gi;
const ISO_DATE_RE = /\b(20\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/g;
const DECIMAL_PCT_RE = /(\d+)[.,](\d+)\s*%/g;
const INT_PCT_RE = /(\d+)\s*%/g;
const COMPOUND_TASK_KEY_RE = /\b[A-Z]{2,8}-[A-Z0-9]{2,8}-(\d{1,5})\b/g;
const TASK_KEY_RE = /\b([A-Z]{2,5})-(\d{1,5})\b/g;
const CJK_SPEECH_RE = /[\u4e00-\u9fff]+/g;

export interface ExtractSpokenBriefOptions {
  maxSentences?: number;
  stripListItems?: boolean;
}

/**
 * Extracts a concise 1–2 sentence natural spoken brief for TTS so Javis speaks like a human
 * colleague instead of reading verbose bulleted/numbered task lists aloud.
 * Preserves inline `[R#]` / `[#]` / `[S#]` markers (which `normalizeForVietnameseSpeech` strips).
 */
export function extractSpokenBrief(
  rawText: string,
  options: ExtractSpokenBriefOptions = {},
): string {
  if (!rawText) return '';
  const maxSentences = options.maxSentences ?? 2;
  const stripListItems = options.stripListItems ?? true;

  let text = rawText.replace(CJK_SPEECH_RE, ' ').trim();
  if (!text) return '';

  if (stripListItems) {
    const lines = text.split(/\r?\n/);
    const proseLines = lines.filter(
      (line) => !/^\s*(?:[-*•+]|\d+[.)])\s+/.test(line),
    );
    if (proseLines.some((l) => l.trim().length > 0)) {
      text = proseLines
        .map((l) => l.trim().replace(/:\s*$/, '.'))
        .filter(Boolean)
        .join(' ');
    }
  }

  const sentences = splitIntoSpeakableSentences(text);
  const chosen = sentences.slice(0, maxSentences);
  if (chosen.length === 0) return text;
  return chosen
    .map((s) => (/[.!?…]$/u.test(s) ? s : `${s}.`))
    .join(' ')
    .trim();
}

export function normalizeForVietnameseSpeech(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(CJK_SPEECH_RE, ' ');
  // Remove citation markers [R1], [1, R2], [S3]
  text = text.replace(BRACKET_CITE_RE, '');
  // Remove Markdown links keeping label: [label](https://...)
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Remove bare URLs
  text = text.replace(/https?:\/\/\S+/gi, '');
  // Strip Markdown headings, bold/italic, inline code, table pipes, list bullets
  text = text.replace(/^\s*#{1,6}\s*(?:\d+[.)]\s*)?/gm, '');
  text = text.replace(/^\s*[-*+]\s+/gm, '');
  text = text.replace(/[*_`~]+/g, '');
  text = text.replace(/\|/g, ' ');
  // Normalize ISO dates YYYY-MM-DD -> ngày D tháng M năm YYYY
  text = text.replace(
    ISO_DATE_RE,
    (_m, y: string, mo: string, d: string) =>
      `ngày ${Number(d)} tháng ${Number(mo)} năm ${y}`,
  );
  // Normalize decimal & integer percentages
  text = text.replace(
    DECIMAL_PCT_RE,
    (_m, intPart: string, fracPart: string) =>
      `${intPart} phẩy ${fracPart} phần trăm`,
  );
  text = text.replace(INT_PCT_RE, '$1 phần trăm');
  // Humanize compound 3-part keys like DATN-KI8-3 -> mã số 3 (avoid spelling D A T N K I 8 3)
  text = text.replace(
    COMPOUND_TASK_KEY_RE,
    (_m, num: string) => `mã số ${Number(num)}`,
  );
  // Space out short 2-part project/task keys like BE-114 -> B E 114
  text = text.replace(
    TASK_KEY_RE,
    (_m, prefix: string, num: string) => `${prefix.split('').join(' ')} ${num}`,
  );
  // Collapse whitespace
  text = text
    .replace(/\r?\n+/g, '. ')
    .replace(/\.\s*\./g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

/**
 * Split normalized speech text into speakable sentences without breaking
 * decimal numbers (3.5), versions (v1.2), or abbreviations (TP.HCM).
 */
export function splitIntoSpeakableSentences(cleaned: string): string[] {
  const text = cleaned.trim();
  if (!text) return [];
  // Split after . ! ? ; only when NOT preceded by single uppercase letter or digit-dot-digit
  const rawParts = text
    .split(/(?<!\b[A-ZĐ])(?<!\d)[.!?;]+(?!\d)\s+/u)
    .map((s) => s.trim())
    .filter(Boolean);

  const merged: string[] = [];
  for (const part of rawParts) {
    if (merged.length > 0 && merged[merged.length - 1].length < 24) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}. ${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function escapeSsml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

class LazyEspeakIpaBridge {
  private worker: Worker | null = null;
  private seq = 0;
  private readonly pending = new Map<
    number,
    { resolve: (ipa: string) => void; reject: (err: Error) => void }
  >();

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const pkgJsonPath = nodeRequire.resolve(
      '@echogarden/espeak-ng-emscripten/package.json',
    );
    const entryUrl = pathToFileURL(
      path.join(path.dirname(pkgJsonPath), 'espeak-ng.js'),
    ).href;

    const code = `
      const { parentPort, workerData } = require('node:worker_threads');
      let instancePromise = null;
      function getWorker() {
        if (!instancePromise) {
          instancePromise = import(workerData.entryUrl).then(async (mod) => {
            const factory = mod.default || mod;
            const wasm = await factory();
            const w = new wasm.eSpeakNGWorker();
            w.set_voice('vi');
            return w;
          });
        }
        return instancePromise;
      }
      parentPort.on('message', async (msg) => {
        try {
          const w = await getWorker();
          const res = w.synthesize_ipa(msg.text);
          parentPort.postMessage({ id: msg.id, ipa: res.ipa || '' });
        } catch (err) {
          parentPort.postMessage({ id: msg.id, error: err && err.message ? err.message : String(err) });
        }
      });
    `;

    const worker = new Worker(code, {
      eval: true,
      workerData: { entryUrl },
    });
    worker.on(
      'message',
      (msg: { id: number; ipa?: string; error?: string }) => {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (this.pending.size === 0) {
          worker.unref();
        }
        if (msg.error) {
          entry.reject(new Error(msg.error));
        } else {
          entry.resolve(msg.ipa ?? '');
        }
      },
    );
    worker.on('error', (err) => {
      for (const [, entry] of this.pending) {
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.pending.clear();
      this.worker = null;
    });
    worker.unref();
    this.worker = worker;
    return worker;
  }

  synthesizeIpa(sentence: string): Promise<string> {
    const worker = this.ensureWorker();
    const id = ++this.seq;
    worker.ref();
    return new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, text: sentence });
    });
  }
}

export class PiperTtsFallback {
  private readonly ipaBridge = new LazyEspeakIpaBridge();
  private initPromise: Promise<{
    tts: import('sherpa-onnx-node').OfflineTts;
    GenConfig: typeof import('sherpa-onnx-node').GenerationConfig;
    Resampler: typeof import('sherpa-onnx-node').LinearResampler;
  }> | null = null;

  constructor(private readonly modelsRoot: string) {}

  private ensureLoaded() {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const sherpa = nodeRequire(
          'sherpa-onnx-node',
        ) as typeof import('sherpa-onnx-node');

        const piperDir = path.join(
          this.modelsRoot,
          'vits-piper-vi_VN-vais1000-medium-int8',
        );
        const tts = await sherpa.OfflineTts.createAsync({
          model: {
            vits: {
              model: path.join(piperDir, 'vi_VN-vais1000-medium.onnx'),
              tokens: path.join(piperDir, 'tokens.txt'),
            },
            numThreads: 1,
            provider: 'cpu',
          },
        });
        return {
          tts,
          GenConfig: sherpa.GenerationConfig,
          Resampler: sherpa.LinearResampler,
        };
      })();
    }
    return this.initPromise;
  }

  async *synthesize48kFrames(
    sentence: string,
    signal: AbortSignal,
  ): AsyncGenerator<Int16Array> {
    if (signal.aborted || !sentence.trim()) return;
    const [{ tts, GenConfig, Resampler }, ipa] = await Promise.all([
      this.ensureLoaded(),
      this.ipaBridge.synthesizeIpa(sentence),
    ]);
    if (signal.aborted) return;

    const cps = ipa
      .replace(/_/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) =>
        [...line.normalize('NFD')].map((ch) => ch.codePointAt(0) ?? 32),
      );
    if (cps.length === 0) return;

    const audio = await tts.generateAsync({
      text: '',
      sid: 0,
      speed: 1.02,
      generationConfig: new GenConfig({
        phonemeCodepoints: cps,
        sid: 0,
        speed: 1.02,
      }),
      onProgress: () => (signal.aborted ? 0 : 1),
    });
    if (signal.aborted || audio.samples.length === 0) return;

    const resampler = new Resampler(audio.sampleRate, 48_000);
    const s48 = resampler.flush(audio.samples);
    const rawBytes = Buffer.allocUnsafe(s48.length * 2);
    for (let i = 0; i < s48.length; i++) {
      const clamped = Math.max(-1, Math.min(1, s48[i] * 0.88));
      rawBytes.writeInt16LE(Math.round(clamped * 32767), i * 2);
    }

    const assembler = new PcmFrameAssembler(960);
    for (const f of assembler.pushChunk(rawBytes)) {
      if (signal.aborted) return;
      yield f;
    }
    const tail = assembler.flush();
    if (tail && !signal.aborted) yield tail;
  }
}

export interface SynthesizedSentenceFrame {
  sentence: string;
  sentenceIndex: number;
  pcm960: Int16Array;
}

export type TtsProviderId =
  'sidecar_vieneu' | 'sidecar_edge' | 'azure_f0' | 'piper_fallback';

export interface AzureOrPiperOptions {
  sidecarUrl?: string;
  ttsProvider?: 'auto' | 'vieneu' | 'edge' | 'azure' | 'piper';
  ttsVoice?: string;
  sidecarTimeoutMs?: number;
  azureKey?: string;
  azureRegion?: string;
  azureVoice?: string;
  modelsRoot?: string;
  cooldownMs?: number;
  azureTimeoutMs?: number;
  sidecarSynthesize?: (
    sentence: string,
    signal: AbortSignal,
  ) => Promise<AsyncIterable<Uint8Array>>;
  azureSynthesize?: (
    sentence: string,
    signal: AbortSignal,
  ) => Promise<AsyncIterable<Uint8Array>>;
  fallbackSynthesize?: (
    sentence: string,
    signal: AbortSignal,
  ) => AsyncIterable<Int16Array>;
}

export class AzureOrPiperTtsEngine {
  private cooldownUntilMs = 0;
  private lastProvider: TtsProviderId = 'azure_f0';
  private readonly piper: PiperTtsFallback | null;
  private readonly cooldownMs: number;
  private readonly azureTimeoutMs: number;
  private readonly sidecarTimeoutMs: number;
  private readonly fillerCache = new Map<string, Int16Array[]>();

  constructor(private readonly options: AzureOrPiperOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? 15 * 60 * 1000;
    this.azureTimeoutMs = options.azureTimeoutMs ?? 3_000;
    this.sidecarTimeoutMs = options.sidecarTimeoutMs ?? 8_000;
    this.piper = options.modelsRoot
      ? new PiperTtsFallback(options.modelsRoot)
      : null;
  }

  get activeProvider(): TtsProviderId {
    return this.lastProvider;
  }

  loadStaticFillerFrames(
    fillerName:
      | 'chime_awake'
      | 'filler_checking'
      | 'filler_searching'
      | 'filler_confirm_needed',
  ): Int16Array[] {
    const cached = this.fillerCache.get(fillerName);
    if (cached) return cached;
    if (!this.options.modelsRoot) return [];
    const filePath = path.join(
      this.options.modelsRoot,
      'fillers',
      `${fillerName}.pcm`,
    );
    if (!fs.existsSync(filePath)) return [];
    const bytes = fs.readFileSync(filePath);
    const assembler = new PcmFrameAssembler(960);
    const frames = assembler.pushChunk(bytes);
    const tail = assembler.flush();
    if (tail) frames.push(tail);
    this.fillerCache.set(fillerName, frames);
    return frames;
  }

  async *synthesizeStream(
    rawAnswerText: string,
    signal: AbortSignal,
  ): AsyncGenerator<SynthesizedSentenceFrame> {
    const normalized = normalizeForVietnameseSpeech(rawAnswerText);
    const sentences = splitIntoSpeakableSentences(normalized);
    if (sentences.length === 0 || signal.aborted) return;

    // Synthesize sentence 0 first (respecting Azure F0 1-concurrent-request limit & 429 cooldown),
    // then prefetch sentence i+1 in parallel while yielding sentence i's 20ms playout frames!
    let nextTask: Promise<Int16Array[]> | null = this.collectSentenceFrames(
      sentences[0],
      signal,
    );

    for (let i = 0; i < sentences.length; i++) {
      if (signal.aborted) return;
      const frames = await nextTask!;
      nextTask =
        i + 1 < sentences.length
          ? this.collectSentenceFrames(sentences[i + 1], signal)
          : null;
      for (const pcm960 of frames) {
        if (signal.aborted) return;
        yield {
          sentence: sentences[i],
          sentenceIndex: i,
          pcm960,
        };
      }
    }
  }

  private async collectSentenceFrames(
    sentence: string,
    signal: AbortSignal,
  ): Promise<Int16Array[]> {
    const requestedProvider = this.options.ttsProvider ?? 'auto';
    const sidecarUrl = (this.options.sidecarUrl ?? '').trim();
    const canTrySidecar =
      requestedProvider !== 'azure' &&
      requestedProvider !== 'piper' &&
      (Boolean(this.options.sidecarSynthesize) || Boolean(sidecarUrl));

    if (canTrySidecar) {
      try {
        let resolvedProviderHeader =
          requestedProvider === 'edge' ? 'edge' : 'vieneu';
        const byteStream = this.options.sidecarSynthesize
          ? await this.options.sidecarSynthesize(sentence, signal)
          : await this.defaultSidecarStream(
              sentence,
              sidecarUrl,
              requestedProvider,
              this.options.ttsVoice ?? 'Hải Đăng',
              signal,
              (hdr) => {
                if (hdr === 'edge' || hdr === 'vieneu') {
                  resolvedProviderHeader = hdr;
                }
              },
            );
        const assembler = new PcmFrameAssembler(960);
        const frames: Int16Array[] = [];
        for await (const chunk of byteStream) {
          if (signal.aborted) return [];
          frames.push(...assembler.pushChunk(chunk));
        }
        const tail = assembler.flush();
        if (tail) frames.push(tail);
        if (frames.length > 0) {
          this.lastProvider =
            resolvedProviderHeader === 'edge'
              ? 'sidecar_edge'
              : 'sidecar_vieneu';
          return frames;
        }
      } catch {
        // Fall through cleanly to Azure -> Piper
      }
    }

    const apiKey = (this.options.azureKey ?? '').trim();
    const canTryAzure =
      requestedProvider !== 'piper' &&
      Boolean(apiKey) &&
      Date.now() >= this.cooldownUntilMs;

    if (canTryAzure) {
      try {
        const byteStream = this.options.azureSynthesize
          ? await this.options.azureSynthesize(sentence, signal)
          : await this.defaultAzureStream(sentence, apiKey, signal);
        const assembler = new PcmFrameAssembler(960);
        const frames: Int16Array[] = [];
        for await (const chunk of byteStream) {
          if (signal.aborted) return [];
          frames.push(...assembler.pushChunk(chunk));
        }
        const tail = assembler.flush();
        if (tail) frames.push(tail);
        if (frames.length > 0) {
          this.lastProvider = 'azure_f0';
          return frames;
        }
      } catch (err: unknown) {
        const status = (err as { statusCode?: number })?.statusCode;
        if (status === 429) {
          this.cooldownUntilMs = Date.now() + this.cooldownMs;
        }
      }
    }

    this.lastProvider = 'piper_fallback';
    const frames: Int16Array[] = [];
    if (this.options.fallbackSynthesize) {
      for await (const f of this.options.fallbackSynthesize(sentence, signal)) {
        if (signal.aborted) return [];
        frames.push(f);
      }
      return frames;
    }
    if (this.piper) {
      for await (const f of this.piper.synthesize48kFrames(sentence, signal)) {
        if (signal.aborted) return [];
        frames.push(f);
      }
    }
    return frames;
  }

  private async defaultAzureStream(
    sentence: string,
    apiKey: string,
    outerSignal: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    const region = this.options.azureRegion ?? 'southeastasia';
    const voice = this.options.azureVoice ?? 'vi-VN-HoaiMyNeural';
    const url = `https://${encodeURIComponent(region)}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="vi-VN"><voice name="${escapeSsml(voice)}">${escapeSsml(sentence)}</voice></speak>`;

    const timeoutCtrl = new AbortController();
    const onOuterAbort = () => timeoutCtrl.abort();
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => timeoutCtrl.abort(), this.azureTimeoutMs);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': apiKey,
          'X-Microsoft-OutputFormat': 'raw-48khz-16bit-mono-pcm',
          'Content-Type': 'application/ssml+xml',
          'User-Agent': 'Continuum-Javis-Voice/1.0',
        },
        body: ssml,
        signal: timeoutCtrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok || !res.body) {
        const err = new Error(`Azure TTS HTTP ${res.status}`) as Error & {
          statusCode?: number;
        };
        err.statusCode = res.status;
        throw err;
      }
      const reader = res.body.getReader();
      return {
        async *[Symbol.asyncIterator]() {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.length > 0) yield value;
            }
          } finally {
            outerSignal.removeEventListener('abort', onOuterAbort);
            reader.releaseLock();
          }
        },
      };
    } catch (err) {
      clearTimeout(timer);
      outerSignal.removeEventListener('abort', onOuterAbort);
      throw err;
    }
  }

  private async defaultSidecarStream(
    sentence: string,
    sidecarUrl: string,
    provider: 'auto' | 'vieneu' | 'edge',
    voice: string,
    outerSignal: AbortSignal,
    onProviderHeader?: (provider: string) => void,
  ): Promise<AsyncIterable<Uint8Array>> {
    const url = new URL('/tts/stream', sidecarUrl).toString();
    const timeoutCtrl = new AbortController();
    const onOuterAbort = () => timeoutCtrl.abort();
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => timeoutCtrl.abort(), this.sidecarTimeoutMs);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: sentence, provider, voice }),
        signal: timeoutCtrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok || !res.body) {
        throw new Error(`Javis Audio Sidecar HTTP ${res.status}`);
      }
      const hdr = (res.headers.get('X-Javis-Tts-Provider') ?? '').trim();
      if (hdr) onProviderHeader?.(hdr);
      const reader = res.body.getReader();
      return {
        async *[Symbol.asyncIterator]() {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.length > 0) yield value;
            }
          } finally {
            outerSignal.removeEventListener('abort', onOuterAbort);
            reader.releaseLock();
          }
        },
      };
    } catch (err) {
      clearTimeout(timer);
      outerSignal.removeEventListener('abort', onOuterAbort);
      throw err;
    }
  }
}
