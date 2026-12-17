import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { AgentMessage } from '../work-note-agent/work-note-agent.types';
import {
  SensitiveDataBlockedException,
  WorkNoteLlmSecurityGateway,
} from '../work-note-agent/security/llm-security-gateway';
import { securityPolicyFromConfig } from '../work-note-agent/security/sensitive-data.masker';
import type { SecurityReport } from '../work-note-agent/security/security.types';

export interface WorkReportLlmJsonResult<T> {
  data: T;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  security: SecurityReport;
}

const DEFAULT_LLM_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_TOKENS = 2048;
const MAX_RESPONSE_BYTES = 512_000;

@Injectable()
export class WorkReportLlmClient {
  private readonly logger = new Logger(WorkReportLlmClient.name);

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly fetcher: typeof fetch = fetch,
  ) {}

  securityGateway(): WorkNoteLlmSecurityGateway {
    const cfg =
      this.config ?? ({ get: () => undefined } as unknown as ConfigService);
    return new WorkNoteLlmSecurityGateway(securityPolicyFromConfig(cfg));
  }

  private resolveConfig(): {
    endpoint: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    maxTokens: number;
  } | null {
    if (!this.config) return null;
    const enabled = this.config.get<boolean | string>('WORK_REPORT_AI_ENABLED');
    if (enabled !== true && enabled !== 'true') return null;

    const dedicatedApiKey = this.config
      .get<string>('WORK_REPORT_AI_LLM_API_KEY')
      ?.trim();
    const dedicatedModel = this.config
      .get<string>('WORK_REPORT_AI_LLM_MODEL')
      ?.trim();
    const dedicatedBaseUrl = this.config
      .get<string>('WORK_REPORT_AI_LLM_BASE_URL')
      ?.trim();

    const fallbackApiKey = this.config.get<string>('XKIRO_API_KEY')?.trim();
    const fallbackModel = this.config.get<string>('XKIRO_MODEL')?.trim();

    const apiKey = dedicatedApiKey || fallbackApiKey || '';
    const model = dedicatedModel || fallbackModel || '';
    if (!apiKey || !model) return null;

    const baseUrl = (dedicatedBaseUrl || 'https://api.xkiro.com/v1').replace(
      /\/+$/,
      '',
    );
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;

    const rawTimeout = Number(
      this.config.get<number | string>('WORK_REPORT_AI_TIMEOUT_MS') ??
        DEFAULT_LLM_TIMEOUT_MS,
    );
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 90_000
        ? Math.round(rawTimeout)
        : DEFAULT_LLM_TIMEOUT_MS;

    return {
      endpoint,
      apiKey,
      model,
      timeoutMs,
      maxTokens: DEFAULT_MAX_TOKENS,
    };
  }

  isLlmConfigured(): boolean {
    return this.resolveConfig() !== null;
  }

  /**
   * Executes a structured JSON completion guarded by WorkNoteLlmSecurityGateway.
   * - SensitiveDataBlockedException is ALWAYS propagated (fail-closed, zero leakage).
   * - Network/HTTP/JSON failures return null so callers can run deterministic symbolic fallback.
   */
  async completeJson<T>(
    messages: readonly AgentMessage[],
    purpose: string,
    validate: (parsed: unknown) => T | null,
  ): Promise<WorkReportLlmJsonResult<T> | null> {
    const gateway = this.securityGateway();
    // Always run the security gateway precheck even when LLM is off so BLOCK-level
    // secrets are detected consistently and never leave the server.
    const guarded = gateway.protectRequest(messages);

    const cfg = this.resolveConfig();
    if (!cfg) {
      return null;
    }

    const payload = JSON.stringify({
      model: cfg.model,
      messages: guarded.messages,
      stream: false,
      temperature: 0.1,
      max_tokens: cfg.maxTokens,
      response_format: { type: 'json_object' },
      user: `work-report-${purpose}-${randomUUID()}`.slice(0, 96),
    });

    // Wave 4 cost & reliability policy (SHARED_AI_CONTRACT_V1 §7): single LLM call per user action, no BE-side paid retries.
    const maxAttempts = 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await this.fetcher(cfg.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: payload,
          redirect: 'error',
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });

        if (!response.ok) {
          const retryable = [429, 500, 502, 503].includes(response.status);
          await response.body?.cancel().catch(() => undefined);
          if (retryable && attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
            continue;
          }
          this.logger.warn(
            `WorkReport LLM (${purpose}) returned HTTP ${response.status}; using symbolic fallback.`,
          );
          return null;
        }

        const rawText = await this.readBoundedText(response);
        const envelope = JSON.parse(rawText) as {
          choices?: Array<{
            finish_reason?: string;
            message?: { content?: string };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const content = envelope?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          return null;
        }

        const checked = gateway.validateOutput(content, guarded, 'analysis');
        const cleanedJson = extractJsonObject(checked.content);
        if (!cleanedJson) {
          return null;
        }
        const parsed: unknown = JSON.parse(cleanedJson);
        const validated = validate(parsed);
        if (validated === null) {
          this.logger.warn(
            `WorkReport LLM (${purpose}) output failed schema check; using symbolic fallback.`,
          );
          return null;
        }

        return {
          data: validated,
          model: cfg.model,
          promptTokens:
            typeof envelope.usage?.prompt_tokens === 'number'
              ? envelope.usage.prompt_tokens
              : null,
          completionTokens:
            typeof envelope.usage?.completion_tokens === 'number'
              ? envelope.usage.completion_tokens
              : null,
          security: gateway.report(guarded, checked),
        };
      } catch (error) {
        if (error instanceof SensitiveDataBlockedException) {
          throw error;
        }
        this.logger.warn(
          `WorkReport LLM (${purpose}) failed on attempt ${attempt}: ${error instanceof Error ? error.message : 'unknown'}.`,
        );
        return null;
      }
    }

    return null;
  }

  private async readBoundedText(response: Response): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) {
      return response.text();
    }
    const decoder = new TextDecoder();
    let bytes = 0;
    let out = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('LLM_RESPONSE_OVERSIZED');
      }
      out += decoder.decode(chunk.value, { stream: true });
    }
    out += decoder.decode();
    return out;
  }
}

function extractJsonObject(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    const inner = fenceMatch[1].trim();
    if (inner.startsWith('{') && inner.endsWith('}')) return inner;
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return null;
}
