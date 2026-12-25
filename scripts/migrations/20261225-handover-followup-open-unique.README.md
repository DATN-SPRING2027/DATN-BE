# 20261225 Handover follow-up: one OPEN per item

- **Target:** `continuum_handover.follow_up_tasks`, V2 rows only. Prerequisite: `20261028-handover-v2`.
- **Why:** the old unique index counted resolved follow-ups, so the successor could never ask a second question about an item in the same revision.
- **Creates** `handover_v2_followup_open_item_unique` (`handoverId, revisionId, itemId`, unique, `schemaVersion: 2, status: 'OPEN'`) and `handover_v2_followup_revision` (`handoverId, revisionId, _id`), which serves the reads the old index covered.
- **Drops** `handover_v2_followup_item_unique`, after both indexes above exist.
- Documents and validators are not changed. A failed run can be repeated from a new dry-run.

## Order

Apply this migration **before** deploying the backend that allows repeated questions. The current backend keeps working after the migration.

## Commands

`.env` is never loaded. A remote target also needs `--allow-shared-database` and `HANDOVER_MIGRATION_CONFIRM_DATABASE=continuum_handover`.

```powershell
$env:HANDOVER_MONGODB_URI = '<reviewed MongoDB URI>'
# 1. Read-only report; exit code 2 means there are blockers
node scripts/migrations/20261225-handover-followup-open-unique.mjs
# 2. Apply the reviewed report
node scripts/migrations/20261225-handover-followup-open-unique.mjs --apply --expected-report-sha256=<reportSha256>
```

## Rollback

Deploy the previous backend first, then run the same two commands with `--rollback`.
Rollback refuses with `REPEATED_FOLLOW_UPS_EXIST` once any item has more than one
follow-up, because the old rule cannot hold and history is never deleted. In that
case keep the new indexes; the previous backend works with them.

## Tests

```powershell
npm run test:migrations:plan
npm run test:handover-followup-open-unique:mongodb
```
