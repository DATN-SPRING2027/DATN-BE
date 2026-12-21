const ALIAS_PATTERN =
  '(?:jarvis|javis|(?:gia|da|ra|cha|tra|ya|do)\\s*v[ii](?:t|ch|c)?)';

function stripViAccents(input: string): string {
  return input
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface WakeWordMatch {
  matched: boolean;
  isStopCommand: boolean;
  body: string;
}

const LEADING_VOCATIVE_RE = new RegExp(
  `^(?:(?:o|u|a|thi|um)\\s+)?(?:(?:hey|hay|he|thue|te|e|oi|nay|alo|ok|nho)\\s+${ALIAS_PATTERN}|${ALIAS_PATTERN}\\s+oi)\\b[,.:;!?\\s]*(.*)$`,
  'i',
);

const TRAILING_VOCATIVE_RE = new RegExp(
  `^(.{6,}?)\\s+(?:(?:nhe|nha|di|giup\\s+\\w+|voi)\\s+)?${ALIAS_PATTERN}(?:\\s+(?:oi|nhe|nha|a))?[.?!,\\s]*$`,
  'i',
);

const EXPLICIT_STOP_RE = new RegExp(
  `^(?:(?:hey|hay|he|e|oi|thoi)\\s+)?${ALIAS_PATTERN}\\s+(?:dung(?:\\s+lai)?|thoi|im|ngung)(?:\\s+(?:di|nhe|nha))?[.?!\\s]*$|^(?:thoi|dung\\s+lai)\\s+${ALIAS_PATTERN}[.?!\\s]*$`,
  'i',
);

const MID_VOCATIVE_RE = new RegExp(
  `^(.{3,}?)\\s+(?:${ALIAS_PATTERN}|(?:tro\\s+ly|ai|bot)\\s+oi)(?:\\s+(?:oi|giup|xem|cho))?[,.:;!?\\s]+(.{3,})$`,
  'i',
);

// Guard against 3rd-person mentions like "con jarvis", "tính năng gia vít", "tiền ra ví"
const THIRD_PERSON_NOUN_PREFIX_RE = new RegExp(
  `\\b(?:con|tinh\\s+nang|he\\s+thong|tro\\s+ly|thang|tien|lay\\s+tien)\\s+${ALIAS_PATTERN}\\b`,
  'i',
);

const BACKCHANNEL_ONLY_RE =
  /^(?:u|o|a|er|um|uh|uhm|hmm|vang|da|ok|oke|okay|dung(?:\s+roi)?|the\s+a|vay\s+a)[.?!,\s]*$/i;

export function detectWakeWordCommand(rawText: string): WakeWordMatch {
  const original = rawText.replace(/\s+/g, ' ').trim();
  if (!original) {
    return { matched: false, isStopCommand: false, body: '' };
  }
  const norm = stripViAccents(original);

  if (EXPLICIT_STOP_RE.test(norm)) {
    return { matched: true, isStopCommand: true, body: '' };
  }
  if (THIRD_PERSON_NOUN_PREFIX_RE.test(norm)) {
    return { matched: false, isStopCommand: false, body: '' };
  }

  const leadMatch = LEADING_VOCATIVE_RE.exec(norm);
  if (leadMatch) {
    // Slice corresponding suffix from original text preserving Vietnamese diacritics!
    const normRest = (leadMatch[1] ?? '').trim();
    if (!normRest) {
      return { matched: true, isStopCommand: false, body: '' };
    }
    const origWords = original.split(/\s+/);
    const restWordCount = normRest.split(/\s+/).filter(Boolean).length;
    const body = origWords
      .slice(Math.max(0, origWords.length - restWordCount))
      .join(' ')
      .replace(/^[,.:;!?\s]+/, '')
      .trim();
    return { matched: true, isStopCommand: false, body };
  }

  const trailMatch = TRAILING_VOCATIVE_RE.exec(norm);
  if (trailMatch) {
    const normHead = (trailMatch[1] ?? '').trim();
    const headWordCount = normHead.split(/\s+/).filter(Boolean).length;
    const origWords = original.split(/\s+/);
    const body = origWords.slice(0, headWordCount).join(' ').trim();
    if (body.split(/\s+/).length >= 3) {
      return { matched: true, isStopCommand: false, body };
    }
  }

  const midMatch = MID_VOCATIVE_RE.exec(norm);
  if (midMatch) {
    const combined =
      `${(midMatch[1] ?? '').trim()} ${(midMatch[2] ?? '').trim()}`
        .replace(/\s+/g, ' ')
        .trim();
    if (combined.split(/\s+/).length >= 3) {
      return { matched: true, isStopCommand: false, body: original };
    }
  }

  return { matched: false, isStopCommand: false, body: '' };
}

const SPOKEN_CONFIRM_RE =
  /^(?:(?:u|o|a|vang|da|um|ok|oke|okay)\s*,?\s*)?(?:xac\s+nhan|dong\s+y|chot|duyet|lam\s+di|thuc\s+hien(?:\s+di)?|confirm(?:ed)?|yes|proceed)(?:\s+(?:di|nhe|nha|a|giup\s+\w+))?[.?!,\s]*$/i;

const SPOKEN_CANCEL_RE =
  /^(?:(?:u|o|a|thoi|khong)\s*,?\s*)?(?:huy(?:\s+bo)?|khong\s+dong\s+y|khong\s+lam|bo\s+qua|dung\s+lai|cancel|abort|stop)(?:\s+(?:di|nhe|nha|a))?[.?!,\s]*$/i;

export function classifySpokenConfirmation(
  rawText: string,
): 'confirm' | 'cancel' | null {
  const norm = stripViAccents(rawText);
  if (!norm || norm.length > 72) return null;
  if (SPOKEN_CANCEL_RE.test(norm)) return 'cancel';
  if (SPOKEN_CONFIRM_RE.test(norm)) return 'confirm';
  return null;
}

export class AcousticEchoFilter {
  private readonly recentSpoken: {
    tokens: Set<string>;
    recordedAtMs: number;
  }[] = [];
  private isCurrentlyPlayout = false;
  private lastPlayoutEndedAtMs = -Infinity;
  private suppressedCount = 0;

  constructor(private readonly tailWindowMs = 1_500) {}

  get echoSuppressedCount(): number {
    return this.suppressedCount;
  }

  recordSpokenSentence(text: string, nowMs = Date.now()): void {
    const tokens = this.tokenize(text);
    if (tokens.size === 0) return;
    this.isCurrentlyPlayout = true;
    this.recentSpoken.push({ tokens, recordedAtMs: nowMs });
    if (this.recentSpoken.length > 6) {
      this.recentSpoken.shift();
    }
  }

  markPlayoutFinished(nowMs = Date.now()): void {
    this.isCurrentlyPlayout = false;
    this.lastPlayoutEndedAtMs = nowMs;
  }

  isEcho(
    candidateTranscript: string,
    utteranceEndedAtMs = Date.now(),
  ): boolean {
    if (
      !this.isCurrentlyPlayout &&
      utteranceEndedAtMs > this.lastPlayoutEndedAtMs + this.tailWindowMs
    ) {
      return false;
    }
    const candTokens = this.tokenize(candidateTranscript);
    if (candTokens.size < 2) return false;

    for (const item of this.recentSpoken) {
      let overlap = 0;
      for (const tok of candTokens) {
        if (item.tokens.has(tok)) overlap++;
      }
      const containment = overlap / candTokens.size;
      if (containment >= 0.6) {
        this.suppressedCount++;
        return true;
      }
    }
    return false;
  }

  private tokenize(text: string): Set<string> {
    const norm = stripViAccents(text).replace(/[^a-z0-9\s]/g, ' ');
    return new Set(norm.split(/\s+/).filter((w) => w.length >= 2));
  }
}

export interface RollingUtteranceEntry {
  seq: number;
  actorId: string;
  speakerName: string;
  timestampIso: string;
  text: string;
  source?: 'voice' | 'chat';
  overlappedWith?: string[];
}

export class RollingContextBuffer {
  private readonly items: RollingUtteranceEntry[] = [];
  private totalChars = 0;
  private seqCounter = 1;

  constructor(
    private readonly maxEntries = 60,
    private readonly maxChars = 12_000,
    private readonly maxAgeMs = 10 * 60 * 1000,
  ) {}

  append(input: Omit<RollingUtteranceEntry, 'seq'>, nowMs = Date.now()): void {
    const text = input.text.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const entry: RollingUtteranceEntry = {
      seq: this.seqCounter++,
      actorId: input.actorId,
      speakerName: input.speakerName,
      timestampIso: input.timestampIso,
      text: text.slice(0, 600),
      ...(input.source ? { source: input.source } : {}),
      ...(input.overlappedWith && input.overlappedWith.length > 0
        ? { overlappedWith: [...input.overlappedWith] }
        : {}),
    };
    this.items.push(entry);
    this.totalChars += entry.text.length;

    const refNow = Number.isFinite(Date.parse(entry.timestampIso))
      ? Date.parse(entry.timestampIso)
      : nowMs;
    const cutoff = refNow - this.maxAgeMs;
    while (
      this.items.length > this.maxEntries ||
      this.totalChars > this.maxChars ||
      (this.items.length > 1 && Date.parse(this.items[0].timestampIso) < cutoff)
    ) {
      const removed = this.items.shift();
      if (removed) this.totalChars -= removed.text.length;
    }
  }

  snapshot(): RollingUtteranceEntry[] {
    return [...this.items];
  }
}

export interface AzureRefinerOptions {
  sidecarUrl?: string;
  apiKey?: string;
  region?: string;
  timeoutMs?: number;
  cooldownMs?: number;
  transport?: (
    wavBytes: Buffer,
    phraseHints: string[],
    signal: AbortSignal,
  ) => Promise<string>;
}

function encodeMono16kWav(samples16k: Float32Array): Buffer {
  const numSamples = samples16k.length;
  const pcmByteLen = numSamples * 2;
  const buf = Buffer.alloc(44 + pcmByteLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcmByteLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmByteLen, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples16k[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

export class AzureCommandRefiner {
  private static globalBusy = false;
  private cooldownUntilMs = 0;
  private skippedCount = 0;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;

  constructor(private readonly options: AzureRefinerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? (options.sidecarUrl ? 4_500 : 1_800);
    this.cooldownMs = options.cooldownMs ?? 15 * 60 * 1000;
  }

  get sttRefinerSkippedCount(): number {
    return this.skippedCount;
  }

  async refineOrFallback(
    samples16k: Float32Array,
    fallbackText: string,
    phraseHints: string[] = [],
  ): Promise<{ text: string; degraded: boolean }> {
    const sidecarUrl = (this.options.sidecarUrl ?? '').trim();
    const apiKey = (this.options.apiKey ?? '').trim();
    const hasCustomTransport = Boolean(this.options.transport);
    if (
      (!sidecarUrl && !apiKey && !hasCustomTransport) ||
      samples16k.length === 0
    ) {
      return { text: fallbackText, degraded: false };
    }
    const now = Date.now();
    if (now < this.cooldownUntilMs || AzureCommandRefiner.globalBusy) {
      this.skippedCount++;
      return { text: fallbackText, degraded: true };
    }

    AzureCommandRefiner.globalBusy = true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const wav = encodeMono16kWav(samples16k);
      let refined = '';
      if (this.options.transport) {
        refined = await this.options.transport(wav, phraseHints, ctrl.signal);
      } else if (sidecarUrl) {
        try {
          refined = await this.defaultSidecarWhisperTransport(
            wav,
            sidecarUrl,
            phraseHints,
            ctrl.signal,
          );
        } catch (sidecarErr) {
          if (apiKey) {
            refined = await this.defaultAzureRestTransport(
              wav,
              apiKey,
              this.options.region ?? 'southeastasia',
              ctrl.signal,
            );
          } else {
            throw sidecarErr;
          }
        }
      } else {
        refined = await this.defaultAzureRestTransport(
          wav,
          apiKey,
          this.options.region ?? 'southeastasia',
          ctrl.signal,
        );
      }
      const clean = refined.trim();
      return {
        text: clean || fallbackText,
        degraded: !clean,
      };
    } catch (err: unknown) {
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 429) {
        this.cooldownUntilMs = Date.now() + this.cooldownMs;
      }
      this.skippedCount++;
      return { text: fallbackText, degraded: true };
    } finally {
      clearTimeout(timer);
      AzureCommandRefiner.globalBusy = false;
    }
  }

  private async defaultSidecarWhisperTransport(
    wav: Buffer,
    sidecarUrl: string,
    phraseHints: string[],
    signal: AbortSignal,
  ): Promise<string> {
    const url = new URL('/stt/transcribe', sidecarUrl).toString();
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'X-Phrase-Hints': phraseHints.slice(0, 25).join(', '),
      },
      body: new Uint8Array(wav),
      signal,
    });
    if (!res.ok) {
      const err = new Error(`Whisper sidecar HTTP ${res.status}`) as Error & {
        statusCode?: number;
      };
      err.statusCode = res.status;
      throw err;
    }
    const json = (await res.json()) as { text?: string };
    return (json.text ?? '').trim();
  }

  private async defaultAzureRestTransport(
    wav: Buffer,
    apiKey: string,
    region: string,
    signal: AbortSignal,
  ): Promise<string> {
    const url = `https://${encodeURIComponent(region)}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=vi-VN&format=simple`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': apiKey,
        'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
        Accept: 'application/json',
      },
      body: new Uint8Array(wav),
      signal,
    });
    if (!res.ok) {
      const err = new Error(`Azure STT HTTP ${res.status}`) as Error & {
        statusCode?: number;
      };
      err.statusCode = res.status;
      throw err;
    }
    const json = (await res.json()) as { DisplayText?: string };
    return (json.DisplayText ?? '').trim();
  }
}

