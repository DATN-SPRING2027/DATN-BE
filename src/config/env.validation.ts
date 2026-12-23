import Joi from 'joi';
import { isIP } from 'node:net';
import {
  SERVICE_DATABASES,
  type ServiceDatabaseName,
} from '../common/mongodb/database-names';

export type NodeEnvironment = 'development' | 'test' | 'production';

export const ORGANIZATION_INVITATION_EVIDENCE_SHA256 = /^[0-9a-f]{64}$/iu;

export interface EnvironmentVariables {
  NODE_ENV: NodeEnvironment;
  JWT_SECRET?: string;
  PASSWORD_RESET_OUTBOX_KEY?: string;
  EMAIL_REGISTRATION_OUTBOX_KEY?: string;
  ORGANIZATION_INVITATION_A7_NOTIFICATION_EVIDENCE_SHA256?: string;
  ORGANIZATION_INVITATION_A7_LEGACY_RIGHTS_EVIDENCE_SHA256?: string;
  ORGANIZATION_INVITATION_A8_CUTOVER_EVIDENCE_SHA256?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_CALLBACK_URL?: string;
  PORT: number;
  GATEWAY_PORT: number;
  SERVICE_PORT: number;
  IAM_SERVICE_URL: string;
  MCP_SERVICE_URL?: string;
  MEETING_SERVICE_URL?: string;
  CAPTURE_SERVICE_URL: string;
  JIRA_SERVICE_URL: string;
  LIFECYCLE_SERVICE_URL: string;
  CHAT_SERVICE_URL: string;
  CHAT_ALLOWED_ORIGINS: string;
  CORS_ALLOWED_ORIGINS?: string;
  HANDOVER_SERVICE_URL: string;
  INGESTION_SERVICE_URL: string;
  NOTIFICATION_SERVICE_URL: string;
  SAG_SERVICE_URL: string;
  IAM_GATEWAY_SECRET?: string;
  PLATFORM_SERVICE_OPS_SECRET?: string;
  GATEWAY_TRUSTED_PROXY_CIDRS: string;
  REDIS_HOST: string;
  REDIS_PORT: number;
  REDIS_MODE: 'standalone' | 'cluster';
  REDIS_CLUSTER_NODES?: string;
  REDIS_PASSWORD?: string;
  INFRA_ENABLED: boolean;
  SERVICE_DATABASE?: ServiceDatabaseName;
  MONGODB_URI: string;
  MONGODB_AUTO_INDEX: boolean;
  BULLMQ_PREFIX: string;
  R2_ENDPOINT?: string;
  R2_BUCKET?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_PRESIGNED_UPLOAD_TTL_SECONDS: number;
  R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: number;
  R2_SAG_INGEST_URL_TTL_SECONDS: number;
  DOCUMENT_UPLOAD_TOKEN_SECRET?: string;
  KNOWLEDGE_OUTBOX_CONSUMER_ENABLED?: string;
  KNOWLEDGE_OUTBOX_ASYNC_HANDOFF?: string;
  INGESTION_WORKER_CONCURRENCY: number;
  WORK_NOTE_LOCAL_STORAGE_DIR?: string;
  AWS_REGION?: string;
  CHAT_S3_BUCKET?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  BACKEND_TIMEOUT_MS: number;
  CAPTURE_FILE_TIMEOUT_MS: number;
  SAG_CHAT_STREAM_TIMEOUT_MS: number;
  SAG_LLM_TIMEOUT_MS?: number;
  SAG_UNIVERSE_TIMEOUT_MS?: number;
  AI_ENGINE_SERVICE_URL?: string;
  SERVICE_HOST?: string;
  MONGODB_MAX_POOL_SIZE?: number;
  METRICS_AUTH_TOKEN?: string;
  TASK_CURSOR_HMAC_SECRET?: string;
  PROJECT_HARD_DELETE_ENABLED?: boolean;
  SAG_API_BASE_URL?: string;
  SAG_BFF_SERVICE_TOKEN?: string;
  OPERATIONAL_IPC_ENABLED?: boolean;
  OPERATIONAL_IPC_TRANSPORT?: 'uds' | 'tcp_loopback';
  OPERATIONAL_IPC_SOCKET?: string;
  OPERATIONAL_IPC_HOST?: string;
  OPERATIONAL_IPC_PORT?: number;
  OPERATIONAL_CAPABILITY_ENC_SECRET?: string;
  CONTINUUM_WEB_BASE_URL?: string;
  SAG_WEB_BASE_URL?: string;
  SWAGGER_ENABLED: boolean;
  MCP_LEGACY_MODE_ENABLED?: boolean;
  MCP_CODEMODE_MAX_TOOL_CALLS?: number;
  MCP_CODEMODE_MAX_EXECUTES_PER_BATCH?: number;
  MCP_CODEMODE_MAX_CONCURRENT_GLOBAL?: number;
  MCP_CODEMODE_MAX_CONCURRENT_PER_ACTOR?: number;
  MCP_CODEMODE_MEMORY_MB?: number;
  MCP_CODEMODE_TIMEOUT_MS?: number;
  MCP_CODEMODE_MAX_OUTPUT_BYTES?: number;
  MCP_CODEMODE_MAX_SINGLE_RESULT_BYTES?: number;
  MCP_CODEMODE_MAX_CALL_CONCURRENCY?: number;
  WORKNOTE_SECURITY_GATEWAY_MODE?: 'enforce' | 'monitor' | 'off';
  WORKNOTE_SECURITY_MAX_FINDINGS?: number;
  WORKNOTE_SECURITY_PLACEHOLDER_KEY?: string;
  WORKNOTE_SECURITY_INTERNAL_EMAIL_DOMAINS?: string;
  WORKNOTE_PII_MASK_INTERNAL_EMAIL?: boolean;
  WORKNOTE_HISTORY_ENABLED?: boolean;
  WORKNOTE_HISTORY_MAX_NOTES?: number;
  WORKNOTE_HISTORY_CHAR_BUDGET?: number;
  WORKNOTE_HISTORY_STALE_DAYS?: number;
  WORKNOTE_HISTORY_RELATED_ENABLED?: boolean;
  WORKNOTE_HISTORY_MAX_RELATED_NOTES?: number;
  WORK_REPORT_AI_ENABLED?: boolean;
  WORK_REPORT_AI_LLM_BASE_URL?: string;
  WORK_REPORT_AI_LLM_API_KEY?: string;
  WORK_REPORT_AI_LLM_MODEL?: string;
  WORK_REPORT_AI_EMBEDDING_BASE_URL?: string;
  WORK_REPORT_AI_EMBEDDING_API_KEY?: string;
  WORK_REPORT_AI_EMBEDDING_MODEL?: string;
  WORK_REPORT_AI_TIMEOUT_MS?: number;
  AI_KNOWLEDGE_SEARCH_ENABLED: boolean;
  AI_TASK_ASSISTANT_ENABLED: boolean;
  AI_KNOWLEDGE_GAP_ENABLED: boolean;
  AI_KNOWLEDGE_GAP_EXPLANATION_ENABLED: boolean;
  AI_WORK_NOTE_ASSISTANT_ENABLED: boolean;
  AI_WORK_REPORT_ASSISTANT_ENABLED: boolean;
  AI_HANDOVER_COPILOT_ENABLED: boolean;
  IAM_DEV_SYNTHETIC_INVITATION_READINESS?: boolean;
  CHAT_STORAGE_CLOUD_FALLBACK_ENABLED?: boolean;
  CHAT_DM_ASSISTANT_ENABLED: boolean;
  CHAT_DM_ASSISTANT_WORKER_ENABLED?: boolean;
  CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: number;
  CHAT_DM_ASSISTANT_RATE_LIMIT_PER_MINUTE: number;
  CHAT_DM_ASSISTANT_MAX_RETRIES: number;
  CHAT_DM_ASSISTANT_LEASE_MS: number;
  CHAT_DM_ASSISTANT_POLL_INTERVAL_MS: number;
  CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: number;
  CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: number;
  [key: string]: unknown;
}

