# Milestone Roadmap and Subagent Execution Plan

`OpenGrokBotService` is delivered incrementally across **five versioned milestones (`v0.1.0` – `v0.5.0`)**, totaling **20 atomic tasks**. Each milestone produces a runnable, end-to-end verifiable release built on the binary-verified architecture in [`docs/IMPLEMENTATION_DESIGN.md`](IMPLEMENTATION_DESIGN.md).

---

## 1. Execution Model and Subagent Parallelization Rules

1. **Wave-Based DAG per Milestone:**
   - **Foundation Wave:** Freezes shared types, protobuf descriptors, or bundle exports so downstream tasks compile against stable contracts.
   - **Parallel Implementation Wave:** Independent worker subagents run concurrently (`collect = true`, joined synchronously via `agents_wait` with `awaitResults = true`). **Every parallel worker owns a strictly disjoint set of source and test files** to prevent edit conflicts.
   - **Integration Wave:** Wires completed modules into `src/ogbs/index.ts` and `src/ogbs/host/open-extension-registry.ts`, running `tsc --noEmit` and end-to-end smoke tests.
   - **Independent QA Gate:** Before tagging `v0.x.0`, an isolated reviewer subagent (`context = "isolated"`) runs the full test suite (`node --test`) and audits the milestone `git diff` against `IMPLEMENTATION_DESIGN.md` and `spec-*.md`.
2. **Mandatory Per-Task Automated Tests & Visual Screenshot Evidence:**
   - **Every sub-task (`M*-T*`)** MUST ship with deterministic `node --test` unit/integration tests covering its normal path and edge/error cases before merging into the wave.
   - **Generated Bundle Cleanliness:** `tools/extract-e4c9fc7.mjs` extracts and patches `src/ported/e4c9fc7-core.cjs` + 7 worker scripts locally from an official `sand-box-e4c9fc7` image/directory (gitignored so no proprietary bundle code enters Git; only clean TypeScript declarations `src/ported/*.d.ts` are committed).
   - **Visual Screenshot Verification (`artifacts/screenshots/<milestone>/`):** Every milestone stage (and visual sub-stage) captures real PNG screenshots inside an **isolated Xvfb display (e.g., `:99`, never touching host displays `:1`–`:3`)** driving Chromium (`/loginDeepControl` PKCE UI, VNC viewer, and diagnostic dashboards) and the unmodified **`Grok Bot 1.17.0` desktop client** (`SAND_ISOLATED_DEPLOYMENT=1`, `SAND_DEV_AUTH_FLOW=0`, isolated `--user-data-dir`).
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
| **M1-T1** | Wave 1 — Foundation Worker | `package.json`, `tsconfig.json`, `tools/extract-e4c9fc7.mjs`, `src/ported/*` (generated), `src/ogbs/config.ts`, `test/m1-extract-core.test.ts` | Deterministic single-closure patcher producing `e4c9fc7-core.cjs` + `.d.ts` + 7 worker scripts; strips `@anysphere/tree-chunk-napi`, stubs missing `tree-sitter`, neutralizes `runHostMain()`, and verifies clean Node 22 exports |
| **M1-T2** | Wave 2 — Parallel Subagent A | `tools/extract-117-protos.mjs`, `src/ogbs/proto/connect-framing.ts`, `src/ogbs/proto/aiserver-v1-descriptors.ts`, `test/m1-proto-connect.test.ts` | 5-byte Connect envelope codec (unary + server-stream, gzip, binary/JSON) and merged `1.17.0` protobuf schema registry (`proto-cold.cjs` + `proto.cjs` + coordinator), including empty proto3 `{}` read-only fallback |
| **M1-T3** | Wave 2 — Parallel Subagent B | `src/ogbs/edge/pkce-auth-controller.ts`, `test/m1-auth.test.ts` | `node:sqlite` `auth.db`; Mode A (`/auth/use-mc-auth-sot`, `/loginDeepControl`, `/auth/poll` `404->200`, `/oauth/token` 60s rotation grace window, `/auth/logout`), Mode B (`jwks.json`, `/oauth2/token` `"Bearer"`, relay expired-Bearer exemption), `/updates/*` `204` |
| **M1-T4** | Wave 2 — Parallel Subagent C | `src/ogbs/transcript-watch/server-transcript-ledger-db.ts`, `src/ogbs/transcript-watch/watch-transcripts-hub.ts`, `test/m1-watch-ledger.test.ts` | Authoritative monotonic `updated_seq` ledger, `>1 MiB` `putBlob` re-inliner, `session_id` normalization & cursor echo, `seq DESC` pagination (`updated_seq_locked: true`), `body_omitted` (`blob_hash = undefined`), and `GrokBotAgentLiveState` (`120_000ms` TTL + 30s renewals) |
| **M1-T5** | Wave 3 Integration + Wave 4 QA Subagent | `src/ogbs/host/open-extension-registry.ts`, `src/ogbs/edge/grokbot-service-adapter.ts`, `src/ogbs/edge/box-vnc-gateway-proxy.ts` (HTTP shell), `src/ogbs/index.ts`, `test/m1-e2e-boot.test.ts` | Registers all 55 `HostExtensions` (18 active + 37 local stubs), wires roster/room CRUD + `WatchSandBoxMigration` + 5 `local-exec-daemon` idle stubs; **Visual Screenshots:** `/loginDeepControl` PKCE approval page + real `Grok Bot 1.17.0` main window logged in showing created `temporal` agents & rooms on isolated Xvfb -> **`git tag v0.1.0`** |

