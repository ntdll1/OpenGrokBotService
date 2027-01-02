# Milestone 5 (`M5-R3`) — SQLite FTS5 Full-Text Search (`SearchGrokBotTranscripts`) Specification

This document defines the binary-verified ConnectRPC wire protocol, `Grok Bot 1.17.0` (`asar-1.17`) frontend dispatch and rendering behavior, strict `userId`-isolated `node:sqlite` FTS5 indexing architecture, synchronous conversation lifecycle cleanup (`RollBack`, `StartFresh`, `DeleteAgent`), and the single-responsibility `src/ogbs/edge/fts-search-controller.ts` (`registerFtsSearchController`) module contract for `aiserver.v1.GrokBotService/SearchGrokBotTranscripts`.

---

## 1. Overview and Architectural Context

### 1.1 Why Server-Side `SearchGrokBotTranscripts` Is Required

In isolated deployment mode (`SAND_ISOLATED_DEPLOYMENT=1`), the unmodified `Grok Bot 1.17.0` client routes Command Palette message and file search requests through `node-agent-coordinator` (`dist/node-agent-coordinator/main.cjs`) to `electron-main` (`dist/electron-main/main-app.cjs`), which invokes the unary ConnectRPC endpoint `aiserver.v1.GrokBotService/SearchGrokBotTranscripts`:

- When `SearchGrokBotTranscripts` is **unregistered** on the server, `HttpEdgeServer` responds with Connect `Code.Unimplemented`. `main-app.cjs` (`Zn`) maps this to `{ status: "unimplemented" }`, causing `node-agent-coordinator` (`ue.status !== "unimplemented" ? Vt(f, ue) : await A(ee, x)`) to fall back to its local desktop `TranscriptManager` (`searchAgents` / `searchMedia`). Because temporal/server-hosted agents have no client-local `store.db` transcript files, every search silently returns zero matches.
- Once `OpenGrokBotService` registers `aiserver.v1.GrokBotService/SearchGrokBotTranscripts`, `main-app.cjs` returns `{ status: "ok", value: { matches, coverage } }`, activating live Command Palette search across both `MESSAGES` and `FILES` targets with debounced cancellation and cursor pagination.

### 1.2 Why `e4c9fc7`'s Local `search-index-worker.cjs` Cannot Be Exposed Directly

Although `src/ported/extensions/content-search/search-index-worker.cjs` implements a single-user desktop SQLite FTS5 index (`messages_fts` and `media_fts`), delegating `SearchGrokBotTranscripts` directly to `SandHost`'s built-in `content-search` extension is unsafe and incomplete for `OpenGrokBotService`:

1. **No Multi-Tenant `userId` Isolation:** `search-index-worker.cjs` stores `(agent_id, entry_id)` globally without a `user_id` column. Querying it on a shared control plane would leak message excerpts and attachment filenames across users.
2. **Wrong Authoritative Data Source:** `search-index-worker.cjs` reconciles per-agent desktop `${agentsRootDir}/${agentId}/store.db` files, whereas `OpenGrokBotService`'s authoritative multi-session transcript source of truth—including live ACP/OpenAI turns, `StartFresh` generations, and `RollBack` tombstones—is `ServerTranscriptLedgerDb` (`${dataDir}/transcript-ledger.db`).
3. **Missing Wire Protocol Capabilities:** `search-index-worker.cjs` omits `seq` on message rows, enforces a hard unpaginated `ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY ts DESC) <= 5` cap with no `continuation` cursor support, and does not support `SearchGrokBotTranscriptsRequest.agent_id` or `before_seq` filters.

`OpenGrokBotService` therefore implements a dedicated, strictly `userId`-isolated `node:sqlite` FTS5 search index in `src/ogbs/edge/fts-search-controller.ts` backed by `${dataDir}/fts-search.db` and synchronized in real time with `ServerTranscriptLedgerDb`.

---

## 2. ConnectRPC Binary & JSON Wire Contract

Verified side-by-side against `src/ogbs/proto/aiserver-v1-descriptors.ts` and `asar-1.17/dist/electron-main/proto-cold.cjs`.

### 2.1 RPC Endpoint Metadata

| Property | Value |
| :--- | :--- |
| **Service** | `aiserver.v1.GrokBotService` |
| **Method** | `SearchGrokBotTranscripts` (`localName: "searchGrokBotTranscripts"`) |
| **HTTP Route** | `POST /aiserver.v1.GrokBotService/SearchGrokBotTranscripts` |
| **RPC Kind** | `MethodKind.Unary` (`application/proto`, `application/connect+proto`, `application/json`, `application/connect+json`) |
| **Authentication** | Mandatory `Authorization: Bearer <accessToken>` (`AuthenticatedPrincipal` via `requireAuth(ctx)`) |
| **Client Timeout** | `20,000 ms` (`var ec = 2e4` in `main-app.cjs` `mEt`) |

### 2.2 `GrokBotTranscriptSearchTarget` Enum (`aiserver.v1.GrokBotTranscriptSearchTarget`)

| Number (`no`) | Proto Enum Name | `localName` | Target Semantics |
| :---: | :--- | :--- | :--- |
| `0` | `GROK_BOT_TRANSCRIPT_SEARCH_TARGET_UNSPECIFIED` | `UNSPECIFIED` | Invalid on request; server MUST reject with `ConnectRpcError.invalidArgument`. |
| `1` | `GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES` | `MESSAGES` | Full-text search over visible user/assistant/notice message bodies; populates `message_matches` (`file_matches: []`). |
| `2` | `GROK_BOT_TRANSCRIPT_SEARCH_TARGET_FILES` | `FILES` | Full-text/prefix search over transcript attachment filenames; populates `file_matches` (`message_matches: []`). |

### 2.3 `SearchGrokBotTranscriptsRequest` (`aiserver.v1.SearchGrokBotTranscriptsRequest`)

```protobuf
message SearchGrokBotTranscriptsRequest {
  GrokBotTranscriptSearchTarget target = 1;
  string query = 2;
  uint32 limit = 3;
  optional string agent_id = 4;
  optional uint64 before_seq = 5;
  optional string continuation = 6;
}
```

