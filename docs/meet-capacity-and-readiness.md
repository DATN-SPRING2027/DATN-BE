# Meet capacity, 2-vCPU planning budget and Javis readiness

Status: feature review, not performance approval. Assessment date: 2026-12-03. Load observations below were recorded on 2026-12-01–02.

## What is implemented

Project-scoped Meet uses LiveKit for realtime media and the existing application for identity, membership, meeting metadata and host controls. The frontend provides prejoin device preview, presence, audio/video controls, screen sharing, equal paginated grids, pin/speaker view, participants, ephemeral chat, library-image reactions, raised hands, device settings, invite copy, leave/end and reconnect states. Shared screens have their own fullscreen control and a compact translucent member disclosure. Small windows scroll instead of clipping the presentation controls or chat composer.

The application policy is **50 human participants per room plus one authorized Javis agent**. This is an admission limit, not a statement that any server can sustain 50 cameras. No server-wide active-room or aggregate-participant quota is implemented. The application does not lower the 50-person policy automatically when deployed on 2 vCPU.

## Javis / Jarvis: transport is ready, intelligence is deferred

The shipped fixed display name and protocol identity are `Javis` / `javis`; "Jarvis" in planning refers to this same assistant, not a second agent.

- A host can invite/remove one Javis participant. The worker has authenticated loopback controls, session/lease handling and a real LiveKit connection.
- One worker process has a configured ceiling of 32 simultaneous Javis sessions. This bounds agent slots, not human meeting count, and does not establish the CPU capacity to run 32 agent-equipped rooms.
- The transport can receive microphone audio and publish bounded PCM audio through the future brain interface. Local integration exercised bidirectional media.
- `brainConnected:false` is explicit. Received audio is discarded while no brain is configured; no transcript or meeting audio is persisted by this feature.
- No LLM, document reasoning, speech recognition, speech synthesis, wake-word recognition, realtime answer generation or private AI transport is implemented. Private/shared AI views report the unavailable brain rather than simulating answers.
- CPU/RAM and concurrency for a future AI implementation are **not included** in the 2-vCPU budget below. Even an invited transport-only Javis adds receiving/decoding work; remove it for the initial human-only capacity measurement and measure it separately before enabling it routinely.

## Evidence actually measured

The machine used for the local tests is an i5-1340P laptop with approximately 15.6 GiB physical RAM. It also hosts the services, load clients and other applications. It is **not** a controlled 2-vCPU server test. See [the validation record](meet-validation-2026-12-02.md) for detailed methods and limitations.

| Test | Result | What it establishes |
| --- | --- | --- |
| Two real desktop browsers | Camera, screen share, chat, reactions, controls and reconnect cases observed | Named functional cases, not a multi-user latency SLA |
| Twelve quiet authenticated participants | Presence, equal grid and pagination exercised | UI/presence behavior with twelve real connections, not twelve active cameras |
| Fifty human RTC connections plus one authorized agent | Human 51 rejected; agent media and ended-room old-token protection passed | Admission/authorization capacity, not 50-camera performance |
| Ten full native clients, 120 seconds | Failed: 79/90 video routes; receiver video p95 6,694 ms; data RTT p95 17,998 ms | The combined laptop/client/SFU workload failed |
| Ten native clients, four selected cameras each, 120 seconds | Failed: 39/40 video routes; video p95 767 ms; data RTT p95 28,187 ms; free RAM reached 98 MiB | Fewer camera subscriptions did not satisfy all gates |
| Optimized ten-client all-to-all, 120 seconds | Failed: 79/90 video routes; video p95 1,674 ms; data RTT p95 4,195 ms; all 240 echo probes returned | Reader allocation/callback optimization did not establish acceptance |
| Pre-encoded SFU traffic: ten publishers plus ten subscribers, 90 seconds | Media packet loss 0.009%; approximately 61.1 Mbps outbound; data echo failed with 144/150 replies | Favorable forwarding evidence, not a complete pass or a ten-browser test |
| Short reader diagnostics | Native decoder counters and JavaScript readers sometimes disagree; no isolated production fix | SDK/reader-path suspicion, not proof of one root cause |

Failed native tests do not run the React frontend and do not measure CSS/rendering latency. The product uses the browser SDK; the load scripts use the Node RTC SDK. Their performance is not assumed equivalent. Hardware pressure is observed, but neither a hardware-only cause nor an intrinsic LiveKit ten-user ceiling has been proven.

## Proposed 2-vCPU deployment assumptions

Only the CPU count is currently specified for the budgeted server. The following estimates assume **2 vCPU with stable available CPU time, at least 4 GB RAM, Linux, a 1-Gbps network interface and at least 50 Mbps of sustained usable outbound capacity**. A 1-Gbps port does not establish actual throughput or the provider's traffic allowance. CPU generation, shared/burst limits, RAM, location, network path and concurrent application workload remain unconfirmed.