---

### Milestone 2 (`v0.2.0`) — Native `SandAgentRunner` & `OpenAIChatPromptExecutor` (Path A)

**Release Goal:** Complete 1:1 multi-turn conversations running through `e4c9fc7`'s native `SandAgentRunner`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `SelfSummaryHandler`, and `SandSteerInbox` over `/v1/chat/completions` SSE.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M2-T1** | Wave 1 — Parallel Subagent A | `src/ogbs/inference/openai-chat-prompt-executor.ts`, `src/ogbs/inference/open-host-inference.ts`, `test/m2-openai-executor.test.ts` | `OpenAIChatPromptExecutor extends BasePromptExecutor` + `buildWrappedOpenAIExecutor(state, cfg)` (`ProtoPromptBuilder(state)` + onion middlewares), `/v1/chat/completions` SSE -> `fullStream`, post-batch `user` screenshot injection + sliding-window pruning, custom model `SelfSummaryHandler` |
| **M2-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/edge/grokbot-service-adapter.ts` (turn RPCs), `src/ogbs/host/open-extension-registry.ts` (inference & runner binding), `test/m2-turn-lifecycle.test.ts` | `SendGrokBotUserMessage` `clientNonce` deduplication, live token streaming, `SendMessage`/`UpdateState` loop, mid-turn steering (`runner.steer`), `InterruptGrokBotAgentRun`, three-layer `StartFresh` & `RollBack` (`RunnerRegistry` + `store.db` + `blobs.db`), startup crash recovery |
| **M2-T3** | Wave 2 — Integration & QA Subagent | `test/m2-e2e-chat.test.ts` | Full M1+M2 regression + live `/v1/chat/completions` multi-turn, mid-turn steer, reset, and rollback E2E test; **Visual Screenshots:** real `Grok Bot 1.17.0` 1:1 streamed conversation, mid-turn steer response, and post-rollback transcript UI -> **`git tag v0.2.0`** |

---

### Milestone 3 (`v0.3.0`) — Decoupled Multi-Worker Remote `sand` (`:1337/:1339` & VNC/Gateway Proxy)

**Release Goal:** Zero-shared-disk cross-host sandbox execution (`Shell`, `AwaitShell`, FS tools, X11 `Computer`, `SandBrowserDriver` Playwright, attachments, `/cursor/stores`) and same-origin `:6080`/`:6081` VNC + `:1340` `forever-box` proxying against unmodified `sand-box-latest` (`520daed+`) containers.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M3-T1** | Wave 1 — Parallel Subagent A | `src/ogbs/box/worker-pool-registry.ts`, `src/ogbs/box/remote-worker-sand-box.ts`, `test/m3-remote-box.test.ts` | `WorkerPoolRegistry` (RBAC + HMAC `network_token`), `RemoteWorkerSandBox` (`primaryEndpoint` & `ensureWindow` `x-exec-daemon-peer-token`, `:1337` `downloadFile`, `:1339` fork window router, `520daed` browser driver bootstrap), and `RoutingWorkerSandBox` wrapped in native `HostBox` + `ForeverBoxService` |
| **M3-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/box/remote-file-and-store-bridge.ts`, `test/m3-file-bridge.test.ts` | Cross-host user attachment upload staging (`uploadFileViaExecDaemon` + `posix.basename`), remote `SendMessage` artifact pull (`downloadFile` -> `ingestBytes`), pre-turn `SkillStore` sync, and confined `/cursor/stores` `:1337` reads (`AgentStoreService`) |
| **M3-T3** | Wave 1 — Parallel Subagent C | `src/ogbs/edge/box-vnc-gateway-proxy.ts`, `test/m3-vnc-proxy.test.ts` | `EnsureSandBox` URL builder, `Kit()`-immune path-prefixed static asset RBAC (`/box-vnc/<id>/*`, `/box-fork-vnc/<id>/*`), root `WS /websockify` worker/fork routing, and `/box-gateway/<id>/*` -> `:1340` 6-route allowlist with `Origin` strip & `Authorization: Bearer ${SANDBOX_GATEWAY_TOKEN}` |
| **M3-T4** | Wave 2 — Integration & QA Subagent | `src/ogbs/host/open-extension-registry.ts` (`forever-box` wiring), `test/m3-e2e-sandbox.test.ts` | Live container E2E test verifying `:1337` `Shell`/FS/X11/Playwright, cross-host attachments, and VNC/websockify handshake; **Visual Screenshots:** real `Grok Bot 1.17.0` executing sandbox `Shell`/browser tools with live embedded noVNC virtual desktop panel rendered -> **`git tag v0.3.0`** |

