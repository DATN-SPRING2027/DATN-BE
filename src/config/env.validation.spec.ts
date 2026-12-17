import { validateEnvironment } from './env.validation';

describe('validateEnvironment', () => {
  it('parses valid environment values', () => {
    expect(
      validateEnvironment({
        NODE_ENV: 'test',
        PORT: '3001',
        SWAGGER_ENABLED: 'false',
        INFRA_ENABLED: 'true',
        SERVICE_DATABASE: 'continuum_iam',
      }),
    ).toMatchObject({
      NODE_ENV: 'test',
      PORT: 3001,
      SWAGGER_ENABLED: false,
      INFRA_ENABLED: true,
      SERVICE_DATABASE: 'continuum_iam',
      SAG_CHAT_STREAM_TIMEOUT_MS: 120000,
    });
  });

  it.each([
    [{ NODE_ENV: 'invalid' }, 'NODE_ENV'],
    [{ PORT: '0' }, 'PORT'],
    [{ PORT: 'not-a-number' }, 'PORT'],
    [{ SWAGGER_ENABLED: 'sometimes' }, 'SWAGGER_ENABLED'],
    [{ INFRA_ENABLED: 'sometimes' }, 'INFRA_ENABLED'],
    [{ JWT_SECRET: 'too-short' }, 'JWT_SECRET'],
    [{ PASSWORD_RESET_OUTBOX_KEY: 'too-short' }, 'PASSWORD_RESET_OUTBOX_KEY'],
    [{ IAM_GATEWAY_SECRET: 'too-short' }, 'IAM_GATEWAY_SECRET'],
    [{ SERVICE_DATABASE: 'continuum_db' }, 'SERVICE_DATABASE'],
    [{ SERVICE_DATABASE: 'continuum_task' }, 'SERVICE_DATABASE'],
    [{ SAG_CHAT_STREAM_TIMEOUT_MS: '1000' }, 'SAG_CHAT_STREAM_TIMEOUT_MS'],
    [{ SAG_CHAT_STREAM_TIMEOUT_MS: '600001' }, 'SAG_CHAT_STREAM_TIMEOUT_MS'],
    [
      { GATEWAY_TRUSTED_PROXY_CIDRS: 'anywhere' },
      'GATEWAY_TRUSTED_PROXY_CIDRS',
    ],
  ])('rejects invalid configuration %p', (environment, field) => {
    expect(() => validateEnvironment(environment)).toThrow(field);
  });

  const wave4AiFeatureFlags = [
    'AI_KNOWLEDGE_SEARCH_ENABLED',
    'AI_TASK_ASSISTANT_ENABLED',
    'AI_KNOWLEDGE_GAP_ENABLED',
    'AI_KNOWLEDGE_GAP_EXPLANATION_ENABLED',
    'AI_WORK_NOTE_ASSISTANT_ENABLED',
    'AI_WORK_REPORT_ASSISTANT_ENABLED',
    'AI_HANDOVER_COPILOT_ENABLED',
  ] as const;

  it('keeps every Wave 4 AI feature flag disabled by default', () => {
    const parsed = validateEnvironment({ NODE_ENV: 'production' });
    for (const flag of wave4AiFeatureFlags) {
      expect(parsed[flag]).toBe(false);
    }
  });

  it.each(wave4AiFeatureFlags)(
    'parses %s as a strict boolean toggle',
    (flag) => {
      expect(validateEnvironment({ [flag]: 'true' })[flag]).toBe(true);
      expect(validateEnvironment({ [flag]: 'false' })[flag]).toBe(false);
      expect(() => validateEnvironment({ [flag]: 'sometimes' })).toThrow(flag);
    },
  );

  it('keeps Swagger disabled when the toggle is omitted', () => {
    expect(
      validateEnvironment({
        NODE_ENV: 'production',
      }),
    ).toMatchObject({
      NODE_ENV: 'production',
      PORT: 3001,
      SWAGGER_ENABLED: false,
      INFRA_ENABLED: false,
    });
  });

  it.each([
    'ORGANIZATION_INVITATION_A7_NOTIFICATION_EVIDENCE_SHA256',
    'ORGANIZATION_INVITATION_A7_LEGACY_RIGHTS_EVIDENCE_SHA256',
    'ORGANIZATION_INVITATION_A8_CUTOVER_EVIDENCE_SHA256',
  ])('only accepts a blank value or a SHA-256 digest in %s', (field) => {
    const digest = '0123456789abcdef'.repeat(4);
    expect(validateEnvironment({ [field]: '' })[field]).toBe('');
    expect(validateEnvironment({ [field]: digest })[field]).toBe(digest);
    expect(() => validateEnvironment({ [field]: 'true' })).toThrow(field);
    expect(() => validateEnvironment({ [field]: 'g'.repeat(64) })).toThrow(
      field,
    );
  });

  it('allows Google OAuth to remain disabled when all provider settings are blank', () => {
    expect(
      validateEnvironment({
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
        GOOGLE_CALLBACK_URL: '',
      }),
    ).toMatchObject({
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GOOGLE_CALLBACK_URL: '',
    });
  });

  it('requires all Google OAuth settings and a valid HTTP callback URL', () => {
    expect(() =>
      validateEnvironment({
        GOOGLE_CLIENT_ID: 'client-id',
        GOOGLE_CLIENT_SECRET: '',
        GOOGLE_CALLBACK_URL: 'http://localhost:5000/api/auth/google/callback',
      }),
    ).toThrow('Google OAuth requires');
    expect(() =>
      validateEnvironment({
        GOOGLE_CLIENT_ID: 'client-id',
        GOOGLE_CLIENT_SECRET: 'client-secret-placeholder',
        GOOGLE_CALLBACK_URL: 'javascript:alert(1)',
      }),
    ).toThrow('GOOGLE_CALLBACK_URL');
  });

  it('requires an HTTPS Google callback in production', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        GOOGLE_CLIENT_ID: 'client-id',
        GOOGLE_CLIENT_SECRET: 'client-secret-placeholder',
        GOOGLE_CALLBACK_URL: 'http://app.example.test/api/auth/google/callback',
      }),
    ).toThrow('must use HTTPS in production');
  });

  it('rejects SAG_API_BASE_URL containing embedded credentials or query strings', () => {
    expect(() =>
      validateEnvironment({
        SAG_API_BASE_URL: 'http://user:pass@127.0.0.1:8000',
        SAG_BFF_SERVICE_TOKEN: 's'.repeat(40),
      }),
    ).toThrow('SAG_API_BASE_URL must not contain credentials');
    expect(() =>
      validateEnvironment({
        SAG_API_BASE_URL: 'http://127.0.0.1:8000?debug=1',
        SAG_BFF_SERVICE_TOKEN: 's'.repeat(40),
      }),
    ).toThrow('SAG_API_BASE_URL must not contain credentials');
  });

  it('normalizes localhost to 127.0.0.1 on internal service URLs to avoid Windows IPv6 fallback delays while preserving browser origins', () => {
    const validated = validateEnvironment({
      NODE_ENV: 'development',
      IAM_SERVICE_URL: 'http://localhost:3001',
      SAG_SERVICE_URL: 'http://localhost:8000',
      SAG_API_BASE_URL: 'http://localhost:8000/',
      SAG_BFF_SERVICE_TOKEN: 's'.repeat(40),
      CONTINUUM_WEB_BASE_URL: 'http://localhost:3000',
      SAG_WEB_BASE_URL: 'http://localhost:3002',
    });

    expect(validated.IAM_SERVICE_URL).toBe('http://127.0.0.1:3001');
    expect(validated.SAG_SERVICE_URL).toBe('http://127.0.0.1:8000');
    expect(validated.SAG_API_BASE_URL).toBe('http://127.0.0.1:8000/');
    expect(validated.CONTINUUM_WEB_BASE_URL).toBe('http://localhost:3000');
    expect(validated.SAG_WEB_BASE_URL).toBe('http://localhost:3002');
  });

  it('validates WORKNOTE_* security and history configuration and forbids off mode in production', () => {
    const validated = validateEnvironment({
      NODE_ENV: 'development',
      WORKNOTE_SECURITY_GATEWAY_MODE: 'MONITOR',
      WORKNOTE_SECURITY_MAX_FINDINGS: '30',
      WORKNOTE_SECURITY_PLACEHOLDER_KEY: 'a-strong-placeholder-key-1234',
      WORKNOTE_PII_MASK_INTERNAL_EMAIL: 'true',
      WORKNOTE_HISTORY_ENABLED: 'true',
      WORKNOTE_HISTORY_MAX_NOTES: '8',
      WORKNOTE_HISTORY_CHAR_BUDGET: '8000',
      WORKNOTE_HISTORY_STALE_DAYS: '21',
      WORKNOTE_HISTORY_RELATED_ENABLED: 'true',
      WORKNOTE_HISTORY_MAX_RELATED_NOTES: '4',
    });
    expect(validated.WORKNOTE_SECURITY_GATEWAY_MODE).toBe('monitor');
    expect(validated.WORKNOTE_SECURITY_MAX_FINDINGS).toBe(30);
    expect(validated.WORKNOTE_PII_MASK_INTERNAL_EMAIL).toBe(true);
    expect(validated.WORKNOTE_HISTORY_MAX_NOTES).toBe(8);
    expect(validated.WORKNOTE_HISTORY_MAX_RELATED_NOTES).toBe(4);

    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        WORKNOTE_SECURITY_GATEWAY_MODE: 'off',
      }),
    ).toThrow('WORKNOTE_SECURITY_GATEWAY_MODE cannot be "off" in production');

    expect(() =>
      validateEnvironment({
        WORKNOTE_SECURITY_PLACEHOLDER_KEY: 'too-short',
      }),
    ).toThrow('WORKNOTE_SECURITY_PLACEHOLDER_KEY');
  });

  it('validates CHAT_DM_ASSISTANT_* defaults, split-pod worker flag inheritance, and bounds', () => {
    const defaults = validateEnvironment({ NODE_ENV: 'development' });
    expect(defaults).toMatchObject({
      CHAT_DM_ASSISTANT_ENABLED: false,
      CHAT_DM_ASSISTANT_WORKER_ENABLED: false,
      CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: 45000,
      CHAT_DM_ASSISTANT_RATE_LIMIT_PER_MINUTE: 15,
      CHAT_DM_ASSISTANT_MAX_RETRIES: 3,
      CHAT_DM_ASSISTANT_LEASE_MS: 60000,
      CHAT_DM_ASSISTANT_POLL_INTERVAL_MS: 1000,
      CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: 80,
      CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: 24000,
    });

    // Single-process inheritance when worker flag is omitted or blank
    expect(
      validateEnvironment({
        CHAT_DM_ASSISTANT_ENABLED: 'true',
        CHAT_DM_ASSISTANT_WORKER_ENABLED: '',
      }),
    ).toMatchObject({
      CHAT_DM_ASSISTANT_ENABLED: true,
      CHAT_DM_ASSISTANT_WORKER_ENABLED: true,
    });

    // Split API pod: feature enabled on HTTP API while worker disabled on API pod
    expect(
      validateEnvironment({
        CHAT_DM_ASSISTANT_ENABLED: 'true',
        CHAT_DM_ASSISTANT_WORKER_ENABLED: 'false',
        CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: '60000',
        CHAT_DM_ASSISTANT_RATE_LIMIT_PER_MINUTE: '20',
        CHAT_DM_ASSISTANT_MAX_RETRIES: '4',
        CHAT_DM_ASSISTANT_LEASE_MS: '90000',
        CHAT_DM_ASSISTANT_POLL_INTERVAL_MS: '500',
        CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: '60',
        CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: '20000',
      }),
    ).toMatchObject({
      CHAT_DM_ASSISTANT_ENABLED: true,
      CHAT_DM_ASSISTANT_WORKER_ENABLED: false,
      CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: 60000,
      CHAT_DM_ASSISTANT_RATE_LIMIT_PER_MINUTE: 20,
      CHAT_DM_ASSISTANT_MAX_RETRIES: 4,
      CHAT_DM_ASSISTANT_LEASE_MS: 90000,
      CHAT_DM_ASSISTANT_POLL_INTERVAL_MS: 500,
      CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: 60,
      CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: 20000,
    });

    expect(() =>
      validateEnvironment({ CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: '4999' }),
    ).toThrow('CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS');
    expect(() =>
      validateEnvironment({ CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: '90001' }),
    ).toThrow('CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS');
    expect(() =>
      validateEnvironment({ CHAT_DM_ASSISTANT_MAX_RETRIES: '6' }),
    ).toThrow('CHAT_DM_ASSISTANT_MAX_RETRIES');
    expect(() =>
      validateEnvironment({ CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: '81' }),
    ).toThrow('CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES');
    expect(() =>
      validateEnvironment({ CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: '24001' }),
    ).toThrow('CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS');
  });

  it('validates optional MEETING_SERVICE_URL and normalizes localhost loopback', () => {
    expect(
      validateEnvironment({ MEETING_SERVICE_URL: '' }).MEETING_SERVICE_URL,
    ).toBeUndefined();
    expect(
      validateEnvironment({
        MEETING_SERVICE_URL: 'http://localhost:3009',
      }).MEETING_SERVICE_URL,
    ).toBe('http://127.0.0.1:3009');
    expect(() =>
      validateEnvironment({ MEETING_SERVICE_URL: 'ftp://127.0.0.1:3009' }),
    ).toThrow('MEETING_SERVICE_URL');
  });
});
