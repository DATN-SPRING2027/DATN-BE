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
  | 'vieneu_rust'
  | 'sidecar_vieneu'
  | 'sidecar_edge'
  | 'azure_f0'
  | 'piper_fallback';

export type MicroAckKind =
  'ack_ops' | 'ack_docs' | 'ack_analyze' | 'ack_confirm';

export interface VieNeuVoicePreset {
  id: string;
  name: string;
  description?: string;
  gender?: string;
  isDefault?: boolean;
}

export interface SynthesizeRuntimeOptions {
  voice?: string;
  speed?: number;
}

const MICRO_ACK_TEXT: Record<MicroAckKind, string> = {
  ack_ops: 'Để mình kiểm tra nhanh bảng công việc nhé.',
  ack_docs: 'Chờ mình tra lại tài liệu dự án một chút nhé.',
  ack_analyze: 'Để mình tổng hợp nhanh rồi báo lại nhé.',
  ack_confirm: 'Thao tác này cần bạn xác nhận trước khi thực hiện.',
};

const VIENEU_FRIENDLY_VOICE_MAP: Record<string, string> = {
  'hai dang': 'hai_dang',
  'ngoc huyen': 'ngoc_huyen',
  'bao trang': 'bao_trang',
  'thuy dung': 'thuy_dung',
  'quang son': 'quang_son',
  'minh quan': 'minh_quan',
  'minh duc': 'minh_duc',
  'thanh binh': 'thanh_binh',
  'duc tri': 'duc_tri',
  'mai anh': 'mai_anh',
  'truc ly': 'truc_ly',
  'anh khoi': 'anh_khoi',
  'manh dung': 'manh_dung',
  'ai han': 'ai_han',
};

/**
 * Normalizes Vietnamese display names like "Hải Đăng" or "Ngọc Huyền" into canonical
 * VieNeu-TTS-Rust snake_case voice IDs ("hai_dang", "ngoc_huyen"), while preserving
 * already-canonical IDs or custom cloned voice IDs.
 */
export function normalizeVieNeuVoiceId(voice?: string): string {
  const raw = (voice ?? '').trim();
  if (!raw) return 'hai_dang';
  if (/^[a-z0-9_-]+$/i.test(raw)) return raw.toLowerCase();
  const ascii = raw
    .replace(/đ/gi, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return VIENEU_FRIENDLY_VOICE_MAP[ascii] ?? ascii.replace(/[^a-z0-9]+/g, '_');
}

/**
 * Linear 2x streaming upsampler (24kHz -> 48kHz) preserving continuity across chunk boundaries.
 */
export function upsample24kTo48kLinear(
  pcm24k: Int16Array,
  prevSample = 0,
): { pcm48k: Int16Array; lastSample: number } {
  const out = new Int16Array(pcm24k.length * 2);
  let prev = prevSample;
  for (let i = 0; i < pcm24k.length; i++) {
    const cur = pcm24k[i];
    out[i * 2] = Math.round((prev + cur) * 0.5);
    out[i * 2 + 1] = cur;
    prev = cur;
  }
  return { pcm48k: out, lastSample: prev };
}

/**
 * Generates a short cosine fade-out ramp from `lastSample` to 0 (default 15ms = 720 samples @ 48kHz)
 * padded to a 960-sample frame so barge-in stops cleanly without an audible DC click.
 */
export function createCosineFadeOutFrame(
  lastSample: number,
  fadeSamples = 720,
): Int16Array {
  const frame = new Int16Array(960);
  if (lastSample === 0) return frame;
  const n = Math.max(1, Math.min(960, fadeSamples));
  for (let i = 0; i < n; i++) {
    const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / n));
    frame[i] = Math.round(lastSample * gain);
  }
  return frame;
}

