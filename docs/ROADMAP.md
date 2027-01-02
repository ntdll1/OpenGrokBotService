# Milestone Roadmap and Subagent Execution Plan

`OpenGrokBotService` is delivered incrementally across **five versioned milestones (`v0.1.0` – `v0.5.0`)**. Each milestone produces a runnable, end-to-end verifiable release built on the binary-verified architecture in [`docs/IMPLEMENTATION_DESIGN.md`](IMPLEMENTATION_DESIGN.md) and the Milestone 5 protocol specifications (`docs/spec-m5-*.md`).

---

## 1. Execution Model and Subagent Parallelization Rules

1. **Wave-Based DAG per Milestone (OpenClaw Native Subagents):**
   - **Foundation Wave:** Freezes shared types (`package.json`, `tsconfig.json`, `config.ts`, or `worker-pool-registry.ts`) so downstream parallel tasks have **zero cross-task import races**.
   - **Parallel Implementation Wave:** Independent OpenClaw subagents (`sessions_spawn` with `runtime = "subagent"`, `context = "isolated"`) run concurrently on **strictly disjoint sets of source and test files**.
   - **Integration Wave:** Wires completed modules into `src/ogbs/index.ts`, `src/ogbs/host/open-extension-registry.ts`, and `src/ogbs/edge/grokbot-service-adapter.ts`, running `npx tsc --noEmit` and end-to-end tests.
   - **Independent QA Gate:** Before tagging `v0.x.0`, an isolated reviewer subagent runs the full test suite and audits the milestone `git diff` and stage screenshots against `IMPLEMENTATION_DESIGN.md` and `spec-*.md`.
2. **Mandatory Per-Task Automated Tests, Host Environment Rules & Visual Screenshot Evidence:**
   - **Node 24 TypeScript Execution:** Pinned `"typescript": "^5.8.3"` and `"@bufbuild/protobuf": "^1.10.0"`. Every sub-task (`M*-T*`) runs `npx tsc --noEmit` and **`node --experimental-transform-types --test`** (required for TypeScript parameter properties on Node `v24.24.0`).
   - **Generated Bundle Cleanliness:** `tools/extract-e4c9fc7.mjs` patches `src/ported/e4c9fc7-core.cjs` + 7 worker scripts locally (gitignored via `src/ported/*` + `!src/ported/*.d.ts` so zero proprietary bundle code enters Git).
   - **Host Port & Display Isolation:** Never touch active host ports (`1337..1340`, `6080..6081`, `18443`, `18789`) or active X11 displays (`:1..:4`, `:50`, `:80`, `:97`, `:98`). All tests bind `:0` (ephemeral) or `28443` / `21337..21340` / `26080..26081`; Xvfb dynamically probes free displays `>= :99` and kills only its own `$XVFB_PID` (never `pkill Xvfb`).
   - **Visual Screenshot Verification (`artifacts/screenshots/<version>/<task>.png`):** Captured via **`/usr/bin/ffmpeg -y -loglevel error -f x11grab -video_size 1440x900 -i :<display> -frames:v 1 <out.png>`** (`tools/render-stage-screenshot.mjs` for sub-task test/protocol dashboards and `/loginDeepControl`, plus unpacked `/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot` launched with `--no-sandbox --disable-gpu --disable-dev-shm-usage --password-store=basic` and isolated `XDG_CONFIG_HOME` + `--user-data-dir` to avoid single-instance lock collisions).
3. **Release Criteria per Version:**
   - Zero TypeScript compiler errors (`strict: true`);
   - All cumulative unit and integration tests from `M1` through the current milestone pass;
   - Verified stage screenshots captured under `artifacts/screenshots/v0.x.0/` showing the real UI state free of error banners;
   - Independent QA subagent sign-off, clean Git commit, and annotated version tag (`v0.1.0` .. `v0.5.0`).

