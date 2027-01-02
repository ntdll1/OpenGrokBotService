# Milestone 5 Two-Stage Memory Synthesis & Right-Side `InfoPane` Side-Panel Specification

This specification provides the binary-verified wire contracts, desktop client (`Grok Bot 1.17.0` / `asar-1.17`) state-invalidation rules, `e4c9fc7-core.cjs` two-stage memory storage internals, and single-responsibility TypeScript controller architecture (`src/ogbs/edge/memory-controller.ts`) for **Two-Stage Memory Synthesis** and the **Right-Side `InfoPane` / `BotConfigureDialog` Panels** (Memories, Skills, Files/Library, and Running Subagents).

> **Atomic Scope Note (`M5-R2`):** This specification covers **Two-Stage Memory Synthesis**, **Watch Tag-8 `GrokBotTranscriptWatchAgentStateChanged`**, and the **`InfoPane` / `BotConfigureDialog` Memory, Skills, Files, and Subagents RPCs** implemented by `src/ogbs/edge/memory-controller.ts`. SQLite FTS5 transcript search (`SearchGrokBotTranscripts`) and `AiService` audio (`TranscribeAudio` / `TextToSpeech`) are intentionally excluded and specified in their own dedicated atomic specs.

---

## 1. End-to-End Architecture & Data Flow

```mermaid
sequenceDiagram
  participant UI as Grok Bot 1.17.0 Renderer<br/>(InfoPane / BotConfigureDialog)
  participant Coord as node-agent-coordinator/main.cjs<br/>(Watch Tail & sP Family Refresher)
  participant Edge as OpenGrokBotService Edge<br/>(memory-controller.ts + WatchHub)
  participant Host as e4c9fc7 SandHost<br/>(MemoryService + FileSkillStore)
  participant Synth as MemorySynthesisService<br/>(Two-Stage: Proposal + Verification)

  Note over Host,Synth: Path A (SandAgentRunner) or Path B (AcpSandRunner)
  alt Explicit Tool Write / Forget
    Host->>Host: UpdateState(target="memory"|"skill", scope="agent"|"user")
    Host->>Edge: Hook notifies (agentId, scope, family)
  else Post-Turn Two-Stage Memory Synthesis (sand_memory_dreaming = true)
    Host->>Synth: recordTurn(agentId, { occurredAt, user, assistant })
    Note right of Synth: 15s debounce (or flushSynthesisNow())
    Synth->>Synth: Stage 1: <<SAND_MEMORY_SYNTHESIS_V1>> -> {"changes":[...]}
    Synth->>Synth: Stage 2: <<SAND_MEMORY_SYNTHESIS_VERIFICATION_V1>> -> {"approved":true}
    Synth->>Host: applySynthesis(snapshot, proposal) -> profile.md / log/YYYY-MM.md
    Synth->>Edge: Post-commit hook (result === "committed")
  end

  Edge-->>Coord: WatchGrokBotTranscripts Tag 8: agent_state_changed<br/>{ agent_id, families: ["memoryFacts" | "botSkills" | "libraryFiles" | "subagents"] }
  Coord->>Coord: Filter Gj & check isServedByServer(agentId, family)
  Coord-->>UI: IPC emit ("agents-bot-memory-facts" / "agents-bot-skills" / "agents-bot-library-files" / "agents-subagents-changed")
  UI->>Edge: Revalidate ConnectRPC (ListGrokBotUserBotMemories, GetGrokBotTeamContextSummary, ListGrokBotAgentBotSkills, ListGrokBotAgentFiles, ...)
  Edge-->>UI: Tenant-isolated Protobuf response
```

---

## 2. Watch Tag-8 `GrokBotTranscriptWatchAgentStateChanged` Binary Contract

### 2.1 Protobuf Wire Definition (`aiserver-v1-descriptors.ts`)

Within `aiserver.v1.GrokBotTranscriptWatchFrame` (`oneof frame`, **Tag `8`: `agent_state_changed`**):

```protobuf
message GrokBotTranscriptWatchAgentStateChanged {
  string agent_id = 1;                                         // MUST be a non-empty roster agentId
  repeated string families = 2;                                // Case-sensitive family tokens (see §2.2)
  int64 changed_at_ms = 3;                                     // Unix epoch ms (BigInt in @bufbuild/protobuf)
  repeated GrokBotSubagentActivityChange subagent_activity = 4;// Optional live subagent tool deltas
}

message GrokBotSubagentActivityChange {
  string subagent_id = 1;
  GrokBotAgentLiveActivity activity = 2;
  int64 at_ms = 3;
}

message GrokBotAgentLiveActivity {
  string kind = 1;    // e.g. "tool" | "thinking"
  string tool = 2;    // e.g. "Shell" | "WebSearch"
  string detail = 3;  // Human-readable activity summary
  string target = 4;  // Optional file/URL/command target
  string call_id = 5; // Stable tool call identifier
}
```

### 2.2 Complete Coordinator `family` Allowlist (`Gj`) & Renderer IPC Mapping

Verified from `asar-1.17/dist/node-agent-coordinator/main.cjs` (`offset 536980–538200` and `634300–636500`) and `asar-1.17/dist/renderer/assets/index.eager-platform-3-DcwzBaXQ.js` (`offset 1116506–1117250`), the coordinator validates `families` against an **exact 13-element case-sensitive allowlist `Gj`**. Any string outside `Gj` is silently discarded by `s.filter(wj)`:

