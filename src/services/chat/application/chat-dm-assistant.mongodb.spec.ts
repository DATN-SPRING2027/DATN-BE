import {
  BadGatewayException,
  GatewayTimeoutException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types, type Connection } from 'mongoose';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SERVICE_DATABASES } from '../../../common/mongodb/database-names';
import type {
  AiEngineClient,
  AiEngineRequest,
} from '../../../integrations/ai-engine/ai-engine.port';
import { CHAT_PERSISTENCE } from '../infrastructure/persistence';
import {
  CHAT_ASSISTANT_JOBS_COLLECTION,
  CONTINUUM_AI_DISPLAY_NAME,
  CONTINUUM_AI_HANDLE,
  CONTINUUM_AI_SENDER_ID,
  createCollectionSchema,
} from '../infrastructure/mongodb/mongodb.schemas';
import {
  MongoChatRepository,
  type AssistantJobDocument,
  type MessageDocument,
} from '../infrastructure/mongodb/mongo-chat.repository';
import { MongoChatOrgMembershipChecker } from '../infrastructure/mongodb/mongo-chat-org-membership.checker';
import { cachedChatRepository } from '../infrastructure/redis/chat-cache.repository';
import type { RedisService } from '../infrastructure/redis/redis.service';
import { WebSocket } from 'ws';
import { ChatHistoryCacheInvalidator } from './chat-history-cache';
import type { ChatIamClient } from './chat-iam.client';
import { ChatRealtimeService } from './chat-realtime.service';
import { ChatApplicationService } from './chat.service';
import type { ChatActor, ChatCandidate } from './chat.repository';
import type { R2Storage } from '../infrastructure/storage/r2.storage';
import type { S3Storage } from '../infrastructure/storage/s3.storage';
import type { NotificationService } from '../../notification/notification.service';
import type {
  SagDmAssistantAnswerRequest,
  SagDmAssistantAnswerResponse,
} from './chat-dm-assistant.types';
import { DmAssistantRetrievalService } from './chat-dm-assistant-retrieval.service';
import { ChatDmAssistantWorkerService } from './chat-dm-assistant.worker';

function createInMemoryRedis() {
  const store = new Map<string, string>();
  const redis = {
    get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: jest.fn((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    increment: jest.fn((key: string) => {
      const next = Number(store.get(key) ?? 0) + 1;
      store.set(key, String(next));
      return Promise.resolve(next);
    }),
    delete: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve();
    }),
  } as unknown as RedisService;
  return { redis, store };
}

