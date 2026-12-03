import { type INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApplication } from '../../bootstrap';
import { MeetingController } from './meeting.controller';
import { MeetingService } from './meeting.service';

jest.mock('./meeting.media', () => ({ MeetingMedia: class MeetingMedia {} }));

describe('Meet signed webhook HTTP boundary', () => {
  let app: INestApplication;
  const webhook = jest.fn().mockResolvedValue(undefined);
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [MeetingController],
      providers: [{ provide: MeetingService, useValue: { webhook } }],
    }).compile();
    app = module.createNestApplication({ rawBody: true });
    configureApplication(app);
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => webhook.mockClear());
  it('preserves exact application/webhook+json bytes and authorization', async () => {
    const raw = '{ "event": "participant_joined", "id": "evt-1" }';
    await request(app.getHttpServer() as App)
      .post('/api/v1/meetings/webhook')
      .set('Content-Type', 'application/webhook+json')
      .set('Authorization', 'signed-webhook-token')
      .send(raw)
      .expect(204);
    expect(webhook).toHaveBeenCalledWith(
      Buffer.from(raw),
      'signed-webhook-token',
    );
  });
  it('rejects oversized webhook payload before invoking the handler', async () => {
    await request(app.getHttpServer() as App)
      .post('/api/v1/meetings/webhook')
      .set('Content-Type', 'application/webhook+json')
      .send('x'.repeat(262_145))
      .expect(413);
    expect(webhook).not.toHaveBeenCalled();
  });
  it('preserves structured signature failure through the HTTP pipeline', async () => {
    webhook.mockRejectedValueOnce(
      new UnauthorizedException({
        code: 'WEBHOOK_INVALID',
        message: 'Invalid webhook.',
      }),
    );
    const response = await request(app.getHttpServer() as App)
      .post('/api/v1/meetings/webhook')
      .set('Content-Type', 'application/webhook+json')
      .send('{}')
      .expect(401);
    expect(response.body).toMatchObject({
      code: 'WEBHOOK_INVALID',
      message: 'Invalid webhook.',
    });
  });
});
