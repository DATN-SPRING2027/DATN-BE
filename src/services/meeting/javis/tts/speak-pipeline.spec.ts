import fs from 'node:fs';
import path from 'node:path';
import {
  AzureOrPiperTtsEngine,
  extractSpokenBrief,
  normalizeForVietnameseSpeech,
  PcmFrameAssembler,
  PiperTtsFallback,
  splitIntoSpeakableSentences,
} from './speak-pipeline';

describe('Phase V3 Speak Pipeline & Observation Gates (O3.1 - O3.6)', () => {
  it('O3.1: PcmFrameAssembler preserves bit-exact 16-bit LE samples across adversarial odd-byte TCP chunks', () => {
    const originalSamples = new Int16Array(2880); // exact 3 frames of 960 samples
    for (let i = 0; i < originalSamples.length; i++) {
      originalSamples[i] = Math.round(
        Math.sin((2 * Math.PI * 440 * i) / 48_000) * 28_000,
      );
    }
    const rawBytes = Buffer.from(
      originalSamples.buffer,
      originalSamples.byteOffset,
      originalSamples.byteLength,
    );

    const assembler = new PcmFrameAssembler(960);
    const chunkSizes = [1, 3, 7, 511, 1371, 2, 19, 2049, 9999];
    const frames: Int16Array[] = [];
    let offset = 0;
    let idx = 0;
    while (offset < rawBytes.length) {
      const len = Math.min(
        chunkSizes[idx % chunkSizes.length],
        rawBytes.length - offset,
      );
      frames.push(
        ...assembler.pushChunk(rawBytes.subarray(offset, offset + len)),
      );
      offset += len;
      idx++;
    }
    const tail = assembler.flush();
    if (tail) frames.push(tail);

    expect(frames).toHaveLength(3);
    const reconstructed = new Int16Array(2880);
    frames.forEach((f, fIdx) => reconstructed.set(f, fIdx * 960));
    expect(Array.from(reconstructed)).toEqual(Array.from(originalSamples));
  });

  it('O3.4: strips [R#]/[n]/[S#] & Markdown and splits sentences without breaking 64.9% or BE-114', () => {
    const raw =
      '### 1. Tình trạng dự án\nTổng số task là **114** [R12], hoàn thành **64.9%** (tính đến `2026-12-03`) [1, R12]. Cần xử lý gấp `BE-114` trên v1.2 [S2]!';
    const cleaned = normalizeForVietnameseSpeech(raw);

    expect(cleaned).not.toMatch(/\[R\d+\]|\[S\d+\]|\[\d+\]/i);
    expect(cleaned).not.toContain('**');
    expect(cleaned).not.toContain('###');
    expect(cleaned).not.toContain('`');
    expect(cleaned).toContain('64 phẩy 9 phần trăm');
    expect(cleaned).toContain('ngày 3 tháng 12 năm 2026');
    expect(cleaned).toContain('B E 114');

    const sentences = splitIntoSpeakableSentences(cleaned);
    expect(sentences.length).toBeGreaterThanOrEqual(2);
    // Must never split right after "1." or inside "v1.2"
    expect(sentences.some((s) => s.trim() === '1.')).toBe(false);
    expect(sentences.join(' ')).toContain('v1.2');
  });

  it('O3.5 & O3.6: prefetches sentence N+1 in parallel and falls back cleanly to Piper on Azure HTTP 429', async () => {
    let azureCalls = 0;
    let fallbackCalls = 0;

    const engine = new AzureOrPiperTtsEngine({
      azureKey: 'test-azure-key',
      azureRegion: 'southeastasia',
      cooldownMs: 60_000,
      azureSynthesize: () => {
        azureCalls++;
        const err = new Error('Too Many Requests') as Error & {
          statusCode?: number;
        };
        err.statusCode = 429;
        return Promise.reject(err);
      },
      fallbackSynthesize: async function* (sentence: string) {
        fallbackCalls++;
        expect(sentence.length).toBeGreaterThan(0);
        await Promise.resolve();
        yield new Int16Array(960).fill(1200);
      },
    });

    const controller = new AbortController();
    const receivedFrames: Int16Array[] = [];
    for await (const frame of engine.synthesizeStream(
      'Dự án hiện có 114 công việc [R1]. Tỷ lệ hoàn thành đạt 64.9% [R1].',
      controller.signal,
    )) {
      receivedFrames.push(frame.pcm960);
    }

    expect(azureCalls).toBe(1); // Tripped 429 cooldown on 1st sentence, skipped Azure on 2nd!
    expect(fallbackCalls).toBe(2);
    expect(receivedFrames.length).toBe(2);
    expect(engine.activeProvider).toBe('piper_fallback');
  });

  it('Live PiperTtsFallback: synthesizes Vietnamese sentence into valid 960-sample 48kHz mono PCM frames', async () => {
    const modelsRoot = path.resolve(process.cwd(), '.data/javis-models');
    if (
      !fs.existsSync(
        path.join(
          modelsRoot,
          'vits-piper-vi_VN-vais1000-medium-int8',
          'vi_VN-vais1000-medium.onnx',
        ),
      )
    ) {
      return;
    }
    const piper = new PiperTtsFallback(modelsRoot);
    const frames: Int16Array[] = [];
    for await (const f of piper.synthesize48kFrames(
      'Xin chào phòng họp dự án.',
      new AbortController().signal,
    )) {
      expect(f.length).toBe(960);
      frames.push(f);
    }
    expect(frames.length).toBeGreaterThan(20); // > 400ms of real 48kHz speech
    const peak = frames.reduce((max, arr) => {
      for (let i = 0; i < arr.length; i++) {
        const a = Math.abs(arr[i]);
        if (a > max) max = a;
      }
      return max;
    }, 0);
    expect(peak).toBeGreaterThan(1000);
  }, 45_000);

  it('Human Voice Upgrade: extractSpokenBrief trims verbose numbered lists when rich UI exists and streams Hải Đăng sidecar first', async () => {
    const verbose =
      'Dự án hiện có 3 nhiệm vụ [R1]:\n1. **DATN-KI8-1** – Thiết kế kiến trúc (IN_PROGRESS) [R1]\n2. **DATN-KI8-2** – Tích hợp API (TODO) [R1]\n3. **DATN-KI8-3** – Kiểm thử E2E (TODO) [R1]\nMọi người xem bảng bên phải nhé.';
    const brief = extractSpokenBrief(verbose, {
      maxSentences: 2,
      stripListItems: true,
    });
    expect(brief).toContain('Dự án hiện có 3 nhiệm vụ [R1]');
    expect(brief).not.toContain('DATN-KI8-2');

    // Compound project-task key DATN-KI8-3 humanizes cleanly instead of spelling D A T N K I 8 3
    const normCompound = normalizeForVietnameseSpeech(
      'Đã tạo xong DATN-KI8-3 ở trạng thái TODO [R1].',
    );
    expect(normCompound).toContain('mã số 3');
    expect(normCompound).not.toContain('D A T N');

    // Sidecar VieNeu ('Hải Đăng') takes priority over Azure/Piper when sidecarSynthesize is configured
    const pcmBytes = Buffer.alloc(1920, 4); // exact 1 frame of 960 16-bit samples
    const engine = new AzureOrPiperTtsEngine({
      ttsProvider: 'vieneu',
      ttsVoice: 'Hải Đăng',
      sidecarSynthesize: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield new Uint8Array(pcmBytes);
          },
        }),
    });
    const out: Int16Array[] = [];
    for await (const f of engine.synthesizeStream(
      'Mình đã ghim danh sách bên phải nhé [R1].',
      new AbortController().signal,
    )) {
      out.push(f.pcm960);
    }
    expect(out).toHaveLength(1);
    expect(engine.activeProvider).toBe('sidecar_vieneu');
  });
});
