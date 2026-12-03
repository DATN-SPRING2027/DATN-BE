# Meet v1 — service-owned metadata storage

The six-person schema below is the original installation contract. For the current 50-human requirement, apply it first, then follow [the separate capacity upgrade](20261201-meeting-capacity.README.md). Existing OPEN meetings are upgraded there; this original migration remains unchanged for reproducibility.

Migration: `20261130-meeting-schema`

Owner: Meeting domain, logical database `continuum_meeting`

Scope: the user-authorized embedded Meet + single Javis transport feature. This is a new, separate database change; it does not assert that an external architecture or production deployment review has occurred.

## Stored data and invariants

Only `continuum_meeting.meetings` is created. It stores meeting metadata and bounded admission/operation leases; it stores no microphone audio, video, transcript, chat history, prompt, document content, model credentials, or AI output.

All fields are required. `_id`, `organizationId`, `projectId`, and `createdBy` are ObjectIds. `title` is a nonblank string of at most 120 characters; `createdByName` is a nonempty string of at most 200. `status` is `OPEN` or `ENDED`; `createdAt` is a date and `endedAt` is null for an open meeting and a date for an ended meeting. `maxParticipants` is the integer `6` (human admission capacity; application/media integration accounts separately for Javis). `roomName` is nonempty, at most 200 characters, and unique.

`version` is an integer/long at least 1. `operationOwner` is a nonempty string or null; `operationUntil` is always a date (epoch when unlocked). `javisState` is `ABSENT`, `CONNECTING`, `CONNECTED`, or `ERROR`. `javisSessionId` and `javisLeaseUntil` are nullable string/date fields. `reservations` has at most six strict objects with `identity` (nonempty string, at most 200), `userId` (ObjectId), and `expiresAt` (date).

The strict validator rejects unknown fields. Authorization, membership, compare-and-set updates, per-identity reservation uniqueness, expiry reconciliation, and room/agent lifecycle rules remain application responsibilities. No unique array index is presented as enforcing uniqueness inside one reservation array.

## Indexes

| Name                          | Key                                                | Option                |
| ----------------------------- | -------------------------------------------------- | --------------------- |
| `meetings_org_project_cursor` | `{ organizationId: 1, projectId: 1, _id: -1 }`     | Project-scoped cursor |
| `meetings_room_name_unique`   | `{ roomName: 1 }`                                  | Unique                |
| `meetings_javis_lease`        | `{ status: 1, javisState: 1, javisLeaseUntil: 1 }` | Worker lease recovery |
| `meetings_ended_cleanup`      | `{ status: 1, endedAt: 1 }`                        | Ended-room cleanup    |

These are regular indexes, not TTL deletion rules. Meeting records are never deleted by this migration.

The existing `SERVICE_DATABASES` initializer catalogue assumes a persistence/schema descriptor for each standalone service. This feature's migration deliberately does not add an incomplete entry that would break that initializer. The Meet backend owns the explicit `continuum_meeting` connection and must not create/alter validators or indexes at startup. Run this dedicated migration before enabling that backend module. A future standalone runtime registration must include its full descriptor and initialization workflow together.

## Dry-run and apply

The CLI never loads `.env`. It requires `MEETING_MONGODB_URI`; there is no fallback to a potentially unrelated database URI. A URI path may be empty or select only `continuum_meeting`. Raw credentials and driver errors are not printed by the CLI.

```powershell
$env:MEETING_MONGODB_URI = '<reviewed MongoDB connection URI>'
$meetingReportPath = Join-Path $env:TEMP 'meeting-schema-dry-run.json'
node scripts/migrations/20261130-meeting-schema.mjs | Out-File -LiteralPath $meetingReportPath -Encoding utf8
if ($LASTEXITCODE -ne 0) { throw 'Review the migration preflight failure' }
$meetingReport = Get-Content -LiteralPath $meetingReportPath -Raw | ConvertFrom-Json
```

Review the database, credential-free target fingerprint, clean flag, document count, collection action, and four index actions. Invalid documents, duplicate room names, views, incompatible same-name/same-key indexes, and unknown nonempty validators block application. No document rewrite or automatic conflict repair is performed. Inspect the underlying cause before preparing another plan.

Pause Meet writes before applying. Both CLI mutation modes require the paused-writes assertion and exact SHA-256 of a fresh reviewed report:

```powershell
node scripts/migrations/20261130-meeting-schema.mjs --apply --writes-paused "--expected-report-sha256=$($meetingReport.reportSha256)"
```

For a non-loopback target, an operator additionally supplies `--allow-shared-database` and `MEETING_MIGRATION_CONFIRM_DATABASE=continuum_meeting`. Those safeguards enable a deliberate future deployment workflow; this task's verification used only disposable local MongoDB instances. A loopback URI alone does not prove a database is disposable.

The hash binds the selected target, desired validator/index contract, observed schema/indexes, and document/invalid/duplicate counts. It is a state precondition, not a cryptographic snapshot of every document. With writers paused, apply creates the missing collection or installs the known validator on valid unvalidated data, adds missing indexes, then verifies schema/index no-ops and unchanged document count. Re-running from a fresh no-op report is supported. Operator-added unrelated indexes are preserved.

## Recovery and rollback

Pause Meet writes and disable the Meet runtime before rollback, because removing its validator/unique index removes database protections. Rollback preserves every document and the collection; it clears only the recognized Meet validator and drops only the four exact migration-owned indexes. It retains `_id` and unrelated operator indexes. An unknown validator or incompatible owned index blocks rollback rather than removing someone else's schema.

```powershell
$meetingRollbackPath = Join-Path $env:TEMP 'meeting-schema-rollback.json'
node scripts/migrations/20261130-meeting-schema.mjs --rollback-plan | Out-File -LiteralPath $meetingRollbackPath -Encoding utf8
if ($LASTEXITCODE -ne 0) { throw 'Review the rollback preflight failure' }
$meetingRollback = Get-Content -LiteralPath $meetingRollbackPath -Raw | ConvertFrom-Json
node scripts/migrations/20261130-meeting-schema.mjs --rollback --writes-paused "--expected-report-sha256=$($meetingRollback.reportSha256)"
```

For a partial schema/index application failure, keep writes paused, preserve the data, inspect a fresh dry-run and resolve the reported conflict. The script does not attempt a destructive automatic rollback. Reapplying the schema after rollback is supported when all retained documents remain valid and room names unique.

## Verification

```powershell
node --test scripts/migrations/20261130-meeting-schema.plan.test.mjs scripts/migrations/20261130-meeting-schema.mongodb.test.mjs
```

The live test launches its own MongoDB 7.0.24 process through `mongodb-memory-server`, uses the real driver/validators/indexes, and never consumes a development or production URI. It checks dry-run non-mutation; guarded apply; idempotence; valid writes; strict rejection of malformed IDs/capacity/state and audio/AI fields; unique room names; stale hashes; CAS-version update compatibility; conflicts; and data-preserving rollback/reapply. It does not prove the application's IAM policy, media capacity, concurrent admission algorithm, room teardown, or UI behavior; those belong to backend/runtime/browser verification.

Local verification on 2026-11-30: the dedicated plan/live command passed all 15 tests, `node --check` passed, and the disposable runtime database was migrated and inspected as a schema/index no-op. The repository-wide `npm run check` passed lint, typecheck and its preliminary script checks; Jest reported 245 suites / 2,485 tests passed (15 suites / 137 tests skipped), then the command exited 1 because its configured `.worknote-agent-evals/check-unit.json` output directory did not exist in the fresh worktree. The chained e2e/build stages were therefore not reached by that command. This is not recorded as a fully passing `npm run check`.

## Database change notification

Pending team notification — not sent by the agent:

```text
[DATABASE CHANGE]

Collection/Entity: continuum_meeting.meetings

Thay đổi:
- Thêm collection metadata meeting, validator strict, lease/reservation có giới hạn.
- Thêm 4 indexes: cursor Project, unique roomName, Javis lease, ended cleanup.
- Không lưu audio/video/transcript hoặc dữ liệu xử lý AI.

Ảnh hưởng dữ liệu:
- Không thay đổi database/collection hiện tại; không rewrite hoặc xóa document.
- Chặn apply nếu dữ liệu Meet đã có không hợp lệ hoặc có index/validator xung đột.

Migration:
- scripts/migrations/20261130-meeting-schema.mjs
- Dry-run trước; apply bằng reviewed SHA-256 và --writes-paused.
- Rollback bảo toàn collection/document và chỉ gỡ schema/index thuộc migration.

PR type: Database
PR: Chưa tạo; branch feat/thanhtai040805-meet-db, base cfb140c.
```
