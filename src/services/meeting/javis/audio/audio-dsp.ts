const INT16_NORM = 1 / 32768;
const FIR_TAPS = 21;
const FIR_HISTORY_LEN = FIR_TAPS - 1;

/**
 * Compute symmetric 21-tap Hamming-windowed sinc low-pass filter coefficients
 * with cutoff ~6,800 Hz at 48,000 Hz sample rate (>35 dB stopband attenuation above 12 kHz).
 */
function buildLowPassCoeffs48kTo16k(): Float32Array {
  const coeffs = new Float32Array(FIR_TAPS);
  const fc = 6_800 / 48_000;
  const center = (FIR_TAPS - 1) / 2;
  let sum = 0;
  for (let n = 0; n < FIR_TAPS; n++) {
    const k = n - center;
    const sinc =
      k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k);
    const hamming = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (FIR_TAPS - 1));
    const val = sinc * hamming;
    coeffs[n] = val;
    sum += val;
  }
  for (let n = 0; n < FIR_TAPS; n++) {
    coeffs[n] /= sum;
  }
  return coeffs;
}

const FIR_COEFFS_48K_TO_16K = buildLowPassCoeffs48kTo16k();

/** Compute RMS level in dBFS for 16-bit signed PCM. Returns -100 for digital silence. */
export function computeRmsDbfs(pcm: Int16Array): number {
  if (pcm.length === 0) return -100;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const x = pcm[i] * INT16_NORM;
    sumSq += x * x;
  }
  const rms = Math.sqrt(sumSq / pcm.length);
  if (rms <= 1e-5) return -100;
  return 20 * Math.log10(rms);
}

/**
 * Stateful polyphase-equivalent 3:1 decimator (48 kHz Int16 -> 16 kHz normalized Float32 [-1, 1]).
 * Preserves exact 20-sample delay line and decimation phase across arbitrary frame boundaries.
 */
export class Decimator48kTo16k {
  private readonly history = new Float32Array(FIR_HISTORY_LEN);
  private phase = 0; // 0, 1, or 2

  process(pcm48k: Int16Array): Float32Array {
    const n = pcm48k.length;
    if (n === 0) return new Float32Array(0);

    const outLen =
      this.phase >= n ? 0 : Math.floor((n - 1 - this.phase) / 3) + 1;
    const out = new Float32Array(outLen);

    let outIdx = 0;
    let i = this.phase;
    while (i < n) {
      let acc = 0;
      for (let tap = 0; tap < FIR_TAPS; tap++) {
        const srcIdx = i - tap;
        const sample =
          srcIdx >= 0
            ? pcm48k[srcIdx] * INT16_NORM
            : this.history[FIR_HISTORY_LEN + srcIdx];
        acc += FIR_COEFFS_48K_TO_16K[tap] * sample;
      }
      out[outIdx++] = Math.max(-1, Math.min(1, acc));
      i += 3;
    }

    this.phase = i - n;

    // Update trailing 20-sample normalized history
    if (n >= FIR_HISTORY_LEN) {
      const start = n - FIR_HISTORY_LEN;
      for (let k = 0; k < FIR_HISTORY_LEN; k++) {
        this.history[k] = pcm48k[start + k] * INT16_NORM;
      }
    } else {
      const keep = FIR_HISTORY_LEN - n;
      this.history.copyWithin(0, n);
      for (let k = 0; k < n; k++) {
        this.history[keep + k] = pcm48k[k] * INT16_NORM;
      }
    }

    return out;
  }

  reset(): void {
    this.history.fill(0);
    this.phase = 0;
  }
}

/** Fixed-capacity Float32 circular ring buffer retaining pre-speech samples (e.g. 320ms = 5120 @ 16kHz). */
export class PreRollFloatRingBuffer {
  private readonly buf: Float32Array;
  private writePos = 0;
  private filled = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error('PreRollFloatRingBuffer capacity must be positive.');
    }
    this.buf = new Float32Array(capacity);
  }

  push(samples: Float32Array): void {
    const len = samples.length;
    if (len === 0) return;
    if (len >= this.capacity) {
      const tail = samples.subarray(len - this.capacity);
      this.buf.set(tail, 0);
      this.writePos = 0;
      this.filled = this.capacity;
      return;
    }
    const firstChunk = Math.min(len, this.capacity - this.writePos);
    this.buf.set(samples.subarray(0, firstChunk), this.writePos);
    const rem = len - firstChunk;
    if (rem > 0) {
      this.buf.set(samples.subarray(firstChunk), 0);
      this.writePos = rem;
    } else {
      this.writePos = (this.writePos + firstChunk) % this.capacity;
    }
    this.filled = Math.min(this.capacity, this.filled + len);
  }

  snapshot(): Float32Array {
    const out = new Float32Array(this.filled);
    if (this.filled === 0) return out;
    if (this.filled < this.capacity || this.writePos === 0) {
      out.set(this.buf.subarray(0, this.filled), 0);
      return out;
    }
    const tailLen = this.capacity - this.writePos;
    out.set(this.buf.subarray(this.writePos), 0);
    out.set(this.buf.subarray(0, this.writePos), tailLen);
    return out;
  }

  clear(): void {
    this.writePos = 0;
    this.filled = 0;
  }
}

/**
 * Coalesces 20ms (960-sample @ 48kHz) LiveKit frames into 40ms (1920-sample) batches
 * and enforces a hard upper bound (default 6 batches = 240ms) by dropping oldest batches.
 */
export class BoundedSpeakerFrameQueue {
  private halfBatch: Int16Array | null = null;
  private readonly batches: Int16Array[] = [];
  private dropped20msCount = 0;

  constructor(private readonly maxBatches = 6) {}

  get size(): number {
    return this.batches.length;
  }

  get droppedFrames(): number {
    return this.dropped20msCount;
  }

  push20msFrame(frame960: Int16Array): Int16Array | null {
    if (!this.halfBatch) {
      this.halfBatch = new Int16Array(frame960);
      return null;
    }
    const combined = new Int16Array(this.halfBatch.length + frame960.length);
    combined.set(this.halfBatch, 0);
    combined.set(frame960, this.halfBatch.length);
    this.halfBatch = null;

    if (this.batches.length >= this.maxBatches) {
      this.batches.shift();
      this.dropped20msCount += 2;
    }
    this.batches.push(combined);
    return combined;
  }

  shiftBatch(): Int16Array | undefined {
    return this.batches.shift();
  }

  clear(): void {
    this.halfBatch = null;
    this.batches.length = 0;
  }
}