| `no` | Proto Field | Runtime JS Property | Descriptor Type (`T`) | Presence | Validation & Server Normalization Rules |
| :---: | :--- | :--- | :--- | :--- | :--- |
| `1` | `target` | `target` | `enum` (`GrokBotTranscriptSearchTarget`) | proto3 implicit (`0`) | Accept numeric `1` / `2` (or string enum names via Connect JSON). Reject `0` (`UNSPECIFIED`) or unknown values with `ConnectRpcError.invalidArgument`. |
| `2` | `query` | `query` | `string` (`T: 9`) | proto3 implicit (`""`) | Normalize via `.normalize("NFKC").trim()`. Maximum accepted raw length: `2,048` chars (reject longer inputs with `ConnectRpcError.invalidArgument` to bound tokenizer CPU). |
| `3` | `limit` | `limit` | `uint32` (`T: 13`) | proto3 implicit (`0`) | **`0` means server default (`DEFAULT_SEARCH_LIMIT = 50`).** When `limit > 0`, clamp to `Math.min(limit, MAX_SEARCH_LIMIT)` (`MAX_SEARCH_LIMIT = 100`). |
| `4` | `agent_id` | `agentId` | `string` (`T: 9`) | `opt: true` | Optional single-agent/room scope. When present and `.trim().length > 0`, verify caller ownership (throw `ConnectRpcError.permissionDenied` if bound to another tenant; return empty complete response if unknown/unowned) and filter SQL to `agent_id = trimmedAgentId`. Treat `""` after trim as omitted. |
| `5` | `before_seq` | `beforeSeq` | `uint64` (`T: 4`, `bigint`) | `opt: true` | Optional exclusive sequence ceiling. When present and `BigInt(beforeSeq) > 0n`, filter candidate rows to `seq < Number(beforeSeq)`. When `beforeSeq === 0n`, return `{ messageMatches: [], fileMatches: [], complete: true }`. |
| `6` | `continuation` | `continuation` | `string` (`T: 9`) | `opt: true` | Optional opaque HMAC-authenticated keyset cursor returned by a prior response for the exact `(userId, target, queryHash, agentId, beforeSeq)` tuple. Reject malformed, tampered, cross-tenant, or parameter-mismatched tokens with `ConnectRpcError.invalidArgument`. |

> [!IMPORTANT]
> **Critical Wire Behavior — `limit === 0` Must Use Default Page Size (`50`), Never Return `[]`:**
> In `asar-1.17`, the renderer search controller `Qu` (`index.eager-platform-3-DcwzBaXQ.js`) invokes `dispatch({ query })` and `dispatch({ query, continuation })` **without specifying `limit`**. In `electron-main` (`main-app.cjs`), `mEt` serializes `limit: o.limit ?? 0`, sending **`limit = 0` on every Command Palette search RPC**. Unlike `e4c9fc7`'s internal worker helper (`if (limit <= 0) return []`, where callers pre-filled `limit = 50`), the ConnectRPC handler MUST treat `limit === 0` (proto3 `uint32` default) as `DEFAULT_SEARCH_LIMIT = 50`.

### 2.4 `SearchGrokBotTranscriptsResponse` (`aiserver.v1.SearchGrokBotTranscriptsResponse`)

```protobuf
message SearchGrokBotTranscriptsResponse {
  repeated GrokBotTranscriptMessageMatch message_matches = 1;
  repeated GrokBotTranscriptFileMatch file_matches = 2;
  bool complete = 3;
  optional string continuation = 4;
}
```

| `no` | Proto Field | Runtime JS Property | Descriptor Type (`T`) | Presence | Wire Semantics |
| :---: | :--- | :--- | :--- | :--- | :--- |
| `1` | `message_matches` | `messageMatches` | `repeated GrokBotTranscriptMessageMatch` | repeated | Ordered newest-first (`timestamp_ms DESC, id DESC`). Non-empty only when `target === MESSAGES`. |
| `2` | `file_matches` | `fileMatches` | `repeated GrokBotTranscriptFileMatch` | repeated | Ordered newest-first (`timestamp_ms DESC, id DESC`). Non-empty only when `target === FILES`. |
| `3` | `complete` | `complete` | `bool` (`T: 8`) | proto3 implicit (`false`) | `true` when the index scan reached the end of all matching records (`continuation` MUST be omitted). `false` when older matches remain (`continuation` set). |
| `4` | `continuation` | `continuation` | `string` (`T: 9`) | `opt: true` | Non-empty opaque cursor token when `complete === false` and additional matches exist. **Must be omitted (`undefined`), never `""`**, when no more pages exist. |

### 2.5 `GrokBotTranscriptMessageMatch` (`aiserver.v1.GrokBotTranscriptMessageMatch`)

```protobuf
message GrokBotTranscriptMessageMatch {
  string agent_id = 1;
  string entry_id = 2;
  uint64 seq = 3;
  string role = 4;
  int64 timestamp_ms = 5;
  string snippet = 6;
}
```

| `no` | Proto Field | Runtime JS Property | Descriptor Type (`T`) | Wire Invariants & Client Mapper (`p1n`) Requirements |
| :---: | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | Non-empty agent/room ID passing `parseAgentId(agentId)` (otherwise silently dropped by `p1n`). |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | Non-empty transcript `entryId` (`entryId.length > 0`, otherwise silently dropped by `p1n`). |
| `3` | `seq` | `seq` | `uint64` (`T: 4`, `bigint`) | Authoritative ledger sequence number (`BigInt(row.seq)`). |
| `4` | `role` | `role` | `string` (`T: 9`) | Strictly `"user"` or `"assistant"` (`p1n` normalizes `t.role === "user" ? "user" : "assistant"`). |
| `5` | `timestamp_ms` | `timestampMs` | `int64` (`T: 3`, `bigint`) | Positive Unix epoch milliseconds (`BigInt(row.timestamp_ms)`). |
| `6` | `snippet` | `snippet` | `string` (`T: 9`) | Plain whitespace-collapsed UTF-8 excerpt (**no HTML/XML tags or control-char markers**; see **§3**). |

### 2.6 `GrokBotTranscriptFileMatch` (`aiserver.v1.GrokBotTranscriptFileMatch`)

```protobuf
message GrokBotTranscriptFileMatch {
  string agent_id = 1;
  string entry_id = 2;
  string file_name = 3;
  string ext = 4;
  optional string mime = 5;
  string kind = 6;
  int64 timestamp_ms = 7;
  optional uint32 width = 8;
  optional uint32 height = 9;
  optional string source = 10;
}
```

