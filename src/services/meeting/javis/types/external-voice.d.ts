declare module 'sherpa-onnx-node' {
  export interface SileroVadModelConfig {
    model: string;
    threshold?: number;
    minSilenceDuration?: number;
    minSpeechDuration?: number;
    windowSize?: number;
    maxSpeechDuration?: number;
  }

  export interface VadConfig {
    sileroVad?: SileroVadModelConfig;
    sampleRate?: number;
    numThreads?: number;
    provider?: string;
    debug?: number | boolean;
  }

  export interface SpeechSegment {
    start: number;
    samples: Float32Array;
  }

  export class Vad {
    constructor(config: VadConfig, bufferSizeInSeconds: number);
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    isDetected(): boolean;
    front(enableExternalBuffer?: boolean): SpeechSegment;
    pop(): void;
    clear(): void;
    reset(): void;
    flush(): void;
  }

  export interface OfflineTransducerModelConfig {
    encoder: string;
    decoder: string;
    joiner: string;
  }

  export interface OfflineModelConfig {
    transducer?: OfflineTransducerModelConfig;
    tokens: string;
    numThreads?: number;
    provider?: string;
    debug?: number | boolean;
    modelType?: string;
    modelingUnit?: string;
    bpeVocab?: string;
  }

  export interface OfflineRecognizerConfig {
    featConfig?: { sampleRate?: number; featureDim?: number };
    modelConfig: OfflineModelConfig;
    decodingMethod?: string;
    hotwordsFile?: string;
    hotwordsScore?: number;
  }

  export interface OfflineStream {
    acceptWaveform(waveform: {
      sampleRate: number;
      samples: Float32Array;
    }): void;
  }

  export interface OfflineRecognizerResult {
    text: string;
    tokens?: string[];
    timestamps?: number[];
  }

  export class OfflineRecognizer {
    constructor(config: OfflineRecognizerConfig);
    static createAsync(
      config: OfflineRecognizerConfig,
    ): Promise<OfflineRecognizer>;
    createStream(hotwords?: string): OfflineStream;
    decode(stream: OfflineStream): void;
    decodeAsync(stream: OfflineStream): Promise<OfflineRecognizerResult>;
    getResult(stream: OfflineStream): OfflineRecognizerResult;
  }

  export class GenerationConfig {
    constructor(opts?: {
      silenceScale?: number;
      speed?: number;
      sid?: number;
      phonemeCodepoints?: number[][];
    });
  }

  export interface OfflineTtsConfig {
    model: {
      vits?: {
        model: string;
        tokens: string;
        lexicon?: string;
        noiseScale?: number;
        noiseScaleW?: number;
        lengthScale?: number;
      };
      numThreads?: number;
      provider?: string;
      debug?: number | boolean;
    };
    maxNumSentences?: number;
    silenceScale?: number;
  }

  export interface GeneratedAudio {
    samples: Float32Array;
    sampleRate: number;
  }

  export class OfflineTts {
    readonly sampleRate: number;
    readonly numSpeakers: number;
    constructor(config: OfflineTtsConfig);
    static createAsync(config: OfflineTtsConfig): Promise<OfflineTts>;
    generate(req: {
      text: string;
      sid: number;
      speed: number;
      generationConfig?: GenerationConfig;
    }): GeneratedAudio;
    generateAsync(req: {
      text: string;
      sid: number;
      speed: number;
      generationConfig?: GenerationConfig;
      onProgress?: (info: {
        samples: Float32Array;
        progress: number;
      }) => number | boolean | void;
    }): Promise<GeneratedAudio>;
  }

  export class LinearResampler {
    constructor(inputSampleRate: number, outputSampleRate: number);
    resample(samples: Float32Array): Float32Array;
    flush(samples: Float32Array): Float32Array;
    reset(): void;
  }

  export function readWave(filePath: string): {
    samples: Float32Array;
    sampleRate: number;
  };
  export function writeWave(
    filePath: string,
    audio: { samples: Float32Array; sampleRate: number },
  ): void;
}

declare module '@echogarden/espeak-ng-emscripten' {
  export class eSpeakNGWorker {
    set_voice(voice: string): void;
    synthesize_ipa(text: string): { code: number; ipa: string };
    __destroy__?(): void;
  }

  export interface EspeakModule {
    eSpeakNGWorker: new () => eSpeakNGWorker;
  }

  export default function espeakFactory(opts?: {
    print?: (msg: string) => void;
    printErr?: (msg: string) => void;
  }): Promise<EspeakModule>;
}
