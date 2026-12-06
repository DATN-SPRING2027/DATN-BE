import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import {
  RUN_CAPABILITY_HEADER,
  RunCapabilityStore,
} from '../../integrations/ai-engine/run-capability.store';
import { IamActorContextService } from '../iam/application/projects/iam-actor-context.service';
import { MeetingRepository } from './meeting.repository';

const HEX24_RE = /^[a-f0-9]{24}$/i;
const UUID_RE = /^[a-f0-9-]{36}$/i;

export interface MeetingJavisRollingUtteranceDto {
  speakerId: string;
  speakerName: string;
  tsMs: number;
  text: string;
}

export interface MeetingJavisPendingProposalDto {
  proposalId: string;
  summary: string;
  expiresAt?: string;
  patchedWrites?: Array<{ name: string; args: Record<string, unknown> }>;
}

export interface MeetingJavisPriorTurnDto {
  scope: 'ROOM' | 'PRIVATE';
  speakerName: string;
  query: string;
  answer: string;
  tsMs: number;
}

export interface MeetingJavisAskBodyDto {
  sessionId: string;
  actorId: string;
  speakerName?: string;
  scope: 'ROOM' | 'PRIVATE';
  query: string;
  participants?: string[];
  priorTurns?: MeetingJavisPriorTurnDto[];
  rollingContext?: MeetingJavisRollingUtteranceDto[];
  pendingProposal?: MeetingJavisPendingProposalDto | null;
}

export const JAVIS_FETCH_TOKEN = Symbol('JAVIS_FETCH_TOKEN');