| Exact `families[]` Token (`Gj`) | `Mj()` Normalization | `isServedByServer` (`temporal`) | Coordinator IPC Event(s) | Renderer Revalidation Action (`index.eager-platform-3`) |
| :--- | :--- | :--- | :--- | :--- |
| **`"memoryFacts"`** | `"memoryFacts"` | **`true`** | `"agents-bot-memory-facts"` | Calls **`ListGrokBotUserBotMemories({ agentId })`** (`teamContext.noteMemoryFactsChanged`) **and** **`GetGrokBotTeamContextSummary({ agentId })`** (`sharedMemories.noteChanged`) |
| **`"botSkills"`** | `"botPlugins"` | **`true`** | `"agents-bot-skills"` | Calls **`ListGrokBotAgentBotSkills({ agentId })`** (falling back to **`GetGrokBotAgentPlugins({ agentId })`**), plus **`ListGrokBotAgentSkills({ agentId })`** when `grok_bot_library_writes` gate is active |
| **`"botPlugins"`** | `"botPlugins"` | **`true`** | `"agents-bot-skills"` | Identical to `"botSkills"` (`Mj` deduplicates `"botSkills"` and `"botPlugins"` in the same frame) |
| **`"skills"`** | `"skills"` | **`false` (TRAP!)** | `"agents-workflow"` | **Legacy `:1340` box gateway only** (`te.dispatchCommand("getAgentWorkflows")`). **Dropped in `temporal` server mode when `:1340` gateway is not live!** |
| **`"libraryFiles"`** | `"libraryFiles"` | **`true`** | `"bot-library-files-changed"` + `"agents-bot-library-files"` | Calls **`ListGrokBotAgentFiles({ agentId, pageToken: "" })`** **and** **`ListGrokBotUserStoreFiles({ agentId })`** (`noteLibraryFilesChanged`) |
| **`"subagents"`** | `"subagents"` | **`true`** | `"agents-subagents-changed"` *(no `activities` field)* | Calls **`ListGrokBotSubagents({ agentId })`** (`noteSubagentsChanged`) |
| `"libraryDocs"` | `"libraryDocs"` | `true` | `"agents-library-docs"` | Calls `ListGrokBotLibraryDocs({ agentId })` |
| `"libraryOrders"` | `"libraryOrders"` | `true` | `"agents-library-orders"` | Calls `ListGrokBotLibraryOrders({ agentId, supportsExtendedKinds })` |
| `"automations"` | `"automations"` | `true` | `"agents-automations-changed"` + `"agents-automation"` | Refreshes agent routines/automations (owned by routines controller) |
| `"botSecrets"` | `"botSecrets"` | `true` | `"agents-bot-secrets"` | Refreshes `ListGrokBotSecrets` |
| `"agentTasks"` | `"agentTasks"` | `true` | `"agents-tasks"` | Refreshes `ListGrokBotAgentTasks` |
| `"meetings"` | `"meetings"` | `true` | `"agents-meetings"` | Refreshes `ListGrokBotAgentMeetings` |
| `"projectInbox"` | `"projectInbox"` | `true` | `"agents-project-inbox"` | Refreshes room/project inbox items |

### 2.3 Three Mandatory Binary Rules for Emitting Tag-8 Frames

1. **Use `"botSkills"` (Never Only `"skills"`) for `temporal` Agents:**
   In `node-agent-coordinator/main.cjs` (`offset 634350`):
   ```js
   isServedByServer: async ({ agentId: u, family: k }) =>
     x.requiredAgents.has(u) ? k !== "skills" : false
   ```
   Because `OpenGrokBotService` runs with `harness: "temporal"` and no direct desktop-to-`:1340` gateway WebSocket (`isGatewayLive() === false`), `family: "skills"` evaluates `isServedByServer` to **`false`** and is **silently dropped**. Skill mutations MUST emit `families: ["botSkills"]`.
2. **Never Emit `agent_id: ""` — Fan Out User-Scoped Memory Changes Across Owned `agentId`s:**
   In `node-agent-coordinator/main.cjs` (`offset 335513` & `636073`), incoming `agentStateChanged` frames check `if (!C(u.frame.value.agentId)) return;` and `let k = oe(u.agentId); if (k === null) return;`, followed by `x.requiredAgents.has(k)`. An empty `agent_id: ""` fails all three checks and is dropped.
   - When an **agent-scoped** memory changes (`scope === "agent"` or `MemorySynthesisService` commits for `agentId`), emit Tag-8 `{ agentId, families: ["memoryFacts"] }`.
   - When a **user-scoped** memory changes (`UpdateState` with `target: "memory", scope: "user"`), resolve the owner `userId` of the acting `agentId` and emit one Tag-8 `{ agentId: ownedAgentId, families: ["memoryFacts"] }` frame for **each `temporal` agent owned by that `userId`** (always including the acting `agentId`).
3. **Subagent Lifecycle vs. Live Subagent Activity (`subagent_activity`):**
   - When a subagent starts or finishes (changing the list returned by `ListGrokBotSubagents`), emit `{ agentId, families: ["subagents"] }` with `subagentActivity` omitted/empty so the renderer receives `"agents-subagents-changed"` with `e.activities === undefined` and re-queries `ListGrokBotSubagents`.
   - When a running subagent emits an intermediate tool call delta, emit `{ agentId, families: [], subagentActivity: [{ subagentId, activity, atMs }] }` so the coordinator dispatches `{ agentId, activities }` in-place without redundant `ListGrokBotSubagents` round-trips.

---

## 3. ConnectRPC Schemas & Client Wire Invariants (`aiserver.v1.GrokBotService`)

All RPCs below belong to service **`aiserver.v1.GrokBotService`**, require an authenticated `AuthenticatedPrincipal` (`requireAuth(ctx)`), and MUST verify that `request.agentId` (when applicable) is owned by `principal.userId` (throwing `ConnectRpcError.notFound` or `ConnectRpcError.permissionDenied` on cross-tenant access).

### 3.1 Memory RPCs

> **Binary Verification Fact:** `GrokBot 1.17.0` (`aiserver-v1-descriptors.ts`, `proto.cjs`, and `proto-cold.cjs`) defines **zero** client-initiated `DeleteGrokBot*Memory`, `UpdateGrokBot*Memory`, or `SetGrokBot*Memory` RPCs. The desktop UI (`BotConfigureDialog` -> `Memories` tab and `BotManageScreen` -> `bot-profile-people`) is strictly a **read + promote-to-team** surface; all memory creation, updates, and deletions occur through the agent's `UpdateState(target="memory", action="write"|"forget")` tool and background two-stage `MemorySynthesisService`.

#### 3.1.1 `ListGrokBotUserBotMemories`
Primary RPC invoked when opening the **Memories** tab (`chunk-provider-grok-bot-team-context-CQF9Eafd.js` -> `electron-main/main-app.cjs:2605780`) and on every Tag-8 `families: ["memoryFacts"]` invalidation.

- **`ListGrokBotUserBotMemoriesRequest`** (`aiserver.v1.ListGrokBotUserBotMemoriesRequest`):
  | Field No | Proto Name | JS Property (`@bufbuild/protobuf`) | Wire Type | Rules |
  | :--- | :--- | :--- | :--- | :--- |
  | `1` | `agent_id` | `agentId` | `string` | Required non-empty agent ID owned by `principal.userId` |
- **`ListGrokBotUserBotMemoriesResponse`** (`aiserver.v1.ListGrokBotUserBotMemoriesResponse`):
  | Field No | Proto Name | JS Property | Wire Type | Rules |
  | :--- | :--- | :--- | :--- | :--- |
  | `1` | `memories` | `memories` | `repeated GrokBotMemoryFact` | Sorted newest-first (`learnedAtMs DESC`, tie-broken by reverse file order) |
