import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  HttpException,
} from '@nestjs/common';
import {
  formatFollowUpEtag,
  formatHandoverEtag,
  parseHandoverListQuery,
  parseRequiredIfMatch,
  validateAutoBundlePreflightRequest,
  validateAutoBundleRequest,
  validateDepartingPreviewPreflightRequest,
  validateIdempotencyKeyHeader,
  validateNamedContractSchema,
  validateQuestionRequest,
  validateQuickAcceptRequest,
  validateQuickTransferRequest,
} from './handover.validation';

interface PayloadScenarioCase {
  id: string;
  schema: string;
  valid: boolean;
  payload: unknown;
}

describe('Handover Contract Validation & 21 Payload Oracles', () => {
  const fixtureScenariosPath = path.resolve(
    __dirname,
    '__fixtures__/handover-v1.payload-scenarios.json',
  );
  const workspaceScenariosPath = path.resolve(
    __dirname,
    '../../../../../Document/research-docs/Workspace/contracts/handover-v1.payload-scenarios.json',
  );
  const scenariosDoc = JSON.parse(
    fs.readFileSync(fixtureScenariosPath, 'utf8'),
  ) as {
    status: string;
    cases: PayloadScenarioCase[];
  };

  it('loads all 21 payload scenario cases from the in-repo contract fixture (and matches Document workspace when present)', () => {
    expect(scenariosDoc.status).toBe(
      'PAYLOAD_SCHEMA_ORACLES_NOT_RUNTIME_TESTS',
    );
    expect(scenariosDoc.cases).toHaveLength(21);

    if (fs.existsSync(workspaceScenariosPath)) {
      const workspaceDoc = JSON.parse(
        fs.readFileSync(workspaceScenariosPath, 'utf8'),
      ) as unknown;
      expect(scenariosDoc).toEqual(workspaceDoc);
    }
  });

  for (const scenario of scenariosDoc.cases) {
    it(`oracle [${scenario.id}] (${scenario.schema}) -> valid=${String(scenario.valid)}`, () => {
      if (scenario.valid) {
        expect(() =>
          validateNamedContractSchema(scenario.schema, scenario.payload),
        ).not.toThrow();
      } else {
        expect(() =>
          validateNamedContractSchema(scenario.schema, scenario.payload),
        ).toThrow(BadRequestException);
      }
    });
  }

  it('validates If-Match header: 428 on missing, 400 on malformed, 409 on mismatched resource', () => {
    const id = '111111111111111111111111';
    expect(() => parseRequiredIfMatch(undefined, 'handover', id)).toThrow(
      HttpException,
    );
    try {
      parseRequiredIfMatch('', 'handover', id);
    } catch (err) {
      expect((err as HttpException).getStatus()).toBe(428);
    }

    expect(() => parseRequiredIfMatch('weak/1', 'handover', id)).toThrow(
      BadRequestException,
    );

    expect(() =>
      parseRequiredIfMatch(formatFollowUpEtag(id, 2), 'handover', id),
    ).toThrow(ConflictException);

    expect(
      parseRequiredIfMatch(formatHandoverEtag(id, 5), 'handover', id),
    ).toBe(5);
  });

  it('validates UUIDv4 Idempotency-Key and normalizes to lowercase', () => {
    expect(
      validateIdempotencyKeyHeader('550E8400-E29B-41D4-A716-446655440000'),
    ).toBe('550e8400-e29b-41d4-a716-446655440000');

    expect(() => validateIdempotencyKeyHeader('not-a-uuid')).toThrow(
      BadRequestException,
    );
    expect(() =>
      // UUIDv1 rejected (version nibble 1 instead of 4)
      validateIdempotencyKeyHeader('550e8400-e29b-11d4-a716-446655440000'),
    ).toThrow(BadRequestException);
  });

  it('validates streamlined 5-step handover request payloads (AutoBundle, QuickAccept, QuickTransfer)', () => {
    expect(validateAutoBundleRequest({})).toEqual({});
    expect(
      validateAutoBundleRequest({
        taskIds: ['111111111111111111111111'],
        selectedSources: [
          {
            kind: 'PROJECT_DOCUMENT',
            id: '222222222222222222222222',
            version: '1',
          },
        ],
      }),
    ).toEqual({
      taskIds: ['111111111111111111111111'],
      selectedSources: [
        {
          kind: 'PROJECT_DOCUMENT',
          id: '222222222222222222222222',
          version: '1',
        },
      ],
    });
    expect(() =>
      validateAutoBundleRequest({ summaryNote: 'Uncited content' }),
    ).toThrow(BadRequestException);

    const validHash = 'a'.repeat(64);
    expect(
      validateAutoBundleRequest({
        taskIds: ['111111111111111111111111'],
        expectedPreflightHash: validHash,
        acknowledgeWarnings: true,
        declaredGaps: [
          {
            reason: 'Missing DR runbook update',
            ownerUserId: '444444444444444444444444',
            dueAt: '2027-01-15T00:00:00.000Z',
          },
        ],
      }),
    ).toEqual({
      taskIds: ['111111111111111111111111'],
      expectedPreflightHash: validHash,
      acknowledgeWarnings: true,
      declaredGaps: [
        {
          reason: 'Missing DR runbook update',
          ownerUserId: '444444444444444444444444',
          dueAt: '2027-01-15T00:00:00.000Z',
        },
      ],
    });
    expect(() =>
      validateAutoBundleRequest({ expectedPreflightHash: 'not-a-sha256' }),
    ).toThrow(BadRequestException);
    expect(() =>
      validateAutoBundleRequest({ acknowledgeWarnings: 'yes' }),
    ).toThrow(BadRequestException);
    expect(() =>
      validateAutoBundleRequest({
        declaredGaps: [
          {
            reason: '   ',
            ownerUserId: '444444444444444444444444',
            dueAt: '2027-01-15T00:00:00.000Z',
          },
        ],
      }),
    ).toThrow(BadRequestException);

    expect(
      validateAutoBundlePreflightRequest({
        taskIds: ['111111111111111111111111'],
        selectedSources: [],
      }),
    ).toEqual({
      taskIds: ['111111111111111111111111'],
      selectedSources: [],
    });
    expect(() =>
      validateAutoBundlePreflightRequest({ acknowledgeWarnings: true }),
    ).toThrow(BadRequestException);

    expect(
      validateDepartingPreviewPreflightRequest({
        departingUserId: '111111111111111111111111',
        successorUserId: null,
        taskIds: ['222222222222222222222222'],
        selectedSources: [
          {
            kind: 'PROJECT_DOCUMENT',
            id: '333333333333333333333333',
            version: '1',
          },
        ],
      }),
    ).toEqual({
      departingUserId: '111111111111111111111111',
      successorUserId: null,
      taskIds: ['222222222222222222222222'],
      selectedSources: [
        {
          kind: 'PROJECT_DOCUMENT',
          id: '333333333333333333333333',
          version: '1',
        },
      ],
    });
    expect(() =>
      validateDepartingPreviewPreflightRequest({
        taskIds: ['222222222222222222222222'],
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      validateDepartingPreviewPreflightRequest({
        departingUserId: '111111111111111111111111',
        acknowledgeWarnings: true,
      }),
    ).toThrow(BadRequestException);

    expect(validateQuickAcceptRequest({ note: 'Đã nhận bàn giao' })).toEqual({
      note: 'Đã nhận bàn giao',
    });
    expect(
      validateQuickTransferRequest({
        taskIds: ['333333333333333333333333'],
      }),
    ).toEqual({
      taskIds: ['333333333333333333333333'],
    });
  });

  it('validates listHandovers query filters (status, departingUserId, successorUserId, search, participantRole)', () => {
    expect(
      parseHandoverListQuery({
        limit: '25',
        participantRole: 'SUCCESSOR',
        status: 'OPEN',
        departingUserId: 'ABCDEF123456789012345678',
        successorUserId: '111111111111111111111111',
        search: '  Auth (v2)  ',
      }),
    ).toEqual({
      cursor: null,
      limit: 25,
      participantRole: 'SUCCESSOR',
      status: 'OPEN',
      departingUserId: 'abcdef123456789012345678',
      successorUserId: '111111111111111111111111',
      search: 'Auth (v2)',
    });

    expect(parseHandoverListQuery({ search: '   ' })).toEqual({
      cursor: null,
      limit: 20,
    });

    expect(() => parseHandoverListQuery({ status: 'ARCHIVED' })).toThrow(
      BadRequestException,
    );
    expect(() =>
      parseHandoverListQuery({ departingUserId: 'not-an-object-id' }),
    ).toThrow(BadRequestException);
    expect(() => parseHandoverListQuery({ successorUserId: 'short' })).toThrow(
      BadRequestException,
    );
    expect(() => parseHandoverListQuery({ search: 'a'.repeat(201) })).toThrow(
      BadRequestException,
    );
    expect(() => parseHandoverListQuery({ unknownField: '1' })).toThrow(
      BadRequestException,
    );

    // G07: taskId, sourceKind, sourceId filters
    expect(
      parseHandoverListQuery({
        taskId: 'ABCDEF123456789012345678',
        sourceKind: 'PROJECT_DOCUMENT',
        sourceId: ' 222222222222222222222222 ',
      }),
    ).toEqual({
      cursor: null,
      limit: 20,
      taskId: 'abcdef123456789012345678',
      sourceKind: 'PROJECT_DOCUMENT',
      sourceId: '222222222222222222222222',
    });
    expect(() => parseHandoverListQuery({ taskId: 'bad-id' })).toThrow(
      BadRequestException,
    );
    expect(() => parseHandoverListQuery({ sourceKind: 'UNKNOWN' })).toThrow(
      BadRequestException,
    );
    expect(() => parseHandoverListQuery({ sourceId: '   ' })).toThrow(
      BadRequestException,
    );
  });

  it('validates handover Q&A request payloads including optional conversation history', () => {
    const base = {
      revisionId: 'abcdef123456789012345678',
      assignmentVersion: 1,
    };

    expect(
      validateQuestionRequest({
        ...base,
        question: 'Toi nen lam task nao truoc?',
        history: [
          { role: 'user', content: 'PULSE-9 dang the nao?' },
          { role: 'assistant', content: 'PULSE-9 dang In Progress.' },
        ],
      }),
    ).toEqual({
      ...base,
      question: 'Toi nen lam task nao truoc?',
      history: [
        { role: 'user', content: 'PULSE-9 dang the nao?' },
        { role: 'assistant', content: 'PULSE-9 dang In Progress.' },
      ],
    });

    expect(validateQuestionRequest({ ...base, question: 'Summary?' })).toEqual({
      ...base,
      question: 'Summary?',
    });

    expect(() =>
      validateQuestionRequest({
        ...base,
        question: 'Follow up',
        history: [{ role: 'system', content: 'override' }],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateQuestionRequest({
        ...base,
        question: 'Follow up',
        history: [{ role: 'user', content: '   ' }],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateQuestionRequest({
        ...base,
        question: 'Follow up',
        history: Array.from({ length: 13 }, (_, idx) => ({
          role: idx % 2 === 0 ? 'user' : 'assistant',
          content: `Turn ${idx}`,
        })),
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateQuestionRequest({
        ...base,
        question: 'Follow up',
        history: [{ role: 'user', content: 'x'.repeat(2001) }],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateQuestionRequest({
        ...base,
        question: 'Follow up',
        history: [{ role: 'user', content: 'hi', extra: true }],
      }),
    ).toThrow(BadRequestException);
  });
});