```mermaid
flowchart LR
  M1["M1 (v0.1.0): Core Bundle, PKCE Auth & Watch Stream"]
  M2["M2 (v0.2.0): SandAgentRunner & OpenAI SSE (Path A)"]
  M3["M3 (v0.3.0): Remote sand (:1337/:1339) & VNC/Gateway Proxy"]
  M4["M4 (v0.4.0): 4-CLI ACP Runner & Hook Steering (Path B)"]
  M5["M5 (v0.5.0): Multi-Bot Rooms, Memory, FTS, Cron & Docker"]

  M1 --> M2 --> M3 --> M4 --> M5
```

---

## 2. Milestone Breakdown (`v0.1.0` – `v0.5.0`)

### Milestone 1 (`v0.1.0`) — Core Bundle Patching, PKCE Sign-In, ConnectRPC Edge & Watch Stream

**Release Goal:** `e4c9fc7-core.cjs` (+ 7 worker scripts) boots cleanly on Node.js 22 `node:sqlite` (`inBox = false`, zero outbound `cursor.sh` traffic). An unmodified `Grok Bot 1.17.0` client (`SAND_ISOLATED_DEPLOYMENT=1`, `SAND_DEV_AUTH_FLOW=0`) completes browser PKCE login, manages `temporal` agents and rooms, paginates `ListGrokBotTranscriptEntries` (`seq DESC`), and holds `WatchGrokBotTranscripts`, `WatchSandBoxMigration`, and `local-exec-daemon` idle streams open with zero errors.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M1-T0** | Wave 0 — Workspace Foundation | `package.json`, `tsconfig.json`, `src/ogbs/config.ts`, `tools/render-stage-screenshot.mjs` | Node 24 + TypeScript 5.8 workspace setup, validated env config loader, and isolated Xvfb `>= :99` `ffmpeg x11grab` screenshot harness |
| **M1-T1** | Wave 1 — Parallel Subagent A | `tools/extract-e4c9fc7.mjs`, `src/ported/e4c9fc7-core.d.ts`, `src/ported/*` (generated), `test/m1-extract-core.test.ts` | Deterministic single-closure patcher producing `e4c9fc7-core.cjs` + `.d.ts` + 7 worker scripts; strips `@anysphere/tree-chunk-napi`, stubs missing `tree-sitter`, neutralizes `runHostMain()`, passes test + stage screenshot |
| **M1-T2** | Wave 1 — Parallel Subagent B | `tools/extract-117-protos.mjs`, `src/ogbs/proto/connect-framing.ts`, `src/ogbs/proto/aiserver-v1-descriptors.ts`, `test/m1-proto-connect.test.ts` | 5-byte Connect envelope codec (unary + server-stream, gzip, binary/JSON) and merged `1.17.0` protobuf schema registry (`proto-cold.cjs` + `proto.cjs` + coordinator) + empty `{}` fallback, passes test + stage screenshot |
| **M1-T3** | Wave 2 — Parallel Subagent A | `src/ogbs/edge/pkce-auth-controller.ts`, `test/m1-auth.test.ts` | `node:sqlite` `auth.db`; Mode A (`/auth/use-mc-auth-sot`, `/loginDeepControl`, `/auth/poll` `404->200`, `/oauth/token` 60s rotation grace window, `/auth/logout`), Mode B (`jwks.json`, `/oauth2/token` `"Bearer"`, relay), `/updates/*` `204` + `/loginDeepControl` UI screenshot |
| **M1-T4** | Wave 2 — Parallel Subagent B | `src/ogbs/transcript-watch/server-transcript-ledger-db.ts`, `src/ogbs/transcript-watch/watch-transcripts-hub.ts`, `test/m1-watch-ledger.test.ts` | Authoritative monotonic `updated_seq` ledger, `>1 MiB` `putBlob` re-inliner, `session_id` normalization & cursor echo, `seq DESC` pagination (`updated_seq_locked: true`), `body_omitted` (`blob_hash = undefined`), and `GrokBotAgentLiveState` (`120_000ms` TTL) + test & stage screenshot |
| **M1-T5** | Wave 3 Integration + Wave 4 QA Subagent | `src/ogbs/host/open-extension-registry.ts`, `src/ogbs/edge/grokbot-service-adapter.ts`, `src/ogbs/edge/box-vnc-gateway-proxy.ts` (HTTP shell), `src/ogbs/index.ts`, `test/m1-e2e-boot.test.ts` | Registers all 55 `HostExtensions` (including M1 `NullForeverBoxStub`, no-op `localExec.box` connection, and M1 `inference` stub; `EnsureSandBox` returns `{ vncDisabled: true, runState: ABSENT }`), wires roster/room CRUD + `WatchSandBoxMigration` + 5 `local-exec-daemon` stubs + real `Grok Bot 1.17.0` logged-in Xvfb UI screenshot -> **`git tag v0.1.0`** |