- **`GrokBotMemoryFact`** (`aiserver.v1.GrokBotMemoryFact`):
  | Field No | Proto Name | JS Property | Wire Type | Client Parser (`lpe` in `main-app.cjs:2599155`) |
  | :--- | :--- | :--- | :--- | :--- |
  | `1` | `fact_id` | `factId` | `string` | 16-char lowercase hex SHA-1 ID (`memoryIdFor(content)`) |
  | `2` | `text` | `text` | `string` | Normalized fact text (`<= 500` chars; rendered up to 160 chars on summary cards, full text in `Memories` tab) |
  | `3` | `learned_at_ms` | `learnedAtMs` | `int64` (`bigint`) | `Number(e.learnedAtMs)` used to bucket facts into `"Today"` / date / `"earlier"` (`> 0n` renders date, `0n` buckets into `"earlier"`) |

**Record Aggregation Contract for `ListGrokBotUserBotMemories({ agentId })`:**
1. Verify `agentId` belongs to `principal.userId`.
2. Read agent-scoped facts from `${cursorScratchDir}/agents/${agentId}/memory/{profile.md, log/*.md}` via `FileMemoryStore.listMemories(Number.MAX_SAFE_INTEGER)`.
3. Read user-scoped facts (`scope: "user"`) strictly from `${cursorScratchDir}/user-memory/by-agent/<ownedAgentId>/{profile.md, log/*.md}` **filtered exclusively to `<ownedAgentId>` directories owned by `principal.userId`** (never reading shards belonging to other tenants!).
4. Deduplicate across agent + user shards by `memoryDedupeKey(content)` (`normalizeMemoryContent(content).toLowerCase()`), preferring the newer `createdAt` timestamp, and map each record to `{ factId: record.id, text: record.content, learnedAtMs: BigInt(record.createdAt) }` sorted by `learnedAtMs DESC`.

#### 3.1.2 `GetGrokBotTeamContextSummary`
Invoked automatically alongside `ListGrokBotUserBotMemories` whenever `"agents-bot-memory-facts"` fires (`D.sharedMemories.noteChanged(e.agentId)` -> `index.eager-platform-0-BxY9CWix.js:792885`) and when viewing the `shared-memories` sub-page.

- **`GetGrokBotTeamContextSummaryRequest`**: `{ 1: string agent_id }`
- **`GetGrokBotTeamContextSummaryResponse`**:
  | Field No | Proto Name | JS Property | Wire Type | Behavior in `OpenGrokBotService` |
  | :--- | :--- | :--- | :--- | :--- |
  | `1` | `summary` | `summary` | `optional GrokBotTeamContextSummary` | Optional `{ 1: uint32 memory_version, 2: int64 generated_at_ms, 3: string prose, 4: string summary_model }` (omit when no team prose summary exists) |
  | `4` | `stale` | `stale` | `bool` | `false` |
  | `5` | `skills` | `skills` | `repeated GrokBotAgentPluginSkill` | Current bot skills for `agentId` (same formatter as `ListGrokBotAgentBotSkills`) |
  | `6` | `learned` | `learned` | `repeated GrokBotTeamContextLearnedEntry` | `{ 1: string fact_id, 2: string text, 3: int64 learned_at_ms }` — populated from any promoted team memories for `agentId` (default `[]` for private bots, or promoted subset after `PromoteGrokBotMemoriesToTeam`) |
  | `7` | `memory_count` | `memoryCount` | `uint32` | `learned.length` |

#### 3.1.3 `PromoteGrokBotMemoriesToTeam`
Invoked in batches of up to `100` `factIds` (`Dc = 100` in `index.eager-platform-3-DcwzBaXQ.js:824650`) when the user promotes private bot memories to shared team context.

- **`PromoteGrokBotMemoriesToTeamRequest`**: `{ 1: string agent_id, 2: repeated string fact_ids }`
- **`PromoteGrokBotMemoriesToTeamResponse`**:
  - `1: repeated GrokBotMemoryFact created` — facts newly marked as promoted for `agentId`
  - `2: repeated GrokBotMemoryFact already_in_team` — facts in `fact_ids` that were already promoted
  - `3: uint32 kept_private_count` — count of remaining unpromoted facts on `agentId`
  - Side effect: emits Tag-8 `{ agentId, families: ["memoryFacts"] }`.

---

### 3.2 Skills & Plugins Side-Panel RPCs

#### 3.2.1 Wire Schemas (`ListGrokBotAgentBotSkills`, `GetGrokBotAgentPlugins`, `ListGrokBotAgentSkills`, `ListGrokBotUserSkills`, `Add/Update/RemoveGrokBotAgentSkill`)

- **`ListGrokBotAgentBotSkillsRequest`**: `{ 1: string agent_id }`
- **`ListGrokBotAgentBotSkillsResponse`**:
  - `1: repeated GrokBotAgentPluginSkill skills`
  - `2: bool marks_reference_removals` — **MUST be set to `true`** so `main-app.cjs:2601956` (`if (d !== null && (d.marksReferenceRemovals || ...)) return d.skills.map(cpe)`) accepts the response directly without making a redundant fallback call to `GetGrokBotAgentPlugins`!
- **`GrokBotAgentPluginSkill`**:
  | Field No | Proto Name | JS Property | Wire Type | Notes |
  | :--- | :--- | :--- | :--- | :--- |
  | `1` | `name` | `name` | `string` | Skill display/slug name (unique per agent/library) |
  | `2` | `description` | `description` | `string` | Required 1-line trigger/usage summary |
  | `3` | `source_path` | `sourcePath` | `string` | Relative virtual path, e.g. `skills/<skillId>/SKILL.md` |
  | `4` | `source_url` | `sourceUrl` | `optional string` | Optional external origin URL |
  | `5` | `content` | `content` | `optional string` | Full Markdown body of `SKILL.md` |
  | `6` | `environments` | `environments` | `repeated string` | `[]` |
  | `7` | `reference_items` | `referenceItems` | `repeated GrokBotAgentReferenceItem` | `[]` (or attached links/docs) |
  | `8` | `updated_at_ms` | `updatedAtMs` | `optional int64` | File mtime in epoch ms (`BigInt`) |
  | `9` | `last_used_at_ms` | `lastUsedAtMs` | `optional int64` | Optional (> `0n` only) |
  | `10` | `added` | `added` | `optional GrokBotAgentSkillAuthor` | `{ 1: display_name, 2: by_bot, 3: at_ms }` |
  | `11` | `changed` | `changed` | `optional GrokBotAgentSkillAuthor` | `{ 1: display_name, 2: by_bot, 3: at_ms }` |
