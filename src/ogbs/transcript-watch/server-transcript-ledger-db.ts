import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  PublisherCommitBatch,
  TranscriptEntryPublisherDeps,
} from "../../ported/e4c9fc7-core.cjs";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export const DEFAULT_TRANSCRIPT_LEDGER_FILENAME = "transcript-ledger.db";
export const DEFAULT_LIST_TRANSCRIPT_LIMIT = 100;
export const MAX_LIST_TRANSCRIPT_LIMIT = 1000;
export const DEFAULT_CLIENT_STATE_USER_ID = 1;

/**
 * Canonicalizes `session_id` inputs across ConnectRPC and Publisher boundaries:
 * `undefined`, `null`, `""`, and `"default"` all map to canonical `""` in SQLite storage,
 * while Watch cursor handlers retain each subscriber's requested `session_id` alias for echoing.
 */
export function normalizeGrokBotSessionId(raw?: string | null): string {
  if (raw === undefined || raw === null) {
    return "";
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "default") {
    return "";
  }
  return raw;
}

export interface ServerTranscriptLedgerDbOptions {
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly now?: () => number;
}

export interface LedgerTranscriptEntryRecord {
  readonly agentId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly seq: bigint;
  readonly updatedSeq: bigint;
  readonly entryId: string;
  readonly entryKind: string;
  readonly body: Uint8Array;
  readonly bodyOmitted: false;
  readonly blobHash?: undefined;
  readonly taskNumbers: number[];
}

export interface LedgerTranscriptDeleteRecord {
  readonly seq: bigint;
  readonly updatedSeq: bigint;
  readonly entryId?: string;
}

export interface PublisherCommitResult {
  readonly committedCount: number;
  readonly deletedCount: number;
  readonly rejections: never[];
  readonly generation: number;
  readonly entries: LedgerTranscriptEntryRecord[];
  readonly deletes: LedgerTranscriptDeleteRecord[];
}

export interface AppendOrUpdateTranscriptEntryInput {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly generation?: number;
  readonly seq?: number | bigint;
  readonly entryId: string;
  readonly entryKind: string;
  readonly body: Uint8Array | string | Record<string, unknown>;
  readonly incomingUpdatedSeq?: number | bigint;
  readonly taskNumbers?: readonly number[];
  readonly replay?: boolean;
}

export interface StartFreshGenerationResult {
  readonly agentId: string;
  readonly sessionId: string;
  readonly requestedSessionId?: string;
  readonly newGeneration: number;
}

export interface RollBackDeletedEntry {
  readonly seq: bigint;
  readonly updatedSeq: bigint;
  readonly entryId: string;
}

export interface RollBackLastTurnResult {
  readonly agentId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly targetUserSeq?: bigint;
  readonly deletedEntries: RollBackDeletedEntry[];
}

export interface ListTranscriptEntriesParams {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly generation?: number;
  readonly beforeSeq?: number | bigint;
  readonly afterUpdatedSeq?: number | bigint;
  readonly limit?: number;
}

export interface ListTranscriptEntriesResult {
  readonly entries: Array<{
    readonly seq: bigint;
    readonly entryKind: string;
    readonly body: Uint8Array;
    readonly blobHash?: undefined;
    readonly updatedSeq: bigint;
    readonly entryId: string;
    readonly bodyOmitted: false;
    readonly taskNumbers: number[];
  }>;
  readonly deletes: LedgerTranscriptDeleteRecord[];
  readonly generation: number;
  readonly updatedSeqLocked: true;
  readonly nextBeforeSeq?: bigint;
  readonly deltaReset: boolean;
}

export interface GetChangesAfterCursorParams {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly generation: number;
  readonly afterUpdatedSeq: number | bigint;
}

export type GetChangesAfterCursorResult =
  | {
      readonly status: "ok";
      readonly currentGeneration: number;
      readonly generation: number;
      readonly entries: LedgerTranscriptEntryRecord[];
      readonly deletes: LedgerTranscriptDeleteRecord[];
    }
  | {
      readonly status: "cleared";
      readonly currentGeneration: number;
      readonly newGeneration: number;
    }
  | {
      readonly status: "cursor_too_old";
      readonly currentGeneration: number;
      readonly generation: number;
    };

export interface CompactTranscriptHistoryParams {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly minGeneration?: number;
  readonly minAfterUpdatedSeq?: number | bigint;
  readonly deleteCompactedRows?: boolean;
}

export interface PersistedAgentClientState {
  readonly agentId: string;
  readonly lastViewedAtMs?: bigint;
  readonly unreadCount: number;
  readonly lastActivityAtMs?: bigint;
  readonly lastEntryId?: string;
  readonly lastEntryKind?: string;
  readonly lastMessageId?: string;
  readonly lastMessagePreview?: string;
  readonly notificationsEnabled: boolean;
  readonly notifyOnUpdatesEnabled: boolean;
  readonly hiddenFromSidebar: boolean;
  readonly updatedAtMs: bigint;
  readonly lastEntryPreview?: Record<string, unknown>;
  readonly lastMessageTaskId?: string;
  readonly removedFromSidebar?: boolean;
  readonly unreadThreadCount: number;
  readonly lastEntryPreviewEntryId?: string;
  readonly sharedSectionExpiresAtMs?: bigint;
  readonly threadReply?: Record<string, unknown>;
  readonly notifyOnlyMe: boolean;
}

export interface LatestVisibleMessageSummary {
  readonly entryId: string;
  readonly entryKind: string;
  readonly previewText: string;
  readonly timestampMs: number;
}

export interface UpsertAgentClientStateInput {
  readonly agentId: string;
  readonly markRead?: boolean;
  readonly markUnread?: boolean;
  readonly markFollowedThreadsRead?: boolean;
  readonly dismissSharedSection?: boolean;
  readonly clearMessagePreview?: boolean;
  readonly lastViewedAtMs?: number | bigint;
  readonly unreadCount?: number;
  readonly lastActivityAtMs?: number | bigint;
  readonly lastEntryId?: string;
  readonly lastEntryKind?: string;
  readonly lastMessageId?: string;
  readonly lastMessagePreview?: string;
  readonly notificationsEnabled?: boolean;
  readonly notifyOnUpdatesEnabled?: boolean;
  readonly hiddenFromSidebar?: boolean;
  readonly lastEntryPreview?: Record<string, unknown>;
  readonly lastMessageTaskId?: string;
  readonly removedFromSidebar?: boolean;
  readonly unreadThreadCount?: number;
  readonly lastEntryPreviewEntryId?: string;
  readonly sharedSectionExpiresAtMs?: number | bigint;
  readonly threadReply?: Record<string, unknown>;
  readonly notifyOnlyMe?: boolean;
}

export type TranscriptLedgerMutationEvent =
  | {
      readonly kind: "rows";
      readonly agentId: string;
      readonly sessionId: string;
      readonly rawSessionId?: string;
      readonly generation: number;
      readonly entries: LedgerTranscriptEntryRecord[];
      readonly deletes: LedgerTranscriptDeleteRecord[];
      readonly replay: boolean;
    }
  | {
      readonly kind: "cleared";
      readonly agentId: string;
      readonly sessionId: string;
      readonly rawSessionId?: string;
      readonly newGeneration: number;
    }
  | {
      readonly kind: "cursor_too_old";
      readonly agentId: string;
      readonly sessionId: string;
      readonly rawSessionId?: string;
      readonly generation: number;
    }
  | {
      readonly kind: "client_state";
      readonly userId: number;
      readonly state: PersistedAgentClientState;
    };

export type TranscriptLedgerMutationListener = (event: TranscriptLedgerMutationEvent) => void;

interface TranscriptStreamRow {
  agent_id: string;
  session_id: string;
  current_generation: number;
  last_updated_seq: number;
  last_seq: number;
}

interface ServerTranscriptDbRow {
  agent_id: string;
  session_id: string;
  generation: number;
  seq: number;
  entry_id: string;
  entry_kind: string;
  body: Uint8Array;
  updated_seq: number;
  task_numbers_json: string | null;
  deleted: number;
  created_at_ms: number | null;
  updated_at_ms: number | null;
}

interface CompactionFloorRow {
  agent_id: string;
  session_id: string;
  min_generation: number;
  min_after_updated_seq: number;
}