| `no` | Proto Field | Runtime JS Property | Descriptor Type (`T`) | Presence | Wire Invariants & Client Mapper (`m1n`) Requirements |
| :---: | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | implicit | Non-empty agent/room ID passing `parseAgentId(agentId)`. |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | implicit | Non-empty transcript `entryId` (`entryId.length > 0`). |
| `3` | `file_name` | `fileName` | `string` (`T: 9`) | implicit | Sanitized attachment basename (e.g. `"report-q4.pdf"`). |
| `4` | `ext` | `ext` | `string` (`T: 9`) | implicit | Lowercased `path.posix.extname(fileName)` including leading dot (e.g. `".pdf"`, or `""` if none). |
| `5` | `mime` | `mime` | `string` (`T: 9`) | `opt: true` | Normalized lowercase MIME type (e.g. `"image/png"`), or omitted (`undefined` -> mapped to `null` by `m1n`). |
| `6` | `kind` | `kind` | `string` (`T: 9`) | implicit | One of `SAND_ATTACHMENT_KINDS`: `"image" \| "video" \| "audio" \| "pdf" \| "markdown" \| "table" \| "json" \| "text" \| "document" \| "archive" \| "file"` (fallback `"file"`). |
| `7` | `timestamp_ms` | `timestampMs` | `int64` (`T: 3`, `bigint`) | implicit | Positive Unix epoch milliseconds (`BigInt(row.timestamp_ms)`). |
| `8` | `width` | `width` | `uint32` (`T: 13`) | `opt: true` | Positive integer pixel width for image/video attachments; omitted (`undefined`) when unknown. |
| `9` | `height` | `height` | `uint32` (`T: 13`) | `opt: true` | Positive integer pixel height for image/video attachments; omitted (`undefined`) when unknown. |
| `10` | `source` | `source` | `string` (`T: 9`) | `opt: true` | Optional client-fetchable attachment URL (`http://` or `https://` on `PUBLIC_BASE_URL`) for `wp` 24px tile previews. **Never emit raw Host-A filesystem paths** (`${dataDir}/...`, `/home/...`); omit (`undefined`) when only a host path exists. |

### 2.7 Error Mapping Contract

Verified against `main-app.cjs` (`@2049915`) and `node-agent-coordinator/main.cjs` (`Vt`):

| Condition | Connect Error Code | `1.17.0` Client Behavior |
| :--- | :--- | :--- |
| Missing/expired/invalid Bearer JWT | `Code.Unauthenticated` | Triggers token refresh or sign-in prompt. |
| `target === UNSPECIFIED`, malformed/tampered `continuation`, or `query.length > 2048` | `Code.InvalidArgument` | Marks search state `failed` without fallback loop. |
| `agent_id` filter specifies an agent owned by another `userId` | `Code.PermissionDenied` | Rejects cross-tenant probe with zero existence/content disclosure. |
| Per-user search rate limit exceeded (optional guard) | `Code.ResourceExhausted` | `main-app.cjs` maps to `{ status: "refused", failureCode: "search/rate-limited", retryAfterMs }`; renderer `Qu` automatically schedules one backoff retry (`Math.min(retryAfterMs ?? 5000, 60000)`). |

---

## 3. FTS5 Query Compilation, Snippet Extraction & Highlight Structure

### 3.1 Query Tokenization and FTS5 `MATCH` Expression

To match `e4c9fc7`'s `unicode61 remove_diacritics 2` tokenizer and `prefix='2 3'` prefix indexes without allowing raw FTS5 syntax errors (`NEAR`, unbalanced `"`, `*`, `OR`, `NOT`, column filters `col:term`):

1. **Term Extraction (`searchTerms`):**
   ```ts
   const FTS_QUERY_MAX_TERMS = 8;
   function extractSearchTerms(rawQuery: string): string[] {
     return rawQuery
       .normalize("NFKC")
       .trim()
       .split(/\s+/u)
       .filter((term) => term.length > 0)
       .slice(0, FTS_QUERY_MAX_TERMS);
   }
   ```
   Note that because SQLite FTS5 `unicode61` treats punctuation (such as `-`, `.`, `/`, `:`) inside `"foo-bar"*` as phrase token separators while treating pure punctuation tokens (`"---"*`) as empty token phrases, each term is stripped of NUL bytes and double-quote characters are escaped (`term.replaceAll('"', '""')`):
   ```ts
   function buildFtsMatchQuery(rawQuery: string): string | null {
     const terms = extractSearchTerms(rawQuery).filter((t) => /[\p{L}\p{N}]/u.test(t));
     if (terms.length === 0) return null;
     return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" ");
   }
   ```
2. **Empty vs Punctuation-Only Queries:**
   - If `rawQuery.trim().length === 0`:
     - `target === MESSAGES`: immediately return `{ messageMatches: [], fileMatches: [], complete: true }` (no SQL query).
     - `target === FILES`: return `{ messageMatches: [], fileMatches: [], complete: true }` when `rawQuery.trim().length === 0` (matching renderer `Qu`, which resets locally on empty query; if punctuation-only non-empty `rawQuery` has zero alphanumeric FTS tokens such as `".pdf"`, fall back to case-insensitive substring conjunction `instr(lower(file_name), lower(?)) > 0` so extension searches like `".pdf"` or `"_v2"` succeed!).
   - Likewise, for `target === MESSAGES`, if `rawQuery.trim().length > 0` yields `buildFtsMatchQuery(rawQuery) === null` (pure symbol search like `"$$$"` or `":1337"` where `:` is leading punctuation) or if FTS5 is unavailable in the runtime SQLite build, execute the parameterized substring conjunction fallback (`instr(lower(body), lower(?)) > 0` joined by `AND`).

### 3.2 Snippet Format and Client Highlight Rendering Contract

> [!WARNING]
> **Never Embed `<mark>`, HTML Tags, Markdown, or Control-Byte Delimiters in `snippet`:**
> `GrokBotTranscriptMessageMatch` has no separate highlight-offset fields, and the `1.17.0` React UI (`lO` in `dist/renderer/assets/index-D0N8UB3t.js`) renders `snippet` as **escaped React text children**, computing highlight spans entirely client-side via `DG(label, query)`. Any server-injected `<mark>` or `**` delimiters would render literally as raw markup characters in the Command Palette.

#### Binary-Verified Client Snippet Pipeline (`index-D0N8UB3t.js` & `index.eager-app-3-sQLR0tl-.js`)

