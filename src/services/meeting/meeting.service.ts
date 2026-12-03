import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { assertCookieAuthCsrf } from '../../common/security/csrf';
import {
  IamActorContextService,
  type IamProjectActorContext,
} from '../iam/application/projects/iam-actor-context.service';
import { AuthenticationApplicationService } from '../iam/application/authentication/authentication.application.service';
import { MeetingRepository } from './meeting.repository';
import { MeetingConfig } from './meeting.config';
import { MeetingMedia } from './meeting.media';
import {
  emptyMeetingBody,
  parseMeetingPagination,
  parseMeetingTitle,
  parseObjectId,
} from './meeting.validation';
import {
  JAVIS_IDENTITY,
  MAX_HUMAN_PARTICIPANTS,
  meetingView,
  type MeetingDocument,
  type MeetingPresence,
  type MeetingRequestContext,
} from './meeting.types';

@Injectable()
export class MeetingService {
  private readonly logger = new Logger(MeetingService.name);
  constructor(
    private readonly repository: MeetingRepository,
    private readonly iam: IamActorContextService,
    private readonly auth: AuthenticationApplicationService,
    private readonly media: MeetingMedia,
    private readonly config: MeetingConfig,
  ) {}

  private async project(
    context: MeetingRequestContext,
    projectId: string,
  ): Promise<IamProjectActorContext> {
    this.config.assertEnabled();
    const actor = await this.auth.getCurrentIdentity(
      context.authorization,
      context.cookie,
    );
    if (actor.mcpGrant)
      throw new ForbiddenException({
        code: 'MEETING_SESSION_REQUIRED',
        message: 'Sign in to use Meet.',
      });
    const scope = await this.iam.resolveProjectActorContext({
      actor,
      projectId,
      organizationHeader: context.organizationHeader,
      requireActiveProject: true,
    });
    if (!scope.isProjectMember)
      throw new NotFoundException({
        code: 'MEETING_NOT_FOUND',
        message: 'Meeting not found.',
      });
    return scope;
  }
  private async accessible(context: MeetingRequestContext, id: string) {
    this.config.assertEnabled();
    const actor = await this.auth.getCurrentIdentity(
      context.authorization,
      context.cookie,
    );
    const row = await this.repository.find(parseObjectId(id));
    if (!row || row.organizationId.toHexString() !== actor.organizationId)
      throw new NotFoundException({
        code: 'MEETING_NOT_FOUND',
        message: 'Meeting not found.',
      });
    const scope = await this.project(context, row.projectId.toHexString());
    return { row, scope };
  }
  private mutation(context: MeetingRequestContext): void {
    assertCookieAuthCsrf(context.authorization, context.cookie, context.csrf);
  }
  private open(row: MeetingDocument): void {
    if (row.status !== 'OPEN')
      throw new ConflictException({
        code: 'MEETING_ENDED',
        message: 'This meeting has ended.',
      });
  }
  private host(row: MeetingDocument, actorId: string): void {
    if (row.createdBy.toHexString() !== actorId)
      throw new ForbiddenException({
        code: 'MEETING_HOST_REQUIRED',
        message: 'Only the meeting host can do this.',
      });
  }

  async list(
    context: MeetingRequestContext,
    projectId: string,
    query: Record<string, unknown>,
  ) {
    const scope = await this.project(context, projectId);
    const page = parseMeetingPagination(query);
    const rows = await this.repository.list(
      parseObjectId(scope.project.organizationId),
      parseObjectId(projectId),
      page.limit,
      page.afterId ? parseObjectId(page.afterId) : undefined,
      page.status,
    );
    const data = rows.slice(0, page.limit);
    return {
      data: data.map((row) =>
        meetingView(row, scope.actor.id, Boolean(this.config.brainEnabled)),
      ),
      nextCursor:
        rows.length > page.limit
          ? data[data.length - 1]._id.toHexString()
          : null,
    };
  }

  async create(
    context: MeetingRequestContext,
    projectId: string,
    body: unknown,
  ) {
    this.mutation(context);
    const scope = await this.project(context, projectId);
    const title = parseMeetingTitle(body);
    const id = new Types.ObjectId();
    const row: MeetingDocument = {
      _id: id,
      organizationId: parseObjectId(scope.actor.organizationId),
      projectId: parseObjectId(projectId),
      title,
      createdBy: parseObjectId(scope.actor.id),
      createdByName: scope.actor.name,
      status: 'OPEN',
      createdAt: new Date(),
      endedAt: null,
      maxParticipants: MAX_HUMAN_PARTICIPANTS,
      roomName: `meet-${id.toHexString()}`,
      version: 1,
      operationOwner: null,
      operationUntil: new Date(0),
      javisState: 'ABSENT',
      javisSessionId: null,
      javisLeaseUntil: null,
      reservations: [],
    };
    await this.repository.insert(row);
    return meetingView(row, scope.actor.id, Boolean(this.config.brainEnabled));
  }