- **`GetGrokBotAgentPluginsRequest`**: `{ 1: string agent_id, 2: bool include_mcp_config, 4: bool mcp_config_if_allowed, 5: bool listing_only }`
- **`GetGrokBotAgentPluginsResponse`**: `{ 1: GrokBotAgentMarketplace marketplace, 2: repeated GrokBotAgentPlugin plugins }`
- **`ListGrokBotAgentSkillsRequest`**: `{ 1: string agent_id, 2: bool include_other_skill_counts }`
- **`ListGrokBotAgentSkillsResponse`**:
  - `1: repeated GrokBotAgentSkill skills` (`{ 1: id, 2: name, 3: description, 4: body, 5: source ("bot" | "workflow" | "managed"), 6: optional int64 updated_at_ms, 7: optional int64 last_used_at_ms }`)
  - `2: optional GrokBotAgentOtherSkillCounts other_skill_counts` (`{ 1: optional uint32 built_in, 2: optional uint32 connected_apps }`)
- **`ListGrokBotUserSkillsRequest`**: `{}` (empty message)
- **`ListGrokBotUserSkillsResponse`**: `{ 1: repeated GrokBotAgentSkill skills, 2: bool held_on_box: false }`
- **`AddGrokBotAgentSkillRequest`**: `{ 1: string agent_id, 2: optional string name, 3: optional string description, 4: string content }` -> **`AddGrokBotAgentSkillResponse`**: `{ 1: GrokBotAgentMarketplace marketplace, 2: repeated GrokBotAgentPlugin plugins, 3: GrokBotAgentPluginSkill skill }`
- **`UpdateGrokBotAgentSkillRequest`**: `{ 1: string agent_id, 2: string name, 3: optional string description, 4: string content, 5: optional string expected_content, 6: optional string expected_description }` -> **`UpdateGrokBotAgentSkillResponse`**: `{ 1: GrokBotAgentMarketplace marketplace, 2: repeated GrokBotAgentPlugin plugins, 3: GrokBotAgentPluginSkill skill }`
- **`RemoveGrokBotAgentSkillRequest`**: `{ 1: string agent_id, 2: string name }` -> **`RemoveGrokBotAgentSkillResponse`**: `{ 1: GrokBotAgentMarketplace marketplace, 2: repeated GrokBotAgentPlugin plugins }`
- **`MakeGrokBotAgentSkillPrivateRequest`**: `{ 1: string agent_id, 2: string name }` -> **`MakeGrokBotAgentSkillPrivateResponse`**: `{ 1: string skill_id }`
- **Skill File & Revision Companion RPCs** (`ListGrokBotSkillFiles`, `ReadGrokBotSkillFile`, `SaveGrokBotSkillFile`, `DeleteGrokBotLibrarySkillFiles`, `ListGrokBotSkillRevisions`, `RevertGrokBotSkill`, `RollBackGrokBotSkillFiles`, `ListGrokBotAgentSkillSources`):
  - `ListGrokBotSkillFiles` (`{ agent_id, scope, skill_id }`) -> `{ list: { files: [{ path: "SKILL.md", size: BigInt(byteLen), sha256, text: true }, ...helperFiles], history: [] } }`
  - `ReadGrokBotSkillFile` (`{ agent_id, scope, skill_id, path }`) -> `{ file: { path, size, sha256, text: true }, text: utf8Content }`
  - `SaveGrokBotSkillFile` (`{ agent_id, scope, skill_id, path, text, opened_sha256 }`) -> checks `opened_sha256` against current SHA-256; returns `{ saved: { file, list } }` on match or `{ stale: { message: "Skill file changed on disk", list } }` on mismatch, and emits Tag-8 `families: ["botSkills"]`.
  - `ListGrokBotAgentSkillSources` -> `{ sources: [], canManage: false, maxSources: 0 }`.
  - `ListGrokBotSkillRevisions` -> `{ revisions: [], skillVersion: currentSha256, turnRevisionId: "" }`.

#### 3.2.2 Mandatory Client Wire Invariants (`GrokBotPluginsWireError` Prevention)
Verified from `electron-main/main-app.cjs` (`tHn`, `g_t`, `GR`, `que`, `vHn` at `offset 2592656–2605600`):
1. **Non-Null `marketplace` (`tHn`):** `AddGrokBotAgentSkillResponse`, `UpdateGrokBotAgentSkillResponse`, `RemoveGrokBotAgentSkillResponse`, and `GetGrokBotAgentPluginsResponse` **MUST** include a populated `marketplace` object:
   ```ts
   { marketplaceId: 1n, displayName: "Local Bot Skills", description: "OpenGrokBotService Skill Store" }
   ```
   Omitting `marketplace` throws `GrokBotPluginsWireError: <Method> returned no marketplace`.
2. **Positive Integer `pluginId` (`GR`) & `isBotSkills: true` (`que`):** Every `GrokBotAgentPlugin` entry in `plugins` MUST have `pluginId >= 1n` (`/^[1-9]\d*$/`; `0n` throws `plugin_id must be a positive integer.`). Include synthetic plugin `{ pluginId: 1n, name: "bot-skills", displayName: "Bot Skills", description: "", ownedByMarketplace: false, installMode: "manual", isBotSkills: true, skills: botPluginSkills }`.
3. **Non-Null `skill` (`g_t`):** `AddGrokBotAgentSkillResponse.skill` and `UpdateGrokBotAgentSkillResponse.skill` MUST be populated (`null`/`undefined` throws `<Method> returned no skill`).
4. **Optimistic Concurrency Error Code (`vHn`):** In `UpdateGrokBotAgentSkill`, if `expectedContent` is provided and does not match the current skill body (or the skill does not exist), throw `ConnectRpcError.aborted("The skill changed since it was read.")` (`ConnectCode.Aborted` or `ConnectCode.NotFound`), which `vHn` in `main-app.cjs` maps cleanly to a recoverable conflict dialog.

---

### 3.3 Agent Files, User Store Files & Library Side-Panel RPCs

Verified from `electron-main/cold-desktop-backends.cjs` (`createGrokBotFilesBackend` at `offset 59218`) and `renderer/assets/index.eager-platform-0-BxY9CWix.js` (`EW` at `offset 935606`):

