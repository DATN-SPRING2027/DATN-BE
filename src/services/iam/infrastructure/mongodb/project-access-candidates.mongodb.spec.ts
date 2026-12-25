import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Schema, Types, type Connection } from 'mongoose';
import { MongoProjectAccessRepository } from './project-access.repository';

jest.setTimeout(60_000);

describe('MongoProjectAccessRepository browseMemberCandidates (MongoDB)', () => {
  let server: MongoMemoryServer;
  let connection: Connection;

  beforeAll(async () => {
    server = await MongoMemoryServer.create({
      binary: { version: '7.0.24' },
    });
    connection = await mongoose.createConnection(server.getUri()).asPromise();
    for (const collection of [
      'users',
      'projects',
      'organization_memberships',
      'project_memberships',
    ])
      connection.model(
        `continuum_iam_${collection}`,
        new Schema({}, { strict: false }),
        collection,
      );
  });

  afterAll(async () => {
    await connection?.close();
    await server?.stop();
  });

  it('lists active members of this Organization with people outside the Project first', async () => {
    const organizationId = new Types.ObjectId();
    const otherOrganizationId = new Types.ObjectId();
    const projectId = new Types.ObjectId();
    const people = {
      joined: { name: 'An Joined', user: 'ACTIVE', org: 'ACTIVE' },
      left: { name: 'Zed Left', user: 'ACTIVE', org: 'ACTIVE' },
      outside: { name: 'Binh Outside', user: 'ACTIVE', org: 'ACTIVE' },
      suspended: { name: 'Chi Suspended', user: 'SUSPENDED', org: 'ACTIVE' },
      removed: { name: 'Dung Removed', user: 'ACTIVE', org: 'REVOKED' },
      foreign: { name: 'Eve Foreign', user: 'ACTIVE', org: 'ACTIVE' },
    };
    const ids = Object.fromEntries(
      Object.keys(people).map((key) => [key, new Types.ObjectId()]),
    ) as Record<keyof typeof people, Types.ObjectId>;
    const insert = (collection: string, documents: object[]) =>
      connection.collection(collection).insertMany(documents);

    await insert('projects', [
      { _id: projectId, organizationId, status: 'ACTIVE' },
    ]);
    await insert(
      'users',
      Object.entries(people).map(([key, person]) => ({
        _id: ids[key as keyof typeof people],
        fullName: person.name,
        email: `${key}@example.test`,
        status: person.user,
      })),
    );
    await insert(
      'organization_memberships',
      Object.entries(people).map(([key, person]) => ({
        organizationId:
          key === 'foreign' ? otherOrganizationId : organizationId,
        userId: ids[key as keyof typeof people],
        status: person.org,
      })),
    );
    await insert('project_memberships', [
      { organizationId, projectId, userId: ids.joined, status: 'ACTIVE' },
      { organizationId, projectId, userId: ids.left, status: 'INACTIVE' },
    ]);

    const result = await new MongoProjectAccessRepository(
      connection,
    ).browseMemberCandidates(
      organizationId.toHexString(),
      projectId.toHexString(),
    );

    expect(
      result.map(({ fullName, isProjectMember }) => [
        fullName,
        isProjectMember,
      ]),
    ).toEqual([
      ['Binh Outside', false],
      ['Zed Left', false],
      ['An Joined', true],
    ]);
    expect(result[0]).toEqual({
      userId: ids.outside.toHexString(),
      email: 'outside@example.test',
      fullName: 'Binh Outside',
      avatarUrl: null,
      organizationMembershipStatus: 'ACTIVE',
      isProjectMember: false,
    });
  });
});
