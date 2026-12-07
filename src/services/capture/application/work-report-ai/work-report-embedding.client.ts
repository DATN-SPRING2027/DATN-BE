import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WorkNoteLlmSecurityGateway } from '../work-note-agent/security/llm-security-gateway';
import { securityPolicyFromConfig } from '../work-note-agent/security/sensitive-data.masker';

export interface EmbeddingBatchResult {
  vectors: number[][];
  backend: 'REMOTE_API' | 'LOCAL_HASHED_NGRAM';
}

const LOCAL_VECTOR_DIM = 512;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 12_000;
const MAX_TEXTS_PER_CALL = 128;

const VIETNAMESE_STOPWORDS = new Set([
  'và',
  'va',
  'của',
  'cua',
  'cho',
  'các',
  'cac',
  'với',
  'voi',
  'trong',
  'tại',
  'tai',
  'là',
  'la',
  'được',
  'duoc',
  'có',
  'co',
  'này',
  'nay',
  'để',
  'de',
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'have',
  'has',
  'was',
  'were',
  'are',
]);

/**
 * Normalizes Vietnamese & English text to lowercase ASCII-folded tokens for
 * zero-GPU local feature hashing and lexical-semantic matching.
 */
export function normalizeForSemanticMatch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fnv1aHash(str: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Zero-GPU signed feature-hashing embedding (unigrams + bigrams + char 3-grams, L2-normalized).
 * Deterministic, fast (< 2ms for 100 strings), handles Vietnamese & English morphology well.
 */
export function computeLocalHashedEmbedding(text: string): number[] {
  const vec = new Float64Array(LOCAL_VECTOR_DIM);
  const normalized = normalizeForSemanticMatch(text);
  if (!normalized) {
    return Array.from(vec);
  }

  const tokens = normalized
    .split(' ')
    .filter((tok) => tok.length >= 2 && !VIETNAMESE_STOPWORDS.has(tok));

  const addFeature = (feature: string, weight: number) => {
    const bucket = fnv1aHash(feature, 2166136261) % LOCAL_VECTOR_DIM;
    const sign = (fnv1aHash(feature, 374761393) & 1) === 0 ? 1 : -1;
    vec[bucket] += sign * weight;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    addFeature(`w:${tok}`, 2.0);
    if (i + 1 < tokens.length) {
      addFeature(`bg:${tok}_${tokens[i + 1]}`, 1.6);
    }
    if (tok.length >= 4) {
      for (let c = 0; c <= tok.length - 3; c++) {
        addFeature(`c3:${tok.slice(c, c + 3)}`, 0.45);
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < LOCAL_VECTOR_DIM; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq === 0) {
    return Array.from(vec);
  }
  const invNorm = 1 / Math.sqrt(normSq);
  const out = new Array<number>(LOCAL_VECTOR_DIM);
  for (let i = 0; i < LOCAL_VECTOR_DIM; i++) {
    out[i] = vec[i] * invNorm;
  }
  return out;
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, sim));
}

@Injectable()
export class WorkReportEmbeddingClient {
  private readonly logger = new Logger(WorkReportEmbeddingClient.name);

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly fetcher: typeof fetch = fetch,
  ) {}

  private resolveRemoteConfig(): {
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
  } | null {
    if (!this.config) return null;
    const enabled = this.config.get<boolean | string>('WORK_REPORT_AI_ENABLED');
    if (enabled !== true && enabled !== 'true') return null;

    const baseUrl = this.config
      .get<string>('WORK_REPORT_AI_EMBEDDING_BASE_URL')
      ?.trim();
    const apiKey = this.config
      .get<string>('WORK_REPORT_AI_EMBEDDING_API_KEY')
      ?.trim();
    const model = this.config
      .get<string>('WORK_REPORT_AI_EMBEDDING_MODEL')
      ?.trim();
    if (!baseUrl || !apiKey || !model) return null;

    const rawTimeout = Number(
      this.config.get<number | string>('WORK_REPORT_AI_TIMEOUT_MS') ??
        DEFAULT_EMBEDDING_TIMEOUT_MS,
    );
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 60_000
        ? Math.round(rawTimeout)
        : DEFAULT_EMBEDDING_TIMEOUT_MS;

    return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model, timeoutMs };
  }

  private createSecurityGateway(): WorkNoteLlmSecurityGateway | null {
    if (!this.config) return null;
    return new WorkNoteLlmSecurityGateway(
      securityPolicyFromConfig(this.config),
    );
  }

  /**
   * Embeds an arbitrarily sized batch of strings, chunking remote API requests
   * into MAX_TEXTS_PER_CALL slices so every input text retains its exact vector
   * in 1-to-1 input order.
   * Security: ALWAYS masks texts via WorkNoteLlmSecurityGateway BEFORE sending
   * to any external embedding provider. Falls back cleanly to zero-GPU local
   * feature-hashing vectors (uniformly across the entire batch) if external
   * provider is disabled, fails, returns misaligned/malformed vectors, or times out.
   */
  async embedBatch(texts: readonly string[]): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return { vectors: [], backend: 'LOCAL_HASHED_NGRAM' };
    }
    const remote = this.resolveRemoteConfig();

    if (!remote) {
      return {
        vectors: texts.map((t) => computeLocalHashedEmbedding(t)),
        backend: 'LOCAL_HASHED_NGRAM',
      };
    }

    // Mandatory pre-external-API sensitive data masking & blocking gate across ALL inputs.
    const gateway = this.createSecurityGateway();
    const sanitizedTexts = gateway ? gateway.maskTexts(texts) : [...texts];

    try {
      const endpoint = remote.baseUrl.endsWith('/embeddings')
        ? remote.baseUrl
        : `${remote.baseUrl}/embeddings`;
      const allVectors: number[][] = [];
      let expectedDim: number | null = null;

      for (
        let offset = 0;
        offset < sanitizedTexts.length;
        offset += MAX_TEXTS_PER_CALL
      ) {
        const chunk = sanitizedTexts.slice(offset, offset + MAX_TEXTS_PER_CALL);
        const response = await this.fetcher(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${remote.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            model: remote.model,
            input: chunk,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(remote.timeoutMs),
        });

        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`EMBEDDING_HTTP_${response.status}`);
        }

        const body = (await response.json()) as {
          data?: Array<{ index?: unknown; embedding?: unknown }>;
        };
        if (!Array.isArray(body?.data) || body.data.length !== chunk.length) {
          throw new Error('EMBEDDING_RESPONSE_INVALID');
        }

        const hasAnyIndex = body.data.some((row) => row?.index !== undefined);
        const chunkVectors = new Array<number[] | undefined>(chunk.length);

        for (let pos = 0; pos < body.data.length; pos++) {
          const row = body.data[pos];
          if (!row || typeof row !== 'object') {
            throw new Error('EMBEDDING_RESPONSE_INVALID');
          }
          let targetIndex: number;
          if (hasAnyIndex) {
            if (
              typeof row.index !== 'number' ||
              !Number.isInteger(row.index) ||
              row.index < 0 ||
              row.index >= chunk.length
            ) {
              throw new Error('EMBEDDING_INDEX_INVALID');
            }
            targetIndex = row.index;
          } else {
            targetIndex = pos;
          }
          if (chunkVectors[targetIndex] !== undefined) {
            throw new Error('EMBEDDING_INDEX_DUPLICATE');
          }
          if (
            !Array.isArray(row.embedding) ||
            row.embedding.length === 0 ||
            row.embedding.some(
              (n) => typeof n !== 'number' || !Number.isFinite(n),
            )
          ) {
            throw new Error('EMBEDDING_VECTOR_INVALID');
          }
          const vec = row.embedding as number[];
          if (expectedDim === null) {
            expectedDim = vec.length;
          } else if (vec.length !== expectedDim) {
            throw new Error('EMBEDDING_DIMENSION_MISMATCH');
          }
          chunkVectors[targetIndex] = vec;
        }

        for (const vec of chunkVectors) {
          if (!vec) {
            throw new Error('EMBEDDING_RESPONSE_INCOMPLETE');
          }
          allVectors.push(vec);
        }
      }

      return { vectors: allVectors, backend: 'REMOTE_API' };
    } catch (error) {
      this.logger.warn(
        `Remote embedding failed (${error instanceof Error ? error.message : 'unknown'}); falling back to local hashed n-gram vectors.`,
      );
      return {
        vectors: sanitizedTexts.map((t) => computeLocalHashedEmbedding(t)),
        backend: 'LOCAL_HASHED_NGRAM',
      };
    }
  }
}
