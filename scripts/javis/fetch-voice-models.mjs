#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

const DEFAULT_OUT_DIR = path.resolve(process.cwd(), '.data/javis-models');
const outDir = path.resolve(
  process.argv[2] ?? process.env.JAVIS_MODELS_DIR ?? DEFAULT_OUT_DIR,
);

const ASSETS = [
  {
    id: 'silero-vad',
    fileName: 'silero_vad.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
    sha256:
      '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
    archive: false,
    expectedSubpath: 'silero_vad.onnx',
  },
  {
    id: 'zipformer-vi-30m-int8',
    fileName: 'sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2',
    sha256:
      'da8b637947091829d7ee9eda23da2a4ec7caa399233a3f4e34eb719fb2ea6b9b',
    archive: true,
    expectedSubpath: 'sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/tokens.txt',
  },
  {
    id: 'piper-vi-vais1000-int8',
    fileName: 'vits-piper-vi_VN-vais1000-medium-int8.tar.bz2',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-vi_VN-vais1000-medium-int8.tar.bz2',
    sha256:
      '60e8b82a27cfb9bfa527f5789f0879d02ec73a7397659973b937c823c326d5dd',
    archive: true,
    expectedSubpath: 'vits-piper-vi_VN-vais1000-medium-int8/tokens.txt',
  },
];

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function downloadWithRedirects(url, destPath, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) {
      reject(new Error(`Too many redirects fetching ${url}`));
      return;
    }
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'Continuum-Javis-Model-Fetcher/1.0' } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (
          [301, 302, 303, 307, 308].includes(status) &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(downloadWithRedirects(nextUrl, destPath, redirectsLeft - 1));
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} downloading ${url}`));
          return;
        }
        const tmpPath = `${destPath}.part`;
        const fileStream = fs.createWriteStream(tmpPath);
        res.pipe(fileStream);
        fileStream.on('finish', () => {
          fileStream.close(() => {
            fs.renameSync(tmpPath, destPath);
            resolve();
          });
        });
        fileStream.on('error', (err) => {
          fs.rmSync(tmpPath, { force: true });
          reject(err);
        });
      },
    );
    req.on('error', reject);
  });
}

function verifyTarSafe(archivePath) {
  const listing = execFileSync('tar', ['-tjf', archivePath], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  for (const rawLine of listing.split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (!entry) continue;
    if (
      path.isAbsolute(entry) ||
      entry.startsWith('/') ||
      entry.includes('..')
    ) {
      throw new Error(`Unsafe archive entry rejected: ${entry}`);
    }
  }
}

function writeAwakeChimePcm(targetPath) {
  // Pleasant 120ms two-note chime (A5 880Hz -> D6 1174.66Hz) at 48kHz 16-bit mono PCM
  const sampleRate = 48_000;
  const totalSamples = Math.floor(sampleRate * 0.12); // 5760 samples = 6 x 20ms frames
  const pcm = new Int16Array(totalSamples);
  const half = Math.floor(totalSamples / 2);
  for (let i = 0; i < totalSamples; i++) {
    const freq = i < half ? 880 : 1174.66;
    const localPos = i < half ? i / half : (i - half) / (totalSamples - half);
    const envelope = Math.sin(Math.PI * localPos) * 0.18;
    const sample = Math.sin((2 * Math.PI * freq * i) / sampleRate) * envelope;
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
  }
  fs.writeFileSync(
    targetPath,
    Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
  );
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const cacheDir = path.join(outDir, '.archives');
  fs.mkdirSync(cacheDir, { recursive: true });

  for (const asset of ASSETS) {
    const expectedPath = path.join(outDir, asset.expectedSubpath);
    if (fs.existsSync(expectedPath)) {
      if (!asset.archive && sha256File(expectedPath) !== asset.sha256) {
        fs.rmSync(expectedPath, { force: true });
      } else {
        console.log(`[ok] ${asset.id} already verified at ${expectedPath}`);
        continue;
      }
    }

    const downloadDest = asset.archive
      ? path.join(cacheDir, asset.fileName)
      : path.join(outDir, asset.fileName);

    if (
      !fs.existsSync(downloadDest) ||
      sha256File(downloadDest) !== asset.sha256
    ) {
      console.log(`[fetch] Downloading ${asset.fileName}...`);
      await downloadWithRedirects(asset.url, downloadDest);
    }

    const actualSha = sha256File(downloadDest);
    if (actualSha !== asset.sha256) {
      fs.rmSync(downloadDest, { force: true });
      throw new Error(
        `SHA-256 mismatch for ${asset.fileName}: expected ${asset.sha256}, got ${actualSha}`,
      );
    }
    console.log(`[verified] ${asset.fileName} sha256=${actualSha}`);

    if (asset.archive) {
      verifyTarSafe(downloadDest);
      execFileSync('tar', ['-xjf', downloadDest, '-C', outDir]);
      if (!fs.existsSync(expectedPath)) {
        throw new Error(
          `Expected extracted file missing after unpack: ${expectedPath}`,
        );
      }
      fs.rmSync(downloadDest, { force: true });
    }
  }

  fs.rmSync(cacheDir, { recursive: true, force: true });

  const fillersDir = path.join(outDir, 'fillers');
  fs.mkdirSync(fillersDir, { recursive: true });
  const chimePath = path.join(fillersDir, 'chime_awake.pcm');
  writeAwakeChimePcm(chimePath);
  await synthesizeStaticFillers(outDir, fillersDir);
  console.log(`[ready] Javis models & 48kHz static fillers ready at ${outDir}`);
}

async function synthesizeStaticFillers(modelsRoot, fillersDir) {
  const specs = [
    { file: 'filler_checking.pcm', text: 'Để mình kiểm tra nhanh nhé.' },
    {
      file: 'filler_searching.pcm',
      text: 'Đợi mình tra dữ liệu dự án một chút.',
    },
    {
      file: 'filler_confirm_needed.pcm',
      text: 'Mình cần đúng người vừa gọi xác nhận thao tác này nhé.',
    },
  ];
  if (specs.every((s) => fs.existsSync(path.join(fillersDir, s.file)))) {
    console.log('[ok] Static 48kHz PCM voice fillers already exist.');
    return;
  }
  const sherpaMod = await import('sherpa-onnx-node');
  const sherpa = sherpaMod.default ?? sherpaMod;
  const espeakMod = await import('@echogarden/espeak-ng-emscripten');
  const espeakFactory = espeakMod.default ?? espeakMod;
  const wasm = await espeakFactory();
  const worker = new wasm.eSpeakNGWorker();
  worker.set_voice('vi');

  const piperDir = path.join(modelsRoot, 'vits-piper-vi_VN-vais1000-medium-int8');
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
  const resampler = new sherpa.LinearResampler(tts.sampleRate, 48_000);

  for (const spec of specs) {
    const target = path.join(fillersDir, spec.file);
    const { ipa } = worker.synthesize_ipa(spec.text);
    const cps = ipa
      .replace(/_/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => [...line.normalize('NFD')].map((ch) => ch.codePointAt(0)));
    const audio = await tts.generateAsync({
      text: '',
      sid: 0,
      speed: 1.02,
      generationConfig: new sherpa.GenerationConfig({
        phonemeCodepoints: cps,
        sid: 0,
        speed: 1.02,
      }),
    });
    const s48 = resampler.flush(audio.samples);
    resampler.reset();
    const pcm = new Int16Array(s48.length);
    for (let i = 0; i < s48.length; i++) {
      const clamped = Math.max(-1, Math.min(1, s48[i] * 0.85));
      pcm[i] = Math.round(clamped * 32767);
    }
    fs.writeFileSync(
      target,
      Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
    );
    console.log(
      `[filler] Wrote ${spec.file} (${(pcm.length / 48000).toFixed(2)}s @ 48kHz)`,
    );
  }
  worker.__destroy__?.();
}

main().catch((err) => {
  console.error('[error] fetch-voice-models failed:', err);
  process.exit(1);
});
