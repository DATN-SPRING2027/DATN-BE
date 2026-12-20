import {
  type AiChatAnswerDisposition,
  type AiChatCitationDto,
  type AiChatCognitiveTier,
  type AiChatRetrievalStepDto,
  type AiChatSseFrame,
  SAFE_PROGRESS_PHASE_LABELS,
  extractSanitizedStepsAndSessionCitations,
  isOperationalSagCitation,
  mapSagCitation,
  mapSagStreamTimings,
  sanitizeAbstentionExplanation,
  sanitizeAnswerDisposition,
  sanitizeCognitivePhase,
  sanitizeDeltaVerificationTier,
  sanitizeProgressPhase,
  sanitizeReasonToken,
  sanitizeResultSummary,
  sanitizeRetryReason,
  sanitizeStepRefs,
  sanitizeSubTools,
  sanitizeThoughtDelta,
  sanitizeThoughtText,
} from './ai-chat.types';

const ALLOWED_COGNITIVE_TIERS: ReadonlySet<string> =
  new Set<AiChatCognitiveTier>([
    'tier0_instant',
    'tier1_fast_grounded',
    'tier2_deep_ooda',
    'cortex_fast',
    'cortex_deep',
  ]);

const SAFE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  SEARCH_UNAVAILABLE:
    'Knowledge search index is temporarily unavailable. Please try again.',
  LLM_TIMEOUT: 'AI generation timed out. Please try again.',
  LLM_RATE_LIMIT: 'AI model is temporarily busy. Please retry in a moment.',
  LLM_UNAVAILABLE: 'AI model is currently unavailable.',
  CONFIGURATION_ERROR: 'AI Chat model is not configured on the engine.',
  STREAM_ERROR: 'AI response stream encountered an error. Please try again.',
  CANCELLED: 'Generation was stopped.',
  SOURCE_REVOKED_IN_FLIGHT:
    'This response was withheld because one or more referenced knowledge sources were revoked or are no longer authorized.',
  MEMBERSHIP_REVOKED_IN_FLIGHT:
    'This response was withheld because your active membership or access to this project changed.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return 0;
}

