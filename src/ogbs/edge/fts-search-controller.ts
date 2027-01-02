import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import type { OpenGrokBotConfig } from "../config.ts";
import { lookupRpcMethod } from "../proto/aiserver-v1-descriptors.ts";
import {
  ConnectRpcError,
  type ConnectHandlerContext,
  type ConnectRpcDispatcher,
  type ConnectUnaryHandler,
} from "../proto/connect-framing.ts";
import {
  DEFAULT_TRANSCRIPT_LEDGER_FILENAME,
  normalizeGrokBotSessionId,
  type LedgerTranscriptDeleteRecord,
  type LedgerTranscriptEntryRecord,
  type ServerTranscriptLedgerDb,
  type TranscriptLedgerMutationEvent,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";

export const DEFAULT_FTS_SEARCH_DB_FILENAME = "fts-search.db";
export const GROK_BOT_SERVICE_FULL_NAME = "aiserver.v1.GrokBotService";
export const SEARCH_TRANSCRIPTS_METHOD_NAME = "SearchGrokBotTranscripts";
export const SEARCH_TRANSCRIPTS_FULL_KEY = `${GROK_BOT_SERVICE_FULL_NAME}/${SEARCH_TRANSCRIPTS_METHOD_NAME}`;

export const SEARCH_TARGET_UNSPECIFIED = 0;
export const SEARCH_TARGET_MESSAGES = 1;
export const SEARCH_TARGET_FILES = 2;

export const DEFAULT_SEARCH_LIMIT = 50;
export const MAX_SEARCH_LIMIT = 100;
export const MAX_SEARCH_QUERY_CHARS = 2048;
export const FTS_QUERY_MAX_TERMS = 8;
export const SNIPPET_CONTEXT_TOKENS = 16;
export const SNIPPET_LEAD = 30;
export const SNIPPET_TRAIL = 60;
export const INDEXED_BODY_MAX_CHARS = 20_000;

const MAX_SQLITE_INT64 = 9_223_372_036_854_775_807n;
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export const SAND_ATTACHMENT_KINDS = Object.freeze([
  "image",
  "video",
  "audio",
  "pdf",
  "markdown",
  "table",
  "json",
  "text",
  "document",
  "archive",
  "file",
] as const);

export type SandAttachmentKind = (typeof SAND_ATTACHMENT_KINDS)[number];

const VALID_ATTACHMENT_KINDS = new Set<string>(SAND_ATTACHMENT_KINDS);

const MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".weba": "audio/webm",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".json": "application/json",
  ".jsonc": "application/json",
  ".json5": "application/json",
  ".ndjson": "application/x-ndjson",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".bz2": "application/x-bzip2",
  ".tbz2": "application/x-bzip2",
  ".xz": "application/x-xz",
  ".txz": "application/x-xz",
  ".zst": "application/zstd",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".txt": "text/plain",
  ".text": "text/plain",
  ".log": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
});

const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "heif",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);
const VIDEO_EXTENSIONS = new Set(["m4v", "mov", "mp4", "ogv", "webm"]);
const AUDIO_EXTENSIONS = new Set([
  "aac",
  "flac",
  "m4a",
  "mp3",
  "oga",
  "ogg",
  "opus",
  "wav",
  "weba",
]);
const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);
const TABLE_EXTENSIONS = new Set(["csv", "tsv", "xls", "xlsx"]);
const JSON_EXTENSIONS = new Set(["json", "jsonc", "json5", "ndjson"]);
const DOCUMENT_EXTENSIONS = new Set(["doc", "docx"]);
const ARCHIVE_EXTENSIONS = new Set([
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "tbz2",
  "xz",
  "txz",
  "zst",
  "7z",
  "rar",
]);
const TEXT_PREVIEWABLE_EXTENSIONS = new Set([
  "txt",
  "text",
  "log",
  "rst",
  "adoc",
  "tex",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "plist",
  "gradle",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "py",
  "pyi",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "hh",
  "cs",
  "php",
  "swift",
  "scala",
  "dart",
  "lua",
  "pl",
  "pm",
  "r",
  "sql",
  "graphql",
  "gql",
  "proto",
  "vue",
  "svelte",
  "astro",
  "sh",
  "bash",
  "zsh",
  "fish",
  "bat",
  "ps1",
  "tf",
  "tfvars",
  "dockerfile",
  "diff",
  "patch",
]);

const TABLE_MIME_TYPES = new Set([
  "text/csv",
  "text/tab-separated-values",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);
const DOCUMENT_MIME_TYPES = new Set([
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const ARCHIVE_MIME_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-xz",
  "application/zstd",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/vnd.rar",
]);

const CORE_FTS_META_SCHEMA_SQL = `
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
`;

const VIRTUAL_FTS5_SCHEMA_SQL = `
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
`;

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

export type RequestAuthenticatorFn = (req: IncomingMessage) => AuthenticatedPrincipal | null;

export interface RegisterOntoDispatcherOptions {
  readonly auth?: Pick<PkceAuthController, "authenticateRequest">;
  readonly authenticateRequest?: RequestAuthenticatorFn;
}

export type DispatcherOrServerTarget =
  | ConnectRpcDispatcher
  | {
      readonly dispatcher: ConnectRpcDispatcher;
      readonly auth?: Pick<PkceAuthController, "authenticateRequest">;
    };

export interface FtsSearchControllerDeps {
  readonly config: Pick<OpenGrokBotConfig, "dataDir" | "jwtSecret">;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  /** Optional explicit DB path override for isolated tests; defaults to `${config.dataDir}/fts-search.db`. */
  readonly indexDbPath?: string;
  /** Optional explicit ledger SQLite file path override; defaults to `${config.dataDir}/transcript-ledger.db`. */
  readonly ledgerDbPath?: string;
  /** Optional auth controller or request authenticator used when binding via `registerOntoDispatcher`. */
  readonly auth?: Pick<PkceAuthController, "authenticateRequest">;
  readonly authenticateRequest?: RequestAuthenticatorFn;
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

export interface GrokBotTranscriptMessageMatchWire {
  readonly agentId: string;
  readonly entryId: string;
  readonly seq: bigint;
  readonly role: "user" | "assistant";
  readonly timestampMs: bigint;
  readonly snippet: string;
}

export interface GrokBotTranscriptFileMatchWire {
  readonly agentId: string;
  readonly entryId: string;
  readonly fileName: string;
  readonly ext: string;
  readonly mime?: string;
  readonly kind: SandAttachmentKind;
  readonly timestampMs: bigint;
  readonly width?: number;
  readonly height?: number;
  readonly source?: string;
}

export interface SearchGrokBotTranscriptsResult extends Record<string, unknown> {
  readonly messageMatches: GrokBotTranscriptMessageMatchWire[];
  readonly fileMatches: GrokBotTranscriptFileMatchWire[];
  readonly complete: boolean;
  readonly continuation?: string;
}

export interface FtsSearchController {
  /** Direct programmatic handler matching `aiserver.v1.GrokBotService/SearchGrokBotTranscripts`. */
  searchTranscripts(
    req: Record<string, unknown>,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): SearchGrokBotTranscriptsResult;

  /** Non-invasively binds `aiserver.v1.GrokBotService/SearchGrokBotTranscripts` onto a `ConnectRpcDispatcher` (or `HttpEdgeServer`). */
  registerOntoDispatcher(
    target: DispatcherOrServerTarget,
    options?: RegisterOntoDispatcherOptions,
  ): void;

  /** Updates `user_id` metadata ownership for all indexed rows of `agentId` when an agent is claimed/bound. */
  rebindAgentOwner(agentId: string, ownerUserId: string | number): void;

  /** Idempotent synchronous cleanup hook for `RollBackGrokBotConversation` (also driven automatically by `ledgerDb.onMutation`). */
  onRollBack(params: FtsSearchRollBackParams): void;

  /** Idempotent synchronous cleanup hook for `StartFreshGrokBotConversation` (also driven automatically by `ledgerDb.onMutation`). */
  onStartFresh(params: FtsSearchStartFreshParams): void;

  /** Mandatory synchronous purge hook for `DeleteGrokBotAgent` across all sessions of `agentId`. */
  onDeleteAgent(agentId: string): void;

  /** Reconciles `fts-search.db` watermarks incrementally against `transcript-ledger.db`. */
  reconcileFromLedger(): void;

  /** Wipes derived FTS5 metadata/postings and rebuilds all active streams from `transcript-ledger.db`. */
  rebuildFromLedger(): void;

  /** Unsubscribes `ledgerDb.onMutation` listener and closes `fts-search.db`. */
  close(): void;
}

interface ContinuationCursorPayload {
  readonly v: 1;
  readonly u: string;
  readonly t: 1 | 2;
  readonly qh: string;
  readonly a: string;
  readonly b: string;
  readonly ts: number;
  readonly id: number;
}

interface ExtractedMessageRow {
  readonly role: "user" | "assistant";
  readonly timestampMs: number;
  readonly body: string;
}

interface ExtractedFileRow {
  readonly ordinal: number;
  readonly fileName: string;
  readonly ext: string;
  readonly mime: string | null;
  readonly kind: SandAttachmentKind;
  readonly timestampMs: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly source: string | null;
}

interface RawMessageMatchDbRow {
  readonly id: number;
  readonly agent_id: string;
  readonly entry_id: string;
  readonly seq: number | bigint;
  readonly role: string;
  readonly timestamp_ms: number | bigint;
  readonly raw_snippet?: string;
  readonly body?: string;
}

interface RawFileMatchDbRow {
  readonly id: number;
  readonly agent_id: string;
  readonly entry_id: string;
  readonly file_name: string;
  readonly ext: string;
  readonly mime: string | null;
  readonly kind: string;
  readonly timestamp_ms: number | bigint;
  readonly width: number | null;
  readonly height: number | null;
  readonly source: string | null;
}

interface LedgerStreamRow {
  readonly agent_id: string;
  readonly session_id: string;
  readonly current_generation: number;
  readonly last_updated_seq: number;
}

interface LedgerRawTranscriptRow {
  readonly seq: number | bigint;
  readonly entry_id: string;
  readonly entry_kind: string;
  readonly body: Uint8Array;
  readonly created_at_ms: number | null;
  readonly updated_at_ms: number | null;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isSqliteCorruptError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const maybeErrcode = (err as { errcode?: unknown }).errcode;
  if (typeof maybeErrcode === "number" && Number.isInteger(maybeErrcode)) {
    const primary = maybeErrcode & 0xff;
    if (primary === 11 || primary === 26) {
      return true;
    }
  }
  const msg = err.message ?? "";
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(
    msg,
  );
}

function parseSearchTarget(raw: unknown): 1 | 2 {
  if (
    raw === SEARCH_TARGET_MESSAGES ||
    raw === "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES" ||
    raw === "MESSAGES"
  ) {
    return SEARCH_TARGET_MESSAGES;
  }
  if (
    raw === SEARCH_TARGET_FILES ||
    raw === "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_FILES" ||
    raw === "FILES"
  ) {
    return SEARCH_TARGET_FILES;
  }
  throw ConnectRpcError.invalidArgument(
    `SearchGrokBotTranscripts target must be MESSAGES (1) or FILES (2); received ${String(raw ?? 0)}`,
  );
}

export function extractSearchTerms(rawQuery: string): string[] {
  const normalized = rawQuery.replaceAll("\0", "").normalize("NFKC").trim();
  if (normalized.length === 0) {
    return [];
  }
  const terms: string[] = [];
  const tokenRe = /"([^"]+)"|(\S+)/gu;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(normalized)) !== null) {
    const candidate = (match[1] !== undefined ? match[1].trim() : (match[2] ?? "")).trim();
    if (candidate.length > 0) {
      terms.push(candidate);
      if (terms.length >= FTS_QUERY_MAX_TERMS) {
        break;
      }
    }
  }
  return terms;
}