const invitationEvidenceSchema = Joi.string()
  .pattern(ORGANIZATION_INVITATION_EVIDENCE_SHA256)
  .allow('')
  .optional();

const environmentSchema = Joi.object<EnvironmentVariables>({
  NODE_ENV: Joi.string()
    .valid('development', 'test', 'production')
    .default('development'),
  JWT_SECRET: Joi.string().min(32).optional(),
  PASSWORD_RESET_OUTBOX_KEY: Joi.string().min(32).optional(),
  EMAIL_REGISTRATION_OUTBOX_KEY: Joi.string().min(32).optional(),
  ORGANIZATION_INVITATION_A7_NOTIFICATION_EVIDENCE_SHA256:
    invitationEvidenceSchema,
  ORGANIZATION_INVITATION_A7_LEGACY_RIGHTS_EVIDENCE_SHA256:
    invitationEvidenceSchema,
  ORGANIZATION_INVITATION_A8_CUTOVER_EVIDENCE_SHA256: invitationEvidenceSchema,
  IAM_DEV_SYNTHETIC_INVITATION_READINESS: Joi.boolean().when('NODE_ENV', {
    is: 'production',
    then: Joi.invalid(true).default(false),
    otherwise: Joi.boolean().optional(),
  }),
  CHAT_STORAGE_CLOUD_FALLBACK_ENABLED: Joi.boolean().default(false),
  CHAT_DM_ASSISTANT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  CHAT_DM_ASSISTANT_WORKER_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .empty('')
    .optional(),
  CHAT_DM_ASSISTANT_SAG_TIMEOUT_MS: Joi.number()
    .integer()
    .min(5000)
    .max(90000)
    .default(45000),
  CHAT_DM_ASSISTANT_RATE_LIMIT_PER_MINUTE: Joi.number()
    .integer()
    .min(1)
    .max(120)
    .default(15),
  CHAT_DM_ASSISTANT_MAX_RETRIES: Joi.number()
    .integer()
    .min(1)
    .max(5)
    .default(3),
  CHAT_DM_ASSISTANT_LEASE_MS: Joi.number()
    .integer()
    .min(10000)
    .max(300000)
    .default(60000),
  CHAT_DM_ASSISTANT_POLL_INTERVAL_MS: Joi.number()
    .integer()
    .min(200)
    .max(60000)
    .default(1000),
  CHAT_DM_ASSISTANT_MAX_CONTEXT_MESSAGES: Joi.number()
    .integer()
    .min(1)
    .max(80)
    .default(80),
  CHAT_DM_ASSISTANT_MAX_CONTEXT_CHARS: Joi.number()
    .integer()
    .min(1000)
    .max(24000)
    .default(24000),
  GOOGLE_CLIENT_ID: Joi.string().allow('').optional(),
  GOOGLE_CLIENT_SECRET: Joi.string().allow('').optional(),
  GOOGLE_CALLBACK_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  PORT: Joi.number().integer().min(1).max(65535).default(3001),
  GATEWAY_PORT: Joi.number().integer().min(1).max(65535).default(3000),
  SERVICE_PORT: Joi.number().integer().min(1).max(65535).default(3001),
  IAM_SERVICE_URL: Joi.string().uri().default('http://127.0.0.1:3001'),
  MCP_SERVICE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .empty('')
    .optional(),
  MEETING_SERVICE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .empty('')
    .optional(),
  CAPTURE_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3002'),
  JIRA_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3003'),
  LIFECYCLE_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3004'),
  CHAT_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3005'),
  CHAT_ALLOWED_ORIGINS: Joi.string()
    .default('http://localhost:3000')
    .custom((value: string, helpers) => {
      const origins = value.split(',').map((origin) => origin.trim());
      const valid = origins.every((origin) => {
        try {
          const parsed = new URL(origin);
          return (
            ['http:', 'https:'].includes(parsed.protocol) &&
            parsed.origin === origin &&
            parsed.username === '' &&
            parsed.password === ''
          );
        } catch {
          return false;
        }
      });
      return valid ? value : helpers.error('any.invalid');
    }),
  CORS_ALLOWED_ORIGINS: Joi.string()
    .allow('')
    .default('')
    .custom((value: string, helpers) => {
      if (!value.trim()) return value;
      const origins = value.split(',').map((origin) => origin.trim());
      const valid = origins.every((origin) => {
        try {
          const parsed = new URL(origin);
          return (
            ['http:', 'https:'].includes(parsed.protocol) &&
            parsed.origin === origin &&
            parsed.username === '' &&
            parsed.password === ''
          );
        } catch {
          return false;
        }
      });
      return valid ? value : helpers.error('any.invalid');
    }),
  HANDOVER_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3006'),
  INGESTION_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3007'),
  NOTIFICATION_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:3008'),
  SAG_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://127.0.0.1:8000'),
  IAM_GATEWAY_SECRET: Joi.string().min(32).allow('').optional(),
  PLATFORM_SERVICE_OPS_SECRET: Joi.string().min(32).allow('').optional(),
  GATEWAY_TRUSTED_PROXY_CIDRS: Joi.string()
    .allow('')
    .default('')
    .custom((value: string, helpers) => {
      const valid = value.split(',').every((entry) => {
        const [address, prefix, extra] = entry.trim().split('/');
        const version = isIP(address);
        return (
          !extra &&
          version !== 0 &&
          (prefix === undefined ||
            (/^\d+$/.test(prefix) &&
              Number(prefix) <= (version === 4 ? 32 : 128)))
        );
      });
      return valid ? value : helpers.error('any.invalid');
    }),
  REDIS_HOST: Joi.string().hostname().default('127.0.0.1'),
  REDIS_PORT: Joi.number().integer().min(1).max(65535).default(6379),
  REDIS_MODE: Joi.string().valid('standalone', 'cluster').default('standalone'),
  REDIS_CLUSTER_NODES: Joi.string().allow('').optional(),
  REDIS_PASSWORD: Joi.string().allow('').optional(),
  INFRA_ENABLED: Joi.boolean().truthy('true').falsy('false').default(false),
  SERVICE_DATABASE: Joi.string()
    .valid(...Object.values(SERVICE_DATABASES))
    .optional(),
  MONGODB_URI: Joi.string().uri().default('mongodb://127.0.0.1:27017'),
  MONGODB_AUTO_INDEX: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  BULLMQ_PREFIX: Joi.string().default('continuum'),
  R2_ENDPOINT: Joi.string().uri().allow('').optional(),
  R2_BUCKET: Joi.string().allow('').optional(),
  R2_ACCESS_KEY_ID: Joi.string().allow('').optional(),
  R2_SECRET_ACCESS_KEY: Joi.string().allow('').optional(),
  R2_PRESIGNED_UPLOAD_TTL_SECONDS: Joi.number()
    .integer()
    .min(60)
    .max(3600)
    .default(900),
  R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: Joi.number()
    .integer()
    .min(30)
    .max(3600)
    .default(120),
  R2_SAG_INGEST_URL_TTL_SECONDS: Joi.number()
    .integer()
    .min(60)
    .max(7200)
    .default(1800),
  DOCUMENT_UPLOAD_TOKEN_SECRET: Joi.string()
    .trim()
    .min(16)
    .allow('')
    .optional(),
  KNOWLEDGE_OUTBOX_CONSUMER_ENABLED: Joi.string()
    .valid('true', 'false', '')
    .optional(),
  KNOWLEDGE_OUTBOX_ASYNC_HANDOFF: Joi.string()
    .valid('true', 'false', '')
    .optional(),
  INGESTION_WORKER_CONCURRENCY: Joi.number()
    .integer()
    .min(1)
    .max(64)
    .default(8),
  WORK_NOTE_LOCAL_STORAGE_DIR: Joi.string().allow('').optional(),
  AWS_REGION: Joi.string().allow('').optional(),
  CHAT_S3_BUCKET: Joi.string().allow('').optional(),
  AWS_ACCESS_KEY_ID: Joi.string().allow('').optional(),
  AWS_SECRET_ACCESS_KEY: Joi.string().allow('').optional(),
  BACKEND_TIMEOUT_MS: Joi.number().integer().min(100).max(30000).default(5000),
  CAPTURE_FILE_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1000)
    .max(600000)
    .default(120000),
  SAG_CHAT_STREAM_TIMEOUT_MS: Joi.number()
    .integer()
    .min(5000)
    .max(300000)
    .default(120000),
  SAG_LLM_TIMEOUT_MS: Joi.number()
    .integer()
    .min(5000)
    .max(300000)
    .default(90000),
  SAG_UNIVERSE_TIMEOUT_MS: Joi.number()
    .integer()
    .min(5000)
    .max(300000)
    .default(60000),
  AI_ENGINE_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  SERVICE_HOST: Joi.string().trim().allow('').optional(),
  MONGODB_MAX_POOL_SIZE: Joi.number().integer().min(2).max(100).default(15),
  METRICS_AUTH_TOKEN: Joi.string().trim().min(16).allow('').optional(),
  TASK_CURSOR_HMAC_SECRET: Joi.string().trim().min(16).allow('').optional(),
  PROJECT_HARD_DELETE_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  SAG_API_BASE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  SAG_BFF_SERVICE_TOKEN: Joi.string().trim().min(32).allow('').optional(),
  OPERATIONAL_IPC_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  OPERATIONAL_IPC_TRANSPORT: Joi.string()
    .valid('uds', 'tcp_loopback')
    .default('uds'),
  OPERATIONAL_IPC_SOCKET: Joi.string()
    .trim()
    .default('/run/continuum/ops.sock'),
  OPERATIONAL_IPC_HOST: Joi.string().trim().default('127.0.0.1'),
  OPERATIONAL_IPC_PORT: Joi.number().integer().min(1).max(65535).default(18940),
  OPERATIONAL_CAPABILITY_ENC_SECRET: Joi.string()
    .trim()
    .min(16)
    .allow('')
    .optional(),
  CONTINUUM_WEB_BASE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  SAG_WEB_BASE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  SWAGGER_ENABLED: Joi.boolean().truthy('true').falsy('false').default(false),
  MCP_LEGACY_MODE_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  MCP_CODEMODE_MAX_TOOL_CALLS: Joi.number()
    .integer()
    .min(1)
    .max(200)
    .default(30),
  MCP_CODEMODE_MAX_EXECUTES_PER_BATCH: Joi.number()
    .integer()
    .min(1)
    .max(25)
    .default(5),
  MCP_CODEMODE_MAX_CONCURRENT_GLOBAL: Joi.number()
    .integer()
    .min(1)
    .max(64)
    .default(8),
  MCP_CODEMODE_MAX_CONCURRENT_PER_ACTOR: Joi.number()
    .integer()
    .min(1)
    .max(16)
    .default(3),
  MCP_CODEMODE_MEMORY_MB: Joi.number().integer().min(4).max(128).default(16),
  MCP_CODEMODE_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1000)
    .max(60000)
    .default(15000),
  MCP_CODEMODE_MAX_OUTPUT_BYTES: Joi.number()
    .integer()
    .min(1024)
    .max(131072)
    .default(32768),
  MCP_CODEMODE_MAX_SINGLE_RESULT_BYTES: Joi.number()
    .integer()
    .min(1024)
    .max(65536)
    .default(16384),
  MCP_CODEMODE_MAX_CALL_CONCURRENCY: Joi.number()
    .integer()
    .min(1)
    .max(20)
    .default(5),
  WORKNOTE_SHARED_EDITOR_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  WORKNOTE_EDITOR_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  WORKNOTE_ASSESSMENT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  WORKNOTE_AGENT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  WORKNOTE_AGENT_FORMATTING_RECOVERY: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  WORKNOTE_SECURITY_GATEWAY_MODE: Joi.string()
    .trim()
    .lowercase()
    .valid('enforce', 'monitor', 'off')
    .default('enforce'),
  WORKNOTE_SECURITY_MAX_FINDINGS: Joi.number()
    .integer()
    .min(1)
    .max(500)
    .optional(),
  WORKNOTE_SECURITY_PLACEHOLDER_KEY: Joi.string()
    .trim()
    .min(16)
    .allow('')
    .optional(),
  WORKNOTE_SECURITY_INTERNAL_EMAIL_DOMAINS: Joi.string()
    .trim()
    .allow('')
    .optional(),
  WORKNOTE_PII_MASK_INTERNAL_EMAIL: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  WORKNOTE_HISTORY_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  WORKNOTE_HISTORY_MAX_NOTES: Joi.number().integer().min(1).max(20).optional(),
  WORKNOTE_HISTORY_CHAR_BUDGET: Joi.number()
    .integer()
    .min(200)
    .max(20000)
    .optional(),
  WORKNOTE_HISTORY_STALE_DAYS: Joi.number()
    .integer()
    .min(1)
    .max(365)
    .optional(),
  WORKNOTE_HISTORY_RELATED_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional(),
  WORKNOTE_HISTORY_MAX_RELATED_NOTES: Joi.number()
    .integer()
    .min(0)
    .max(10)
    .optional(),
  XKIRO_API_KEY: Joi.string().trim().allow('').optional(),
  XKIRO_MODEL: Joi.string()
    .pattern(/^[\w.-]+\/[\w.:-]+$/)
    .allow('')
    .optional(),
  WORK_REPORT_AI_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  WORK_REPORT_AI_LLM_BASE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  WORK_REPORT_AI_LLM_API_KEY: Joi.string().trim().allow('').optional(),
  WORK_REPORT_AI_LLM_MODEL: Joi.string().trim().max(120).allow('').optional(),
  WORK_REPORT_AI_EMBEDDING_BASE_URL: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .optional(),
  WORK_REPORT_AI_EMBEDDING_API_KEY: Joi.string().trim().allow('').optional(),
  WORK_REPORT_AI_EMBEDDING_MODEL: Joi.string()
    .trim()
    .max(120)
    .allow('')
    .optional(),
  WORK_REPORT_AI_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1000)
    .max(90000)
    .optional(),
  // Wave 4 AI product features (SHARED_AI_CONTRACT_V1 §7). Default OFF; the BE
  // flag is the security control (AiFeatureFlagsService → 404 AI_FEATURE_DISABLED).
  AI_KNOWLEDGE_SEARCH_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  AI_TASK_ASSISTANT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  AI_KNOWLEDGE_GAP_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  AI_KNOWLEDGE_GAP_EXPLANATION_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  AI_WORK_NOTE_ASSISTANT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  AI_WORK_REPORT_ASSISTANT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
  AI_HANDOVER_COPILOT_ENABLED: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .default(false),
}).unknown(true);