function applyEdgeFadeIn(frame: Int16Array, rampSamples = 240): Int16Array {
  const copy = new Int16Array(frame);
  const n = Math.min(copy.length, rampSamples);
  for (let i = 0; i < n; i++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / n));
    copy[i] = Math.round(copy[i] * gain);
  }
  return copy;
}

function applyEdgeFadeOut(frame: Int16Array, rampSamples = 240): Int16Array {
  const copy = new Int16Array(frame);
  const n = Math.min(copy.length, rampSamples);
  const start = copy.length - n;
  for (let i = 0; i < n; i++) {
    const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / n));
    copy[start + i] = Math.round(copy[start + i] * gain);
  }
  return copy;
}

export interface VieNeuRustStreamResult {
  sampleRate: number;
  stream: AsyncIterable<Uint8Array>;
}

export interface AzureOrPiperOptions {
  vieneuUrl?: string;
  sidecarUrl?: string;
  ttsProvider?: 'auto' | 'vieneu_rust' | 'vieneu' | 'edge' | 'azure' | 'piper';
  ttsVoice?: string;
  ttsSpeed?: number;
  vieneuTimeoutMs?: number;
  sidecarTimeoutMs?: number;
  azureKey?: string;
  azureRegion?: string;
  azureVoice?: string;
  modelsRoot?: string;
  cooldownMs?: number;
  azureTimeoutMs?: number;
  vieneuRustSynthesize?: (
    sentence: string,
    signal: AbortSignal,
    opts?: SynthesizeRuntimeOptions,
  ) => Promise<VieNeuRustStreamResult | AsyncIterable<Uint8Array>>;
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
  private lastProvider: TtsProviderId = 'vieneu_rust';
  private degradedFlag = false;
  private readonly piper: PiperTtsFallback | null;
  private readonly cooldownMs: number;
  private readonly azureTimeoutMs: number;
  private readonly sidecarTimeoutMs: number;
  private readonly vieneuTimeoutMs: number;
  private readonly fillerCache = new Map<string, Int16Array[]>();
  private readonly microAckCache = new Map<string, Int16Array[]>();

  constructor(private readonly options: AzureOrPiperOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? 15 * 60 * 1000;
    this.azureTimeoutMs = options.azureTimeoutMs ?? 3_000;
    this.sidecarTimeoutMs = options.sidecarTimeoutMs ?? 8_000;
    this.vieneuTimeoutMs = options.vieneuTimeoutMs ?? 12_000;
    this.piper = options.modelsRoot
      ? new PiperTtsFallback(options.modelsRoot)
      : null;
  }

  get activeProvider(): TtsProviderId {
    return this.lastProvider;
  }

