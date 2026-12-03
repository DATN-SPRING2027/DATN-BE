# Local Meet runtime

This setup runs only LiveKit in Docker Desktop. The existing backend and Javis transport worker run on the host. It is a single-computer development configuration, with host ports bound to loopback and an advertised ICE address of `127.0.0.1`. It is not a production deployment or a cross-network media configuration. Javis connects media transport; its AI brain remains unavailable.

## Prerequisites and credentials

Use Docker Compose v2 or later, PowerShell 7, and the repository's supported Node runtime with `--env-file` support. Start from the backend repository root. Configure the existing private backend `.env` and apply the meeting database migration from the separate DB change before starting the backend. This Compose file does not provision MongoDB, Redis, IAM users, or project membership.

Generate a private env file once. The command refuses to overwrite existing credentials and does not print them. All generated values are hexadecimal, so they can safely be interpolated into the YAML configuration. The repository ignores `.env.local` files; keep the generated file private.

```powershell
$meetEnvPath = Join-Path (Get-Location) 'deploy/meet/.env.local'
if (Test-Path -LiteralPath $meetEnvPath) { throw 'Meet credentials already exist; preserve them or rotate deliberately.' }
$meetValues = Get-Content -LiteralPath 'deploy/meet/.env.example' -Raw
foreach ($meetName in @('LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'JAVIS_WORKER_SECRET')) {
    $meetBytes = [byte[]]::new(32)
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($meetBytes)
    $meetValue = [Convert]::ToHexString($meetBytes).ToLowerInvariant()
    $meetValues = $meetValues.Replace("$meetName=", "$meetName=$meetValue")
}
[System.IO.File]::WriteAllText($meetEnvPath, $meetValues)
```

Do not put production credentials in this file. Do not use `docker compose config` without `--quiet`, or print container environment/inspect output: the expanded configuration contains the LiveKit secret. Compose rejects missing/blank key and secret values; the template has no default key. The backend and worker additionally validate required secret lengths. Manually edited values must remain random hexadecimal strings.

## Start and stop

Validate without displaying secrets, then start LiveKit:

```powershell
docker compose --env-file deploy/meet/.env.local -f deploy/meet/compose.yaml config --quiet
docker compose --env-file deploy/meet/.env.local -f deploy/meet/compose.yaml up -d
npm run build
```

In two host terminals, from the same repository root:

```powershell
# Terminal 1: normal backend dependencies/configuration come from .env.
node --env-file=.env --env-file=deploy/meet/.env.local dist/main.js
```

```powershell
# Terminal 2: worker is loopback-only and requires its shared bearer secret.
node --env-file=deploy/meet/.env.local dist/services/meeting/javis/main.js
```

Shell environment variables take precedence over Node env files. Clear stale `LIVEKIT_*`, `MEETING_*`, and `JAVIS_WORKER_*` overrides before running these commands. The backend must listen on port `3001` and be reachable from Docker Desktop through `host.docker.internal`; a host-only `127.0.0.1` backend bind prevents webhook delivery. Use the normal app authentication/project membership flow to create and join a meeting.

The browser/worker signaling endpoint is `ws://127.0.0.1:7880`, backend management is `http://127.0.0.1:7880`, RTC TCP is `7881`, and RTC UDP is `7882`. LiveKit signs callbacks to `http://host.docker.internal:3001/api/v1/meetings/webhook` with the same key/secret used by the backend. On Windows this name resolves through Docker Desktop; the `host-gateway` mapping also supports compatible Linux Docker hosts. A host firewall may need to allow Docker-to-host backend traffic without publishing the backend to an untrusted network.

Stop the backend and worker with Ctrl+C in their terminals. Remove only this Compose project's media container/network:

```powershell
docker compose --env-file deploy/meet/.env.local -f deploy/meet/compose.yaml down
```

The env file remains for subsequent starts. Do not stop an unrelated LiveKit instance already using these ports; coordinate its replacement before starting this setup.

## Checks and lifecycle guarantees

The image is pinned to LiveKit `v1.13.11`, digest `sha256:25cd902de7cacbd5f1f779f6a6ac1eae20ba8f56b0935934ce6b0ab80d1e3d20`. Its `LIVEKIT_CONFIG` YAML input is supported by the pinned binary. `room.auto_create: false` is required: a valid old join token must not recreate a room after it is ended/deleted. `LIVEKIT_AUTO_CREATE_DISABLED=true` in the backend only asserts that this server configuration exists. Do not remove the server setting or add unsupported token-revocation configuration as a substitute.

After the services are running, execute:

```powershell
npm run test:meeting
node --env-file=deploy/meet/.env.local scripts/tests/meeting-media.integration.mjs
```

The integration test uses an isolated disposable room and checks actual media, human capacity with Javis present, cleanup, and rejection of old tokens after room deletion. It does not validate IAM/BFF/browser controls; complete the real browser flow separately. See [meetings-runtime.md](meetings-runtime.md) for the API, persistence, capacity, worker authentication, and reactive IAM reconciliation boundaries.

## Production handoff

Production requires a separate reviewed deployment. Configure public `wss://` signaling and `https://` management URLs, trusted TLS certificates/reverse proxy, a publicly reachable advertised ICE address, and firewall/NAT rules for the configured RTC TCP and UDP ports. Keep management credentials and worker control private. Configure a backend-reachable HTTPS webhook endpoint and the matching signing key. Preserve `room.auto_create: false` and rerun the ended-token/capacity/media checks after configuration or image changes.

Networks that block direct RTC require an explicitly provisioned TURN service, its public reachable ports, and appropriate TLS certificates for TURN/TLS. This local configuration enables RTC/TCP fallback but does not provision or verify TURN, TLS, remote clients, or production firewall behavior. None of those services has been deployed by these files.