export type PresenceMode =
  'ACTIVE_COHOST' | 'ON_DEMAND_MENTION' | 'SILENT_SCRIBE' | 'PUSH_TO_TALK';

export type SpeechMode = 'brief' | 'deep' | 'visual_only';

export type AttentionAction =
  | 'ADDRESS_AI'
  | 'WAIT_INCOMPLETE'
  | 'HUMAN_TO_HUMAN'
  | 'STOP_AI'
  | 'RESUME_AI'
  | 'CONFIRM_PROPOSAL'
  | 'CANCEL_PROPOSAL';

export interface AttentionEvalInput {
  presenceMode: PresenceMode;
  roomMode: 'solo' | 'group';
  participants: string[];
  activeScreenSharer: string | null;
  aiState: 'IDLE' | 'SPEAKING' | 'RECENTLY_REPLIED' | 'INTERRUPTED';
  secondsSinceLastReply: number | null;
  lastAddressedSpeaker: string | null;
  hasPendingProposal: boolean;
  proposalOwnerId: string | null;
  proposalOwnerName: string | null;
  proposalSummary: string | null;
  recentDialogue: Array<{
    speakerName: string;
    text: string;
    source: 'voice' | 'chat' | 'ai';
    overlappedWith?: string[];
  }>;
  pendingBuffer: string | null;
  actorId: string;
  speakerName: string;
  currentUtterance: string;
  overlappedWith: string[];
  sttConfidence?: number | null;
  isPushToTalk: boolean;
}

