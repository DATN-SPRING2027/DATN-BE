import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedIdentity } from '../services/iam/application/authentication/authentication.application.service';
import type { McpKeyScopeMode } from '../services/iam/application/mcp-api-keys/mcp-api-key.types';
import {
  executeQuickJsCode,
  McpSandboxToolError,
} from './mcp-codemode.sandbox';
import { sanitizeAndRedactValue } from './mcp-redaction';
import { McpToolsService } from './mcp-tools.service';
import type {
  McpCallContext,
  McpPublicToolView,
  McpToolAnnotations,
  McpToolCallResult,
  McpToolDefinition,
} from './mcp.types';

const META_TOOL_NAMES = new Set(['search_tools', 'execute_code']);

interface ConcurrencyWaiter {
  actorKey: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractResultPayload(res: McpToolCallResult): unknown {
  if (res.structuredContent !== undefined) {
    return res.structuredContent;
  }
  const firstText = res.content?.[0]?.text;
  if (typeof firstText === 'string') {
    try {
      return JSON.parse(firstText) as unknown;
    } catch {
      return firstText;
    }
  }
  return null;
}

function inferToolCategory(name: string): string {
  if (name.includes('project')) return 'projects';
  if (name.includes('task')) return 'tasks';
  if (name.includes('sprint')) return 'sprints';
  if (name.includes('work_note') || name.includes('work_report')) {
    return 'work_notes';
  }
  if (name.includes('document')) return 'documents';
  if (name.includes('handover')) return 'handovers';
  if (name.includes('knowledge')) return 'ai_knowledge';
  if (name.includes('chat')) return 'chat';
  if (name.includes('notification')) return 'notifications';
  return 'context';
}

function buildCompactSignature(tool: McpToolDefinition): string {
  const schema = tool.inputSchema as {
    properties?: Record<string, unknown>;
    required?: unknown;
  };
  const props = isPlainRecord(schema.properties) ? schema.properties : {};
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (item): item is string => typeof item === 'string',
        )
      : [],
  );
  const argList = Object.keys(props).map((key) =>
    requiredSet.has(key) ? key : `${key}?`,
  );
  return `${tool.name}({ ${argList.join(', ')} }) [${tool.requiredScope}]`;
}

