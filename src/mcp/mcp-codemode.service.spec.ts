import { ConfigService } from '@nestjs/config';
import type { AuthenticatedIdentity } from '../services/iam/application/authentication/authentication.application.service';
import { MCP_TOOLS_CATALOG } from './mcp-tools.catalog';
import { McpCodeModeService } from './mcp-codemode.service';
import type { McpToolsService } from './mcp-tools.service';
import type { McpCallContext, McpToolCallResult } from './mcp.types';

const ORG_ID = '651a2b3c4d5e6f7a8b9c0d1f';
const PROJECT_ID = '651a2b3c4d5e6f7a8b9c0d1a';

function makeActor(
  scope: 'READ_ONLY' | 'READ_WRITE' | 'FULL_OPERATIONS',
  allowedProjectIds: string[] | null = null,
): AuthenticatedIdentity {
  return {
    id: '651a2b3c4d5e6f7a8b9c0d1e',
    email: 'dev@continuum.ai',
    name: 'Dev User',
    organizationId: ORG_ID,
    roles: ['MEMBER'],
    mcpGrant: {
      keyId: '651a2b3c4d5e6f7a8b9c0d99',
      scope,
      allowedProjectIds,
    },
  };
}

function makeFakeToolsService() {
  const callTool = jest.fn(
    (
      _ctx: McpCallContext,
      toolName: string,
      rawArgs: unknown,
    ): Promise<McpToolCallResult> => {
      if (toolName === 'continuum_save_work_report_draft') {
        const args = (rawArgs ?? {}) as { submit?: boolean };
        if (args.submit) {
          return Promise.resolve({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  code: 'MCP_SCOPE_FORBIDDEN',
                  message: 'Requires FULL_OPERATIONS scope.',
                }),
              },
            ],
            structuredContent: {
              code: 'MCP_SCOPE_FORBIDDEN',
              message: 'Requires FULL_OPERATIONS scope.',
            },
          });
        }
      }
      return Promise.resolve({
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, toolName, rawArgs }),
          },
        ],
        structuredContent: { ok: true, toolName, rawArgs },
      });
    },
  );

  const filterForActor = (actor: AuthenticatedIdentity) => {
    const rank = { READ_ONLY: 1, READ_WRITE: 2, FULL_OPERATIONS: 3 };
    const actorScope = actor.mcpGrant?.scope ?? 'FULL_OPERATIONS';
    const isRestricted = Array.isArray(actor.mcpGrant?.allowedProjectIds);
    return MCP_TOOLS_CATALOG.filter((tool) => {
      if (
        isRestricted &&
        (tool.name === 'continuum_chat' ||
          tool.name === 'continuum_create_project')
      ) {
        return false;
      }
      return rank[actorScope] >= rank[tool.requiredScope];
    });
  };

  const service: Pick<
    McpToolsService,
    | 'callTool'
    | 'getEffectiveScope'
    | 'listToolDefinitionsForActor'
    | 'listToolsForActor'
  > = {
    getEffectiveScope: (actor) => actor.mcpGrant?.scope ?? 'FULL_OPERATIONS',
    listToolDefinitionsForActor: (actor) => filterForActor(actor),
    listToolsForActor: (actor) =>
      filterForActor(actor).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      })),
    callTool,
  };

  return { toolsService: service as unknown as McpToolsService, callTool };
}

describe('McpCodeModeService', () => {
  it('exposes only search_tools and execute_code with dynamic execute_code annotations matching key scope', () => {
    const { toolsService } = makeFakeToolsService();
    const svc = new McpCodeModeService(toolsService);

    const roMeta = svc.listMetaTools(makeActor('READ_ONLY'));
    expect(roMeta.map((t) => t.name)).toEqual(['search_tools', 'execute_code']);
    expect(roMeta[0].annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(roMeta[1].annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });

    const rwMeta = svc.listMetaTools(makeActor('READ_WRITE'));
    expect(rwMeta[1].annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });

    const fullMeta = svc.listMetaTools(makeActor('FULL_OPERATIONS'));
    expect(fullMeta[1].annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  it('searchTools returns full authorized catalog on empty query and enforces actor scope + allowedProjectIds', () => {
    const { toolsService } = makeFakeToolsService();
    const svc = new McpCodeModeService(toolsService);

    const fullRes = svc.searchTools(makeActor('FULL_OPERATIONS', null), {
      query: '',
    });
    expect(fullRes.isError).toBeUndefined();
    const fullTools = (
      fullRes.structuredContent as { tools: Array<{ name: string }> }
    ).tools;
    expect(fullTools).toHaveLength(36);

    const roScopedRes = svc.searchTools(
      makeActor('READ_ONLY', [PROJECT_ID]),
      {},
    );
    const roNames = (
      roScopedRes.structuredContent as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(roNames).toHaveLength(19);
    expect(roNames).not.toContain('continuum_chat');
    expect(roNames).not.toContain('continuum_create_project');
    expect(roNames).not.toContain('continuum_create_task');
  });

  it('dispatches executeCode calls through McpToolsService.callTool, blocks meta-tool recursion, and propagates MCP_SCOPE_FORBIDDEN', async () => {
    const { toolsService, callTool } = makeFakeToolsService();
    const svc = new McpCodeModeService(toolsService);
    const ctx: McpCallContext = {
      actor: makeActor('READ_WRITE', [PROJECT_ID]),
      authorizationHeader: 'Bearer ctm_mcp_rw',
    };

    const okRes = await svc.executeCode(ctx, {
      code: `
        const data = await callTool('continuum_list_projects', { page: 1 });
        return { ok: data.ok, toolName: data.toolName };
      `,
    });
    expect(okRes.isError).toBeUndefined();
    expect(okRes.structuredContent).toMatchObject({
      status: 'ok',
      result: { ok: true, toolName: 'continuum_list_projects' },
      toolsCalled: ['continuum_list_projects'],
    });
    expect(callTool).toHaveBeenCalledWith(ctx, 'continuum_list_projects', {
      page: 1,
    });

    // Recursion blocked
    const recRes = await svc.executeCode(ctx, {
      code: `return await callTool('execute_code', { code: 'return 1;' });`,
    });
    expect(recRes.isError).toBe(true);
    expect(recRes.structuredContent).toMatchObject({
      code: 'MCP_META_TOOL_RECURSION',
    });

    // Scope escalation from McpToolsService propagates cleanly
    const escalatedRes = await svc.executeCode(ctx, {
      code: `return await callTool('continuum_save_work_report_draft', { projectId: '${PROJECT_ID}', submit: true });`,
    });
    expect(escalatedRes.isError).toBe(true);
    expect(escalatedRes.structuredContent).toMatchObject({
      code: 'MCP_SCOPE_FORBIDDEN',
    });
  });

  it('rejects empty/missing code cleanly without invoking sandbox', async () => {
    const { toolsService } = makeFakeToolsService();
    const config = {
      get: jest.fn((key: string) =>
        key === 'MCP_CODEMODE_TIMEOUT_MS' ? 2000 : undefined,
      ),
    } as unknown as ConfigService;
    const svc = new McpCodeModeService(toolsService, config);
    const res = await svc.executeCode(
      { actor: makeActor('READ_ONLY') },
      { code: '   ' },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      code: 'MCP_INVALID_ARGUMENTS',
    });
  });
});