export interface AttentionEvalDecision {
  action: AttentionAction;
  confidence: number;
  resolvedQuery: string;
  speechMode: SpeechMode;
  needsClarification: boolean;
  reason: string;
  degraded?: boolean;
  latencyMs?: number;
}

export interface InterruptedTurnState {
  actorId: string;
  remainingSpoken: string;
  expiresAtMs: number;
}

export interface PendingVoiceProposal {
  proposalId: string;
  actorId: string;
  scope?: 'ROOM' | 'PRIVATE';
  summary: string;
  expiresAtMs: number;
}

export interface VoiceCommandRequest {
  meetingId: string;
  actorId: string;
  speakerName: string;
  text: string;
  samples16k: Float32Array;
  rollingContext: RollingUtteranceEntry[];
  pendingProposal: PendingVoiceProposal | null;
  speechMode?: SpeechMode;
  needsClarification?: boolean;
  attentionLatencyMs?: number;
}

interface IncompleteTurnBuffer {
  actorId: string;
  speakerName: string;
  textParts: string[];
  pcmChunks: Float32Array[];
  lastResolvedQuery: string;
  speechMode: SpeechMode;
  merges: number;
  timer: NodeJS.Timeout;
}

interface AwakeCollectionState {
  actorId: string;
  speakerName: string;
  pcmChunks: Float32Array[];
  textParts: string[];
  timer: NodeJS.Timeout;
}

export interface RoomVoiceCoordinatorOptions {
  meetingId: string;
  hostActorId: string;
  presenceMode?: PresenceMode;
  awakeWindowMs?: number;
  incompleteHoldMs?: number;
  followUpWindowMs?: number;
  bargeInOnsetMs?: number;
  refiner?: AzureCommandRefiner;
  evaluateAttentionTurn?: (
    input: AttentionEvalInput,
  ) => Promise<AttentionEvalDecision>;
  onAwakeStateChange?: (participantIdentity: string, awake: boolean) => void;
  onAwakeChime?: (actorId: string, speakerName: string) => void;
  onWaitingIncomplete?: (actorId: string, speakerName: string) => void;
  onResumeInterrupted?: (
    actorId: string,
    speakerName: string,
    remainingSpoken: string,
  ) => Promise<void> | void;
  onTranscribing?: (actorId: string, speakerName: string) => void;
  onPassiveUtterance?: (actorId: string) => void;
  onConfirmHijackBlocked?: (
    attemptedActorId: string,
    ownerActorId: string,
  ) => void;
  onBusyDropped?: (actorId: string, speakerName: string) => void;
  onExecuteCommand: (
    cmd: VoiceCommandRequest,
    signal: AbortSignal,
  ) => Promise<void>;
}

export class RoomVoiceCoordinator {
  private readonly echo = new AcousticEchoFilter(1_500);
  private readonly rolling = new RollingContextBuffer(60, 12_000);
  private readonly awakeByIdentity = new Map<string, AwakeCollectionState>();
  private readonly incompleteByIdentity = new Map<
    string,
    IncompleteTurnBuffer
  >();
  private readonly roster = new Map<string, string>();
  private readonly pttActors = new Set<string>();
  private presenceMode: PresenceMode;
  private activeScreenSharerName: string | null = null;
  private pendingProposal: PendingVoiceProposal | null = null;
  private readonly pendingPrivateProposals = new Map<
    string,
    PendingVoiceProposal
  >();
  private interruptedTurn: InterruptedTurnState | null = null;
  private lastReplyAtMs = 0;
  private lastAddressedSpeakerName: string | null = null;
  private hijackWarnedForProposalId: string | null = null;
  private hijackBlocked = 0;