1. **`ListGrokBotAgentFiles`** (`{ 1: string agent_id, 2: string page_token }`):
   - Returns `{ 1: repeated GrokBotAgentFile files, 2: string next_page_token: "", 3: int64 total_bytes, 4: bool can_edit: true }`.
   - **`GrokBotAgentFile`**: `{ 1: string name, 2: string path, 3: int64 size_bytes, 4: string content_type, 5: int64 updated_at_ms, 6: string etag, 7: string alias_path, 8: bool sent_by_person, 9: bool saved_to_files }`.
   - Lists files stored in the agent's library directory (`${agentDir}/files/` and user/bot attachments under `${agentDir}/attachments/` & `${agentDir}/assets/`, strictly confined with `realpath` verification and never exposing `profile.json`, `agent.db`, or `memory/`).
2. **`ListGrokBotUserStoreFiles`** (`{ 1: string agent_id }`):
   - Returns `{ 1: repeated GrokBotUserStoreFile files, 2: optional int32 team_id }` where `GrokBotUserStoreFile` is `{ 1: name, 2: path, 3: int64 size_bytes, 4: int64 updated_at_ms, 5: alias_path, 6: bool sent_by_person, 7: bool saved_to_files }`.
   - Lists the calling `principal.userId`'s private user-store files (`${dataDir}/user-store-files/user_${principal.userId}/`).
3. **`BeginGrokBotAgentFileUpload` -> HTTP `PUT` -> `FinishGrokBotAgentFileUpload`**:
   - `BeginGrokBotAgentFileUploadRequest`: `{ 1: agent_id, 2: file_name, 3: int64 size_bytes, 4: sha256_hex, 5: content_type }`.
   - Enforce client-aligned size cap (`size_bytes > 25 * 1024 * 1024` -> `ConnectRpcError.invalidArgument`), sanitize `finalName = sanitizeAttachmentBasename(fileName)`, allocate a `blobKey` owned exclusively by `String(principal.userId)` in `BlobOwnershipStore`, sign a presigned `PUT` URL via `signPresignedBlobHttpUrl`, and return `{ 1: upload_token, 2: final_name, 3: url, 4: headers: { "content-type": contentType || "application/octet-stream" }, 5: expires_at_ms }`.
   - `FinishGrokBotAgentFileUploadRequest`: `{ 1: agent_id, 2: upload_token }`. Verifies uploaded blob SHA-256 and size, materializes into `${agentDir}/files/${finalName}` (and stages to the remote `:1337` worker `/workspace/files/${finalName}` when `fileBridge` / sandbox worker is active), emits Tag-8 `families: ["libraryFiles"]`, and **MUST** return `{ 1: GrokBotAgentFile file }` (omitting `file` throws `GrokBotFilesWireError: FinishGrokBotAgentFileUpload returned no file`).
4. **`DeleteGrokBotAgentFile`** (`{ 1: agent_id, 2: name }`) & **`DeleteGrokBotUserStoreFile`** (`{ 1: agent_id, 2: path, 3: optional expected_team_id }`):
   - Strictly validate path confinement (no `..` traversal or symlink escape), delete the target file (idempotent if already absent), and emit Tag-8 `families: ["libraryFiles"]`.
5. **`MakeGrokBotAgentFilePrivate`** (`{ 1: agent_id, 2: name }`):
   - Moves the file from `${agentDir}/files/${name}` into `${dataDir}/user-store-files/user_${principal.userId}/${name}`, emits Tag-8 `families: ["libraryFiles"]`, and returns `{ 1: GrokBotUserStoreFile file }`.
6. **`ResolveGrokBotAgentFileReads`** (`{ 1: agent_id, 2: enum GrokBotAgentFileStore store (1=BOT, 2=USER), 3: repeated string paths }`):
   - Resolves each requested path within `${agentDir}/files` (`store === 1`) or `${dataDir}/user-store-files/user_${principal.userId}` (`store === 2`), stages/links into `blobsDir` with `BlobOwnershipStore.addOwner(blobKey, String(principal.userId))`, signs a `GET` URL (`signPresignedBlobHttpUrl`), and returns `{ 1: repeated GrokBotAttachmentRead reads }` (`outcome: 1` `GROK_BOT_ATTACHMENT_READ_OUTCOME_STORE`, or `2` `NOT_IN_STORE` when missing).
7. **Library Pins, Docs & Orders** (`ListGrokBotLibraryPins`, `SetGrokBotLibraryPin`, `MergeGrokBotLibraryPins`, `ListGrokBotLibraryDocs`, `ListGrokBotLibraryOrders`, `SetGrokBotLibraryOrderArchived`):
   - Persist per-`(userId, agentId)` `GrokBotLibraryPin[]` JSON in SQLite (or `${agentDir}/library-pins.json`) so pinning/unpinning files in the `InfoPane` `LibraryTab` round-trips cleanly; `ListGrokBotLibraryDocs` and `ListGrokBotLibraryOrders` return `{ docs: [] }` and `{ orders: [] }` (emitting `"libraryDocs"` / `"libraryOrders"` if mutated).

---

### 3.4 Running Subagents Side-Panel RPC (`ListGrokBotSubagents`)

- **`ListGrokBotSubagentsRequest`**: `{ 1: string agent_id }`
- **`ListGrokBotSubagentsResponse`**: `{ 1: repeated GrokBotRunningSubagent subagents }`
- **`GrokBotRunningSubagent`**:
  ```ts
  {
    subagentId: string,           // 1
    subagentType: string,         // 2 (e.g. "task" | "automation")
    title: string,                // 3
    startedAtMs: bigint,          // 4
    freshUntilMs: bigint,         // 5 (nowMs + 120_000n while running)
    activity?: {                  // 6 (GrokBotAgentLiveActivity)
      kind: string,
      tool: string,
      detail: string,
      target: string,
      callId: string,
    },
    activityAtMs: bigint,         // 7
  }
  ```
- Note from `main-app.cjs:2062041`: the client treats every item returned by `ListGrokBotSubagents` as `status: "running"` and omits `freshUntilMs` / `activityAtMs` when `<= 0n`. Completed subagents MUST be removed from the active tracker and trigger Tag-8 `{ agentId, families: ["subagents"] }`.

---

## 4. Desktop Client (`1.17.0`) UI Entry Points, Hotkeys & Feature Gates

Verified from `renderer/assets/index-D0N8UB3t.js`, `index.eager-app-0-CZ7JBCXW.js`, `chunk-info-pane-contents-CAX5U-kg.js`, `chunk-bot-configure-dialog-CiSRd7l7.js`, and `chunk-bot-manage-screen-CZf30_cE.js` (at `1440x900` Xvfb resolution):

