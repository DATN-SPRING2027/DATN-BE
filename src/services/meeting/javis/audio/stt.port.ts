/**
 * Pluggable bilingual Vietnamese-English STT port for Meet AI v2.
 * Supports:
 *   - local_whisper: decoupled faster-whisper / whisper.cpp HTTP service (/v1/audio/transcriptions)
 *   - groq_whisper:  Groq Whisper large-v3-turbo (OpenAI-compatible multipart)
 *   - deepgram:      Deepgram Nova-2/3 REST with keyterm boosting
 *   - sherpa:        existing local Sherpa-ONNX Zipformer fallback (explicitly flagged degraded when primary fails)
 *
 * SiliconFlow Chinese-biased STT models (SenseVoiceSmall / TeleSpeechASR) are intentionally excluded.
 */

export type SttProviderMode =
  'auto' | 'local_whisper' | 'groq_whisper' | 'deepgram' | 'sherpa';

export type ResolvedSttProvider =
  'local_whisper' | 'groq_whisper' | 'deepgram' | 'sherpa';

export interface SttTranscribeInput {
  samples16k: Float32Array;
  prompt?: string;
  keyterms?: string[];
  language?: string;
  signal?: AbortSignal;
}

export interface SttTranscriptionResult {
  text: string;
  confidence?: number;
  language?: string;
  provider: ResolvedSttProvider;
  degraded: boolean;
}

export interface MeetingSttPort {
  transcribe(input: SttTranscribeInput): Promise<SttTranscriptionResult>;
}

/**
 * Encodes normalized 16kHz Float32 [-1, 1] mono audio into a standard 44-byte header WAV buffer.
 */
export function encodeFloat16kToWavBuffer(samples16k: Float32Array): Buffer {
  const dataLen = samples16k.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < samples16k.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples16k[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Builds a concise bilingual STT lexicon prompt from live room/project context so Whisper/Deepgram
 * transcribe project terminology and colleague names accurately without brittle post-STT regex hacks.
 */
export function buildDynamicRoomSttPrompt(input: {
  meetingTitle?: string;
  participants?: string[];
  projectTerms?: string[];
}): { prompt: string; keyterms: string[] } {
  const seen = new Set<string>();
  const terms: string[] = [];
  const push = (raw?: string) => {
    const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    terms.push(clean);
  };

  // Core assistant & platform anchors
  push('Javis');
  push('Jarvis');
  push('Continuum');
  for (const name of input.participants ?? []) push(name.slice(0, 48));
  if (input.meetingTitle) push(input.meetingTitle.slice(0, 64));
  for (const term of input.projectTerms ?? []) push(term.slice(0, 48));

  const bounded = terms.slice(0, 24);
  const prompt =
    `Cuộc họp dự án phần mềm tiếng Việt pha tiếng Anh kỹ thuật. Thuật ngữ và thành viên: ${bounded.join(', ')}.`.slice(
      0,
      360,
    );
  return { prompt, keyterms: bounded };
}

function logprobToConfidence(
  avgLogprob?: number,
  noSpeechProb?: number,
): number | undefined {
  if (typeof avgLogprob !== 'number' || !Number.isFinite(avgLogprob)) {
    return typeof noSpeechProb === 'number' && Number.isFinite(noSpeechProb)
      ? Math.max(0, Math.min(1, 1 - noSpeechProb))
      : undefined;
  }
  // Whisper avg_logprob typically ranges [-1.5, -0.05] -> map cleanly to [0, 1]
  const raw = Math.exp(Math.max(-3, Math.min(0, avgLogprob)));
  const penalty =
    typeof noSpeechProb === 'number' && Number.isFinite(noSpeechProb)
      ? Math.max(0, 1 - noSpeechProb * 0.7)
      : 1;
  return Number(Math.max(0, Math.min(1, raw * penalty)).toFixed(3));
}

export interface OpenAiWhisperHttpOptions {
  endpointUrl: string;
  apiKey?: string;
  model: string;
  providerId: 'local_whisper' | 'groq_whisper';
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class OpenAiWhisperSttAdapter implements MeetingSttPort {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAiWhisperHttpOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 6_000;
  }

  async transcribe(input: SttTranscribeInput): Promise<SttTranscriptionResult> {
    const wav = encodeFloat16kToWavBuffer(input.samples16k);
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(wav)], { type: 'audio/wav' }),
      'utterance.wav',
    );
    form.append('model', this.options.model);
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0');
    if (input.language) {
      form.append('language', input.language);
    }
    if (input.prompt) {
      form.append('prompt', input.prompt);
    }

    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    input.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {};
      if (this.options.apiKey) {
        headers.Authorization = `Bearer ${this.options.apiKey}`;
      }
      const res = await this.fetchImpl(this.options.endpointUrl, {
        method: 'POST',
        headers,
        body: form,
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new Error(`${this.options.providerId} HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        text?: string;
        language?: string;
        segments?: Array<{ avg_logprob?: number; no_speech_prob?: number }>;
      };
      const segments = Array.isArray(json.segments) ? json.segments : [];
      let avgLogprob: number | undefined;
      let maxNoSpeech: number | undefined;
      if (segments.length > 0) {
        const lps = segments
          .map((s) => s.avg_logprob)
          .filter((v): v is number => typeof v === 'number');
        if (lps.length > 0) {
          avgLogprob = lps.reduce((a, b) => a + b, 0) / lps.length;
        }
        const nsps = segments
          .map((s) => s.no_speech_prob)
          .filter((v): v is number => typeof v === 'number');
        if (nsps.length > 0) {
          maxNoSpeech = Math.max(...nsps);
        }
      }
      return {
        text: (json.text ?? '').trim(),
        confidence: logprobToConfidence(avgLogprob, maxNoSpeech),
        language: json.language,
        provider: this.options.providerId,
        degraded: false,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onOuterAbort);
    }
  }
}

export interface DeepgramSttOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class DeepgramSttAdapter implements MeetingSttPort {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: DeepgramSttOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async transcribe(input: SttTranscribeInput): Promise<SttTranscriptionResult> {
    const wav = encodeFloat16kToWavBuffer(input.samples16k);
    const params = new URLSearchParams({
      model: this.options.model ?? 'nova-2',
      language: input.language ?? 'vi',
      smart_format: 'true',
      punctuate: 'true',
    });
    for (const term of (input.keyterms ?? []).slice(0, 15)) {
      params.append('keywords', `${term}:2`);
    }
    const url = `https://api.deepgram.com/v1/listen?${params.toString()}`;

    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    input.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Token ${this.options.apiKey}`,
          'Content-Type': 'audio/wav',
        },
        body: new Uint8Array(wav),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new Error(`deepgram HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        results?: {
          channels?: Array<{
            alternatives?: Array<{ transcript?: string; confidence?: number }>;
          }>;
        };
      };
      const alt = json.results?.channels?.[0]?.alternatives?.[0];
      return {
        text: (alt?.transcript ?? '').trim(),
        confidence:
          typeof alt?.confidence === 'number'
            ? Number(alt.confidence.toFixed(3))
            : undefined,
        language: input.language ?? 'vi',
        provider: 'deepgram',
        degraded: false,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onOuterAbort);
    }
  }
}