  private activeAbort: AbortController | null = null;
  private activeRequesterId: string | null = null;
  private isSpeaking = false;
  private queuedNext: (() => Promise<void>) | null = null;
  private readonly awakeWindowMs: number;
  private readonly incompleteHoldMs: number;
  private readonly followUpWindowMs: number;
  private readonly bargeInOnsetMs: number;
  private humanParticipantCount: number | null = null;
  private engagedActorId: string | null = null;
  private engagedUntilMs = 0;

  constructor(private readonly options: RoomVoiceCoordinatorOptions) {
    this.presenceMode = options.presenceMode ?? 'ACTIVE_COHOST';
    this.awakeWindowMs = options.awakeWindowMs ?? 5_000;
    this.incompleteHoldMs = options.incompleteHoldMs ?? 2_000;
    this.followUpWindowMs = options.followUpWindowMs ?? 38_000;
    this.bargeInOnsetMs = options.bargeInOnsetMs ?? 400;
  }

  getPresenceMode(): PresenceMode {
    return this.presenceMode;
  }

  setPresenceMode(mode: PresenceMode): void {
    this.presenceMode = mode;
    if (mode === 'SILENT_SCRIBE') {
      this.abortActiveSpeech();
      for (const id of [...this.incompleteByIdentity.keys()]) {
        this.clearIncomplete(id);
      }
    }
  }

  setPushToTalkActive(actorId: string, active: boolean): void {
    const clean = actorId.trim().toLowerCase();
    if (!clean) return;
    if (active) this.pttActors.add(clean);
    else this.pttActors.delete(clean);
  }

  setRoomSignals(signals: {
    activeScreenSharer?: { identity: string; name?: string } | null;
  }): void {
    const sharer = signals.activeScreenSharer;
    if (!sharer) {
      this.activeScreenSharerName = null;
      return;
    }
    const sharerActorId = this.extractActorId(sharer.identity);
    this.activeScreenSharerName =
      sharer.name?.trim() ||
      (sharerActorId ? (this.roster.get(sharerActorId) ?? null) : null);
  }

  getActiveScreenSharerName(): string | null {
    return this.activeScreenSharerName;
  }

  appendChatMessage(
    actorId: string,
    speakerName: string,
    text: string,
    sentAtMs = Date.now(),
  ): void {
    const cleanId = actorId.trim().toLowerCase();
    if (!cleanId || !text.trim()) return;
    if (speakerName.trim()) {
      this.roster.set(cleanId, speakerName.trim());
    }
    this.rolling.append(
      {
        actorId: cleanId,
        speakerName: speakerName.trim() || cleanId,
        timestampIso: new Date(sentAtMs).toISOString(),
        text: text.trim(),
        source: 'chat',
      },
      sentAtMs,
    );
  }

  setInterruptedSpoken(
    remainingSpoken: string,
    actorId: string,
    ttlMs = 25_000,
  ): void {
    const clean = remainingSpoken.trim();
    if (!clean) {
      this.interruptedTurn = null;
      return;
    }
    this.interruptedTurn = {
      actorId,
      remainingSpoken: clean,
      expiresAtMs: Date.now() + ttlMs,
    };
  }

  getInterruptedSpoken(nowMs = Date.now()): InterruptedTurnState | null {
    if (this.interruptedTurn && this.interruptedTurn.expiresAtMs <= nowMs) {
      this.interruptedTurn = null;
    }
    return this.interruptedTurn;
  }

  consumeInterruptedSpoken(nowMs = Date.now()): InterruptedTurnState | null {
    const current = this.getInterruptedSpoken(nowMs);
    this.interruptedTurn = null;
    return current;
  }

  setHumanParticipantCount(count: number | null): void {
    this.humanParticipantCount =
      typeof count === 'number' && Number.isFinite(count)
        ? Math.max(0, Math.floor(count))
        : null;
  }

  isListeningToParticipant(
    participantIdentity: string,
    nowMs = Date.now(),
  ): boolean {
    if (this.awakeByIdentity.has(participantIdentity)) return true;
    const actorId = this.extractActorId(participantIdentity);
    if (!actorId) return false;
    if (this.humanParticipantCount === 1) return true;
    if (this.engagedActorId === actorId && nowMs <= this.engagedUntilMs) {
      return true;
    }
    const prop = this.getPendingProposal(nowMs);
    return Boolean(
      prop && prop.scope !== 'PRIVATE' && prop.actorId === actorId,
    );
  }

  registerRosterParticipant(actorId: string, name: string): void {
    const cleanId = actorId.trim().toLowerCase();
    const cleanName = name.trim();
    if (cleanId && cleanName) {
      this.roster.set(cleanId, cleanName);
    }
  }

  get echoFilter(): AcousticEchoFilter {
    return this.echo;
  }

  get hijackBlockedCount(): number {
    return this.hijackBlocked;
  }

  registerPendingProposal(proposal: PendingVoiceProposal | null): void {
    if (proposal === null) {
      this.pendingProposal = null;
      this.hijackWarnedForProposalId = null;
      return;
    }
    const normalized: PendingVoiceProposal = {
      ...proposal,
      scope: proposal.scope ?? 'ROOM',
    };
    if (normalized.scope === 'PRIVATE') {
      // Keep private proposals isolated from shared room spoken confirmations
      // and per-actor so different participants do not overwrite each other.
      for (const [id, existing] of this.pendingPrivateProposals.entries()) {
        if (existing.actorId === normalized.actorId) {
          this.pendingPrivateProposals.delete(id);
        }
      }
      this.pendingPrivateProposals.set(normalized.proposalId, normalized);
      return;
    }
    this.pendingProposal = normalized;
    this.hijackWarnedForProposalId = null;
  }

  getPendingProposal(nowMs = Date.now()): PendingVoiceProposal | null {
    if (this.pendingProposal && this.pendingProposal.expiresAtMs <= nowMs) {
      this.pendingProposal = null;
      this.hijackWarnedProposalReset();
    }
    return this.pendingProposal;
  }

