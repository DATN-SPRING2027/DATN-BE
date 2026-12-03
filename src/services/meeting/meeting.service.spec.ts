import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { MeetingService } from './meeting.service';
import type { MeetingRepository } from './meeting.repository';
import type { MeetingMedia } from './meeting.media';
import type { MeetingConfig } from './meeting.config';
import type { IamActorContextService } from '../iam/application/projects/iam-actor-context.service';
import type { AuthenticationApplicationService } from '../iam/application/authentication/authentication.application.service';
import type { MeetingDocument, MediaParticipant } from './meeting.types';

jest.mock('./meeting.media', () => ({ MeetingMedia: class MeetingMedia {} }));

const actorId = 'a'.repeat(24),
  orgId = 'b'.repeat(24),
  projectId = 'c'.repeat(24),
  meetingId = 'd'.repeat(24);
const context = { authorization: 'Bearer session-token' };

function fixture() {
  let row: MeetingDocument = {
    _id: new Types.ObjectId(meetingId),
    organizationId: new Types.ObjectId(orgId),
    projectId: new Types.ObjectId(projectId),
    title: 'Sprint review',
    createdBy: new Types.ObjectId(actorId),
    createdByName: 'Host',
    status: 'OPEN',
    createdAt: new Date(),
    endedAt: null,
    maxParticipants: 6,
    roomName: `meet-${meetingId}`,
    version: 1,
    operationOwner: null,
    operationUntil: new Date(0),
    javisState: 'ABSENT',
    javisSessionId: null,
    javisLeaseUntil: null,
    reservations: [],
  };
  const actor = {
    id: actorId,
    organizationId: orgId,
    name: 'Host',
    email: 'test@example.test',
    roles: [],
  };
  const auth = { getCurrentIdentity: jest.fn().mockResolvedValue(actor) };
  const iam = {
    resolveProjectActorContext: jest.fn().mockResolvedValue({
      actor,
      project: { id: projectId, organizationId: orgId },
      isProjectMember: true,
    }),
    isActiveMeetingMember: jest.fn().mockResolvedValue(true),
  };
  const repository = {
    find: jest.fn().mockImplementation(() => Promise.resolve(row)),
    findByRoom: jest.fn().mockImplementation(() => Promise.resolve(row)),
    insert: jest.fn().mockResolvedValue(undefined),
    list: jest.fn().mockResolvedValue([]),
    withLock: jest
      .fn()
      .mockImplementation(
        async (
          _id: Types.ObjectId,
          action: (
            current: MeetingDocument,
            save: (
              changes: Partial<MeetingDocument>,
            ) => Promise<MeetingDocument>,
          ) => Promise<unknown>,
        ) =>
          action(row, (changes) => {
            row = { ...row, ...changes };
            return Promise.resolve(row);
          }),
      ),
  };
  let participants: MediaParticipant[] = [];
  const media = {
    ensureRoom: jest.fn().mockResolvedValue(undefined),
    participants: jest
      .fn()
      .mockImplementation(() => Promise.resolve(participants)),
    token: jest.fn().mockResolvedValue('signed-token'),
    closeRoom: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
    startJavis: jest.fn().mockImplementation(() => {
      participants = [...participants, { identity: 'javis', isAgent: true }];
      return Promise.resolve();
    }),
    stopJavis: jest.fn().mockResolvedValue(undefined),
    verifyWebhook: jest
      .fn()
      .mockResolvedValue({ room: { name: row.roomName } }),
  };
  const config = {
    assertEnabled: jest.fn(),
    assertWorker: jest.fn(),
    serverUrl: 'ws://localhost:7880',
  };
  const service = new MeetingService(
    repository as unknown as MeetingRepository,
    iam as unknown as IamActorContextService,
    auth as unknown as AuthenticationApplicationService,
    media as unknown as MeetingMedia,
    config as unknown as MeetingConfig,
  );
  return {
    service,
    repository,
    iam,
    auth,
    media,
    row: () => row,
    replace: (changes: Partial<MeetingDocument>) => {
      row = { ...row, ...changes };
    },
    participants: (value: MediaParticipant[]) => {
      participants = value;
    },
  };
}