  async detail(context: MeetingRequestContext, id: string) {
    const { row, scope } = await this.accessible(context, id);
    // Keep detail polling alive until failed media cleanup has recovered.
    if (row.status === 'ENDED') await this.media.closeRoom(row.roomName);
    if (
      row.status === 'OPEN' &&
      ['CONNECTED', 'CONNECTING'].includes(row.javisState)
    ) {
      return this.repository.withLock(row._id, async (current, save) => {
        if (current.status === 'ENDED')
          await this.media.closeRoom(current.roomName);
        // Take a single live snapshot under the lease for both Javis state and the roster.
        const presence = await this.presence(current);
        if (
          current.status !== 'OPEN' ||
          !['CONNECTED', 'CONNECTING'].includes(current.javisState)
        )
          return {
            ...meetingView(
              current,
              scope.actor.id,
              Boolean(this.config.brainEnabled),
            ),
            presence,
          };
        const updated =
          presence.state === 'AVAILABLE' &&
          !presence.participants.some(
            (p) => p.identity === JAVIS_IDENTITY && p.isAgent,
          )
            ? await save({ javisState: 'ERROR', javisLeaseUntil: null })
            : current;
        return {
          ...meetingView(
            updated,
            scope.actor.id,
            Boolean(this.config.brainEnabled),
          ),
          presence,
        };
      });
    }
    return {
      ...meetingView(row, scope.actor.id, Boolean(this.config.brainEnabled)),
      presence: await this.presence(row),
    };
  }

  private async presence(row: MeetingDocument): Promise<MeetingPresence> {
    if (row.status === 'ENDED') return { state: 'AVAILABLE', participants: [] };
    try {
      const participants = await this.media.participants(row.roomName);
      return {
        state: 'AVAILABLE',
        participants: participants
          .filter((p) =>
            p.isAgent
              ? p.identity === JAVIS_IDENTITY
              : /^user:[a-f\d]{24}$/.test(p.identity),
          )
          .map((p) => ({
            identity: p.identity,
            name: p.isAgent
              ? 'Javis'
              : p.name?.trim().slice(0, 120) || 'Participant',
            isAgent: p.isAgent,
          })),
      };
    } catch {
      this.logger.warn(
        JSON.stringify({
          event: 'meeting_presence_degraded',
          meetingId: row._id.toHexString(),
          degraded: true,
        }),
      );
      return { state: 'UNAVAILABLE', participants: [] };
    }
  }

  async join(context: MeetingRequestContext, id: string, body: unknown) {
    this.mutation(context);
    emptyMeetingBody(body);
    const { row, scope } = await this.accessible(context, id);
    return this.repository.withLock(row._id, async (current, save) => {
      this.open(current);
      await this.media.ensureRoom(current.roomName, current.maxParticipants);
      const participants = await this.media.participants(current.roomName);
      const identity = `user:${scope.actor.id}`;
      const now = Date.now();
      const active = new Set(
        participants.filter((p) => !p.isAgent).map((p) => p.identity),
      );
      const reservations = current.reservations.filter(
        (r) => active.has(r.identity) || r.expiresAt.getTime() > now,
      );
      const distinct = new Set([
        ...active,
        ...reservations.map((r) => r.identity),
      ]);
      if (!distinct.has(identity) && distinct.size >= current.maxParticipants)
        throw new ConflictException({
          code: 'MEETING_FULL',
          message: 'The meeting is full.',
        });
      const own = {
        identity,
        userId: parseObjectId(scope.actor.id),
        // Pinned LiveKit accepts the 30s admission JWT with up to 60s clock tolerance.
        expiresAt: new Date(now + 95_000),
      };
      const others = reservations.filter((r) => r.identity !== identity);
      // An already-active identity consumes a server slot; do not displace pending admissions at capacity on replacement.
      const updated =
        active.has(identity) && others.length >= current.maxParticipants
          ? current
          : await save({ reservations: [...others, own] });
      const token = await this.media.token(
        current.roomName,
        identity,
        scope.actor.name,
      );
      return {
        serverUrl: this.config.serverUrl,
        token,
        participantIdentity: identity,
        meeting: meetingView(
          updated,
          scope.actor.id,
          Boolean(this.config.brainEnabled),
        ),
      };
    });
  }

  async end(context: MeetingRequestContext, id: string, body: unknown) {
    this.mutation(context);
    emptyMeetingBody(body);
    const { row, scope } = await this.accessible(context, id);
    this.host(row, scope.actor.id);
    return this.repository.withLock(row._id, async (current, save) => {
      // Commit business closure first, so failed/late joins cannot create a replacement room.
      const ended =
        current.status === 'ENDED'
          ? current
          : await save({
              status: 'ENDED',
              endedAt: new Date(),
              reservations: [],
              javisState: 'ABSENT',
              javisSessionId: null,
              javisLeaseUntil: null,
            });
      await this.media.closeRoom(current.roomName);
      if (current.javisSessionId) {
        try {
          await this.media.stopJavis(id);
        } catch {
          this.logger.warn(
            JSON.stringify({
              event: 'javis_stop_degraded',
              meetingId: id,
              degraded: true,
            }),
          );
        }
      }
      return meetingView(
        ended,
        scope.actor.id,
        Boolean(this.config.brainEnabled),
      );
    });
  }

