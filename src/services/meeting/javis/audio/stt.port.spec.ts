import {
  buildDynamicRoomSttPrompt,
  CompositeBilingualSttPort,
  DeepgramSttAdapter,
  encodeFloat16kToWavBuffer,
  OpenAiWhisperSttAdapter,
  type MeetingSttPort,
} from './stt.port';

describe('Meet AI v2 P2: Bilingual STT Port & Dynamic Room Lexicon', () => {
  it('encodes 16kHz Float32 mono samples into a valid 44-byte RIFF/WAVE PCM buffer', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1.0, -1.0]);
    const wav = encodeFloat16kToWavBuffer(samples);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(40)).toBe(samples.length * 2);
    expect(wav.readInt16LE(44)).toBe(0);
    expect(wav.readInt16LE(46)).toBe(Math.round(0.5 * 32767));
    expect(wav.readInt16LE(50)).toBe(32767);
    expect(wav.readInt16LE(52)).toBe(-32767);
  });

  it('builds deduplicated bilingual room STT prompt with assistant anchors, participants, and project terms', () => {
    const { prompt, keyterms } = buildDynamicRoomSttPrompt({
      meetingTitle: 'Sprint 8 KMS Architecture Review',
      participants: ['Thủy Tiên', 'Trần Minh', 'Thủy Tiên'],
      projectTerms: ['DATN-KI8', 'Envelope Encryption', 'KMS'],
    });
    expect(prompt).toContain('Javis');
    expect(prompt).toContain('Continuum');
    expect(prompt).toContain('Thủy Tiên');
    expect(prompt).toContain('Envelope Encryption');
    expect(keyterms.filter((t) => t === 'Thủy Tiên')).toHaveLength(1);
  });

  it('OpenAiWhisperSttAdapter posts multipart WAV + prompt and derives confidence from avg_logprob/no_speech_prob', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const fakeFetch = jest.fn(
      (url: string | URL, init?: RequestInit): Promise<Response> => {
        seenUrl = String(url);
        seenAuth = String(
          (init?.headers as Record<string, string>)?.Authorization ?? '',
        );
        return Promise.resolve(
          new Response(
            JSON.stringify({
              text: 'Jarvis kiểm tra giúp anh task KMS đang bị block',
              language: 'vi',
              segments: [{ avg_logprob: -0.18, no_speech_prob: 0.05 }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      },
    );

    const adapter = new OpenAiWhisperSttAdapter({
      endpointUrl: 'https://api.groq.com/openai/v1/audio/transcriptions',
      apiKey: 'test-groq-key',
      model: 'whisper-large-v3-turbo',
      providerId: 'groq_whisper',
      fetchImpl: fakeFetch as typeof fetch,
    });

    const res = await adapter.transcribe({
      samples16k: new Float32Array(3200).fill(0.1),
      prompt: 'Javis, KMS, Continuum',
      language: 'vi',
    });

    expect(seenUrl).toContain('/v1/audio/transcriptions');
    expect(seenAuth).toBe('Bearer test-groq-key');
    expect(res.provider).toBe('groq_whisper');
    expect(res.degraded).toBe(false);
    expect(res.text).toContain('Jarvis');
    expect(res.confidence).toBeGreaterThan(0.75);
    expect(res.confidence).toBeLessThanOrEqual(1);
  });

  it('DeepgramSttAdapter appends keyterm boosting and parses transcript + confidence', async () => {
    let seenUrl = '';
    const fakeFetch = jest.fn((url: string | URL): Promise<Response> => {
      seenUrl = String(url);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            results: {
              channels: [
                {
                  alternatives: [
                    {
                      transcript: 'Jarvis tóm tắt sprint 8',
                      confidence: 0.94,
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const adapter = new DeepgramSttAdapter({
      apiKey: 'dg-key',
      fetchImpl: fakeFetch as typeof fetch,
    });
    const res = await adapter.transcribe({
      samples16k: new Float32Array(1600).fill(0.1),
      keyterms: ['Jarvis', 'Continuum'],
    });
    expect(seenUrl).toContain('keywords=Jarvis%3A2');
    expect(res.provider).toBe('deepgram');
    expect(res.confidence).toBe(0.94);
    expect(res.degraded).toBe(false);
  });

  it('CompositeBilingualSttPort falls back cleanly on primary outage and marks degraded=true honestly', async () => {
    const failingLocal: MeetingSttPort = {
      transcribe: () => Promise.reject(new Error('sidecar down')),
    };
    const workingSherpa: MeetingSttPort = {
      transcribe: () =>
        Promise.resolve({
          text: 'xin chào cả nhóm',
          provider: 'sherpa',
          degraded: false,
        }),
    };
    const composite = new CompositeBilingualSttPort({
      mode: 'local_whisper',
      localWhisper: failingLocal,
      sherpaFallback: workingSherpa,
    });
    const res = await composite.transcribe({
      samples16k: new Float32Array(1600),
    });
    expect(res.provider).toBe('sherpa');
    expect(res.degraded).toBe(true);
    expect(res.text).toBe('xin chào cả nhóm');
  });
});