export function buildFtsMatchQuery(rawQuery: string): string | null {
  const terms = extractSearchTerms(rawQuery).filter((t) => /[\p{L}\p{N}]/u.test(t));
  if (terms.length === 0) {
    return null;
  }
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" ");
}

export function flattenSnippet(rawSnippet: string): string {
  return rawSnippet.replace(/\s+/gu, " ").trim();
}

export function buildFallbackSubstringSnippet(body: string, terms: readonly string[]): string {
  const flat = flattenSnippet(body);
  if (flat.length === 0) {
    return "";
  }
  const lowerFlat = flat.toLowerCase();
  let hitIdx = -1;
  let hitLen = 0;
  for (const term of terms) {
    const lowerTerm = term.toLowerCase();
    if (lowerTerm.length === 0) continue;
    const idx = lowerFlat.indexOf(lowerTerm);
    if (idx !== -1 && (hitIdx === -1 || idx < hitIdx)) {
      hitIdx = idx;
      hitLen = lowerTerm.length;
    }
  }
  if (hitIdx === -1) {
    return flat.length <= SNIPPET_LEAD + SNIPPET_TRAIL
      ? flat
      : `${flat.slice(0, SNIPPET_LEAD + SNIPPET_TRAIL).trimEnd()}\u2026`;
  }
  const start = Math.max(0, hitIdx - SNIPPET_LEAD);
  const end = Math.min(flat.length, hitIdx + hitLen + SNIPPET_TRAIL);
  const core = flat.slice(start, end).trim();
  const prefix =
    start === 0
      ? ""
      : /\s/u.test(flat[start - 1] ?? "") || /\s/u.test(flat[start] ?? "")
        ? "\u2026 "
        : "\u2026";
  const suffix = end < flat.length ? "\u2026" : "";
  return `${prefix}${core}${suffix}`;
}

function hashNormalizedQuery(normalizedQuery: string): string {
  return crypto.createHash("sha256").update(normalizedQuery, "utf8").digest("hex").slice(0, 16);
}

export function signContinuationCursor(
  jwtSecret: string,
  payload: ContinuationCursorPayload,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const macB64 = crypto
    .createHmac("sha256", jwtSecret)
    .update(payloadB64, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  return `${payloadB64}.${macB64}`;
}

export function verifyContinuationCursor(
  jwtSecret: string,
  rawToken: string,
  expected: {
    readonly userId: string;
    readonly target: 1 | 2;
    readonly queryHash: string;
    readonly agentId: string;
    readonly beforeSeq: string;
  },
): { readonly ts: number; readonly id: number } {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 2048) {
    throw ConnectRpcError.invalidArgument("malformed continuation cursor");
  }
  const dotIdx = rawToken.indexOf(".");
  if (dotIdx <= 0 || dotIdx === rawToken.length - 1 || rawToken.indexOf(".", dotIdx + 1) !== -1) {
    throw ConnectRpcError.invalidArgument("malformed continuation cursor");
  }
  const payloadB64 = rawToken.slice(0, dotIdx);
  const providedMacSegment = rawToken.slice(dotIdx + 1);

  const expectedMac = crypto
    .createHmac("sha256", jwtSecret)
    .update(payloadB64, "utf8")
    .digest()
    .subarray(0, 16);

  let providedMac: Buffer;
  try {
    providedMac = Buffer.from(providedMacSegment, "base64url");
  } catch {
    throw ConnectRpcError.invalidArgument("malformed continuation cursor signature");
  }

  if (
    providedMac.byteLength !== expectedMac.byteLength ||
    !crypto.timingSafeEqual(providedMac, expectedMac) ||
    providedMacSegment !== expectedMac.toString("base64url")
  ) {
    throw ConnectRpcError.invalidArgument("tampered continuation cursor signature");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw ConnectRpcError.invalidArgument("malformed continuation cursor payload");
  }

  if (!isPlainObject(parsed) || parsed.v !== 1) {
    throw ConnectRpcError.invalidArgument("unsupported continuation cursor version");
  }
  if (
    typeof parsed.u !== "string" ||
    typeof parsed.t !== "number" ||
    typeof parsed.qh !== "string" ||
    typeof parsed.a !== "string" ||
    typeof parsed.b !== "string" ||
    typeof parsed.ts !== "number" ||
    !Number.isInteger(parsed.ts) ||
    typeof parsed.id !== "number" ||
    !Number.isInteger(parsed.id) ||
    parsed.id <= 0
  ) {
    throw ConnectRpcError.invalidArgument("invalid continuation cursor fields");
  }

  if (
    parsed.u !== expected.userId ||
    parsed.t !== expected.target ||
    parsed.qh !== expected.queryHash ||
    parsed.a !== expected.agentId ||
    parsed.b !== expected.beforeSeq
  ) {
    throw ConnectRpcError.invalidArgument(
      "continuation cursor does not match caller or query parameters",
    );
  }

  return { ts: parsed.ts, id: parsed.id };
}

function attachmentExtensionNoDot(nameOrPath: string): string | null {
  const segments = nameOrPath.split(/[/\\]/);
  const base = segments[segments.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return null;
  }
  return base.slice(dot + 1).toLowerCase();
}

function normalizeMime(rawMime: unknown): string | null {
  if (typeof rawMime !== "string") return null;
  const base = (rawMime.split(";")[0] ?? "").trim().toLowerCase();
  if (!base || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) {
    return null;
  }
  return base;
}

function classifyByMime(mime: string): SandAttachmentKind | null {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/markdown") return "markdown";
  if (TABLE_MIME_TYPES.has(mime)) return "table";
  if (mime === "application/json" || mime.endsWith("+json") || mime === "application/x-ndjson") {
    return "json";
  }
  if (DOCUMENT_MIME_TYPES.has(mime)) return "document";
  if (ARCHIVE_MIME_TYPES.has(mime)) return "archive";
  if (mime.startsWith("text/")) return "text";
  return null;
}

function classifyByPathLike(rawSource: string): SandAttachmentKind | null {
  let subject = rawSource;
  try {
    subject = new URL(rawSource).pathname;
  } catch {
    // Plain filename or path
  }
  try {
    subject = decodeURIComponent(subject);
  } catch {
    // Keep undecoded
  }
  const ext = attachmentExtensionNoDot(subject);
  if (!ext) return null;
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  if (TABLE_EXTENSIONS.has(ext)) return "table";
  if (JSON_EXTENSIONS.has(ext)) return "json";
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (DOCUMENT_EXTENSIONS.has(ext)) return "document";
  if (ARCHIVE_EXTENSIONS.has(ext)) return "archive";
  if (TEXT_PREVIEWABLE_EXTENSIONS.has(ext)) return "text";
  return null;
}

export function classifyAttachmentKind(input: {
  readonly mimeType?: string | null;
  readonly fileName?: string | null;
  readonly urlOrPath?: string | null;
}): SandAttachmentKind {
  if (input.mimeType) {
    const byMime = classifyByMime(input.mimeType);
    if (byMime) return byMime;
  }
  if (input.fileName) {
    const byName = classifyByPathLike(input.fileName);
    if (byName) return byName;
  }
  if (input.urlOrPath) {
    const byPath = classifyByPathLike(input.urlOrPath);
    if (byPath) return byPath;
  }
  return "file";
}

function normalizeStoredAttachmentKind(rawKind: unknown): SandAttachmentKind {
  if (typeof rawKind === "string" && VALID_ATTACHMENT_KINDS.has(rawKind)) {
    return rawKind as SandAttachmentKind;
  }
  return "file";
}

export function sanitizeAttachmentSourceUrl(rawUrlOrPath: unknown): string | null {
  if (typeof rawUrlOrPath !== "string") return null;
  const trimmed = rawUrlOrPath.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeMediaFileName(rawFileName: unknown, rawUrlOrPath: unknown): string {
  const cleanBasename = (val: string): string => {
    const noNull = val.replaceAll("\0", "").trim();
    if (!noNull) return "";
    const parts = noNull.split(/[/\\]/).filter((p) => p.length > 0 && p !== "." && p !== "..");
    return (parts[parts.length - 1] ?? "").trim();
  };

  if (typeof rawFileName === "string") {
    const direct = cleanBasename(rawFileName);
    if (direct.length > 0) {
      return direct;
    }
  }

  if (typeof rawUrlOrPath === "string" && rawUrlOrPath.trim().length > 0) {
    let subject = rawUrlOrPath.trim();
    try {
      subject = new URL(subject).pathname;
    } catch {
      // Plain path
    }
    try {
      subject = decodeURIComponent(subject);
    } catch {
      // Keep raw
    }
    const derived = cleanBasename(subject);
    if (derived.length > 0) {
      return derived;
    }
  }

  return "";
}

function wholePositiveDimension(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return null;
  }
  const rounded = Math.round(raw);
  return rounded > 0 ? rounded : null;
}