function annotationsForExecuteCode(scope: McpKeyScopeMode): McpToolAnnotations {
  if (scope === 'READ_ONLY') {
    return {
      title: 'Execute JavaScript Code (Read-Only Scope)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
  }
  if (scope === 'READ_WRITE') {
    return {
      title: 'Execute JavaScript Code (Read/Write Scope)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    };
  }
  return {
    title: 'Execute JavaScript Code (Full Operations Scope)',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  };
}

@Injectable()
export class McpCodeModeService {
  private globalActive = 0;
  private readonly actorActive = new Map<string, number>();
  private readonly waiters: ConcurrencyWaiter[] = [];

  constructor(
    private readonly toolsService: McpToolsService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getNumberLimit(
    key: string,
    fallback: number,
    min: number,
    max: number,
  ): number {
    const raw = this.configService?.get<unknown>(key);
    const parsed =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim().length > 0
          ? Number(raw)
          : fallback;
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(parsed)));
  }

  isLegacyModeEnabled(): boolean {
    const raw = this.configService?.get<unknown>('MCP_LEGACY_MODE_ENABLED');
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
      return raw.trim().toLowerCase() === 'true';
    }
    return false;
  }

  getMaxExecutesPerBatch(): number {
    return this.getNumberLimit('MCP_CODEMODE_MAX_EXECUTES_PER_BATCH', 5, 1, 25);
  }

  renderInstructions(actor?: AuthenticatedIdentity): string {
    const toolCount = actor
      ? this.toolsService.listToolDefinitionsForActor(actor).length
      : 36;
    return [
      'Continuum AI MCP Server (Cloudflare CodeMode / QuickJS-WASM Sandbox).',
      `Exposes 2 meta-tools (search_tools, execute_code) unlocking ${toolCount} scoped Continuum operations across projects, tasks, sprints, work notes/reports, documents, handovers, chat, notifications, and SAG knowledge.`,
      '1. Call search_tools({ query: "" }) or search_tools({ query: "task", scope: "READ_WRITE" }) to inspect exact JSON Schemas for tools authorized for your key.',
      '2. Call execute_code({ code: "..." }) running async JavaScript inside an isolated QuickJS runtime using `await callTool(name, args)` (or `call_tool`), `Promise.all(...)`, and ending with `return <value>;`.',
      'Every call inside execute_code enforces live RBAC, project allowlists, scope escalation checks, and secret redaction.',
    ].join(' ');
  }

  listMetaTools(actor: AuthenticatedIdentity): McpPublicToolView[] {
    const effectiveScope = this.toolsService.getEffectiveScope(actor);
    const authorized = this.toolsService.listToolDefinitionsForActor(actor);
    const categorySummary = [
      ...new Set(authorized.map((t) => inferToolCategory(t.name))),
    ].join(', ');

    return [
      {
        name: 'search_tools',
        description: `Discover Continuum operational and knowledge tools authorized for this API key (${authorized.length} currently permitted across: ${categorySummary}). Pass empty query "" to list all permitted tools with full JSON Schemas.`,
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: {
              type: 'string',
              description:
                'Keyword, domain, or tool name fragment (e.g. "task", "sprint", "knowledge", "handover"). Pass "" or omit to view all permitted tools.',
            },
            scope: {
              type: 'string',
              enum: ['ALL', 'READ_ONLY', 'READ_WRITE', 'FULL_OPERATIONS'],
              description: 'Optional filter by required key scope tier.',
            },
            category: {
              type: 'string',
              description:
                'Optional domain filter (projects, tasks, sprints, work_notes, documents, handovers, ai_knowledge, chat, notifications, context).',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: 'Maximum tools to return (default 50).',
            },
          },
        },
        annotations: {
          title: 'Search Authorized Continuum Tools',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      {
        name: 'execute_code',
        description: `Run isolated async JavaScript inside a per-request QuickJS-WASM sandbox against authorized Continuum tools via \`await callTool(name, args)\` (or \`call_tool\`). Supports \`Promise.all(...)\`, bounded \`console.log(...)\`, and must end with \`return <result>;\`. Active key scope: ${effectiveScope} (${authorized.length} underlying tools permitted).`,
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: {
            code: {
              type: 'string',
              minLength: 1,
              maxLength: 32768,
              description:
                'Async JavaScript body using `await callTool(name, args)` and ending with `return <jsonValue>;`.',
            },
          },
        },
        annotations: annotationsForExecuteCode(effectiveScope),
      },
    ];
  }

  searchTools(
    actor: AuthenticatedIdentity,
    rawArgs: unknown,
  ): McpToolCallResult {
    if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
      return this.invalidArgsResult(
        'search_tools arguments must be a JSON object when provided.',
      );
    }
    const args = rawArgs ?? {};
    const allowedKeys = new Set(['query', 'scope', 'category', 'limit']);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) {
        return this.invalidArgsResult(
          `Unknown argument '${key}' for search_tools.`,
        );
      }
    }

    const query =
      typeof args.query === 'string'
        ? args.query.trim()
        : args.query === undefined
          ? ''
          : null;
    if (query === null) {
      return this.invalidArgsResult("'query' must be a string.");
    }

    const scopeFilter =
      typeof args.scope === 'string' ? args.scope.trim().toUpperCase() : 'ALL';
    if (
      !['ALL', 'READ_ONLY', 'READ_WRITE', 'FULL_OPERATIONS'].includes(
        scopeFilter,
      )
    ) {
      return this.invalidArgsResult(
        "'scope' must be one of ALL, READ_ONLY, READ_WRITE, FULL_OPERATIONS.",
      );
    }

    const categoryFilter =
      typeof args.category === 'string'
        ? args.category.trim().toLowerCase()
        : '';

    let limit = 50;
    if (args.limit !== undefined) {
      if (
        typeof args.limit !== 'number' ||
        !Number.isInteger(args.limit) ||
        args.limit < 1 ||
        args.limit > 50
      ) {
        return this.invalidArgsResult(
          "'limit' must be an integer between 1 and 50.",
        );
      }
      limit = args.limit;
    }

    const authorized = this.toolsService.listToolDefinitionsForActor(actor);
    const basePool = authorized.filter((tool) => {
      if (scopeFilter !== 'ALL' && tool.requiredScope !== scopeFilter) {
        return false;
      }
      if (categoryFilter && inferToolCategory(tool.name) !== categoryFilter) {
        return false;
      }
      return true;
    });

    const tokens = query
      .toLowerCase()
      .replace(/_/g, ' ')
      .split(/\s+/)
      .filter(Boolean);

    let matched = basePool;
    let exactMatchFound = true;
    if (tokens.length > 0) {
      const scored = basePool
        .map((tool) => {
          const schemaText = JSON.stringify(tool.inputSchema).toLowerCase();
          const nameLower = tool.name.toLowerCase();
          const descLower = tool.description.toLowerCase();
          const cat = inferToolCategory(tool.name);
          let score = 0;
          for (const token of tokens) {
            if (nameLower === token) score += 25;
            else if (nameLower.includes(token)) score += 12;
            else if (cat.includes(token) || descLower.includes(token))
              score += 6;
            else if (schemaText.includes(token)) score += 3;
          }
          return { tool, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);

      if (scored.length > 0) {
        matched = scored.map((entry) => entry.tool);
      } else {
        exactMatchFound = false;
        matched = basePool;
      }
    }

    const sliced = matched.slice(0, limit);
    const items = sliced.map((tool) => ({
      name: tool.name,
      category: inferToolCategory(tool.name),
      requiredScope: tool.requiredScope,
      signature: buildCompactSignature(tool),
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }));

    const payload = {
      totalAuthorized: authorized.length,
      returnedCount: items.length,
      exactMatchFound,
      note: exactMatchFound
        ? undefined
        : `No narrow keyword match for "${query}"; returning available authorized tools instead.`,
      tools: items,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }

  async executeCode(
    ctx: McpCallContext,
    rawArgs: unknown,
  ): Promise<McpToolCallResult> {
    if (!isPlainRecord(rawArgs)) {
      return this.invalidArgsResult(
        'execute_code arguments must be a JSON object containing "code".',
      );
    }
    const allowedKeys = new Set(['code']);
    for (const key of Object.keys(rawArgs)) {
      if (!allowedKeys.has(key)) {
        return this.invalidArgsResult(
          `Unknown argument '${key}' for execute_code.`,
        );
      }
    }
    const code = typeof rawArgs.code === 'string' ? rawArgs.code.trim() : '';
    if (!code) {
      return this.invalidArgsResult(
        "Parameter 'code' is required and must be a non-empty string.",
      );
    }
    if (code.length > 32768) {
      return this.invalidArgsResult(
        "Parameter 'code' exceeds maximum length of 32768 characters.",
      );
    }

    const timeoutMs = this.getNumberLimit(
      'MCP_CODEMODE_TIMEOUT_MS',
      15000,
      1000,
      60000,
    );
    const memoryMb = this.getNumberLimit('MCP_CODEMODE_MEMORY_MB', 16, 4, 128);
    const maxOutputBytes = this.getNumberLimit(
      'MCP_CODEMODE_MAX_OUTPUT_BYTES',
      32768,
      1024,
      131072,
    );
    const maxSingleResultBytes = this.getNumberLimit(
      'MCP_CODEMODE_MAX_SINGLE_RESULT_BYTES',
      16384,
      1024,
      65536,
    );
    const maxToolCalls = this.getNumberLimit(
      'MCP_CODEMODE_MAX_TOOL_CALLS',
      30,
      1,
      200,
    );
    const maxCallConcurrency = this.getNumberLimit(
      'MCP_CODEMODE_MAX_CALL_CONCURRENCY',
      5,
      1,
      20,
    );

    const actorKey = `${ctx.actor.organizationId}:${ctx.actor.id}`;
    try {
      await this.acquireSlot(actorKey, timeoutMs);
    } catch {
      const busyPayload = {
        status: 'timeout',
        code: 'MCP_CODEMODE_BUSY',
        message: `Concurrency limit reached waiting for sandbox slot after ${timeoutMs}ms.`,
      };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(busyPayload, null, 2) }],
        structuredContent: busyPayload,
      };
    }

    try {
      const outcome = await executeQuickJsCode({
        code,
        limits: {
          timeoutMs,
          memoryMb,
          maxOutputBytes,
          maxSingleResultBytes,
          maxToolCalls,
          maxCallConcurrency,
        },
        callTool: async (toolName, toolArgs) => {
          const cleanName = toolName.trim();
          if (META_TOOL_NAMES.has(cleanName)) {
            throw new McpSandboxToolError(
              `Meta-tool '${cleanName}' cannot be invoked recursively from inside execute_code.`,
              'MCP_META_TOOL_RECURSION',
            );
          }
          const result = await this.toolsService.callTool(
            ctx,
            cleanName,
            toolArgs,
          );
          const payload = sanitizeAndRedactValue(extractResultPayload(result));
          if (result.isError) {
            const errObj = isPlainRecord(payload) ? payload : {};
            const errCode =
              typeof errObj.code === 'string' ? errObj.code : 'MCP_TOOL_ERROR';
            const errMsg =
              typeof errObj.message === 'string'
                ? errObj.message
                : `Tool '${cleanName}' failed.`;
            throw new McpSandboxToolError(errMsg, errCode, errObj);
          }
          return payload;
        },
      });

      if (outcome.status === 'ok') {
        const structured: Record<string, unknown> = {
          status: 'ok',
          result: outcome.result,
          toolsCalled: outcome.toolsCalled,
          toolCallCount: outcome.toolsCalled.length,
          elapsedMs: outcome.elapsedMs,
        };
        if (outcome.stdout) {
          structured.stdout = outcome.stdout;
        }
        return {
          content: [
            { type: 'text', text: JSON.stringify(structured, null, 2) },
          ],
          structuredContent: structured,
        };
      }

      const derivedCode =
        outcome.lastToolError?.code ??
        (outcome.status === 'timeout'
          ? 'MCP_SANDBOX_TIMEOUT'
          : outcome.status === 'syntax_error'
            ? 'MCP_SANDBOX_SYNTAX_ERROR'
            : outcome.status === 'output_too_large'
              ? 'MCP_SANDBOX_OUTPUT_TOO_LARGE'
              : 'MCP_SANDBOX_RUNTIME_ERROR');

      const errPayload: Record<string, unknown> = {
        status: outcome.status,
        code: derivedCode,
        errorType: outcome.errorType,
        message: outcome.errorMessage ?? 'Sandbox execution failed.',
        toolsCalled: outcome.toolsCalled,
        toolCallCount: outcome.toolsCalled.length,
        elapsedMs: outcome.elapsedMs,
      };
      if (outcome.errorDetails !== undefined) {
        errPayload.details = outcome.errorDetails;
      }
      if (outcome.stdout) {
        errPayload.stdout = outcome.stdout;
      }
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload, null, 2) }],
        structuredContent: errPayload,
      };
    } finally {
      this.releaseSlot(actorKey);
    }
  }

  private invalidArgsResult(message: string): McpToolCallResult {
    const payload = {
      code: 'MCP_INVALID_ARGUMENTS',
      message,
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }

  private canEnter(actorKey: string): boolean {
    const maxGlobal = this.getNumberLimit(
      'MCP_CODEMODE_MAX_CONCURRENT_GLOBAL',
      8,
      1,
      64,
    );
    const maxPerActor = this.getNumberLimit(
      'MCP_CODEMODE_MAX_CONCURRENT_PER_ACTOR',
      3,
      1,
      16,
    );
    return (
      this.globalActive < maxGlobal &&
      (this.actorActive.get(actorKey) ?? 0) < maxPerActor
    );
  }

  private enterSlot(actorKey: string): void {
    this.globalActive += 1;
    this.actorActive.set(actorKey, (this.actorActive.get(actorKey) ?? 0) + 1);
  }

  private acquireSlot(actorKey: string, timeoutMs: number): Promise<void> {
    if (this.canEnter(actorKey)) {
      this.enterSlot(actorKey);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: ConcurrencyWaiter = {
        actorKey,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        waiter.reject(new Error('Sandbox slot acquire timeout'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  private releaseSlot(actorKey: string): void {
    this.globalActive = Math.max(0, this.globalActive - 1);
    const current = (this.actorActive.get(actorKey) ?? 1) - 1;
    if (current <= 0) {
      this.actorActive.delete(actorKey);
    } else {
      this.actorActive.set(actorKey, current);
    }

    for (let i = 0; i < this.waiters.length; i += 1) {
      const candidate = this.waiters[i];
      if (this.canEnter(candidate.actorKey)) {
        this.waiters.splice(i, 1);
        this.enterSlot(candidate.actorKey);
        candidate.resolve();
        return;
      }
    }
  }
}
