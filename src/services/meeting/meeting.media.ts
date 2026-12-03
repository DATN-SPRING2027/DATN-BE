import {
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ParticipantInfo_Kind } from '@livekit/protocol';
import {
  AccessToken,
  RoomServiceClient,
  ServerError,
  TrackSource,
  WebhookReceiver,
  type WebhookEvent,
} from 'livekit-server-sdk';
import { MeetingConfig } from './meeting.config';
import {
  JAVIS_IDENTITY,
  MAX_HUMAN_PARTICIPANTS,
  type MediaParticipant,
} from './meeting.types';

@Injectable()
export class MeetingMedia {
  constructor(private readonly config: MeetingConfig) {}
  private async request<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException({
        code: 'MEETING_MEDIA_UNAVAILABLE',
        message: 'The media server is unavailable. Please retry.',
      });
    }
  }
  private client() {
    this.config.assertEnabled();
    return new RoomServiceClient(
      this.config.apiUrl,
      this.config.apiKey,
      this.config.apiSecret,
      { requestTimeout: 5 },
    );
  }
  async ensureRoom(
    name: string,
    maxParticipants = MAX_HUMAN_PARTICIPANTS,
  ): Promise<void> {
    // v1.13.11 excludes signed kind=agent participants from this hard standard-participant limit.
    await this.request(async () => {
      const client = this.client();
      const options = {
        name,
        maxParticipants,
        emptyTimeout: 300,
        departureTimeout: 60,
      };
      const room = await client.createRoom(options);
      if (room.maxParticipants === maxParticipants) return;
      // An old valid JWT can join after an empty roster lookup; let legacy rooms expire.
      throw new ConflictException({
        code: 'MEETING_CAPACITY_UPGRADE_PENDING',
        message:
          'The previous media room must expire before its capacity can be upgraded. Please retry later.',
      });
    });
  }
  async participants(name: string): Promise<MediaParticipant[]> {
    return this.request(async () => {
      const rooms = await this.client().listRooms([name]);
      if (rooms.length === 0) return [];
      try {
        return (await this.client().listParticipants(name)).map((p) => ({
          identity: p.identity,
          name: p.name,
          isAgent: Number(p.kind) === Number(ParticipantInfo_Kind.AGENT),
        }));
      } catch (error) {
        if (error instanceof ServerError && error.code === 'not_found')
          return [];
        throw error;
      }
    });
  }
  async closeRoom(name: string): Promise<void> {
    await this.request(async () => {
      const client = this.client();
      if ((await client.listRooms([name])).length > 0) {
        try {
          await client.deleteRoom(name);
        } catch (error) {
          if (!(error instanceof ServerError && error.code === 'not_found'))
            throw error;
        }
      }
    });
  }
  async remove(name: string, identity: string): Promise<void> {
    await this.request(async () => {
      try {
        await this.client().removeParticipant(name, identity);
      } catch (error) {
        if (!(error instanceof ServerError && error.code === 'not_found'))
          throw error;
      }
    });
  }
  async token(
    room: string,
    identity: string,
    name: string,
    agent = false,
  ): Promise<string> {
    this.config.assertEnabled();
    const token = new AccessToken(this.config.apiKey, this.config.apiSecret, {
      identity,
      name,
      ttl: 30,
    });
    if (agent) token.kind = 'agent';
    token.addGrant({
      room,
      roomJoin: true,
      roomCreate: false,
      roomAdmin: false,
      roomList: false,
      roomRecord: false,
      canSubscribe: true,
      canPublish: true,
      canPublishData: true,
      canUpdateOwnMetadata: !agent,
      ...(agent ? { canPublishSources: [TrackSource.MICROPHONE] } : {}),
    });
    return token.toJwt();
  }
  verifyWebhook(raw: string, authorization?: string): Promise<WebhookEvent> {
    this.config.assertEnabled();
    return new WebhookReceiver(
      this.config.apiKey,
      this.config.apiSecret,
    ).receive(raw, authorization);
  }
  async startJavis(
    meetingId: string,
    roomName: string,
    sessionId: string,
    hostActorId?: string,
  ): Promise<void> {
    this.config.assertWorker();
    const token = await this.token(roomName, JAVIS_IDENTITY, 'Javis', true);
    await this.worker(`/sessions/${meetingId}`, 'PUT', {
      sessionId,
      roomName,
      token,
      serverUrl: this.config.serverUrl,
      ...(hostActorId ? { hostActorId } : {}),
    });
  }
  async stopJavis(meetingId: string): Promise<void> {
    this.config.assertWorker();
    await this.worker(`/sessions/${meetingId}`, 'DELETE');
  }
  private async worker(
    path: string,
    method: string,
    body?: unknown,
  ): Promise<void> {
    try {
      const response = await fetch(new URL(path, this.config.workerUrl), {
        method,
        headers: {
          authorization: `Bearer ${this.config.workerSecret}`,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`worker status ${response.status}`);
    } catch {
      throw new ServiceUnavailableException({
        code: 'JAVIS_UNAVAILABLE',
        message: 'Javis could not connect. Please retry.',
      });
    }
  }
}