interface AgentClientStateRow {
  user_id: number;
  agent_id: string;
  state_json: string;
  updated_at_ms: number;
}

interface StoredClientStateJson {
  agentId: string;
  lastViewedAtMs?: string;
  unreadCount: number;
  lastActivityAtMs?: string;
  lastEntryId?: string;
  lastEntryKind?: string;
  lastMessageId?: string;
  lastMessagePreview?: string;
  notificationsEnabled: boolean;
  notifyOnUpdatesEnabled: boolean;
  hiddenFromSidebar: boolean;
  updatedAtMs: string;
  lastEntryPreview?: Record<string, unknown>;
  lastMessageTaskId?: string;
  removedFromSidebar?: boolean;
  unreadThreadCount: number;
  lastEntryPreviewEntryId?: string;
  sharedSectionExpiresAtMs?: string;
  threadReply?: Record<string, unknown>;
  notifyOnlyMe: boolean;
}

function encodeBodyToBytes(body: Uint8Array | string | Record<string, unknown>): Uint8Array {
  if (body instanceof Uint8Array) {
    return new Uint8Array(body);
  }
  if (typeof body === "string") {
    return textEncoder.encode(body);
  }
  return textEncoder.encode(JSON.stringify(body));
}

function serializeTaskNumbers(taskNumbers: readonly number[] | undefined): string | null {
  if (!taskNumbers || taskNumbers.length === 0) {
    return null;
  }
  const clean = taskNumbers.filter((n) => Number.isInteger(n) && n >= 0);
  return clean.length > 0 ? JSON.stringify(clean) : null;
}

function parseTaskNumbers(raw: string | null | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is number => typeof item === "number" && Number.isInteger(item) && item >= 0);
  } catch {
    return [];
  }
}

function extractTaskNumbersFromCommitEntry(entry: Record<string, unknown>): readonly number[] | undefined {
  const maybe = entry.taskNumbers ?? entry.task_numbers;
  if (!Array.isArray(maybe)) return undefined;
  return maybe.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0);
}

function toSafeNonNegativeInt(val: number | bigint | undefined | null): number {
  if (val === undefined || val === null) return 0;
  const num = typeof val === "bigint" ? Number(val) : Math.trunc(val);
  if (!Number.isFinite(num) || num < 0) return 0;
  return num;
}

function resolveDbPath(options: ServerTranscriptLedgerDbOptions | string): string {
  if (typeof options === "string") {
    if (options === ":memory:" || options.endsWith(".db") || options.endsWith(".sqlite")) {
      return options;
    }
    return path.join(options, DEFAULT_TRANSCRIPT_LEDGER_FILENAME);
  }
  if (options.dbPath) {
    return options.dbPath;
  }
  if (options.dataDir) {
    return path.join(options.dataDir, DEFAULT_TRANSCRIPT_LEDGER_FILENAME);
  }
  throw new Error("ServerTranscriptLedgerDb requires either dataDir or dbPath");
}

function deserializeClientStateJson(rawJson: string, fallbackAgentId: string, rowUpdatedAtMs: number): PersistedAgentClientState {
  let parsed: Partial<StoredClientStateJson> = {};
  try {
    const obj: unknown = JSON.parse(rawJson);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      parsed = obj as Partial<StoredClientStateJson>;
    }
  } catch {
    parsed = {};
  }

  const updatedAtMs =
    parsed.updatedAtMs !== undefined ? BigInt(parsed.updatedAtMs) : BigInt(Math.max(1, Math.trunc(rowUpdatedAtMs)));

  return {
    agentId: parsed.agentId || fallbackAgentId,
    ...(parsed.lastViewedAtMs !== undefined ? { lastViewedAtMs: BigInt(parsed.lastViewedAtMs) } : {}),
    unreadCount: typeof parsed.unreadCount === "number" ? Math.max(0, Math.trunc(parsed.unreadCount)) : 0,
    ...(parsed.lastActivityAtMs !== undefined ? { lastActivityAtMs: BigInt(parsed.lastActivityAtMs) } : {}),
    ...(parsed.lastEntryId !== undefined ? { lastEntryId: parsed.lastEntryId } : {}),
    ...(parsed.lastEntryKind !== undefined ? { lastEntryKind: parsed.lastEntryKind } : {}),
    ...(parsed.lastMessageId !== undefined ? { lastMessageId: parsed.lastMessageId } : {}),
    ...(parsed.lastMessagePreview !== undefined ? { lastMessagePreview: parsed.lastMessagePreview } : {}),
    notificationsEnabled: parsed.notificationsEnabled ?? true,
    notifyOnUpdatesEnabled: parsed.notifyOnUpdatesEnabled ?? false,
    hiddenFromSidebar: parsed.hiddenFromSidebar ?? false,
    updatedAtMs,
    ...(parsed.lastEntryPreview !== undefined ? { lastEntryPreview: parsed.lastEntryPreview } : {}),
    ...(parsed.lastMessageTaskId !== undefined ? { lastMessageTaskId: parsed.lastMessageTaskId } : {}),
    ...(parsed.removedFromSidebar !== undefined ? { removedFromSidebar: parsed.removedFromSidebar } : {}),
    unreadThreadCount:
      typeof parsed.unreadThreadCount === "number" ? Math.max(0, Math.trunc(parsed.unreadThreadCount)) : 0,
    ...(parsed.lastEntryPreviewEntryId !== undefined
      ? { lastEntryPreviewEntryId: parsed.lastEntryPreviewEntryId }
      : {}),
    ...(parsed.sharedSectionExpiresAtMs !== undefined
      ? { sharedSectionExpiresAtMs: BigInt(parsed.sharedSectionExpiresAtMs) }
      : {}),
    ...(parsed.threadReply !== undefined ? { threadReply: parsed.threadReply } : {}),
    notifyOnlyMe: parsed.notifyOnlyMe ?? false,
  };
}

function serializeClientStateJson(state: PersistedAgentClientState): string {
  const jsonObj: StoredClientStateJson = {
    agentId: state.agentId,
    ...(state.lastViewedAtMs !== undefined ? { lastViewedAtMs: state.lastViewedAtMs.toString() } : {}),
    unreadCount: state.unreadCount,
    ...(state.lastActivityAtMs !== undefined ? { lastActivityAtMs: state.lastActivityAtMs.toString() } : {}),
    ...(state.lastEntryId !== undefined ? { lastEntryId: state.lastEntryId } : {}),
    ...(state.lastEntryKind !== undefined ? { lastEntryKind: state.lastEntryKind } : {}),
    ...(state.lastMessageId !== undefined ? { lastMessageId: state.lastMessageId } : {}),
    ...(state.lastMessagePreview !== undefined ? { lastMessagePreview: state.lastMessagePreview } : {}),
    notificationsEnabled: state.notificationsEnabled,
    notifyOnUpdatesEnabled: state.notifyOnUpdatesEnabled,
    hiddenFromSidebar: state.hiddenFromSidebar,
    updatedAtMs: state.updatedAtMs.toString(),
    ...(state.lastEntryPreview !== undefined ? { lastEntryPreview: state.lastEntryPreview } : {}),
    ...(state.lastMessageTaskId !== undefined ? { lastMessageTaskId: state.lastMessageTaskId } : {}),
    ...(state.removedFromSidebar !== undefined ? { removedFromSidebar: state.removedFromSidebar } : {}),
    unreadThreadCount: state.unreadThreadCount,
    ...(state.lastEntryPreviewEntryId !== undefined
      ? { lastEntryPreviewEntryId: state.lastEntryPreviewEntryId }
      : {}),
    ...(state.sharedSectionExpiresAtMs !== undefined
      ? { sharedSectionExpiresAtMs: state.sharedSectionExpiresAtMs.toString() }
      : {}),
    ...(state.threadReply !== undefined ? { threadReply: state.threadReply } : {}),
    notifyOnlyMe: state.notifyOnlyMe,
  };
  return JSON.stringify(jsonObj);
}