  getPendingProposalById(
    proposalId: string,
    nowMs = Date.now(),
  ): PendingVoiceProposal | null {
    const trimmed = proposalId.trim();
    if (!trimmed) return null;
    const roomProp = this.getPendingProposal(nowMs);
    if (roomProp && roomProp.proposalId === trimmed) {
      return roomProp;
    }
    const priv = this.pendingPrivateProposals.get(trimmed);
    if (!priv) return null;
    if (priv.expiresAtMs <= nowMs) {
      this.pendingPrivateProposals.delete(trimmed);
      return null;
    }
    return priv;
  }

  consumePendingProposal(
    proposalId: string,
    nowMs = Date.now(),
  ): PendingVoiceProposal | null {
    const matched = this.getPendingProposalById(proposalId, nowMs);
    if (!matched) return null;
    if (matched.scope === 'PRIVATE') {
      this.pendingPrivateProposals.delete(matched.proposalId);
    } else if (this.pendingProposal?.proposalId === matched.proposalId) {
      this.pendingProposal = null;
      this.hijackWarnedProposalReset();
    }
    return matched;
  }

  private hijackWarnedProposalReset(): void {
    this.hijackWarnedForProposalId = null;
  }

  markSpeakingState(speaking: boolean, requesterActorId?: string): void {
    this.isSpeaking = speaking;
    if (speaking && requesterActorId) {
      this.activeRequesterId = requesterActorId;
    }
    if (!speaking) {
      this.echo.markPlayoutFinished();
    }
  }

  handleSpeechOnset(
    participantIdentity: string,
    continuousSpeechMs: number,
  ): void {
    if (
      !this.isSpeaking ||
      !this.activeAbort ||
      continuousSpeechMs < this.bargeInOnsetMs
    ) {
      return;
    }
    const actorId = this.extractActorId(participantIdentity);
    if (!actorId) return;
    // Smart Barge-In: only current requester or meeting host can interrupt via raw VAD onset
    if (
      actorId === this.activeRequesterId ||
      actorId === this.options.hostActorId
    ) {
      this.abortActiveSpeech();
    }
  }