function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    BULLMQ_PREFIX: 'test-dm',
    CHAT_DM_ASSISTANT_ENABLED: true,
    CHAT_DM_ASSISTANT_WORKER_ENABLED: false,
    CHAT_DM_ASSISTANT_LEASE_MS: 60_000,
    CHAT_DM_ASSISTANT_POLL_INTERVAL_MS: 1_000,
    CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: 80,
    CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: 24_000,
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('Chat DM @continuumAI — Real MongoMemoryReplSet E2E Integration (ACL, Retrieval, Worker, Anti-Race Commit & Cache)', () => {
  jest.setTimeout(120_000);

  let replicaSet: MongoMemoryReplSet;
  let connection: Connection;
  let nativeRepo: MongoChatRepository;
  let orgChecker: MongoChatOrgMembershipChecker;
  let retrieval: DmAssistantRetrievalService;

  const org1Id = new Types.ObjectId().toHexString();
  const org2Id = new Types.ObjectId().toHexString();

  const makeActor = (name: string, organizationId = org1Id): ChatActor => ({
    id: new Types.ObjectId().toHexString(),
    organizationId,
    name,
    avatarUrl: null,
  });
  const toCandidate = (actor: ChatActor): ChatCandidate => ({
    id: actor.id,
    fullName: actor.name,
    avatarUrl: actor.avatarUrl,
  });

  const userA = makeActor('Nguyễn An', org1Id);
  const userB = makeActor('Trần Bình', org1Id);
  const userC1 = makeActor('Lê Cường (Same Org Outsider)', org1Id);
  const userC2Manager = makeActor('Phạm Quản Lý (Org Admin Outsider)', org1Id);
  const userC3OtherOrg = makeActor('Vũ Ngoài Org', org2Id);

  async function seedIamActiveUser(
    orgId: string,
    userId: string,
    role = 'MEMBER',
  ) {
    const iamDb = connection.useDb(SERVICE_DATABASES.iam, {
      useCache: true,
    }).db!;
    const orgObjId = new Types.ObjectId(orgId);
    const userObjId = new Types.ObjectId(userId);
    await iamDb.collection('users').updateOne(
      { _id: userObjId },
      {
        $set: {
          email: `${userId}@test.local`,
          fullName: `User ${userId.slice(-4)}`,
          status: 'ACTIVE',
        },
      },
      { upsert: true },
    );
    await iamDb.collection('organization_memberships').updateOne(
      { organizationId: orgObjId, userId: userObjId },
      {
        $set: {
          organizationId: orgObjId,
          userId: userObjId,
          status: 'ACTIVE',
          role,
        },
      },
      { upsert: true },
    );
  }

  beforeAll(async () => {
    replicaSet = await MongoMemoryReplSet.create({
      binary: { version: '7.0.24' },
      replSet: {
        count: 1,
        name: 'test-rs-chat-dm-assistant',
        storageEngine: 'wiredTiger',
      },
    });
    connection = mongoose.createConnection(replicaSet.getUri(), {
      dbName: CHAT_PERSISTENCE.databaseName,
      autoIndex: false,
      serverSelectionTimeoutMS: 10_000,
    });
    await connection.asPromise();

    // Load exact migration validators so every write is proven against live MongoDB $jsonSchema!
    const migrationPlanUrl = pathToFileURL(
      join(
        __dirname,
        '../../../../scripts/migrations/20261128-chat-dm-assistant-schema.plan.mjs',
      ),
    ).href;
    const rawValidators = execFileSync(
      process.execPath,
      [
        '-e',
        `import(${JSON.stringify(migrationPlanUrl)}).then((m) => process.stdout.write(JSON.stringify({ CHAT_CONVERSATION_MESSAGES_VALIDATOR: m.CHAT_CONVERSATION_MESSAGES_VALIDATOR, CHAT_ASSISTANT_JOBS_VALIDATOR: m.CHAT_ASSISTANT_JOBS_VALIDATOR })));`,
      ],
      { encoding: 'utf8' },
    );
    const migrationPlan = JSON.parse(rawValidators) as {
      CHAT_CONVERSATION_MESSAGES_VALIDATOR: Record<string, unknown>;
      CHAT_ASSISTANT_JOBS_VALIDATOR: Record<string, unknown>;
    };

    for (const def of CHAT_PERSISTENCE.collections) {
      if (def.name === 'chat_conversation_messages') {
        await connection.createCollection(def.name, {
          validator: migrationPlan.CHAT_CONVERSATION_MESSAGES_VALIDATOR,
          validationLevel: 'moderate',
          validationAction: 'error',
        });
      } else if (def.name === CHAT_ASSISTANT_JOBS_COLLECTION) {
        await connection.createCollection(def.name, {
          validator: migrationPlan.CHAT_ASSISTANT_JOBS_VALIDATOR,
          validationLevel: 'strict',
          validationAction: 'error',
        });
      } else {
        await connection.createCollection(def.name);
      }

      const model = connection.model(
        `${CHAT_PERSISTENCE.databaseName}_${def.name}`,
        createCollectionSchema(def),
        def.name,
      );
      await model.syncIndexes();
    }

    orgChecker = new MongoChatOrgMembershipChecker(connection);
    nativeRepo = new MongoChatRepository(connection, orgChecker);
    retrieval = new DmAssistantRetrievalService(connection);

    await Promise.all([
      seedIamActiveUser(org1Id, userA.id, 'MEMBER'),
      seedIamActiveUser(org1Id, userB.id, 'MEMBER'),
      seedIamActiveUser(org1Id, userC1.id, 'MEMBER'),
      seedIamActiveUser(org1Id, userC2Manager.id, 'ADMIN'),
      seedIamActiveUser(org2Id, userC3OtherOrg.id, 'MEMBER'),
    ]);
  });

  afterAll(async () => {
    await connection?.close();
    await replicaSet?.stop();
  });

  function createWorker(
    aiHandler: (
      request: AiEngineRequest,
    ) => Promise<{ status: number; body: SagDmAssistantAnswerResponse }>,
  ) {
    const { redis, store } = createInMemoryRedis();
    const config = makeConfig();
    const historyCache = new ChatHistoryCacheInvalidator(redis, config);
    const publishConversationEvent = jest.fn().mockResolvedValue(undefined);
    const realtime = {
      publishConversationEvent,
    } as unknown as ChatRealtimeService;
    const aiEngine: AiEngineClient = {
      request: jest.fn((req: AiEngineRequest) =>
        aiHandler(req),
      ) as unknown as AiEngineClient['request'],
      requestStream: jest.fn(),
    };
    const worker = new ChatDmAssistantWorkerService(
      config,
      retrieval,
      aiEngine,
      orgChecker,
      historyCache,
      realtime,
      connection,
    );
    worker.setRetryDelayOverrideMs(0);
    return {
      worker,
      redis,
      store,
      historyCache,
      publishConversationEvent,
      aiEngine,
    };
  }

  async function createFreshDirectDm(
    actor1 = userA,
    actor2 = userB,
  ): Promise<string> {
    const uniqueOrg = actor1.organizationId;
    const conv = await connection
      .db!.collection('chat_conversations')
      .insertOne({
        organizationId: new Types.ObjectId(uniqueOrg),
        type: 'DIRECT',
        directKey: `${uniqueOrg}:${randomUUID()}`,
        title: null,
        createdBy: actor1.id,
        lastMessageAt: null,
        lastMessageId: null,
        lastMessagePreview: '',
        lastMessageSenderId: null,
        membershipVersion: 0,
        contextRevision: 0,
        status: 'ACTIVE',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    const now = new Date();
    await connection.db!.collection('chat_members').insertMany([
      {
        organizationId: new Types.ObjectId(uniqueOrg),
        conversationId: conv.insertedId,
        userId: actor1.id,
        displayName: actor1.name,
        searchLabel: actor2.name,
        avatarUrl: null,
        role: 'OWNER',
        status: 'ACTIVE',
        notificationMode: 'ALL',
        draft: '',
        draftMentionUserIds: [],
        draftAssistantMention: false,
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        organizationId: new Types.ObjectId(uniqueOrg),
        conversationId: conv.insertedId,
        userId: actor2.id,
        displayName: actor2.name,
        searchLabel: actor1.name,
        avatarUrl: null,
        role: 'MEMBER',
        status: 'ACTIVE',
        notificationMode: 'ALL',
        draft: '',
        draftMentionUserIds: [],
        draftAssistantMention: false,
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    return conv.insertedId.toHexString();
  }

  it('enforces ACL deny matrix (C1, Manager ADMIN C2, cross-org C3) on DIRECT and ROOM, allows active ROOM @continuumAI, enforces block 409 on DIRECT, atomic trigger+job, and clientMessageId replay', async () => {
    const dmId = await createFreshDirectDm();
    const roomId = await nativeRepo.createRoom(
      userA,
      'Engineering Room',
      [toCandidate(userB), toCandidate(userC1)],
      randomUUID(),
    );

    // 1. Active ROOM member calling @continuumAI succeeds atomically and creates 1 PENDING job
    const roomClientMsgId = randomUUID();
    const roomSent = await nativeRepo.sendMessage(
      userA,
      roomId,
      roomClientMsgId,
      '@continuumAI Tóm tắt phòng này?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'Tóm tắt phòng này?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );
    expect(roomSent.message.authorType).toBe('USER');
    expect(roomSent.message.assistantState?.status).toBe('PENDING');
    expect(roomSent.assistantStatusEvent?.status).toBe('PENDING');
    expect(roomSent.recipientIds.sort()).toEqual(
      [userA.id, userB.id, userC1.id].sort(),
    );

    // 1b. Non-members of ROOM (Org Manager C2, Cross-Org C3) still receive 404 CHAT_CONVERSATION_NOT_FOUND
    for (const outsider of [userC2Manager, userC3OtherOrg]) {
      await expect(
        nativeRepo.sendMessage(
          outsider,
          roomId,
          randomUUID(),
          '@continuumAI Leak room?',
          [],
          undefined,
          [],
          {
            handle: CONTINUUM_AI_HANDLE,
            query: 'Leak room?',
            timezone: 'Asia/Ho_Chi_Minh',
          },
        ),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'CHAT_CONVERSATION_NOT_FOUND' },
      });
    }

    // 2. Non-members (C1, Org Manager C2, Cross-Org C3) all receive 404 CHAT_CONVERSATION_NOT_FOUND on DIRECT
    for (const outsider of [userC1, userC2Manager, userC3OtherOrg]) {
      await expect(
        nativeRepo.sendMessage(
          outsider,
          dmId,
          randomUUID(),
          '@continuumAI Leak?',
          [],
          undefined,
          [],
          {
            handle: CONTINUUM_AI_HANDLE,
            query: 'Leak?',
            timezone: 'Asia/Ho_Chi_Minh',
          },
        ),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'CHAT_CONVERSATION_NOT_FOUND' },
      });
      await expect(
        nativeRepo.listMessages(outsider, dmId, 20),
      ).rejects.toMatchObject({ status: 404 });
    }

    // 3. Blocked DM -> 409 CHAT_DIRECT_UNAVAILABLE
    await nativeRepo.setBlock(userB, userA.id, true);
    await expect(
      nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI blocked?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'blocked?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHAT_DIRECT_UNAVAILABLE' },
    });
    await nativeRepo.setBlock(userB, userA.id, false);

    // 4. Atomic trigger message + job creation and exact idempotent replay
    const clientMsgId = randomUUID();
    const sent = await nativeRepo.sendMessage(
      userA,
      dmId,
      clientMsgId,
      '@continuumAI Hôm qua chốt gì?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'Hôm qua chốt gì?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );
    expect(sent.message.authorType).toBe('USER');
    expect(sent.message.assistantState?.status).toBe('PENDING');
    expect(sent.assistantStatusEvent?.status).toBe('PENDING');
    expect(sent.recipientIds.sort()).toEqual([userA.id, userB.id].sort());

    const replay = await nativeRepo.sendMessage(
      userA,
      dmId,
      clientMsgId,
      '@continuumAI Hôm qua chốt gì?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'Hôm qua chốt gì?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );
    expect(replay.message.id).toBe(sent.message.id);
    expect(replay.assistantStatusEvent).toBeUndefined();

    const jobsCount = await connection
      .db!.collection(CHAT_ASSISTANT_JOBS_COLLECTION)
      .countDocuments({
        triggerMessageId: new Types.ObjectId(sent.message.id),
      });
    expect(jobsCount).toBe(1);

    // 5. Conflicting replay (different query OR omitted assistantMention) -> 409 CHAT_IDEMPOTENCY_CONFLICT
    await expect(
      nativeRepo.sendMessage(
        userA,
        dmId,
        clientMsgId,
        '@continuumAI Hôm qua chốt gì?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'Different query',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHAT_IDEMPOTENCY_CONFLICT' },
    });
    await expect(
      nativeRepo.sendMessage(
        userA,
        dmId,
        clientMsgId,
        '@continuumAI Hôm qua chốt gì?',
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CHAT_IDEMPOTENCY_CONFLICT' },
    });

    // Clean up pending job so it doesn't interfere with later worker tests
    await connection.db!.collection(CHAT_ASSISTANT_JOBS_COLLECTION).deleteMany({
      conversationId: new Types.ObjectId(dmId),
    });
  });

  it('retrieves time-window (yesterday), unaccented Vietnamese + PAY-123 + ±2 correction neighbors, excludes other convs/AI/deleted, and publishes grounded reply', async () => {
    const dmId = await createFreshDirectDm();
    const otherDmId = await createFreshDirectDm(userA, userC1);
    const messagesColl = connection.db!.collection(
      'chat_conversation_messages',
    );

    // Anchor: 2026-11-28T09:00:00Z (16:00 Asia/Ho_Chi_Minh)
    // Yesterday in Asia/Ho_Chi_Minh: 2026-11-26T17:00:00Z .. 2026-11-27T16:59:59.999Z
    const oldDecisionId = new Types.ObjectId();
    const payInitialId = new Types.ObjectId();
    const payAckId = new Types.ObjectId();
    const payCorrectionId = new Types.ObjectId();
    const yesterdayDecisionId = new Types.ObjectId();
    const deletedMsgId = new Types.ObjectId();
    const priorAiId = new Types.ObjectId();
    const leakOtherDmId = new Types.ObjectId();

    // Insert 55 older filler messages so oldDecisionId is strictly off-page (> 50 msgs back)
    const baseTime = new Date('2026-11-10T03:00:00.000Z').getTime();
    const fillerDocs = Array.from({ length: 55 }, (_, i) => ({
      _id: new Types.ObjectId(),
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      senderId: i % 2 === 0 ? userA.id : userB.id,
      senderName: i % 2 === 0 ? userA.name : userB.name,
      senderAvatarUrl: null,
      clientMessageId: randomUUID(),
      content: `Tin trao đổi chung số ${i + 1} về tiến độ sprint.`,
      mentionUserIds: [],
      links: [],
      isPinned: false,
      editedAt: null,
      deletedAt: null,
      reactions: [],
      replyToMessageId: null,
      attachments: [],
      contentVersion: 0,
      createdAt: new Date(baseTime + (i + 1) * 60_000),
      updatedAt: new Date(baseTime + (i + 1) * 60_000),
    }));

    await messagesColl.insertMany([
      {
        _id: oldDecisionId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: userA.id,
        senderName: userA.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'Quyết định kiến trúc ARCH-01: dùng MongoDB per-service.',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        createdAt: new Date(baseTime),
        updatedAt: new Date(baseTime),
      },
      ...fillerDocs,
      // PAY-123 sequence: initial -> short ack -> correction (correction does NOT repeat PAY-123!)
      {
        _id: payInitialId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: userA.id,
        senderName: userA.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'Deadline của PAY-123 tạm đặt thứ Tư 26/11 nhé.',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        createdAt: new Date('2026-11-25T04:00:00.000Z'),
        updatedAt: new Date('2026-11-25T04:00:00.000Z'),
      },
      {
        _id: payAckId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: userB.id,
        senderName: userB.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'ok chốt nhé',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        createdAt: new Date('2026-11-25T04:01:00.000Z'),
        updatedAt: new Date('2026-11-25T04:01:00.000Z'),
      },
      {
        _id: payCorrectionId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: userA.id,
        senderName: userA.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'Đính chính: dời sang thứ Sáu 29/11 lúc 17:00 nhé.',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        createdAt: new Date('2026-11-25T04:02:00.000Z'),
        updatedAt: new Date('2026-11-25T04:02:00.000Z'),
      },
      // Yesterday message (2026-11-27 15:15 Asia/Ho_Chi_Minh = 2026-11-27T08:15:00Z)
      {
        _id: yesterdayDecisionId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: userB.id,
        senderName: userB.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'Chốt triển khai module thanh toán vào sáng thứ Hai.',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        createdAt: new Date('2026-11-27T08:15:00.000Z'),
        updatedAt: new Date('2026-11-27T08:15:00.000Z'),
      },
      // Deleted message yesterday (MUST be excluded!)
      {
        _id: deletedMsgId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: userA.id,
        senderName: userA.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'SECRET-DELETED-PAY-123',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: new Date('2026-11-27T08:20:00.000Z'),
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 1,
        createdAt: new Date('2026-11-27T08:18:00.000Z'),
        updatedAt: new Date('2026-11-27T08:20:00.000Z'),
      },
      // Prior AI reply yesterday (MUST be excluded from AI retrieval!)
      {
        _id: priorAiId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: CONTINUUM_AI_SENDER_ID,
        senderName: CONTINUUM_AI_DISPLAY_NAME,
        senderAvatarUrl: null,
        clientMessageId: `assistant:${new Types.ObjectId().toHexString()}`,
        content: 'PRIOR-AI-PAY-123 should never be re-retrieved',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        authorType: 'ASSISTANT',
        triggerMessageId: new Types.ObjectId(),
        assistantStatus: 'INSUFFICIENT_EVIDENCE',
        assistantFailureCode: null,
        sourceReferences: [],
        createdAt: new Date('2026-11-27T09:00:00.000Z'),
        updatedAt: new Date('2026-11-27T09:00:00.000Z'),
      },
      // Canary message in ANOTHER DM (A–C1) containing PAY-123 & yesterday timestamp (MUST NEVER LEAK!)
      {
        _id: leakOtherDmId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(otherDmId),
        senderId: userC1.id,
        senderName: userC1.name,
        senderAvatarUrl: null,
        clientMessageId: randomUUID(),
        content: 'CANARY-LEAK-C1 PAY-123 bí mật của C',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: null,
        attachments: [],
        contentVersion: 0,
        createdAt: new Date('2026-11-27T08:30:00.000Z'),
        updatedAt: new Date('2026-11-27T08:30:00.000Z'),
      },
    ]);

    const triggerNow = new Date('2026-11-28T09:00:00.000Z');
    const dummyTriggerId = new Types.ObjectId();

    // A. Unaccented Vietnamese keyword + code query -> retrieves PAY-123 + ±2 correction neighbors, ZERO leaks!
    const kwResult = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Deadline cua PAY-123 la khi nao?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(kwResult.queryMode).toBe('KEYWORD');
    const kwIds = kwResult.messages.map((m) => String(m.messageId));
    expect(kwIds).toContain(String(payInitialId));
    expect(kwIds).toContain(String(payAckId));
    expect(kwIds).toContain(String(payCorrectionId));
    expect(kwIds).not.toContain(String(deletedMsgId));
    expect(kwIds).not.toContain(String(priorAiId));
    expect(kwIds).not.toContain(String(leakOtherDmId));

    // B. Time-window query (unaccented "hom qua") -> retrieves ONLY yesterday's eligible human message
    const twResult = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'hom qua hai nguoi chot nhung gi?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(twResult.queryMode).toBe('TIME_WINDOW');
    expect(twResult.messages.map((m) => String(m.messageId))).toEqual([
      String(yesterdayDecisionId),
    ]);

    // C. Off-page old message (> 50 msgs back) retrieved & jumpable via messagesAround for A/B, 404 for C1/C2/C3!
    const archResult = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Quyet dinh kien truc ARCH-01 la gi?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(archResult.messages.map((m) => String(m.messageId))).toContain(
      String(oldDecisionId),
    );
    const aroundA = await nativeRepo.messagesAround(
      userA,
      dmId,
      String(oldDecisionId),
      5,
    );
    expect(aroundA.data.some((m) => m.id === String(oldDecisionId))).toBe(true);
    await expect(
      nativeRepo.messagesAround(userC2Manager, dmId, String(oldDecisionId), 5),
    ).rejects.toMatchObject({ status: 404 });

    // D. Unrelated topic -> empty context (0 matches)
    const emptyResult = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Mật khẩu server staging là gì?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(emptyResult.messages).toHaveLength(0);
  });

  it('prevents duplicate AI replies under 2-worker concurrency and crash-recovery E11000, and verifies post-publish EDITED/DELETED source enrichment & Redis cache invalidation', async () => {
    const dmId = await createFreshDirectDm();
    const { redis } = createInMemoryRedis();
    const cachedRepo = cachedChatRepository(nativeRepo, redis, 'test-dm');

    // Draft round-trip with assistantMention through cachedChatRepository
    await cachedRepo.saveDraft(userA, dmId, '@continuumAI PAY-123', [], true);
    expect((await cachedRepo.getDraft(userA, dmId)).assistantMention).toBe(
      true,
    );

    // Seed two source messages
    const src1 = await cachedRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      'Deadline của PAY-500 là thứ Sáu 29/11.',
    );
    const src2 = await cachedRepo.sendMessage(
      userB,
      dmId,
      randomUUID(),
      'Xác nhận PAY-500 hoàn thành trước 17:00 nhé.',
    );

    const trigger = await cachedRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      '@continuumAI Deadline PAY-500 là khi nào?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'Deadline PAY-500 là khi nào?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );

    const sagHandler = (req: AiEngineRequest) => {
      const body = req.body as SagDmAssistantAnswerRequest;
      expect(body.messages.length).toBeGreaterThanOrEqual(2);
      return Promise.resolve({
        status: 200,
        body: {
          status: 'ANSWERED' as const,
          answerText: 'Deadline PAY-500 là 17:00 thứ Sáu 29/11 [M1][M2].',
          citedRefIds: ['M1', 'M2'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 200,
            cachedTokens: 0,
            outputTokens: 40,
            totalTokens: 240,
            calls: 1,
          },
        },
      });
    };

    const w1 = createWorker(sagHandler);
    const w2 = createWorker(sagHandler);

    // 2 workers racing concurrently on the exact same pending job!
    const [r1, r2] = await Promise.all([
      w1.worker.processJobById(
        trigger.message.assistantState!.jobId,
        'worker-1',
      ),
      w2.worker.processJobById(
        trigger.message.assistantState!.jobId,
        'worker-2',
      ),
    ]);
    const outcomes = [r1.outcome, r2.outcome].sort();
    expect(outcomes).toEqual(['COMPLETED', 'IDLE']);

    const aiReplyId = (r1.responseMessageId ?? r2.responseMessageId)!;
    expect(aiReplyId).toBeTruthy();

    const aiCount = await connection
      .db!.collection('chat_conversation_messages')
      .countDocuments({
        conversationId: new Types.ObjectId(dmId),
        authorType: 'ASSISTANT',
        triggerMessageId: new Types.ObjectId(trigger.message.id),
      });
    expect(aiCount).toBe(1);

    // Verify WS message.created + assistant.status emitted ONLY to active members [A, B]
    const winner = r1.outcome === 'COMPLETED' ? w1 : w2;
    const rawCalls = winner.publishConversationEvent.mock.calls as [
      string,
      string,
      string,
      string[],
      unknown,
    ][];
    const emittedEvents = rawCalls.map((call) => ({
      event: call[0],
      recipients: [...call[3]].sort(),
    }));
    expect(emittedEvents).toContainEqual({
      event: 'message.created',
      recipients: [userA.id, userB.id].sort(),
    });
    expect(emittedEvents).toContainEqual({
      event: 'assistant.status',
      recipients: [userA.id, userB.id].sort(),
    });

    // Verify AI immutability (403) and forward block (422), while reactions & pin succeed
    await expect(
      cachedRepo.editMessage(userA, dmId, aiReplyId, 'Tampered'),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'CHAT_ASSISTANT_MESSAGE_IMMUTABLE' },
    });
    await expect(
      cachedRepo.deleteMessage(userB, dmId, aiReplyId),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'CHAT_ASSISTANT_MESSAGE_IMMUTABLE' },
    });
    const otherDm = await createFreshDirectDm(userA, userC1);
    await expect(
      cachedRepo.forwardMessage(userA, otherDm, dmId, aiReplyId, randomUUID()),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'CHAT_ASSISTANT_FORWARD_FORBIDDEN' },
    });
    const reacted = await cachedRepo.setReaction(
      userB,
      dmId,
      aiReplyId,
      '👍',
      true,
    );
    expect(reacted.message.reactions[0]).toMatchObject({
      emoji: '👍',
      count: 1,
      reactedByMe: true,
    });
    await expect(
      cachedRepo.pinMessage(userA, dmId, aiReplyId, true),
    ).resolves.toBeUndefined();

    // Prime Redis cache with ACTIVE source status
    const pageActive = await cachedRepo.listMessages(userB, dmId, 20);
    const aiActive = pageActive.data.find((m) => m.id === aiReplyId)!;
    expect(aiActive.authorType).toBe('ASSISTANT');
    expect(aiActive.assistantStatus).toBe('COMPLETED');
    expect(aiActive.assistantMeta?.sourceState).toBe('FRESH');
    expect(aiActive.sourceReferences?.map((r) => r.status)).toEqual([
      'ACTIVE',
      'ACTIVE',
    ]);

    // Edit src1 -> cachedRepo MUST immediately return EDITED (no stale ACTIVE from Redis cache!)
    await cachedRepo.editMessage(
      userA,
      dmId,
      src1.message.id,
      'Deadline PAY-500 dời sang 02/12.',
    );
    const pageEdited = await cachedRepo.listMessages(userB, dmId, 20);
    const aiEdited = pageEdited.data.find((m) => m.id === aiReplyId)!;
    expect(aiEdited.content).toBe(aiActive.content); // Posted answer stays intact
    expect(aiEdited.sourceReferences?.[0].status).toBe('EDITED');
    expect(aiEdited.sourceReferences?.[1].status).toBe('ACTIVE');
    expect(aiEdited.assistantMeta?.sourceState).toBe('HAS_EDITED');

    // Delete src2 -> cachedRepo MUST immediately return DELETED with quoteSnippet === '' and HAS_EDITED_AND_DELETED!
    const convBeforeDelete = await connection
      .db!.collection('chat_conversations')
      .findOne({ _id: new Types.ObjectId(dmId) });
    const revBeforeDelete = Number(convBeforeDelete?.contextRevision ?? 0);

    await cachedRepo.deleteMessage(userB, dmId, src2.message.id);

    const convAfterFirstDelete = await connection
      .db!.collection('chat_conversations')
      .findOne({ _id: new Types.ObjectId(dmId) });
    expect(convAfterFirstDelete?.contextRevision).toBe(revBeforeDelete + 1);

    // Idempotent repeat delete MUST NOT bump contextRevision or contentVersion!
    await cachedRepo.deleteMessage(userB, dmId, src2.message.id);
    const convAfterRepeatDelete = await connection
      .db!.collection('chat_conversations')
      .findOne({ _id: new Types.ObjectId(dmId) });
    expect(convAfterRepeatDelete?.contextRevision).toBe(revBeforeDelete + 1);
    const src2Doc = await connection
      .db!.collection('chat_conversation_messages')
      .findOne({ _id: new Types.ObjectId(src2.message.id) });
    expect(src2Doc?.contentVersion).toBe(1);

    const pageDeleted = await cachedRepo.listMessages(userA, dmId, 20);
    const aiDeleted = pageDeleted.data.find((m) => m.id === aiReplyId)!;
    expect(aiDeleted.sourceReferences?.[0].status).toBe('EDITED');
    expect(aiDeleted.sourceReferences?.[1].status).toBe('DELETED');
    expect(aiDeleted.sourceReferences?.[1].quoteSnippet).toBe('');
    expect(aiDeleted.assistantMeta?.sourceState).toBe('HAS_EDITED_AND_DELETED');

    // Crash-recovery & unique partial index E11000 enforcement:
    // 1. Direct duplicate insert for same (conversationId, triggerMessageId) MUST fail with MongoDB E11000
    await expect(
      connection.db!.collection('chat_conversation_messages').insertOne({
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: CONTINUUM_AI_SENDER_ID,
        senderName: CONTINUUM_AI_DISPLAY_NAME,
        senderAvatarUrl: null,
        clientMessageId: `assistant-dup:${randomUUID()}`,
        content: 'Duplicate attempt',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: new Types.ObjectId(trigger.message.id),
        attachments: [],
        contentVersion: 0,
        authorType: 'ASSISTANT',
        triggerMessageId: new Types.ObjectId(trigger.message.id),
        assistantStatus: 'COMPLETED',
        assistantFailureCode: null,
        sourceReferences: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 11000 });

    // 2. Crash-recovery reconciliation when job resets to PENDING while AI reply already exists
    await connection.db!.collection(CHAT_ASSISTANT_JOBS_COLLECTION).updateOne(
      { _id: new Types.ObjectId(trigger.message.assistantState!.jobId) },
      {
        $set: {
          status: 'PENDING',
          attempts: 0,
          lockedBy: null,
          lockedUntil: null,
          responseMessageId: null,
          completedAt: null,
        },
      },
    );
    const wRecovery = createWorker(() =>
      Promise.resolve({
        status: 200,
        body: {
          status: 'ANSWERED',
          answerText: 'Recovered answer [M1].',
          citedRefIds: ['M1'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 100,
            cachedTokens: 0,
            outputTokens: 20,
            totalTokens: 120,
            calls: 1,
          },
        },
      }),
    );
    const recovered = await wRecovery.worker.processJobById(
      trigger.message.assistantState!.jobId,
      'worker-recovery',
    );
    expect(recovered.outcome).toBe('COMPLETED');
    expect(recovered.responseMessageId).toBe(aiReplyId);
    expect(
      await connection
        .db!.collection('chat_conversation_messages')
        .countDocuments({
          conversationId: new Types.ObjectId(dmId),
          authorType: 'ASSISTANT',
          triggerMessageId: new Types.ObjectId(trigger.message.id),
        }),
    ).toBe(1);
  });

  it('handles mid-flight trigger edit/delete, source edit/delete, unrelated edit fence retry, and IAM org revocation cleanly', async () => {
    // 1. Mid-flight trigger delete -> CANCELLED / TRIGGER_DELETED
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        'PAY-701 chốt thứ Hai.',
      );
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-701 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-701 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker(async () => {
        await nativeRepo.deleteMessage(userA, dmId, trigger.message.id);
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-701 thứ Hai [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res).toMatchObject({
        outcome: 'CANCELLED',
        failureCode: 'TRIGGER_DELETED',
        responseMessageId: null,
      });
      expect(
        await connection
          .db!.collection('chat_conversation_messages')
          .countDocuments({
            conversationId: new Types.ObjectId(dmId),
            authorType: 'ASSISTANT',
          }),
      ).toBe(0);
    }

    // 2. Mid-flight trigger edit -> CANCELLED / SOURCE_CHANGED
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        'PAY-702 chốt thứ Ba.',
      );
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-702 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-702 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker(async () => {
        await nativeRepo.editMessage(
          userA,
          dmId,
          trigger.message.id,
          '@continuumAI Câu hỏi đã sửa',
        );
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-702 thứ Ba [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res).toMatchObject({
        outcome: 'CANCELLED',
        failureCode: 'SOURCE_CHANGED',
        responseMessageId: null,
      });
    }

    // 3. Mid-flight source edit -> CANCELLED / SOURCE_CHANGED
    {
      const dmId = await createFreshDirectDm();
      const src = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        'PAY-703 chốt thứ Tư.',
      );
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-703 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-703 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker(async () => {
        await nativeRepo.editMessage(
          userA,
          dmId,
          src.message.id,
          'PAY-703 đổi sang thứ Năm.',
        );
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-703 thứ Tư [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res).toMatchObject({
        outcome: 'CANCELLED',
        failureCode: 'SOURCE_CHANGED',
        responseMessageId: null,
      });
    }

    // 4. Mid-flight UNRELATED message edit bumps contextRevision -> fence retries & PUBLISHES cleanly!
    {
      const dmId = await createFreshDirectDm();
      const unrelated = await nativeRepo.sendMessage(
        userB,
        dmId,
        randomUUID(),
        'Trưa nay ăn bún bò nhé.',
      );
      // Insert 4 spacer messages so unrelated is outside ±2 neighbors of PAY-704
      for (let i = 0; i < 4; i += 1) {
        await nativeRepo.sendMessage(userA, dmId, randomUUID(), `Tin đệm ${i}`);
      }
      await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        'PAY-704 chốt 10:00 thứ Sáu.',
      );
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-704 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-704 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker(async (req) => {
        const body = req.body as SagDmAssistantAnswerRequest;
        const payRef = body.messages.find((m) => m.text.includes('PAY-704'))!;
        // Edit unrelated message outside sentMessages while SAG is running!
        await nativeRepo.editMessage(
          userB,
          dmId,
          unrelated.message.id,
          'Trưa nay ăn phở nhé.',
        );
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: `PAY-704 chốt 10:00 thứ Sáu [${payRef.refId}].`,
            citedRefIds: [payRef.refId],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res.outcome).toBe('COMPLETED');
      expect(res.responseMessageId).toBeTruthy();
    }

    // 5. Mid-flight IAM organization revocation (real MongoChatOrgMembershipChecker against continuum_iam!) -> CANCELLED / ACCESS_REVOKED
    {
      const tempUser = makeActor('Revoked Mid-Flight', org1Id);
      await seedIamActiveUser(org1Id, tempUser.id);
      const dmId = await createFreshDirectDm(tempUser, userB);
      await nativeRepo.sendMessage(
        userB,
        dmId,
        randomUUID(),
        'PAY-705 chốt thứ Hai.',
      );
      const trigger = await nativeRepo.sendMessage(
        tempUser,
        dmId,
        randomUUID(),
        '@continuumAI PAY-705 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-705 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker, publishConversationEvent } = createWorker(async () => {
        // Revoke org membership in continuum_iam mid-flight!
        const iamDb = connection.useDb(SERVICE_DATABASES.iam, {
          useCache: true,
        }).db!;
        await iamDb.collection('organization_memberships').updateOne(
          {
            organizationId: new Types.ObjectId(org1Id),
            userId: new Types.ObjectId(tempUser.id),
          },
          { $set: { status: 'REMOVED' } },
        );
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'Should never publish [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res).toMatchObject({
        outcome: 'CANCELLED',
        failureCode: 'ACCESS_REVOKED',
        responseMessageId: null,
      });
      const revokedStatusCalls = (
        publishConversationEvent.mock.calls as [
          string,
          string,
          string,
          string[],
          { status?: string; failureCode?: string },
        ][]
      ).filter(
        (call) =>
          call[0] === 'assistant.status' &&
          call[4]?.status === 'CANCELLED' &&
          call[4]?.failureCode === 'ACCESS_REVOKED',
      );
      expect(revokedStatusCalls).toHaveLength(1);
      // Revoked org member MUST NOT receive assistant.status frames!
      expect(revokedStatusCalls[0][3]).toEqual([userB.id]);
      expect(revokedStatusCalls[0][3]).not.toContain(tempUser.id);
      const jobDoc = (await connection
        .db!.collection(CHAT_ASSISTANT_JOBS_COLLECTION)
        .findOne({
          _id: new Types.ObjectId(trigger.message.assistantState!.jobId),
        })) as AssistantJobDocument | null;
      expect(jobDoc?.status).toBe('CANCELLED');
      expect(jobDoc?.attempts).toBe(1); // Never retried!
    }

    // 6. Mid-flight source deleted -> CANCELLED / SOURCE_CHANGED
    {
      const dmId = await createFreshDirectDm();
      const src = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        'PAY-706 chốt thứ Sáu.',
      );
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-706 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-706 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker(async () => {
        await nativeRepo.deleteMessage(userA, dmId, src.message.id);
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-706 thứ Sáu [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      expect(
        await worker.processJobById(trigger.message.assistantState!.jobId),
      ).toMatchObject({
        outcome: 'CANCELLED',
        failureCode: 'SOURCE_CHANGED',
        responseMessageId: null,
      });
    }

    // 7. Mid-flight block -> CANCELLED / ACCESS_REVOKED
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(
        userB,
        dmId,
        randomUUID(),
        'PAY-707 chốt 09:00.',
      );
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-707 khi nào?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-707 khi nào?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker(async () => {
        await nativeRepo.setBlock(userB, userA.id, true);
        return {
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-707 09:00 [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        };
      });
      try {
        expect(
          await worker.processJobById(trigger.message.assistantState!.jobId),
        ).toMatchObject({
          outcome: 'CANCELLED',
          failureCode: 'ACCESS_REVOKED',
          responseMessageId: null,
        });
      } finally {
        await nativeRepo.setBlock(userB, userA.id, false);
      }
    }

    // 8. INSUFFICIENT_EVIDENCE end-to-end saved cleanly & visible to both A and B
    {
      const dmId = await createFreshDirectDm();
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI Mật khẩu server staging là gì?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'Mật khẩu server staging là gì?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );
      const { worker } = createWorker((req) => {
        const body = req.body as SagDmAssistantAnswerRequest;
        expect(body.messages).toEqual([]);
        return Promise.resolve({
          status: 200,
          body: {
            status: 'INSUFFICIENT_EVIDENCE',
            answerText:
              'Chưa tìm thấy tin nhắn phù hợp trong cuộc trò chuyện này để trả lời câu hỏi của bạn.',
            citedRefIds: [],
            coverageNote: null,
            model: null,
            usage: {
              inputTokens: 0,
              cachedTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              calls: 0,
            },
          },
        });
      });
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res.outcome).toBe('INSUFFICIENT_EVIDENCE');
      expect(res.responseMessageId).toBeTruthy();

      const pageB = await nativeRepo.listMessages(userB, dmId, 10);
      const insufficientMsg = pageB.data.find(
        (m) => m.id === res.responseMessageId,
      );
      expect(insufficientMsg).toMatchObject({
        authorType: 'ASSISTANT',
        assistantStatus: 'INSUFFICIENT_EVIDENCE',
        sourceReferences: [],
        assistantMeta: expect.objectContaining({
          sourceState: 'FRESH',
        }) as unknown,
      });
    }
  });

  it('retries transient TIMEOUT/503/fabricated-refId up to maxAttempts and fails immediately on non-retryable AUTH_FAILED', async () => {
    // 1. Timeout retries (maxAttempts=2) -> RETRY_SCHEDULED then FAILED/TIMEOUT
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(userA, dmId, randomUUID(), 'PAY-801 test.');
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-801?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-801?',
          timezone: 'Asia/Ho_Chi_Minh',
          maxAttempts: 2,
        },
      );
      const { worker } = createWorker(() =>
        Promise.reject(
          new GatewayTimeoutException({
            code: 'AI_ENGINE_TIMEOUT',
            message: 'Timed out',
          }),
        ),
      );
      const jobId = trigger.message.assistantState!.jobId;
      expect((await worker.processJobById(jobId)).outcome).toBe(
        'RETRY_SCHEDULED',
      );
      expect(await worker.processJobById(jobId)).toMatchObject({
        outcome: 'FAILED',
        failureCode: 'TIMEOUT',
      });
    }

    // 2. Fabricated unknown refId ('M999') -> rejected -> FAILED / INVALID_MODEL_OUTPUT, 0 AI messages
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(userA, dmId, randomUUID(), 'PAY-802 test.');
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-802?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-802?',
          timezone: 'Asia/Ho_Chi_Minh',
          maxAttempts: 1,
        },
      );
      const { worker } = createWorker(() =>
        Promise.resolve({
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'Fabricated citation [M999].',
            citedRefIds: ['M999'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        }),
      );
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res).toMatchObject({
        outcome: 'FAILED',
        failureCode: 'INVALID_MODEL_OUTPUT',
      });
      const storedCount = await connection
        .db!.collection('chat_conversation_messages')
        .countDocuments({
          conversationId: new Types.ObjectId(dmId),
          authorType: 'ASSISTANT',
        });
      expect(storedCount).toBe(0);
    }

    // 3. Upstream 503 -> retryable SERVICE_UNAVAILABLE; 403 AUTH_FAILED -> non-retryable immediate FAILED/SERVICE_UNAVAILABLE
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(userA, dmId, randomUUID(), 'PAY-803 test.');
      const t503 = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-803 503?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-803 503?',
          timezone: 'Asia/Ho_Chi_Minh',
          maxAttempts: 2,
        },
      );
      const w503 = createWorker(() =>
        Promise.reject(
          new ServiceUnavailableException({
            code: 'AI_ENGINE_UNAVAILABLE',
            message: 'LLM unavailable',
          }),
        ),
      );
      expect(
        (await w503.worker.processJobById(t503.message.assistantState!.jobId))
          .outcome,
      ).toBe('RETRY_SCHEDULED');
      expect(
        await w503.worker.processJobById(t503.message.assistantState!.jobId),
      ).toMatchObject({
        outcome: 'FAILED',
        failureCode: 'SERVICE_UNAVAILABLE',
      });

      const tAuth = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-803 auth?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-803 auth?',
          timezone: 'Asia/Ho_Chi_Minh',
          maxAttempts: 3,
        },
      );
      const wAuth = createWorker(() =>
        Promise.reject(
          new BadGatewayException({
            code: 'AI_ENGINE_AUTH_FAILED',
            message: 'Auth failed',
          }),
        ),
      );
      expect(
        await wAuth.worker.processJobById(tAuth.message.assistantState!.jobId),
      ).toMatchObject({
        outcome: 'FAILED',
        failureCode: 'SERVICE_UNAVAILABLE',
      });
      const authJob = (await connection
        .db!.collection(CHAT_ASSISTANT_JOBS_COLLECTION)
        .findOne({
          _id: new Types.ObjectId(tAuth.message.assistantState!.jobId),
        })) as AssistantJobDocument | null;
      expect(authJob?.attempts).toBe(1); // Non-retryable!
    }

    // Ensure MessageDocument type import is exercised
    const sampleCheck: Pick<MessageDocument, 'senderId'> = {
      senderId: CONTINUUM_AI_SENDER_ID,
    };
    expect(sampleCheck.senderId).toBe(CONTINUUM_AI_SENDER_ID);
  });

  it('excludes IAM-revoked peer B from message.created, assistant.status, and chat_notifications while still ACTIVE in chat_members (P1-1)', async () => {
    // 1. Revoke User B's organization_memberships status while still ACTIVE in chat_members
    const peerRevokedMembership = makeActor('Peer Membership Revoked', org1Id);
    await seedIamActiveUser(org1Id, peerRevokedMembership.id);
    const dmId1 = await createFreshDirectDm(userA, peerRevokedMembership);
    await nativeRepo.sendMessage(
      userA,
      dmId1,
      randomUUID(),
      'PAY-901 chốt lúc 14:00.',
    );
    const trigger1 = await nativeRepo.sendMessage(
      userA,
      dmId1,
      randomUUID(),
      '@continuumAI PAY-901 khi nào?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'PAY-901 khi nào?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );

    const iamDb = connection.useDb(SERVICE_DATABASES.iam, {
      useCache: true,
    }).db!;
    await iamDb.collection('organization_memberships').updateOne(
      {
        organizationId: new Types.ObjectId(org1Id),
        userId: new Types.ObjectId(peerRevokedMembership.id),
      },
      { $set: { status: 'REMOVED' } },
    );

    const w1 = createWorker(() =>
      Promise.resolve({
        status: 200,
        body: {
          status: 'ANSWERED',
          answerText: 'PAY-901 chốt lúc 14:00 [M1].',
          citedRefIds: ['M1'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 50,
            cachedTokens: 0,
            outputTokens: 15,
            totalTokens: 65,
            calls: 1,
          },
        },
      }),
    );

    const res1 = await w1.worker.processJobById(
      trigger1.message.assistantState!.jobId,
    );
    expect(res1.outcome).toBe('COMPLETED');
    expect(res1.responseMessageId).toBeTruthy();

    // Every single realtime event (PROCESSING, message.created, COMPLETED) MUST exclude peerRevokedMembership!
    const allCalls1 = w1.publishConversationEvent.mock.calls as [
      string,
      string,
      string,
      string[],
      unknown,
    ][];
    expect(allCalls1.length).toBeGreaterThanOrEqual(3);
    for (const call of allCalls1) {
      expect(call[3]).toEqual([userA.id]);
      expect(call[3]).not.toContain(peerRevokedMembership.id);
    }

    // chat_notifications MUST exist ONLY for userA, ZERO for peerRevokedMembership!
    const notifRows1 = await connection
      .db!.collection('chat_notifications')
      .find({
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId1),
        messageId: new Types.ObjectId(res1.responseMessageId!),
      })
      .toArray();
    expect(notifRows1.map((r) => String(r.userId))).toEqual([userA.id]);

    // 2. Revoke Peer's users.status = 'SUSPENDED' mid-flight (after PROCESSING, before commit)
    const peerSuspendedUser = makeActor('Peer Account Suspended', org1Id);
    await seedIamActiveUser(org1Id, peerSuspendedUser.id);
    const dmId2 = await createFreshDirectDm(userA, peerSuspendedUser);
    await nativeRepo.sendMessage(
      userA,
      dmId2,
      randomUUID(),
      'PAY-902 chốt lúc 16:00.',
    );
    const trigger2 = await nativeRepo.sendMessage(
      userA,
      dmId2,
      randomUUID(),
      '@continuumAI PAY-902 khi nào?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'PAY-902 khi nào?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );

    const w2 = createWorker(async () => {
      await iamDb
        .collection('users')
        .updateOne(
          { _id: new Types.ObjectId(peerSuspendedUser.id) },
          { $set: { status: 'SUSPENDED' } },
        );
      return {
        status: 200,
        body: {
          status: 'ANSWERED',
          answerText: 'PAY-902 chốt lúc 16:00 [M1].',
          citedRefIds: ['M1'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 50,
            cachedTokens: 0,
            outputTokens: 15,
            totalTokens: 65,
            calls: 1,
          },
        },
      };
    });

    const res2 = await w2.worker.processJobById(
      trigger2.message.assistantState!.jobId,
    );
    expect(res2.outcome).toBe('COMPLETED');
    const postSagCalls2 = (
      w2.publishConversationEvent.mock.calls as [
        string,
        string,
        string,
        string[],
        { status?: string },
      ][]
    ).filter(
      (call) =>
        call[0] === 'message.created' ||
        (call[0] === 'assistant.status' && call[4]?.status === 'COMPLETED'),
    );
    expect(postSagCalls2).toHaveLength(2);
    for (const call of postSagCalls2) {
      expect(call[3]).toEqual([userA.id]);
      expect(call[3]).not.toContain(peerSuspendedUser.id);
    }
    const notifRows2 = await connection
      .db!.collection('chat_notifications')
      .find({
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId2),
        messageId: new Types.ObjectId(res2.responseMessageId!),
      })
      .toArray();
    expect(notifRows2.map((r) => String(r.userId))).toEqual([userA.id]);
  });

  it('bumps contextRevision on block/unblock and aborts concurrent mid-flight AI publish as CANCELLED/ACCESS_REVOKED (P1-2)', async () => {
    const dmId = await createFreshDirectDm();
    const roomId = await nativeRepo.createRoom(
      userA,
      'Unrelated Room',
      [toCandidate(userB)],
      randomUUID(),
    );

    const getRev = async (convId: string) => {
      const doc = await connection
        .db!.collection('chat_conversations')
        .findOne({ _id: new Types.ObjectId(convId) });
      return Number(doc?.contextRevision ?? 0);
    };

    const dmRev0 = await getRev(dmId);
    const roomRev0 = await getRev(roomId);

    // Block bumps DIRECT conversation contextRevision by +1, leaves ROOM untouched
    await nativeRepo.setBlock(userB, userA.id, true);
    expect(await getRev(dmId)).toBe(dmRev0 + 1);
    expect(await getRev(roomId)).toBe(roomRev0);

    // Unblock also bumps DIRECT conversation contextRevision by +1
    await nativeRepo.setBlock(userB, userA.id, false);
    expect(await getRev(dmId)).toBe(dmRev0 + 2);
    expect(await getRev(roomId)).toBe(roomRev0);

    // Concurrent block mid-flight during SAG call -> CANCELLED / ACCESS_REVOKED, 0 AI replies, 0 notifications
    await nativeRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      'PAY-910 chốt ngày mai.',
    );
    const trigger = await nativeRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      '@continuumAI PAY-910 chốt khi nào?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'PAY-910 chốt khi nào?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );

    const revBeforeRace = await getRev(dmId);
    const { worker } = createWorker(async () => {
      await nativeRepo.setBlock(userB, userA.id, true);
      return {
        status: 200,
        body: {
          status: 'ANSWERED',
          answerText: 'Should never publish [M1].',
          citedRefIds: ['M1'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 20,
            cachedTokens: 0,
            outputTokens: 10,
            totalTokens: 30,
            calls: 1,
          },
        },
      };
    });

    try {
      const res = await worker.processJobById(
        trigger.message.assistantState!.jobId,
      );
      expect(res).toMatchObject({
        outcome: 'CANCELLED',
        failureCode: 'ACCESS_REVOKED',
        responseMessageId: null,
      });
      expect(await getRev(dmId)).toBe(revBeforeRace + 1);
      expect(
        await connection
          .db!.collection('chat_conversation_messages')
          .countDocuments({
            conversationId: new Types.ObjectId(dmId),
            authorType: 'ASSISTANT',
          }),
      ).toBe(0);
    } finally {
      await nativeRepo.setBlock(userB, userA.id, false);
    }
  });

  it('re-enriches stale cached assistant sourceReferences & strips deleted quoteSnippet even when Redis invalidation fails (P2-1)', async () => {
    const dmId = await createFreshDirectDm();
    const { redis } = createInMemoryRedis();
    const cachedRepo = cachedChatRepository(nativeRepo, redis, 'test-dm-p21');

    const srcEdit = await nativeRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      'PAY-920 ngân sách ban đầu 10 triệu.',
    );
    const srcDelete = await nativeRepo.sendMessage(
      userB,
      dmId,
      randomUUID(),
      'PAY-920 bí mật cần xóa sau này.',
    );
    const trigger = await nativeRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      '@continuumAI PAY-920 ngân sách bao nhiêu?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'PAY-920 ngân sách bao nhiêu?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );

    const { worker } = createWorker(() =>
      Promise.resolve({
        status: 200,
        body: {
          status: 'ANSWERED',
          answerText: 'PAY-920 ngân sách 10 triệu [M1][M2].',
          citedRefIds: ['M1', 'M2'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 40,
            cachedTokens: 0,
            outputTokens: 12,
            totalTokens: 52,
            calls: 1,
          },
        },
      }),
    );
    const published = await worker.processJobById(
      trigger.message.assistantState!.jobId,
    );
    expect(published.outcome).toBe('COMPLETED');
    const aiMsgId = published.responseMessageId!;

    // Prime Redis cache with ACTIVE sourceReferences & non-empty quoteSnippets
    const primedList = await cachedRepo.listMessages(userA, dmId, 20);
    const primedAround = await cachedRepo.messagesAround(
      userA,
      dmId,
      aiMsgId,
      20,
    );
    expect(
      primedList.data
        .find((m) => m.id === aiMsgId)
        ?.sourceReferences?.map((r) => r.status),
    ).toEqual(['ACTIVE', 'ACTIVE']);
    expect(
      primedAround.data.find((m) => m.id === aiMsgId)?.sourceReferences?.[1]
        .quoteSnippet,
    ).toContain('PAY-920');

    // Mutate sources directly in MongoDB WITHOUT bumping Redis (simulating race window or Redis invalidation outage!)
    await nativeRepo.editMessage(
      userA,
      dmId,
      srcEdit.message.id,
      'PAY-920 ngân sách cập nhật 20 triệu.',
    );
    await nativeRepo.deleteMessage(userB, dmId, srcDelete.message.id);

    // Stale Redis cache hits MUST immediately return authoritative EDITED/DELETED + blank quoteSnippet!
    const staleListHit = await cachedRepo.listMessages(userA, dmId, 20);
    const aiFromList = staleListHit.data.find((m) => m.id === aiMsgId)!;
    expect(aiFromList.sourceReferences?.[0].status).toBe('EDITED');
    expect(aiFromList.sourceReferences?.[1].status).toBe('DELETED');
    expect(aiFromList.sourceReferences?.[1].quoteSnippet).toBe('');
    expect(aiFromList.assistantMeta?.sourceState).toBe(
      'HAS_EDITED_AND_DELETED',
    );

    const staleAroundHit = await cachedRepo.messagesAround(
      userA,
      dmId,
      aiMsgId,
      20,
    );
    const aiFromAround = staleAroundHit.data.find((m) => m.id === aiMsgId)!;
    expect(aiFromAround.sourceReferences?.[0].status).toBe('EDITED');
    expect(aiFromAround.sourceReferences?.[1].status).toBe('DELETED');
    expect(aiFromAround.sourceReferences?.[1].quoteSnippet).toBe('');
    expect(aiFromAround.assistantMeta?.sourceState).toBe(
      'HAS_EDITED_AND_DELETED',
    );
  });

  it('keeps HYBRID neighbor expansion strictly inside the requested date window in MongoDB (P2-2)', async () => {
    const dmId = await createFreshDirectDm();
    const messagesColl = connection.db!.collection(
      'chat_conversation_messages',
    );

    // Anchor: 2026-11-28T09:00:00Z -> Yesterday in Asia/Ho_Chi_Minh: 2026-11-26T17:00:00Z .. 2026-11-27T16:59:59.999Z
    const beforeWindowId = new Types.ObjectId();
    const inWindowSeedId = new Types.ObjectId();
    const inWindowNeighborId = new Types.ObjectId();
    const afterWindowId = new Types.ObjectId();

    const makeMsg = (
      _id: Types.ObjectId,
      sender: ChatActor,
      content: string,
      createdAt: Date,
    ) => ({
      _id,
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      senderId: sender.id,
      senderName: sender.name,
      senderAvatarUrl: null,
      clientMessageId: randomUUID(),
      content,
      mentionUserIds: [],
      links: [],
      isPinned: false,
      editedAt: null,
      deletedAt: null,
      reactions: [],
      replyToMessageId: null,
      attachments: [],
      contentVersion: 0,
      createdAt,
      updatedAt: createdAt,
    });

    await messagesColl.insertMany([
      makeMsg(
        beforeWindowId,
        userA,
        'OUT-OF-WINDOW-BEFORE: Tin cũ từ 2 ngày trước.',
        new Date('2026-11-26T16:59:00.000Z'),
      ),
      makeMsg(
        inWindowSeedId,
        userA,
        'Hôm qua chốt PAY-930 triển khai webhook mới.',
        new Date('2026-11-26T17:05:00.000Z'),
      ),
      makeMsg(
        inWindowNeighborId,
        userB,
        'OK xác nhận triển khai lúc 10h sáng.',
        new Date('2026-11-27T16:55:00.000Z'),
      ),
      makeMsg(
        afterWindowId,
        userB,
        'OUT-OF-WINDOW-AFTER: Tin mới của hôm nay.',
        new Date('2026-11-27T17:01:00.000Z'),
      ),
    ]);

    const res = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(dmId),
      triggerMessageId: new Types.ObjectId(),
      triggerCreatedAt: new Date('2026-11-28T09:00:00.000Z'),
      question: 'Hôm qua PAY-930 chốt gì?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });

    expect(res.queryMode).toBe('HYBRID');
    const returnedIds = res.messages.map((m) => String(m.messageId));
    expect(returnedIds).toContain(String(inWindowSeedId));
    expect(returnedIds).toContain(String(inWindowNeighborId));
    expect(returnedIds).not.toContain(String(beforeWindowId));
    expect(returnedIds).not.toContain(String(afterWindowId));
  });

  it('enforces compound (createdAt, _id) tie-breaker on monotonic lastMessage* update in MongoDB (P2-4)', async () => {
    const sharedTimestamp = new Date('2026-11-28T08:00:00.000Z');
    const smallerId = new Types.ObjectId('670000000000000000000001');
    const middleId = new Types.ObjectId('670000000000000000000005');
    const largerId = new Types.ObjectId('670000000000000000000009');

    // Case 1: AI message has EQUAL createdAt and SMALLER _id than existing lastMessageId -> MUST NOT overwrite preview!
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(userA, dmId, randomUUID(), 'PAY-940 test.');
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-940?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-940?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );

      // Seed existing assistant message doc with smallerId + sharedTimestamp (exercising exact Step 5b filter)
      await connection.db!.collection('chat_conversation_messages').insertOne({
        _id: smallerId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: CONTINUUM_AI_SENDER_ID,
        senderName: CONTINUUM_AI_DISPLAY_NAME,
        senderAvatarUrl: null,
        clientMessageId: `assistant:${trigger.message.id}`,
        content: 'Older-ID AI reply should NOT overwrite newer-ID preview',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: new Types.ObjectId(trigger.message.id),
        attachments: [],
        contentVersion: 0,
        authorType: 'ASSISTANT',
        triggerMessageId: new Types.ObjectId(trigger.message.id),
        assistantStatus: 'COMPLETED',
        assistantFailureCode: null,
        sourceReferences: [],
        createdAt: sharedTimestamp,
        updatedAt: sharedTimestamp,
      });

      await connection.db!.collection('chat_conversations').updateOne(
        { _id: new Types.ObjectId(dmId) },
        {
          $set: {
            lastMessageId: middleId,
            lastMessageAt: sharedTimestamp,
            lastMessagePreview: 'Newer same-ms human message',
            lastMessageSenderId: userB.id,
          },
        },
      );

      const { worker } = createWorker(() =>
        Promise.resolve({
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-940 [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        }),
      );
      await worker.processJobById(trigger.message.assistantState!.jobId);

      const convAfter = await connection
        .db!.collection('chat_conversations')
        .findOne({ _id: new Types.ObjectId(dmId) });
      expect(String(convAfter?.lastMessageId)).toBe(String(middleId));
      expect(convAfter?.lastMessagePreview).toBe('Newer same-ms human message');
    }

    // Case 2: AI message has EQUAL createdAt and LARGER _id than existing lastMessageId -> MUST update preview!
    {
      const dmId = await createFreshDirectDm();
      await nativeRepo.sendMessage(userA, dmId, randomUUID(), 'PAY-941 test.');
      const trigger = await nativeRepo.sendMessage(
        userA,
        dmId,
        randomUUID(),
        '@continuumAI PAY-941?',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'PAY-941?',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );

      await connection.db!.collection('chat_conversation_messages').insertOne({
        _id: largerId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(dmId),
        senderId: CONTINUUM_AI_SENDER_ID,
        senderName: CONTINUUM_AI_DISPLAY_NAME,
        senderAvatarUrl: null,
        clientMessageId: `assistant:${trigger.message.id}`,
        content: 'Newer-ID AI reply MUST update same-ms preview',
        mentionUserIds: [],
        links: [],
        isPinned: false,
        editedAt: null,
        deletedAt: null,
        reactions: [],
        replyToMessageId: new Types.ObjectId(trigger.message.id),
        attachments: [],
        contentVersion: 0,
        authorType: 'ASSISTANT',
        triggerMessageId: new Types.ObjectId(trigger.message.id),
        assistantStatus: 'COMPLETED',
        assistantFailureCode: null,
        sourceReferences: [],
        createdAt: sharedTimestamp,
        updatedAt: sharedTimestamp,
      });

      await connection.db!.collection('chat_conversations').updateOne(
        { _id: new Types.ObjectId(dmId) },
        {
          $set: {
            lastMessageId: middleId,
            lastMessageAt: sharedTimestamp,
            lastMessagePreview: 'Older same-ms human message',
            lastMessageSenderId: userB.id,
          },
        },
      );

      const { worker } = createWorker(() =>
        Promise.resolve({
          status: 200,
          body: {
            status: 'ANSWERED',
            answerText: 'PAY-941 [M1].',
            citedRefIds: ['M1'],
            coverageNote: null,
            model: 'm',
            usage: {
              inputTokens: 10,
              cachedTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              calls: 1,
            },
          },
        }),
      );
      await worker.processJobById(trigger.message.assistantState!.jobId);

      const convAfter = await connection
        .db!.collection('chat_conversations')
        .findOne({ _id: new Types.ObjectId(dmId) });
      expect(String(convAfter?.lastMessageId)).toBe(String(largerId));
      expect(convAfter?.lastMessagePreview).toContain(
        'Newer-ID AI reply MUST update same-ms preview',
      );
    }
  });

  it('delivers ZERO message.created, ZERO assistant.status: PENDING, and ZERO notifications to IAM-revoked or suspended peer B on initial @continuumAI sendMessage (R2-P1 MongoMemoryReplSet)', async () => {
    const iamDb = connection.useDb(SERVICE_DATABASES.iam, {
      useCache: true,
    }).db!;

    const runScenario = async (revokeKind: 'MEMBERSHIP' | 'USER_STATUS') => {
      const peerB = makeActor(`Peer-${revokeKind}`, org1Id);
      await seedIamActiveUser(org1Id, peerB.id, 'MEMBER');
      const dmId = await createFreshDirectDm(userA, peerB);

      const { redis } = createInMemoryRedis();
      const redisWithLimits = {
        ...redis,
        consumeRateLimit: jest.fn().mockResolvedValue(true),
        subscribe: jest.fn().mockResolvedValue(() => undefined),
        publish: jest.fn().mockResolvedValue(undefined),
        touchPresenceSession: jest.fn().mockResolvedValue(false),
        removePresenceSession: jest.fn().mockResolvedValue(false),
      } as unknown as RedisService;

      const config = makeConfig({
        INFRA_ENABLED: 'false',
        SAG_API_BASE_URL: 'http://127.0.0.1:8000',
        SAG_BFF_SERVICE_TOKEN: 's'.repeat(40),
      });
      const historyCache = new ChatHistoryCacheInvalidator(
        redisWithLimits,
        config,
      );
      const iam = {
        getActor: jest.fn().mockResolvedValue(userA),
      } as unknown as ChatIamClient;
      const notifyChatMention = jest.fn().mockResolvedValue(undefined);
      const notificationService = {
        notifyChatMention,
      } as unknown as NotificationService;

      const realtime = new ChatRealtimeService(
        redisWithLimits,
        iam,
        config,
        undefined,
        orgChecker,
      );

      const makeMockWs = () => {
        const send = jest.fn();
        const close = jest.fn();
        const socket = {
          readyState: WebSocket.OPEN,
          bufferedAmount: 0,
          on: jest.fn(),
          send,
          close,
          ping: jest.fn(),
          terminate: jest.fn(),
        } as unknown as WebSocket;
        return { socket, send, close };
      };
      const wsA = makeMockWs();
      const wsB = makeMockWs();

      await realtime.register(
        wsA.socket,
        userA,
        {},
        'tok-a',
        Date.now() + 60_000,
      );
      await realtime.register(
        wsB.socket,
        peerB,
        {},
        'tok-b',
        Date.now() + 60_000,
      );

      const chatService = new ChatApplicationService(
        nativeRepo,
        iam,
        redisWithLimits,
        realtime,
        {} as R2Storage,
        {} as S3Storage,
        config,
        notificationService,
        historyCache,
        orgChecker,
      );

      // Revoke peer B in continuum_iam while chat_members.status remains ACTIVE and WS socket is still open!
      if (revokeKind === 'MEMBERSHIP') {
        await iamDb.collection('organization_memberships').updateOne(
          {
            organizationId: new Types.ObjectId(org1Id),
            userId: new Types.ObjectId(peerB.id),
          },
          { $set: { status: 'REMOVED' } },
        );
      } else {
        await iamDb
          .collection('users')
          .updateOne(
            { _id: new Types.ObjectId(peerB.id) },
            { $set: { status: 'SUSPENDED' } },
          );
      }

      const sent = await chatService.sendMessage({}, dmId, {
        clientMessageId: randomUUID(),
        content: '@continuumAI PAY-950 có gì mới?',
        mentionUserIds: [peerB.id],
        assistantMention: { handle: CONTINUUM_AI_HANDLE },
      });

      // Active User A receives BOTH message.created AND assistant.status: PENDING
      const eventsA = wsA.send.mock.calls.map(
        ([raw]: [string]) =>
          JSON.parse(raw) as { event: string; data: { status?: string } },
      );
      expect(eventsA.map((e) => e.event)).toEqual([
        'message.created',
        'assistant.status',
      ]);
      expect(eventsA[1].data.status).toBe('PENDING');

      // Revoked/Suspended User B receives ZERO WS frames and its open socket is evicted/closed!
      expect(wsB.send).not.toHaveBeenCalled();
      expect(wsB.close).toHaveBeenCalledWith(1008, 'Session revoked');

      // ZERO mention notifications AND ZERO MongoDB chat_notifications for revoked User B!
      expect(notifyChatMention).not.toHaveBeenCalled();
      const dbNotifsForB = await connection
        .db!.collection('chat_notifications')
        .countDocuments({
          organizationId: new Types.ObjectId(org1Id),
          conversationId: new Types.ObjectId(dmId),
          userId: peerB.id,
          messageId: new Types.ObjectId(sent.id),
        });
      expect(dbNotifsForB).toBe(0);

      // Clean up pending job
      await connection
        .db!.collection(CHAT_ASSISTANT_JOBS_COLLECTION)
        .deleteMany({ conversationId: new Types.ObjectId(dmId) });
      realtime.onModuleDestroy();
    };

    await runScenario('MEMBERSHIP');
    await runScenario('USER_STATUS');
  });

  it('returns authoritative edited/deleted human messages on messagesAround & listMessages cache hits when Redis invalidation fails (R2-P2 MongoMemoryReplSet)', async () => {
    const dmId = await createFreshDirectDm();
    const { redis } = createInMemoryRedis();
    const cachedRepo = cachedChatRepository(nativeRepo, redis, 'test-dm-r2p2');

    const msg1 = await nativeRepo.sendMessage(
      userA,
      dmId,
      randomUUID(),
      'Human secret before edit and delete',
    );
    await nativeRepo.sendMessage(
      userB,
      dmId,
      randomUUID(),
      'Neighbor message after secret',
    );

    // Prime BOTH listMessages and messagesAround (targeting msg1!) in Redis
    const primedList = await cachedRepo.listMessages(userA, dmId, 20);
    const primedAround = await cachedRepo.messagesAround(
      userA,
      dmId,
      msg1.message.id,
      20,
    );
    expect(primedList.data.find((m) => m.id === msg1.message.id)?.content).toBe(
      'Human secret before edit and delete',
    );
    expect(
      primedAround.data.find((m) => m.id === msg1.message.id)?.content,
    ).toBe('Human secret before edit and delete');

    // Edit msg1 directly in MongoDB WITHOUT bumping Redis (simulating Redis invalidation outage)
    await nativeRepo.editMessage(
      userA,
      dmId,
      msg1.message.id,
      'Human message after edit',
    );

    const editedAround = await cachedRepo.messagesAround(
      userA,
      dmId,
      msg1.message.id,
      20,
    );
    const editedList = await cachedRepo.listMessages(userA, dmId, 20);
    expect(
      editedAround.data.find((m) => m.id === msg1.message.id)?.content,
    ).toBe('Human message after edit');
    expect(
      editedAround.data.find((m) => m.id === msg1.message.id)?.editedAt,
    ).not.toBeNull();
    expect(editedList.data.find((m) => m.id === msg1.message.id)?.content).toBe(
      'Human message after edit',
    );

    // Delete msg1 directly in MongoDB WITHOUT bumping Redis
    await nativeRepo.deleteMessage(userA, dmId, msg1.message.id);

    const deletedAround = await cachedRepo.messagesAround(
      userA,
      dmId,
      msg1.message.id,
      20,
    );
    const deletedList = await cachedRepo.listMessages(userA, dmId, 20);
    const aroundTarget = deletedAround.data.find(
      (m) => m.id === msg1.message.id,
    )!;
    const listTarget = deletedList.data.find((m) => m.id === msg1.message.id)!;
    expect(aroundTarget.content).toBe('');
    expect(aroundTarget.deletedAt).not.toBeNull();
    expect(listTarget.content).toBe('');
    expect(listTarget.deletedAt).not.toBeNull();

    // Defense-in-depth: reconcileCachedMessages also refreshes stale cached human message directly
    const reconciledDirect = await nativeRepo.reconcileCachedMessages(
      userA,
      dmId,
      primedAround.data,
    );
    const reconciledTarget = reconciledDirect.find(
      (m) => m.id === msg1.message.id,
    )!;
    expect(reconciledTarget.content).toBe('');
    expect(reconciledTarget.deletedAt).not.toBeNull();
  });

  it('executes @continuumAI end-to-end in ROOM chats with multi-speaker retrieval, broad recap, 1-on-1 block isolation, mid-job member removal ACCESS_REVOKED, and edit SOURCE_CHANGED', async () => {
    const roomId = await nativeRepo.createRoom(
      userA,
      'WDP301 War Room',
      [toCandidate(userB), toCandidate(userC1)],
      randomUUID(),
    );

    // Seed multi-speaker ROOM history
    const m1 = await nativeRepo.sendMessage(
      userA,
      roomId,
      randomUUID(),
      'Hạn nộp Report SRS bản in là 16:00 thứ Sáu nhé cả nhà.',
    );
    const m2 = await nativeRepo.sendMessage(
      userB,
      roomId,
      randomUUID(),
      'Sáng mai 14:00 họp ở Lab SE-402 để chốt thứ tự demo GENERAL-4.',
    );
    const m3 = await nativeRepo.sendMessage(
      userC1,
      roomId,
      randomUUID(),
      'Ok có mặt đúng 14:00, mình mang sẵn script benchmark.',
    );

    // 1. 1-on-1 block between two room members MUST NOT block @continuumAI in the shared ROOM
    await nativeRepo.setBlock(userB, userA.id, true);
    try {
      const recapTrigger = await nativeRepo.sendMessage(
        userA,
        roomId,
        randomUUID(),
        '@continuumAI Tóm tắt phòng này giúp mình',
        [],
        undefined,
        [],
        {
          handle: CONTINUUM_AI_HANDLE,
          query: 'Tóm tắt phòng này giúp mình',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      );

      let capturedSenders: string[] = [];
      const roomWorker = createWorker((req: AiEngineRequest) => {
        const body = req.body as SagDmAssistantAnswerRequest;
        capturedSenders = body.messages.map((item) => item.senderLabel);
        expect(body.messages).toHaveLength(3);
        return Promise.resolve({
          status: 200,
          body: {
            status: 'ANSWERED' as const,
            answerText:
              'Nhóm đã chốt hạn nộp Report SRS lúc 16:00 thứ Sáu [M1] và lịch họp 14:00 tại Lab SE-402 [M2][M3].',
            citedRefIds: ['M1', 'M2', 'M3'],
            coverageNote: null,
            model: 'test-model',
            usage: {
              inputTokens: 180,
              cachedTokens: 0,
              outputTokens: 45,
              totalTokens: 225,
              calls: 1,
            },
          },
        });
      });

      const outcome = await roomWorker.worker.processJobById(
        recapTrigger.message.assistantState!.jobId,
        'worker-room-1',
      );
      expect(outcome.outcome).toBe('COMPLETED');
      expect(outcome.responseMessageId).toBeTruthy();
      expect(capturedSenders).toEqual([userA.name, userB.name, userC1.name]);

      // Socket fan-out must reach all 3 active IAM-authorized room members
      const createdCalls = (
        roomWorker.publishConversationEvent.mock.calls as [
          string,
          string,
          string,
          string[],
          unknown,
        ][]
      ).filter(([event]) => event === 'message.created');
      expect(createdCalls).toHaveLength(1);
      expect([...createdCalls[0][3]].sort()).toEqual(
        [userA.id, userB.id, userC1.id].sort(),
      );

      // Verify citations link back to all 3 room messages
      const page = await nativeRepo.listMessages(userB, roomId, 20);
      const aiMsg = page.data.find((m) => m.id === outcome.responseMessageId)!;
      expect(aiMsg.authorType).toBe('ASSISTANT');
      expect(aiMsg.replyTo?.id).toBe(recapTrigger.message.id);
      expect(aiMsg.sourceReferences?.map((s) => s.messageId)).toEqual([
        m1.message.id,
        m2.message.id,
        m3.message.id,
      ]);
    } finally {
      await nativeRepo.setBlock(userB, userA.id, false);
    }

    // 2. Concurrent ROOM message edit during SAG processing -> SOURCE_CHANGED cancellation
    const editRaceTrigger = await nativeRepo.sendMessage(
      userB,
      roomId,
      randomUUID(),
      '@continuumAI Lịch họp GENERAL-4 mấy giờ?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'Lịch họp GENERAL-4 mấy giờ?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );
    const editRaceWorker = createWorker(async () => {
      await nativeRepo.editMessage(
        userB,
        roomId,
        m2.message.id,
        'Đổi lịch họp sang 15:30 ở Lab SE-402 cho GENERAL-4.',
      );
      return {
        status: 200,
        body: {
          status: 'ANSWERED' as const,
          answerText: 'Lịch họp cũ 14:00 [M1].',
          citedRefIds: ['M1'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 80,
            cachedTokens: 0,
            outputTokens: 20,
            totalTokens: 100,
            calls: 1,
          },
        },
      };
    });
    const editRaceOutcome = await editRaceWorker.worker.processJobById(
      editRaceTrigger.message.assistantState!.jobId,
      'worker-room-edit-race',
    );
    expect(editRaceOutcome.outcome).toBe('CANCELLED');
    expect(editRaceOutcome.failureCode).toBe('SOURCE_CHANGED');

    // 3. Requester removed from ROOM mid-job -> ACCESS_REVOKED cancellation & removed user receives NO event
    const revokeTrigger = await nativeRepo.sendMessage(
      userC1,
      roomId,
      randomUUID(),
      '@continuumAI Hạn nộp Report SRS khi nào?',
      [],
      undefined,
      [],
      {
        handle: CONTINUUM_AI_HANDLE,
        query: 'Hạn nộp Report SRS khi nào?',
        timezone: 'Asia/Ho_Chi_Minh',
      },
    );
    const revokeWorker = createWorker(async () => {
      await nativeRepo.removeRoomMember(userA, roomId, userC1.id);
      return {
        status: 200,
        body: {
          status: 'ANSWERED' as const,
          answerText: 'Hạn nộp là 16:00 thứ Sáu [M1].',
          citedRefIds: ['M1'],
          coverageNote: null,
          model: 'test-model',
          usage: {
            inputTokens: 80,
            cachedTokens: 0,
            outputTokens: 20,
            totalTokens: 100,
            calls: 1,
          },
        },
      };
    });
    const revokeOutcome = await revokeWorker.worker.processJobById(
      revokeTrigger.message.assistantState!.jobId,
      'worker-room-revoke',
    );
    expect(revokeOutcome.outcome).toBe('CANCELLED');
    expect(revokeOutcome.failureCode).toBe('ACCESS_REVOKED');
    expect(revokeOutcome.responseMessageId).toBeNull();
    const cancelStatusCalls = (
      revokeWorker.publishConversationEvent.mock.calls as [
        string,
        string,
        string,
        string[],
        { status?: string; failureCode?: string | null },
      ][]
    ).filter(
      ([event, , , , payload]) =>
        event === 'assistant.status' && payload?.status === 'CANCELLED',
    );
    expect(cancelStatusCalls).toHaveLength(1);
    expect([...cancelStatusCalls[0][3]].sort()).toEqual(
      [userA.id, userB.id].sort(),
    );
  });

  it('verifies MongoChatOrgMembershipChecker.isActiveRoomDeliveryRecipient against real MongoDB and routes broad recap / TIME_WINDOW / HYBRID / topic retrieval accurately (PR-169-P1 & P2)', async () => {
    const dmId = await createFreshDirectDm();
    const roomId = await nativeRepo.createRoom(
      userA,
      'Sprint Recap Room',
      [toCandidate(userB), toCandidate(userC1)],
      randomUUID(),
    );
    const otherRoomId = await nativeRepo.createRoom(
      userA,
      'Isolated Other Room',
      [toCandidate(userB)],
      randomUUID(),
    );

    const checker = new MongoChatOrgMembershipChecker(connection);
    // 1. Live MongoDB room delivery verification:
    // DIRECT preserves existing contract
    expect(
      await checker.isActiveRoomDeliveryRecipient(org1Id, dmId, userA.id),
    ).toBe(true);
    // Active ROOM members return true
    expect(
      await checker.isActiveRoomDeliveryRecipient(org1Id, roomId, userA.id),
    ).toBe(true);
    expect(
      await checker.isActiveRoomDeliveryRecipient(org1Id, roomId, userC1.id),
    ).toBe(true);
    // Non-member & cross-org return false
    expect(
      await checker.isActiveRoomDeliveryRecipient(
        org1Id,
        roomId,
        userC2Manager.id,
      ),
    ).toBe(false);
    expect(
      await checker.isActiveRoomDeliveryRecipient(org2Id, roomId, userA.id),
    ).toBe(false);
    // After removing userC1 from ROOM, live check immediately returns false while userA/userB remain true
    await nativeRepo.removeRoomMember(userA, roomId, userC1.id);
    expect(
      await checker.isActiveRoomDeliveryRecipient(org1Id, roomId, userC1.id),
    ).toBe(false);
    expect(
      await checker.isActiveRoomDeliveryRecipient(org1Id, roomId, userB.id),
    ).toBe(true);
    // Unavailable connection fails closed by throwing
    const disconnectedChecker = new MongoChatOrgMembershipChecker(undefined);
    await expect(
      disconnectedChecker.isActiveRoomDeliveryRecipient(
        org1Id,
        roomId,
        userA.id,
      ),
    ).rejects.toThrow(/unavailable/i);

    // 2. Real retrieval path tests for broad recap, TIME_WINDOW, HYBRID, specific topic & empty evidence
    const todayBase = new Date('2026-12-06T03:00:00.000Z'); // 10:00 Asia/Ho_Chi_Minh
    const yesterdayTime = new Date('2026-12-05T03:00:00.000Z');
    const triggerNow = new Date('2026-12-06T08:00:00.000Z'); // 15:00 Asia/Ho_Chi_Minh
    const dummyTriggerId = new Types.ObjectId();

    const msgYesterdayId = new Types.ObjectId();
    const msgTodayPulseId = new Types.ObjectId();
    const msgTodayGeneralId = new Types.ObjectId();
    const msgOtherRoomId = new Types.ObjectId();

    await connection.db!.collection('chat_conversation_messages').insertMany([
      {
        _id: msgYesterdayId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(roomId),
        senderId: userA.id,
        senderName: userA.name,
        clientMessageId: randomUUID(),
        content: 'Hôm qua chốt kiến trúc webhook thanh toán Stripe.',
        authorType: 'USER',
        deletedAt: null,
        editedAt: null,
        contentVersion: 0,
        createdAt: yesterdayTime,
        updatedAt: yesterdayTime,
      },
      {
        _id: msgTodayPulseId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(roomId),
        senderId: userB.id,
        senderName: userB.name,
        clientMessageId: randomUUID(),
        content: 'Hôm nay đã re-test pass PULSE-9 trên mạng 3G chậm.',
        authorType: 'USER',
        deletedAt: null,
        editedAt: null,
        contentVersion: 0,
        createdAt: todayBase,
        updatedAt: todayBase,
      },
      {
        _id: msgTodayGeneralId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(roomId),
        senderId: userA.id,
        senderName: userA.name,
        clientMessageId: randomUUID(),
        content: 'Chốt demo lúc 16:00 chiều nay ở Lab SE-402.',
        authorType: 'USER',
        deletedAt: null,
        editedAt: null,
        contentVersion: 0,
        createdAt: new Date(todayBase.getTime() + 60_000),
        updatedAt: new Date(todayBase.getTime() + 60_000),
      },
      {
        _id: msgOtherRoomId,
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(otherRoomId),
        senderId: userA.id,
        senderName: userA.name,
        clientMessageId: randomUUID(),
        content: 'Bí mật phòng khác tuyệt đối không được rò rỉ.',
        authorType: 'USER',
        deletedAt: null,
        editedAt: null,
        contentVersion: 0,
        createdAt: todayBase,
        updatedAt: todayBase,
      },
    ]);

    // A. All 3 broad recap prompts enter RECENT_SUMMARY, stay scoped to roomId, and keep SAG queryMode contract
    for (const recapQuestion of [
      'Tổng hợp phòng này',
      'What happened in this room?',
      'Summarize this conversation',
    ]) {
      const recapRes = await retrieval.retrieveContext({
        organizationId: new Types.ObjectId(org1Id),
        conversationId: new Types.ObjectId(roomId),
        triggerMessageId: dummyTriggerId,
        triggerCreatedAt: triggerNow,
        question: recapQuestion,
        timezone: 'Asia/Ho_Chi_Minh',
        maxMessages: 2,
        maxChars: 24_000,
      });
      expect(recapRes.retrievalPath).toBe('RECENT_SUMMARY');
      expect(recapRes.queryMode).toBe('KEYWORD');
      expect(recapRes.partialCoverage).toBe(true); // 3 eligible msgs > maxMessages=2
      const ids = recapRes.messages.map((m) => String(m.messageId));
      expect(ids).toEqual([String(msgTodayPulseId), String(msgTodayGeneralId)]);
      expect(ids).not.toContain(String(msgOtherRoomId));
    }

    // B. "Hôm nay nhóm chốt những gì?" -> TIME_WINDOW (only today's messages, not yesterday)
    const timeWinRes = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(roomId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Hôm nay nhóm chốt những gì?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(timeWinRes.queryMode).toBe('TIME_WINDOW');
    expect(timeWinRes.retrievalPath).toBe('TIME_WINDOW');
    expect(timeWinRes.messages.map((m) => String(m.messageId))).toEqual([
      String(msgTodayPulseId),
      String(msgTodayGeneralId),
    ]);

    // C. "Hôm nay nhóm chốt gì về PULSE-9?" -> HYBRID preserving PULSE-9
    const hybridRes = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(roomId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Hôm nay nhóm chốt gì về PULSE-9?',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(hybridRes.queryMode).toBe('HYBRID');
    expect(hybridRes.messages.map((m) => String(m.messageId))).toContain(
      String(msgTodayPulseId),
    );

    // D. Specific topic with recap verb retrieves by topic (not RECENT_SUMMARY)
    const topicRes = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(roomId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Tổng hợp về webhook Stripe',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(topicRes.queryMode).toBe('KEYWORD');
    expect(topicRes.retrievalPath).not.toBe('RECENT_SUMMARY');
    expect(topicRes.messages.map((m) => String(m.messageId))).toContain(
      String(msgYesterdayId),
    );

    // E. Unrelated specific topic with recap verb returns empty context (triggers INSUFFICIENT_EVIDENCE)
    const missingRes = await retrieval.retrieveContext({
      organizationId: new Types.ObjectId(org1Id),
      conversationId: new Types.ObjectId(roomId),
      triggerMessageId: dummyTriggerId,
      triggerCreatedAt: triggerNow,
      question: 'Tổng hợp mật khẩu server staging giúp mình',
      timezone: 'Asia/Ho_Chi_Minh',
      maxMessages: 80,
      maxChars: 24_000,
    });
    expect(missingRes.retrievalPath).not.toBe('RECENT_SUMMARY');
    expect(missingRes.messages).toHaveLength(0);
  });
});