1. **Toggling the Right-Side `InfoPane`:**
   - **Keyboard Shortcut (`sand.toggleInfo`):** **`Ctrl+Alt+B`** on Linux/Windows (`mod+alt+b`; `Cmd+Shift+I` or `Cmd+Option+B` on macOS). Enabled even when focus is inside the chat composer (`isEnabledInContentEditable: true`).
   - **Top-Right Chat Header Identity / Info Button (`j3`):** Located at the right end of the active conversation header bar (`x ≈ 1395..1425, y ≈ 18..44` in a `1440x900` window), calling `toggleAgentSettings("header_identity")` / `toggleInfoPane("header_identity")`.
   - **Docked Geometry (`1440x900`):** Left sidebar (`expandedWidth ≈ 240..280px`), center chat column (`>= 424px`), right docked `InfoPane` (`x ≈ 1080..1440, y ≈ 0..900`, `width ≈ 320..360px`).
2. **Navigating Memory, Skills, and Files Panels:**
   - **Inside Right-Side `InfoPane` (`AgentInfoPaneBody` & `LibraryTab`):**
     - Displays upcoming **Routines**, **Files / Library** (`data-testid="bot-brain-library-filter"`, `data-testid="bot-brain-library-search"`, `data-testid="bot-brain-library-results"`), **Running Subagents**, and **Computer** live-view row.
     - Header **Settings / Wrench Gear Action (`settingsAction`, `opens: "configure"`)** at the top-right of `InfoPane` (`x ≈ 1365..1395, y ≈ 18..44`) opens **`BotConfigureDialog`**.
   - **Inside `BotConfigureDialog` (`chunk-bot-configure-dialog-CiSRd7l7.js`):**
     - Direct hotkeys: **`Ctrl+Shift+W`** (`sand.openSkills`, opens directly on Skills) and **`Ctrl+Shift+M`** (`sand.openTools`, opens directly on Tools).
     - Top `role="tablist"` renders four tabs for personal owned bots (`teamId == null`, where `chunk-bot-configure-learnings-shown` evaluates `ae = false` so `memories` is **unconditionally visible**):
       1. **`Tools`** (`{idPrefix}-tab-tools`)
       2. **`Skills`** (`{idPrefix}-tab-skills`) -> renders bot skills & user skills (`ListGrokBotAgentBotSkills`, `ListGrokBotAgentSkills`, `ListGrokBotUserSkills`)
       3. **`Memories`** (`{idPrefix}-tab-memories`) -> calls **`ListGrokBotUserBotMemories({ agentId })`** and renders learned facts grouped by day (`<ul aria-label="...">` cards with `text` and formatted date from `learnedAtMs`)
       4. **`Automations`** (`{idPrefix}-tab-automations`)
   - **Inside `BotManageScreen` (`chunk-bot-manage-screen-CZf30_cE.js`, used for team/profile view when `grok_bot_profile_tabs` is active):**
     - Renders `data-testid="bot-profile-brain"` containing `data-testid="bot-profile-skills"`, `data-testid="bot-profile-files"`, routines, and `data-testid="bot-profile-people"` (backed by `ListGrokBotUserBotMemories`).
3. **Host vs. Client Feature Gates:**
   - **Host Gate (`open-extension-registry.ts` -> `HostExtensions.Experiments`):** **`sand_memory_dreaming`** controls whether `HostExtensions.Memory` activates two-stage `MemorySynthesisService` at boot (`L660775`). Currently `open-extension-registry.ts:862` defaults `sand_memory_dreaming: false`; **M5 MUST enable `MemorySynthesisService`** (either via `memoryExt.enableMemorySynthesis(...)` in `registerMemoryController` and/or setting `sand_memory_dreaming: true` in `open-extension-registry.ts` during integration).
   - **Client Statsig Gates (`BootstrapStatsig`):** `Memories` in `BotConfigureDialog` requires **no** extra client feature gate for personal bots (`teamId == null`). Adding `"grok_bot_library_writes": true` and `"grok_bot_profile_tabs": true` in `BootstrapStatsig` during Wave-2 integration further enables template skill refresh on `"agents-bot-skills"` and `bot-profile-brain` tabs.

---

## 5. `e4c9fc7-core.cjs` Two-Stage Memory Internals & Storage Layout

### 5.1 Directory Hierarchy & Markdown Fact Format (`L659282–L660491`)

Under `sandRoot = config.cursorScratchDir` (`${dataDir}/cursor-scratch`):

```text
${dataDir}/cursor-scratch/
├── agents/
│   └── <agentId>/
│       ├── memory/                              # Scope: "agent" (FileMemoryStore)
│       │   ├── profile.md                       # Tier: "profile" (enduring identity/preferences; prompt limit 100)
│       │   ├── log/
│       │   │   └── YYYY-MM.md                   # Tier: "log" & "note" ("[note] ...") & "[episode] ..."
│       │   └── .dreaming/                       # Two-Stage MemorySynthesisService metadata
│       │       ├── next-refresh-at              # Unix epoch ms text (now + 86_400_000)
│       │       ├── evidence/
│       │       │   └── <uuid>.json              # Optional spooled turn { id, occurredAt, user, assistant }
│       │       ├── explicit/
│       │       │   └── <sha1_16>.memory         # Empty marker file: direct UpdateState write (IMMUTABLE to synthesis!)
│       │       ├── synthesized/
│       │       │   └── <sha1_16>.memory         # Empty marker file: written by Two-Stage synthesis
│       │       └── tombstones/
│       │           └── <sha1_16>.deleted        # Empty marker file: forgotten via UpdateState (blocks re-synthesis!)
│       └── files/                               # Agent library files (ListGrokBotAgentFiles)
├── user-memory/                                 # Scope: "user" (UserMemoryStore sharded by source agentId)
│   └── by-agent/
│       └── <agentId>/                           # Each shard is a full FileMemoryStore directory!
│           ├── profile.md
│           └── log/YYYY-MM.md
└── workflows/                                   # GlobalSkillLibrary (FileSkillStore)
    └── <skillId>/
        └── SKILL.md
```