  abortActiveSpeech(): void {
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort();
    }
  }

  getRollingContext(): RollingUtteranceEntry[] {
    return this.rolling.snapshot();
  }

  getRoster(): { actorId: string; name: string }[] {
    return [...this.roster.entries()].map(([actorId, name]) => ({
      actorId,
      name,
    }));
  }

  async handleUtterance(input: {
    participantIdentity: string;
    speakerName: string;
    text: string;
    samples16k: Float32Array;
    startedAt: number;
    endedAt: number;
    overlappedWith?: string[];
    sttConfidence?: number;
    isPushToTalk?: boolean;
  }): Promise<void> {
    const actorId = this.extractActorId(input.participantIdentity);
    if (!actorId) return;
    const text = input.text.replace(/\s+/g, ' ').trim();
    if (!text) return;

    // 1. Acoustic echo filter (speakerphone bleed during or <=1.5s after playout)
    if (this.echo.isEcho(text, input.endedAt)) {
      return;
    }

    this.roster.set(actorId, input.speakerName || actorId);
    const nowRefMs =
      input.endedAt >= 1_000_000_000_000 ? input.endedAt : Date.now();
    const overlappedNames = (input.overlappedWith ?? []).map((id) => {
      const aid = this.extractActorId(id);
      return (aid ? this.roster.get(aid) : undefined) ?? id;
    });
    const isPtt = Boolean(input.isPushToTalk || this.pttActors.has(actorId));
    if (this.pttActors.has(actorId)) {
      this.pttActors.delete(actorId);
    }

    // ── Meet AI v2 Cognitive Attention Brain Path (replaces regex heuristics!) ──
    if (this.options.evaluateAttentionTurn) {
      await this.handleUtteranceWithAttentionBrain({
        participantIdentity: input.participantIdentity,
        actorId,
        speakerName: input.speakerName || actorId,
        text,
        samples16k: input.samples16k,
        nowRefMs,
        overlappedNames,
        sttConfidence: input.sttConfidence,
        isPushToTalk: isPtt,
      });
      return;
    }

    // ── Legacy fallback when no Attention Brain callback is wired ──
    // 2. Check explicit stop phrase from ANY participant during active speech
    const wake = detectWakeWordCommand(text);
    if (wake.matched && wake.isStopCommand) {
      this.abortActiveSpeech();
      this.clearAwake(input.participantIdentity);
      return;
    }

    // 3. Check active AWAKE/COLLECTING continuation for THIS specific speaker
    const existingAwake = this.awakeByIdentity.get(input.participantIdentity);
    if (existingAwake) {
      this.clearAwake(input.participantIdentity);
      const bodyPart = wake.matched ? wake.body : text;
      const mergedText = [...existingAwake.textParts, bodyPart]
        .filter(Boolean)
        .join(' ')
        .trim();
      const mergedPcm = this.concatFloat32([
        ...existingAwake.pcmChunks,
        input.samples16k,
      ]);
      if (mergedText) {
        await this.dispatchCommand(
          actorId,
          input.speakerName,
          mergedText,
          mergedPcm,
        );
      }
      return;
    }

    // 4. Check pending ROOM voice confirmation (Anti-Hijacking gate; NEVER confirms PRIVATE drafts!)
    const activeProp = this.getPendingProposal();
    const confirmIntent = classifySpokenConfirmation(
      wake.matched && wake.body ? wake.body : text,
    );
    if (activeProp && activeProp.scope !== 'PRIVATE' && confirmIntent) {
      if (actorId !== activeProp.actorId) {
        this.hijackBlocked++;
        if (this.hijackWarnedForProposalId !== activeProp.proposalId) {
          this.hijackWarnedForProposalId = activeProp.proposalId;
          this.options.onConfirmHijackBlocked?.(actorId, activeProp.actorId);
        }
        return;
      }
      // Consume immediately on BOTH confirm AND cancel so spoken cancellation is final
      // and a subsequent spoken "yes" can never re-execute a cancelled proposal.
      const consumed = this.consumePendingProposal(activeProp.proposalId);
      if (!consumed) return;
      const canonicalReply = confirmIntent === 'confirm' ? 'xác nhận' : 'hủy';
      await this.dispatchCommand(
        actorId,
        input.speakerName,
        canonicalReply,
        input.samples16k,
        consumed,
      );
      return;
    }

    // 5. Check Wake-Word / Natural Mention trigger
    if (wake.matched) {
      // Only interrupt active speech if the current requester or meeting host speaks a new wake command;
      // other participants' wake commands queue politely behind the active turn via single-flight arbiter!
      if (
        this.isSpeaking &&
        (actorId === this.activeRequesterId ||
          actorId === this.options.hostActorId)
      ) {
        this.abortActiveSpeech();
      }
      const words = wake.body.split(/\s+/).filter(Boolean);
      if (words.length === 0) {
        // Bare "Hey JARVIS" -> enter AWAKE/COLLECTING for up to 5s
        const timer = setTimeout(() => {
          this.clearAwake(input.participantIdentity);
        }, this.awakeWindowMs);
        timer.unref?.();
        this.awakeByIdentity.set(input.participantIdentity, {
          actorId,
          speakerName: input.speakerName,
          pcmChunks: [input.samples16k],
          textParts: [],
          timer,
        });
        this.options.onAwakeStateChange?.(input.participantIdentity, true);
        this.options.onAwakeChime?.(actorId, input.speakerName);
        return;
      }

      await this.dispatchCommand(
        actorId,
        input.speakerName,
        wake.body,
        input.samples16k,
        undefined,
        nowRefMs,
      );
      return;
    }

    // 6. Human-like Turn-Taking:
    //    (a) Addressing another colleague in the room closes the follow-up window immediately
    if (this.addressesOtherColleague(actorId, text)) {
      if (this.engagedActorId === actorId) {
        this.engagedActorId = null;
        this.engagedUntilMs = 0;
      }
    } else if (this.isSubstantiveUtterance(text)) {
      //  (b) Solo 1-on-1 Room Mode (1 human + Javis) -> natural conversation without "Hey Javis"
      const isSoloRoom = this.humanParticipantCount === 1;
      //  (c) Active Conversational Follow-Up Window (continuing dialogue with Javis)
      const isActiveFollowUp =
        this.engagedActorId === actorId && nowRefMs <= this.engagedUntilMs;

      if (isSoloRoom || isActiveFollowUp) {
        await this.dispatchCommand(
          actorId,
          input.speakerName,
          text,
          input.samples16k,
          undefined,
          nowRefMs,
        );
        return;
      }
    }

    // 7. Passive meeting dialogue -> append to Rolling Context (0 LLM cost)
    this.recordPassive(
      actorId,
      input.speakerName,
      text,
      nowRefMs,
      overlappedNames,
    );
  }

  private recordPassive(
    actorId: string,
    speakerName: string,
    text: string,
    tsMs: number,
    overlappedWith: string[] = [],
  ): void {
    this.options.onPassiveUtterance?.(actorId);
    this.rolling.append(
      {
        actorId,
        speakerName,
        timestampIso: new Date(tsMs).toISOString(),
        text,
        source: 'voice',
        ...(overlappedWith.length > 0 ? { overlappedWith } : {}),
      },
      tsMs,
    );
  }

  private async handleUtteranceWithAttentionBrain(ctx: {
    participantIdentity: string;
    actorId: string;
    speakerName: string;
    text: string;
    samples16k: Float32Array;
    nowRefMs: number;
    overlappedNames: string[];
    sttConfidence?: number;
    isPushToTalk: boolean;
  }): Promise<void> {
    // Stage 0a: SILENT_SCRIBE never speaks aloud
    if (this.presenceMode === 'SILENT_SCRIBE' && !ctx.isPushToTalk) {
      this.recordPassive(
        ctx.actorId,
        ctx.speakerName,
        ctx.text,
        ctx.nowRefMs,
        ctx.overlappedNames,
      );
      return;
    }

    // Stage 0b: PUSH_TO_TALK room mode ignores open-mic ambient audio
    if (this.presenceMode === 'PUSH_TO_TALK' && !ctx.isPushToTalk) {
      this.recordPassive(
        ctx.actorId,
        ctx.speakerName,
        ctx.text,
        ctx.nowRefMs,
        ctx.overlappedNames,
      );
      return;
    }

    // Check existing Semantic EOT incomplete turn buffer for this speaker
    const prevIncomplete = this.incompleteByIdentity.get(
      ctx.participantIdentity,
    );
    const pendingBuffer = prevIncomplete
      ? prevIncomplete.textParts.join(' ').trim()
      : null;
    if (prevIncomplete) {
      clearTimeout(prevIncomplete.timer);
      this.incompleteByIdentity.delete(ctx.participantIdentity);
    }

    // Stage 0c: Explicit Push-to-Talk -> direct ADDRESS_AI at 0ms
    if (ctx.isPushToTalk) {
      const mergedText = pendingBuffer
        ? `${pendingBuffer} ${ctx.text}`.trim()
        : ctx.text;
      const mergedPcm = prevIncomplete
        ? this.concatFloat32([...prevIncomplete.pcmChunks, ctx.samples16k])
        : ctx.samples16k;
      await this.dispatchCommand(
        ctx.actorId,
        ctx.speakerName,
        mergedText,
        mergedPcm,
        undefined,
        ctx.nowRefMs,
        {
          speechMode: 'brief',
          needsClarification: Boolean(
            ctx.sttConfidence !== undefined && ctx.sttConfidence < 0.4,
          ),
          attentionLatencyMs: 0,
        },
      );
      return;
    }

    const activeProp = this.getPendingProposal(ctx.nowRefMs);
    const roomProp =
      activeProp && activeProp.scope !== 'PRIVATE' ? activeProp : null;
    const interrupted = this.getInterruptedSpoken(ctx.nowRefMs);
    const secsSinceReply =
      this.lastReplyAtMs > 0
        ? Math.max(0, (ctx.nowRefMs - this.lastReplyAtMs) / 1000)
        : null;
    const aiState: AttentionEvalInput['aiState'] = this.isSpeaking
      ? 'SPEAKING'
      : interrupted
        ? 'INTERRUPTED'
        : secsSinceReply !== null && secsSinceReply <= 45
          ? 'RECENTLY_REPLIED'
          : 'IDLE';

    const recentDialogue = this.rolling
      .snapshot()
      .slice(-8)
      .map((u) => ({
        speakerName: u.speakerName,
        text: u.text,
        source: u.source ?? 'voice',
        ...(u.overlappedWith ? { overlappedWith: u.overlappedWith } : {}),
      }));

    const evalFn = this.options.evaluateAttentionTurn;
    if (!evalFn) return;
    const tEval = performance.now();
    let decision: AttentionEvalDecision;
    try {
      decision = await evalFn({
        presenceMode: this.presenceMode,
        roomMode: this.humanParticipantCount === 1 ? 'solo' : 'group',
        participants: [...this.roster.values()],
        activeScreenSharer: this.activeScreenSharerName,
        aiState,
        secondsSinceLastReply: secsSinceReply,
        lastAddressedSpeaker: this.lastAddressedSpeakerName,
        hasPendingProposal: Boolean(roomProp),
        proposalOwnerId: roomProp?.actorId ?? null,
        proposalOwnerName: roomProp
          ? (this.roster.get(roomProp.actorId) ?? null)
          : null,
        proposalSummary: roomProp?.summary ?? null,
        recentDialogue,
        pendingBuffer,
        actorId: ctx.actorId,
        speakerName: ctx.speakerName,
        currentUtterance: ctx.text,
        overlappedWith: ctx.overlappedNames,
        sttConfidence: ctx.sttConfidence ?? null,
        isPushToTalk: false,
      });
    } catch {
      // Fail-closed to silence on unexpected error
      this.recordPassive(
        ctx.actorId,
        ctx.speakerName,
        ctx.text,
        ctx.nowRefMs,
        ctx.overlappedNames,
      );
      return;
    }
    const attentionLatencyMs =
      decision.latencyMs ?? Math.round(performance.now() - tEval);

    if (decision.action === 'STOP_AI') {
      this.abortActiveSpeech();
      this.clearAwake(ctx.participantIdentity);
      return;
    }

    if (decision.action === 'RESUME_AI') {
      const saved = this.consumeInterruptedSpoken(ctx.nowRefMs);
      if (saved && this.options.onResumeInterrupted) {
        await this.options.onResumeInterrupted(
          ctx.actorId,
          ctx.speakerName,
          saved.remainingSpoken,
        );
      }
      return;
    }

    if (
      decision.action === 'CONFIRM_PROPOSAL' ||
      decision.action === 'CANCEL_PROPOSAL'
    ) {
      if (!roomProp) {
        this.recordPassive(
          ctx.actorId,
          ctx.speakerName,
          ctx.text,
          ctx.nowRefMs,
          ctx.overlappedNames,
        );
        return;
      }
      // Deterministic Anti-Hijack gate (double-locked on BE in addition to SAG)
      if (ctx.actorId !== roomProp.actorId) {
        this.hijackBlocked++;
        if (this.hijackWarnedForProposalId !== roomProp.proposalId) {
          this.hijackWarnedForProposalId = roomProp.proposalId;
          this.options.onConfirmHijackBlocked?.(ctx.actorId, roomProp.actorId);
        }
        return;
      }
      const consumed = this.consumePendingProposal(roomProp.proposalId);
      if (!consumed) return;
      const canonicalReply =
        decision.action === 'CONFIRM_PROPOSAL' ? 'xác nhận' : 'hủy';
      await this.dispatchCommand(
        ctx.actorId,
        ctx.speakerName,
        canonicalReply,
        ctx.samples16k,
        consumed,
        ctx.nowRefMs,
        { speechMode: 'brief', attentionLatencyMs },
      );
      return;
    }

    if (decision.action === 'WAIT_INCOMPLETE') {
      const nextMerges = (prevIncomplete?.merges ?? 0) + 1;
      const textParts = prevIncomplete
        ? [...prevIncomplete.textParts, ctx.text]
        : [ctx.text];
      const pcmChunks = prevIncomplete
        ? [...prevIncomplete.pcmChunks, ctx.samples16k]
        : [ctx.samples16k];
      const mergedResolved = (decision.resolvedQuery || '').trim();
      if (nextMerges > 2) {
        // Max merges reached -> dispatch if meaningful, else store passively
        if (mergedResolved) {
          await this.dispatchCommand(
            ctx.actorId,
            ctx.speakerName,
            mergedResolved,
            this.concatFloat32(pcmChunks),
            undefined,
            ctx.nowRefMs,
            {
              speechMode: decision.speechMode ?? 'brief',
              needsClarification: decision.needsClarification,
              attentionLatencyMs,
            },
          );
        } else {
          this.recordPassive(
            ctx.actorId,
            ctx.speakerName,
            textParts.join(' '),
            ctx.nowRefMs,
            ctx.overlappedNames,
          );
        }
        return;
      }
      this.options.onWaitingIncomplete?.(ctx.actorId, ctx.speakerName);
      const timer = setTimeout(() => {
        const buf = this.incompleteByIdentity.get(ctx.participantIdentity);
        if (!buf) return;
        this.incompleteByIdentity.delete(ctx.participantIdentity);
        if (buf.lastResolvedQuery.trim()) {
          void this.dispatchCommand(
            buf.actorId,
            buf.speakerName,
            buf.lastResolvedQuery.trim(),
            this.concatFloat32(buf.pcmChunks),
            undefined,
            Date.now(),
            { speechMode: buf.speechMode },
          );
        } else {
          this.recordPassive(
            buf.actorId,
            buf.speakerName,
            buf.textParts.join(' '),
            Date.now(),
          );
        }
      }, this.incompleteHoldMs);
      timer.unref?.();
      this.incompleteByIdentity.set(ctx.participantIdentity, {
        actorId: ctx.actorId,
        speakerName: ctx.speakerName,
        textParts,
        pcmChunks,
        lastResolvedQuery: mergedResolved,
        speechMode: decision.speechMode ?? 'brief',
        merges: nextMerges,
        timer,
      });
      return;
    }

    if (decision.action === 'ADDRESS_AI') {
      const mergedPcm = prevIncomplete
        ? this.concatFloat32([...prevIncomplete.pcmChunks, ctx.samples16k])
        : ctx.samples16k;
      const query =
        (decision.resolvedQuery || '').trim() ||
        (pendingBuffer ? `${pendingBuffer} ${ctx.text}`.trim() : ctx.text);
      if (
        this.isSpeaking &&
        (ctx.actorId === this.activeRequesterId ||
          ctx.actorId === this.options.hostActorId)
      ) {
        this.abortActiveSpeech();
      }
      await this.dispatchCommand(
        ctx.actorId,
        ctx.speakerName,
        query,
        mergedPcm,
        undefined,
        ctx.nowRefMs,
        {
          speechMode: decision.speechMode ?? 'brief',
          needsClarification: decision.needsClarification,
          attentionLatencyMs,
        },
      );
      return;
    }

    // HUMAN_TO_HUMAN (default fail-closed silence) -> passive memory only
    const fullPassive = pendingBuffer
      ? `${pendingBuffer} ${ctx.text}`.trim()
      : ctx.text;
    this.recordPassive(
      ctx.actorId,
      ctx.speakerName,
      fullPassive,
      ctx.nowRefMs,
      ctx.overlappedNames,
    );
  }

  dispose(): void {
    for (const id of [...this.awakeByIdentity.keys()]) {
      this.clearAwake(id);
    }
    for (const id of [...this.incompleteByIdentity.keys()]) {
      this.clearIncomplete(id);
    }
    this.abortActiveSpeech();
    this.queuedNext = null;
  }

  private clearIncomplete(participantIdentity: string): void {
    const st = this.incompleteByIdentity.get(participantIdentity);
    if (st) {
      clearTimeout(st.timer);
      this.incompleteByIdentity.delete(participantIdentity);
    }
  }

  private clearAwake(participantIdentity: string): void {
    const st = this.awakeByIdentity.get(participantIdentity);
    if (st) {
      clearTimeout(st.timer);
      this.awakeByIdentity.delete(participantIdentity);
      this.options.onAwakeStateChange?.(participantIdentity, false);
    }
  }

  private isSubstantiveUtterance(rawText: string): boolean {
    const norm = stripViAccents(rawText);
    if (!norm || BACKCHANNEL_ONLY_RE.test(norm)) return false;
    if (classifySpokenConfirmation(rawText) !== null) return false;
    const words = norm.split(/\s+/).filter(Boolean);
    return words.length >= 2;
  }

  private addressesOtherColleague(
    speakerActorId: string,
    rawText: string,
  ): boolean {
    const norm = stripViAccents(rawText);
    if (!norm) return false;
    for (const [otherId, otherName] of this.roster.entries()) {
      if (otherId === speakerActorId) continue;
      const normName = stripViAccents(otherName)
        .replace(/[^a-z0-9\s]/g, ' ')
        .trim();
      if (!normName) continue;
      const nameParts = normName.split(/\s+/).filter((p) => p.length >= 2);
      if (nameParts.length === 0) continue;
      const givenName = nameParts[nameParts.length - 1];
      const candidates =
        normName !== givenName ? [normName, givenName] : [givenName];
      for (const cand of candidates) {
        const vocativeRe = new RegExp(
          `^(?:(?:anh|chi|em|ban|ong|ba|sep|alo|e|nay)\\s+)?${cand}\\b(?:\\s+(?:oi|nhe|nha|xem|giup|check|coi|thay))?|\\b${cand}\\s+(?:oi|xem\\s+lai|coi\\s+lai)\\b`,
          'i',
        );
        if (vocativeRe.test(norm)) {
          return true;
        }
      }
    }
    return false;
  }

  private async dispatchCommand(
    actorId: string,
    speakerName: string,
    rawCommandText: string,
    samples16k: Float32Array,
    explicitPendingProposal?: PendingVoiceProposal | null,
    utteranceRefMs = Date.now(),
    extra?: {
      speechMode?: SpeechMode;
      needsClarification?: boolean;
      attentionLatencyMs?: number;
    },
  ): Promise<void> {
    let finalCommand = rawCommandText;
    if (
      this.options.refiner &&
      samples16k.length > 0 &&
      !this.options.evaluateAttentionTurn &&
      !classifySpokenConfirmation(rawCommandText)
    ) {
      this.options.onTranscribing?.(actorId, speakerName);
      const hints = ['JARVIS', ...this.roster.values()];
      const refined = await this.options.refiner.refineOrFallback(
        samples16k,
        rawCommandText,
        hints,
      );
      finalCommand = refined.text;
    }

    this.rolling.append({
      actorId,
      speakerName,
      timestampIso: new Date().toISOString(),
      text: finalCommand,
      source: 'voice',
    });

    const req: VoiceCommandRequest = {
      meetingId: this.options.meetingId,
      actorId,
      speakerName,
      text: finalCommand,
      samples16k,
      rollingContext: this.rolling.snapshot(),
      pendingProposal:
        explicitPendingProposal !== undefined
          ? explicitPendingProposal
          : this.getPendingProposal(),
      speechMode: extra?.speechMode,
      needsClarification: extra?.needsClarification,
      attentionLatencyMs: extra?.attentionLatencyMs,
    };

    if (this.activeAbort) {
      // Single-flight floor control with at most 1 queued follow-up slot
      if (this.queuedNext) {
        this.options.onBusyDropped?.(actorId, speakerName);
        return;
      }
      await new Promise<void>((resolve) => {
        this.queuedNext = async () => {
          await this.runSingleFlight(req, utteranceRefMs);
          resolve();
        };
      });
      return;
    }

    await this.runSingleFlight(req, utteranceRefMs);
  }

  private async runSingleFlight(
    req: VoiceCommandRequest,
    utteranceRefMs = Date.now(),
  ): Promise<void> {
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    this.activeRequesterId = req.actorId;
    try {
      await this.options.onExecuteCommand(req, ctrl.signal);
      if (!ctrl.signal.aborted) {
        const baseMs = Math.max(utteranceRefMs, Date.now());
        this.lastReplyAtMs = baseMs;
        this.lastAddressedSpeakerName = req.speakerName;
        if (this.followUpWindowMs > 0) {
          this.engagedActorId = req.actorId;
          this.engagedUntilMs = baseMs + this.followUpWindowMs;
        }
      }
    } finally {
      if (this.activeAbort === ctrl) {
        this.activeAbort = null;
        this.activeRequesterId = null;
        this.isSpeaking = false;
      }
      const next = this.queuedNext;
      this.queuedNext = null;
      if (next) {
        await next();
      }
    }
  }

  private extractActorId(participantIdentity: string): string | null {
    const m = /^user:([a-f\d]{24})$/i.exec(participantIdentity);
    return m ? m[1].toLowerCase() : null;
  }

  private concatFloat32(chunks: Float32Array[]): Float32Array {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Float32Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }
}