The budget assumes one LiveKit node, human audio/video only, no recording/egress/transcoding or AI inference, and no competing backend/database workload on those same two CPUs. It targets 360p camera input at approximately 15 fps initially, no more than four received cameras per client, lower layers for small tiles and at most one focused screen share. These are **proposed test settings**, not changes applied by this PR: the current product capture target remains 720p/30 with simulcast, and grid capacity follows the viewport.

Do not copy these numbers to an all-in-one 2-vCPU server hosting the full product, databases and AI. That deployment needs a new aggregate workload measurement. Adding RAM alone cannot establish CPU or network capacity.

## How many people and rooms to budget initially

These are deliberately conservative **planning scenarios to test**, not measured capacities, hard failure thresholds, automatic code limits or a production commitment. Start with a budget of approximately **8–10 concurrently publishing human cameras across the entire node**, then establish the real envelope on the actual host.

| Alternative starting scenario | Simultaneously active rooms | Humans in each room | Aggregate humans |
| --- | --- | --- | --- |
| One team meeting | 1 | 8–10 | 8–10 |
| Two small meetings | 2 | 4–5 | 8–10 |
| Several small calls | 3 | 2–3 | 6–9 |

The rows are **alternatives**, not additive allowances. This does not predict that a fourth small room must fail or that ten participants must succeed. A room with mostly muted/camera-off users is a different workload; its 2-vCPU capacity has not been measured. One room with fifty connected people and only a few active cameras is not equivalent to fifty simultaneously active cameras and is not certified by these estimates.

Creating an OPEN meeting record does not itself start a LiveKit media room; media is ensured on admission. Many meeting records can therefore exist without the load of many active calls. No maximum count of stored or empty meetings was benchmarked, and it must not be presented as an active-room capacity claim. Multiple active rooms share the node's CPU and network rather than receiving the full server budget each.

## Why subscriptions and bandwidth matter

For illustration, ten clients each receiving four video tracks averaging 0.3 Mbps require about `10 × 4 × 0.3 = 12 Mbps` video outbound. At an assumed 32 kbps per received audio track, all-to-all audio adds about `10 × 9 × 0.032 = 2.88 Mbps`. Adding an illustrative 30% allowance gives approximately 19.3 Mbps before extra screen-share, TURN or other workloads. These bitrate/overhead assumptions are arithmetic examples, not measured defaults or guarantees.

Fifty clients each receiving all forty-nine cameras at 1.5 Mbps would require approximately `50 × 49 × 1.5 = 3,675 Mbps` of video outbound alone. The current frontend avoids receiving every camera by subscribing to the visible page. Room count alone is therefore an inadequate sizing metric.

LiveKit's [deployment guidance](https://docs.livekit.io/transport/self-hosting/deployment/) identifies CPU and bandwidth as the main scalability constraints and recommends compute-optimized infrastructure and 10-Gbps-or-faster networking for production. A 1-Gbps interface above is a small pilot assumption, not that official production recommendation. The [benchmarking guide](https://docs.livekit.io/transport/self-hosting/benchmark/) requires a sufficiently provisioned load generator; a self-hosted room must fit on one node. None of its dedicated-host results is treated as a benchmark of this proposed 2-vCPU server.

## Proposed acceptance before increasing the operating budget

For each candidate scenario, use the real deployment region/network and the intended browser path. The server and full encoding/decoding load generators must be measured separately. Keep codec, quality, visible subscriptions and active speakers documented. An adaptive quality reduction must be reported rather than silently counted as the configured input resolution.

Proposed project targets for a 30-minute steady-state pilot after a separate warm-up are:

- Every expected selected video and remote audio route remains covered; no sustained freeze, unexplained disconnect or missing route.
- Mouth-to-ear audio p95 at most 300 ms and capture-to-display video p95 at most 500 ms under the stated network conditions. The prior native receiver-zero metric is not automatically equivalent to browser capture-to-display or acoustic mouth-to-ear measurement.
- Media packet loss below 1% over the measured interval and no progressive latency or memory growth. Measure bursts as well as the interval average.
- Server CPU and egress retain approximately 30% headroom; no swapping or memory-pressure event. This headroom is a planning target rather than an SDK requirement.
- Test the screen-share scenario separately, then add the transport-only Javis and measure its overhead before assigning an operating budget to either variant.

These targets do not weaken or retrospectively replace the existing failing test gates. No proposed scenario above has yet passed this acceptance on a 2-vCPU server. Until that measurement exists, the answer is **a 1–3 small-room pilot is the planning budget; sustained 50-camera capacity and the actual maximum room count remain unverified**.