const INTERNAL_SERVICE_URL_KEYS = [
  'IAM_SERVICE_URL',
  'MCP_SERVICE_URL',
  'MEETING_SERVICE_URL',
  'CAPTURE_SERVICE_URL',
  'JIRA_SERVICE_URL',
  'LIFECYCLE_SERVICE_URL',
  'CHAT_SERVICE_URL',
  'HANDOVER_SERVICE_URL',
  'INGESTION_SERVICE_URL',
  'NOTIFICATION_SERVICE_URL',
  'SAG_SERVICE_URL',
  'SAG_API_BASE_URL',
  'TASK_SERVICE_URL',
] as const;

function normalizeLoopbackServiceUrl(
  value: string | undefined,
): string | undefined {
  if (!value) return value;
  const parsed = new URL(value);
  if (parsed.hostname.toLowerCase() !== 'localhost') {
    return value;
  }
  return value.replace(/^(https?:\/\/)localhost(?=[:/?#]|$)/i, '$1127.0.0.1');
}

export function validateEnvironment(
  environment: Record<string, unknown>,
): EnvironmentVariables {
  const result: Joi.ValidationResult<EnvironmentVariables> =
    environmentSchema.validate(environment, {
      abortEarly: false,
      convert: true,
    });

  if (result.error) {
    throw new Error(`Environment validation failed: ${result.error.message}`);
  }

  for (const key of INTERNAL_SERVICE_URL_KEYS) {
    const current = result.value[key];
    if (typeof current === 'string' && current.trim().length > 0) {
      result.value[key] = normalizeLoopbackServiceUrl(current.trim()) as never;
    }
  }

  const sagApiBaseUrl = result.value.SAG_API_BASE_URL?.trim();
  const sagServiceToken = result.value.SAG_BFF_SERVICE_TOKEN?.trim();
  if (Boolean(sagApiBaseUrl) !== Boolean(sagServiceToken)) {
    throw new Error(
      'Environment validation failed: SAG_API_BASE_URL and SAG_BFF_SERVICE_TOKEN must be configured together.',
    );
  }
  if (sagApiBaseUrl) {
    const sagUrl = new URL(sagApiBaseUrl);
    if (sagUrl.search || sagUrl.hash || sagUrl.username || sagUrl.password) {
      throw new Error(
        'Environment validation failed: SAG_API_BASE_URL must not contain credentials, query parameters, or fragments.',
      );
    }
  }
  for (const [name, value] of [
    ['CONTINUUM_WEB_BASE_URL', result.value.CONTINUUM_WEB_BASE_URL],
    ['SAG_WEB_BASE_URL', result.value.SAG_WEB_BASE_URL],
  ] as const) {
    if (!value) continue;
    const url = new URL(value);
    if (
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      throw new Error(
        `Environment validation failed: ${name} must be an origin URL.`,
      );
    }
    if (result.value.NODE_ENV === 'production' && url.protocol !== 'https:') {
      throw new Error(
        `Environment validation failed: ${name} must use HTTPS in production.`,
      );
    }
  }

  const googleSettings = [
    result.value.GOOGLE_CLIENT_ID,
    result.value.GOOGLE_CLIENT_SECRET,
    result.value.GOOGLE_CALLBACK_URL,
  ];
  const configuredGoogleSettings = googleSettings.filter(
    (value) => typeof value === 'string' && value.length > 0,
  ).length;
  if (configuredGoogleSettings > 0 && configuredGoogleSettings < 3) {
    throw new Error(
      'Environment validation failed: Google OAuth requires client ID, client secret, and callback URL.',
    );
  }
  if (
    result.value.NODE_ENV === 'production' &&
    configuredGoogleSettings === 3 &&
    !result.value.GOOGLE_CALLBACK_URL?.startsWith('https://')
  ) {
    throw new Error(
      'Environment validation failed: GOOGLE_CALLBACK_URL must use HTTPS in production.',
    );
  }

  if (
    result.value.NODE_ENV === 'production' &&
    result.value.WORKNOTE_SECURITY_GATEWAY_MODE === 'off'
  ) {
    throw new Error(
      'Environment validation failed: WORKNOTE_SECURITY_GATEWAY_MODE cannot be "off" in production.',
    );
  }

  if (result.value.CHAT_DM_ASSISTANT_WORKER_ENABLED === undefined) {
    result.value.CHAT_DM_ASSISTANT_WORKER_ENABLED =
      result.value.CHAT_DM_ASSISTANT_ENABLED;
  }

  return result.value;
}