1. **Leading-Ellipsis Trimmer (`oO`):**
   ```js
   const aO = /^(?:\u2026|\.{3})(\s*)/u;
   function oO(snippet) {
     const m = aO.exec(snippet);
     if (m == null) return snippet;
     const rest = snippet.slice(m[0].length);
     if ((m[1] ?? "").length > 0) return rest;
     const ws = rest.search(/\s/u);
     return ws > 0 ? rest.slice(ws).trimStart() : rest;
   }
   ```
   Notice the critical subtlety in `oO`:
   - When `snippet` comes from a character-offset slice (`buildContentSnippet`) that cut mid-word (`"…artial match text"` with **no space** after `\u2026`), `m[1]` is `""` and `oO` discards the broken leading fragment up to the first whitespace (`"match text"`).
   - When `snippet` comes from SQLite FTS5 `snippet()`, boundaries are **already whole tokens**. If FTS5 used `'\u2026'` with no trailing space (`"…matchedWord trailing context"`), `m[1]` would be `""` and `oO` would **accidentally strip the first whole word** (`"matchedWord"`).
   - Passing **`'\u2026 '` (ellipsis + space)** to FTS5 `snippet(fts_messages, 0, '', '', '\u2026 ', 16)` and collapsing whitespace via `.replace(/\s+/gu, " ").trim()` produces `"… matchedWord trailing context …"` (leading `'… '` has `m[1] === " "`, preserving `matchedWord`, while `.trim()` strips the trailing space after any suffix `'…'`).

2. **Diacritic-Insensitive Client Token Highlighter (`DG` / `vr` -> `lO` -> `uO`):**
   - `DG(displayText, query)` normalizes and strips diacritics from both `displayText` (`C8`) and `query` terms (`c8`), locates all case- and diacritic-insensitive substring occurrences of each query term, maps matched character offsets back to original UTF-16 code units via `sourceIndices`, and wraps contiguous matched spans in `<span className="sand-xzm5a7">{seg.text}</span>`.
   - The exact same `lO({ label: file.fileName, query })` component highlights matched substrings inside `GrokBotTranscriptFileMatch.file_name`.

3. **Server Snippet Generation Rules:**
   - **FTS5 Path (`SNIPPET_CONTEXT_TOKENS = 16`):**
     ```sql
     snippet(fts_messages, 0, '', '', '… ', 16)
     ```
     Post-processed with `flattenSnippet(s) = s.replace(/\s+/gu, " ").trim()`.
   - **Plain Substring Fallback Path (`SNIPPET_LEAD = 30`, `SNIPPET_TRAIL = 60`):**
     Collapse whitespace (`flat = body.replace(/\s+/gu, " ").trim()`), find the first case-insensitive term hit `idx`, slice `[Math.max(0, idx - 30), Math.min(flat.length, idx + term.length + 60)]`, prepend `"\u2026"` when `start > 0` (no space when `start > 0 && !/\s/u.test(flat[start - 1])` so `oO` trims mid-word cuts, or `"\u2026 "` when `start` lands on a word boundary), and append `"\u2026"` when `end < flat.length`.

---

## 4. `asar-1.17` Frontend Search Architecture & Rendering Flow

```mermaid
sequenceDiagram
  participant UI as Command Palette UI<br/>(index-D0N8UB3t.js)
  participant Qu as Qu Search Controller<br/>(index.eager-platform-3)
  participant NAC as node-agent-coordinator<br/>(Kr / Mt / Vt)
  participant Main as electron-main<br/>(_Et / mEt / pEt / p1n / m1n)
  participant Edge as OpenGrokBotService<br/>(FtsSearchController)

  UI->>Qu: messageSearch.setQuery(q) & mediaSearch.setQuery(q)
  Note over Qu: Trim q; if empty -> abort & reset locally.<br/>Else abort previous, arm 500ms debounce.
  par Target = MESSAGES
    Qu->>NAC: searchMessages({ query })
    NAC->>Main: control RPC { method: "searchMessages", args: { query } }
    Main->>Edge: SearchGrokBotTranscripts({ target: MESSAGES, query, limit: 0 })
    Edge-->>Main: { messageMatches, complete, continuation? }
    Main-->>NAC: { status: "ok", value: { matches: p1n(...), coverage: pEt(...) } }
    NAC-->>Qu: validated "search-answer"
  and Target = FILES
    Qu->>NAC: searchFiles({ query })
    NAC->>Main: control RPC { method: "searchFiles", args: { query } }
    Main->>Edge: SearchGrokBotTranscripts({ target: FILES, query, limit: 0 })
    Edge-->>Main: { fileMatches, complete, continuation? }
    Main-->>NAC: { status: "ok", value: { matches: m1n(...), coverage: pEt(...) } }
    NAC-->>Qu: validated "search-answer"
  end
  Qu-->>UI: Filter by roster me.has(agentId), render oO+lO / wp
  opt coverage.kind === "resumable" & user activates coverage row
    UI->>Qu: searchOlder()
    Qu->>Edge: SearchGrokBotTranscripts({ target, query, limit: 0, continuation })
    Edge-->>Qu: Next page appended & deduplicated by `${agentId}\n${entryId}`
  end
```

### 4.1 Key Client Behavioral Contracts Verified from `asar-1.17`