  async inviteJavis(context: MeetingRequestContext, id: string, body: unknown) {
    this.mutation(context);
    emptyMeetingBody(body);
    const { row, scope } = await this.accessible(context, id);
    this.host(row, scope.actor.id);
    this.config.assertWorker();
    return this.repository.withLock(row._id, async (current, save) => {
      this.open(current);
      const participants = await this.media.participants(current.roomName);
      if (participants.some((p) => p.identity === JAVIS_IDENTITY))
        return meetingView(
          current.javisState === 'CONNECTED'
            ? current
            : await save({ javisState: 'CONNECTED' }),
          scope.actor.id,
          Boolean(this.config.brainEnabled),
        );
      if (current.javisSessionId) await this.media.stopJavis(id);
      await this.media.ensureRoom(current.roomName, current.maxParticipants);
      const sessionId = randomUUID();
      await save({
        javisState: 'CONNECTING',
        javisSessionId: sessionId,
        javisLeaseUntil: new Date(Date.now() + 60_000),
      });
      try {
        await this.media.startJavis(
          id,
          current.roomName,
          sessionId,
          current.createdBy.toHexString(),
        );
        const actual = await this.media.participants(current.roomName);
        if (!actual.some((p) => p.identity === JAVIS_IDENTITY && p.isAgent))
          throw new ServiceUnavailableException({
            code: 'JAVIS_UNAVAILABLE',
            message: 'Javis did not join the room.',
          });
        return meetingView(
          await save({ javisState: 'CONNECTED' }),
          scope.actor.id,
          Boolean(this.config.brainEnabled),
        );
      } catch (error) {
        await save({ javisState: 'ERROR', javisLeaseUntil: null });
        throw error;
      }
    });
  }

  async removeJavis(context: MeetingRequestContext, id: string) {
    this.mutation(context);
    const { row, scope } = await this.accessible(context, id);
    this.host(row, scope.actor.id);
    return this.repository.withLock(row._id, async (current, save) => {
      const participants = await this.media.participants(current.roomName);
      if (current.javisSessionId) await this.media.stopJavis(id);
      if (participants.some((p) => p.identity === JAVIS_IDENTITY)) {
        const fresh = await this.media.participants(current.roomName);
        if (fresh.some((p) => p.identity === JAVIS_IDENTITY))
          await this.media.remove(current.roomName, JAVIS_IDENTITY);
      }
      return meetingView(
        await save({
          javisState: 'ABSENT',
          javisSessionId: null,
          javisLeaseUntil: null,
        }),
        scope.actor.id,
        Boolean(this.config.brainEnabled),
      );
    });
  }

  async webhook(
    raw: Buffer | undefined,
    authorization?: string,
  ): Promise<void> {
    if (!raw || raw.length > 262_144)
      throw new UnauthorizedException({
        code: 'WEBHOOK_INVALID',
        message: 'Invalid webhook.',
      });
    let event: Awaited<ReturnType<MeetingMedia['verifyWebhook']>>;
    try {
      event = await this.media.verifyWebhook(
        raw.toString('utf8'),
        authorization,
      );
    } catch {
      throw new UnauthorizedException({
        code: 'WEBHOOK_INVALID',
        message: 'Invalid webhook.',
      });
    }
    if (!event.room?.name) return;
    const row = await this.repository.findByRoom(event.room.name);
    if (!row) return;
    // Events are only hints. Query current room state: duplicates/out-of-order events cannot resurrect old state.
    await this.repository.withLock(row._id, async (current, save) => {
      if (current.status === 'ENDED') {
        await this.media.closeRoom(current.roomName);
        return;
      }
      const participants = await this.media.participants(current.roomName);
      for (const participant of participants) {
        const user = /^user:([a-f\d]{24})$/.exec(participant.identity)?.[1];
        const validAgent =
          participant.identity === JAVIS_IDENTITY &&
          participant.isAgent &&
          current.javisSessionId !== null;
        const validHuman =
          !participant.isAgent &&
          user &&
          (await this.iam.isActiveMeetingMember(
            user,
            current.organizationId.toHexString(),
            current.projectId.toHexString(),
          ));
        if (!validAgent && !validHuman)
          await this.media.remove(current.roomName, participant.identity);
      }
      if (
        current.javisSessionId &&
        current.javisState !== 'CONNECTING' &&
        !participants.some((p) => p.identity === JAVIS_IDENTITY)
      )
        await save({ javisState: 'ERROR', javisLeaseUntil: null });
    });
  }
}