- **Markdown Line Grammar (`MEMORY_FACT_LINE`):**
  - Regex: `/^-\s+\((\d{4}-\d{2}-\d{2})\)\s+(.+?)\s*$/`
  - Serialization: `` `- (${new Date(createdAt).toISOString().slice(0, 10)}) ${normalizedContent}` ``
  - Normalization (`normalizeMemoryContent`): single-line clamped to **`MEMORY_MAX_CONTENT_LENGTH = 500`** characters.
  - Deduplication Key (`memoryDedupeKey`): `normalizeMemoryContent(content).toLowerCase()`.
  - Deterministic Fact ID (`memoryIdFor`): **`crypto.createHash("sha1").update(memoryDedupeKey(content)).digest("hex").slice(0, 16)`**.
  - Note & Episode Prefixes: `tier: "note"` prepends `"[note] "` (`importance = 0.5`); legacy episode summaries prepend `"[episode] "` (`importance = 1.5`); normal facts have `importance = 1.0`, ranked with 30-day exponential half-life `Math.log2(importance) + createdAt / (30 * 86_400_000)`.
  - Timestamp Precision Enhancement for UI: `parseMemoryFacts` parses `(YYYY-MM-DD)` at `00:00:00Z`. If `memory-controller.ts` also records exact `learnedAtMs` sidecar timestamps (or falls back to `fact.createdAt || fileMtimeMs`), newly learned facts sort deterministically within the same calendar day.

### 5.2 Two-Stage `MemorySynthesisService` Lifecycle (`L659573–L660035`)

1. **Evidence Capture (`recordTurn(agentId, { occurredAt, user, assistant })`):**
   - Triggered automatically at turn settlement in **Path A** (`turn-memory.ts:737890` via `session.memory.recordMemoryEvidence`) whenever `MemoryService.synthesisService != null`.
   - For **Path B (`AcpSandRunner`)** (or any turn completing via `GrokBotServiceAdapter`), `memory-controller.ts` exposes `recordTurnForSynthesis({ agentId, userText, assistantText, occurredAtMs })` which forwards non-trivial exchanges (`isMemorableExchange(userText)`) directly to `memoryService.synthesisService?.recordTurn(...)`.
   - Caps in-memory queue at `MAX_PENDING_AGENTS = 64` and `MAX_PENDING_EVIDENCE_PER_AGENT = 12` (`8_000` chars per side), arming a `15_000 ms` debounce timer (`MEMORY_SYNTHESIS_DEBOUNCE_MS`).
2. **Stage 1 — Candidate Fact Synthesis (`<<SAND_MEMORY_SYNTHESIS_V1>>`):**
   - Snapshot reads up to `512` existing facts (`explicit` first, then `profile`, then newest `log`) plus SHA-256 `fingerprint` of `profile.md` and `log/*.md`.
   - Calls `inference.port.createSession(..., { modelId: "gemini-2.5-flash", isSummarizationSession: true, skipLabeling: true }).getExecutor()` — Note: `open-host-inference.ts:132` (`configuredModelId || fallbackSessionModel || "gpt-4.1"`) automatically routes this to `config.openaiModel`!
   - Prompts the model for strict JSON `{"changes": [...]}` (`create` | `update` | `remove`, max 64 changes, every change citing `sourceEvidenceIds` from `evidence[].id`, or `"clock"` during 24h temporal review sweeps).
   - If `changes.length === 0`, marks review complete and returns `"no-work"` without running Stage 2.
3. **Stage 2 — Independent Verification Gate (`<<SAND_MEMORY_SYNTHESIS_VERIFICATION_V1>>`):**
   - Runs a second isolated `BasePromptExecutor` call auditing `{ today, currentMemories, evidence, proposedChanges }` as untrusted data.
   - Must return strict JSON `{"approved": true}`. If `approved === false` or invalid JSON, throws `MemorySynthesisAttemptError("rejected")` (retried up to `3` attempts with `2s..30s` backoff within `90s` deadline).
4. **Optimistic Commit & Explicit/Tombstone Safety (`FileMemoryStore.applySynthesis`):**
   - Verifies `currentState.fingerprint === snapshot.fingerprint` (returns `"stale"` and schedules `needsAnotherPass = true` on concurrent `UpdateState` edits).
   - Rejects any Stage-1 `update` or `remove` targeting an `origin === "explicit"` fact (`.dreaming/explicit/<id>.memory`), and silently skips any `create`/`update` matching a tombstoned fact (`.dreaming/tombstones/<id>.deleted`).
   - Atomically updates `profile.md` / `log/YYYY-MM.md`, stamps `.dreaming/synthesized/<id>.memory` and `.dreaming/next-refresh-at`, deletes consumed `.dreaming/evidence/<uuid>.json`, and returns `"committed"`.

---

## 6. Single-Responsibility Module Design: `src/ogbs/edge/memory-controller.ts`

To guarantee **zero merge conflicts** across parallel Milestone 5 workers, all Memory synthesis wiring, Tag-8 invalidation hooks, and `InfoPane` Memory/Skills/Files/Subagents ConnectRPC handlers live in a standalone module **`src/ogbs/edge/memory-controller.ts`**.

### 6.1 Exported TypeScript Interface