1. **Dual Parallel Dispatch (`sj` in `index-D0N8UB3t.js`):**
   Opening or typing in the Command Palette invokes `messageSearch.setQuery(normalized)` and `mediaSearch.setQuery(normalized)` simultaneously (or scopes to the active tab's `searchSources` when switching tabs via `selectTab`).
2. **500 ms Debounce & `AbortController` Cancellation (`Qu` in `index.eager-platform-3-DcwzBaXQ.js`):**
   - Policies `Wu = "message-search-debounce"` and `Gu = "media-search-debounce"` enforce `ttlMs: 500`.
   - Every new `setQuery` aborts the in-flight `AbortController` (`c.abort()`), retains previous results under `{ status: "loading", previous }` to prevent layout flash, and schedules the new RPC.
   - Clearing the input (`query.trim().length === 0`) aborts in-flight requests and resets locally to `{ status: "empty", coverage: { kind: "complete" } }` with zero network traffic.
3. **Coverage State Machine (`pEt` in `main-app.cjs` & `"search-answer"` in `index.eager-common-2-1hVkLBWx.js`):**
   - `response.continuation` non-empty -> `coverage = { kind: "resumable", continuation }` (Command Palette appends an actionable `"coverage"` row; activating it invokes `searchOlder()`).
   - `!response.continuation && response.complete === true` -> `coverage = { kind: "complete" }`.
   - `!response.continuation && response.complete === false` -> `coverage = { kind: "recent" }`.
   - The IPC validator `"search-answer"` **rejects** `{ kind: "resumable", continuation: "" }` as a protocol violation; therefore `continuation` MUST always be either non-empty or omitted (`undefined`).
4. **Client-Side Roster Filtering & Composite Deduplication (`Zu`):**
   - `Zu(prev, next)` deduplicates merged pages by `` `${match.agentId}\n${match.entryId}` ``.
   - The Command Palette (`he = e => !sf(e) && me.has(e.agentId)`) drops any match whose `agentId` is not present in the client's active `ListGrokBotAgents` roster `me`.
5. **Result Activation (`openEntry` & `revealSearchHit`):**
   - Activating a `message` row selects `match.agentId` (`selectAndWait`) and invokes `transcriptActionsRef.current.revealSearchHit(match.entryId, ...)` to load/scroll the transcript to `entryId`.
   - Activating a `file` row routes `e.file` to the attachment/chat file handler (`x(e.file)`), while the row icon renders a 24px `wp` attachment tile classified by `file.kind` (and `file.source` when an HTTP(S) preview URL is present).

---

## 5. Tenant-Isolated `node:sqlite` FTS5 Storage & Lifecycle Architecture

### 5.1 Database Location, Connection Pragmas & Self-Healing

- **Database Path:** `${config.dataDir}/fts-search.db` (separate from `auth.db` and `transcript-ledger.db` so FTS5 index rebuilds, `incremental_vacuum`, or corruption recovery never lock or risk authoritative transcript history).
- **Engine:** Node.js 22 built-in `DatabaseSync` (`node:sqlite`), zero native npm addons.
- **Pragmas on Open:**
  ```sql
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA auto_vacuum = INCREMENTAL;
  ```
- **FTS5 Capability Probe & Corruption Recovery:**
  - Probe FTS5 support once via `CREATE VIRTUAL TABLE temp.fts5_probe USING fts5(x); DROP TABLE temp.fts5_probe;`. When supported (standard Node.js 22 builds), enable `fts_messages` and `fts_files`; otherwise gracefully fall back to `instr(lower(...), lower(?))` SQL scans over the same metadata tables.
  - Because `fts-search.db` is a pure derived projection of `ServerTranscriptLedgerDb`, if SQLite raises `SQLITE_CORRUPT` (`11`) or `SQLITE_NOTADB` (`26`) during boot or query execution, the controller closes the handle, unlinks `fts-search.db` (`-wal`, `-shm`), re-initializes the schema, and runs `reconcileFromLedger()`.

### 5.2 SQL Schema (`fts-search.db`)

```sql
CREATE TABLE IF NOT EXISTS fts_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS fts_stream_watermarks (
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  last_updated_seq INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_id)
) STRICT;

CREATE TABLE IF NOT EXISTS fts_messages_meta (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  timestamp_ms INTEGER NOT NULL,
  body TEXT NOT NULL,
  UNIQUE (agent_id, session_id, entry_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_fts_messages_tenant_recency
  ON fts_messages_meta (user_id, timestamp_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_fts_messages_tenant_agent_recency
  ON fts_messages_meta (user_id, agent_id, timestamp_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_fts_messages_stream_seq
  ON fts_messages_meta (agent_id, session_id, seq);

CREATE TABLE IF NOT EXISTS fts_files_meta (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  file_name TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime TEXT,
  kind TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  source TEXT,
  UNIQUE (agent_id, session_id, entry_id, ordinal)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_fts_files_tenant_recency
  ON fts_files_meta (user_id, timestamp_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_fts_files_tenant_agent_recency
  ON fts_files_meta (user_id, agent_id, timestamp_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_fts_files_stream_seq
  ON fts_files_meta (agent_id, session_id, seq);
```

External-content FTS5 virtual tables and **column-scoped** triggers (scoping `AFTER UPDATE` strictly to `OF body` / `OF file_name` so metadata updates such as `rebindAgentOwner` `SET user_id = ?` never rewrite FTS5 token postings):

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS fts_messages USING fts5(
  body,
  content='fts_messages_meta',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2',
  prefix='2 3'
);

CREATE TRIGGER IF NOT EXISTS fts_messages_ai AFTER INSERT ON fts_messages_meta BEGIN
  INSERT INTO fts_messages(rowid, body) VALUES (new.id, new.body);
END;

CREATE TRIGGER IF NOT EXISTS fts_messages_ad AFTER DELETE ON fts_messages_meta BEGIN
  INSERT INTO fts_messages(fts_messages, rowid, body) VALUES ('delete', old.id, old.body);
END;

CREATE TRIGGER IF NOT EXISTS fts_messages_au AFTER UPDATE OF body ON fts_messages_meta BEGIN
  INSERT INTO fts_messages(fts_messages, rowid, body) VALUES ('delete', old.id, old.body);
  INSERT INTO fts_messages(rowid, body) VALUES (new.id, new.body);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS fts_files USING fts5(
  file_name,
  content='fts_files_meta',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2',
  prefix='2 3'
);

CREATE TRIGGER IF NOT EXISTS fts_files_ai AFTER INSERT ON fts_files_meta BEGIN
  INSERT INTO fts_files(rowid, file_name) VALUES (new.id, new.file_name);
END;

CREATE TRIGGER IF NOT EXISTS fts_files_ad AFTER DELETE ON fts_files_meta BEGIN
  INSERT INTO fts_files(fts_files, rowid, file_name) VALUES ('delete', old.id, old.file_name);
END;

CREATE TRIGGER IF NOT EXISTS fts_files_au AFTER UPDATE OF file_name ON fts_files_meta BEGIN
  INSERT INTO fts_files(fts_files, rowid, file_name) VALUES ('delete', old.id, old.file_name);
  INSERT INTO fts_files(rowid, file_name) VALUES (new.id, new.file_name);
END;
```

### 5.3 Strict Multi-Tenant (`userId`) Isolation Guarantees

Isolation is enforced across four independent layers:

1. **Index-Time Tenant Tagging (`user_id`):**
   Every row written to `fts_messages_meta` or `fts_files_meta` resolves `ownerUserId = resolveAgentOwnerUserId(agentId)`:
   - Returns the explicit bound owner `String(userId)` from `workerPool.getBoundUserForAgent(agentId) ?? agentOwners.get(agentId)`.
   - If unbound (e.g., a pre-existing default host agent created at boot before explicit user claim), falls back to `String(defaultOwnerUserId)` **only** if `agentExists(agentId)` is true; otherwise skips indexing.
   - Whenever `recordAgentOwner(agentId, userId)` binds or re-binds an agent to a tenant, `controller.rebindAgentOwner(agentId, String(userId))` updates `user_id` on `fts_messages_meta` and `fts_files_meta` in $O(\log N)$ without touching FTS5 postings.
2. **SQL Query Tenant Predicate (`WHERE m.user_id = :callerUserId`):**
   Every `MESSAGES` and `FILES` query joins `fts_messages` / `fts_files` to its metadata table with a mandatory `m.user_id = ?` predicate backed by `idx_fts_messages_tenant_recency` / `idx_fts_files_tenant_recency`.
3. **Defense-in-Depth Runtime Ownership Verification (`isAgentVisibleToPrincipal`):**
   Before serializing any matched row (and before checking `effectiveLimit`), the controller verifies `isAgentVisibleToPrincipal(principal, row.agent_id)` (checking that the agent still exists in `sessionStore` and its current bound owner equals `String(principal.userId)`, or is unbound and `String(principal.userId) === String(defaultOwnerUserId)`).
4. **HMAC-Bound Continuation Cursors:**
   Continuation tokens embed `u: String(principal.userId)` and are authenticated with `HMAC-SHA256(config.jwtSecret, payloadB64)`. A token minted for User A fails validation (`Code.InvalidArgument`) if replayed by User B.

### 5.4 Entry Ingestion Rules & Streaming Write-Amplification Guard

When `ServerTranscriptLedgerDb` emits a `{ kind: "rows", agentId, sessionId, generation, entries, deletes }` mutation (or during cold-boot `reconcileFromLedger`):

1. **Skip Transient Live-Streaming Token Deltas:**
   During active LLM/ACP turns, `upsertLiveStreamingEntry` emits dozens of partial `send-message` updates per second with `body.streaming === true` (or `body.isStreaming === true`). The indexer MUST **skip** upserting entries while `parsed.streaming === true || parsed.isStreaming === true`, indexing the entry once its settled non-streaming commit lands. This avoids 99%+ FTS5 B-tree write amplification on the Node.js event loop.
2. **Skip Hidden & Internal Peer Entries:**
   Skip entries where `parsed.isHidden === true`, `parsed.isSystem === true`, or `parsed.kind === "message" && parsed.toAgent != null && parsed.toAgent.kind !== "agent" && parsed.toAgent.kind !== "cloud-agent"` (`isHiddenOutboundAgentPeerMessageEntry`). If a previously indexed `entryId` transitions to hidden/empty, delete its existing row from `fts_messages_meta`.
3. **`MESSAGES` Extraction (`INDEXED_BODY_MAX_CHARS = 20_000`):**
   - `entryKind === "message"`: extract `typeof parsed.content === "string" ? parsed.content : ""`; `role = parsed.role === "user" ? "user" : "assistant"`.
   - `entryKind === "send-message"`: when `parsed.message?.type === "text"` (or `parsed.message == null`), extract `parsed.message?.content ?? parsed.message?.text ?? parsed.content ?? ""`; `role = "assistant"`.
   - `entryKind === "notice"`: extract `typeof parsed.text === "string" ? parsed.text : ""`; `role = "assistant"`.
   - Trim and slice to `20,000` characters (`body.trim().slice(0, 20_000)`). Resolve `timestamp_ms` from `parsed.timestampMs` (falling back to ledger `updated_at_ms` or `Date.now()`, rounded to a positive integer).
4. **`FILES` Extraction (`SAND_ATTACHMENT_KINDS` & Host-A Path Sanitization):**
   - `entryKind === "user-attachment"`: extract `fileName = mediaFileName(parsed.file_name ?? parsed.fileName, parsed.file_path ?? "")`, `width = wholeDimension(parsed.width)`, `height = wholeDimension(parsed.height)`, `rawMime = parsed.mime_type ?? parsed.mime`, `rawUrlOrPath = parsed.url ?? parsed.file_path`.
   - `entryKind === "send-message"` with `parsed.message?.type === "attachment"`: extract `fileName = mediaFileName(parsed.message.file_name ?? parsed.message.fileName, parsed.message.url ?? "")`, `width = wholeDimension(parsed.message.width)`, `height = wholeDimension(parsed.message.height)`, `rawMime = parsed.message.mime_type ?? parsed.message.mime`, `rawUrlOrPath = parsed.message.url`.
   - `entryKind === "message"` with inline `attachmentNames` / `attachmentPaths` arrays (when present on user prompt entries without separate `user-attachment` rows): index each attachment at `ordinal = 0..k-1` under `(agent_id, session_id, entry_id, ordinal)` (note that because `p1n`/`m1n` and renderer `Zu` deduplicate by `(agentId, entryId)`, `ordinal = 0` is primary and `SELECT` queries group/deduplicate or emit distinct `entryId` rows cleanly).
   - Compute `ext = path.posix.extname(fileName).toLowerCase()`, `mime = normalizeMime(rawMime) ?? inferMimeFromExt(ext) ?? null`, `kind = classifyAttachment({ mimeType: mime, fileName, urlOrPath: rawUrlOrPath })` (always returning one of the 11 `SAND_ATTACHMENT_KINDS`, defaulting to `"file"`).
   - **Sanitize `source`:** Populate `source` **only** if `rawUrlOrPath` is a valid `http://` or `https://` URL; set `source = null` (omitted on wire) for any local filesystem path.

### 5.5 Keyset Pagination & HMAC Continuation Token

Both `MESSAGES` and `FILES` execute deterministic keyset pagination ordered by **`(m.timestamp_ms DESC, m.id DESC)`** with lookahead **`LIMIT (effectiveLimit + 1)`**:

```sql
-- Example: MESSAGES FTS5 keyset query (page 1 or continuation page)
WITH matched AS (
  SELECT
    m.id,
    m.agent_id,
    m.entry_id,
    m.seq,
    m.role,
    m.timestamp_ms,
    snippet(fts_messages, 0, '', '', '… ', 16) AS raw_snippet
  FROM fts_messages
  JOIN fts_messages_meta m ON m.id = fts_messages.rowid
  WHERE fts_messages MATCH :ftsMatch
    AND m.user_id = :userId
    AND (:agentId IS NULL OR m.agent_id = :agentId)
    AND (:beforeSeq IS NULL OR m.seq < :beforeSeq)
    AND (
      :cursorTs IS NULL
      OR m.timestamp_ms < :cursorTs
      OR (m.timestamp_ms = :cursorTs AND m.id < :cursorId)
    )
  ORDER BY m.timestamp_ms DESC, m.id DESC
  LIMIT :fetchLimit -- effectiveLimit + 1
)
SELECT * FROM matched ORDER BY timestamp_ms DESC, id DESC;
```

- **Page Termination & Cursor Minting:**
  - If `visibleRows.length <= effectiveLimit`: return `matches = visibleRows`, `complete: true`, `continuation: undefined`.
  - If `visibleRows.length > effectiveLimit`: slice `page = visibleRows.slice(0, effectiveLimit)`, take `tail = page[page.length - 1]!`, mint `continuation = signContinuationCursor(jwtSecret, { v: 1, u: userId, t: target, qh: queryHash, a: agentId ?? "", b: beforeSeq ? String(beforeSeq) : "", ts: tail.timestamp_ms, id: tail.id })`, and return `matches = page`, `complete: false`, `continuation`.
- **Token Format:**
  `<base64url(JSON.stringify(payload))>.<base64url(HMAC_SHA256(jwtSecret, payloadB64).subarray(0, 16))>`.

### 5.6 Synchronous Lifecycle Cleanup (`RollBack`, `StartFresh`, `DeleteAgent`)

Every destructive conversation or roster lifecycle action MUST synchronously purge superseded FTS5 entries **before its ConnectRPC handler resolves**, guaranteeing zero stale hits on an immediate follow-up `SearchGrokBotTranscripts` call:

| Lifecycle Action | Trigger & Ledger Behavior | Synchronous `fts-search.db` Cleanup (`BEGIN IMMEDIATE ... COMMIT`) |
| :--- | :--- | :--- |
| **`RollBackGrokBotConversation`** | `ledgerDb.rollBackLastTurn(...)` marks `seq >= targetSeq` as `deleted = 1` and synchronously calls `onMutation({ kind: "rows", agentId, sessionId, generation, entries: [], deletes })`. | For each `{ seq, entryId }` in `event.deletes`: execute `DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND (entry_id = ? OR seq = ?)` and `DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND (entry_id = ? OR seq = ?)`. Triggers `fts_messages_ad` and `fts_files_ad` purge FTS5 postings atomically; update `fts_stream_watermarks.last_updated_seq`. |
| **`StartFreshGrokBotConversation`** | `ledgerDb.startFreshGeneration(agentId, rawSessionId)` increments `current_generation` (leaving prior generation rows archived in `server_transcript_rows`) and synchronously calls `onMutation({ kind: "cleared", agentId, sessionId, newGeneration })`. | Execute `DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ?` and `DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ?`, then upsert `fts_stream_watermarks` to `(agentId, sessionId, newGeneration, 0)`. Also invoked if a `rows` batch arrives with `event.generation > watermark.generation`. |
| **`DeleteGrokBotAgent`** | `GrokBotServiceAdapter` calls `ledgerDb.deleteAgentData(agentId)` (which **does not** emit a `TranscriptLedgerMutationEvent`) and deletes `agentOwners.delete(agentId)`. | `DeleteGrokBotAgent` MUST invoke `ftsSearch.onDeleteAgent(agentId)` synchronously: deletes all rows for `agent_id = ?` across **all `session_id`s** from `fts_messages_meta`, `fts_files_meta`, and `fts_stream_watermarks`, followed by `PRAGMA incremental_vacuum(64)`. Query-time `isAgentVisibleToPrincipal` provides secondary fail-closed protection. |

### 5.7 Cold-Boot Reconciliation (`reconcileFromLedger`)

On controller startup (`registerFtsSearchController`):
1. Open `${dataDir}/transcript-ledger.db` in `{ readOnly: true }` mode (requiring zero edits to `src/ogbs/transcript-watch/server-transcript-ledger-db.ts`) to read `transcript_streams (agent_id, session_id, current_generation, last_updated_seq)`.
2. Purge any `(agent_id, session_id)` present in `fts_stream_watermarks`, `fts_messages_meta`, or `fts_files_meta` that is absent from `transcript_streams` or fails `agentExists(agent_id)`.
3. For any stream where the stored watermark is missing, `watermark.generation !== current_generation`, or `watermark.last_updated_seq !== last_updated_seq`, rebuild `(agent_id, session_id)` inside a transaction from `SELECT seq, entry_id, entry_kind, body, created_at_ms, updated_at_ms FROM server_transcript_rows WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0 ORDER BY seq ASC` and record `(current_generation, last_updated_seq)` in `fts_stream_watermarks`.

---

## 6. Single-Responsibility Module Contract (`src/ogbs/edge/fts-search-controller.ts`)

### 6.1 Exported TypeScript Signatures

```ts
import type { OpenGrokBotConfig } from "../config.ts";
import type { ConnectHandlerContext } from "../proto/connect-framing.ts";
import type { ServerTranscriptLedgerDb } from "../transcript-watch/server-transcript-ledger-db.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";

/**
 * Matches `GrokBotServiceAdapter.createDispatcher()`'s internal `registerUnary` binder.
 */
export type RegisterUnaryRpcFn = (
  serviceFullName: string,
  methodName: string,
  handler: (
    req: any,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options?: { allowUnauthenticated?: boolean },
) => void;

export interface FtsSearchControllerDeps {
  readonly config: Pick<OpenGrokBotConfig, "dataDir" | "jwtSecret">;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  /** Optional explicit DB path override for isolated tests; defaults to `${config.dataDir}/fts-search.db`. */
  readonly indexDbPath?: string;
  /** Optional explicit ledger SQLite file path override; defaults to `${config.dataDir}/transcript-ledger.db`. */
  readonly ledgerDbPath?: string;
  /** Default owner `userId` string (from `auth.getDefaultOwnerProfile().userId`) for unbound boot agents. */
  readonly getDefaultOwnerUserId: () => string;
  /** Resolves explicit bound owner `userId` string for `agentId`, or `undefined` if not yet explicitly bound. */
  readonly getBoundOwnerForAgent: (agentId: string) => string | undefined;
  /** Checks whether `agentId` currently exists in `SandHost` (`tm.sessionStore.agentExists(agentId)`). */
  readonly agentExists: (agentId: string) => boolean;
  /** Optional page-size overrides for deterministic pagination tests (defaults: `defaultLimit = 50`, `maxLimit = 100`). */
  readonly defaultLimit?: number;
  readonly maxLimit?: number;
}

export interface FtsSearchRollBackParams {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly deletedEntryIds?: readonly string[];
  readonly fromSeq?: number | bigint;
}

export interface FtsSearchStartFreshParams {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly newGeneration?: number;
}

export interface FtsSearchController {
  /** Direct programmatic handler matching `aiserver.v1.GrokBotService/SearchGrokBotTranscripts`. */
  searchTranscripts(
    req: Record<string, unknown>,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Record<string, unknown>;

  /** Updates `user_id` metadata ownership for all indexed rows of `agentId` when an agent is claimed/bound. */
  rebindAgentOwner(agentId: string, ownerUserId: string | number): void;

  /** Idempotent synchronous cleanup hook for `RollBackGrokBotConversation` (also driven automatically by `ledgerDb.onMutation`). */
  onRollBack(params: FtsSearchRollBackParams): void;

  /** Idempotent synchronous cleanup hook for `StartFreshGrokBotConversation` (also driven automatically by `ledgerDb.onMutation`). */
  onStartFresh(params: FtsSearchStartFreshParams): void;

  /** Mandatory synchronous purge hook for `DeleteGrokBotAgent` across all sessions of `agentId`. */
  onDeleteAgent(agentId: string): void;

  /** Reconciles `fts-search.db` watermarks against `transcript-ledger.db`. */
  reconcileFromLedger(): void;

  /** Unsubscribes `ledgerDb.onMutation` listener and closes `fts-search.db`. */
  close(): void;
}

/**
 * Initializes `${dataDir}/fts-search.db`, runs cold-boot ledger reconciliation,
 * subscribes to live `ServerTranscriptLedgerDb` mutations, and binds
 * `aiserver.v1.GrokBotService/SearchGrokBotTranscripts` onto `registerUnary` (when provided).
 */
export function registerFtsSearchController(
  deps: FtsSearchControllerDeps,
  registerUnary?: RegisterUnaryRpcFn,
): FtsSearchController;
```

### 6.2 Minimal Integration Wiring in `GrokBotServiceAdapter`

`GrokBotServiceAdapter` integrates `FtsSearchController` via four clean touchpoints:

1. **Construction / Startup:** Instantiate `this.ftsSearch = registerFtsSearchController({ config, ledgerDb, getDefaultOwnerUserId, getBoundOwnerForAgent, agentExists })` (or bind inside `createDispatcher()` via `registerUnary("aiserver.v1.GrokBotService", "SearchGrokBotTranscripts", (req, principal, ctx) => this.ftsSearch.searchTranscripts(req, principal, ctx))`).
2. **Tenant Claim (`recordAgentOwner`):** Call `this.ftsSearch?.rebindAgentOwner(trimmed, canonicalUser)` when `prev !== canonicalUser`.
3. **Agent Deletion (`DeleteGrokBotAgent`):** Call `this.ftsSearch?.onDeleteAgent(agentId)` immediately alongside `this.deps.ledgerDb.deleteAgentData(agentId)`. (`StartFreshGrokBotConversation` and `RollBackGrokBotConversation` automatically fire synchronously via `ledgerDb.onMutation`, and may optionally invoke `onStartFresh` / `onRollBack` idempotently.)
4. **Shutdown:** Close `this.ftsSearch?.close()` during service teardown before `ledgerDb.close()`.

---

## 7. Verification Matrix (`M5-T2`)

| Test Case | Expected Contract |
| :--- | :--- |
| **`limit: 0` Default Wire Behavior** | Request `{ target: MESSAGES, query: "deploy", limit: 0 }` returns up to `50` matches (`complete: true` when `<= 50`), matching `asar-1.17` `Qu` + `mEt` wire payloads. |
| **Prefix & Diacritic-Insensitive FTS5** | Searching `"resum"` matches `"Résumé"` and `"resumable"`; `snippet` is plain UTF-8 text without `<mark>` tags and preserves leading matched words under `oO()` (`'… '` prefix when truncated). |
| **`FILES` Target & `SAND_ATTACHMENT_KINDS`** | Searching `"arch"` with `target: FILES` matches `user-attachment` and `send-message` (`type: "attachment"`) entries (`"architecture.pdf"` -> `ext: ".pdf"`, `kind: "pdf"`, `source` omitted for raw host paths and preserved for `http(s)://` URLs). |
| **Keyset Cursor Pagination & Tamper Rejection** | With 7 entries and `limit: 3`, pages return `3 + 3 + 1` rows (`complete: false` + `continuation` on pages 1–2; `complete: true` + `continuation: undefined` on page 3) with zero duplicates. Replaying User A's `continuation` token as User B or altering `query` throws `Code.InvalidArgument`. |
| **`agent_id` & `before_seq` Filters** | Passing `agentId` owned by caller restricts matches to that agent; passing another user's `agentId` throws `Code.PermissionDenied`; passing `beforeSeq` excludes all entries with `seq >= beforeSeq`. |
| **Strict Multi-Tenant `userId` Isolation** | User A (`userId: 1`) and User B (`userId: 2`) index messages containing identical rare keywords; neither user ever receives matches or file metadata from the other user's agents/rooms. |
| **Streaming Delta Guard** | `upsertLiveStreamingEntry` with `streaming: true` does not pollute or thrash FTS5; once settled (`streaming: false` / omitted), the finalized message becomes immediately searchable. |
| **Synchronous `RollBack`, `StartFresh` & `DeleteAgent` Purge** | Immediately after `RollBackGrokBotConversation`, `StartFreshGrokBotConversation`, or `DeleteGrokBotAgent` resolves, searching keywords unique to the rolled-back turn, prior generation, or deleted agent returns `0` matches in both `MESSAGES` and `FILES`. |
| **Cold-Boot Ledger Reconciliation** | Deleting `fts-search.db` while `transcript-ledger.db` retains active multi-generation history and rebooting `registerFtsSearchController` re-indexes only the active `current_generation` non-deleted rows accurately. |
