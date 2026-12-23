# 20261217 Handover Copilot Single-ACTIVE Partial Unique Index Migration (B01)

- **Target DB:** `continuum_handover` (bounded service DB; never modifies the 9 immutable Handover V2 collections)
- **Prerequisite:** `20261216-handover-copilot-plans.mjs` applied
- **Type:** Additive unique partial index `copilot_plan_single_active_idx` on `handover_copilot_plans` (`{ organizationId: 1, projectId: 1, handoverId: 1, schemaVersion: 1 }`, `unique: true`, `partialFilterExpression: { status: 'ACTIVE' }`)
- **Preflight Safety:** Scans all existing `ACTIVE` plans before creating the index. If any scope has `> 1` `ACTIVE` plan, refuses `--apply` with `DUPLICATE_ACTIVE_PLANS_DETECTED` and **never auto-deletes or mutates history**.
- **Rollback:** Non-destructive (`--rollback --dry-run` prints rollback SHA-256 without mutating DB; `--rollback --expected-report-sha256=<hash>` drops only `copilot_plan_single_active_idx` and preserves all documents).

## Commands

```powershell
$env:MONGODB_URI = "mongodb://127.0.0.1:27021/?replicaSet=rs0"

# 1. Preflight dry-run (checks duplicate ACTIVE scopes & prints reportSha256)
node scripts/migrations/20261217-handover-copilot-active-unique.mjs --dry-run

# 2. Apply with reviewed SHA-256
node scripts/migrations/20261217-handover-copilot-active-unique.mjs --apply --expected-report-sha256=<reportSha256>

# 3. Rollback dry-run (read-only; prints rollbackReportSha256)
node scripts/migrations/20261217-handover-copilot-active-unique.mjs --rollback --dry-run

# 4. Rollback execute (drops index only; preserves all documents)
node scripts/migrations/20261217-handover-copilot-active-unique.mjs --rollback --expected-report-sha256=<rollbackReportSha256>
```