---

### Milestone 4 (`v0.4.0`) — Four-CLI ACP Backend, Fail-Closed Host Isolation & Hook Steering (Path B)

**Release Goal:** Run turns through **Claude Code** (`claude-agent-acp`), **Codex CLI** (`codex-acp`), **Antigravity** (`agy acp`), and **Cursor Agent** (`cursor-agent acp`) via `e4c9fc7`'s `TurnExecutionRegistry`, with fail-closed Host-A tool blocking, loopback MCP sandbox tools, and timer-free `step_epoch` steering.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M4-T1** | Wave 1 — Parallel Subagent A | `bin/ogbs-steer-hook.mjs`, `src/ogbs/acp/acp-steer-coordinator.ts`, `test/m4-hook-steer.test.ts` | Zero-dep CLI hook script (`process.exit(0)` + per-CLI explicit JSON `deny` local Phase-1 allowlist; Phase-2 loopback drain) and `AcpSteerCoordinator` (`PENDING -> LEASED -> COMMITTED`, 4-signal `step_epoch` advancement, `text_delivered` idempotency, `session/cancel` cleanup) |
| **M4-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/acp/acp-process-supervisor.ts`, `src/ogbs/acp/internal-mcp-tool-bridge.ts`, `test/m4-acp-mcp.test.ts` | 1-process-per-`(agentId, sessionId)` stdio supervisor (sanitized `env`, isolated `HOME` / `CODEX_HOME` / `--gemini-dir`, `_meta.claudeCode.options`, `bwrap` wrapper) and loopback MCP server bridging `e4c9fc7` `turn-toolset.ts` tools (`SendMessage`, `UpdateState`, `RequestUserForm`, `:1337` tools) |
| **M4-T3** | Wave 2 — Integration Subagent | `src/ogbs/acp/acp-sand-runner.ts`, `src/ogbs/host/open-extension-registry.ts` (`RoutingTurnExecutionProvider`), `test/m4-acp-runner.test.ts` | Full-surface `BaseSandRunnerAdapter` (all 45+ methods & exact `runAutomationAsSubagent` / `wouldRecoverViaPrepend` signatures), `AcpSandRunner` (1:1 streaming deduplication, room `SendMessage`-only silence, reset/rollback process teardown), and `RoutingTurnExecutionProvider` |
| **M4-T4** | Wave 3 — Security & QA Subagent | `test/m4-e2e-acp.test.ts` | Adversarial fail-closed Host-A isolation test, parallel tool-batch steering test, and live ACP CLI turn E2E; **Visual Screenshots:** real `Grok Bot 1.17.0` completing an ACP-backed turn with remote `:1337` MCP tool call and mid-turn hook steer -> **`git tag v0.4.0`** |

---

### Milestone 5 (`v0.5.0`) — Multi-Bot Rooms, Memory Synthesis, FTS Search, Routines, Cards & Packaging

**Release Goal:** Activate and verify multi-bot `@mention` rooms, two-stage background memory synthesis, SQLite FTS search, scheduled routines (`*Automation*` + `*Routine*`), interactive approval/form/widget cards, optional STT/TTS forwarding, and production Docker deployment.

| Task ID | Wave & Execution Role | Owned Files (Disjoint per Wave) | Deliverable & Verification |
| :--- | :--- | :--- | :--- |
| **M5-T1** | Wave 1 — Parallel Subagent A | `src/ogbs/edge/grokbot-service-adapter.ts` (rooms & interactive cards), `test/m5-rooms-cards.test.ts` | End-to-end multi-bot room orchestration (`GroupChatGlue` + `GroupChatOrchestrator`, `@mention` priority, human preemption, `deliverableGroupPost` `SendMessage`-only silence) and interactive cards (`RequestUserForm`, `Widget`, `Draft`, `Secret`, `AutoReview`, reactions) |
| **M5-T2** | Wave 1 — Parallel Subagent B | `src/ogbs/edge/sidepanels-routines-ai.ts`, `test/m5-memory-cron-search.test.ts` | Two-stage `MemorySynthesisService` + Tag-8 `agent_state_changed` + `ListGrokBotUserBotMemories`, `SearchIndexService` FTS5 (`SearchGrokBotTranscripts`), `*Automation*` & `*Routine*` CRUD/cron/run-now, and `AiService` (`TranscribeAudio` / `TextToSpeech`) |
| **M5-T3** | Wave 2 — Packaging & Desktop E2E Subagent | `Dockerfile`, `.dockerignore`, `docker-compose.example.yml`, `test/m5-full-system-e2e.test.ts` | Standalone container build + full E2E verification; **Visual Screenshots:** real `Grok Bot 1.17.0` multi-bot `@mention` room chat, interactive `RequestUserForm`/Widget card, Memory side-panel facts, and Routines panel |
| **M5-T4** | Wave 3 — Final Release QA Subagent | Full repository & test suite (`M1`–`M5`) | Complete regression run, final security & protocol checklist verification, and clean release tag -> **`git tag v0.5.0`** |
