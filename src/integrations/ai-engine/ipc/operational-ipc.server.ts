import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MCP_TOOLS_CATALOG } from '../../../mcp/mcp-tools.catalog';
import { McpToolsService } from '../../../mcp/mcp-tools.service';
import { validateMcpToolArguments } from '../../../mcp/mcp-schema-validator';
import type { McpCallContext, McpToolDefinition } from '../../../mcp/mcp.types';
import {
  AuthenticationApplicationService,
  type AuthenticatedIdentity,
} from '../../../services/iam/application/authentication/authentication.application.service';
import { ProjectService } from '../../../services/iam/application/projects/project.service';
import {
  RunCapabilityStore,
  type ResolvedRunCapability,
} from '../run-capability.store';
import {
  encodeIpcFrame,
  IpcFrameDecoder,
  IpcFrameError,
  MAX_IPC_FRAME_BYTES,
} from './ipc-frame.codec';
import {
  buildOperationalCatalogPayload,
  effectiveOperationalWritePolicy,
  OPERATIONAL_TOOL_DENYLIST,
  ROOM_VOICE_PERSONAL_TOOL_DENYLIST,
} from './operational-catalog.helpers';
import {
  ProposalStore,
  ProposalStoreError,
  type StagedWriteOperation,
} from './proposal.store';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_BATCH_CALLS = 20;
const MAX_STAGED_WRITES = 20;
const SCOPE_TIER_RANK: Readonly<Record<string, number>> = {
  READ_ONLY: 0,
  READ_WRITE: 1,
  FULL_OPERATIONS: 2,
};

function requiredScopeForWrite(
  def: McpToolDefinition,
  args: Record<string, unknown>,
): 'READ_ONLY' | 'READ_WRITE' | 'FULL_OPERATIONS' {
  if (def.name === 'continuum_save_work_report_draft' && args.submit === true) {
    return 'FULL_OPERATIONS';
  }
  if (
    def.name === 'continuum_notifications' &&
    (args.action === 'MARK_READ' || args.action === 'MARK_ALL_READ')
  ) {
    return 'READ_WRITE';
  }
  return def.requiredScope;
}

interface IpcRequestFrame {
  v?: unknown;
  id?: unknown;
  op?: unknown;
  cap?: unknown;
  depth?: unknown;
  calls?: unknown;
  writes?: unknown;
  writes_override?: unknown;
  thread_id?: unknown;
  summary?: unknown;
  proposal_id?: unknown;
}

