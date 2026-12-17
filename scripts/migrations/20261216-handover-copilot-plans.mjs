import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import {
  COPILOT_COLLECTIONS,
  DATABASE,
  planHandoverCopilotPlans,
  validateTarget,
} from './handover-copilot-plans.plan.mjs';

export async function inspectHandoverCopilotPlans(
  db,
  targetFingerprint = 'isolated-test',
) {
  if (db.databaseName !== DATABASE) {
    throw new Error(`Expected database ${DATABASE}`);
  }
  const inventory = {};
  for (const name of Object.keys(COPILOT_COLLECTIONS)) {
    const exists = Boolean(await db.listCollections({ name }).next());
    const indexes = exists ? await db.collection(name).indexes() : [];
    inventory[name] = { exists, indexes };
  }
  return planHandoverCopilotPlans({
    databaseName: db.databaseName,
    inventory,
    targetFingerprint,
  });
}

export async function applyHandoverCopilotPlans(
  db,
  targetFingerprint = 'isolated-test',
) {
  const plan = await inspectHandoverCopilotPlans(db, targetFingerprint);
  if (!plan.ready) {
    throw new Error(
      `Migration blocked by index conflict: ${JSON.stringify(plan.blockers)}`,
    );
  }
  for (const col of plan.collections) {
    if (col.action === 'CREATE_COLLECTION') {
      await db.createCollection(col.collection);
    }
  }
  for (const idx of plan.indexes) {
    if (idx.action === 'CREATE_INDEX') {
      await db
        .collection(idx.collection)
        .createIndex(idx.key, { ...idx.options, name: idx.name });
    }
  }
  return inspectHandoverCopilotPlans(db, targetFingerprint);
}

async function runCli() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const allowShared = args.includes('--allow-shared');
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is required.');
  }
  const target = validateTarget(uri, allowShared);
  const conn = await mongoose
    .createConnection(uri, { dbName: DATABASE })
    .asPromise();
  try {
    const result = apply
      ? await applyHandoverCopilotPlans(conn.db, target.targetFingerprint)
      : await inspectHandoverCopilotPlans(conn.db, target.targetFingerprint);
    process.stdout.write(
      `${JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...result }, null, 2)}\n`,
    );
  } finally {
    await conn.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