function resolvePositiveTimestampMs(
  parsed: Record<string, unknown>,
  fallbackMs?: number | null,
): number {
  const candidates = [
    parsed.timestampMs,
    parsed.timestamp_ms,
    parsed.createdAtMs,
    parsed.created_at_ms,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c > 0) {
      return Math.max(1, Math.round(c));
    }
    if (typeof c === "string" && c.trim().length > 0) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) {
        return Math.max(1, Math.round(n));
      }
    }
  }
  if (typeof fallbackMs === "number" && Number.isFinite(fallbackMs) && fallbackMs > 0) {
    return Math.max(1, Math.round(fallbackMs));
  }
  return Math.max(1, Date.now());
}

function isStreamingTranscriptEntry(parsed: Record<string, unknown>): boolean {
  if (parsed.streaming === true || parsed.isStreaming === true) {
    return true;
  }
  if (isPlainObject(parsed.message) && (parsed.message.streaming === true || parsed.message.isStreaming === true)) {
    return true;
  }
  return false;
}

function isHiddenOrInternalEntry(entryKind: string, parsed: Record<string, unknown>): boolean {
  if (parsed.isHidden === true || parsed.isSystem === true) {
    return true;
  }
  const effectiveKind = typeof parsed.kind === "string" ? parsed.kind : entryKind;
  if (effectiveKind === "message" && isPlainObject(parsed.toAgent)) {
    const targetKind = parsed.toAgent.kind;
    if (targetKind !== "agent" && targetKind !== "cloud-agent") {
      return true;
    }
  }
  return false;
}

function extractMessageRow(
  entryKind: string,
  parsed: Record<string, unknown>,
  fallbackTimestampMs?: number | null,
): ExtractedMessageRow | null {
  if (isHiddenOrInternalEntry(entryKind, parsed)) {
    return null;
  }
  const effectiveKind = typeof parsed.kind === "string" ? parsed.kind : entryKind;
  let rawText = "";
  let role: "user" | "assistant" = "assistant";

  if (effectiveKind === "message") {
    rawText = typeof parsed.content === "string" ? parsed.content : "";
    role = parsed.role === "user" ? "user" : "assistant";
  } else if (effectiveKind === "send-message") {
    role = "assistant";
    if (isPlainObject(parsed.message)) {
      if (parsed.message.type === "text" || parsed.message.type === undefined) {
        rawText =
          typeof parsed.message.content === "string"
            ? parsed.message.content
            : typeof parsed.message.text === "string"
              ? parsed.message.text
              : "";
      }
    } else if (parsed.message === undefined || parsed.message === null) {
      rawText =
        typeof parsed.content === "string"
          ? parsed.content
          : typeof parsed.text === "string"
            ? parsed.text
            : "";
    }
  } else if (effectiveKind === "notice") {
    role = "assistant";
    rawText = typeof parsed.text === "string" ? parsed.text : "";
  } else {
    return null;
  }

  const trimmed = rawText.replaceAll("\0", "").trim();
  if (trimmed.length === 0) {
    return null;
  }
  return {
    role,
    timestampMs: resolvePositiveTimestampMs(parsed, fallbackTimestampMs),
    body: trimmed.slice(0, INDEXED_BODY_MAX_CHARS),
  };
}

function buildExtractedFileRow(params: {
  readonly ordinal: number;
  readonly rawFileName: unknown;
  readonly rawUrlOrPath: unknown;
  readonly rawMime: unknown;
  readonly rawWidth?: unknown;
  readonly rawHeight?: unknown;
  readonly timestampMs: number;
}): ExtractedFileRow | null {
  const fileName = sanitizeMediaFileName(params.rawFileName, params.rawUrlOrPath);
  if (fileName.length === 0) {
    return null;
  }
  const ext = path.posix.extname(fileName).toLowerCase();
  const mime = normalizeMime(params.rawMime) ?? (ext ? (MIME_BY_EXT[ext] ?? null) : null);
  const urlOrPathStr = typeof params.rawUrlOrPath === "string" ? params.rawUrlOrPath : null;
  const kind = classifyAttachmentKind({
    mimeType: mime,
    fileName,
    urlOrPath: urlOrPathStr,
  });
  return {
    ordinal: params.ordinal,
    fileName,
    ext,
    mime,
    kind,
    timestampMs: params.timestampMs,
    width: wholePositiveDimension(params.rawWidth),
    height: wholePositiveDimension(params.rawHeight),
    source: sanitizeAttachmentSourceUrl(params.rawUrlOrPath),
  };
}

function extractFileRows(
  entryKind: string,
  parsed: Record<string, unknown>,
  fallbackTimestampMs?: number | null,
): ExtractedFileRow[] {
  if (isHiddenOrInternalEntry(entryKind, parsed)) {
    return [];
  }
  const effectiveKind = typeof parsed.kind === "string" ? parsed.kind : entryKind;
  const timestampMs = resolvePositiveTimestampMs(parsed, fallbackTimestampMs);

  if (effectiveKind === "user-attachment") {
    const rawUrlOrPath = parsed.url ?? parsed.file_path ?? parsed.filePath;
    const row = buildExtractedFileRow({
      ordinal: 0,
      rawFileName: parsed.file_name ?? parsed.fileName,
      rawUrlOrPath,
      rawMime: parsed.mime_type ?? parsed.mime ?? parsed.mimeType,
      rawWidth: parsed.width,
      rawHeight: parsed.height,
      timestampMs,
    });
    return row ? [row] : [];
  }

  if (
    effectiveKind === "send-message" &&
    isPlainObject(parsed.message) &&
    parsed.message.type === "attachment"
  ) {
    const msg = parsed.message;
    const rawUrlOrPath = msg.url ?? msg.file_path ?? msg.filePath;
    const row = buildExtractedFileRow({
      ordinal: 0,
      rawFileName: msg.file_name ?? msg.fileName,
      rawUrlOrPath,
      rawMime: msg.mime_type ?? msg.mime ?? msg.mimeType,
      rawWidth: msg.width,
      rawHeight: msg.height,
      timestampMs,
    });
    return row ? [row] : [];
  }

  if (effectiveKind === "message") {
    const names = Array.isArray(parsed.attachmentNames) ? parsed.attachmentNames : [];
    const paths = Array.isArray(parsed.attachmentPaths) ? parsed.attachmentPaths : [];
    const count = Math.max(names.length, paths.length);
    if (count > 0) {
      const out: ExtractedFileRow[] = [];
      for (let i = 0; i < count; i++) {
        const row = buildExtractedFileRow({
          ordinal: out.length,
          rawFileName: names[i],
          rawUrlOrPath: paths[i],
          rawMime: undefined,
          timestampMs,
        });
        if (row) {
          out.push(row);
        }
      }
      return out;
    }
  }

  return [];
}

function decodeJwtPayloadUnverified(rawBearerToken: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  parts: [string, string, string];
} | null {
  const parts = rawBearerToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return null;
  }
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!isPlainObject(header) || !isPlainObject(payload)) {
      return null;
    }
    return { header, payload, parts: [parts[0], parts[1], parts[2]] };
  } catch {
    return null;
  }
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

function principalFromVerifiedJwtClaims(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  defaultOwnerUserId: number,
): AuthenticatedPrincipal {
  const alg = header.alg;
  const fallbackAuthId = `user_${defaultOwnerUserId}`;
  const sub =
    typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : fallbackAuthId;
  const email =
    typeof payload.email === "string" && payload.email.length > 0
      ? payload.email
      : "owner@local.internal";
  let userId = defaultOwnerUserId;
  if (
    typeof payload.userId === "number" &&
    Number.isInteger(payload.userId) &&
    payload.userId > 0
  ) {
    userId = payload.userId;
  } else if (alg === "ES256") {
    const parsedSub = Number.parseInt(sub, 10);
    if (Number.isInteger(parsedSub) && parsedSub > 0) {
      userId = parsedSub;
    }
  }
  const authId =
    typeof payload.auth_id === "string" && payload.auth_id.length > 0
      ? payload.auth_id
      : alg === "HS256"
        ? sub
        : fallbackAuthId;
  return { userId, authId, email, sub };
}