interface IpcErrorPayload {
  code: string;
  message: string;
  retryable?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

@Injectable()
export class OperationalIpcServer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OperationalIpcServer.name);
  private readonly toolMap = new Map<string, McpToolDefinition>(
    MCP_TOOLS_CATALOG.map((tool) => [tool.name, tool]),
  );
  private server: net.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private boundSocketPath: string | null = null;
  private boundPort = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly capabilities: RunCapabilityStore,
    private readonly proposals: ProposalStore,
    private readonly mcpTools: McpToolsService,
    private readonly auth: AuthenticationApplicationService,
    @Optional() private readonly projects?: ProjectService,
  ) {}

  async onModuleInit(): Promise<void> {
    const enabled =
      this.config.get<boolean>('OPERATIONAL_IPC_ENABLED') === true;
    if (!enabled) {
      return;
    }
    await this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  getListeningPort(): number {
    return this.boundPort;
  }

  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    const transport = (
      this.config.get<string>('OPERATIONAL_IPC_TRANSPORT') ?? 'uds'
    ).trim();
    const nodeEnv = (
      this.config.get<string>('NODE_ENV') ?? 'development'
    ).trim();

    if (transport === 'tcp_loopback') {
      if (nodeEnv === 'production') {
        throw new Error(
          'OPERATIONAL_IPC_TRANSPORT=tcp_loopback is forbidden in production; use uds.',
        );
      }
      const host = (
        this.config.get<string>('OPERATIONAL_IPC_HOST') ?? '127.0.0.1'
      ).trim();
      if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
        throw new Error(
          `OPERATIONAL_IPC_HOST must be a loopback address, received '${host}'.`,
        );
      }
      const port = Number(
        this.config.get<number>('OPERATIONAL_IPC_PORT') ?? 18940,
      );
      await this.listenTcp(host, port);
      return;
    }

    if (transport === 'uds') {
      const socketPath = (
        this.config.get<string>('OPERATIONAL_IPC_SOCKET') ??
        '/run/continuum/ops.sock'
      ).trim();
      if (!socketPath) {
        throw new Error(
          'OPERATIONAL_IPC_SOCKET is required when transport=uds.',
        );
      }
      await this.listenUds(socketPath);
      return;
    }

    throw new Error(`Unsupported OPERATIONAL_IPC_TRANSPORT: '${transport}'`);
  }

  private async listenTcp(host: string, port: number): Promise<void> {
    const server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    this.boundPort = addr && typeof addr === 'object' ? addr.port : port;
    this.server = server;
    this.logger.log(
      `OperationalIpcServer listening on tcp://${host}:${this.boundPort}`,
    );
  }

  private async listenUds(socketPath: string): Promise<void> {
    const dir = path.dirname(socketPath);
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.unlinkSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    const server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    fs.chmodSync(socketPath, 0o660);
    this.boundSocketPath = socketPath;
    this.server = server;
    this.logger.log(
      `OperationalIpcServer listening on uds://${socketPath} (0660)`,
    );
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (this.boundSocketPath) {
      try {
        fs.unlinkSync(this.boundSocketPath);
      } catch {
        // Ignore missing socket on cleanup
      }
      this.boundSocketPath = null;
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.activeSockets.add(socket);
    socket.once('close', () => {
      this.activeSockets.delete(socket);
    });
    const decoder = new IpcFrameDecoder((raw) => {
      void this.dispatchFrame(raw, socket);
    }, MAX_IPC_FRAME_BYTES);

    socket.on('data', (chunk: Buffer) => {
      try {
        decoder.push(chunk);
      } catch (error) {
        const code =
          error instanceof IpcFrameError ? error.code : 'IPC_PROTOCOL_ERROR';
        this.logger.warn(
          `Closing operational IPC socket due to frame error [${code}]: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        socket.destroy();
      }
    });

    socket.on('error', (error) => {
      this.logger.debug(`Operational IPC socket error: ${error.message}`);
    });
  }

  private writeResponse(
    socket: net.Socket,
    payload: Record<string, unknown>,
  ): void {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    try {
      socket.write(encodeIpcFrame(payload, MAX_IPC_FRAME_BYTES));
    } catch (error) {
      const id = typeof payload.id === 'string' ? payload.id : '';
      const fallback = encodeIpcFrame(
        this.errResp(
          id,
          'IPC_FRAME_TOO_LARGE',
          error instanceof Error
            ? error.message
            : 'Response exceeded 1 MiB frame cap',
        ),
        MAX_IPC_FRAME_BYTES,
      );
      socket.write(fallback);
    }
  }

  private errResp(
    id: string,
    code: string,
    message: string,
    retryable = false,
  ): Record<string, unknown> {
    const error: IpcErrorPayload = { code, message, retryable };
    return { v: 1, id, ok: false, error };
  }

  private async dispatchFrame(raw: unknown, socket: net.Socket): Promise<void> {
    const req = (isPlainObject(raw) ? raw : {}) as IpcRequestFrame;
    const id = typeof req.id === 'string' ? req.id : '';
    try {
      const response = await this.handleFrame(req, id);
      this.writeResponse(socket, response);
    } catch (error) {
      this.logger.error(
        `Unhandled operational IPC error for op=${String(req.op)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.writeResponse(
        socket,
        this.errResp(
          id,
          'IPC_INTERNAL_ERROR',
          'Internal operational IPC failure.',
        ),
      );
    }
  }

  private async resolveScopedCallContext(
    capToken: string,
    requestId: string,
  ): Promise<
    | { ok: true; resolvedCap: ResolvedRunCapability; mcpCtx: McpCallContext }
    | { ok: false; code: string; message: string }
  > {
    const resolvedCap = await this.capabilities.resolve(capToken);
    if (!resolvedCap) {
      return {
        ok: false,
        code: 'CAPABILITY_INVALID',
        message: 'Run capability is missing, invalid, or expired.',
      };
    }

    let liveIdentity: AuthenticatedIdentity;
    try {
      liveIdentity = await this.auth.getCurrentIdentity(
        resolvedCap.authorizationHeader,
        resolvedCap.cookieHeader,
      );
    } catch {
      return {
        ok: false,
        code: 'CAPABILITY_AUTH_REVOKED',
        message: 'Actor session is no longer active or authorized.',
      };
    }

    if (
      liveIdentity.id !== resolvedCap.actorId ||
      liveIdentity.organizationId !== resolvedCap.organizationId
    ) {
      return {
        ok: false,
        code: 'CAPABILITY_IDENTITY_MISMATCH',
        message: 'Resolved actor identity does not match capability scope.',
      };
    }

    // P0 #1: Never elevate an MCP API key's scope or widen its allowedProjectIds.
    const effectiveScope = liveIdentity.mcpGrant?.scope ?? 'FULL_OPERATIONS';
    let effectiveAllowedProjectIds = [...resolvedCap.allowedProjectIds];
    if (Array.isArray(liveIdentity.mcpGrant?.allowedProjectIds)) {
      const liveSet = new Set(
        liveIdentity.mcpGrant.allowedProjectIds.map((id) => id.toLowerCase()),
      );
      effectiveAllowedProjectIds = effectiveAllowedProjectIds.filter((id) =>
        liveSet.has(id.toLowerCase()),
      );
    }

    const scopedActor: AuthenticatedIdentity = {
      ...liveIdentity,
      mcpGrant: {
        keyId: liveIdentity.mcpGrant?.keyId ?? 'operational-ipc',
        scope: effectiveScope,
        allowedProjectIds: effectiveAllowedProjectIds,
      },
    };

    const mcpCtx: McpCallContext = {
      actor: scopedActor,
      authorizationHeader: resolvedCap.authorizationHeader,
      cookieHeader: resolvedCap.cookieHeader,
      requestId,
    };
    return {
      ok: true,
      resolvedCap: {
        ...resolvedCap,
        allowedProjectIds: effectiveAllowedProjectIds,
      },
      mcpCtx,
    };
  }

  private isProjectInScope(
    allowedProjectIds: string[],
    args: Record<string, unknown>,
  ): boolean {
    if (typeof args.projectId !== 'string' || !args.projectId.trim()) {
      return true;
    }
    const target = args.projectId.trim().toLowerCase();
    return allowedProjectIds.some((id) => id.toLowerCase() === target);
  }

  private async preflightWrites(
    mcpCtx: McpCallContext,
    allowedProjectIds: string[],
    writes: StagedWriteOperation[],
    voiceScope?: 'ROOM' | 'PRIVATE',
  ): Promise<{
    ok: boolean;
    items: Array<{
      name: string;
      ok: boolean;
      preview?: Record<string, unknown>;
      error?: { code: string; message: string };
    }>;
  }> {
    const items: Array<{
      name: string;
      ok: boolean;
      preview?: Record<string, unknown>;
      error?: { code: string; message: string };
    }> = [];

    for (const write of writes) {
      if (
        voiceScope === 'ROOM' &&
        ROOM_VOICE_PERSONAL_TOOL_DENYLIST.has(write.name)
      ) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: 'SCOPE_NOT_ALLOWED_IN_ROOM_VOICE',
            message: `Tool '${write.name}' accesses private personal data and cannot run in shared ROOM voice mode.`,
          },
        });
        continue;
      }
      if (OPERATIONAL_TOOL_DENYLIST.has(write.name)) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: 'TOOL_DENIED',
            message: `Tool '${write.name}' is denied on the operational plane.`,
          },
        });
        continue;
      }
      const def = this.toolMap.get(write.name);
      if (!def) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: 'UNKNOWN_TOOL',
            message: `Unknown tool: ${write.name}`,
          },
        });
        continue;
      }
      const validation = validateMcpToolArguments(
        write.name,
        def.inputSchema,
        write.args,
      );
      if (!validation.ok) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: String(validation.error.code ?? 'VALIDATION_FAILED'),
            message: String(
              validation.error.message ?? 'Invalid write arguments.',
            ),
          },
        });
        continue;
      }
      const validatedArgs = validation.args;
      const actorScope = mcpCtx.actor.mcpGrant?.scope ?? 'FULL_OPERATIONS';
      const neededScope = requiredScopeForWrite(def, validatedArgs);
      if (
        (SCOPE_TIER_RANK[actorScope] ?? 0) < (SCOPE_TIER_RANK[neededScope] ?? 2)
      ) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: 'MCP_SCOPE_FORBIDDEN',
            message: `Tool '${write.name}' requires '${neededScope}' scope, but current session has '${actorScope}'.`,
          },
        });
        continue;
      }

      // Reject org-wide-only mutations when capability is project-scoped (mirrors McpToolsService)
      if (
        Array.isArray(mcpCtx.actor.mcpGrant?.allowedProjectIds) &&
        (write.name === 'continuum_create_project' ||
          (write.name === 'continuum_notifications' &&
            validatedArgs.action === 'MARK_ALL_READ'))
      ) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: 'MCP_SCOPE_FORBIDDEN',
            message: `Tool '${write.name}' is organization-wide and cannot run under a project-scoped run capability.`,
          },
        });
        continue;
      }

      if (!this.isProjectInScope(allowedProjectIds, validatedArgs)) {
        items.push({
          name: write.name,
          ok: false,
          error: {
            code: 'PROJECT_SCOPE_FORBIDDEN',
            message: `Project '${String(validatedArgs.projectId)}' is outside this run capability scope.`,
          },
        });
        continue;
      }

      // Live project access & active status check when ProjectService is wired
      if (
        this.projects &&
        typeof validatedArgs.projectId === 'string' &&
        validatedArgs.projectId.trim()
      ) {
        try {
          const project = await this.projects.get(
            mcpCtx.actor,
            validatedArgs.projectId.trim(),
          );
          if (project.status !== 'ACTIVE') {
            items.push({
              name: write.name,
              ok: false,
              error: {
                code: 'PROJECT_INACTIVE',
                message: `Project '${validatedArgs.projectId}' is not active.`,
              },
            });
            continue;
          }
        } catch (error) {
          items.push({
            name: write.name,
            ok: false,
            error: {
              code: 'PROJECT_ACCESS_DENIED',
              message:
                error instanceof Error
                  ? error.message
                  : 'Actor lacks live access to target project.',
            },
          });
          continue;
        }
      }

      const policy = effectiveOperationalWritePolicy(def, validatedArgs);
      items.push({
        name: write.name,
        ok: true,
        preview: {
          tool: write.name,
          policy,
          projectId: validatedArgs.projectId ?? null,
          argsSummary: Object.keys(validatedArgs),
        },
      });
    }

    return { ok: items.every((item) => item.ok), items };
  }

  private async handleFrame(
    req: IpcRequestFrame,
    id: string,
  ): Promise<Record<string, unknown>> {
    if (req.v !== 1 || typeof req.op !== 'string') {
      return this.errResp(
        id,
        'IPC_PROTOCOL_ERROR',
        'Frame must specify v=1 and op.',
      );
    }
    if (
      req.depth !== undefined &&
      (typeof req.depth !== 'number' ||
        !Number.isInteger(req.depth) ||
        req.depth !== 0)
    ) {
      const depthLabel =
        typeof req.depth === 'number' ||
        typeof req.depth === 'string' ||
        typeof req.depth === 'boolean'
          ? String(req.depth)
          : typeof req.depth;
      return this.errResp(
        id,
        'RECURSION_DEPTH_EXCEEDED',
        `Operational IPC call depth '${depthLabel}' is invalid or exceeds ceiling 0.`,
      );
    }

    if (req.op === 'catalog.get') {
      const catalog = buildOperationalCatalogPayload();
      return { v: 1, id, ok: true, hash: catalog.hash, tools: catalog.tools };
    }

    const capToken = typeof req.cap === 'string' ? req.cap : '';
    const authRes = await this.resolveScopedCallContext(capToken, id);
    if (!authRes.ok) {
      return this.errResp(id, authRes.code, authRes.message);
    }
    const { resolvedCap, mcpCtx } = authRes;

    if (req.op === 'tools.call_batch') {
      if (!Array.isArray(req.calls) || req.calls.length > MAX_BATCH_CALLS) {
        return this.errResp(
          id,
          'INVALID_BATCH',
          `calls must be an array of at most ${MAX_BATCH_CALLS} read calls.`,
        );
      }

      const results = await Promise.all(
        req.calls.map(async (rawCall) => {
          if (!isPlainObject(rawCall) || typeof rawCall.name !== 'string') {
            return {
              ok: false,
              error: {
                code: 'INVALID_CALL',
                message: 'Each call must include name.',
              },
            };
          }
          const toolName = rawCall.name.trim();
          const toolArgs = isPlainObject(rawCall.args) ? rawCall.args : {};

          if (
            resolvedCap.voiceScope === 'ROOM' &&
            ROOM_VOICE_PERSONAL_TOOL_DENYLIST.has(toolName)
          ) {
            return {
              ok: false,
              error: {
                code: 'SCOPE_NOT_ALLOWED_IN_ROOM_VOICE',
                message: `Tool '${toolName}' accesses private personal data and cannot run in shared ROOM voice mode.`,
              },
            };
          }
          if (OPERATIONAL_TOOL_DENYLIST.has(toolName)) {
            return {
              ok: false,
              error: {
                code: 'TOOL_DENIED',
                message: `Tool '${toolName}' is denied on the operational plane.`,
              },
            };
          }
          const def = this.toolMap.get(toolName);
          if (!def) {
            return {
              ok: false,
              error: {
                code: 'UNKNOWN_TOOL',
                message: `Unknown tool: ${toolName}`,
              },
            };
          }
          if (effectiveOperationalWritePolicy(def, toolArgs) !== 'read') {
            return {
              ok: false,
              error: {
                code: 'WRITE_NOT_ALLOWED_IN_BATCH',
                message: `Tool '${toolName}' is a write tool and must go through writes.preflight + proposals.`,
              },
            };
          }
          if (!this.isProjectInScope(resolvedCap.allowedProjectIds, toolArgs)) {
            return {
              ok: false,
              error: {
                code: 'PROJECT_SCOPE_FORBIDDEN',
                message: `Project '${String(toolArgs.projectId)}' is outside this capability scope.`,
              },
            };
          }

          const res = await this.mcpTools.callTool(mcpCtx, toolName, toolArgs);
          if (res.isError) {
            const errObj = isPlainObject(res.structuredContent)
              ? res.structuredContent
              : {};
            return {
              ok: false,
              error: {
                code:
                  typeof errObj.code === 'string' ? errObj.code : 'TOOL_ERROR',
                message:
                  typeof errObj.message === 'string'
                    ? errObj.message
                    : (res.content[0]?.text ?? `Tool '${toolName}' failed`),
              },
            };
          }
          return { ok: true, data: res.structuredContent ?? {} };
        }),
      );
      return { v: 1, id, ok: true, results };
    }

    if (req.op === 'writes.preflight') {
      const writes = this.parseWrites(req.writes);
      if (!writes) {
        return this.errResp(
          id,
          'INVALID_WRITES',
          `writes must be an array of 1..${MAX_STAGED_WRITES} write operations.`,
        );
      }
      const preflight = await this.preflightWrites(
        mcpCtx,
        resolvedCap.allowedProjectIds,
        writes,
        resolvedCap.voiceScope,
      );
      return {
        v: 1,
        id,
        ok: true,
        preflight_ok: preflight.ok,
        items: preflight.items,
      };
    }

    if (req.op === 'proposals.create') {
      const writes = this.parseWrites(req.writes);
      if (!writes) {
        return this.errResp(
          id,
          'INVALID_WRITES',
          `writes must be an array of 1..${MAX_STAGED_WRITES} write operations.`,
        );
      }
      const preflight = await this.preflightWrites(
        mcpCtx,
        resolvedCap.allowedProjectIds,
        writes,
        resolvedCap.voiceScope,
      );
      if (!preflight.ok) {
        return this.errResp(
          id,
          'PROPOSAL_PREFLIGHT_FAILED',
          'One or more staged writes failed preflight validation.',
        );
      }
      const requestedThread =
        typeof req.thread_id === 'string' ? req.thread_id.trim() : '';
      if (
        requestedThread &&
        requestedThread !== 'ephemeral' &&
        requestedThread !== resolvedCap.threadId
      ) {
        return this.errResp(
          id,
          'PROPOSAL_THREAD_MISMATCH',
          'Requested thread_id does not match run capability thread scope.',
        );
      }
      const summary =
        typeof req.summary === 'string'
          ? req.summary.trim()
          : 'Staged operational writes';
      const created = await this.proposals.create({
        actorId: resolvedCap.actorId,
        organizationId: resolvedCap.organizationId,
        projectId: resolvedCap.projectId,
        threadId: resolvedCap.threadId,
        summary,
        writes,
      });
      return {
        v: 1,
        id,
        ok: true,
        proposal_id: created.proposalId,
        expires_at: created.expiresAt,
      };
    }

    if (req.op === 'proposals.commit') {
      const proposalId =
        typeof req.proposal_id === 'string' ? req.proposal_id.trim() : '';
      if (!proposalId) {
        return this.errResp(
          id,
          'INVALID_PROPOSAL_ID',
          'proposal_id is required.',
        );
      }
      let writesOverride: StagedWriteOperation[] | undefined;
      if (req.writes_override !== undefined) {
        const parsedOverride = this.parseWrites(req.writes_override);
        if (!parsedOverride) {
          return this.errResp(
            id,
            'INVALID_WRITES',
            'writes_override must be a valid non-empty array of write operations.',
          );
        }
        writesOverride = parsedOverride;
      }
      try {
        const committed = await this.proposals.commit({
          proposalId,
          actorId: resolvedCap.actorId,
          organizationId: resolvedCap.organizationId,
          threadId: resolvedCap.threadId,
          writesOverride,
          supportsIdempotencyKeyFn: (toolName) => {
            const def = this.toolMap.get(toolName);
            const props = def?.inputSchema?.properties;
            return Boolean(
              props &&
              typeof props === 'object' &&
              Object.prototype.hasOwnProperty.call(props, 'idempotencyKey'),
            );
          },
          preflightFn: (writes) =>
            this.preflightWrites(
              mcpCtx,
              resolvedCap.allowedProjectIds,
              writes,
              resolvedCap.voiceScope,
            ),
          executeFn: async (write) => {
            const res = await this.mcpTools.callTool(
              mcpCtx,
              write.name,
              write.args,
            );
            if (res.isError) {
              const errObj = isPlainObject(res.structuredContent)
                ? res.structuredContent
                : {};
              return {
                ok: false,
                error: {
                  code:
                    typeof errObj.code === 'string'
                      ? errObj.code
                      : 'TOOL_ERROR',
                  message:
                    typeof errObj.message === 'string'
                      ? errObj.message
                      : (res.content[0]?.text ?? `Tool '${write.name}' failed`),
                },
              };
            }
            return { ok: true, data: res.structuredContent ?? {} };
          },
        });
        return {
          v: 1,
          id,
          ok: true,
          proposal_id: committed.proposalId,
          already_committed: committed.alreadyCommitted,
          results: committed.results,
        };
      } catch (error) {
        if (error instanceof ProposalStoreError) {
          return this.errResp(id, error.code, error.message);
        }
        throw error;
      }
    }

    if (req.op === 'proposals.cancel') {
      const proposalId =
        typeof req.proposal_id === 'string' ? req.proposal_id.trim() : '';
      if (!proposalId) {
        return this.errResp(
          id,
          'INVALID_PROPOSAL_ID',
          'proposal_id is required.',
        );
      }
      try {
        const cancelled = await this.proposals.cancel({
          proposalId,
          actorId: resolvedCap.actorId,
          organizationId: resolvedCap.organizationId,
          threadId: resolvedCap.threadId,
        });
        return {
          v: 1,
          id,
          ok: true,
          proposal_id: cancelled.proposalId,
          already_cancelled: cancelled.alreadyCancelled,
        };
      } catch (error) {
        if (error instanceof ProposalStoreError) {
          return this.errResp(id, error.code, error.message);
        }
        throw error;
      }
    }

    return this.errResp(
      id,
      'UNKNOWN_OP',
      `Unsupported operational IPC op '${req.op}'.`,
    );
  }

  private parseWrites(raw: unknown): StagedWriteOperation[] | null {
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      raw.length > MAX_STAGED_WRITES
    ) {
      return null;
    }
    const parsed: StagedWriteOperation[] = [];
    for (const item of raw) {
      if (!isPlainObject(item) || typeof item.name !== 'string') {
        return null;
      }
      parsed.push({
        name: item.name.trim(),
        args: isPlainObject(item.args) ? item.args : {},
      });
    }
    return parsed;
  }
}