function sanitizeFailureEvent(
  eventType: string,
  payload: Record<string, unknown>,
): Extract<AiChatSseFrame, { event: 'failed' }> {
  const messageId =
    typeof payload.message_id === 'string' && payload.message_id.trim()
      ? payload.message_id.trim().slice(0, 128)
      : undefined;
  const replyToMessageId =
    typeof payload.reply_to_message_id === 'string' &&
    payload.reply_to_message_id.trim()
      ? payload.reply_to_message_id.trim().slice(0, 128)
      : undefined;
  const regeneratedFromMessageId =
    typeof payload.regenerated_from_message_id === 'string' &&
    payload.regenerated_from_message_id.trim()
      ? payload.regenerated_from_message_id.trim().slice(0, 128)
      : undefined;

  const revokedBySecurityGuard =
    payload.revoked_by_security_guard === true ||
    payload.revokedBySecurityGuard === true;
  const timings = mapSagStreamTimings(payload.timings);

  if (eventType === 'run.cancelled') {
    if (revokedBySecurityGuard) {
      return {
        event: 'failed',
        data: {
          code: 'SOURCE_REVOKED_IN_FLIGHT',
          message: SAFE_ERROR_MESSAGES.SOURCE_REVOKED_IN_FLIGHT,
          retryable: false,
          revokedBySecurityGuard: true,
          ...(messageId ? { messageId } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(regeneratedFromMessageId ? { regeneratedFromMessageId } : {}),
          ...(timings ? { timings } : {}),
        },
      };
    }
    return {
      event: 'failed',
      data: {
        code: 'CANCELLED',
        message: SAFE_ERROR_MESSAGES.CANCELLED,
        retryable: true,
        ...(messageId ? { messageId } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(regeneratedFromMessageId ? { regeneratedFromMessageId } : {}),
        ...(timings ? { timings } : {}),
      },
    };
  }

  const errorObj = isRecord(payload.error) ? payload.error : {};
  const normalizedCode =
    typeof errorObj.code === 'string' ? errorObj.code.trim().toUpperCase() : '';
  const rawCode = /^[A-Z0-9_]{2,64}$/.test(normalizedCode)
    ? normalizedCode
    : 'STREAM_ERROR';
  const retryable =
    typeof errorObj.retryable === 'boolean' ? errorObj.retryable : true;
  const message =
    SAFE_ERROR_MESSAGES[rawCode] ??
    'Unable to complete the AI response. Please try again.';

  return {
    event: 'failed',
    data: {
      code: rawCode,
      message,
      retryable,
      ...(messageId ? { messageId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(regeneratedFromMessageId ? { regeneratedFromMessageId } : {}),
      ...(revokedBySecurityGuard ? { revokedBySecurityGuard: true } : {}),
      ...(timings ? { timings } : {}),
    },
  };
}

function parseRawSseFrame(
  rawBlock: string,
): { eventName: string; dataText: string } | null {
  const lines = rawBlock.split('\n');
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const rawLine of lines) {
    if (!rawLine || rawLine.startsWith(':')) {
      continue;
    }
    const colonIdx = rawLine.indexOf(':');
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      eventName = value.trim() || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return {
    eventName,
    dataText: dataLines.join('\n'),
  };
}

function sanitizeStepId(raw: unknown, prefix: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 96);
  return cleaned ? `${prefix}${cleaned}` : undefined;
}

function extractTurnNumber(
  parsed: Record<string, unknown>,
  payload: Record<string, unknown>,
): number | undefined {
  const raw = parsed.turn ?? payload.turn;
  if (
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= 1 &&
    Number.isSafeInteger(raw)
  ) {
    return raw;
  }
  return undefined;
}

function extractDurationMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return 0;
}

export async function* transformSagSseStream(
  stream: ReadableStream<Uint8Array>,
  context: Readonly<{
    threadId: string;
    signal?: AbortSignal;
    onDiagnostics?: (value: unknown) => void;
  }>,
): AsyncGenerator<AiChatSseFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pendingCarriageReturn = false;
  let terminalEmitted = false;
  let sawToolExecution = false;
  let fallbackToolCounter = 0;
  const collectedSteps: AiChatRetrievalStepDto[] = [];
  const startedToolLabels = new Map<string, string>();
  const activeModelTurns = new Map<number, 'thinking' | 'answer'>();
  const streamedThoughts = new Map<string, string>();

  function normalizeChunk(decoded: string): string {
    let text = decoded;
    if (pendingCarriageReturn) {
      pendingCarriageReturn = false;
      if (text.startsWith('\n')) {
        text = text.slice(1);
      }
    }
    if (text.endsWith('\r')) {
      pendingCarriageReturn = true;
      text = `${text.slice(0, -1)}\n`;
    }
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function* processFrame(
    eventName: string,
    dataText: string,
  ): Generator<AiChatSseFrame> {
    if (terminalEmitted) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(dataText);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const effectiveType =
      typeof parsed.type === 'string' && parsed.type.trim()
        ? parsed.type.trim()
        : eventName;
    const payload = isRecord(parsed.payload) ? parsed.payload : parsed;

    if (effectiveType === 'run.started') {
      const runId =
        typeof parsed.run_id === 'string' && parsed.run_id.trim()
          ? parsed.run_id.trim().slice(0, 128)
          : '';
      const userMessageId =
        typeof payload.user_message_id === 'string' &&
        payload.user_message_id.trim()
          ? payload.user_message_id.trim().slice(0, 128)
          : undefined;
      yield {
        event: 'started',
        data: {
          runId,
          threadId: context.threadId,
          ...(userMessageId ? { userMessageId } : {}),
        },
      };
      if (isRecord(payload.session_context)) {
        const mode =
          typeof payload.session_context.mode === 'string'
            ? payload.session_context.mode.trim().slice(0, 32)
            : '';
        if (mode && mode !== 'off') {
          const durationMs = extractDurationMs(
            payload.session_context.ms ?? payload.session_context.duration_ms,
          );
          const cleanSessionStep: AiChatRetrievalStepDto = {
            kind: 'session_context',
            label: 'Session Memory (ECCE)',
            durationMs,
            mode,
          };
          collectedSteps.push(cleanSessionStep);
          yield {
            event: 'step',
            data: {
              id: 'session-context',
              status: 'completed',
              ...cleanSessionStep,
            },
          };
        }
      }
      return;
    }

    if (effectiveType === 'stream.progress' || effectiveType === 'progress') {
      const phase = sanitizeProgressPhase(payload.phase);
      if (!phase) return;
      const elapsedMs = extractDurationMs(
        payload.elapsed_ms ?? payload.elapsedMs,
      );
      yield {
        event: 'progress',
        data: {
          phase,
          label: SAFE_PROGRESS_PHASE_LABELS[phase],
          elapsedMs,
        },
      };
      return;
    }

    if (effectiveType === 'turn.started') {
      const turn = extractTurnNumber(parsed, payload);
      if (turn !== undefined) {
        const toolCount =
          typeof payload.tool_count === 'number' && payload.tool_count > 0
            ? payload.tool_count
            : 0;
        const phase = sanitizeCognitivePhase(payload.phase);
        const kind: 'thinking' | 'answer' =
          toolCount > 0 &&
          (phase !== undefined || (turn === 1 && !sawToolExecution))
            ? 'thinking'
            : 'answer';
        const label = kind === 'thinking' ? 'Reasoning' : 'Answer Synthesis';
        activeModelTurns.set(turn, kind);
        yield {
          event: 'step',
          data: {
            id: `model-turn-${turn}`,
            status: 'running',
            kind,
            label,
            durationMs: 0,
            ...(kind === 'thinking' && phase ? { phase } : {}),
          },
        };
      }
      return;
    }

    if (effectiveType === 'reasoning.delta') {
      const safeDelta = sanitizeThoughtDelta(payload.delta);
      if (!safeDelta) return;
      const turn = extractTurnNumber(parsed, payload);
      const stepId = turn !== undefined ? `model-turn-${turn}` : 'model-turn-1';
      if (turn !== undefined && !activeModelTurns.has(turn)) {
        const phase = sanitizeCognitivePhase(payload.phase);
        activeModelTurns.set(turn, 'thinking');
        yield {
          event: 'step',
          data: {
            id: stepId,
            status: 'running',
            kind: 'thinking',
            label: 'Reasoning',
            durationMs: 0,
            ...(phase ? { phase } : {}),
          },
        };
      }
      const prev = streamedThoughts.get(stepId) ?? '';
      if (prev.length < 16000) {
        streamedThoughts.set(stepId, `${prev}${safeDelta}`.slice(0, 16000));
      }
      yield {
        event: 'thought',
        data: {
          stepId,
          text: safeDelta,
        },
      };
      return;
    }

    if (effectiveType === 'message.completed') {
      const msg = isRecord(payload.message) ? payload.message : null;
      if (msg && msg.role === 'assistant') {
        const turn = extractTurnNumber(parsed, payload);
        const stepId = turn !== undefined ? `model-turn-${turn}` : undefined;
        const kind: 'thinking' | 'answer' =
          payload.has_tool_calls === true ? 'thinking' : 'answer';
        const label = kind === 'thinking' ? 'Reasoning' : 'Answer Synthesis';
        const durationMs = extractDurationMs(payload.duration_ms);
        const phase =
          kind === 'thinking'
            ? sanitizeCognitivePhase(payload.phase)
            : undefined;
        const subTools =
          kind === 'thinking' ? sanitizeSubTools(payload.sub_tools) : undefined;
        const thought =
          sanitizeThoughtText(payload.thought) ??
          (stepId
            ? sanitizeThoughtText(streamedThoughts.get(stepId))
            : undefined);
        const cleanModelStep: AiChatRetrievalStepDto = {
          kind,
          label,
          durationMs,
          ...(phase ? { phase } : {}),
          ...(subTools ? { subTools } : {}),
          ...(thought ? { thought } : {}),
        };
        collectedSteps.push(cleanModelStep);
        if (turn !== undefined) {
          activeModelTurns.delete(turn);
          if (stepId) streamedThoughts.delete(stepId);
          yield {
            event: 'step',
            data: {
              id: `model-turn-${turn}`,
              status: 'completed',
              ...cleanModelStep,
            },
          };
        } else {
          yield {
            event: 'step',
            data: {
              status: 'completed',
              ...cleanModelStep,
            },
          };
        }
      }
      return;
    }

    if (
      effectiveType === 'tool.started' ||
      effectiveType === 'tool.approval_required'
    ) {
      sawToolExecution = true;
      const explicitStepId = sanitizeStepId(payload.tool_call_id, 'tool-');
      fallbackToolCounter += 1;
      const stepId = explicitStepId ?? `tool-auto-${fallbackToolCounter}`;
      const rawLabel =
        (typeof payload.label === 'string' && payload.label.trim()) ||
        (typeof payload.name === 'string' && payload.name.trim()) ||
        'Knowledge Retrieval';
      const label = rawLabel.slice(0, 160);
      const startDetails = isRecord(payload.details) ? payload.details : null;
      const subTools = sanitizeSubTools(startDetails?.sub_tools);
      startedToolLabels.set(stepId, label);
      yield {
        event: 'step',
        data: {
          id: stepId,
          status: 'running',
          kind: 'tool',
          label,
          durationMs: 0,
          ...(subTools ? { subTools } : {}),
        },
      };
      return;
    }

    if (effectiveType === 'tool.completed') {
      sawToolExecution = true;
      const explicitStepId = sanitizeStepId(payload.tool_call_id, 'tool-');
      const rememberedLabel = explicitStepId
        ? startedToolLabels.get(explicitStepId)
        : undefined;
      const label =
        (typeof payload.label === 'string' && payload.label.trim()) ||
        rememberedLabel ||
        (typeof payload.name === 'string' && payload.name.trim()) ||
        'Knowledge Retrieval';
      const durationMs = extractDurationMs(payload.duration_ms);
      const details = isRecord(payload.details) ? payload.details : {};
      const count =
        typeof details.count === 'number' &&
        Number.isInteger(details.count) &&
        details.count >= 0
          ? details.count
          : undefined;
      const subTools = sanitizeSubTools(details.sub_tools);
      const refs = sanitizeStepRefs(details.refs);
      const retryReason = sanitizeRetryReason(details.error_category);
      const resultSummary = sanitizeResultSummary(details.result_summary);
      const hasOpError =
        (typeof details.error === 'string' &&
          details.error.trim().length > 0) ||
        retryReason !== undefined;
      const cleanStep: AiChatRetrievalStepDto = {
        ...(hasOpError ? { status: 'failed' as const } : {}),
        kind: 'tool',
        label: label.slice(0, 160),
        durationMs,
        ...(count !== undefined ? { count } : {}),
        ...(subTools ? { subTools } : {}),
        ...(refs ? { refs } : {}),
        ...(retryReason ? { retryReason } : {}),
        ...(resultSummary ? { resultSummary } : {}),
      };
      collectedSteps.push(cleanStep);
      yield {
        event: 'step',
        data: explicitStepId
          ? {
              id: explicitStepId,
              status: hasOpError ? 'failed' : 'completed',
              ...cleanStep,
            }
          : cleanStep,
      };
      return;
    }

    if (effectiveType === 'tool.failed') {
      sawToolExecution = true;
      const explicitStepId = sanitizeStepId(payload.tool_call_id, 'tool-');
      const rememberedLabel = explicitStepId
        ? startedToolLabels.get(explicitStepId)
        : undefined;
      const label =
        (typeof payload.label === 'string' && payload.label.trim()) ||
        rememberedLabel ||
        (typeof payload.name === 'string' && payload.name.trim()) ||
        'Knowledge Retrieval';
      const durationMs = extractDurationMs(payload.duration_ms);
      const failedStep: AiChatRetrievalStepDto = {
        status: 'failed',
        kind: 'tool',
        label: label.slice(0, 160),
        durationMs,
      };
      collectedSteps.push(failedStep);
      yield {
        event: 'step',
        data: explicitStepId
          ? { id: explicitStepId, ...failedStep }
          : failedStep,
      };
      return;
    }

    if (
      effectiveType === 'message.delta' &&
      payload.role === 'assistant' &&
      typeof payload.delta === 'string' &&
      payload.delta.length > 0
    ) {
      const turn = extractTurnNumber(parsed, payload);
      if (turn !== undefined && activeModelTurns.get(turn) === 'thinking') {
        activeModelTurns.set(turn, 'answer');
        yield {
          event: 'step',
          data: {
            id: `model-turn-${turn}`,
            status: 'running',
            kind: 'answer',
            label: 'Answer Synthesis',
            durationMs: 0,
          },
        };
      }
      const verified =
        typeof payload.verified === 'boolean' ? payload.verified : undefined;
      const verificationTier = sanitizeDeltaVerificationTier(
        payload.verification_tier ?? payload.verificationTier,
      );
      yield {
        event: 'delta',
        data: {
          text: payload.delta,
          ...(verified !== undefined ? { verified } : {}),
          ...(verificationTier ? { verificationTier } : {}),
        },
      };
      return;
    }

    if (effectiveType === 'run.completed') {
      if (payload._diagnostics !== undefined)
        context.onDiagnostics?.(payload._diagnostics);
      terminalEmitted = true;
      const messageId =
        typeof payload.message_id === 'string' && payload.message_id.trim()
          ? payload.message_id.trim().slice(0, 128)
          : '';
      const replyToMessageId =
        typeof payload.reply_to_message_id === 'string' &&
        payload.reply_to_message_id.trim()
          ? payload.reply_to_message_id.trim().slice(0, 128)
          : undefined;
      const regeneratedFromMessageId =
        typeof payload.regenerated_from_message_id === 'string' &&
        payload.regenerated_from_message_id.trim()
          ? payload.regenerated_from_message_id.trim().slice(0, 128)
          : undefined;
      const content = typeof payload.output === 'string' ? payload.output : '';
      const partial = payload.partial === true ? true : undefined;
      const noAnswerReason = sanitizeReasonToken(
        payload.no_answer_reason ?? payload.noAnswerReason,
      );
      const rawDisposition = sanitizeAnswerDisposition(
        payload.answer_disposition ?? payload.answerDisposition,
      );
      const revokedBySecurityGuard =
        payload.revoked_by_security_guard === true ||
        payload.revokedBySecurityGuard === true ||
        noAnswerReason === 'source_revoked_in_flight' ||
        noAnswerReason === 'membership_revoked_in_flight';
      const answerDisposition: AiChatAnswerDisposition | undefined =
        revokedBySecurityGuard ? 'pure_abstention' : rawDisposition;
      const answerStatus: 'answered' | 'no_answer' =
        revokedBySecurityGuard ||
        answerDisposition === 'cited_abstention' ||
        answerDisposition === 'pure_abstention' ||
        payload.answer_status === 'no_answer'
          ? 'no_answer'
          : 'answered';
      const abstentionExplanation = revokedBySecurityGuard
        ? undefined
        : sanitizeAbstentionExplanation(
            payload.abstention_explanation ?? payload.abstentionExplanation,
          );
      const degraded = payload.degraded === true ? true : undefined;
      const degradedReason = sanitizeReasonToken(payload.degraded_reason);
      const rawTier =
        typeof payload.cognitive_tier === 'string'
          ? payload.cognitive_tier.trim()
          : '';
      const cognitiveTier = ALLOWED_COGNITIVE_TIERS.has(rawTier)
        ? (rawTier as AiChatCognitiveTier)
        : undefined;
      const rawPayloadCitations = payload.citations;
      const nonOperationalPayloadCitations = Array.isArray(rawPayloadCitations)
        ? rawPayloadCitations.filter((item) => !isOperationalSagCitation(item))
        : [];
      const hasMalformedPayloadCitations =
        (rawPayloadCitations !== undefined &&
          rawPayloadCitations !== null &&
          !Array.isArray(rawPayloadCitations)) ||
        (nonOperationalPayloadCitations.length > 0 &&
          nonOperationalPayloadCitations.some(
            (item) => mapSagCitation(item) === null,
          ));
      const effectiveRevokedBySecurityGuard =
        revokedBySecurityGuard || hasMalformedPayloadCitations;
      const parsedCitations = nonOperationalPayloadCitations
        .map(mapSagCitation)
        .filter((item): item is AiChatCitationDto => item !== null);
      const citations = effectiveRevokedBySecurityGuard ? [] : parsedCitations;
      const extracted = Array.isArray(payload.steps)
        ? extractSanitizedStepsAndSessionCitations(payload.steps)
        : null;
      const timings = mapSagStreamTimings(payload.timings);
      const rawUsage = isRecord(payload.usage) ? payload.usage : null;
      const usageInputTokens = rawUsage
        ? nonNegativeInt(rawUsage.input_tokens ?? rawUsage.inputTokens)
        : 0;
      const usageOutputTokens = rawUsage
        ? nonNegativeInt(rawUsage.output_tokens ?? rawUsage.outputTokens)
        : 0;
      const usageCachedTokens = rawUsage
        ? nonNegativeInt(rawUsage.cached_tokens ?? rawUsage.cachedTokens)
        : 0;
      const usageReasoningTokens = rawUsage
        ? nonNegativeInt(rawUsage.reasoning_tokens ?? rawUsage.reasoningTokens)
        : 0;
      const usageTotalTokens = rawUsage
        ? Math.max(
            nonNegativeInt(rawUsage.total_tokens ?? rawUsage.totalTokens),
            usageInputTokens + usageOutputTokens,
          )
        : 0;
      const usageRequests = rawUsage
        ? Math.max(1, nonNegativeInt(rawUsage.requests) || 1)
        : 1;
      const usage =
        usageTotalTokens > 0
          ? {
              requests: usageRequests,
              inputTokens: usageInputTokens,
              outputTokens: usageOutputTokens,
              cachedTokens: usageCachedTokens,
              reasoningTokens: usageReasoningTokens,
              totalTokens: usageTotalTokens,
            }
          : undefined;
      const finalContent = effectiveRevokedBySecurityGuard ? '' : content;
      const finalAnswerStatus = effectiveRevokedBySecurityGuard
        ? 'no_answer'
        : answerStatus;
      const finalAnswerDisposition = effectiveRevokedBySecurityGuard
        ? 'pure_abstention'
        : answerDisposition;
      const finalNoAnswerReason =
        hasMalformedPayloadCitations && !noAnswerReason
          ? 'malformed_citation_contract'
          : noAnswerReason;
      yield {
        event: 'completed',
        data: {
          messageId,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(regeneratedFromMessageId ? { regeneratedFromMessageId } : {}),
          content: finalContent,
          answerStatus: finalAnswerStatus,
          ...(finalAnswerDisposition
            ? { answerDisposition: finalAnswerDisposition }
            : {}),
          ...(!effectiveRevokedBySecurityGuard && abstentionExplanation
            ? { abstentionExplanation }
            : {}),
          ...(partial ? { partial } : {}),
          ...(finalNoAnswerReason
            ? { noAnswerReason: finalNoAnswerReason }
            : {}),
          ...(degraded ? { degraded } : {}),
          ...(degradedReason ? { degradedReason } : {}),
          ...(effectiveRevokedBySecurityGuard
            ? { revokedBySecurityGuard: true }
            : {}),
          ...(cognitiveTier ? { cognitiveTier } : {}),
          citations,
          sessionCitations:
            effectiveRevokedBySecurityGuard || !extracted
              ? []
              : extracted.sessionCitations,
          retrievalSteps:
            extracted && extracted.retrievalSteps.length > 0
              ? extracted.retrievalSteps
              : [...collectedSteps],
          ...(timings ? { timings } : {}),
          ...(usage ? { usage } : {}),
        },
      };
      return;
    }

    if (effectiveType === 'run.failed' || effectiveType === 'run.cancelled') {
      terminalEmitted = true;
      yield sanitizeFailureEvent(effectiveType, payload);
    }
  }

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (context.signal) {
    if (context.signal.aborted) {
      onAbort();
    } else {
      context.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  try {
    while (!terminalEmitted) {
      if (context.signal?.aborted) {
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        buffer += normalizeChunk(decoder.decode(value, { stream: true }));
        let boundaryIdx = buffer.indexOf('\n\n');
        while (boundaryIdx !== -1 && !terminalEmitted) {
          const rawBlock = buffer.slice(0, boundaryIdx);
          buffer = buffer.slice(boundaryIdx + 2);
          const parsedFrame = parseRawSseFrame(rawBlock);
          if (parsedFrame) {
            for (const out of processFrame(
              parsedFrame.eventName,
              parsedFrame.dataText,
            )) {
              yield out;
            }
          }
          boundaryIdx = buffer.indexOf('\n\n');
        }
      }
    }

    const tail = normalizeChunk(decoder.decode());
    if (tail) {
      buffer += tail;
    }
    const trimmedRemaining = buffer.trim();
    if (trimmedRemaining && !terminalEmitted) {
      const parsedFrame = parseRawSseFrame(trimmedRemaining);
      if (parsedFrame) {
        for (const out of processFrame(
          parsedFrame.eventName,
          parsedFrame.dataText,
        )) {
          yield out;
        }
      }
    }

    if (!terminalEmitted && !context.signal?.aborted) {
      terminalEmitted = true;
      yield {
        event: 'failed',
        data: {
          code: 'STREAM_INTERRUPTED',
          message: 'AI response stream ended unexpectedly. Please try again.',
          retryable: true,
        },
      };
    }
  } catch {
    if (!terminalEmitted && !context.signal?.aborted) {
      terminalEmitted = true;
      yield {
        event: 'failed',
        data: {
          code: 'STREAM_INTERRUPTED',
          message: 'AI response stream ended unexpectedly. Please try again.',
          retryable: true,
        },
      };
    }
  } finally {
    context.signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
  }
}