  get lastDegraded(): boolean {
    return this.degradedFlag;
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

  /**
   * Returns a natural, voice-matched micro-acknowledgment synthesized via the active neural voice
   * and cached in RAM per (voice, ackKind) for 0ms latency on subsequent tool turns.
   * Falls back to pre-baked static filler PCM only when neural synthesis fails.
   */
  async getOrSynthesizeMicroAck(
    kind: MicroAckKind,
    signal: AbortSignal,
    runtimeOpts?: SynthesizeRuntimeOptions,
  ): Promise<Int16Array[]> {
    const voiceId = normalizeVieNeuVoiceId(
      runtimeOpts?.voice ?? this.options.ttsVoice,
    );
    const cacheKey = `${voiceId}:${kind}`;
    const cached = this.microAckCache.get(cacheKey);
    if (cached && cached.length > 0) {
      return cached;
    }

    const phrase = MICRO_ACK_TEXT[kind];
    const frames: Int16Array[] = [];
    try {
      for await (const frame of this.streamSentenceFrames(
        phrase,
        signal,
        runtimeOpts,
      )) {
        if (signal.aborted) return [];
        frames.push(frame);
      }
      if (frames.length > 0 && !this.degradedFlag) {
        this.microAckCache.set(cacheKey, frames);
        return frames;
      }
    } catch {
      // Fall through cleanly to static filler PCM if available
    }

    const staticFallbackMap: Record<
      MicroAckKind,
      'filler_checking' | 'filler_searching' | 'filler_confirm_needed'
    > = {
      ack_ops: 'filler_checking',
      ack_docs: 'filler_searching',
      ack_analyze: 'filler_checking',
      ack_confirm: 'filler_confirm_needed',
    };
    const staticFrames = this.loadStaticFillerFrames(staticFallbackMap[kind]);
    return staticFrames.length > 0 ? staticFrames : frames;
  }

  /**
   * Queries VieNeu-TTS-Rust `/v1/voices` for available preset & custom cloned voices.
   */
  async listVoices(signal?: AbortSignal): Promise<VieNeuVoicePreset[]> {
    const baseUrl = (this.options.vieneuUrl ?? '').trim();
    if (!baseUrl) return [];
    try {
      const url = new URL('/v1/voices', baseUrl).toString();
      const res = await fetch(url, { method: 'GET', signal });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        presets?: Array<Record<string, unknown>>;
        custom?: Array<Record<string, unknown>>;
      };
      const entries = [...(data.presets ?? []), ...(data.custom ?? [])];
      return entries
        .filter((e) => typeof e?.id === 'string' && typeof e?.name === 'string')
        .map((e) => ({
          id: String(e.id),
          name: String(e.name),
          description:
            typeof e.description === 'string' ? e.description : undefined,
          gender: typeof e.gender === 'string' ? e.gender : undefined,
          isDefault: Boolean(e.is_default),
        }));
    } catch {
      return [];
    }
  }

  /**
   * Streams a single already-curated sentence (e.g. from Cortex v2 `spoken.sentence`)
   * yielding 20ms 48kHz Int16Array frames immediately as the first PCM chunks arrive!
   */
  async *synthesizeSentenceStream(
    rawSentence: string,
    signal: AbortSignal,
    runtimeOpts?: SynthesizeRuntimeOptions,
  ): AsyncGenerator<Int16Array> {
    const normalized = normalizeForVietnameseSpeech(rawSentence);
    if (!normalized || signal.aborted) return;
    yield* this.streamSentenceFrames(normalized, signal, runtimeOpts);
  }