export interface CompositeBilingualSttOptions {
  mode?: SttProviderMode;
  localWhisper?: MeetingSttPort | null;
  groqWhisper?: MeetingSttPort | null;
  deepgram?: MeetingSttPort | null;
  sherpaFallback?: MeetingSttPort | null;
}

/**
 * Ordered bilingual STT router with honest degradation reporting (`degraded: true` whenever
 * primary provider fails and falls back to secondary/Sherpa).
 */
export class CompositeBilingualSttPort implements MeetingSttPort {
  private readonly mode: SttProviderMode;

  constructor(private readonly options: CompositeBilingualSttOptions) {
    this.mode = options.mode ?? 'auto';
  }

  private orderedAdapters(): MeetingSttPort[] {
    const { localWhisper, groqWhisper, deepgram, sherpaFallback } =
      this.options;
    const list: Array<MeetingSttPort | null | undefined> = [];
    if (this.mode === 'groq_whisper') {
      list.push(groqWhisper, localWhisper, deepgram, sherpaFallback);
    } else if (this.mode === 'deepgram') {
      list.push(deepgram, groqWhisper, localWhisper, sherpaFallback);
    } else if (this.mode === 'local_whisper') {
      list.push(localWhisper, sherpaFallback);
    } else if (this.mode === 'sherpa') {
      list.push(sherpaFallback);
    } else {
      // auto: prefer zero-cost local_whisper when configured, else cloud Groq/Deepgram, finally Sherpa
      list.push(localWhisper, groqWhisper, deepgram, sherpaFallback);
    }
    return list.filter((p): p is MeetingSttPort => Boolean(p));
  }

  async transcribe(input: SttTranscribeInput): Promise<SttTranscriptionResult> {
    const chain = this.orderedAdapters();
    let lastError: unknown = null;
    for (let i = 0; i < chain.length; i++) {
      try {
        const res = await chain[i].transcribe(input);
        return {
          ...res,
          degraded: i > 0 || res.degraded,
        };
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError instanceof Error) throw lastError;
    return { text: '', provider: 'sherpa', degraded: true };
  }
}

export function createSttPortFromEnv(
  sherpaFallback?: MeetingSttPort | null,
  env: Record<string, string | undefined> = process.env,
): CompositeBilingualSttPort {
  const mode = (env.JAVIS_STT_PROVIDER ?? 'auto').trim() as SttProviderMode;
  const sttUrl = (env.JAVIS_STT_URL ?? '').trim();
  const groqKey = (env.JAVIS_GROQ_API_KEY ?? env.GROQ_API_KEY ?? '').trim();
  const deepgramKey = (
    env.JAVIS_DEEPGRAM_API_KEY ??
    env.DEEPGRAM_API_KEY ??
    ''
  ).trim();

  const localWhisper = sttUrl
    ? new OpenAiWhisperSttAdapter({
        endpointUrl: new URL('/v1/audio/transcriptions', sttUrl).toString(),
        model: env.JAVIS_WHISPER_MODEL ?? 'small',
        providerId: 'local_whisper',
        timeoutMs: 8_000,
      })
    : null;

  const groqWhisper = groqKey
    ? new OpenAiWhisperSttAdapter({
        endpointUrl: 'https://api.groq.com/openai/v1/audio/transcriptions',
        apiKey: groqKey,
        model: env.JAVIS_GROQ_WHISPER_MODEL ?? 'whisper-large-v3-turbo',
        providerId: 'groq_whisper',
        timeoutMs: 5_000,
      })
    : null;

  const deepgram = deepgramKey
    ? new DeepgramSttAdapter({
        apiKey: deepgramKey,
        model: env.JAVIS_DEEPGRAM_MODEL ?? 'nova-2',
        timeoutMs: 5_000,
      })
    : null;

  return new CompositeBilingualSttPort({
    mode,
    localWhisper,
    groqWhisper,
    deepgram,
    sherpaFallback: sherpaFallback ?? null,
  });
}
