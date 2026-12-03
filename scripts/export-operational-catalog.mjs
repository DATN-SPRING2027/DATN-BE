#!/usr/bin/env node
/**
 * Export the filtered Continuum Operational Catalog directly from
 * DATN-BE's canonical MCP_TOOLS_CATALOG (single source of truth) to JSON.
 *
 * Usage:
 *   node scripts/export-operational-catalog.mjs [outputPath]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const require = createRequire(import.meta.url);
require('ts-node').register({
  project: path.join(repoRoot, 'tsconfig.json'),
  transpileOnly: true,
});

const { buildOperationalCatalogPayload } = require(
  path.join(
    repoRoot,
    'src/integrations/ai-engine/ipc/operational-catalog.helpers.ts',
  ),
);

const payload = buildOperationalCatalogPayload();
const defaultOutput = path.resolve(
  repoRoot,
  '../sag-laya-integration/SAG/apps/api/tests/fixtures/operational_catalog.json',
);
const outputPath = path.resolve(process.argv[2] || defaultOutput);

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
console.log(
  `Exported ${payload.tools.length} operational tools (hash=${payload.hash}) -> ${outputPath}`,
);