  /**
   * True chunk-level streaming TTS across sentences:
   * - Sentence 0 yields 20ms frames IMMEDIATELY as PCM chunks arrive from VieNeu-TTS-Rust (zero full-sentence buffering!)
   * - While sentence i finishes draining, sentence i+1 is prefetched concurrently into a bounded queue for 0ms inter-sentence gap.
   */
  async *synthesizeStream(
    rawAnswerText: string,
    signal: AbortSignal,
    runtimeOpts?: SynthesizeRuntimeOptions,
  ): AsyncGenerator<SynthesizedSentenceFrame> {
    const normalized = normalizeForVietnameseSpeech(rawAnswerText);
    const sentences = splitIntoSpeakableSentences(normalized);
    if (sentences.length === 0 || signal.aborted) return;

    const createBufferedIterator = (sentence: string) => {
      const queue: Int16Array[] = [];
      let done = false;
      let err: unknown = null;
      let wake: (() => void) | null = null;
      const notify = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };

      const producer = (async () => {
        try {
          for await (const frame of this.streamSentenceFrames(
            sentence,
            signal,
            runtimeOpts,
          )) {
            if (signal.aborted) break;
            queue.push(frame);
            notify();
          }
        } catch (e: unknown) {
          err = e;
        } finally {
          done = true;
          notify();
        }
      })();

      return {
        async *[Symbol.asyncIterator](): AsyncGenerator<Int16Array> {
          try {
            while (true) {
              if (signal.aborted) return;
              if (queue.length > 0) {
                yield queue.shift()!;
                continue;
              }
              if (done) {
                if (err) {
                  throw err instanceof Error
                    ? err
                    : new Error('TTS stream synthesis failed');
                }
                return;
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          } finally {
            await producer.catch(() => undefined);
          }
        },
      };
    };

    let currentStream = createBufferedIterator(sentences[0]);
    for (let i = 0; i < sentences.length; i++) {
      if (signal.aborted) return;
      let nextStream: ReturnType<typeof createBufferedIterator> | null = null;
      let yieldedCount = 0;
      for await (const pcm960 of currentStream) {
        if (signal.aborted) return;
        // Start prefetching sentence i+1 right after sentence i begins emitting audio!
        if (yieldedCount === 0 && i + 1 < sentences.length && !nextStream) {
          nextStream = createBufferedIterator(sentences[i + 1]);
        }
        yieldedCount++;
        yield {
          sentence: sentences[i],
          sentenceIndex: i,
          pcm960,
        };
      }
      if (i + 1 < sentences.length) {
        currentStream = nextStream ?? createBufferedIterator(sentences[i + 1]);
      }
    }
  }

  /**
   * True chunk-streaming synthesizer with defensive RIFF header stripping,
   * automatic 24kHz -> 48kHz upsampling (for VieNeu v3-Nano), 5ms edge smoothing,
   * and honest degradation tracking (VieNeu-TTS-Rust -> Legacy Sidecar -> Azure -> Piper).
   */
  private async *streamSentenceFrames(
    sentence: string,
    signal: AbortSignal,
    runtimeOpts?: SynthesizeRuntimeOptions,
  ): AsyncGenerator<Int16Array> {
    if (signal.aborted || !sentence.trim()) return;
    const requestedProvider = this.options.ttsProvider ?? 'auto';
    const vieneuUrl = (this.options.vieneuUrl ?? '').trim();
    const voice = runtimeOpts?.voice ?? this.options.ttsVoice ?? 'hai_dang';
    const speed = runtimeOpts?.speed ?? this.options.ttsSpeed ?? 1.0;

    // 1. Primary: VieNeu-TTS-Rust v0.2.1 (OpenAI-compatible chunked PCM stream)
    const canTryVieNeuRust =
      (requestedProvider === 'auto' ||
        requestedProvider === 'vieneu_rust' ||
        requestedProvider === 'vieneu') &&
      (Boolean(this.options.vieneuRustSynthesize) || Boolean(vieneuUrl));

    if (canTryVieNeuRust) {
      let emittedAny = false;
      try {
        const result = this.options.vieneuRustSynthesize
          ? await this.options.vieneuRustSynthesize(sentence, signal, {
              voice,
              speed,
            })
          : await this.defaultVieNeuRustStream(
              sentence,
              vieneuUrl,
              normalizeVieNeuVoiceId(voice),
              speed,
              signal,
            );
        const sampleRate = 'sampleRate' in result ? result.sampleRate : 48_000;
        const byteStream: AsyncIterable<Uint8Array> =
          'stream' in result ? result.stream : result;

        this.lastProvider = 'vieneu_rust';
        this.degradedFlag = false;
        for await (const frame of this.assembleAndSmoothPcmStream(
          byteStream,
          sampleRate,
          signal,
        )) {
          emittedAny = true;
          yield frame;
        }
        if (emittedAny || signal.aborted) return;
      } catch {
        if (emittedAny || signal.aborted) return;
        // Fall through cleanly to legacy sidecar / Azure / Piper
      }
    }

    // 2. Legacy Python sidecar (backward compatible when JAVIS_AUDIO_SIDECAR_URL is set)
    const sidecarUrl = (this.options.sidecarUrl ?? '').trim();
    const canTrySidecar =
      requestedProvider !== 'azure' &&
      requestedProvider !== 'piper' &&
      requestedProvider !== 'vieneu_rust' &&
      (Boolean(this.options.sidecarSynthesize) || Boolean(sidecarUrl));

    if (canTrySidecar) {
      let emittedAny = false;
      try {
        let resolvedProviderHeader =
          requestedProvider === 'edge' ? 'edge' : 'vieneu';
        const byteStream = this.options.sidecarSynthesize
          ? await this.options.sidecarSynthesize(sentence, signal)
          : await this.defaultSidecarStream(
              sentence,
              sidecarUrl,
              requestedProvider === 'edge' ? 'edge' : 'auto',
              voice,
              signal,
              (hdr) => {
                if (hdr === 'edge' || hdr === 'vieneu') {
                  resolvedProviderHeader = hdr;
                }
              },
            );
        this.lastProvider =
          resolvedProviderHeader === 'edge' ? 'sidecar_edge' : 'sidecar_vieneu';
        this.degradedFlag = Boolean(vieneuUrl);
        for await (const frame of this.assembleAndSmoothPcmStream(
          byteStream,
          48_000,
          signal,
        )) {
          emittedAny = true;
          yield frame;
        }
        if (emittedAny || signal.aborted) return;
      } catch {
        if (emittedAny || signal.aborted) return;
      }
    }

    // 3. Azure Neural TTS fallback (honors 429 cooldown)
    const apiKey = (this.options.azureKey ?? '').trim();
    const canTryAzure =
      requestedProvider !== 'piper' &&
      Boolean(apiKey) &&
      Date.now() >= this.cooldownUntilMs;

    if (canTryAzure) {
      let emittedAny = false;
      try {
        const byteStream = this.options.azureSynthesize
          ? await this.options.azureSynthesize(sentence, signal)
          : await this.defaultAzureStream(sentence, apiKey, signal);
        this.lastProvider = 'azure_f0';
        this.degradedFlag = Boolean(
          vieneuUrl || sidecarUrl || requestedProvider === 'vieneu_rust',
        );
        for await (const frame of this.assembleAndSmoothPcmStream(
          byteStream,
          48_000,
          signal,
        )) {
          emittedAny = true;
          yield frame;
        }
        if (emittedAny || signal.aborted) return;
      } catch (err: unknown) {
        const status = (err as { statusCode?: number })?.statusCode;
        if (status === 429) {
          this.cooldownUntilMs = Date.now() + this.cooldownMs;
        }
        if (emittedAny || signal.aborted) return;
      }
    }

    // 4. Final offline safety net: Piper VITS (explicitly marked degraded=true!)
    this.lastProvider = 'piper_fallback';
    this.degradedFlag = requestedProvider !== 'piper';
    if (this.options.fallbackSynthesize) {
      for await (const f of this.options.fallbackSynthesize(sentence, signal)) {
        if (signal.aborted) return;
        yield f;
      }
      return;
    }
    if (this.piper) {
      for await (const f of this.piper.synthesize48kFrames(sentence, signal)) {
        if (signal.aborted) return;
        yield f;
      }
    }
  }

  /**
   * Streams arbitrary raw PCM byte chunks into exact 960-sample 48kHz Int16Array frames:
   * - Defensively strips a 44-byte RIFF WAV header if present on chunk 0.
   * - Upsamples 24kHz -> 48kHz seamlessly when using VieNeu v3-Nano.
   * - Applies gentle 5ms fade-in on frame 0 and 5ms fade-out on final frame to prevent audio pops.
   */
  private async *assembleAndSmoothPcmStream(
    byteStream: AsyncIterable<Uint8Array>,
    sampleRate: number,
    signal: AbortSignal,
  ): AsyncGenerator<Int16Array> {
    const is24k = sampleRate === 24_000;
    const rawAssembler = new PcmFrameAssembler(is24k ? 480 : 960);
    let headerChecked = false;
    let headerPrefix = Buffer.alloc(0);
    let prevSample24k = 0;
    let isFirstOutFrame = true;
    let pendingFrame: Int16Array | null = null;

    const to48kFrame = (rawFrame: Int16Array): Int16Array => {
      if (!is24k) return rawFrame;
      const { pcm48k, lastSample } = upsample24kTo48kLinear(
        rawFrame,
        prevSample24k,
      );
      prevSample24k = lastSample;
      return pcm48k;
    };

    for await (const rawChunk of byteStream) {
      if (signal.aborted) return;
      if (!rawChunk || rawChunk.byteLength === 0) continue;

      let chunk: Uint8Array = rawChunk;
      if (!headerChecked) {
        headerPrefix = Buffer.concat([headerPrefix, Buffer.from(rawChunk)]);
        if (headerPrefix.byteLength < 4) {
          continue;
        }
        const isRiff = headerPrefix.subarray(0, 4).toString('ascii') === 'RIFF';
        if (isRiff) {
          if (headerPrefix.byteLength < 44) {
            continue;
          }
          chunk = headerPrefix.subarray(44);
        } else {
          chunk = headerPrefix;
        }
        headerChecked = true;
        headerPrefix = Buffer.alloc(0);
        if (chunk.byteLength === 0) continue;
      }

      const assembled = rawAssembler.pushChunk(chunk);
      for (const f of assembled) {
        if (signal.aborted) return;
        const frame48k = to48kFrame(f);
        if (pendingFrame) {
          yield pendingFrame;
        }
        if (isFirstOutFrame) {
          pendingFrame = applyEdgeFadeIn(frame48k);
          isFirstOutFrame = false;
        } else {
          pendingFrame = frame48k;
        }
      }
    }

    if (!headerChecked && headerPrefix.byteLength > 0 && !signal.aborted) {
      for (const f of rawAssembler.pushChunk(headerPrefix)) {
        const frame48k = to48kFrame(f);
        if (pendingFrame) yield pendingFrame;
        pendingFrame = isFirstOutFrame ? applyEdgeFadeIn(frame48k) : frame48k;
        isFirstOutFrame = false;
      }
    }

    const tail = rawAssembler.flush();
    if (tail && !signal.aborted) {
      const tail48k = to48kFrame(tail);
      if (pendingFrame) yield pendingFrame;
      pendingFrame = isFirstOutFrame ? applyEdgeFadeIn(tail48k) : tail48k;
    }

    if (pendingFrame && !signal.aborted) {
      yield applyEdgeFadeOut(pendingFrame);
    }
  }

  private async defaultVieNeuRustStream(
    sentence: string,
    vieneuUrl: string,
    voiceId: string,
    speed: number,
    outerSignal: AbortSignal,
  ): Promise<VieNeuRustStreamResult> {
    const url = new URL('/v1/audio/speech', vieneuUrl).toString();
    const timeoutCtrl = new AbortController();
    const onOuterAbort = () => timeoutCtrl.abort();
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => timeoutCtrl.abort(), this.vieneuTimeoutMs);

    try {
      const clampedSpeed = Math.max(0.75, Math.min(1.35, Number(speed) || 1.0));
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'tts-1-hd',
          voice: voiceId,
          input: sentence,
          response_format: 'pcm',
          stream: true,
          ...(Math.abs(clampedSpeed - 1.0) > 0.01
            ? { speed: clampedSpeed }
            : {}),
        }),
        signal: timeoutCtrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok || !res.body) {
        const err = new Error(`VieNeu-TTS-Rust HTTP ${res.status}`) as Error & {
          statusCode?: number;
        };
        err.statusCode = res.status;
        throw err;
      }
      const contentType = res.headers.get('content-type') ?? '';
      const rateMatch = /rate=(\d+)/i.exec(contentType);
      const sampleRate = rateMatch ? Number(rateMatch[1]) : 48_000;
      const reader = res.body.getReader();
      return {
        sampleRate,
        stream: {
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
        },
      };
    } catch (err) {
      clearTimeout(timer);
      outerSignal.removeEventListener('abort', onOuterAbort);
      throw err;
    }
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
