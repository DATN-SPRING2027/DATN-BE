# Migration 20261216 — Handover Copilot Plans & Reading Progress (Additive)

## Target
- Logical database: `continuum_handover`
- New collections:
  1. `handover_copilot_plans` (data-minimized Copilot reading plans bound to `handoverId`, `revisionId`, `assignmentVersion`, `successorUserId`, `evidenceDeps`, `generatedAt`, `configIdentity`, plus optional advisory Coordinator review; never mutates immutable `handover_revisions`).
  2. `handover_copilot_reading_progress` (private per-user reading progress markers strictly separate from `handover_acceptances`).
- Existing Handover V2 collections (`handovers`, `handover_revisions`, `handover_acceptances`, `follow_up_tasks`, etc.): **untouched**.

## Usage (Isolated MongoDB)
```powershell
# Dry-run (default, read-only)
$env:MONGODB_URI = "mongodb://127.0.0.1:27021/continuum_handover?replicaSet=rs0"
node scripts/migrations/20261216-handover-copilot-plans.mjs

# Apply additive collections & indexes
node scripts/migrations/20261216-handover-copilot-plans.mjs --apply

# Unit test planner
node --test scripts/migrations/handover-copilot-plans.plan.test.mjs
```

## Rollback
1. Set `AI_HANDOVER_COPILOT_ENABLED=false` (immediately disables all Copilot routes with `404 AI_FEATURE_DISABLED` without data loss).
2. Retain the two collections for auditability unless explicitly authorized to drop them in a non-production/isolated test environment.