```ts
// src/ogbs/edge/memory-controller.ts
import type { ConnectHandlerContext, ConnectUnaryHandler } from "../proto/connect-framing.ts";
import type { OpenGrokBotConfig } from "../config.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";
import type { BlobOwnershipStore, RemoteFileAndStoreBridge } from "../box/remote-file-and-store-bridge.ts";

/**
 * Compatible with both GrokBotServiceAdapter's internal `registerUnary` helper
 * and a raw mutable `{ unary, implementedReadMethods }` ConnectRPC dispatcher bag.
 */
export interface MemoryControllerRpcRegistrar {
  registerUnary?: (
    serviceFullName: string,
    methodName: string,
    handler: (
      req: any,
      principal: AuthenticatedPrincipal,
      ctx: ConnectHandlerContext,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ) => void;
  unary?: Record<string, ConnectUnaryHandler>;
  implementedReadMethods?: Set<string>;
}

export interface RunningSubagentSnapshot {
  readonly subagentId: string;
  readonly subagentType: string;
  readonly title: string;
  readonly startedAtMs: number;
  readonly freshUntilMs?: number;
  readonly activity?: {
    readonly kind: string;
    readonly tool: string;
    readonly detail: string;
    readonly target?: string;
    readonly callId?: string;
  };
  readonly activityAtMs?: number;
}

export interface MemoryControllerDeps {
  readonly config: OpenGrokBotConfig;
  readonly auth: PkceAuthController;
  readonly host: BootedOpenSandHost;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  /** Verifies `principal.userId` owns `agentId`; throws ConnectRpcError (NotFound/PermissionDenied) otherwise. */
  readonly assertAgentOwnership: (agentId: string, principal: AuthenticatedPrincipal) => void;
  /** Returns all temporal `agentId`s owned by `userId` (used for `scope: "user"` Tag-8 fan-out & shard isolation). */
  readonly listOwnedAgentIds: (userId: number) => readonly string[];
  /** Resolves the owner `userId` for a known `agentId` (used by background synthesis / UpdateState hooks). */
  readonly resolveAgentOwnerUserId: (agentId: string) => number | undefined;
  /** Shared presigned blob infrastructure from GrokBotServiceAdapter / RemoteFileAndStoreBridge. */
  readonly blobsDir?: string;
  readonly blobOwnership?: BlobOwnershipStore;
  readonly fileBridge?: RemoteFileAndStoreBridge;
  readonly signPresignedBlobUrl?: (
    blobKey: string,
    method: "GET" | "PUT",
    ttlMs: number,
    ownerUserId?: string,
  ) => { url: string; expiresAtMs: number };
  /** Optional synthesis debounce override (e.g. `50ms` in automated tests; defaults to `15_000ms`). */
  readonly synthesisDebounceMs?: number;
}

export interface MemoryControllerHandle {
  /** Feeds a completed turn (e.g. from Path B `AcpSandRunner`) into Two-Stage `MemorySynthesisService`. */
  recordTurnForSynthesis(input: {
    agentId: string;
    userText: string;
    assistantText: string;
    occurredAtMs?: number;
  }): void;
  /** Forces immediate execution of queued two-stage synthesis passes (deterministic test & shutdown hook). */
  flushSynthesisNow(): Promise<readonly string[]>;
  /** Executes an explicit memory write/forget (reusable by ACP `UpdateState` / `RecallMemory` tool bridges). */
  applyExplicitMemoryAction(input: {
    agentId: string;
    action: "write" | "forget";
    fact: string;
    tier?: "profile" | "log" | "note";
    scope?: "agent" | "user";
  }): Promise<{ ok: boolean; message: string; factId?: string }>;
  /** Tracks live subagent lifecycle & emits Tag-8 `subagents` / `subagent_activity` frames. */
  upsertRunningSubagent(agentId: string, subagent: RunningSubagentSnapshot, emitListChanged?: boolean): Promise<void>;
  removeRunningSubagent(agentId: string, subagentId: string): Promise<void>;
  close(): void;
}

export function registerMemoryController(
  dispatcher: MemoryControllerRpcRegistrar,
  deps: MemoryControllerDeps,
): MemoryControllerHandle;
```

### 6.2 Runtime Hook & Method Registration Checklist for `registerMemoryController`

1. **Self-Contained Two-Stage `MemorySynthesisService` Activation & Post-Commit Hook:**
   - Access `const memoryExt = deps.host.extensions.api<any>("memory")`.
   - If `memoryExt.synthesisService == null`, invoke `memoryExt.enableMemorySynthesis(...)` using `deps.host.extensions.api("inference").port.createSession(..., { modelId: "gemini-2.5-flash", isSummarizationSession: true, skipLabeling: true }).getExecutor()` and `synthesisDebounceMs ?? 15_000` (so two-stage synthesis works out-of-the-box even before `open-extension-registry.ts` is touched!).
   - Wrap `memoryExt.synthesisService.runAgent(agentId)` so whenever the resolved outcome is `"committed"`, `watchHub.publishAgentStateChanged({ agentId, families: ["memoryFacts"], changedAtMs: Date.now() })` is automatically broadcast.
2. **Transparent `createAgentState` Wrapper (`UpdateState` Tool Hook):**
   - Wrap `memoryExt.createAgentState(opts)` on the live `memoryExt` instance so that:
     - `writeMemory({ content, tier, scope })` and `removeMemory({ content, scope })`: on success, if `scope === "user"`, resolve `ownerUserId = deps.resolveAgentOwnerUserId(opts.agentId)` and fan out `watchHub.publishAgentStateChanged({ agentId: id, families: ["memoryFacts"] })` across `deps.listOwnedAgentIds(ownerUserId)` (or `[opts.agentId]` fallback); if `scope !== "user"`, emit for `opts.agentId`.
     - `writeSkill(...)` and `deleteSkill(...)`: on success, emit `watchHub.publishAgentStateChanged({ agentId: opts.agentId, families: ["botSkills"] })`.
3. **Registered `aiserver.v1.GrokBotService` Unary RPCs (28 Methods, Registered Before Section 8 Fallback):**
   - **Memory (3):** `ListGrokBotUserBotMemories`, `GetGrokBotTeamContextSummary`, `PromoteGrokBotMemoriesToTeam`.
   - **Skills & Plugins (13):** `ListGrokBotAgentBotSkills`, `GetGrokBotAgentPlugins`, `ListGrokBotAgentSkills`, `ListGrokBotUserSkills`, `AddGrokBotAgentSkill`, `UpdateGrokBotAgentSkill`, `RemoveGrokBotAgentSkill`, `MakeGrokBotAgentSkillPrivate`, `ListGrokBotSkillFiles`, `ReadGrokBotSkillFile`, `SaveGrokBotSkillFile`, `DeleteGrokBotLibrarySkillFiles`, `ListGrokBotSkillRevisions`, `ListGrokBotAgentSkillSources` *(14 total with sources)*.
   - **Files & Library (12):** `ListGrokBotAgentFiles`, `ListGrokBotUserStoreFiles`, `BeginGrokBotAgentFileUpload`, `FinishGrokBotAgentFileUpload`, `DeleteGrokBotAgentFile`, `DeleteGrokBotUserStoreFile`, `MakeGrokBotAgentFilePrivate`, `ResolveGrokBotAgentFileReads`, `ListGrokBotLibraryPins`, `SetGrokBotLibraryPin`, `MergeGrokBotLibraryPins`, `ListGrokBotLibraryDocs`, `ListGrokBotLibraryOrders`, `SetGrokBotLibraryOrderArchived` *(14 total with orders)*.
   - **Subagents (1):** `ListGrokBotSubagents`.
4. **Wave-2 1-Line Integration Seam (`GrokBotServiceAdapter.createDispatcher`):**
   Right before Section 8 (`SAFE_EMPTY_FALLBACK_PREFIX` loop in `src/ogbs/edge/grokbot-service-adapter.ts:4525`), mount:
   ```ts
   this.memoryController = registerMemoryController({ registerUnary }, { ... });
   ```
   Because `registerUnary` populates both `unary[fullKey]` and `implementedReadMethods`, Section 8 automatically skips all 29 registered methods with zero conflict against sibling controllers.
