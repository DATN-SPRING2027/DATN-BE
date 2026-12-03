# Meet capacity upgrade: 50 humans plus Javis

Apply `20261130-meeting-schema.mjs` first. This separate upgrade preserves that original six-human contract for reproducible installation and rollback. It changes only `continuum_meeting.meetings`; there is no startup migration or validation bypass.

The upgraded strict validator permits human capacities 6 and 50. Reservation arrays are bounded at 50; six-capacity documents remain bounded at six. All original field, type, state, unknown-field, and metadata-only restrictions remain. Apply changes every existing OPEN six-capacity row to 50 and increments its version once. ENDED six-capacity rows retain their historical capacity. New backend meetings use 50. Documents, reservation contents, other fields, and indexes are preserved.

## Required deployment sequence

Pause Meet writes and stop admission-token issuance before reviewing the plan. Allow outstanding 95-second admission reservations/tokens to expire and let existing media rooms drain, including Javis. Confirm all old media rooms are empty/deleted before supplying `--media-rooms-drained`. This assertion is an operator precondition: the DB migration cannot inspect LiveKit. Never delete occupied user rooms automatically.

Pinned LiveKit v1.13.11 `CreateRoom` returns an existing room unchanged, including its old limit. Updating DB metadata alone cannot raise a live six-person room to 50. After a coordinated drain and migration, the backend creates rooms with the new hard cap. On an unmanaged rolling upgrade, detail metadata may show the new policy while an old occupied media room still has six slots; join returns `MEETING_CAPACITY_UPGRADE_PENDING` until everyone, including Javis, leaves and the old room expires naturally (60-second departure timeout, or 300-second empty timeout). A mismatch returns this conflict even when the roster is empty: an outstanding valid JWT could connect between an empty roster lookup and deletion. The backend never deletes legacy rooms on join. Operator cleanup requires stopped admission, expired outstanding credentials, and a confirmed drained room.

## Review and apply

The CLI reuses the original URI restrictions, shared-target confirmation, paused-writes flag, and reviewed SHA-256 precondition. It does not load `.env` or print driver errors/credentials. Use a deliberately selected target; loopback alone does not establish that it is disposable.

```powershell
$env:MEETING_MONGODB_URI = '<reviewed URI selecting only continuum_meeting>'
$capacityPlanPath = 'C:/Users/This PC/.codex/tmp/scratch/meeting-capacity-plan.json'
node scripts/migrations/20261201-meeting-capacity.mjs | Out-File -LiteralPath $capacityPlanPath -Encoding utf8
if ($LASTEXITCODE -ne 0) { throw 'Review capacity preflight findings' }
$capacityPlan = Get-Content -LiteralPath $capacityPlanPath -Raw | ConvertFrom-Json
node scripts/migrations/20261201-meeting-capacity.mjs --apply --writes-paused --media-rooms-drained "--expected-report-sha256=$($capacityPlan.reportSha256)"
```

Review the target fingerprint, document/upgrade counts, exact observed and desired validators, and findings. Unknown/weak validators, invalid documents, and any outstanding operation owner block mutation. The hash binds the desired schema, target, observed schema and inventory counts, rather than hashing every document. Keep writers paused throughout review/apply. No schema/index conflicts are silently repaired.

Apply widens the strict validator before updating OPEN rows. If interrupted, keep writers paused and obtain a fresh plan; reapply is idempotent and updates only remaining six-capacity OPEN rows. It verifies the validator, absence of remaining OPEN six-capacity rows, and unchanged document count before reporting success. Run the original schema migration before this upgrade, never after it: its six-capacity preflight correctly rejects the upgraded schema.

## Roll back capacity

Stop the 50-capacity backend, pause writes, wait for token expiry, and drain the media rooms again. Rollback sets **all** 50-capacity documents, including newly created/ended ones, to six and increments their version. It restores the original strict validator. This restores the policy, rather than reproducing original version counters. It refuses if any document has more than six reservations; wait for normal admission/cleanup to release reservations before retrying. It never truncates an array, deletes data, or removes an index.

```powershell
$capacityRollbackPath = 'C:/Users/This PC/.codex/tmp/scratch/meeting-capacity-rollback.json'
node scripts/migrations/20261201-meeting-capacity.mjs --rollback-plan | Out-File -LiteralPath $capacityRollbackPath -Encoding utf8
if ($LASTEXITCODE -ne 0) { throw 'Review capacity rollback findings' }
$capacityRollback = Get-Content -LiteralPath $capacityRollbackPath -Raw | ConvertFrom-Json
node scripts/migrations/20261201-meeting-capacity.mjs --rollback --writes-paused --media-rooms-drained "--expected-report-sha256=$($capacityRollback.reportSha256)"
```

Then restore the six-capacity backend. The older whole-schema rollback is a separate operation; roll back capacity first. If a partial rollback fails, retain paused writes and inspect a fresh capacity rollback plan.

## Verification

```powershell
node --check scripts/migrations/20261201-meeting-capacity.mjs
node --test scripts/migrations/20261130-meeting-schema.plan.test.mjs scripts/migrations/20261130-meeting-schema.mongodb.test.mjs scripts/migrations/20261201-meeting-capacity.mongodb.test.mjs
```

The capacity test starts its own disposable MongoDB 7.0.24 instance. It checks guarded dry-run/apply, existing OPEN upgrades, retained historical rows/metadata/indexes, bounded strict reservations, idempotence, lease/conflict rejection, and data-preserving rollback/reapply. It does not prove media throughput or latency. The separate backend/media load checks must measure 50 concurrent humans plus Javis, rejection of human 51, audio/video subscriptions, admission latency, and cleanup on the intended host/network.
