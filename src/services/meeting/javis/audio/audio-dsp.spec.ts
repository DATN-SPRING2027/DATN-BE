import {
  BoundedSpeakerFrameQueue,
  computeRmsDbfs,
  Decimator48kTo16k,
  PreRollFloatRingBuffer,
} from './audio-dsp';

describe('Phase V1 Audio DSP & Observation Gates (O1.1 - O1.3, O1.6)', () => {
  it('O1.1: normalizes Int16 [-32768..32767] strictly into Float32 [-1.0..1.0] and computes accurate dBFS', () => {
    const silence = new Int16Array(960);
    expect(computeRmsDbfs(silence)).toBeLessThanOrEqual(-96);

    // Full-scale square wave -> ~0 dBFS
    const loud = new Int16Array(960).fill(32767);
    expect(computeRmsDbfs(loud)).toBeGreaterThan(-0.1);
    expect(computeRmsDbfs(loud)).toBeLessThanOrEqual(0.01);

    const decimator = new Decimator48kTo16k();
    const extreme = new Int16Array(960);
    for (let i = 0; i < extreme.length; i++) {
      extreme[i] = i % 2 === 0 ? -32768 : 32767;
    }
    const out = decimator.process(extreme);
    expect(out.length).toBe(320);
    for (let i = 0; i < out.length; i++) {
      expect(Number.isFinite(out[i])).toBe(true);
      expect(Math.abs(out[i])).toBeLessThanOrEqual(1.05);
    }
  });

  it('O1.2: preserves exact FIR filter continuity across 20ms/40ms chunk boundaries and suppresses >8kHz aliasing', () => {
    const totalSamples = 48_000; // 1 second @ 48kHz
    const signal = new Int16Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      const s1k = Math.sin((2 * Math.PI * 1000 * i) / 48_000) * 0.6;
      signal[i] = Math.round(s1k * 32767);
    }

    // One-shot reference
    const refDec = new Decimator48kTo16k();
    const refOut = refDec.process(signal);

    // Chunked in 960-sample (20ms) frames like LiveKit AudioStream
    const chunkedDec = new Decimator48kTo16k();
    const chunks: Float32Array[] = [];
    for (let offset = 0; offset < totalSamples; offset += 960) {
      chunks.push(chunkedDec.process(signal.subarray(offset, offset + 960)));
    }
    const merged = new Float32Array(refOut.length);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.length;
    }

    expect(merged.length).toBe(refOut.length);
    for (let i = 0; i < refOut.length; i++) {
      expect(Math.abs(merged[i] - refOut[i])).toBeLessThan(1e-6);
    }

    // Aliasing suppression check: 14kHz tone (above 8kHz Nyquist) must be attenuated >= 30dB relative to 1kHz passband
    const highTone = new Int16Array(9600);
    for (let i = 0; i < highTone.length; i++) {
      highTone[i] = Math.round(
        Math.sin((2 * Math.PI * 14_000 * i) / 48_000) * 0.6 * 32767,
      );
    }
    const aliasDec = new Decimator48kTo16k();
    const aliasOut = aliasDec.process(highTone).subarray(100); // skip transient
    let sumSqPass = 0;
    const passSlice = refOut.subarray(100, 100 + aliasOut.length);
    for (let i = 0; i < passSlice.length; i++)
      sumSqPass += passSlice[i] * passSlice[i];
    let sumSqAlias = 0;
    for (let i = 0; i < aliasOut.length; i++)
      sumSqAlias += aliasOut[i] * aliasOut[i];
    const attenuationDb =
      10 * Math.log10(sumSqPass / Math.max(sumSqAlias, 1e-12));
    expect(attenuationDb).toBeGreaterThanOrEqual(30);
  });

  it('O1.3: PreRollFloatRingBuffer retains exact trailing 320ms (5120 samples @ 16kHz) before VAD onset', () => {
    const ring = new PreRollFloatRingBuffer(5120);
    for (let b = 0; b < 20; b++) {
      const block = new Float32Array(512).fill(b + 1);
      ring.push(block);
    }
    const snap = ring.snapshot();
    expect(snap.length).toBe(5120);
    // Last 10 blocks of 512 samples -> values 11..20
    expect(snap[0]).toBe(11);
    expect(snap[511]).toBe(11);
    expect(snap[5120 - 1]).toBe(20);
  });

  it('O1.6: BoundedSpeakerFrameQueue drops oldest batches and counts dropped frames on overflow', () => {
    const q = new BoundedSpeakerFrameQueue(6); // 6 * 40ms = 240ms max
    const frame20ms = new Int16Array(960).fill(42);
    // 20 frames of 20ms = 10 batches of 40ms -> 4 batches (8 frames = 160ms) dropped
    for (let i = 0; i < 20; i++) {
      q.push20msFrame(frame20ms);
    }
    expect(q.size).toBe(6);
    expect(q.droppedFrames).toBe(8);
  });
});
