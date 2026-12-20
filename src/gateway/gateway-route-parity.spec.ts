import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RequestMethod, type Type } from '@nestjs/common';
import {
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AppModule } from '../app.module';
import { HandoverModule } from '../services/handover/handover.module';
import { GatewayModule } from './gateway.module';
import { GatewayHandoverController } from './gateway-handover.controller';
import { GatewayIamController } from './gateway-iam.controller';
import { HandoverWorkflowController } from '../services/handover/controllers/handover-workflow.controller';

interface RouteEntry {
  method: string;
  path: string;
  controller: string;
  handler: string;
}

/**
 * Explicit, documented allowlist of AppModule routes that MUST stay internal
 * and NOT be proxied through public GatewayModule.
 * Any new public business route added to AppModule will fail CI until it is
 * either mounted in GatewayModule or intentionally documented here.
 */
const INTENTIONALLY_EXCLUDED_INTERNAL_ROUTES: Readonly<Record<string, string>> =
  {
    'POST internal/meetings/:meetingId/javis/ask':
      'Loopback-only Javis voice worker bridge guarded by JAVIS_WORKER_SECRET.',
    'POST internal/meetings/:meetingId/javis/evaluate-turn':
      'Loopback-only Javis MeetingAttentionBrain bridge guarded by JAVIS_WORKER_SECRET.',
    'GET internal/mcp':
      'Internal MCP alias excluded from api/v1 prefix; public route is GET mcp.',
    'POST internal/mcp':
      'Internal MCP alias excluded from api/v1 prefix; public route is POST mcp.',
    'DELETE internal/mcp':
      'Internal MCP alias excluded from api/v1 prefix; public route is DELETE mcp.',
    'GET platform/integrations':
      'HMAC-signed S2S route on JiraController (PlatformServiceOperationsGuard); public route is GET iam/platform/integrations.',
    'GET platform/integrations/:integrationId':
      'HMAC-signed S2S route on JiraController (PlatformServiceOperationsGuard); public route is GET iam/platform/integrations/:integrationId.',
    'POST platform/integrations/:integrationId/test-connection':
      'HMAC-signed S2S route on JiraController (PlatformServiceOperationsGuard); public route is POST iam/platform/integrations/:integrationId/test.',
    'POST platform/integrations/:integrationId/reconnect':
      'HMAC-signed S2S route on JiraController (PlatformServiceOperationsGuard); public route is POST iam/platform/integrations/:integrationId/reconnect.',
    'GET tasks/projects/:projectId/work-report-evidence':
      'Internal S2S route called directly by Capture WorkReportEvidenceCollector via TASK_SERVICE_URL (G28-5).',
  };

function collectControllers(
  mod: unknown,
  seen = new Set<unknown>(),
): Type<unknown>[] {
  if (!mod || typeof mod !== 'function') {
    if (
      typeof mod === 'object' &&
      mod !== null &&
      'module' in mod &&
      typeof mod.module === 'function'
    ) {
      return collectControllers(mod.module, seen);
    }
    return [];
  }
  if (seen.has(mod)) return [];
  seen.add(mod);

  const controllers =
    (Reflect.getMetadata(
      MODULE_METADATA.CONTROLLERS,
      mod,
    ) as Type<unknown>[]) ?? [];
  const imports =
    (Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod) as unknown[]) ?? [];

  const collected: Type<unknown>[] = [...controllers];
  for (const imported of imports) {
    if (
      typeof imported === 'object' &&
      imported !== null &&
      'then' in imported
    ) {
      continue;
    }
    collected.push(...collectControllers(imported, seen));
  }
  return collected;
}

