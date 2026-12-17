import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as redisConnection from './redis-connection';
import {
  DEFAULT_PRINCIPAL_REVOCATION_PREFIX,
  PrincipalRevocationService,
} from './principal-revocation.service';

describe('PrincipalRevocationService (Priority 0 / TB4)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('builds canonical lowercased keys matching SAG revocation_guard and bumps monotonic epochs', async () => {
    const incr = jest.fn().mockResolvedValue(1);
    const connect = jest.fn().mockResolvedValue(undefined);
    jest
      .spyOn(redisConnection, 'getSharedHttpRedisConnection')
      .mockReturnValue({
        status: 'ready',
        connect,
        incr,
      } as never);

    const svc = new PrincipalRevocationService(new ConfigService({}));
    await svc.bumpUser('507F1F77BCF86CD7994390AA');
    await svc.bumpOrgUser(
      '607F1F77BCF86CD7994390BB',
      '507F1F77BCF86CD7994390AA',
    );
    await svc.bumpProjectUser(
      '707F1F77BCF86CD7994390CC',
      '507F1F77BCF86CD7994390AA',
    );
    await svc.bumpProjectAll('707F1F77BCF86CD7994390CC');

    expect(incr).toHaveBeenNthCalledWith(
      1,
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:user:507f1f77bcf86cd7994390aa`,
    );
    expect(incr).toHaveBeenNthCalledWith(
      2,
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:org:607f1f77bcf86cd7994390bb:user:507f1f77bcf86cd7994390aa`,
    );
    expect(incr).toHaveBeenNthCalledWith(
      3,
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:project:707f1f77bcf86cd7994390cc:user:507f1f77bcf86cd7994390aa`,
    );
    expect(incr).toHaveBeenNthCalledWith(
      4,
      `${DEFAULT_PRINCIPAL_REVOCATION_PREFIX}:project:707f1f77bcf86cd7994390cc`,
    );
  });

  it('fails closed with 503 REDIS_UNAVAILABLE when Redis is unreachable', async () => {
    const incr = jest
      .fn()
      .mockRejectedValue(
        new Error(
          "Stream isn't writeable and enableOfflineQueue options is false",
        ),
      );
    jest
      .spyOn(redisConnection, 'getSharedHttpRedisConnection')
      .mockReturnValue({
        status: 'ready',
        connect: jest.fn(),
        incr,
      } as never);

    const svc = new PrincipalRevocationService(new ConfigService({}));
    await expect(
      svc.bumpProjectUser(
        '707f1f77bcf86cd7994390cc',
        '507f1f77bcf86cd7994390aa',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(incr).toHaveBeenCalledTimes(2);
  });
});