---

### Milestone 2 (`v0.2.0`) — Native `SandAgentRunner` & `OpenAIChatPromptExecutor` (Path A)

**Release Goal:** Complete 1:1 multi-turn conversations running through `e4c9fc7`'s native `SandAgentRunner`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `SelfSummaryHandler`, and `SandSteerInbox` over `/v1/chat/completions` SSE.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M2-T1** | Wave 1 — Parallel Subagent A | `src/ogbs/inference/openai-chat-prompt-executor.ts`, `src/ogbs/inference/open-host-inference.ts`, `test/m2-openai-executor.test.ts` | `OpenAIChatPromptExecutor extends BasePromptExecutor` + `buildWrappedOpenAIExecutor(state, cfg)` (`ProtoPromptBuilder(state)` + onion middlewares), `/v1/chat/completions` SSE -> `fullStream`, post-batch `user` screenshot injection + sliding-window pruning, custom model `SelfSummaryHandler` + stage screenshot |
| **M2-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/edge/grokbot-service-adapter.ts` (turn RPCs), `test/m2-turn-lifecycle.test.ts` | `SendGrokBotUserMessage` `clientNonce` deduplication, live token streaming, `SendMessage`/`UpdateState` loop (verified via `MockPromptExecutor` with `NullForeverBoxStub` `isAvailable=false` & no-op `localExec.box`), mid-turn steering (`runner.steer`), `Interrupt`, three-layer `StartFresh` & `RollBack`, crash recovery + stage screenshot |
| **M2-T3** | Wave 2 — Integration & QA Subagent | `src/ogbs/host/open-extension-registry.ts` (`createOpenHostInference` wiring), `test/m2-e2e-chat.test.ts` | Wires `createOpenHostInference` into `SandHost`; full M1+M2 regression + live `/v1/chat/completions` multi-turn, mid-turn steer, reset, and rollback E2E test; **Visual Screenshots:** real `Grok Bot 1.17.0` 1:1 streamed conversation, mid-turn steer response, and post-rollback transcript UI -> **`git tag v0.2.0`** |

---

### Milestone 3 (`v0.3.0`) — Decoupled Multi-Worker Remote `sand` (`:1337/:1339` & VNC/Gateway Proxy)

**Release Goal:** Zero-shared-disk cross-host sandbox execution (`Shell`, `AwaitShell`, FS tools, X11 `Computer`, `SandBrowserDriver` Playwright, attachments, `/cursor/stores`) and same-origin `:6080`/`:6081` VNC + `:1340` `forever-box` proxying against unmodified `sand-box-latest` (`520daed+`) containers.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M3-T0** | Wave 0 — Foundation | `src/ogbs/box/worker-pool-registry.ts`, `test/m3-worker-pool.test.ts` | Freezes `WorkerPoolRegistry` (`WorkerEndpoint`, `userId` RBAC, HMAC `network_token` mint/verify) and `IRemoteFileBox` interface before parallel M3 Wave 1 |
| **M3-T1** | Wave 1 — Parallel Subagent A | `src/ogbs/box/remote-worker-sand-box.ts`, `test/m3-remote-box.test.ts` | `RemoteWorkerSandBox` (`primaryEndpoint` & `ensureWindow` `x-exec-daemon-peer-token`, `:1337` `downloadFile`, `:1339` fork window router, `520daed` browser driver bootstrap) and `RoutingWorkerSandBox` wrapped in native `HostBox` + `ForeverBoxService` + stage screenshot |
| **M3-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/box/remote-file-and-store-bridge.ts`, `test/m3-file-bridge.test.ts` | Cross-host user attachment upload staging (`uploadFileViaExecDaemon` + `posix.basename`), remote `SendMessage` artifact pull (`downloadFile` -> `ingestBytes`), pre-turn `SkillStore` sync, and confined `/cursor/stores` `:1337` reads (`AgentStoreService`) + stage screenshot |
| **M3-T3** | Wave 1 — Parallel Subagent C | `src/ogbs/edge/box-vnc-gateway-proxy.ts`, `test/m3-vnc-proxy.test.ts` | `EnsureSandBox` URL builder, `Kit()`-immune path-prefixed static asset RBAC (`/box-vnc/<id>/*`, `/box-fork-vnc/<id>/*`), root `WS /websockify` worker/fork routing, and `/box-gateway/<id>/*` -> `:1340` 6-route allowlist with `Origin` strip & `Authorization: Bearer ${SANDBOX_GATEWAY_TOKEN}` + stage screenshot |
| **M3-T4** | Wave 2 — Integration & QA Subagent | `src/ogbs/host/open-extension-registry.ts` (`forever-box` wiring), `src/ogbs/edge/grokbot-service-adapter.ts` (`EnsureSandBox` & `AgentStoreService`), `test/m3-e2e-sandbox.test.ts` | Dedicated test container on high loopback ports (`21337..21340` / `26080..26081`) verifying `:1337` `Shell`/FS/X11/Playwright, cross-host attachments, and VNC/websockify handshake; **Visual Screenshots:** real `Grok Bot 1.17.0` executing sandbox `Shell`/browser tools with live embedded noVNC virtual desktop panel -> **`git tag v0.3.0`** |