function verifyHs256AccessTokenStandalone(
  rawToken: string,
  jwtSecret: string,
  defaultOwnerUserId: number,
): AuthenticatedPrincipal | null {
  const decoded = decodeJwtPayloadUnverified(rawToken);
  if (!decoded || decoded.header.alg !== "HS256") {
    return null;
  }
  const { header, payload, parts } = decoded;
  const expectedSig = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${parts[0]}.${parts[1]}`, "utf8")
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }
  if (
    actualSig.byteLength !== expectedSig.byteLength ||
    !crypto.timingSafeEqual(actualSig, expectedSig) ||
    parts[2] !== expectedSig.toString("base64url")
  ) {
    return null;
  }
  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  return principalFromVerifiedJwtClaims(header, payload, defaultOwnerUserId);
}

function probeFts5Capability(): boolean {
  let probeDb: DatabaseSync | undefined;
  try {
    probeDb = new DatabaseSync(":memory:");
    probeDb.exec(
      "CREATE VIRTUAL TABLE temp.fts5_probe USING fts5(x, tokenize='unicode61 remove_diacritics 2', prefix='2 3'); DROP TABLE temp.fts5_probe;",
    );
    return true;
  } catch {
    return false;
  } finally {
    try {
      probeDb?.close();
    } catch {
      // Ignore probe teardown
    }
  }
}

const activeFtsByDbPath = new Map<string, FtsSearchController>();

class SqliteFtsSearchController implements FtsSearchController {
  private readonly deps: FtsSearchControllerDeps;
  private readonly indexDbPath: string;
  private readonly resolvedIndexDbKey: string | undefined;
  private readonly ledgerDbPath: string;
  private readonly defaultLimit: number;
  private readonly maxLimit: number;
  private readonly fts5Enabled: boolean;
  private db!: DatabaseSync;
  private unsubscribeLedger: (() => void) | undefined;
  private closed = false;

  constructor(deps: FtsSearchControllerDeps) {
    this.deps = deps;
    this.indexDbPath =
      deps.indexDbPath ?? path.join(deps.config.dataDir, DEFAULT_FTS_SEARCH_DB_FILENAME);
    this.resolvedIndexDbKey =
      this.indexDbPath !== ":memory:" ? path.resolve(this.indexDbPath) : undefined;
    if (this.resolvedIndexDbKey) {
      const prev = activeFtsByDbPath.get(this.resolvedIndexDbKey);
      if (prev && prev !== this) {
        prev.close();
      }
      activeFtsByDbPath.set(this.resolvedIndexDbKey, this);
    }
    this.ledgerDbPath =
      deps.ledgerDbPath ??
      deps.ledgerDb.dbPath ??
      path.join(deps.config.dataDir, DEFAULT_TRANSCRIPT_LEDGER_FILENAME);
    this.defaultLimit = Math.max(1, Math.trunc(deps.defaultLimit ?? DEFAULT_SEARCH_LIMIT));
    this.maxLimit = Math.max(this.defaultLimit, Math.trunc(deps.maxLimit ?? MAX_SEARCH_LIMIT));
    this.fts5Enabled = probeFts5Capability();

    this.openAndInitializeWithSelfHeal();
    this.unsubscribeLedger = deps.ledgerDb.onMutation((event) => {
      if (this.closed) return;
      this.handleLedgerMutation(event);
    });
  }

  private openAndInitializeDb(): void {
    if (this.indexDbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(this.indexDbPath)), { recursive: true });
    }
    const db = new DatabaseSync(this.indexDbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA synchronous = NORMAL;");
      } catch {
        // Fallback when filesystem does not support WAL shm
      }
      db.exec("PRAGMA foreign_keys = ON;");
      try {
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      } catch {
        // Ignore if database already initialized with non-incremental auto_vacuum
      }
      db.exec(CORE_FTS_META_SCHEMA_SQL);
      if (this.fts5Enabled) {
        db.exec(VIRTUAL_FTS5_SCHEMA_SQL);
      }
      db.prepare(
        "INSERT INTO fts_meta (key, value) VALUES ('schema_version', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
      ).run();
      this.db = db;
    } catch (err) {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      throw err;
    }
  }

  private unlinkIndexDbFiles(): void {
    if (this.indexDbPath === ":memory:") return;
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${this.indexDbPath}${suffix}`, { force: true });
      } catch {
        // Ignore missing/unlinked file
      }
    }
  }

  private openAndInitializeWithSelfHeal(): void {
    try {
      this.openAndInitializeDb();
      this.reconcileFromLedger();
    } catch (err) {
      if (!isSqliteCorruptError(err) || this.indexDbPath === ":memory:") {
        throw err;
      }
      try {
        this.db?.close();
      } catch {
        // Ignore
      }
      this.unlinkIndexDbFiles();
      this.openAndInitializeDb();
      this.reconcileFromLedger();
    }
  }

  private healCorruptDatabaseNow(): void {
    if (this.closed) return;
    try {
      this.db?.close();
    } catch {
      // Ignore
    }
    this.unlinkIndexDbFiles();
    this.openAndInitializeDb();
    this.reconcileFromLedger();
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  private resolveIndexOwnerUserId(agentId: string): string | null {
    const trimmed = agentId.trim();
    if (!trimmed) return null;
    const bound = this.deps.getBoundOwnerForAgent(trimmed);
    if (bound !== undefined && String(bound).trim().length > 0) {
      return String(bound).trim();
    }
    if (this.deps.agentExists(trimmed)) {
      return String(this.deps.getDefaultOwnerUserId()).trim();
    }
    return null;
  }

  private isAgentVisibleToCaller(callerUserId: string, agentId: string): boolean {
    const trimmed = agentId.trim();
    if (!trimmed) return false;
    const bound = this.deps.getBoundOwnerForAgent(trimmed);
    if (bound !== undefined && String(bound).trim().length > 0) {
      if (String(bound).trim() !== callerUserId) {
        return false;
      }
      return this.deps.agentExists(trimmed);
    }
    if (!this.deps.agentExists(trimmed)) {
      return false;
    }
    const defaultOwnerId = String(this.deps.getDefaultOwnerUserId()).trim();
    return callerUserId === defaultOwnerId;
  }

  private assertCallerAllowedForExplicitAgentFilter(
    callerUserId: string,
    trimmedAgentId: string,
  ): boolean {
    const bound = this.deps.getBoundOwnerForAgent(trimmedAgentId);
    if (bound !== undefined && String(bound).trim().length > 0) {
      if (String(bound).trim() !== callerUserId) {
        throw ConnectRpcError.permissionDenied(
          `Agent "${trimmedAgentId}" is bound to another user`,
        );
      }
      return this.deps.agentExists(trimmedAgentId);
    }
    if (this.deps.agentExists(trimmedAgentId)) {
      const defaultOwnerId = String(this.deps.getDefaultOwnerUserId()).trim();
      if (callerUserId !== defaultOwnerId) {
        throw ConnectRpcError.permissionDenied(
          `Agent "${trimmedAgentId}" is bound to another user`,
        );
      }
      return true;
    }
    return false;
  }

  private indexSingleSettledEntry(params: {
    readonly ownerUserId: string;
    readonly agentId: string;
    readonly sessionId: string;
    readonly generation: number;
    readonly seq: number;
    readonly entryId: string;
    readonly entryKind: string;
    readonly bodyBytes: Uint8Array;
    readonly fallbackTimestampMs?: number | null;
  }): boolean {
    if (!params.entryId || params.seq <= 0) {
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8Decoder.decode(params.bodyBytes));
    } catch {
      return false;
    }
    if (!isPlainObject(parsed)) {
      return false;
    }

    // Streaming delta guard: skip partial token frames until finalized commit lands
    if (isStreamingTranscriptEntry(parsed)) {
      return false;
    }

    const msgRow = extractMessageRow(params.entryKind, parsed, params.fallbackTimestampMs);
    if (msgRow) {
      const existingMsg = this.db
        .prepare(
          "SELECT id, body FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ?",
        )
        .get(params.agentId, params.sessionId, params.entryId) as
        | { id: number; body: string }
        | undefined;
      if (!existingMsg) {
        this.db
          .prepare(
            `INSERT INTO fts_messages_meta (
              user_id, agent_id, session_id, generation, seq, entry_id, role, timestamp_ms, body
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            params.ownerUserId,
            params.agentId,
            params.sessionId,
            params.generation,
            params.seq,
            params.entryId,
            msgRow.role,
            msgRow.timestampMs,
            msgRow.body,
          );
      } else if (existingMsg.body !== msgRow.body) {
        this.db
          .prepare(
            `UPDATE fts_messages_meta
             SET user_id = ?, generation = ?, seq = ?, role = ?, timestamp_ms = ?, body = ?
             WHERE id = ?`,
          )
          .run(
            params.ownerUserId,
            params.generation,
            params.seq,
            msgRow.role,
            msgRow.timestampMs,
            msgRow.body,
            existingMsg.id,
          );
      } else {
        this.db
          .prepare(
            `UPDATE fts_messages_meta
             SET user_id = ?, generation = ?, seq = ?, role = ?, timestamp_ms = ?
             WHERE id = ?`,
          )
          .run(
            params.ownerUserId,
            params.generation,
            params.seq,
            msgRow.role,
            msgRow.timestampMs,
            existingMsg.id,
          );
      }
    } else {
      this.db
        .prepare(
          "DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ?",
        )
        .run(params.agentId, params.sessionId, params.entryId);
    }

    const fileRows = extractFileRows(params.entryKind, parsed, params.fallbackTimestampMs);
    this.db
      .prepare(
        "DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ? AND ordinal >= ?",
      )
      .run(params.agentId, params.sessionId, params.entryId, fileRows.length);

    for (const fileRow of fileRows) {
      const existingFile = this.db
        .prepare(
          "SELECT id, file_name FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ? AND ordinal = ?",
        )
        .get(params.agentId, params.sessionId, params.entryId, fileRow.ordinal) as
        | { id: number; file_name: string }
        | undefined;
      if (!existingFile) {
        this.db
          .prepare(
            `INSERT INTO fts_files_meta (
              user_id, agent_id, session_id, generation, seq, entry_id, ordinal,
              file_name, ext, mime, kind, timestamp_ms, width, height, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            params.ownerUserId,
            params.agentId,
            params.sessionId,
            params.generation,
            params.seq,
            params.entryId,
            fileRow.ordinal,
            fileRow.fileName,
            fileRow.ext,
            fileRow.mime,
            fileRow.kind,
            fileRow.timestampMs,
            fileRow.width,
            fileRow.height,
            fileRow.source,
          );
      } else if (existingFile.file_name !== fileRow.fileName) {
        this.db
          .prepare(
            `UPDATE fts_files_meta
             SET user_id = ?, generation = ?, seq = ?, file_name = ?, ext = ?, mime = ?, kind = ?,
                 timestamp_ms = ?, width = ?, height = ?, source = ?
             WHERE id = ?`,
          )
          .run(
            params.ownerUserId,
            params.generation,
            params.seq,
            fileRow.fileName,
            fileRow.ext,
            fileRow.mime,
            fileRow.kind,
            fileRow.timestampMs,
            fileRow.width,
            fileRow.height,
            fileRow.source,
            existingFile.id,
          );
      } else {
        this.db
          .prepare(
            `UPDATE fts_files_meta
             SET user_id = ?, generation = ?, seq = ?, ext = ?, mime = ?, kind = ?,
                 timestamp_ms = ?, width = ?, height = ?, source = ?
             WHERE id = ?`,
          )
          .run(
            params.ownerUserId,
            params.generation,
            params.seq,
            fileRow.ext,
            fileRow.mime,
            fileRow.kind,
            fileRow.timestampMs,
            fileRow.width,
            fileRow.height,
            fileRow.source,
            existingFile.id,
          );
      }
    }

    return true;
  }

  private applyDeletesForStream(
    agentId: string,
    sessionId: string,
    deletes: readonly LedgerTranscriptDeleteRecord[],
  ): number {
    let maxUpdatedSeq = 0;
    const delMsgBothStmt = this.db.prepare(
      "DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND (entry_id = ? OR seq = ?)",
    );
    const delFileBothStmt = this.db.prepare(
      "DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND (entry_id = ? OR seq = ?)",
    );
    const delMsgByIdStmt = this.db.prepare(
      "DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ?",
    );
    const delFileByIdStmt = this.db.prepare(
      "DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ?",
    );
    const delMsgBySeqStmt = this.db.prepare(
      "DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND seq = ?",
    );
    const delFileBySeqStmt = this.db.prepare(
      "DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND seq = ?",
    );

    for (const d of deletes) {
      const seqNum = Number(d.seq ?? 0n);
      const updNum = Number(d.updatedSeq ?? 0n);
      if (updNum > maxUpdatedSeq) {
        maxUpdatedSeq = updNum;
      }
      const entryId = typeof d.entryId === "string" ? d.entryId.trim() : "";
      if (entryId.length > 0 && seqNum > 0) {
        delMsgBothStmt.run(agentId, sessionId, entryId, seqNum);
        delFileBothStmt.run(agentId, sessionId, entryId, seqNum);
      } else if (entryId.length > 0) {
        delMsgByIdStmt.run(agentId, sessionId, entryId);
        delFileByIdStmt.run(agentId, sessionId, entryId);
      } else if (seqNum > 0) {
        delMsgBySeqStmt.run(agentId, sessionId, seqNum);
        delFileBySeqStmt.run(agentId, sessionId, seqNum);
      }
    }
    return maxUpdatedSeq;
  }

  private handleRowsMutation(
    agentId: string,
    rawSessionId: string,
    generation: number,
    entries: readonly LedgerTranscriptEntryRecord[],
    deletes: readonly LedgerTranscriptDeleteRecord[],
  ): void {
    const trimmedAgentId = agentId.trim();
    if (!trimmedAgentId) return;
    const sessionId = normalizeGrokBotSessionId(rawSessionId);

    this.withTransaction(() => {
      const watermark = this.db
        .prepare(
          "SELECT generation, last_updated_seq FROM fts_stream_watermarks WHERE agent_id = ? AND session_id = ?",
        )
        .get(trimmedAgentId, sessionId) as
        | { generation: number; last_updated_seq: number }
        | undefined;

      if (watermark && generation < watermark.generation) {
        // Ignore late mutation from an archived generation
        return;
      }

      if (watermark && generation > watermark.generation) {
        this.db
          .prepare("DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ?")
          .run(trimmedAgentId, sessionId);
        this.db
          .prepare("DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ?")
          .run(trimmedAgentId, sessionId);
      }

      let maxSettledUpdatedSeq =
        watermark && watermark.generation === generation ? watermark.last_updated_seq : 0;

      if (deletes.length > 0) {
        const delMaxUpd = this.applyDeletesForStream(trimmedAgentId, sessionId, deletes);
        if (delMaxUpd > maxSettledUpdatedSeq) {
          maxSettledUpdatedSeq = delMaxUpd;
        }
      }

      if (entries.length > 0) {
        const ownerUserId = this.resolveIndexOwnerUserId(trimmedAgentId);
        if (ownerUserId !== null) {
          for (const rec of entries) {
            const settled = this.indexSingleSettledEntry({
              ownerUserId,
              agentId: trimmedAgentId,
              sessionId,
              generation,
              seq: Number(rec.seq),
              entryId: rec.entryId,
              entryKind: rec.entryKind,
              bodyBytes: rec.body,
            });
            if (settled) {
              const updNum = Number(rec.updatedSeq);
              if (updNum > maxSettledUpdatedSeq) {
                maxSettledUpdatedSeq = updNum;
              }
            }
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO fts_stream_watermarks (agent_id, session_id, generation, last_updated_seq)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(agent_id, session_id) DO UPDATE SET
             generation = excluded.generation,
             last_updated_seq = excluded.last_updated_seq`,
        )
        .run(trimmedAgentId, sessionId, generation, maxSettledUpdatedSeq);
    });
  }

  private handleLedgerMutation(event: TranscriptLedgerMutationEvent): void {
    try {
      if (event.kind === "rows") {
        this.handleRowsMutation(
          event.agentId,
          event.sessionId,
          event.generation,
          event.entries,
          event.deletes,
        );
      } else if (event.kind === "cleared") {
        this.onStartFresh({
          agentId: event.agentId,
          sessionId: event.sessionId,
          newGeneration: event.newGeneration,
        });
      }
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.healCorruptDatabaseNow();
        return;
      }
      throw err;
    }
  }

  public rebindAgentOwner(agentId: string, ownerUserId: string | number): void {
    if (this.closed) return;
    const trimmedAgentId = agentId.trim();
    const canonicalUserId = String(ownerUserId).trim();
    if (!trimmedAgentId || !canonicalUserId) return;

    this.withTransaction(() => {
      this.db
        .prepare("UPDATE fts_messages_meta SET user_id = ? WHERE agent_id = ?")
        .run(canonicalUserId, trimmedAgentId);
      this.db
        .prepare("UPDATE fts_files_meta SET user_id = ? WHERE agent_id = ?")
        .run(canonicalUserId, trimmedAgentId);
    });
  }

  public onRollBack(params: FtsSearchRollBackParams): void {
    if (this.closed) return;
    const trimmedAgentId = params.agentId.trim();
    if (!trimmedAgentId) return;
    const hasSessionScope = params.sessionId !== undefined && params.sessionId !== null;
    const sessionId = hasSessionScope ? normalizeGrokBotSessionId(params.sessionId) : "";

    this.withTransaction(() => {
      if (Array.isArray(params.deletedEntryIds) && params.deletedEntryIds.length > 0) {
        if (hasSessionScope) {
          const delMsg = this.db.prepare(
            "DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ?",
          );
          const delFile = this.db.prepare(
            "DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND entry_id = ?",
          );
          for (const rawId of params.deletedEntryIds) {
            const id = String(rawId ?? "").trim();
            if (!id) continue;
            delMsg.run(trimmedAgentId, sessionId, id);
            delFile.run(trimmedAgentId, sessionId, id);
          }
        } else {
          const delMsg = this.db.prepare(
            "DELETE FROM fts_messages_meta WHERE agent_id = ? AND entry_id = ?",
          );
          const delFile = this.db.prepare(
            "DELETE FROM fts_files_meta WHERE agent_id = ? AND entry_id = ?",
          );
          for (const rawId of params.deletedEntryIds) {
            const id = String(rawId ?? "").trim();
            if (!id) continue;
            delMsg.run(trimmedAgentId, id);
            delFile.run(trimmedAgentId, id);
          }
        }
      }

      if (params.fromSeq !== undefined) {
        const floorSeq = Number(params.fromSeq);
        if (Number.isFinite(floorSeq) && floorSeq > 0) {
          if (hasSessionScope) {
            this.db
              .prepare(
                "DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ? AND seq >= ?",
              )
              .run(trimmedAgentId, sessionId, floorSeq);
            this.db
              .prepare(
                "DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ? AND seq >= ?",
              )
              .run(trimmedAgentId, sessionId, floorSeq);
          } else {
            this.db
              .prepare("DELETE FROM fts_messages_meta WHERE agent_id = ? AND seq >= ?")
              .run(trimmedAgentId, floorSeq);
            this.db
              .prepare("DELETE FROM fts_files_meta WHERE agent_id = ? AND seq >= ?")
              .run(trimmedAgentId, floorSeq);
          }
        }
      }
    });
  }

  public onStartFresh(params: FtsSearchStartFreshParams): void {
    if (this.closed) return;
    const trimmedAgentId = params.agentId.trim();
    if (!trimmedAgentId) return;
    const sessionId = normalizeGrokBotSessionId(params.sessionId);

    this.withTransaction(() => {
      this.db
        .prepare("DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ?")
        .run(trimmedAgentId, sessionId);
      this.db
        .prepare("DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ?")
        .run(trimmedAgentId, sessionId);

      if (
        typeof params.newGeneration === "number" &&
        Number.isInteger(params.newGeneration) &&
        params.newGeneration > 0
      ) {
        this.db
          .prepare(
            `INSERT INTO fts_stream_watermarks (agent_id, session_id, generation, last_updated_seq)
             VALUES (?, ?, ?, 0)
             ON CONFLICT(agent_id, session_id) DO UPDATE SET
               generation = excluded.generation,
               last_updated_seq = 0`,
          )
          .run(trimmedAgentId, sessionId, params.newGeneration);
      } else {
        this.db
          .prepare("DELETE FROM fts_stream_watermarks WHERE agent_id = ? AND session_id = ?")
          .run(trimmedAgentId, sessionId);
      }
    });
  }

  public onDeleteAgent(agentId: string): void {
    if (this.closed) return;
    const trimmedAgentId = agentId.trim();
    if (!trimmedAgentId) return;

    this.withTransaction(() => {
      this.db
        .prepare("DELETE FROM fts_messages_meta WHERE agent_id = ?")
        .run(trimmedAgentId);
      this.db
        .prepare("DELETE FROM fts_files_meta WHERE agent_id = ?")
        .run(trimmedAgentId);
      this.db
        .prepare("DELETE FROM fts_stream_watermarks WHERE agent_id = ?")
        .run(trimmedAgentId);
    });
    try {
      this.db.exec("PRAGMA incremental_vacuum(64);");
    } catch {
      // Ignore if auto_vacuum != INCREMENTAL
    }
  }

  private openReadOnlyLedgerHandle(): {
    readonly db: DatabaseSync;
    readonly shouldClose: boolean;
  } | null {
    if (this.ledgerDbPath === ":memory:") {
      const internalDb = (this.deps.ledgerDb as unknown as { db?: DatabaseSync }).db;
      if (internalDb && this.deps.ledgerDb.isOpen) {
        return { db: internalDb, shouldClose: false };
      }
      return null;
    }
    if (!fs.existsSync(this.ledgerDbPath)) {
      return null;
    }
    return {
      db: new DatabaseSync(this.ledgerDbPath, { readOnly: true }),
      shouldClose: true,
    };
  }

  public reconcileFromLedger(): void {
    if (this.closed) return;
    const ledgerHandle = this.openReadOnlyLedgerHandle();
    if (!ledgerHandle) {
      return;
    }

    try {
      const ledgerStreams = ledgerHandle.db
        .prepare(
          "SELECT agent_id, session_id, current_generation, last_updated_seq FROM transcript_streams",
        )
        .all() as unknown as LedgerStreamRow[];

      const activeStreamMap = new Map<string, LedgerStreamRow>();
      for (const s of ledgerStreams) {
        if (!s.agent_id) continue;
        if (this.resolveIndexOwnerUserId(s.agent_id) === null) continue;
        activeStreamMap.set(`${s.agent_id}\0${s.session_id ?? ""}`, s);
      }

      const existingIndexedStreams = this.db
        .prepare(
          `SELECT agent_id, session_id FROM fts_stream_watermarks
           UNION
           SELECT DISTINCT agent_id, session_id FROM fts_messages_meta
           UNION
           SELECT DISTINCT agent_id, session_id FROM fts_files_meta`,
        )
        .all() as Array<{ agent_id: string; session_id: string }>;

      const storedWatermarks = new Map<
        string,
        { generation: number; last_updated_seq: number }
      >();
      const wmRows = this.db
        .prepare(
          "SELECT agent_id, session_id, generation, last_updated_seq FROM fts_stream_watermarks",
        )
        .all() as Array<{
        agent_id: string;
        session_id: string;
        generation: number;
        last_updated_seq: number;
      }>;
      for (const wm of wmRows) {
        storedWatermarks.set(`${wm.agent_id}\0${wm.session_id}`, {
          generation: wm.generation,
          last_updated_seq: wm.last_updated_seq,
        });
      }

      const readStreamRowsStmt = ledgerHandle.db.prepare(
        `SELECT seq, entry_id, entry_kind, body, created_at_ms, updated_at_ms
         FROM server_transcript_rows
         WHERE agent_id = ? AND session_id = ? AND generation = ? AND deleted = 0
         ORDER BY seq ASC`,
      );

      this.withTransaction(() => {
        // 1. Purge orphaned or non-existent agent streams
        for (const s of existingIndexedStreams) {
          const key = `${s.agent_id}\0${s.session_id}`;
          if (!activeStreamMap.has(key)) {
            this.db
              .prepare("DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ?")
              .run(s.agent_id, s.session_id);
            this.db
              .prepare("DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ?")
              .run(s.agent_id, s.session_id);
            this.db
              .prepare("DELETE FROM fts_stream_watermarks WHERE agent_id = ? AND session_id = ?")
              .run(s.agent_id, s.session_id);
          }
        }

        // 2. Incrementally rebuild streams whose generation or last_updated_seq drifted
        for (const [key, stream] of activeStreamMap.entries()) {
          const wm = storedWatermarks.get(key);
          const ownerUserId = this.resolveIndexOwnerUserId(stream.agent_id);
          if (ownerUserId === null) continue;

          if (
            wm &&
            wm.generation === stream.current_generation &&
            wm.last_updated_seq === stream.last_updated_seq
          ) {
            // Ensure tenant ownership tag matches current binding
            this.db
              .prepare(
                "UPDATE fts_messages_meta SET user_id = ? WHERE agent_id = ? AND session_id = ? AND user_id != ?",
              )
              .run(ownerUserId, stream.agent_id, stream.session_id, ownerUserId);
            this.db
              .prepare(
                "UPDATE fts_files_meta SET user_id = ? WHERE agent_id = ? AND session_id = ? AND user_id != ?",
              )
              .run(ownerUserId, stream.agent_id, stream.session_id, ownerUserId);
            continue;
          }

          this.db
            .prepare("DELETE FROM fts_messages_meta WHERE agent_id = ? AND session_id = ?")
            .run(stream.agent_id, stream.session_id);
          this.db
            .prepare("DELETE FROM fts_files_meta WHERE agent_id = ? AND session_id = ?")
            .run(stream.agent_id, stream.session_id);

          const rows = readStreamRowsStmt.all(
            stream.agent_id,
            stream.session_id,
            stream.current_generation,
          ) as unknown as LedgerRawTranscriptRow[];

          for (const row of rows) {
            const bodyBytes =
              row.body instanceof Uint8Array
                ? row.body
                : new Uint8Array(Buffer.from(row.body as unknown as ArrayBuffer));
            this.indexSingleSettledEntry({
              ownerUserId,
              agentId: stream.agent_id,
              sessionId: stream.session_id,
              generation: stream.current_generation,
              seq: Number(row.seq),
              entryId: row.entry_id,
              entryKind: row.entry_kind,
              bodyBytes,
              fallbackTimestampMs: row.updated_at_ms ?? row.created_at_ms,
            });
          }

          this.db
            .prepare(
              `INSERT INTO fts_stream_watermarks (agent_id, session_id, generation, last_updated_seq)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(agent_id, session_id) DO UPDATE SET
                 generation = excluded.generation,
                 last_updated_seq = excluded.last_updated_seq`,
            )
            .run(
              stream.agent_id,
              stream.session_id,
              stream.current_generation,
              stream.last_updated_seq,
            );
        }
      });
    } finally {
      if (ledgerHandle.shouldClose) {
        try {
          ledgerHandle.db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  }

  public rebuildFromLedger(): void {
    if (this.closed) return;
    this.withTransaction(() => {
      this.db.prepare("DELETE FROM fts_messages_meta").run();
      this.db.prepare("DELETE FROM fts_files_meta").run();
      this.db.prepare("DELETE FROM fts_stream_watermarks").run();
      if (this.fts5Enabled) {
        this.db.exec("INSERT INTO fts_messages(fts_messages) VALUES ('rebuild');");
        this.db.exec("INSERT INTO fts_files(fts_files) VALUES ('rebuild');");
      }
    });
    this.reconcileFromLedger();
  }

  public searchTranscripts(
    req: Record<string, unknown>,
    principal: AuthenticatedPrincipal,
    _ctx?: ConnectHandlerContext,
  ): SearchGrokBotTranscriptsResult {
    if (this.closed) {
      throw ConnectRpcError.unavailable("FTS search controller is closed");
    }
    if (!principal || (typeof principal.userId !== "number" && typeof principal.userId !== "string")) {
      throw ConnectRpcError.unauthenticated("missing authenticated principal");
    }

    const callerUserId = String(principal.userId).trim();
    if (!callerUserId) {
      throw ConnectRpcError.unauthenticated("invalid authenticated principal userId");
    }

    const requestObj = isPlainObject(req) ? req : (req as Record<string, unknown>);
    const target = parseSearchTarget(requestObj?.target);

    const rawQueryInput = requestObj?.query;
    if (
      rawQueryInput !== undefined &&
      rawQueryInput !== null &&
      typeof rawQueryInput !== "string"
    ) {
      throw ConnectRpcError.invalidArgument("SearchGrokBotTranscripts query must be a string");
    }
    const rawQuery = typeof rawQueryInput === "string" ? rawQueryInput : "";
    if (rawQuery.length > MAX_SEARCH_QUERY_CHARS) {
      throw ConnectRpcError.invalidArgument(
        `SearchGrokBotTranscripts query exceeds maximum length (${MAX_SEARCH_QUERY_CHARS})`,
      );
    }
    const normalizedQuery = rawQuery.replaceAll("\0", "").normalize("NFKC").trim();

    // Validate & normalize `limit` (`0` -> `DEFAULT_SEARCH_LIMIT = 50`, positive clamped to `[1, maxLimit]`)
    const rawLimit = requestObj?.limit ?? 0;
    let parsedLimit: number;
    if (typeof rawLimit === "number") {
      parsedLimit = rawLimit;
    } else if (typeof rawLimit === "bigint") {
      parsedLimit = Number(rawLimit);
    } else if (typeof rawLimit === "string" && /^\d+$/.test(rawLimit.trim())) {
      parsedLimit = Number.parseInt(rawLimit.trim(), 10);
    } else {
      throw ConnectRpcError.invalidArgument("SearchGrokBotTranscripts limit must be a uint32");
    }
    if (!Number.isInteger(parsedLimit) || parsedLimit < 0) {
      throw ConnectRpcError.invalidArgument(
        "SearchGrokBotTranscripts limit must be a non-negative integer",
      );
    }
    const effectiveLimit =
      parsedLimit === 0 ? this.defaultLimit : Math.min(Math.max(1, parsedLimit), this.maxLimit);

    // Optional `agent_id` scope & cross-tenant probe protection
    const rawAgentId = requestObj?.agentId ?? requestObj?.agent_id;
    if (rawAgentId !== undefined && rawAgentId !== null && typeof rawAgentId !== "string") {
      throw ConnectRpcError.invalidArgument("SearchGrokBotTranscripts agent_id must be a string");
    }
    const trimmedAgentId = typeof rawAgentId === "string" ? rawAgentId.trim() : "";
    let explicitAgentKnown = true;
    if (trimmedAgentId.length > 0) {
      explicitAgentKnown = this.assertCallerAllowedForExplicitAgentFilter(
        callerUserId,
        trimmedAgentId,
      );
    }

    // Optional `before_seq` ceiling
    const rawBeforeSeq = requestObj?.beforeSeq ?? requestObj?.before_seq;
    let beforeSeqBig: bigint | null = null;
    if (rawBeforeSeq !== undefined && rawBeforeSeq !== null) {
      try {
        if (typeof rawBeforeSeq === "bigint") {
          beforeSeqBig = rawBeforeSeq;
        } else if (typeof rawBeforeSeq === "number") {
          if (!Number.isInteger(rawBeforeSeq) || rawBeforeSeq < 0) {
            throw new Error("negative");
          }
          beforeSeqBig = BigInt(rawBeforeSeq);
        } else if (typeof rawBeforeSeq === "string" && /^\d+$/.test(rawBeforeSeq.trim())) {
          beforeSeqBig = BigInt(rawBeforeSeq.trim());
        } else {
          throw new Error("invalid");
        }
      } catch {
        throw ConnectRpcError.invalidArgument(
          "SearchGrokBotTranscripts before_seq must be a non-negative uint64",
        );
      }
      if (beforeSeqBig < 0n) {
        throw ConnectRpcError.invalidArgument(
          "SearchGrokBotTranscripts before_seq must be non-negative",
        );
      }
    }

    const queryHash = hashNormalizedQuery(normalizedQuery);
    const beforeSeqTokenStr = beforeSeqBig !== null ? beforeSeqBig.toString() : "";

    // Always validate `continuation` first so tampered/cross-tenant cursors fail even on empty queries
    const rawContinuation = requestObj?.continuation;
    let cursor: { readonly ts: number; readonly id: number } | null = null;
    if (rawContinuation !== undefined && rawContinuation !== null) {
      if (typeof rawContinuation !== "string") {
        throw ConnectRpcError.invalidArgument(
          "SearchGrokBotTranscripts continuation must be a string",
        );
      }
      cursor = verifyContinuationCursor(this.deps.config.jwtSecret, rawContinuation, {
        userId: callerUserId,
        target,
        queryHash,
        agentId: trimmedAgentId,
        beforeSeq: beforeSeqTokenStr,
      });
    }

    if (
      normalizedQuery.length === 0 ||
      (beforeSeqBig !== null && beforeSeqBig === 0n) ||
      (trimmedAgentId.length > 0 && !explicitAgentKnown)
    ) {
      return {
        messageMatches: [],
        fileMatches: [],
        complete: true,
      };
    }

    const sqlAgentFilter: string | null = trimmedAgentId.length > 0 ? trimmedAgentId : null;
    const sqlBeforeSeq: number | bigint | null =
      beforeSeqBig === null || beforeSeqBig > MAX_SQLITE_INT64
        ? null
        : beforeSeqBig <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(beforeSeqBig)
          : beforeSeqBig;

    try {
      return this.executeSearchWithRetryOnce({
        callerUserId,
        target,
        normalizedQuery,
        queryHash,
        effectiveLimit,
        trimmedAgentId,
        beforeSeqTokenStr,
        sqlAgentFilter,
        sqlBeforeSeq,
        cursor,
      });
    } catch (err) {
      if (err instanceof ConnectRpcError) {
        throw err;
      }
      throw ConnectRpcError.internal(
        `FTS search failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  private executeSearchWithRetryOnce(params: {
    readonly callerUserId: string;
    readonly target: 1 | 2;
    readonly normalizedQuery: string;
    readonly queryHash: string;
    readonly effectiveLimit: number;
    readonly trimmedAgentId: string;
    readonly beforeSeqTokenStr: string;
    readonly sqlAgentFilter: string | null;
    readonly sqlBeforeSeq: number | bigint | null;
    readonly cursor: { readonly ts: number; readonly id: number } | null;
  }): SearchGrokBotTranscriptsResult {
    try {
      return params.target === SEARCH_TARGET_MESSAGES
        ? this.queryMessageTarget(params)
        : this.queryFileTarget(params);
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.healCorruptDatabaseNow();
        return params.target === SEARCH_TARGET_MESSAGES
          ? this.queryMessageTarget(params)
          : this.queryFileTarget(params);
      }
      throw err;
    }
  }

  private queryMessageTarget(params: {
    readonly callerUserId: string;
    readonly target: 1 | 2;
    readonly normalizedQuery: string;
    readonly queryHash: string;
    readonly effectiveLimit: number;
    readonly trimmedAgentId: string;
    readonly beforeSeqTokenStr: string;
    readonly sqlAgentFilter: string | null;
    readonly sqlBeforeSeq: number | bigint | null;
    readonly cursor: { readonly ts: number; readonly id: number } | null;
  }): SearchGrokBotTranscriptsResult {
    const terms = extractSearchTerms(params.normalizedQuery);
    const ftsMatch = this.fts5Enabled ? buildFtsMatchQuery(params.normalizedQuery) : null;

    if (!ftsMatch && terms.length === 0) {
      return { messageMatches: [], fileMatches: [], complete: true };
    }

    const fetchBatch = (
      cursorTs: number | null,
      cursorId: number | null,
      limit: number,
    ): RawMessageMatchDbRow[] => {
      if (ftsMatch) {
        return this.db
          .prepare(
            `SELECT
               m.id,
               m.agent_id,
               m.entry_id,
               m.seq,
               m.role,
               m.timestamp_ms,
               snippet(fts_messages, 0, '', '', '\u2026 ', ${SNIPPET_CONTEXT_TOKENS}) AS raw_snippet
             FROM fts_messages
             JOIN fts_messages_meta m ON m.id = fts_messages.rowid
             WHERE fts_messages MATCH ?
               AND m.user_id = ?
               AND (? IS NULL OR m.agent_id = ?)
               AND (? IS NULL OR m.seq < ?)
               AND (? IS NULL OR m.timestamp_ms < ? OR (m.timestamp_ms = ? AND m.id < ?))
             ORDER BY m.timestamp_ms DESC, m.id DESC
             LIMIT ?`,
          )
          .all(
            ftsMatch,
            params.callerUserId,
            params.sqlAgentFilter,
            params.sqlAgentFilter,
            params.sqlBeforeSeq,
            params.sqlBeforeSeq,
            cursorTs,
            cursorTs,
            cursorTs,
            cursorId,
            limit,
          ) as unknown as RawMessageMatchDbRow[];
      }

      const termPredicates = terms
        .map(() => "instr(lower(m.body), lower(?)) > 0")
        .join(" AND ");
      return this.db
        .prepare(
          `SELECT
             m.id,
             m.agent_id,
             m.entry_id,
             m.seq,
             m.role,
             m.timestamp_ms,
             m.body
           FROM fts_messages_meta m
           WHERE m.user_id = ?
             AND (${termPredicates})
             AND (? IS NULL OR m.agent_id = ?)
             AND (? IS NULL OR m.seq < ?)
             AND (? IS NULL OR m.timestamp_ms < ? OR (m.timestamp_ms = ? AND m.id < ?))
           ORDER BY m.timestamp_ms DESC, m.id DESC
           LIMIT ?`,
        )
        .all(
          params.callerUserId,
          ...terms,
          params.sqlAgentFilter,
          params.sqlAgentFilter,
          params.sqlBeforeSeq,
          params.sqlBeforeSeq,
          cursorTs,
          cursorTs,
          cursorTs,
          cursorId,
          limit,
        ) as unknown as RawMessageMatchDbRow[];
    };

    const collected: Array<{
      readonly rowId: number;
      readonly rowTs: number;
      readonly wire: GrokBotTranscriptMessageMatchWire;
    }> = [];
    const seenAgentEntry = new Set<string>();
    let scanTs: number | null = params.cursor ? params.cursor.ts : null;
    let scanId: number | null = params.cursor ? params.cursor.id : null;
    const batchSize = params.effectiveLimit + 1;

    while (collected.length <= params.effectiveLimit) {
      const rawBatch = fetchBatch(scanTs, scanId, batchSize);
      for (const row of rawBatch) {
        if (!row.agent_id || !row.entry_id) continue;
        if (!this.isAgentVisibleToCaller(params.callerUserId, row.agent_id)) {
          continue;
        }
        const dedupeKey = `${row.agent_id}\n${row.entry_id}`;
        if (seenAgentEntry.has(dedupeKey)) {
          continue;
        }
        seenAgentEntry.add(dedupeKey);

        const snippet = ftsMatch
          ? flattenSnippet(typeof row.raw_snippet === "string" ? row.raw_snippet : "")
          : buildFallbackSubstringSnippet(typeof row.body === "string" ? row.body : "", terms);
        if (snippet.length === 0) {
          continue;
        }
        const tsNum = Number(row.timestamp_ms);
        collected.push({
          rowId: Number(row.id),
          rowTs: tsNum,
          wire: {
            agentId: row.agent_id,
            entryId: row.entry_id,
            seq: BigInt(row.seq),
            role: row.role === "user" ? "user" : "assistant",
            timestampMs: BigInt(tsNum),
            snippet,
          },
        });
        if (collected.length > params.effectiveLimit) {
          break;
        }
      }
      if (rawBatch.length < batchSize || collected.length > params.effectiveLimit) {
        break;
      }
      const lastRaw = rawBatch[rawBatch.length - 1]!;
      scanTs = Number(lastRaw.timestamp_ms);
      scanId = Number(lastRaw.id);
    }

    if (collected.length <= params.effectiveLimit) {
      return {
        messageMatches: collected.map((c) => c.wire),
        fileMatches: [],
        complete: true,
      };
    }

    const page = collected.slice(0, params.effectiveLimit);
    const tail = page[page.length - 1]!;
    const continuation = signContinuationCursor(this.deps.config.jwtSecret, {
      v: 1,
      u: params.callerUserId,
      t: SEARCH_TARGET_MESSAGES,
      qh: params.queryHash,
      a: params.trimmedAgentId,
      b: params.beforeSeqTokenStr,
      ts: tail.rowTs,
      id: tail.rowId,
    });
    return {
      messageMatches: page.map((c) => c.wire),
      fileMatches: [],
      complete: false,
      continuation,
    };
  }

  private queryFileTarget(params: {
    readonly callerUserId: string;
    readonly target: 1 | 2;
    readonly normalizedQuery: string;
    readonly queryHash: string;
    readonly effectiveLimit: number;
    readonly trimmedAgentId: string;
    readonly beforeSeqTokenStr: string;
    readonly sqlAgentFilter: string | null;
    readonly sqlBeforeSeq: number | bigint | null;
    readonly cursor: { readonly ts: number; readonly id: number } | null;
  }): SearchGrokBotTranscriptsResult {
    const terms = extractSearchTerms(params.normalizedQuery);
    const ftsMatch = this.fts5Enabled ? buildFtsMatchQuery(params.normalizedQuery) : null;

    if (!ftsMatch && terms.length === 0) {
      return { messageMatches: [], fileMatches: [], complete: true };
    }

    const fetchBatch = (
      cursorTs: number | null,
      cursorId: number | null,
      limit: number,
    ): RawFileMatchDbRow[] => {
      if (ftsMatch) {
        return this.db
          .prepare(
            `SELECT
               m.id,
               m.agent_id,
               m.entry_id,
               m.file_name,
               m.ext,
               m.mime,
               m.kind,
               m.timestamp_ms,
               m.width,
               m.height,
               m.source
             FROM fts_files
             JOIN fts_files_meta m ON m.id = fts_files.rowid
             WHERE fts_files MATCH ?
               AND m.user_id = ?
               AND (? IS NULL OR m.agent_id = ?)
               AND (? IS NULL OR m.seq < ?)
               AND (? IS NULL OR m.timestamp_ms < ? OR (m.timestamp_ms = ? AND m.id < ?))
             ORDER BY m.timestamp_ms DESC, m.id DESC
             LIMIT ?`,
          )
          .all(
            ftsMatch,
            params.callerUserId,
            params.sqlAgentFilter,
            params.sqlAgentFilter,
            params.sqlBeforeSeq,
            params.sqlBeforeSeq,
            cursorTs,
            cursorTs,
            cursorTs,
            cursorId,
            limit,
          ) as unknown as RawFileMatchDbRow[];
      }

      const termPredicates = terms
        .map(() => "instr(lower(m.file_name), lower(?)) > 0")
        .join(" AND ");
      return this.db
        .prepare(
          `SELECT
             m.id,
             m.agent_id,
             m.entry_id,
             m.file_name,
             m.ext,
             m.mime,
             m.kind,
             m.timestamp_ms,
             m.width,
             m.height,
             m.source
           FROM fts_files_meta m
           WHERE m.user_id = ?
             AND (${termPredicates})
             AND (? IS NULL OR m.agent_id = ?)
             AND (? IS NULL OR m.seq < ?)
             AND (? IS NULL OR m.timestamp_ms < ? OR (m.timestamp_ms = ? AND m.id < ?))
           ORDER BY m.timestamp_ms DESC, m.id DESC
           LIMIT ?`,
        )
        .all(
          params.callerUserId,
          ...terms,
          params.sqlAgentFilter,
          params.sqlAgentFilter,
          params.sqlBeforeSeq,
          params.sqlBeforeSeq,
          cursorTs,
          cursorTs,
          cursorTs,
          cursorId,
          limit,
        ) as unknown as RawFileMatchDbRow[];
    };

    const collected: Array<{
      readonly rowId: number;
      readonly rowTs: number;
      readonly wire: GrokBotTranscriptFileMatchWire;
    }> = [];
    const seenAgentEntry = new Set<string>();
    let scanTs: number | null = params.cursor ? params.cursor.ts : null;
    let scanId: number | null = params.cursor ? params.cursor.id : null;
    const batchSize = params.effectiveLimit + 1;

    while (collected.length <= params.effectiveLimit) {
      const rawBatch = fetchBatch(scanTs, scanId, batchSize);
      for (const row of rawBatch) {
        if (!row.agent_id || !row.entry_id || !row.file_name) continue;
        if (!this.isAgentVisibleToCaller(params.callerUserId, row.agent_id)) {
          continue;
        }
        const dedupeKey = `${row.agent_id}\n${row.entry_id}`;
        if (seenAgentEntry.has(dedupeKey)) {
          continue;
        }
        seenAgentEntry.add(dedupeKey);

        const tsNum = Number(row.timestamp_ms);
        const safeMime = normalizeMime(row.mime);
        const safeSource = sanitizeAttachmentSourceUrl(row.source);
        const safeWidth = wholePositiveDimension(row.width);
        const safeHeight = wholePositiveDimension(row.height);

        collected.push({
          rowId: Number(row.id),
          rowTs: tsNum,
          wire: {
            agentId: row.agent_id,
            entryId: row.entry_id,
            fileName: sanitizeMediaFileName(row.file_name, undefined) || row.file_name,
            ext: typeof row.ext === "string" ? row.ext.toLowerCase() : "",
            ...(safeMime ? { mime: safeMime } : {}),
            kind: normalizeStoredAttachmentKind(row.kind),
            timestampMs: BigInt(tsNum),
            ...(safeWidth !== null ? { width: safeWidth } : {}),
            ...(safeHeight !== null ? { height: safeHeight } : {}),
            ...(safeSource !== null ? { source: safeSource } : {}),
          },
        });
        if (collected.length > params.effectiveLimit) {
          break;
        }
      }
      if (rawBatch.length < batchSize || collected.length > params.effectiveLimit) {
        break;
      }
      const lastRaw = rawBatch[rawBatch.length - 1]!;
      scanTs = Number(lastRaw.timestamp_ms);
      scanId = Number(lastRaw.id);
    }

    if (collected.length <= params.effectiveLimit) {
      return {
        messageMatches: [],
        fileMatches: collected.map((c) => c.wire),
        complete: true,
      };
    }

    const page = collected.slice(0, params.effectiveLimit);
    const tail = page[page.length - 1]!;
    const continuation = signContinuationCursor(this.deps.config.jwtSecret, {
      v: 1,
      u: params.callerUserId,
      t: SEARCH_TARGET_FILES,
      qh: params.queryHash,
      a: params.trimmedAgentId,
      b: params.beforeSeqTokenStr,
      ts: tail.rowTs,
      id: tail.rowId,
    });
    return {
      messageMatches: [],
      fileMatches: page.map((c) => c.wire),
      complete: false,
      continuation,
    };
  }

  public registerOntoDispatcher(
    target: DispatcherOrServerTarget,
    options?: RegisterOntoDispatcherOptions,
  ): void {
    const hasNestedDispatcher =
      isPlainObject(target) || typeof target === "object"
        ? "dispatcher" in target &&
          Boolean((target as { dispatcher?: ConnectRpcDispatcher }).dispatcher)
        : false;

    const dispatcher: ConnectRpcDispatcher = hasNestedDispatcher
      ? (target as { dispatcher: ConnectRpcDispatcher }).dispatcher
      : (target as ConnectRpcDispatcher);

    const targetAuth = hasNestedDispatcher
      ? (target as { auth?: Pick<PkceAuthController, "authenticateRequest"> }).auth
      : undefined;

    const directAuthenticator: RequestAuthenticatorFn | undefined =
      options?.authenticateRequest ??
      (options?.auth ? (req) => options.auth!.authenticateRequest(req) : undefined) ??
      this.deps.authenticateRequest ??
      (this.deps.auth ? (req) => this.deps.auth!.authenticateRequest(req) : undefined) ??
      (targetAuth ? (req) => targetAuth.authenticateRequest(req) : undefined);

    const mutableDispatcher = dispatcher as {
      unary?: Record<string, ConnectUnaryHandler>;
      implementedReadMethods?: Set<string>;
    };
    if (!mutableDispatcher.unary) {
      mutableDispatcher.unary = {};
    }
    if (mutableDispatcher.implementedReadMethods instanceof Set) {
      mutableDispatcher.implementedReadMethods.add(SEARCH_TRANSCRIPTS_FULL_KEY);
      mutableDispatcher.implementedReadMethods.add(SEARCH_TRANSCRIPTS_METHOD_NAME);
    }

    const methodDesc = lookupRpcMethod(
      GROK_BOT_SERVICE_FULL_NAME,
      SEARCH_TRANSCRIPTS_METHOD_NAME,
    );

    mutableDispatcher.unary[SEARCH_TRANSCRIPTS_FULL_KEY] = async (reqMsg, ctx) => {
      let principal: AuthenticatedPrincipal | null = null;

      if (directAuthenticator) {
        principal = directAuthenticator(ctx.req);
      } else {
        const defaultOwnerIdNum =
          Number.parseInt(String(this.deps.getDefaultOwnerUserId()), 10) || 1;
        const bearer = extractBearerToken(ctx.req);
        if (!bearer) {
          throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
        }
        if (dispatcher.authorizeFallback) {
          await dispatcher.authorizeFallback(ctx.req);
          const decoded = decodeJwtPayloadUnverified(bearer);
          if (decoded) {
            principal = principalFromVerifiedJwtClaims(
              decoded.header,
              decoded.payload,
              defaultOwnerIdNum,
            );
          }
        } else {
          principal = verifyHs256AccessTokenStandalone(
            bearer,
            this.deps.config.jwtSecret,
            defaultOwnerIdNum,
          );
        }
      }

      if (!principal) {
        throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
      }

      const result = this.searchTranscripts(
        reqMsg as unknown as Record<string, unknown>,
        principal,
        ctx,
      );
      const OutputMessageCtor = ctx.method?.O ?? methodDesc?.O;
      if (!OutputMessageCtor) {
        throw ConnectRpcError.internal(
          "SearchGrokBotTranscripts response message descriptor missing",
        );
      }
      return new OutputMessageCtor(result as PartialMessage<AnyMessage>);
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.resolvedIndexDbKey && activeFtsByDbPath.get(this.resolvedIndexDbKey) === this) {
      activeFtsByDbPath.delete(this.resolvedIndexDbKey);
    }
    try {
      this.unsubscribeLedger?.();
    } catch {
      // Ignore listener cleanup errors
    }
    this.unsubscribeLedger = undefined;
    try {
      this.db?.close();
    } catch {
      // Ignore close error
    }
  }
}

/**
 * Initializes `${dataDir}/fts-search.db`, runs cold-boot ledger reconciliation,
 * subscribes to live `ServerTranscriptLedgerDb` mutations, and optionally binds
 * `aiserver.v1.GrokBotService/SearchGrokBotTranscripts` onto `registerUnary` or a `ConnectRpcDispatcher`.
 */
export function registerFtsSearchController(
  deps: FtsSearchControllerDeps,
  registerUnaryOrDispatcher?: RegisterUnaryRpcFn | DispatcherOrServerTarget,
): FtsSearchController {
  const controller = new SqliteFtsSearchController(deps);
  if (typeof registerUnaryOrDispatcher === "function") {
    registerUnaryOrDispatcher(
      GROK_BOT_SERVICE_FULL_NAME,
      SEARCH_TRANSCRIPTS_METHOD_NAME,
      (req, principal, ctx) => controller.searchTranscripts(req, principal, ctx),
    );
  } else if (registerUnaryOrDispatcher) {
    controller.registerOntoDispatcher(registerUnaryOrDispatcher);
  }
  return controller;
}