/**
 * Authoritative `node:sqlite` server-side transcript ledger (`transcript-ledger.db`).
 *
 * Responsibilities:
 * - Normalizes `session_id` (`undefined | null | "" | "default" -> ""`) in storage.
 * - Re-inlines `> 1 MiB` `TranscriptEntryPublisher` blobs (`putBlob` -> `stagedBlobs` -> `server_transcript_rows.body`)
 *   so `blob_hash` is never exposed on `WatchGrokBotTranscripts` or `ListGrokBotTranscriptEntries`.
 * - Enforces strictly monotonic per-`(agent_id, session_id, generation)` `updated_seq` across both live token streaming
 *   (`upsertLiveStreamingEntry`) and asynchronous `TranscriptEntryPublisher` commits (`rejections: []`).
 * - Executes `StartFresh` (`generation + 1`), `RollBack` (latest user message & trailing entries),
 *   newest-first `seq DESC` pagination with `updatedSeqLocked: true`, and delta catch-up queries.
 */
export class ServerTranscriptLedgerDb {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly stagedBlobs = new Map<string, Uint8Array>();
  private readonly listeners = new Set<TranscriptLedgerMutationListener>();
  private open = true;

  constructor(options: ServerTranscriptLedgerDbOptions | string) {
    this.dbPath = resolveDbPath(options);
    this.now = typeof options === "object" && options.now ? options.now : () => Date.now();

    if (this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  get isOpen(): boolean {
    return this.open;
  }

  getStagedBlobCount(): number {
    return this.stagedBlobs.size;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.stagedBlobs.clear();
    this.listeners.clear();
    this.db.close();
  }

  onMutation(listener: TranscriptLedgerMutationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitMutation(event: TranscriptLedgerMutationEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS transcript_streams (
        agent_id TEXT,
        session_id TEXT,
        current_generation INTEGER NOT NULL DEFAULT 1,
        last_updated_seq INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, session_id)
      );

      CREATE TABLE IF NOT EXISTS server_transcript_rows (
        agent_id TEXT,
        session_id TEXT,
        generation INTEGER,
        seq INTEGER,
        entry_id TEXT NOT NULL,
        entry_kind TEXT NOT NULL,
        body BLOB NOT NULL,
        updated_seq INTEGER NOT NULL,
        task_numbers_json TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        PRIMARY KEY (agent_id, session_id, generation, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_server_transcript_rows_updated_seq
        ON server_transcript_rows (agent_id, session_id, generation, updated_seq);

      CREATE INDEX IF NOT EXISTS idx_server_transcript_rows_entry_id
        ON server_transcript_rows (agent_id, session_id, generation, entry_id);

      CREATE TABLE IF NOT EXISTS agent_client_states (
        user_id INTEGER,
        agent_id TEXT,
        state_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (user_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS transcript_compaction_floors (
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        min_generation INTEGER NOT NULL DEFAULT 1,
        min_after_updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, session_id)
      );
    `);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback secondary errors
      }
      throw err;
    }
  }

  private ensureStreamRow(agentId: string, canonicalSessionId: string): TranscriptStreamRow {
    const existing = this.db
      .prepare(
        `SELECT agent_id, session_id, current_generation, last_updated_seq, last_seq
         FROM transcript_streams
         WHERE agent_id = ? AND session_id = ?`,
      )
      .get(agentId, canonicalSessionId) as unknown as TranscriptStreamRow | undefined;

    if (existing) {
      return existing;
    }

    const fresh: TranscriptStreamRow = {
      agent_id: agentId,
      session_id: canonicalSessionId,
      current_generation: 1,
      last_updated_seq: 0,
      last_seq: 0,
    };

    this.db
      .prepare(
        `INSERT INTO transcript_streams (agent_id, session_id, current_generation, last_updated_seq, last_seq)
         VALUES (?, ?, 1, 0, 0)`,
      )
      .run(agentId, canonicalSessionId);

    return fresh;
  }

  getStreamState(
    agentId: string,
    sessionId?: string | null,
  ): {
    readonly agentId: string;
    readonly sessionId: string;
    readonly currentGeneration: number;
    readonly lastUpdatedSeq: bigint;
    readonly lastSeq: bigint;
  } {
    const canonicalSessionId = normalizeGrokBotSessionId(sessionId);
    const row = this.db
      .prepare(
        `SELECT agent_id, session_id, current_generation, last_updated_seq, last_seq
         FROM transcript_streams
         WHERE agent_id = ? AND session_id = ?`,
      )
      .get(agentId, canonicalSessionId) as unknown as TranscriptStreamRow | undefined;

    return {
      agentId,
      sessionId: canonicalSessionId,
      currentGeneration: row?.current_generation ?? 1,
      lastUpdatedSeq: BigInt(row?.last_updated_seq ?? 0),
      lastSeq: BigInt(row?.last_seq ?? 0),
    };
  }

  getCurrentGeneration(agentId: string, sessionId?: string | null): number {
    return this.getStreamState(agentId, sessionId).currentGeneration;
  }

  /**
   * Stages a `> 1 MiB` blob emitted by `TranscriptEntryPublisher.deps.putBlob(blobHash, bytes)`
   * prior to `commit(batch)` so `commitFromPublisher` can re-inline the full bytes into SQLite.
   */
  async stagePublisherBlob(blobHash: string, bytes: Uint8Array): Promise<void> {
    if (!blobHash) {
      throw new Error("stagePublisherBlob requires a non-empty blobHash");
    }
    this.stagedBlobs.set(blobHash, new Uint8Array(bytes));
  }

  /**
   * Returns a `{ putBlob, commit }` sink implementing `TranscriptEntryPublisherDeps`.
   */
  createPublisherSink(
    onCommitted?: (result: PublisherCommitResult, batch: PublisherCommitBatch) => void | Promise<void>,
  ): TranscriptEntryPublisherDeps {
    return {
      putBlob: async (blobHash: string, bytes: Uint8Array): Promise<void> => {
        await this.stagePublisherBlob(blobHash, bytes);
      },
      commit: async (batch: PublisherCommitBatch) => {
        const result = this.commitFromPublisher(batch);
        if (onCommitted) {
          await onCommitted(result, batch);
        }
        return {
          committedCount: result.committedCount,
          deletedCount: result.deletedCount,
          rejections: result.rejections,
        };
      },
    };
  }

  /**
   * Commits a `TranscriptEntryPublisher` batch:
   * 1. Re-inlines `entry.blobHash` payloads from `stagedBlobs` into `server_transcript_rows.body` (`NOT NULL`).
   * 2. Assigns strictly monotonic `updated_seq = Math.max(incoming, stream.last_updated_seq + 1)`.
   * 3. Reuses existing `seq` when `entry_id` was already created by `upsertLiveStreamingEntry`.
   * 4. Never rejects (`rejections: []`).
   */
  commitFromPublisher(batch: PublisherCommitBatch): PublisherCommitResult {
    const canonicalSessionId = normalizeGrokBotSessionId(batch.sessionId);
    const nowMs = this.now();
    const consumedBlobHashes = new Set<string>();
    let generationClearedTo: number | undefined;

    const txResult = this.runInTransaction(() => {
      const stream = this.ensureStreamRow(batch.agentId, canonicalSessionId);

      // Ignore stale background publisher commits belonging to an already-cleared generation
      if (batch.generation > 0 && batch.generation < stream.current_generation) {
        return {
          committedCount: 0,
          deletedCount: 0,
          rejections: [] as never[],
          generation: stream.current_generation,
          entries: [] as LedgerTranscriptEntryRecord[],
          deletes: [] as LedgerTranscriptDeleteRecord[],
        };
      }

      let targetGeneration = stream.current_generation;
      let lastUpdatedSeq = stream.last_updated_seq;
      let lastSeq = stream.last_seq;

      if (batch.generation > stream.current_generation) {
        targetGeneration = batch.generation;
        lastUpdatedSeq = 0;
        lastSeq = 0;
        generationClearedTo = targetGeneration;
      }

      const committedEntries: LedgerTranscriptEntryRecord[] = [];
      const committedDeletes: LedgerTranscriptDeleteRecord[] = [];
      let committedCount = 0;
      let deletedCount = 0;

      const selectByEntryIdStmt = this.db.prepare(
        `SELECT seq, entry_id, body, task_numbers_json, created_at_ms
         FROM server_transcript_rows
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND entry_id = ?
         ORDER BY seq ASC
         LIMIT 1`,
      );
      const selectBySeqStmt = this.db.prepare(
        `SELECT seq, entry_id, body, task_numbers_json, created_at_ms
         FROM server_transcript_rows
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
      );
      const insertRowStmt = this.db.prepare(
        `INSERT INTO server_transcript_rows (
           agent_id, session_id, generation, seq, entry_id, entry_kind,
           body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateRowStmt = this.db.prepare(
        `UPDATE server_transcript_rows
         SET entry_id = ?,
             entry_kind = ?,
             body = ?,
             updated_seq = ?,
             task_numbers_json = COALESCE(?, task_numbers_json),
             deleted = 0,
             updated_at_ms = ?
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
      );
      const markDeletedStmt = this.db.prepare(
        `UPDATE server_transcript_rows
         SET deleted = 1,
             updated_seq = ?,
             updated_at_ms = ?
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
      );

      for (const entry of batch.entries ?? []) {
        const existingByEntryId = selectByEntryIdStmt.get(
          batch.agentId,
          canonicalSessionId,
          targetGeneration,
          entry.entryId,
        ) as unknown as Pick<ServerTranscriptDbRow, "seq" | "entry_id" | "body" | "task_numbers_json" | "created_at_ms"> | undefined;

        let bodyBytes: Uint8Array;
        if ((!entry.body || entry.body.byteLength === 0) && entry.blobHash) {
          const staged = this.stagedBlobs.get(entry.blobHash);
          if (staged) {
            bodyBytes = new Uint8Array(staged);
            consumedBlobHashes.add(entry.blobHash);
          } else if (existingByEntryId?.body && existingByEntryId.body.byteLength > 0) {
            bodyBytes = new Uint8Array(existingByEntryId.body);
          } else {
            throw new Error(
              `Missing staged publisher blob ${entry.blobHash} for agent=${batch.agentId} entry=${entry.entryId}`,
            );
          }
        } else {
          bodyBytes = entry.body instanceof Uint8Array ? new Uint8Array(entry.body) : new Uint8Array(0);
        }

        const incomingUpdatedSeq = toSafeNonNegativeInt(entry.updatedSeq);
        const nextUpdatedSeq = Math.max(incomingUpdatedSeq, lastUpdatedSeq + 1);
        lastUpdatedSeq = nextUpdatedSeq;

        const taskNums = extractTaskNumbersFromCommitEntry(entry as unknown as Record<string, unknown>);
        const taskNumsJson = serializeTaskNumbers(taskNums);

        let effectiveSeq: number;
        if (existingByEntryId) {
          effectiveSeq = existingByEntryId.seq;
          updateRowStmt.run(
            entry.entryId,
            entry.entryKind,
            bodyBytes,
            nextUpdatedSeq,
            taskNumsJson,
            nowMs,
            batch.agentId,
            canonicalSessionId,
            targetGeneration,
            effectiveSeq,
          );
        } else {
          const requestedSeq = toSafeNonNegativeInt(entry.seq);
          const existingAtSeq =
            requestedSeq > 0
              ? (selectBySeqStmt.get(batch.agentId, canonicalSessionId, targetGeneration, requestedSeq) as unknown as
                  | Pick<ServerTranscriptDbRow, "seq" | "entry_id">
                  | undefined)
              : undefined;

          if (requestedSeq > 0 && !existingAtSeq) {
            effectiveSeq = requestedSeq;
          } else if (requestedSeq > 0 && existingAtSeq && existingAtSeq.entry_id === entry.entryId) {
            effectiveSeq = requestedSeq;
          } else {
            effectiveSeq = Math.max(lastSeq + 1, requestedSeq + 1);
          }

          if (existingAtSeq && existingAtSeq.seq === effectiveSeq) {
            updateRowStmt.run(
              entry.entryId,
              entry.entryKind,
              bodyBytes,
              nextUpdatedSeq,
              taskNumsJson,
              nowMs,
              batch.agentId,
              canonicalSessionId,
              targetGeneration,
              effectiveSeq,
            );
          } else {
            insertRowStmt.run(
              batch.agentId,
              canonicalSessionId,
              targetGeneration,
              effectiveSeq,
              entry.entryId,
              entry.entryKind,
              bodyBytes,
              nextUpdatedSeq,
              taskNumsJson,
              0,
              nowMs,
              nowMs,
            );
          }
        }

        if (effectiveSeq > lastSeq) {
          lastSeq = effectiveSeq;
        }

        const effectiveTaskNumbers =
          taskNums !== undefined
            ? [...taskNums]
            : parseTaskNumbers(existingByEntryId?.task_numbers_json ?? null);

        committedEntries.push({
          agentId: batch.agentId,
          sessionId: canonicalSessionId,
          generation: targetGeneration,
          seq: BigInt(effectiveSeq),
          updatedSeq: BigInt(nextUpdatedSeq),
          entryId: entry.entryId,
          entryKind: entry.entryKind,
          body: bodyBytes,
          bodyOmitted: false,
          taskNumbers: effectiveTaskNumbers,
        });
        committedCount += 1;
      }

      for (const del of batch.deletes ?? []) {
        const requestedDelSeq = toSafeNonNegativeInt(del.seq);
        const existingByDelId = del.entryId
          ? (selectByEntryIdStmt.get(batch.agentId, canonicalSessionId, targetGeneration, del.entryId) as unknown as
              | Pick<ServerTranscriptDbRow, "seq" | "entry_id">
              | undefined)
          : undefined;
        const existingRow =
          existingByDelId ??
          (selectBySeqStmt.get(batch.agentId, canonicalSessionId, targetGeneration, requestedDelSeq) as unknown as
            | Pick<ServerTranscriptDbRow, "seq" | "entry_id">
            | undefined);

        // `GENERATION_MARKER_SEQ === 0` without entryId is TranscriptEntryPublisher's internal clear marker
        if (requestedDelSeq === 0 && !del.entryId && !existingRow) {
          deletedCount += 1;
          continue;
        }

        const incomingDelUpdated = toSafeNonNegativeInt(del.updatedSeq);
        const nextUpdatedSeq = Math.max(incomingDelUpdated, lastUpdatedSeq + 1);
        lastUpdatedSeq = nextUpdatedSeq;

        if (existingRow) {
          markDeletedStmt.run(
            nextUpdatedSeq,
            nowMs,
            batch.agentId,
            canonicalSessionId,
            targetGeneration,
            existingRow.seq,
          );
          const resolvedEntryId = existingRow.entry_id || del.entryId;
          committedDeletes.push({
            seq: BigInt(existingRow.seq),
            updatedSeq: BigInt(nextUpdatedSeq),
            ...(resolvedEntryId ? { entryId: resolvedEntryId } : {}),
          });
        } else {
          const tombstoneSeq = requestedDelSeq > 0 ? requestedDelSeq : lastSeq + 1;
          insertRowStmt.run(
            batch.agentId,
            canonicalSessionId,
            targetGeneration,
            tombstoneSeq,
            del.entryId ?? "",
            "deleted",
            new Uint8Array(0),
            nextUpdatedSeq,
            null,
            1,
            nowMs,
            nowMs,
          );
          if (tombstoneSeq > lastSeq) {
            lastSeq = tombstoneSeq;
          }
          committedDeletes.push({
            seq: BigInt(tombstoneSeq),
            updatedSeq: BigInt(nextUpdatedSeq),
            ...(del.entryId ? { entryId: del.entryId } : {}),
          });
        }
        deletedCount += 1;
      }

      this.db
        .prepare(
          `UPDATE transcript_streams
           SET current_generation = ?, last_updated_seq = ?, last_seq = ?
           WHERE agent_id = ? AND session_id = ?`,
        )
        .run(targetGeneration, lastUpdatedSeq, lastSeq, batch.agentId, canonicalSessionId);

      return {
        committedCount,
        deletedCount,
        rejections: [] as never[],
        generation: targetGeneration,
        entries: committedEntries,
        deletes: committedDeletes,
      };
    });

    for (const hash of consumedBlobHashes) {
      this.stagedBlobs.delete(hash);
    }

    if (generationClearedTo !== undefined) {
      this.emitMutation({
        kind: "cleared",
        agentId: batch.agentId,
        sessionId: canonicalSessionId,
        ...(batch.sessionId !== undefined ? { rawSessionId: batch.sessionId } : {}),
        newGeneration: generationClearedTo,
      });
    }

    if (txResult.entries.length > 0 || txResult.deletes.length > 0) {
      this.emitMutation({
        kind: "rows",
        agentId: batch.agentId,
        sessionId: canonicalSessionId,
        ...(batch.sessionId !== undefined ? { rawSessionId: batch.sessionId } : {}),
        generation: txResult.generation,
        entries: txResult.entries,
        deletes: txResult.deletes,
        replay: false,
      });
    }

    return txResult;
  }

  /**
   * Appends a new transcript entry (e.g. user echo with `clientNonce`) or updates an existing entry
   * in-place by `entryId` with a fixed `seq` and strictly monotonic `updated_seq`.
   */
  appendOrUpdateEntry(input: AppendOrUpdateTranscriptEntryInput): LedgerTranscriptEntryRecord {
    const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
    const bodyBytes = encodeBodyToBytes(input.body);
    const taskNumsJson = serializeTaskNumbers(input.taskNumbers);
    const nowMs = this.now();

    const record = this.runInTransaction(() => {
      const stream = this.ensureStreamRow(input.agentId, canonicalSessionId);
      const targetGeneration =
        input.generation !== undefined && input.generation > 0 ? input.generation : stream.current_generation;

      let lastUpdatedSeq = stream.last_updated_seq;
      let lastSeq = stream.last_seq;

      if (targetGeneration > stream.current_generation) {
        lastUpdatedSeq = 0;
        lastSeq = 0;
      }

      const existingByEntryId = this.db
        .prepare(
          `SELECT seq, task_numbers_json
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND entry_id = ?
           ORDER BY seq ASC
           LIMIT 1`,
        )
        .get(input.agentId, canonicalSessionId, targetGeneration, input.entryId) as unknown as
        | Pick<ServerTranscriptDbRow, "seq" | "task_numbers_json">
        | undefined;

      const incomingUpdatedSeq = toSafeNonNegativeInt(input.incomingUpdatedSeq);
      const nextUpdatedSeq = Math.max(incomingUpdatedSeq, lastUpdatedSeq + 1);
      lastUpdatedSeq = nextUpdatedSeq;

      let effectiveSeq: number;
      if (existingByEntryId) {
        effectiveSeq = existingByEntryId.seq;
        this.db
          .prepare(
            `UPDATE server_transcript_rows
             SET entry_kind = ?,
                 body = ?,
                 updated_seq = ?,
                 task_numbers_json = COALESCE(?, task_numbers_json),
                 deleted = 0,
                 updated_at_ms = ?
             WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
          )
          .run(
            input.entryKind,
            bodyBytes,
            nextUpdatedSeq,
            taskNumsJson,
            nowMs,
            input.agentId,
            canonicalSessionId,
            targetGeneration,
            effectiveSeq,
          );
      } else {
        const requestedSeq = toSafeNonNegativeInt(input.seq);
        const existingAtSeq =
          requestedSeq > 0
            ? (this.db
                .prepare(
                  `SELECT seq, entry_id
                   FROM server_transcript_rows
                   WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
                )
                .get(input.agentId, canonicalSessionId, targetGeneration, requestedSeq) as unknown as
                | Pick<ServerTranscriptDbRow, "seq" | "entry_id">
                | undefined)
            : undefined;

        if (requestedSeq > 0 && !existingAtSeq) {
          effectiveSeq = requestedSeq;
        } else if (requestedSeq > 0 && existingAtSeq && existingAtSeq.entry_id === input.entryId) {
          effectiveSeq = requestedSeq;
          this.db
            .prepare(
              `UPDATE server_transcript_rows
               SET entry_kind = ?,
                   body = ?,
                   updated_seq = ?,
                   task_numbers_json = COALESCE(?, task_numbers_json),
                   deleted = 0,
                   updated_at_ms = ?
               WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
            )
            .run(
              input.entryKind,
              bodyBytes,
              nextUpdatedSeq,
              taskNumsJson,
              nowMs,
              input.agentId,
              canonicalSessionId,
              targetGeneration,
              effectiveSeq,
            );
        } else {
          effectiveSeq = Math.max(lastSeq + 1, requestedSeq > 0 ? requestedSeq + 1 : 1);
        }

        if (!existingAtSeq || existingAtSeq.seq !== effectiveSeq) {
          this.db
            .prepare(
              `INSERT INTO server_transcript_rows (
                 agent_id, session_id, generation, seq, entry_id, entry_kind,
                 body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
            )
            .run(
              input.agentId,
              canonicalSessionId,
              targetGeneration,
              effectiveSeq,
              input.entryId,
              input.entryKind,
              bodyBytes,
              nextUpdatedSeq,
              taskNumsJson,
              nowMs,
              nowMs,
            );
        }
      }

      if (effectiveSeq > lastSeq) {
        lastSeq = effectiveSeq;
      }

      if (targetGeneration >= stream.current_generation) {
        this.db
          .prepare(
            `UPDATE transcript_streams
             SET current_generation = ?, last_updated_seq = ?, last_seq = ?
             WHERE agent_id = ? AND session_id = ?`,
          )
          .run(targetGeneration, lastUpdatedSeq, lastSeq, input.agentId, canonicalSessionId);
      }

      const effectiveTaskNumbers =
        input.taskNumbers !== undefined
          ? [...input.taskNumbers]
          : parseTaskNumbers(existingByEntryId?.task_numbers_json ?? null);

      return {
        agentId: input.agentId,
        sessionId: canonicalSessionId,
        generation: targetGeneration,
        seq: BigInt(effectiveSeq),
        updatedSeq: BigInt(nextUpdatedSeq),
        entryId: input.entryId,
        entryKind: input.entryKind,
        body: bodyBytes,
        bodyOmitted: false as const,
        taskNumbers: effectiveTaskNumbers,
      };
    });

    this.emitMutation({
      kind: "rows",
      agentId: record.agentId,
      sessionId: record.sessionId,
      ...(typeof input.sessionId === "string" ? { rawSessionId: input.sessionId } : {}),
      generation: record.generation,
      entries: [record],
      deletes: [],
      replay: Boolean(input.replay),
    });

    return record;
  }

  /**
   * Fast-path live streaming token/tool delta update (`updated_seq = stream.last_updated_seq + 1`,
   * keeping `seq` and `entryId` constant).
   */
  upsertLiveStreamingEntry(
    agentId: string,
    sessionId: string | undefined | null,
    generation: number | undefined,
    seq: number | bigint | undefined,
    entryId: string,
    entryKind: string,
    bodyBytes: Uint8Array | string | Record<string, unknown>,
    taskNumbers?: readonly number[],
  ): bigint;
  upsertLiveStreamingEntry(input: AppendOrUpdateTranscriptEntryInput): LedgerTranscriptEntryRecord;
  upsertLiveStreamingEntry(
    agentIdOrInput: string | AppendOrUpdateTranscriptEntryInput,
    sessionId?: string | null,
    generation?: number,
    seq?: number | bigint,
    entryId?: string,
    entryKind?: string,
    bodyBytes?: Uint8Array | string | Record<string, unknown>,
    taskNumbers?: readonly number[],
  ): bigint | LedgerTranscriptEntryRecord {
    if (typeof agentIdOrInput === "object") {
      return this.appendOrUpdateEntry(agentIdOrInput);
    }
    const record = this.appendOrUpdateEntry({
      agentId: agentIdOrInput,
      sessionId,
      ...(generation !== undefined ? { generation } : {}),
      ...(seq !== undefined ? { seq } : {}),
      entryId: entryId!,
      entryKind: entryKind!,
      body: bodyBytes ?? new Uint8Array(0),
      ...(taskNumbers !== undefined ? { taskNumbers } : {}),
    });
    return record.updatedSeq;
  }

  /**
   * `StartFreshGrokBotConversation`: increments `(agentId, canonicalSessionId)` `current_generation`
   * by `1`, resets `last_updated_seq = 0` and `last_seq = 0`, and emits a `cleared` event.
   */
  startFreshGeneration(agentId: string, sessionId?: string | null): StartFreshGenerationResult {
    const canonicalSessionId = normalizeGrokBotSessionId(sessionId);

    const newGeneration = this.runInTransaction(() => {
      const stream = this.ensureStreamRow(agentId, canonicalSessionId);
      const nextGen = stream.current_generation + 1;
      this.db
        .prepare(
          `UPDATE transcript_streams
           SET current_generation = ?, last_updated_seq = 0, last_seq = 0
           WHERE agent_id = ? AND session_id = ?`,
        )
        .run(nextGen, agentId, canonicalSessionId);
      return nextGen;
    });

    this.emitMutation({
      kind: "cleared",
      agentId,
      sessionId: canonicalSessionId,
      ...(typeof sessionId === "string" ? { rawSessionId: sessionId } : {}),
      newGeneration,
    });

    return {
      agentId,
      sessionId: canonicalSessionId,
      ...(typeof sessionId === "string" ? { requestedSessionId: sessionId } : {}),
      newGeneration,
    };
  }

  /**
   * `RollBackGrokBotConversation`: locates the latest non-deleted user message
   * (`entry_kind === "message"` and JSON `body.role === "user"`) in the current generation,
   * marks `seq >= targetSeq` (`deleted = 0`) as `deleted = 1` in ascending `seq` order,
   * assigns a strictly increasing authoritative `updated_seq` to each delete, and emits `deletes`.
   */
  rollBackLastTurn(
    agentId: string,
    sessionId?: string | null,
    explicitDeletedEntryIds?: readonly string[],
  ): RollBackLastTurnResult {
    const canonicalSessionId = normalizeGrokBotSessionId(sessionId);
    const nowMs = this.now();

    const result = this.runInTransaction((): RollBackLastTurnResult => {
      const stream = this.ensureStreamRow(agentId, canonicalSessionId);
      const generation = stream.current_generation;

      let targetSeq: number | undefined;
      if (explicitDeletedEntryIds !== undefined) {
        if (explicitDeletedEntryIds.length === 0) {
          return {
            agentId,
            sessionId: canonicalSessionId,
            generation,
            deletedEntries: [],
          };
        }
        const selectSeqById = this.db.prepare(
          `SELECT MIN(seq) AS min_seq
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND entry_id = ?`,
        );
        for (const entryId of explicitDeletedEntryIds) {
          if (!entryId) continue;
          const row = selectSeqById.get(
            agentId,
            canonicalSessionId,
            generation,
            entryId,
          ) as { min_seq?: number | null } | undefined;
          if (typeof row?.min_seq === "number" && Number.isFinite(row.min_seq)) {
            targetSeq = targetSeq === undefined ? row.min_seq : Math.min(targetSeq, row.min_seq);
          }
        }
      } else {
        const candidateUserRows = this.db
          .prepare(
            `SELECT seq, entry_id, body
             FROM server_transcript_rows
             WHERE agent_id = ? AND session_id = ? AND generation = ? AND entry_kind = 'message' AND deleted = 0
             ORDER BY seq DESC`,
          )
          .all(agentId, canonicalSessionId, generation) as unknown as Array<
          Pick<ServerTranscriptDbRow, "seq" | "entry_id" | "body">
        >;

        for (const row of candidateUserRows) {
          try {
            const parsed: unknown = JSON.parse(textDecoder.decode(row.body));
            if (parsed && typeof parsed === "object" && (parsed as { role?: unknown }).role === "user") {
              targetSeq = row.seq;
              break;
            }
          } catch {
            // Skip malformed JSON bodies
          }
        }
      }

      if (targetSeq === undefined) {
        return {
          agentId,
          sessionId: canonicalSessionId,
          generation,
          deletedEntries: [],
        };
      }

      const rowsToDelete = this.db
        .prepare(
          `SELECT seq, entry_id
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq >= ? AND deleted = 0
           ORDER BY seq ASC`,
        )
        .all(agentId, canonicalSessionId, generation, targetSeq) as unknown as Array<
        Pick<ServerTranscriptDbRow, "seq" | "entry_id">
      >;

      let lastUpdatedSeq = stream.last_updated_seq;
      const deletedEntries: RollBackDeletedEntry[] = [];
      const markDelStmt = this.db.prepare(
        `UPDATE server_transcript_rows
         SET deleted = 1, updated_seq = ?, updated_at_ms = ?
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND seq = ?`,
      );

      for (const row of rowsToDelete) {
        lastUpdatedSeq += 1;
        markDelStmt.run(lastUpdatedSeq, nowMs, agentId, canonicalSessionId, generation, row.seq);
        deletedEntries.push({
          seq: BigInt(row.seq),
          updatedSeq: BigInt(lastUpdatedSeq),
          entryId: row.entry_id,
        });
      }

      this.db
        .prepare(
          `UPDATE transcript_streams
           SET last_updated_seq = ?
           WHERE agent_id = ? AND session_id = ?`,
        )
        .run(lastUpdatedSeq, agentId, canonicalSessionId);

      return {
        agentId,
        sessionId: canonicalSessionId,
        generation,
        targetUserSeq: BigInt(targetSeq),
        deletedEntries,
      };
    });

    if (result.deletedEntries.length > 0) {
      this.emitMutation({
        kind: "rows",
        agentId,
        sessionId: canonicalSessionId,
        ...(typeof sessionId === "string" ? { rawSessionId: sessionId } : {}),
        generation: result.generation,
        entries: [],
        deletes: result.deletedEntries,
        replay: false,
      });
    }

    return result;
  }

  /**
   * `ListGrokBotTranscriptEntries` pagination query:
   * - Filters `deleted = 0` (and `seq < beforeSeq` when `beforeSeq > 0`).
   * - Orders **`ORDER BY seq DESC LIMIT limit`** (newest-first, matching `1.17.0` client `Cx`).
   * - Returns full inline `body` (`bodyOmitted: false`, `blobHash: undefined`),
   *   `updatedSeqLocked: true`, current `generation`, and `nextBeforeSeq` when older entries exist.
   */
  listTranscriptEntries(params: ListTranscriptEntriesParams): ListTranscriptEntriesResult {
    const canonicalSessionId = normalizeGrokBotSessionId(params.sessionId);
    const currentGeneration = this.getCurrentGeneration(params.agentId, canonicalSessionId);
    const requestedGeneration =
      params.generation !== undefined && params.generation > 0 ? Math.trunc(params.generation) : undefined;
    const deltaReset = requestedGeneration !== undefined && requestedGeneration !== currentGeneration;
    const targetGeneration = currentGeneration;

    const rawLimit = params.limit !== undefined && params.limit > 0 ? Math.trunc(params.limit) : DEFAULT_LIST_TRANSCRIPT_LIMIT;
    const effectiveLimit = Math.min(Math.max(1, rawLimit), MAX_LIST_TRANSCRIPT_LIMIT);
    const beforeSeq = toSafeNonNegativeInt(params.beforeSeq);
    const afterUpdatedSeq = !deltaReset ? toSafeNonNegativeInt(params.afterUpdatedSeq) : 0;

    let rows: ServerTranscriptDbRow[];
    if (beforeSeq > 0 && afterUpdatedSeq > 0) {
      rows = this.db
        .prepare(
          `SELECT agent_id, session_id, generation, seq, entry_id, entry_kind, body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0 AND seq < ? AND updated_seq > ?
           ORDER BY seq DESC
           LIMIT ?`,
        )
        .all(
          params.agentId,
          canonicalSessionId,
          targetGeneration,
          beforeSeq,
          afterUpdatedSeq,
          effectiveLimit + 1,
        ) as unknown as ServerTranscriptDbRow[];
    } else if (beforeSeq > 0) {
      rows = this.db
        .prepare(
          `SELECT agent_id, session_id, generation, seq, entry_id, entry_kind, body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0 AND seq < ?
           ORDER BY seq DESC
           LIMIT ?`,
        )
        .all(
          params.agentId,
          canonicalSessionId,
          targetGeneration,
          beforeSeq,
          effectiveLimit + 1,
        ) as unknown as ServerTranscriptDbRow[];
    } else if (afterUpdatedSeq > 0) {
      rows = this.db
        .prepare(
          `SELECT agent_id, session_id, generation, seq, entry_id, entry_kind, body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0 AND updated_seq > ?
           ORDER BY seq DESC
           LIMIT ?`,
        )
        .all(
          params.agentId,
          canonicalSessionId,
          targetGeneration,
          afterUpdatedSeq,
          effectiveLimit + 1,
        ) as unknown as ServerTranscriptDbRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT agent_id, session_id, generation, seq, entry_id, entry_kind, body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0
           ORDER BY seq DESC
           LIMIT ?`,
        )
        .all(
          params.agentId,
          canonicalSessionId,
          targetGeneration,
          effectiveLimit + 1,
        ) as unknown as ServerTranscriptDbRow[];
    }

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;

    const entries = pageRows.map((row) => ({
      seq: BigInt(row.seq),
      entryKind: row.entry_kind,
      body: new Uint8Array(row.body),
      updatedSeq: BigInt(row.updated_seq),
      entryId: row.entry_id,
      bodyOmitted: false as const,
      taskNumbers: parseTaskNumbers(row.task_numbers_json),
    }));

    let deletes: LedgerTranscriptDeleteRecord[] = [];
    if (afterUpdatedSeq > 0) {
      const delRows = this.db
        .prepare(
          `SELECT seq, entry_id, updated_seq
           FROM server_transcript_rows
           WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 1 AND updated_seq > ?
           ORDER BY updated_seq ASC, seq ASC`,
        )
        .all(params.agentId, canonicalSessionId, targetGeneration, afterUpdatedSeq) as unknown as Array<
        Pick<ServerTranscriptDbRow, "seq" | "entry_id" | "updated_seq">
      >;
      deletes = delRows.map((d) => ({
        seq: BigInt(d.seq),
        updatedSeq: BigInt(d.updated_seq),
        ...(d.entry_id ? { entryId: d.entry_id } : {}),
      }));
    }

    const minSeqInPage = entries.length > 0 ? entries[entries.length - 1]!.seq : undefined;

    return {
      entries,
      deletes,
      generation: targetGeneration,
      updatedSeqLocked: true,
      ...(hasMore && minSeqInPage !== undefined ? { nextBeforeSeq: minSeqInPage } : {}),
      deltaReset,
    };
  }

  /**
   * Advances the retention compaction floor for `(agentId, sessionId)` so cursors older than
   * `minGeneration` or `minAfterUpdatedSeq` receive `status: "cursor_too_old"`.
   */
  compactHistory(params: CompactTranscriptHistoryParams): void {
    const canonicalSessionId = normalizeGrokBotSessionId(params.sessionId);
    const currentGen = this.getCurrentGeneration(params.agentId, canonicalSessionId);
    const minGen = params.minGeneration !== undefined ? Math.max(1, Math.trunc(params.minGeneration)) : currentGen;
    const minAfterUpdatedSeq = toSafeNonNegativeInt(params.minAfterUpdatedSeq);

    this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT agent_id, session_id, min_generation, min_after_updated_seq
           FROM transcript_compaction_floors
           WHERE agent_id = ? AND session_id = ?`,
        )
        .get(params.agentId, canonicalSessionId) as unknown as CompactionFloorRow | undefined;

      const nextMinGen = Math.max(existing?.min_generation ?? 1, minGen);
      const nextMinSeq =
        nextMinGen > (existing?.min_generation ?? 1)
          ? minAfterUpdatedSeq
          : Math.max(existing?.min_after_updated_seq ?? 0, minAfterUpdatedSeq);

      this.db
        .prepare(
          `INSERT INTO transcript_compaction_floors (agent_id, session_id, min_generation, min_after_updated_seq)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (agent_id, session_id) DO UPDATE SET
             min_generation = excluded.min_generation,
             min_after_updated_seq = excluded.min_after_updated_seq`,
        )
        .run(params.agentId, canonicalSessionId, nextMinGen, nextMinSeq);

      if (params.deleteCompactedRows !== false) {
        this.db
          .prepare(
            `DELETE FROM server_transcript_rows
             WHERE agent_id = ? AND session_id = ? AND (
               generation < ? OR (generation = ? AND deleted = 1 AND updated_seq <= ?)
             )`,
          )
          .run(params.agentId, canonicalSessionId, nextMinGen, nextMinGen, nextMinSeq);
      }
    });
  }

  /**
   * Incremental cursor catch-up query for `WatchGrokBotTranscripts`:
   * - If `generation > 0 && generation < currentGeneration`: returns `"cleared"` (or `"cursor_too_old"`
   *   if history prior to `min_generation` was compacted).
   * - If `afterUpdatedSeq < compactionFloor.min_after_updated_seq` (or `generation > currentGeneration`):
   *   returns `"cursor_too_old"`.
   * - Otherwise returns active `entries` (`deleted = 0`) and `deletes` (`deleted = 1`)
   *   with `updated_seq > afterUpdatedSeq` ordered `ORDER BY updated_seq ASC, seq ASC`.
   */
  getChangesAfterCursor(params: GetChangesAfterCursorParams): GetChangesAfterCursorResult {
    const canonicalSessionId = normalizeGrokBotSessionId(params.sessionId);
    const currentGeneration = this.getCurrentGeneration(params.agentId, canonicalSessionId);
    const requestedGeneration = Math.trunc(params.generation || 0);
    const afterUpdatedSeq = toSafeNonNegativeInt(params.afterUpdatedSeq);

    const floor = this.db
      .prepare(
        `SELECT agent_id, session_id, min_generation, min_after_updated_seq
         FROM transcript_compaction_floors
         WHERE agent_id = ? AND session_id = ?`,
      )
      .get(params.agentId, canonicalSessionId) as unknown as CompactionFloorRow | undefined;

    if (requestedGeneration > currentGeneration) {
      return {
        status: "cursor_too_old",
        currentGeneration,
        generation: requestedGeneration,
      };
    }

    if (requestedGeneration > 0 && requestedGeneration < currentGeneration) {
      if (floor && requestedGeneration < floor.min_generation) {
        return {
          status: "cursor_too_old",
          currentGeneration,
          generation: requestedGeneration,
        };
      }
      return {
        status: "cleared",
        currentGeneration,
        newGeneration: currentGeneration,
      };
    }

    const effectiveGeneration = requestedGeneration > 0 ? requestedGeneration : currentGeneration;
    if (floor && effectiveGeneration === floor.min_generation && afterUpdatedSeq < floor.min_after_updated_seq) {
      return {
        status: "cursor_too_old",
        currentGeneration,
        generation: effectiveGeneration,
      };
    }

    const rows = this.db
      .prepare(
        `SELECT agent_id, session_id, generation, seq, entry_id, entry_kind, body, updated_seq, task_numbers_json, deleted, created_at_ms, updated_at_ms
         FROM server_transcript_rows
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND updated_seq > ?
         ORDER BY updated_seq ASC, seq ASC`,
      )
      .all(params.agentId, canonicalSessionId, effectiveGeneration, afterUpdatedSeq) as unknown as ServerTranscriptDbRow[];

    const entries: LedgerTranscriptEntryRecord[] = [];
    const deletes: LedgerTranscriptDeleteRecord[] = [];

    for (const row of rows) {
      if (row.deleted === 0) {
        entries.push({
          agentId: row.agent_id,
          sessionId: canonicalSessionId,
          generation: row.generation,
          seq: BigInt(row.seq),
          updatedSeq: BigInt(row.updated_seq),
          entryId: row.entry_id,
          entryKind: row.entry_kind,
          body: new Uint8Array(row.body),
          bodyOmitted: false,
          taskNumbers: parseTaskNumbers(row.task_numbers_json),
        });
      } else {
        deletes.push({
          seq: BigInt(row.seq),
          updatedSeq: BigInt(row.updated_seq),
          ...(row.entry_id ? { entryId: row.entry_id } : {}),
        });
      }
    }

    return {
      status: "ok",
      currentGeneration,
      generation: effectiveGeneration,
      entries,
      deletes,
    };
  }

  getLatestVisibleMessageSummary(
    agentId: string,
    sessionId?: string | null,
  ): LatestVisibleMessageSummary | undefined {
    const canonicalSessionId = normalizeGrokBotSessionId(sessionId);
    const currentGeneration = this.getCurrentGeneration(agentId, canonicalSessionId);
    const rows = this.db
      .prepare(
        `SELECT entry_id, entry_kind, body, updated_at_ms
         FROM server_transcript_rows
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0
           AND entry_kind IN ('send-message', 'message')
         ORDER BY seq DESC
         LIMIT 50`,
      )
      .all(agentId, canonicalSessionId, currentGeneration) as unknown as Array<
      Pick<ServerTranscriptDbRow, "entry_id" | "entry_kind" | "body" | "updated_at_ms">
    >;

    for (const row of rows) {
      let parsed: Record<string, unknown> | null = null;
      try {
        const decoded = JSON.parse(textDecoder.decode(row.body));
        if (decoded && typeof decoded === "object") {
          parsed = decoded as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
      if (!parsed) continue;

      let rawPreview = "";
      if (row.entry_kind === "send-message") {
        if (parsed.streaming === true) continue;
        const msgObj =
          parsed.message && typeof parsed.message === "object"
            ? (parsed.message as Record<string, unknown>)
            : undefined;
        rawPreview =
          typeof msgObj?.content === "string"
            ? msgObj.content
            : typeof msgObj?.text === "string"
              ? msgObj.text
              : typeof parsed.content === "string"
                ? parsed.content
                : typeof parsed.text === "string"
                  ? parsed.text
                  : "";
      } else if (row.entry_kind === "message") {
        if (parsed.role !== "user" || parsed.isStreaming === true || parsed.isSystem === true || parsed.isHidden === true) {
          continue;
        }
        rawPreview = typeof parsed.content === "string" ? parsed.content : "";
      }

      const normalized = rawPreview.replace(/\s+/g, " ").trim();
      if (normalized.length === 0) continue;
      const previewText = normalized.length > 140 ? `${normalized.slice(0, 139)}\u2026` : normalized;
      const tsCandidate =
        typeof parsed.timestampMs === "number" && Number.isFinite(parsed.timestampMs) && parsed.timestampMs > 0
          ? Math.trunc(parsed.timestampMs)
          : Math.max(1, Math.trunc(row.updated_at_ms ?? this.now()));
      return {
        entryId: row.entry_id,
        entryKind: row.entry_kind,
        previewText,
        timestampMs: tsCandidate,
      };
    }

    return undefined;
  }

  getAgentClientState(agentId: string, userId: number = DEFAULT_CLIENT_STATE_USER_ID): PersistedAgentClientState | undefined {
    const row = this.db
      .prepare(
        `SELECT user_id, agent_id, state_json, updated_at_ms
         FROM agent_client_states
         WHERE user_id = ? AND agent_id = ?`,
      )
      .get(userId, agentId) as unknown as AgentClientStateRow | undefined;

    if (!row) return undefined;
    return deserializeClientStateJson(row.state_json, row.agent_id, row.updated_at_ms);
  }

  listAgentClientStates(userId: number = DEFAULT_CLIENT_STATE_USER_ID): PersistedAgentClientState[] {
    const rows = this.db
      .prepare(
        `SELECT user_id, agent_id, state_json, updated_at_ms
         FROM agent_client_states
         WHERE user_id = ?
         ORDER BY agent_id ASC`,
      )
      .all(userId) as unknown as AgentClientStateRow[];

    return rows.map((r) => deserializeClientStateJson(r.state_json, r.agent_id, r.updated_at_ms));
  }

  upsertAgentClientState(
    input: UpsertAgentClientStateInput,
    userId: number = DEFAULT_CLIENT_STATE_USER_ID,
  ): PersistedAgentClientState {
    const state = this.runInTransaction(() => {
      const existing = this.getAgentClientState(input.agentId, userId);
      const prevUpdatedMs = existing ? Number(existing.updatedAtMs) : 0;
      const nextUpdatedMs = Math.max(prevUpdatedMs + 1, this.now());
      const nextUpdatedBig = BigInt(nextUpdatedMs);

      let unreadCount =
        input.unreadCount !== undefined ? Math.max(0, Math.trunc(input.unreadCount)) : (existing?.unreadCount ?? 0);
      let lastViewedAtMs =
        input.lastViewedAtMs !== undefined ? BigInt(input.lastViewedAtMs) : existing?.lastViewedAtMs;

      if (input.markRead) {
        unreadCount = 0;
        lastViewedAtMs = nextUpdatedBig;
      } else if (input.markUnread) {
        unreadCount = Math.max(1, unreadCount);
      }

      let unreadThreadCount =
        input.unreadThreadCount !== undefined
          ? Math.max(0, Math.trunc(input.unreadThreadCount))
          : (existing?.unreadThreadCount ?? 0);
      if (input.markFollowedThreadsRead) {
        unreadThreadCount = 0;
      }

      let sharedSectionExpiresAtMs =
        input.sharedSectionExpiresAtMs !== undefined
          ? BigInt(input.sharedSectionExpiresAtMs)
          : existing?.sharedSectionExpiresAtMs;
      if (input.dismissSharedSection) {
        sharedSectionExpiresAtMs = 0n;
      }

      const clearPreview = input.clearMessagePreview === true;
      const lastActivityAtMs =
        input.lastActivityAtMs !== undefined ? BigInt(input.lastActivityAtMs) : existing?.lastActivityAtMs;
      const lastEntryId = clearPreview ? input.lastEntryId : (input.lastEntryId ?? existing?.lastEntryId);
      const lastEntryKind = clearPreview ? input.lastEntryKind : (input.lastEntryKind ?? existing?.lastEntryKind);
      const lastMessageId = clearPreview ? input.lastMessageId : (input.lastMessageId ?? existing?.lastMessageId);
      const lastMessagePreview = clearPreview
        ? input.lastMessagePreview
        : (input.lastMessagePreview ?? existing?.lastMessagePreview);
      const lastEntryPreview = clearPreview
        ? input.lastEntryPreview
        : (input.lastEntryPreview ?? existing?.lastEntryPreview);
      const lastMessageTaskId = clearPreview
        ? input.lastMessageTaskId
        : (input.lastMessageTaskId ?? existing?.lastMessageTaskId);
      const removedFromSidebar = input.removedFromSidebar ?? existing?.removedFromSidebar;
      const lastEntryPreviewEntryId = clearPreview
        ? input.lastEntryPreviewEntryId
        : (input.lastEntryPreviewEntryId ?? existing?.lastEntryPreviewEntryId);
      const threadReply = input.threadReply ?? existing?.threadReply;

      const merged: PersistedAgentClientState = {
        agentId: input.agentId,
        ...(lastViewedAtMs !== undefined ? { lastViewedAtMs } : {}),
        unreadCount,
        ...(lastActivityAtMs !== undefined ? { lastActivityAtMs } : {}),
        ...(lastEntryId !== undefined ? { lastEntryId } : {}),
        ...(lastEntryKind !== undefined ? { lastEntryKind } : {}),
        ...(lastMessageId !== undefined ? { lastMessageId } : {}),
        ...(lastMessagePreview !== undefined ? { lastMessagePreview } : {}),
        notificationsEnabled: input.notificationsEnabled ?? existing?.notificationsEnabled ?? true,
        notifyOnUpdatesEnabled: input.notifyOnUpdatesEnabled ?? existing?.notifyOnUpdatesEnabled ?? false,
        hiddenFromSidebar: input.hiddenFromSidebar ?? existing?.hiddenFromSidebar ?? false,
        updatedAtMs: nextUpdatedBig,
        ...(lastEntryPreview !== undefined ? { lastEntryPreview } : {}),
        ...(lastMessageTaskId !== undefined ? { lastMessageTaskId } : {}),
        ...(removedFromSidebar !== undefined ? { removedFromSidebar } : {}),
        unreadThreadCount,
        ...(lastEntryPreviewEntryId !== undefined ? { lastEntryPreviewEntryId } : {}),
        ...(sharedSectionExpiresAtMs !== undefined ? { sharedSectionExpiresAtMs } : {}),
        ...(threadReply !== undefined ? { threadReply } : {}),
        notifyOnlyMe: input.notifyOnlyMe ?? existing?.notifyOnlyMe ?? false,
      };

      const stateJson = serializeClientStateJson(merged);
      this.db
        .prepare(
          `INSERT INTO agent_client_states (user_id, agent_id, state_json, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, agent_id) DO UPDATE SET
             state_json = excluded.state_json,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(userId, input.agentId, stateJson, nextUpdatedMs);

      return merged;
    });

    this.emitMutation({
      kind: "client_state",
      userId,
      state,
    });

    return state;
  }

  deleteAgentData(agentId: string, userId?: number): void {
    this.runInTransaction(() => {
      this.db.prepare("DELETE FROM server_transcript_rows WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM transcript_streams WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM transcript_compaction_floors WHERE agent_id = ?").run(agentId);
      if (userId !== undefined) {
        this.db.prepare("DELETE FROM agent_client_states WHERE user_id = ? AND agent_id = ?").run(userId, agentId);
      } else {
        this.db.prepare("DELETE FROM agent_client_states WHERE agent_id = ?").run(agentId);
      }
    });
  }
}