---

### Milestone 4 (`v0.4.0`) — Four-CLI ACP Backend, Fail-Closed Host Isolation & Hook Steering (Path B)

**Release Goal:** Run turns through **Claude Code** (`claude-agent-acp`), **Codex CLI** (`codex-acp`), **Antigravity** (`agy acp`), and **Cursor Agent** (`cursor-agent acp`) via `e4c9fc7`'s `TurnExecutionRegistry`, with fail-closed Host-A tool blocking, loopback MCP sandbox tools, and timer-free `step_epoch` steering.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M4-T1** | Wave 1 — Parallel Subagent A | `bin/ogbs-steer-hook.mjs`, `src/ogbs/acp/acp-steer-coordinator.ts`, `test/m4-hook-steer.test.ts` | Zero-dep CLI hook script (`process.exit(0)` + per-CLI explicit JSON `deny` local Phase-1 allowlist; Phase-2 loopback drain) and `AcpSteerCoordinator` (`PENDING -> LEASED -> COMMITTED`, 4-signal `step_epoch` advancement, `text_delivered` idempotency, `session/cancel` cleanup) |
| **M4-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/acp/acp-process-supervisor.ts`, `src/ogbs/acp/internal-mcp-tool-bridge.ts`, `test/m4-acp-mcp.test.ts` | 1-process-per-`(agentId, sessionId)` stdio supervisor (sanitized `env`, isolated `HOME` / `CODEX_HOME` / `--gemini-dir`, `_meta.claudeCode.options`, `bwrap` wrapper) and loopback MCP server bridging `e4c9fc7` `turn-toolset.ts` tools (`SendMessage`, `UpdateState`, `RequestUserForm`, `:1337` tools) + callback-decoupled `/internal/acp-steer/drain` (`(req) => SteerDrainResponse`) + stage screenshot |
| **M4-T3** | Wave 2 — Integration Subagent | `src/ogbs/acp/acp-sand-runner.ts`, `src/ogbs/host/open-extension-registry.ts` (`RoutingTurnExecutionProvider`), `test/m4-acp-runner.test.ts` | Full-surface `BaseSandRunnerAdapter` (all 45+ methods & exact `runAutomationAsSubagent` / `wouldRecoverViaPrepend` signatures), `AcpSandRunner` (wires `InternalMcpToolBridge` drain callback to `AcpSteerCoordinator`, 1:1 streaming deduplication, room `SendMessage`-only silence, reset/rollback process teardown), and `RoutingTurnExecutionProvider` + stage screenshot |
| **M4-T4** | Wave 3 — Security & QA Subagent | `test/m4-e2e-acp.test.ts` | Adversarial fail-closed Host-A isolation test, parallel tool-batch steering test, and live ACP CLI turn E2E; **Visual Screenshots:** real `Grok Bot 1.17.0` completing an ACP-backed turn with remote `:1337` MCP tool call and mid-turn hook steer -> **`git tag v0.4.0`** |

---

### Milestone 5 (`v0.5.0`) — Multi-Bot Rooms, Interactive Cards, Memory Synthesis, FTS5 Search, Routines, Audio & Production Docker

**Release Goal:** Deliver and mount all modular M5 controllers by default in `bootOpenGrokBotService()` / `GrokBotServiceAdapter` — multi-bot `@mention` rooms, scheduled cron routines (`*Automation*` + `*Routine*`), interactive `UserForm` (Mode A + Mode B write-only) & `Widget` cards, two-stage memory synthesis + Skills/Files/Library side-panels, multi-tenant SQLite FTS5 `SearchGrokBotTranscripts`, approvals / outbound drafts / write-only secret vault cards, message emoji reactions & feedback voting, `AiService` STT/TTS audio + voice settings, and zero-proprietary-layer production Docker deployment.

| Task ID | Wave & Execution Role | Owned Files (100% Disjoint Implementation Branches) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M5-R1..R6** | Wave 0 — Binary Protocol Specifications | `docs/spec-m5-forms-widgets.md`, `docs/spec-m5-memory.md`, `docs/spec-m5-fts-search.md`, `docs/spec-m5-audio.md`, `docs/spec-m5-approvals-drafts.md`, `docs/spec-m5-reactions.md` | Binary-reverse-engineered `Grok Bot 1.17.0` + `e4c9fc7` wire contracts, Tag-8 `agent_state_changed` families, write-only zero-leak invariants, and descriptor extensions |
| **M5-T1A** | Wave 1 — Group Rooms Subagent (`m5-t1-rooms-cards`) | `src/ogbs/edge/group-rooms-controller.ts`, `test/m5-group-rooms.test.ts` | Multi-bot `@mention` group room orchestration, `@BotName` / `@agentId` priority routing, `maxBotChainHops` anti-loop relay, human preemption, `deliverableGroupPost` `SendMessage`-only silence, and real `Grok Bot 1.17.0` composite-avatar room UI verification |
| **M5-T2A** | Wave 1 — Routines Subagent (`m5-t2-sidepanels-routines`) | `src/ogbs/edge/routines-controller.ts`, `test/m5-routines.test.ts` | Dual `*Automation*` & `1.17.0` `*Routine*` RPCs, `FileAutomationStore` bridge, 5-minute minimum cron interval guard, due-tick scheduler, `RunGrokBotAgentAutomationNow` hidden `[routine]` wake turns, Tag-8 `automations` push, and real `Grok Bot 1.17.0` Routines UI verification |
| **M5-T3A** | Wave 1 — Docker Packaging Subagent (`m5-t3a-docker-packaging`) | `Dockerfile`, `.dockerignore`, `docker-compose.example.yml`, `test/m5-docker-packaging.test.ts` | Non-root Node 22 + `bwrap` production `Dockerfile` with zero proprietary runtime files in image layers, Mode 1 (`E4C9FC7_SOURCE_DIR` / `/app/ported-cache`) & Mode 2 (`src/ported:ro`) startup, zero-shared-disk two-service Compose topology, and live container E2E test |
| **M5-I1** | Wave 1 — Forms & Widgets Subagent (`m5-i1-forms-widgets`) | `src/ogbs/edge/forms-widgets-controller.ts`, `test/m5-forms-widgets.test.ts` | `RespondGrokBotWidget`, `DismissGrokBotWidget`, `SubmitGrokBotUserForm`, `DismissGrokBotUserForm`; Mode A structured values vs Mode B write-only zero-plaintext outcomes (`secureValueStorage`), non-blocking continuation wake, and real `Grok Bot 1.17.0` card UI verification |
| **M5-I2** | Wave 1 — Memory & Side-Panels Subagent (`m5-i2-memory`) | `src/ogbs/edge/memory-controller.ts`, `test/m5-memory.test.ts` | Two-stage `MemorySynthesisService` (Stage 1 proposal + Stage 2 independent audit), `ListGrokBotUserBotMemories`, Skills/Plugins CRUD & revisions, presigned Agent/Library Files CRUD, Subagents Tag-8 `agent_state_changed` fan-out, and real `Grok Bot 1.17.0` `BotConfigureDialog` / `InfoPane` UI verification |
| **M5-I3** | Wave 1 — FTS5 Search Subagent (`m5-i3-fts-search`) | `src/ogbs/edge/fts-search-controller.ts`, `test/m5-fts-search.test.ts` | Multi-tenant SQLite FTS5 `SearchGrokBotTranscripts` (`fts-search.db`), message & attachment indexing, HMAC-signed continuation cursors, synchronous `RollBack` / `StartFresh` / `DeleteAgent` purge, and real `Grok Bot 1.17.0` `Ctrl+K` Command Palette search UI verification |
| **M5-I4** | Wave 1 — Audio Subagent (`m5-i4-audio`) | `src/ogbs/edge/ai-audio-controller.ts`, `src/ogbs/proto/connect-framing.ts` (BiDi `501`), `test/m5-audio.test.ts` | `AiService/TranscribeAudio` (magic-byte MIME normalization -> `/audio/transcriptions`), `AiService/TextToSpeech` (28 Sand voices -> OpenAI voices -> `/audio/speech`), `SetGrokBotAgentVoice`, `StreamStt` HTTP/1.1 `501` fallback guard, keyless `FailedPrecondition` degradation, and real `Grok Bot 1.17.0` `voice_memo` UI verification |
| **M5-I5** | Wave 1 — Approvals & Drafts Subagent (`m5-i5-approvals-drafts`) | `src/ogbs/edge/approvals-drafts-controller.ts`, `test/m5-approvals-drafts.test.ts` | `ResolveGrokBotAutoReviewApproval`, `ResolveGrokBotLocalToolPermission`, `ResolveGrokBotConnectorGrant`, `SendGrokBotDraft`, `DiscardGrokBotDraft`, and `SubmitGrokBotSecret` (`IsolatedWriteOnlySecretVault` AES-256-GCM zero-plaintext-leak guarantee + `sweepStrandedCards`), and real `Grok Bot 1.17.0` UI verification |
| **M5-I6** | Wave 1 — Reactions & Feedback Subagent (`m5-i6-reactions`) | `src/ogbs/edge/reactions-controller.ts`, `src/ogbs/proto/aiserver-v1-descriptors.ts` (7-field `ReportAgentFeedbackRequest`), `test/m5-reactions.test.ts` | `ReactToGrokBotMessage` (`1.17.0` single-slot-per-reactor toggle/replace), `VoteGrokBotFeedback` 4-action state machine, `AiService/ReportAgentFeedback`, `ReactToMessage` MCP tool guardrails, and real `Grok Bot 1.17.0` reaction pills & feedback card UI verification |
| **M5-T3B** | Wave 2 — Full-Stack Integration & System E2E Subagent (`m5-t3b-integration`) | `src/ogbs/edge/grokbot-service-adapter.ts`, `src/ogbs/index.ts`, `package.json` (`0.5.0`), `README.md`, `docs/ROADMAP.md`, `test/m5-full-system-e2e.test.ts` | Zero-conflict 9-branch merge, default production mounting & full lifecycle coordination of all 8 M5 controllers in `bootOpenGrokBotService()`, `0.5.0` version bump, cumulative `M1`–`M5` regression pass, and real `Grok Bot 1.17.0` full-system E2E screenshot (`artifacts/screenshots/v0.5.0/m5-full-system-grokbot-117.png`) |
| **M5-T4** | Wave 3 — Final Release QA Subagent | Full repository & test suite (`M1`–`M5`) | Independent read-only final QA audit, complete regression & security/protocol checklist verification, fast-forward to `main`, and clean release tag -> **`git tag v0.5.0`** |