describe('Meet service boundaries', () => {
  it('creates meetings for 50 humans plus the separately managed Javis agent', async () => {
    const f = fixture();
    const created = await f.service.create(context, projectId, {
      title: 'Large review',
    });
    expect(created.maxParticipants).toBe(50);
    expect(f.repository.insert).toHaveBeenCalledWith(
      expect.objectContaining({ maxParticipants: 50 }),
    );
  });
  it('admits human 50 with Javis present and rejects human 51 across active and pending slots', async () => {
    const f = fixture();
    f.replace({ maxParticipants: 50 });
    const users = Array.from({ length: 49 }, () => new Types.ObjectId());
    f.participants([
      ...users.slice(0, 25).map((id) => ({
        identity: `user:${id.toHexString()}`,
        isAgent: false,
      })),
      { identity: 'javis', isAgent: true },
    ]);
    f.replace({
      reservations: users.slice(25).map((id) => ({
        identity: `user:${id.toHexString()}`,
        userId: id,
        expiresAt: new Date(Date.now() + 95_000),
      })),
    });
    expect(
      (await f.service.join(context, meetingId, {})).meeting.maxParticipants,
    ).toBe(50);
    const nextActor = {
      id: new Types.ObjectId().toHexString(),
      organizationId: orgId,
      name: 'Overflow',
      email: 'overflow@example.test',
      roles: [],
    };
    f.auth.getCurrentIdentity.mockResolvedValue(nextActor);
    f.iam.resolveProjectActorContext.mockResolvedValue({
      actor: nextActor,
      project: { id: projectId, organizationId: orgId },
      isProjectMember: true,
    });
    await expect(f.service.join(context, meetingId, {})).rejects.toThrow(
      ConflictException,
    );
    expect(f.media.token).toHaveBeenCalledTimes(1);
  });
  it('reports a live roster without leaking transport metadata or inventing agent names', async () => {
    const f = fixture();
    f.participants([
      { identity: `user:${actorId}`, name: 'Host', isAgent: false },
      { identity: 'javis', name: 'Forged name', isAgent: true },
      { identity: 'unknown', name: 'Unknown', isAgent: false },
      { identity: `user:${'e'.repeat(24)}`, isAgent: false },
    ]);
    expect((await f.service.detail(context, meetingId)).presence).toEqual({
      state: 'AVAILABLE',
      participants: [
        { identity: `user:${actorId}`, name: 'Host', isAgent: false },
        { identity: 'javis', name: 'Javis', isAgent: true },
        {
          identity: `user:${'e'.repeat(24)}`,
          name: 'Participant',
          isAgent: false,
        },
      ],
    });
  });
  it('distinguishes a known empty live room from an unavailable lookup', async () => {
    const f = fixture();
    expect((await f.service.detail(context, meetingId)).presence).toEqual({
      state: 'AVAILABLE',
      participants: [],
    });
    f.media.participants.mockRejectedValueOnce(new Error('media unavailable'));
    expect((await f.service.detail(context, meetingId)).presence).toEqual({
      state: 'UNAVAILABLE',
      participants: [],
    });
    f.replace({ javisState: 'CONNECTED', javisSessionId: 'active-session' });
    f.media.participants.mockRejectedValueOnce(new Error('media unavailable'));
    const unavailable = await f.service.detail(context, meetingId);
    expect(unavailable.presence.state).toBe('UNAVAILABLE');
    expect(unavailable.javis.state).toBe('CONNECTED');
  });
  it('retries failed ended-room cleanup on detail polling before reporting closure', async () => {
    const f = fixture();
    f.media.closeRoom.mockRejectedValueOnce(new Error('media unavailable'));
    await expect(f.service.end(context, meetingId, {})).rejects.toThrow(
      'media unavailable',
    );
    expect(f.row().status).toBe('ENDED');
    f.media.closeRoom.mockRejectedValueOnce(new Error('still unavailable'));
    await expect(f.service.detail(context, meetingId)).rejects.toThrow(
      'still unavailable',
    );
    expect((await f.service.detail(context, meetingId)).status).toBe('ENDED');
    expect(f.media.closeRoom).toHaveBeenCalledTimes(3);
    expect(f.media.ensureRoom).not.toHaveBeenCalled();
  });
  it('retries ended-room cleanup when closure happens while detail waits for the lease', async () => {
    const f = fixture();
    f.replace({ javisState: 'CONNECTED', javisSessionId: 'active-session' });
    f.repository.withLock.mockImplementationOnce(
      async (
        _id: Types.ObjectId,
        action: Parameters<MeetingRepository['withLock']>[1],
      ) => {
        f.replace({ status: 'ENDED', javisState: 'ABSENT' });
        return action(f.row(), (changes) => {
          f.replace(changes);
          return Promise.resolve(f.row());
        });
      },
    );
    f.media.closeRoom.mockRejectedValueOnce(new Error('media unavailable'));
    await expect(f.service.detail(context, meetingId)).rejects.toThrow(
      'media unavailable',
    );
    expect(f.media.closeRoom).toHaveBeenCalledWith(`meet-${meetingId}`);
    expect(f.media.ensureRoom).not.toHaveBeenCalled();
  });
  it('checks the current Javis session under the operation lease before marking it failed', async () => {
    const f = fixture();
    f.replace({ javisState: 'CONNECTED', javisSessionId: 'old-session' });
    let locked = false;
    f.repository.withLock.mockImplementationOnce(
      async (
        _id: Types.ObjectId,
        action: (
          current: MeetingDocument,
          save: (changes: Partial<MeetingDocument>) => Promise<MeetingDocument>,
        ) => Promise<unknown>,
      ) => {
        f.replace({
          javisState: 'CONNECTED',
          javisSessionId: 'replacement-session',
        });
        locked = true;
        return action(f.row(), (changes) => {
          f.replace(changes);
          return Promise.resolve(f.row());
        });
      },
    );
    f.media.participants.mockImplementation(() =>
      Promise.resolve(locked ? [{ identity: 'javis', isAgent: true }] : []),
    );
    expect((await f.service.detail(context, meetingId)).javis.state).toBe(
      'CONNECTED',
    );
    expect(f.row().javisSessionId).toBe('replacement-session');
  });
  it('does not append reservation seven for an already-active replacement connection', async () => {
    const f = fixture();
    f.replace({
      reservations: Array.from({ length: 6 }, () => {
        const id = new Types.ObjectId();
        return {
          identity: `user:${id.toHexString()}`,
          userId: id,
          expiresAt: new Date(Date.now() + 10_000),
        };
      }),
    });
    f.participants([{ identity: `user:${actorId}`, isAgent: false }]);
    const response = await f.service.join(context, meetingId, {});
    expect(response.participantIdentity).toBe(`user:${actorId}`);
    expect(f.row().reservations).toHaveLength(6);
  });
  it('requires explicit project membership even for a manager', async () => {
    const f = fixture();
    f.iam.resolveProjectActorContext.mockResolvedValue({
      actor: {},
      project: {},
      isProjectMember: false,
      isManager: true,
    });
    await expect(f.service.detail(context, meetingId)).rejects.toThrow(
      NotFoundException,
    );
    expect(f.media.participants).not.toHaveBeenCalled();
  });
  it('rejects a meeting in another organization before reading media', async () => {
    const f = fixture();
    f.replace({ organizationId: new Types.ObjectId() });
    await expect(f.service.detail(context, meetingId)).rejects.toThrow(
      NotFoundException,
    );
    expect(f.media.participants).not.toHaveBeenCalled();
  });
  it('enforces cookie CSRF for join before issuing media credentials', async () => {
    const f = fixture();
    await expect(
      f.service.join({ cookie: 'access_token=real-session' }, meetingId, {}),
    ).rejects.toThrow(ForbiddenException);
    expect(f.auth.getCurrentIdentity).not.toHaveBeenCalled();
  });
  it('does not let a browser forge an identity, role or room grant', async () => {
    const f = fixture();
    await expect(
      f.service.join(context, meetingId, {
        identity: 'javis',
        roomAdmin: true,
      }),
    ).rejects.toThrow();
    expect(f.media.token).not.toHaveBeenCalled();
  });
  it('rejects join on an ended meeting without creating a media room', async () => {
    const f = fixture();
    f.replace({ status: 'ENDED' });
    await expect(f.service.join(context, meetingId, {})).rejects.toThrow(
      ConflictException,
    );
    expect(f.media.ensureRoom).not.toHaveBeenCalled();
  });
  it('reserves a capacity slot before issuing the token', async () => {
    const f = fixture();
    const admittedAt = Date.now();
    const response = await f.service.join(context, meetingId, {});
    expect(response.participantIdentity).toBe(`user:${actorId}`);
    expect(f.row().reservations).toHaveLength(1);
    expect(f.row().reservations[0].identity).toBe(response.participantIdentity);
    expect(f.row().reservations[0].expiresAt.getTime()).toBeGreaterThanOrEqual(
      admittedAt + 90_000,
    );
    expect(f.media.token).toHaveBeenCalledWith(
      `meet-${meetingId}`,
      `user:${actorId}`,
      'Host',
    );
  });
  it('counts pending admissions rather than only connected participants', async () => {
    const f = fixture();
    f.replace({
      reservations: Array.from({ length: 6 }, () => {
        const id = new Types.ObjectId();
        return {
          identity: `user:${id.toHexString()}`,
          userId: id,
          expiresAt: new Date(Date.now() + 10_000),
        };
      }),
    });
    await expect(f.service.join(context, meetingId, {})).rejects.toThrow(
      ConflictException,
    );
    expect(f.media.token).not.toHaveBeenCalled();
  });
  it('requires the creator for host operations', async () => {
    const f = fixture();
    f.replace({ createdBy: new Types.ObjectId() });
    await expect(f.service.end(context, meetingId, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(f.service.inviteJavis(context, meetingId, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(f.service.removeJavis(context, meetingId)).rejects.toThrow(
      ForbiddenException,
    );
  });
  it('persists permanent closure before removing the media room', async () => {
    const f = fixture();
    f.media.closeRoom.mockImplementation(() => {
      expect(f.row().status).toBe('ENDED');
      return Promise.resolve();
    });
    expect((await f.service.end(context, meetingId, {})).status).toBe('ENDED');
    expect((await f.service.end(context, meetingId, {})).status).toBe('ENDED');
    expect(f.media.closeRoom).toHaveBeenCalledTimes(2);
  });
  it('does not start a second Javis when the first is already connected', async () => {
    const f = fixture();
    expect(
      (await f.service.inviteJavis(context, meetingId, {})).javis
        .brainConnected,
    ).toBe(false);
    await f.service.inviteJavis(context, meetingId, {});
    expect(f.media.startJavis).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid webhook signatures without touching a room', async () => {
    const f = fixture();
    f.media.verifyWebhook.mockRejectedValue(new Error('bad signature'));
    await expect(
      f.service.webhook(Buffer.from('{}'), 'forged'),
    ).rejects.toThrow();
    expect(f.repository.findByRoom).not.toHaveBeenCalled();
  });
  it('revalidates current membership and ejects revoked or forged participants', async () => {
    const f = fixture();
    f.participants([
      { identity: `user:${actorId}`, isAgent: false },
      { identity: 'javis', isAgent: false },
    ]);
    f.iam.isActiveMeetingMember.mockResolvedValue(false);
    await f.service.webhook(Buffer.from('{}'), 'valid');
    expect(f.media.remove).toHaveBeenCalledWith(
      `meet-${meetingId}`,
      `user:${actorId}`,
    );
    expect(f.media.remove).toHaveBeenCalledWith(`meet-${meetingId}`, 'javis');
  });
  it('a stale webhook cannot reopen an ended room', async () => {
    const f = fixture();
    f.replace({ status: 'ENDED' });
    await f.service.webhook(Buffer.from('{}'), 'valid');
    expect(f.media.closeRoom).toHaveBeenCalledWith(`meet-${meetingId}`);
    expect(f.row().status).toBe('ENDED');
  });
});
