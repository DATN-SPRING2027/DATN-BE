# 20261216 Knowledge Gap Findings & DATN-413 Additive Indexes Migration

- **Target DB:** `continuum_lifecycle` (bounded service DB, ADR-003/DEC-011)
- **Type:** Additive collections (`knowledge_gap_findings`, `knowledge_gap_runs`) + additive indexes on existing `knowledge_gaps`
- **Downtime:** Zero; fully backward compatible when `AI_KNOWLEDGE_GAP_ENABLED=false`
- **Rollback:** Non-destructive (`--rollback` drops only the additive indexes created by this migration and preserves all existing collections and data)

## Commands

```powershell
# 1. Dry-run
$env:MONGODB_URI = "mongodb://127.0.0.1:27021/?replicaSet=rs0"
node scripts/migrations/20261216-knowledge-gap-findings.mjs

# 2. Apply
node scripts/migrations/20261216-knowledge-gap-findings.mjs --apply --expected-report-sha256=<reportSha256>

# 3. Rollback dry-run (read-only; prints rollback reportSha256 without modifying DB)
node scripts/migrations/20261216-knowledge-gap-findings.mjs --rollback --dry-run

# 4. Rollback execute (drops additive indexes only; preserves collections and documents)
node scripts/migrations/20261216-knowledge-gap-findings.mjs --rollback --expected-report-sha256=<rollbackReportSha256>
```