function normalizePath(value: string): string {
  return value.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

function asPathList(metadata: unknown): string[] {
  if (typeof metadata === 'string') return [metadata];
  if (
    Array.isArray(metadata) &&
    metadata.every((item) => typeof item === 'string')
  ) {
    return metadata;
  }
  return [''];
}

function extractRoutes(controllers: readonly Type<unknown>[]): RouteEntry[] {
  const routes: RouteEntry[] = [];
  for (const controller of controllers) {
    const controllerPrefixes = asPathList(
      Reflect.getMetadata(PATH_METADATA, controller),
    );
    const prototype = controller.prototype as Record<string, unknown>;
    for (const propertyName of Object.getOwnPropertyNames(prototype)) {
      if (propertyName === 'constructor') continue;
      const handler = prototype[propertyName];
      if (
        typeof handler !== 'function' ||
        !Reflect.hasMetadata(PATH_METADATA, handler)
      ) {
        continue;
      }
      const rawMethod = Reflect.getMetadata(
        METHOD_METADATA,
        handler,
      ) as RequestMethod;
      const method = RequestMethod[rawMethod] ?? String(rawMethod);
      const handlerPaths = asPathList(
        Reflect.getMetadata(PATH_METADATA, handler),
      );
      for (const prefix of controllerPrefixes) {
        for (const handlerPath of handlerPaths) {
          routes.push({
            method,
            path: normalizePath(
              [prefix, handlerPath].filter(Boolean).join('/'),
            ),
            controller: controller.name,
            handler: propertyName,
          });
        }
      }
    }
  }
  return routes;
}

describe('Monolith (AppModule) vs Standalone Gateway (GatewayModule) route parity (G28)', () => {
  const appRoutes = extractRoutes(collectControllers(AppModule));
  const gatewayRoutes = extractRoutes(collectControllers(GatewayModule));

  const appRouteKeys = new Set(appRoutes.map((r) => `${r.method} ${r.path}`));
  const gatewayRouteKeys = new Set(
    gatewayRoutes.map((r) => `${r.method} ${r.path}`),
  );

  it('forwards every non-excluded public AppModule route through GatewayModule', () => {
    const missingFromGateway = [...appRouteKeys]
      .filter(
        (key) =>
          !gatewayRouteKeys.has(key) &&
          !(key in INTENTIONALLY_EXCLUDED_INTERNAL_ROUTES),
      )
      .sort();

    expect(missingFromGateway).toEqual([]);
  });

  it('contains no phantom GatewayModule routes absent from AppModule', () => {
    const unknownGatewayRoutes = [...gatewayRouteKeys]
      .filter((key) => !appRouteKeys.has(key))
      .sort();

    expect(unknownGatewayRoutes).toEqual([]);
  });

  it('never exposes intentionally internal-only routes through GatewayModule', () => {
    const leakedInternalRoutes = Object.keys(
      INTENTIONALLY_EXCLUDED_INTERNAL_ROUTES,
    )
      .filter((key) => gatewayRouteKeys.has(key))
      .sort();

    expect(leakedInternalRoutes).toEqual([]);
  });

  it('mounts all G28-1/2/3/4 public routes and registers static routes before parameterized wildcards', () => {
    for (const requiredRoute of [
      'GET meetings/projects/:projectId',
      'POST meetings/projects/:projectId',
      'POST meetings/webhook',
      'GET meetings/:meetingId',
      'POST meetings/:meetingId/join',
      'POST meetings/:meetingId/end',
      'POST meetings/:meetingId/javis',
      'DELETE meetings/:meetingId/javis',
      'GET platform/ai/diagnostics/traces',
      'GET platform/ai/diagnostics/traces/:traceId',
      'GET notifications/account-events',
      'GET notifications/health',
      'GET iam/projects/member-candidates',
      'POST capture/projects/:projectId/work-note-drafts/:draftId/agent/assessments/:assessmentId/replies',
      'POST capture/projects/:projectId/work-note-drafts/:draftId/agent/assessments/:assessmentId/rewrite',
      'POST capture/projects/:projectId/work-note-drafts/:draftId/agent/assessments/:assessmentId/corrections',
      'POST capture/projects/:projectId/work-note-drafts/:draftId/agent/assessments/:assessmentId/reset',
      'POST capture/projects/:projectId/work-note-drafts/:draftId/agent/assessments/:assessmentId/validate-author',
      'POST capture/projects/:projectId/work-note-drafts/:draftId/agent/assessments/:assessmentId/feedback',
    ]) {
      expect(gatewayRouteKeys).toContain(requiredRoute);
    }

    // Static GET iam/projects/member-candidates must precede GET iam/projects/:projectId
    const iamRoutes = extractRoutes([GatewayIamController]).map(
      (r) => `${r.method} ${r.path}`,
    );
    const memberCandidatesIndex = iamRoutes.indexOf(
      'GET iam/projects/member-candidates',
    );
    const projectDetailIndex = iamRoutes.indexOf('GET iam/projects/:projectId');
    expect(memberCandidatesIndex).toBeGreaterThan(-1);
    expect(projectDetailIndex).toBeGreaterThan(memberCandidatesIndex);

    // Static POST handover departing-preview/preflight must precede :handoverId in both AppModule & Gateway
    const preflightRoute =
      'POST handover/projects/:projectId/handovers/departing-preview/preflight';
    const handoverDetailRoute =
      'GET handover/projects/:projectId/handovers/:handoverId';
    expect(appRouteKeys).toContain(preflightRoute);
    expect(gatewayRouteKeys).toContain(preflightRoute);

    const wfRoutes = extractRoutes([HandoverWorkflowController]).map(
      (r) => `${r.method} ${r.path}`,
    );
    expect(wfRoutes.indexOf(preflightRoute)).toBeGreaterThan(-1);
    expect(wfRoutes.indexOf(handoverDetailRoute)).toBeGreaterThan(
      wfRoutes.indexOf(preflightRoute),
    );

    const gwHandoverRoutes = extractRoutes([GatewayHandoverController]).map(
      (r) => `${r.method} ${r.path}`,
    );
    expect(gwHandoverRoutes.indexOf(preflightRoute)).toBeGreaterThan(-1);
    expect(gwHandoverRoutes.indexOf(handoverDetailRoute)).toBeGreaterThan(
      gwHandoverRoutes.indexOf(preflightRoute),
    );
  });

  it('routes Chat WebSocket /internal/chat/ws directly to chat service in both Compose Nginx and Helm Ingress while blocking other /internal/* paths (G28-6)', () => {
    const nginxConf = readFileSync(
      resolve(process.cwd(), 'nginx/nginx.conf'),
      'utf8',
    );
    expect(nginxConf).toContain('location = /internal/chat/ws');
    expect(nginxConf).toContain('proxy_pass http://chat_service;');
    expect(nginxConf).toContain('location ^~ /internal/');

    const helmGateway = readFileSync(
      resolve(
        process.cwd(),
        'charts/continuum-ai/templates/gateway-deployment.yaml',
      ),
      'utf8',
    );
    expect(helmGateway).toContain('path: /internal/chat/ws');
    expect(helmGateway).not.toContain('path: /api/v1/chat/ws');
    expect(helmGateway).toContain('location ~ ^/internal/(?!chat/ws$)');
    expect(helmGateway).not.toContain('location ^~ /internal/ { return 403; }');
  });

  it('hosts all 8 public Meeting routes in standalone HandoverModule and wires MEETING_SERVICE_URL in Compose & Helm (G28-1)', () => {
    const handoverRouteKeys = new Set(
      extractRoutes(collectControllers(HandoverModule)).map(
        (r) => `${r.method} ${r.path}`,
      ),
    );
    for (const meetingRoute of [
      'GET meetings/projects/:projectId',
      'POST meetings/projects/:projectId',
      'POST meetings/webhook',
      'GET meetings/:meetingId',
      'POST meetings/:meetingId/join',
      'POST meetings/:meetingId/end',
      'POST meetings/:meetingId/javis',
      'DELETE meetings/:meetingId/javis',
    ]) {
      expect(handoverRouteKeys).toContain(meetingRoute);
    }

    const composeYaml = readFileSync(
      resolve(process.cwd(), 'docker-compose.microservices.yml'),
      'utf8',
    );
    expect(composeYaml).toContain('MEETING_SERVICE_URL: http://handover:3006');
    const handoverComposeBlock = composeYaml.slice(
      composeYaml.indexOf('  handover:'),
      composeYaml.indexOf('  ingestion:'),
    );
    for (const requiredEnv of [
      'JWT_SECRET:',
      'MEETING_ENABLED:',
      'LIVEKIT_URL:',
      'LIVEKIT_API_URL:',
      'LIVEKIT_API_KEY:',
      'LIVEKIT_API_SECRET:',
      'LIVEKIT_AUTO_CREATE_DISABLED:',
      'JAVIS_WORKER_URL:',
      'JAVIS_WORKER_SECRET:',
      'JAVIS_BRAIN_ENABLED:',
    ]) {
      expect(handoverComposeBlock).toContain(requiredEnv);
    }

    const helmGateway = readFileSync(
      resolve(
        process.cwd(),
        'charts/continuum-ai/templates/gateway-deployment.yaml',
      ),
      'utf8',
    );
    expect(helmGateway).toContain('name: MEETING_SERVICE_URL');
    expect(helmGateway).toContain('-handover:3006');

    const helmValues = readFileSync(
      resolve(process.cwd(), 'charts/continuum-ai/values.yaml'),
      'utf8',
    );
    expect(helmValues).toContain('meeting:');
    expect(helmValues).toContain('existingSecretName:');

    const helmDomainServices = readFileSync(
      resolve(
        process.cwd(),
        'charts/continuum-ai/templates/domain-services.yaml',
      ),
      'utf8',
    );
    expect(helmDomainServices).toContain('{{- if eq $name "handover" }}');
    for (const requiredEnv of [
      'name: JWT_SECRET',
      'name: MEETING_ENABLED',
      'name: LIVEKIT_URL',
      'name: LIVEKIT_API_URL',
      'name: LIVEKIT_AUTO_CREATE_DISABLED',
      'name: LIVEKIT_API_KEY',
      'name: LIVEKIT_API_SECRET',
      'name: JAVIS_WORKER_URL',
      'name: JAVIS_BRAIN_ENABLED',
      'name: JAVIS_WORKER_SECRET',
    ]) {
      expect(helmDomainServices).toContain(requiredEnv);
    }

    const helmHelpers = readFileSync(
      resolve(process.cwd(), 'charts/continuum-ai/templates/_helpers.tpl'),
      'utf8',
    );
    expect(helmHelpers).toContain('"continuum_meeting"');
  });
});