@Injectable()
export class MeetingJavisVoiceService {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: ConfigService,
    private readonly repository: MeetingRepository,
    private readonly iam: IamActorContextService,
    @Optional() private readonly capabilities?: RunCapabilityStore,
    @Optional() @Inject(JAVIS_FETCH_TOKEN) fetchOverride?: typeof fetch,
  ) {
    this.fetchImpl = fetchOverride ?? globalThis.fetch;
  }

  async openSagVoiceStream(
    meetingId: string,
    body: MeetingJavisAskBodyDto,
    signal?: AbortSignal,
  ): Promise<{ response: Response; cleanup: () => Promise<void> }> {
    if (!HEX24_RE.test(meetingId)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid meetingId.',
      });
    }
    if (
      !body ||
      typeof body !== 'object' ||
      !UUID_RE.test(body.sessionId ?? '') ||
      !HEX24_RE.test(body.actorId ?? '') ||
      (body.scope !== 'ROOM' && body.scope !== 'PRIVATE') ||
      typeof body.query !== 'string' ||
      !body.query.trim() ||
      body.query.length > 2000
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid Meeting JARVIS ask payload.',
      });
    }

    const row = await this.repository.find(new Types.ObjectId(meetingId));
    if (!row) {
      throw new NotFoundException({
        code: 'MEETING_NOT_FOUND',
        message: 'Meeting not found.',
      });
    }
    if (row.status !== 'OPEN' || row.javisSessionId !== body.sessionId) {
      throw new ConflictException({
        code: 'MEETING_JAVIS_SESSION_STALE',
        message: 'Meeting has ended or Javis session is no longer active.',
      });
    }

    const organizationId = row.organizationId.toHexString();
    const projectId = row.projectId.toHexString();
    const actorId = body.actorId.toLowerCase();

    // O4.1 & O4.3: Re-verify live active account + org + project membership on EVERY voice turn!
    const actorAuth = await this.iam.mintShortLivedMeetingActorBearer(
      actorId,
      organizationId,
      projectId,
    );
    if (!actorAuth) {
      throw new ForbiddenException({
        code: 'MEETING_MEMBER_REVOKED',
        message: 'Speaker is no longer an active member of this project.',
      });
    }

    const aiBaseUrl = (
      this.config.get<string>('AI_SERVICE_BASE_URL') ??
      this.config.get<string>('SAG_API_BASE_URL') ??
      ''
    ).trim();
    const bffToken = (
      this.config.get<string>('SAG_BFF_SERVICE_TOKEN') ?? ''
    ).trim();
    if (!aiBaseUrl || !bffToken) {
      throw new ServiceUnavailableException({
        code: 'JAVIS_BRAIN_UNCONFIGURED',
        message: 'AI engine service URL or BFF token is not configured.',
      });
    }

    let mintedCap: string | undefined;
    if (this.capabilities?.isEnabled()) {
      const minted = await this.capabilities.mint({
        actorId,
        organizationId,
        projectId,
        allowedProjectIds: [projectId],
        threadId: `meeting-voice:${meetingId.toLowerCase()}:${actorId}`,
        authorizationHeader: actorAuth.bearerHeader,
        voiceScope: body.scope,
        ttlMs: 90_000,
      });
      mintedCap = minted.capability;
    }

    const cleanup = async () => {
      if (mintedCap && this.capabilities) {
        await this.capabilities.revoke(mintedCap).catch(() => undefined);
      }
    };

    const rolling = Array.isArray(body.rollingContext)
      ? body.rollingContext.slice(-16).map((u) => ({
          speaker_id: String(u.speakerId ?? '').slice(0, 64),
          speaker_name: String(u.speakerName ?? 'Participant').slice(0, 120),
          ts_ms: Math.max(0, Math.floor(Number(u.tsMs) || 0)),
          text: String(u.text ?? '').slice(0, 1000),
        }))
      : [];

    const participants = Array.isArray(body.participants)
      ? body.participants
          .filter(
            (p): p is string => typeof p === 'string' && Boolean(p.trim()),
          )
          .slice(0, 50)
          .map((p) => p.trim().slice(0, 120))
      : [];

    const priorTurns = Array.isArray(body.priorTurns)
      ? body.priorTurns
          .slice(-12)
          .filter(
            (t) =>
              t &&
              typeof t.query === 'string' &&
              t.query.trim() &&
              typeof t.answer === 'string' &&
              t.answer.trim(),
          )
          .map((t) => ({
            scope: t.scope === 'PRIVATE' ? 'PRIVATE' : 'ROOM',
            speaker_name: String(t.speakerName ?? 'Participant').slice(0, 120),
            query: t.query.trim().slice(0, 2000),
            answer: t.answer.trim().slice(0, 4000),
            ts_ms: Math.max(0, Math.floor(Number(t.tsMs) || 0)),
          }))
      : [];

    const meetingTitle =
      typeof (row as { title?: unknown }).title === 'string'
        ? String((row as { title?: unknown }).title)
            .trim()
            .slice(0, 200)
        : '';

    const sagPayload: Record<string, unknown> = {
      query: body.query.trim(),
      speaker_name: (body.speakerName?.trim() || actorAuth.name).slice(0, 120),
      scope: body.scope,
      channel_profile:
        body.scope === 'PRIVATE' ? 'meeting_private_text' : 'meeting_voice',
      ...(meetingTitle ? { meeting_title: meetingTitle } : {}),
      ...(participants.length > 0 ? { participants } : {}),
      ...(priorTurns.length > 0 ? { prior_turns: priorTurns } : {}),
      rolling_context: rolling.filter((r) => r.speaker_id && r.text),
      ...(body.pendingProposal?.proposalId
        ? {
            pending_proposal: {
              proposal_id: String(body.pendingProposal.proposalId).slice(
                0,
                128,
              ),
              summary: String(body.pendingProposal.summary ?? '').slice(0, 500),
              expires_at: body.pendingProposal.expiresAt ?? null,
              ...(Array.isArray(body.pendingProposal.patchedWrites) &&
              body.pendingProposal.patchedWrites.length > 0
                ? {
                    patched_writes: body.pendingProposal.patchedWrites.slice(
                      0,
                      20,
                    ),
                  }
                : {}),
            },
          }
        : {}),
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'X-SAG-BFF-Service-Token': bffToken,
      'X-Continuum-Organization-Id': organizationId,
      'X-Continuum-Project-Id': projectId,
      'X-Continuum-User-Id': actorId,
      'X-Continuum-Meeting-Id': meetingId.toLowerCase(),
      ...(mintedCap ? { [RUN_CAPABILITY_HEADER]: mintedCap } : {}),
    };

    try {
      const upstream = await this.fetchImpl(
        new URL('/api/v1/internal/meeting-javis/ask', aiBaseUrl),
        {
          method: 'POST',
          headers,
          body: JSON.stringify(sagPayload),
          signal,
        },
      );
      if (!upstream.ok || !upstream.body) {
        await cleanup();
        throw new ServiceUnavailableException({
          code: 'JAVIS_BRAIN_UPSTREAM_ERROR',
          message: `AI engine returned HTTP ${upstream.status}.`,
        });
      }
      return { response: upstream, cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}
