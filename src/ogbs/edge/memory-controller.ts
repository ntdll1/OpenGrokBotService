import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import {
  assertSafePosixSegment,
  BlobOwnershipStore,
  sanitizeAttachmentBasename,
  signPresignedBlobHttpUrl,
} from "../box/remote-file-and-store-bridge.ts";
import type { RemoteFileAndStoreBridge } from "../box/remote-file-and-store-bridge.ts";
import type { OpenGrokBotConfig } from "../config.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import { ConnectCode, ConnectRpcError } from "../proto/connect-framing.ts";
import type {
  ConnectHandlerContext,
  ConnectRpcDispatcher,
  ConnectUnaryHandler,
} from "../proto/connect-framing.ts";
import type {
  PublishAgentStateChangedInput,
  WatchGrokBotTranscriptsHub,
} from "../transcript-watch/watch-transcripts-hub.ts";
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";

const GROK_BOT_SERVICE_NAME = "aiserver.v1.GrokBotService";

const DEFAULT_SYNTHESIS_DEBOUNCE_MS = 15_000;
const DEFAULT_SYNTHESIS_DEADLINE_MS = 90_000;
const DEFAULT_SYNTHESIS_POLL_INTERVAL_MS = 3_600_000;
const DEFAULT_SYNTHESIS_RETRY_ATTEMPTS = 3;
const DEFAULT_PRESIGNED_BLOB_TTL_MS = 15 * 60 * 1000;
const MAX_AGENT_FILE_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB client-aligned cap
const MEMORY_MAX_CONTENT_LENGTH = 500;
const MEMORY_NOTE_PREFIX = "[note] ";

const GROK_BOT_SKILL_FILES_SCOPE_LIBRARY = 1;
const GROK_BOT_AGENT_FILE_STORE_USER = 2;
const GROK_BOT_ATTACHMENT_READ_OUTCOME_STORE = 1;
const GROK_BOT_ATTACHMENT_READ_OUTCOME_NOT_IN_STORE = 2;
const GROK_BOT_SKILL_REVISION_AUTHOR_BOT = 1;
const GROK_BOT_SKILL_REVISION_AUTHOR_PERSON = 2;

const MEMORY_PROFILE_HEADER = [
  "# About the user",
  "",
  "<!-- Enduring facts: who the user is, how to address them, lasting preferences.",
  "     Kept in mind every turn. Safe to read, grep, and edit.",
  '     One fact per line, as "- (YYYY-MM-DD) <fact>". -->',
  "",
].join("\n");

const MEMORY_LOG_HEADER = [
  "# Memory log",
  "",
  '<!-- Dated facts, one per line as "- (YYYY-MM-DD) <fact>". Safe to read, grep, and edit. -->',
  "",
].join("\n");

const MEMORY_FACT_LINE = /^-\s+\((\d{4}-\d{2}-\d{2})\)\s+(.+?)\s*$/;

const TRIVIAL_EXCHANGES = new Set<string>([
  "hi",
  "hello",
  "hey",
  "yo",
  "ok",
  "okay",
  "k",
  "kk",
  "thanks",
  "thank you",
  "thx",
  "ty",
  "yes",
  "no",
  "yep",
  "nope",
  "cool",
  "nice",
  "great",
  "good",
  "got it",
  "sure",
  "sounds good",
  "ack",
  "ping",
  "bye",
]);

const DEFAULT_MARKETPLACE = {
  marketplaceId: 1n,
  displayName: "Local Bot Skills",
  description: "OpenGrokBotService Skill Store",
} as const;

const RESERVED_AGENT_ROOT_ENTRIES = new Set<string>([
  "profile.json",
  "settings.json",
  "store.db",
  "store.db-wal",
  "store.db-shm",
  "agent.db",
  "memory",
  "bot-skills",
  "automations",
]);

/**
 * Compatible with both `GrokBotServiceAdapter`'s internal `registerUnary` helper
 * and a raw mutable `{ unary, implementedReadMethods }` `ConnectRpcDispatcher` bag.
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
  readonly unary?:
    | Readonly<Record<string, ConnectUnaryHandler>>
    | Record<string, ConnectUnaryHandler>;
  readonly implementedReadMethods?: ReadonlySet<string> | Set<string>;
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

export type UpdateStateToolActionInput =
  | {
      readonly target: "memory";
      readonly agentId: string;
      readonly action: "write" | "forget";
      readonly fact: string;
      readonly tier?: "profile" | "log" | "note";
      readonly scope?: "agent" | "user";
    }
  | {
      readonly target: "skill";
      readonly agentId: string;
      readonly action: "write" | "delete";
      readonly id?: string;
      readonly name?: string;
      readonly description?: string;
      readonly body?: string;
      readonly byBot?: boolean;
    };

export interface MemoryControllerDeps {
  readonly config: OpenGrokBotConfig;
  readonly auth: PkceAuthController;
  readonly host: BootedOpenSandHost;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  /** Verifies `principal.userId` owns `agentId`; throws `ConnectRpcError` (NotFound/PermissionDenied) otherwise. */
  readonly assertAgentOwnership: (agentId: string, principal: AuthenticatedPrincipal) => void;
  /** Returns all temporal `agentId`s owned by `userId` (used for `scope: "user"` Tag-8 fan-out & shard isolation). */
  readonly listOwnedAgentIds: (userId: number) => readonly string[];
  /** Resolves the owner `userId` for a known `agentId` (used by background synthesis / `UpdateState` hooks). */
  readonly resolveAgentOwnerUserId: (agentId: string) => number | undefined;
  /** Shared presigned blob infrastructure from `GrokBotServiceAdapter` / `RemoteFileAndStoreBridge`. */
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
  /** Optional synthesis retry attempts override (defaults to `3`). */
  readonly synthesisRetryAttempts?: number;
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
  /** Unified `UpdateState(target="memory" | "skill")` helper for Path B / ACP tool execution. */
  applyUpdateStateAction(
    input: UpdateStateToolActionInput,
  ): Promise<{ ok: boolean; message: string; id?: string }>;
  /** Tracks live subagent lifecycle & emits Tag-8 `subagents` / `subagent_activity` frames. */
  upsertRunningSubagent(
    agentId: string,
    subagent: RunningSubagentSnapshot,
    emitListChanged?: boolean,
  ): Promise<void>;
  removeRunningSubagent(agentId: string, subagentId: string): Promise<void>;
  close(): void;
}

interface ParsedMarkdownFact {
  readonly id: string;
  readonly content: string;
  readonly createdAt: number;
  readonly kind: "profile" | "log";
  readonly order: number;
  readonly filePath: string;
  readonly lineIndex: number;
}

interface SkillAuthorMeta {
  displayName: string;
  byBot: boolean;
  atMs: number;
}

interface SkillRevisionEntry {
  id: string;
  skill: string;
  atMs: number;
  byBot: boolean;
  content: string;
  description: string;
  resultVersion: string;
  created: boolean;
  rolledBack: boolean;
  authorDisplayName: string;
  replacedVersion: string;
  turnId?: string;
}

interface SkillFilesChangeEntry {
  id: string;
  atMs: number;
  line: string;
  paths: string[];
  snapshots?: Record<string, string | null>;
}

interface PersistedSkillMeta {
  id: string;
  name: string;
  description: string;
  sourceUrl?: string;
  updatedAtMs: number;
  lastUsedAtMs?: number;
  added?: SkillAuthorMeta;
  changed?: SkillAuthorMeta;
  revisions?: SkillRevisionEntry[];
  fileHistory?: SkillFilesChangeEntry[];
}

interface LoadedSkillRecord {
  id: string;
  name: string;
  description: string;
  body: string;
  rawContent: string;
  sourceUrl?: string;
  updatedAtMs: number;
  lastUsedAtMs?: number;
  added?: SkillAuthorMeta;
  changed?: SkillAuthorMeta;
  revisions: SkillRevisionEntry[];
  fileHistory: SkillFilesChangeEntry[];
  folderPath: string;
  skillFilePath: string;
}

interface PendingAgentFileUpload {
  readonly uploadToken: string;
  readonly blobKey: string;
  readonly ownerUserId: number;
  readonly agentId: string;
  readonly finalName: string;
  readonly expectedSizeBytes: number;
  readonly expectedSha256Hex: string;
  readonly contentType: string;
  readonly expiresAtMs: number;
}

interface PersistedFileMetaEntry {
  contentType?: string;
  etag?: string;
  updatedAtMs?: number;
  sentByPerson?: boolean;
  savedToFiles?: boolean;
}

interface PersistedLibraryOrder {
  key: string;
  archived: boolean;
}

export function normalizeMemoryContent(raw: string): string {
  const singleLine = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return singleLine.slice(0, MEMORY_MAX_CONTENT_LENGTH);
}

export function memoryDedupeKey(content: string): string {
  return normalizeMemoryContent(content).toLowerCase();
}

export function memoryIdFor(content: string): string {
  return crypto.createHash("sha1").update(memoryDedupeKey(content)).digest("hex").slice(0, 16);
}

export function isMemorableExchange(userMessage: string): boolean {
  const user = String(userMessage ?? "").trim();
  if (user.length === 0) return false;
  if (user.length > 40 || user.includes("?")) return true;
  const normalized = user
    .toLowerCase()
    .replace(/[\s!.…,~)\]]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 && !TRIVIAL_EXCHANGES.has(normalized);
}

function formatMemoryDate(createdAtMs: number): string {
  const safeMs = Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : Date.now();
  return new Date(safeMs).toISOString().slice(0, 10);
}

function writeFileAtomicSync(targetPath: string, content: string | Uint8Array): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, targetPath);
}

function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function guessMimeTypeFromFilename(fileName: string): string {
  const ext = path.posix.extname(fileName).toLowerCase();
  switch (ext) {
    case ".md":
      return "text/markdown";
    case ".txt":
    case ".log":
      return "text/plain";
    case ".json":
      return "application/json";
    case ".csv":
      return "text/csv";
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".html":
      return "text/html";
    default:
      return "application/octet-stream";
  }
}

function isProbablyUtf8Text(bytes: Buffer, fileName: string): boolean {
  const ext = path.posix.extname(fileName).toLowerCase();
  if (
    [
      ".md",
      ".txt",
      ".json",
      ".yaml",
      ".yml",
      ".toml",
      ".ts",
      ".tsx",
      ".js",
      ".mjs",
      ".cjs",
      ".py",
      ".sh",
      ".css",
      ".html",
      ".csv",
      ".xml",
    ].includes(ext)
  ) {
    return true;
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return false;
  }
  return true;
}

function parseMarkdownFactsFromDir(memoryDir: string): ParsedMarkdownFact[] {
  const results: ParsedMarkdownFact[] = [];
  let order = 0;

  const readLines = (filePath: string, kind: "profile" | "log") => {
    if (!fs.existsSync(filePath)) return;
    let raw = "";
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      return;
    }
    const lines = raw.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const match = MEMORY_FACT_LINE.exec(lines[idx]!);
      if (!match) continue;
      const content = normalizeMemoryContent(match[2] ?? "");
      if (!content) continue;
      const parsedDate = Date.parse(`${match[1]}T00:00:00Z`);
      results.push({
        id: memoryIdFor(content),
        content,
        createdAt: Number.isFinite(parsedDate) ? parsedDate : 0,
        kind,
        order: order++,
        filePath,
        lineIndex: idx,
      });
    }
  };

  readLines(path.join(memoryDir, "profile.md"), "profile");

  const logDir = path.join(memoryDir, "log");
  if (fs.existsSync(logDir)) {
    try {
      const logFiles = fs
        .readdirSync(logDir)
        .filter((f) => f.endsWith(".md"))
        .sort();
      for (const f of logFiles) {
        readLines(path.join(logDir, f), "log");
      }
    } catch {}
  }

  return results;
}

function readLearnedTimestampsSidecar(memoryDir: string): Record<string, number> {
  const p = path.join(memoryDir, ".dreaming", "learned-timestamps.json");
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
    const out: Record<string, number> = {};
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) {
          out[k] = Math.trunc(v);
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeLearnedTimestampsSidecar(memoryDir: string, map: Record<string, number>): void {
  const p = path.join(memoryDir, ".dreaming", "learned-timestamps.json");
  writeFileAtomicSync(p, JSON.stringify(map, null, 2));
}

function stampExplicitAndWriteMemoryDir(
  memoryDir: string,
  rawFact: string,
  tier: "profile" | "log" | "note",
  nowMs: number,
): { added: boolean; factId: string; normalized: string } {
  const trimmed = String(rawFact ?? "").trim();
  const body =
    tier === "note" && !trimmed.startsWith(MEMORY_NOTE_PREFIX)
      ? `${MEMORY_NOTE_PREFIX}${trimmed}`
      : trimmed;
  const normalized = normalizeMemoryContent(body);
  if (!normalized) {
    return { added: false, factId: "", normalized: "" };
  }
  const factId = memoryIdFor(normalized);
  const dedupe = memoryDedupeKey(normalized);
  const existing = parseMarkdownFactsFromDir(memoryDir).find(
    (f) => memoryDedupeKey(f.content) === dedupe,
  );

  const dreamingDir = path.join(memoryDir, ".dreaming");
  const explicitFile = path.join(dreamingDir, "explicit", `${factId}.memory`);
  const synthFile = path.join(dreamingDir, "synthesized", `${factId}.memory`);
  const tombstoneFile = path.join(dreamingDir, "tombstones", `${factId}.deleted`);

  fs.rmSync(tombstoneFile, { force: true });
  fs.rmSync(synthFile, { force: true });
  writeFileAtomicSync(explicitFile, "");

  if (existing) {
    return { added: false, factId, normalized: existing.content };
  }

  const isProfile = tier === "profile";
  const targetFile = isProfile
    ? path.join(memoryDir, "profile.md")
    : path.join(memoryDir, "log", `${formatMemoryDate(nowMs).slice(0, 7)}.md`);
  const header = isProfile ? MEMORY_PROFILE_HEADER : MEMORY_LOG_HEADER;
  let existingRaw = "";
  try {
    if (fs.existsSync(targetFile)) {
      existingRaw = fs.readFileSync(targetFile, "utf8");
    }
  } catch {}
  const base = existingRaw.length === 0 ? header : existingRaw;
  const sep = base.endsWith("\n") || base.length === 0 ? "" : "\n";
  const line = `- (${formatMemoryDate(nowMs)}) ${normalized}\n`;
  writeFileAtomicSync(targetFile, `${base}${sep}${line}`);

  const tsMap = readLearnedTimestampsSidecar(memoryDir);
  tsMap[factId] = nowMs;
  writeLearnedTimestampsSidecar(memoryDir, tsMap);

  return { added: true, factId, normalized };
}

function forgetFromMemoryDir(
  memoryDir: string,
  rawFact: string,
): { removed: boolean; factId: string; normalized: string } {
  const candidates = [normalizeMemoryContent(rawFact)];
  const trimmed = String(rawFact ?? "").trim();
  if (trimmed && !trimmed.startsWith(MEMORY_NOTE_PREFIX)) {
    candidates.push(normalizeMemoryContent(`${MEMORY_NOTE_PREFIX}${trimmed}`));
  }

  const all = parseMarkdownFactsFromDir(memoryDir);
  for (const cand of candidates) {
    if (!cand) continue;
    const id = memoryIdFor(cand);
    const hit = all.find((f) => f.id === id);
    if (!hit) continue;

    let raw = "";
    try {
      raw = fs.readFileSync(hit.filePath, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split("\n");
    lines.splice(hit.lineIndex, 1);
    writeFileAtomicSync(hit.filePath, lines.join("\n"));

    const dreamingDir = path.join(memoryDir, ".dreaming");
    fs.rmSync(path.join(dreamingDir, "explicit", `${hit.id}.memory`), { force: true });
    fs.rmSync(path.join(dreamingDir, "synthesized", `${hit.id}.memory`), { force: true });
    writeFileAtomicSync(path.join(dreamingDir, "tombstones", `${hit.id}.deleted`), "");

    const tsMap = readLearnedTimestampsSidecar(memoryDir);
    delete tsMap[hit.id];
    writeLearnedTimestampsSidecar(memoryDir, tsMap);

    return { removed: true, factId: hit.id, normalized: hit.content };
  }

  return {
    removed: false,
    factId: candidates[0] ? memoryIdFor(candidates[0]) : "",
    normalized: candidates[0] ?? "",
  };
}

function slugifySkillId(rawName: string): string {
  const cleaned = String(rawName ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `skill-${crypto.randomBytes(4).toString("hex")}`;
  }
  return cleaned;
}

function parseSkillMarkdownFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const normalized = String(raw ?? "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx < 0) {
    return { body: normalized.trim() };
  }
  const fm = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5).trim();
  let name: string | undefined;
  let description: string | undefined;
  for (const line of fm.split("\n")) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    let val = m[2]!.trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }
  return { name, description, body };
}

function formatSkillMarkdownFile(name: string, description: string, contentOrBody: string): string {
  const raw = String(contentOrBody ?? "");
  const trimmed = raw.trim();
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return raw.endsWith("\n") ? raw : `${raw}\n`;
  }
  const cleanName = name.replace(/[\r\n]+/g, " ").trim();
  const cleanDesc = description.replace(/[\r\n]+/g, " ").trim();
  return [
    "---",
    `name: ${JSON.stringify(cleanName)}`,
    `description: ${JSON.stringify(cleanDesc)}`,
    "---",
    "",
    trimmed,
    "",
  ].join("\n");
}

function assertSafeRelativeSubpath(rawRelPath: unknown, label = "path"): string {
  if (typeof rawRelPath !== "string") {
    throw ConnectRpcError.invalidArgument(`Invalid ${label}`);
  }
  const normalized = rawRelPath.replace(/\\/g, "/").trim().replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized === "..") {
    throw ConnectRpcError.invalidArgument(`${label} must be non-empty`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".skill-meta") || seg.startsWith(".files-meta")) {
      throw ConnectRpcError.invalidArgument(`Invalid ${label} segment in "${rawRelPath}"`);
    }
    if (/[\x00-\x1f\x7f]/.test(seg)) {
      throw ConnectRpcError.invalidArgument(`Control character in ${label}`);
    }
  }
  return segments.join("/");
}

function isRealpathInsideRoot(rootDir: string, targetPath: string): boolean {
  try {
    if (!fs.existsSync(rootDir) || !fs.existsSync(targetPath)) return false;
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetPath);
    return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

function pinIdentityKey(pin: any): string {
  const target = pin?.target;
  if (target && typeof target === "object" && typeof target.case === "string") {
    if (target.case === "page") {
      const p = target.value ?? {};
      const pageId =
        p?.page?.case === "canvasId"
          ? `canvas:${p.page.value}`
          : p?.page?.case === "documentId"
            ? `doc:${p.page.value}`
            : "";
      return `page:${String(p.storeId ?? "")}:${pageId}`;
    }
    if (target.case === "media") {
      const m = target.value ?? {};
      return `media:${String(m.kind ?? 0)}:${String(m.source ?? "")}:${String(m.name ?? "")}`;
    }
    return `${target.case}:${String(target.value ?? "")}`;
  }
  // Plain Connect-JSON decoded Message fallback
  if (pin?.page) {
    const p = pin.page;
    return `page:${String(p.storeId ?? "")}:${String(p.canvasId ?? p.documentId ?? "")}`;
  }
  if (pin?.media) {
    const m = pin.media;
    return `media:${String(m.kind ?? 0)}:${String(m.source ?? "")}:${String(m.name ?? "")}`;
  }
  if (pin?.externalDocKey) return `externalDocKey:${String(pin.externalDocKey)}`;
  if (pin?.appKey) return `appKey:${String(pin.appKey)}`;
  if (pin?.rowKey) return `rowKey:${String(pin.rowKey)}`;
  return JSON.stringify(pin ?? {});
}

function serializePinForDisk(pin: any): Record<string, unknown> {
  const pinnedAtMs =
    typeof pin?.pinnedAtMs === "bigint"
      ? Number(pin.pinnedAtMs)
      : typeof pin?.pinnedAtMs === "number"
        ? pin.pinnedAtMs
        : Date.now();
  const target = pin?.target;
  if (target && typeof target === "object" && typeof target.case === "string") {
    if (target.case === "page") {
      const p = target.value ?? {};
      return {
        case: "page",
        value: {
          storeId: String(p.storeId ?? ""),
          pageCase: p.page?.case,
          pageValue: p.page?.value,
        },
        pinnedAtMs,
      };
    }
    if (target.case === "media") {
      const m = target.value ?? {};
      return {
        case: "media",
        value: {
          kind: Number(m.kind ?? 0),
          source: String(m.source ?? ""),
          name: String(m.name ?? ""),
          ...(m.postedAtMs !== undefined ? { postedAtMs: Number(m.postedAtMs) } : {}),
        },
        pinnedAtMs,
      };
    }
    return {
      case: target.case,
      value: String(target.value ?? ""),
      pinnedAtMs,
    };
  }
  return { raw: pin, pinnedAtMs };
}

function deserializePinFromDisk(entry: any): Record<string, unknown> {
  const pinnedAtMs = BigInt(Math.trunc(Number(entry?.pinnedAtMs ?? Date.now())));
  const c = entry?.case;
  if (c === "page") {
    const v = entry.value ?? {};
    return {
      target: {
        case: "page",
        value: {
          storeId: String(v.storeId ?? ""),
          page:
            v.pageCase === "canvasId" || v.pageCase === "documentId"
              ? { case: v.pageCase, value: String(v.pageValue ?? "") }
              : { case: undefined },
        },
      },
      pinnedAtMs,
    };
  }
  if (c === "media") {
    const v = entry.value ?? {};
    return {
      target: {
        case: "media",
        value: {
          kind: Number(v.kind ?? 0),
          source: String(v.source ?? ""),
          name: String(v.name ?? ""),
          ...(v.postedAtMs !== undefined ? { postedAtMs: BigInt(Math.trunc(Number(v.postedAtMs))) } : {}),
        },
      },
      pinnedAtMs,
    };
  }
  if (c === "externalDocKey" || c === "appKey" || c === "rowKey") {
    return {
      target: {
        case: c,
        value: String(entry.value ?? ""),
      },
      pinnedAtMs,
    };
  }
  return { pinnedAtMs };
}

const activeMemoryByWatchHub = new WeakMap<object, MemoryControllerHandle>();

export function registerMemoryController(
  dispatcher: MemoryControllerRpcRegistrar | ConnectRpcDispatcher,
  deps: MemoryControllerDeps,
): MemoryControllerHandle {
  const prevHandle = activeMemoryByWatchHub.get(deps.watchHub);
  if (prevHandle) {
    prevHandle.close();
  }
  const blobsDir = deps.blobsDir ?? deps.fileBridge?.blobsDir ?? path.join(deps.config.dataDir, "blobs");
  fs.mkdirSync(blobsDir, { recursive: true });
  const blobOwnership = deps.blobOwnership ?? BlobOwnershipStore.forBlobsDir(blobsDir);

  const pendingUploads = new Map<string, PendingAgentFileUpload>();
  const runningSubagentsByAgent = new Map<string, Map<string, RunningSubagentSnapshot>>();
  let closed = false;

  const resolveAgentDir = (agentId: string): string => {
    const safeId = assertSafePosixSegment(agentId, "agentId");
    const tm = (deps.host.sandHost as any)?.transcript;
    if (typeof tm?.sessionStore?.getAgentDir === "function") {
      return tm.sessionStore.getAgentDir(safeId);
    }
    return path.join(deps.config.cursorScratchDir, "agents", safeId);
  };

  const resolveAgentMemoryDir = (agentId: string): string => path.join(resolveAgentDir(agentId), "memory");

  const resolveUserMemoryShardDir = (agentId: string): string => {
    const safeId = assertSafePosixSegment(agentId, "agentId");
    return path.join(deps.config.cursorScratchDir, "user-memory", "by-agent", safeId);
  };

  const resolveAgentBotSkillsDir = (agentId: string): string =>
    path.join(resolveAgentDir(agentId), "bot-skills");

  const resolveUserSkillsDir = (userId: number): string =>
    path.join(deps.config.dataDir, "user-skills", `user_${Math.trunc(userId)}`);

  const resolveAgentFilesDir = (agentId: string): string => path.join(resolveAgentDir(agentId), "files");

  const resolveUserStoreFilesDir = (userId: number): string =>
    path.join(deps.config.dataDir, "user-store-files", `user_${Math.trunc(userId)}`);

  const signBlobUrl = (
    blobKey: string,
    method: "GET" | "PUT",
    ttlMs: number,
    ownerUserId: string,
  ): { url: string; expiresAtMs: number } => {
    if (deps.signPresignedBlobUrl) {
      return deps.signPresignedBlobUrl(blobKey, method, ttlMs, ownerUserId);
    }
    const expiresAtMs = Date.now() + ttlMs;
    const url = signPresignedBlobHttpUrl({
      publicBaseUrl: deps.config.publicBaseUrl,
      jwtSecret: deps.config.jwtSecret,
      blobKey,
      method,
      expiresAtMs,
      ownerUserId,
    });
    return { url, expiresAtMs };
  };

  // ---------------------------------------------------------------------------
  // Tenant-Isolated Watch Tag-8 (`agent_state_changed`) Fan-out & Guard
  // ---------------------------------------------------------------------------
  const origPublishAgentStateChanged = deps.watchHub.publishAgentStateChanged.bind(deps.watchHub);
  const rawBroadcastFrame = (deps.watchHub as any).broadcastFrame as
    | ((frame: PartialMessage<AnyMessage>, predicate?: (sub: any) => boolean) => Promise<number>)
    | undefined;

  if (typeof rawBroadcastFrame === "function") {
    const boundBroadcast = rawBroadcastFrame.bind(deps.watchHub);
    (deps.watchHub as any).publishAgentStateChanged = async (
      input: PublishAgentStateChangedInput,
    ): Promise<number> => {
      const trimmedId = String(input.agentId ?? "").trim();
      if (!trimmedId) {
        return 0;
      }
      const ownerUserId = deps.resolveAgentOwnerUserId(trimmedId);
      const changedAt =
        typeof input.changedAtMs === "bigint"
          ? input.changedAtMs
          : BigInt(Math.trunc(typeof input.changedAtMs === "number" ? input.changedAtMs : Date.now()));
      const frame: PartialMessage<AnyMessage> = {
        frame: {
          case: "agentStateChanged",
          value: {
            agentId: trimmedId,
            families: [...input.families],
            changedAtMs: changedAt,
            ...(input.subagentActivity ? { subagentActivity: [...input.subagentActivity] } : {}),
          },
        },
      };
      if (ownerUserId === undefined) {
        return await boundBroadcast(frame);
      }
      return await boundBroadcast(frame, (sub: any) => {
        const req = sub?.writer?.req;
        if (req) {
          const principal = deps.auth.authenticateRequest(req);
          if (principal) {
            return principal.userId === ownerUserId;
          }
        }
        if (sub?.agentIds instanceof Set && sub.agentIds.size > 0) {
          if (sub.agentIds.has(trimmedId)) return true;
          for (const aid of sub.agentIds) {
            if (deps.resolveAgentOwnerUserId(String(aid)) === ownerUserId) {
              return true;
            }
          }
          return false;
        }
        if (typeof sub?.userId === "number") {
          return sub.userId === ownerUserId;
        }
        return true;
      });
    };
  }

  const emitAgentStateChanged = async (input: PublishAgentStateChangedInput): Promise<void> => {
    if (closed) return;
    const trimmedAgentId = String(input.agentId ?? "").trim();
    if (!trimmedAgentId) {
      // Binary Rule §2.3.2: NEVER emit empty `agentId: ""`
      return;
    }
    await deps.watchHub.publishAgentStateChanged({
      ...input,
      agentId: trimmedAgentId,
      changedAtMs: input.changedAtMs ?? Date.now(),
    });
  };

  const fanOutMemoryFactsChanged = async (actingAgentId: string, scope: "agent" | "user"): Promise<void> => {
    const trimmed = actingAgentId.trim();
    if (!trimmed) return;
    const nowMs = Date.now();
    if (scope === "user") {
      const ownerUserId = deps.resolveAgentOwnerUserId(trimmed);
      const targets = new Set<string>([trimmed]);
      if (ownerUserId !== undefined) {
        for (const ownedId of deps.listOwnedAgentIds(ownerUserId)) {
          const clean = String(ownedId ?? "").trim();
          if (clean) targets.add(clean);
        }
      }
      for (const targetAgentId of targets) {
        await emitAgentStateChanged({
          agentId: targetAgentId,
          families: ["memoryFacts"],
          changedAtMs: nowMs,
        });
      }
      return;
    }
    await emitAgentStateChanged({
      agentId: trimmed,
      families: ["memoryFacts"],
      changedAtMs: nowMs,
    });
  };

  const stampLearnedTimestampsForAgent = (agentId: string, nowMs: number): void => {
    try {
      const memDir = resolveAgentMemoryDir(agentId);
      const facts = parseMarkdownFactsFromDir(memDir);
      if (facts.length === 0) return;
      const tsMap = readLearnedTimestampsSidecar(memDir);
      let dirty = false;
      for (let i = 0; i < facts.length; i++) {
        const f = facts[i]!;
        if (tsMap[f.id] === undefined) {
          tsMap[f.id] = nowMs + i;
          dirty = true;
        }
      }
      if (dirty) {
        writeLearnedTimestampsSidecar(memDir, tsMap);
      }
    } catch {}
  };

  // ---------------------------------------------------------------------------
  // 1. Self-Contained Two-Stage `MemorySynthesisService` Activation & Hooks
  // ---------------------------------------------------------------------------
  const memoryExt = (deps.host.extensions as any)?.api?.("memory");
  const inferenceExt = (deps.host.extensions as any)?.api?.("inference");
  const debounceMs = Math.max(10, deps.synthesisDebounceMs ?? DEFAULT_SYNTHESIS_DEBOUNCE_MS);
  const maxRetryAttempts = Math.max(1, deps.synthesisRetryAttempts ?? DEFAULT_SYNTHESIS_RETRY_ATTEMPTS);

  let createdSynthesisInternally = false;
  let origRunAgent: ((agentId: string) => Promise<string>) | undefined;
  let origCreateAgentState: ((opts: any) => any) | undefined;

  if (memoryExt && memoryExt.synthesisService == null && typeof memoryExt.enableMemorySynthesis === "function") {
    if (inferenceExt?.port && typeof inferenceExt.port.createSession === "function") {
      memoryExt.enableMemorySynthesis({
        debounce: {
          wrap: (fn: () => void) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            let disposed = false;
            const trigger = () => {
              if (disposed || closed) return;
              if (timer !== undefined) clearTimeout(timer);
              timer = setTimeout(() => {
                timer = undefined;
                if (!disposed && !closed) {
                  fn();
                }
              }, debounceMs);
              timer.unref?.();
            };
            trigger.dispose = () => {
              disposed = true;
              if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
              }
            };
            return trigger;
          },
        },
        deadline: {
          run: async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
            const ac = new AbortController();
            const timer = setTimeout(
              () => ac.abort(new Error("memory synthesis deadline")),
              DEFAULT_SYNTHESIS_DEADLINE_MS,
            );
            timer.unref?.();
            try {
              return await fn(ac.signal);
            } finally {
              clearTimeout(timer);
            }
          },
        },
        polling: {
          start: (fn: () => Promise<void>) => {
            const timer = setInterval(() => {
              if (!closed) {
                void fn().catch(() => {});
              }
            }, DEFAULT_SYNTHESIS_POLL_INTERVAL_MS);
            timer.unref?.();
            return {
              dispose: () => clearInterval(timer),
            };
          },
        },
        retry: {
          runWithRetry: async <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
            let lastErr: unknown;
            const baseBackoffMs = debounceMs < 1000 ? Math.max(5, Math.min(25, debounceMs)) : 500;
            for (let attempt = 1; attempt <= maxRetryAttempts; attempt++) {
              if (signal?.aborted || closed) {
                throw signal?.reason ?? new Error("memory synthesis aborted");
              }
              try {
                return await fn();
              } catch (err) {
                lastErr = err;
                if (attempt >= maxRetryAttempts || signal?.aborted || closed) {
                  break;
                }
                await new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, baseBackoffMs * attempt);
                  t.unref?.();
                });
              }
            }
            throw lastErr;
          },
        },
        createExecutor: () =>
          inferenceExt.port
            .createSession(
              () => {},
              {
                modelId: "gemini-2.5-flash",
                isSummarizationSession: true,
                skipLabeling: true,
              },
            )
            .getExecutor(),
        isRenamedPromptMarkers: () => false,
        report: () => {},
      });
      createdSynthesisInternally = memoryExt.synthesisService != null;
    }
  }

  const synthService = memoryExt?.synthesisService;
  if (synthService && typeof synthService.runAgent === "function") {
    origRunAgent = synthService.runAgent.bind(synthService);
    synthService.runAgent = async (agentId: string): Promise<string> => {
      const outcome = await origRunAgent!(agentId);
      if (outcome === "committed" && !closed) {
        stampLearnedTimestampsForAgent(agentId, Date.now());
        await fanOutMemoryFactsChanged(agentId, "agent");
      }
      return outcome;
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Transparent `createAgentState` Wrapper (`UpdateState` Tool Hook)
  // ---------------------------------------------------------------------------
  if (memoryExt && typeof memoryExt.createAgentState === "function") {
    origCreateAgentState = memoryExt.createAgentState.bind(memoryExt);
    memoryExt.createAgentState = (opts: any) => {
      const inner = origCreateAgentState!(opts);
      const actingAgentId = typeof opts?.agentId === "string" ? opts.agentId.trim() : "";
      return {
        ...inner,
        async writeMemory(args: { content: string; tier?: "profile" | "log" | "note"; scope?: "agent" | "user" }) {
          const scope = args?.scope === "user" ? "user" : "agent";
          const res = await inner.writeMemory(args);
          if (res?.ok !== false && actingAgentId) {
            const memDir =
              scope === "user"
                ? resolveUserMemoryShardDir(actingAgentId)
                : resolveAgentMemoryDir(actingAgentId);
            const factText =
              args?.tier === "note" && !String(args.content ?? "").trim().startsWith(MEMORY_NOTE_PREFIX)
                ? `${MEMORY_NOTE_PREFIX}${String(args.content ?? "").trim()}`
                : String(args?.content ?? "");
            const norm = normalizeMemoryContent(factText);
            if (norm) {
              const fid = memoryIdFor(norm);
              writeFileAtomicSync(path.join(memDir, ".dreaming", "explicit", `${fid}.memory`), "");
              fs.rmSync(path.join(memDir, ".dreaming", "tombstones", `${fid}.deleted`), { force: true });
              const tsMap = readLearnedTimestampsSidecar(memDir);
              tsMap[fid] = Date.now();
              writeLearnedTimestampsSidecar(memDir, tsMap);
            }
            await fanOutMemoryFactsChanged(actingAgentId, scope);
          }
          return res;
        },
        async removeMemory(args: { content: string; scope?: "agent" | "user" }) {
          const scope = args?.scope === "user" ? "user" : "agent";
          const res = await inner.removeMemory(args);
          if (res?.ok !== false && actingAgentId) {
            const memDir =
              scope === "user"
                ? resolveUserMemoryShardDir(actingAgentId)
                : resolveAgentMemoryDir(actingAgentId);
            const norm = normalizeMemoryContent(String(args?.content ?? ""));
            if (norm) {
              const fid = memoryIdFor(norm);
              fs.rmSync(path.join(memDir, ".dreaming", "explicit", `${fid}.memory`), { force: true });
              fs.rmSync(path.join(memDir, ".dreaming", "synthesized", `${fid}.memory`), { force: true });
              writeFileAtomicSync(path.join(memDir, ".dreaming", "tombstones", `${fid}.deleted`), "");
            }
            await fanOutMemoryFactsChanged(actingAgentId, scope);
          }
          return res;
        },
        async writeSkill(args: any) {
          const res = await inner.writeSkill(args);
          if (res?.ok !== false && actingAgentId) {
            const skillName = String(args?.name ?? args?.id ?? "").trim();
            const skillBody = String(args?.body ?? "").trim();
            if (skillName && skillBody) {
              upsertSkillOnDisk({
                rootSkillsDir: resolveAgentBotSkillsDir(actingAgentId),
                name: skillName,
                description: String(args?.description ?? `Skill ${skillName}`),
                contentOrBody: skillBody,
                authorDisplayName: "Bot",
                byBot: true,
                allowOverwrite: true,
              });
            }
            await emitAgentStateChanged({
              agentId: actingAgentId,
              families: ["botSkills"],
              changedAtMs: Date.now(),
            });
          }
          return res;
        },
        async deleteSkill(args: { id: string }) {
          const res = await inner.deleteSkill(args);
          if (actingAgentId && args?.id) {
            removeSkillFromDisk(resolveAgentBotSkillsDir(actingAgentId), String(args.id));
            await emitAgentStateChanged({
              agentId: actingAgentId,
              families: ["botSkills"],
              changedAtMs: Date.now(),
            });
          }
          return res;
        },
      };
    };
  }

  // ---------------------------------------------------------------------------
  // Memory Aggregation & Team Promotion Helpers
  // ---------------------------------------------------------------------------
  const collectAggregatedMemoriesForAgent = (
    agentId: string,
    ownerUserId: number,
  ): Array<{ factId: string; text: string; learnedAtMs: bigint }> => {
    const deduped = new Map<
      string,
      { factId: string; text: string; learnedAtNum: number; globalOrder: number }
    >();
    let globalOrder = 0;

    const ingestMemoryDir = (memoryDir: string) => {
      if (!fs.existsSync(memoryDir)) return;
      const sidecarTs = readLearnedTimestampsSidecar(memoryDir);
      const parsed = parseMarkdownFactsFromDir(memoryDir);
      for (const item of parsed) {
        const key = memoryDedupeKey(item.content);
        const learnedAtNum = sidecarTs[item.id] ?? item.createdAt;
        const seq = globalOrder++;
        const prev = deduped.get(key);
        if (!prev || learnedAtNum > prev.learnedAtNum || (learnedAtNum === prev.learnedAtNum && seq > prev.globalOrder)) {
          deduped.set(key, {
            factId: item.id,
            text: item.content,
            learnedAtNum,
            globalOrder: seq,
          });
        }
      }
    };

    // 1. Agent-scoped memories (`${cursorScratchDir}/agents/${agentId}/memory`)
    ingestMemoryDir(resolveAgentMemoryDir(agentId));

    // 2. User-scoped shared memories strictly restricted to `ownerUserId`'s owned agents!
    const allowedUserShards = new Set<string>([agentId]);
    for (const ownedId of deps.listOwnedAgentIds(ownerUserId)) {
      const clean = String(ownedId ?? "").trim();
      if (!clean) continue;
      const boundOwner = deps.resolveAgentOwnerUserId(clean);
      if (boundOwner === undefined || boundOwner === ownerUserId) {
        allowedUserShards.add(clean);
      }
    }
    for (const shardAgentId of allowedUserShards) {
      try {
        ingestMemoryDir(resolveUserMemoryShardDir(shardAgentId));
      } catch {}
    }

    return [...deduped.values()]
      .sort((a, b) => b.learnedAtNum - a.learnedAtNum || b.globalOrder - a.globalOrder)
      .map((entry) => ({
        factId: entry.factId,
        text: entry.text,
        learnedAtMs: BigInt(Math.max(0, Math.trunc(entry.learnedAtNum))),
      }));
  };

  const readPromotedFactIds = (agentId: string): Set<string> => {
    const p = path.join(resolveAgentMemoryDir(agentId), ".dreaming", "promoted-team-facts.json");
    if (!fs.existsSync(p)) return new Set<string>();
    try {
      const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { promotedFactIds?: unknown };
      if (Array.isArray(raw?.promotedFactIds)) {
        return new Set<string>(raw.promotedFactIds.map(String).filter(Boolean));
      }
    } catch {}
    return new Set<string>();
  };

  const writePromotedFactIds = (agentId: string, ids: ReadonlySet<string>): void => {
    const p = path.join(resolveAgentMemoryDir(agentId), ".dreaming", "promoted-team-facts.json");
    writeFileAtomicSync(
      p,
      JSON.stringify({ promotedFactIds: [...ids], updatedAtMs: Date.now() }, null, 2),
    );
  };

  // ---------------------------------------------------------------------------
  // Skills Storage Helpers (Per-Agent Bot Skills & Per-User Private Skills)
  // ---------------------------------------------------------------------------
  function readSkillFromFolder(rootSkillsDir: string, folderName: string): LoadedSkillRecord | null {
    let safeFolder: string;
    try {
      safeFolder = assertSafePosixSegment(folderName, "skillId");
    } catch {
      return null;
    }
    const folderPath = path.join(rootSkillsDir, safeFolder);
    const skillFilePath = path.join(folderPath, "SKILL.md");
    if (!fs.existsSync(skillFilePath)) return null;
    if (!isRealpathInsideRoot(rootSkillsDir, skillFilePath)) return null;

    let rawContent = "";
    let stat: fs.Stats;
    try {
      stat = fs.statSync(skillFilePath);
      if (!stat.isFile()) return null;
      rawContent = fs.readFileSync(skillFilePath, "utf8");
    } catch {
      return null;
    }

    let meta: Partial<PersistedSkillMeta> = {};
    const metaPath = path.join(folderPath, ".skill-meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<PersistedSkillMeta>;
      } catch {}
    }

    const parsedFm = parseSkillMarkdownFrontmatter(rawContent);
    const name = String(meta.name || parsedFm.name || safeFolder).trim() || safeFolder;
    const description =
      String(meta.description ?? parsedFm.description ?? `Skill ${name}`).trim() || `Skill ${name}`;
    const updatedAtMs = Math.trunc(meta.updatedAtMs ?? stat.mtimeMs ?? Date.now());

    return {
      id: safeFolder,
      name,
      description,
      body: parsedFm.body || rawContent.trim(),
      rawContent,
      ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
      updatedAtMs,
      ...(typeof meta.lastUsedAtMs === "number" && meta.lastUsedAtMs > 0
        ? { lastUsedAtMs: Math.trunc(meta.lastUsedAtMs) }
        : {}),
      ...(meta.added ? { added: meta.added } : {}),
      ...(meta.changed ? { changed: meta.changed } : {}),
      revisions: Array.isArray(meta.revisions) ? meta.revisions : [],
      fileHistory: Array.isArray(meta.fileHistory) ? meta.fileHistory : [],
      folderPath,
      skillFilePath,
    };
  }

  function listSkillsFromDir(rootSkillsDir: string): LoadedSkillRecord[] {
    if (!fs.existsSync(rootSkillsDir)) return [];
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(rootSkillsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: LoadedSkillRecord[] = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
      const rec = readSkillFromFolder(rootSkillsDir, dirent.name);
      if (rec) out.push(rec);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  function findSkillByNameOrId(rootSkillsDir: string, nameOrId: string): LoadedSkillRecord | null {
    const needle = String(nameOrId ?? "").trim();
    if (!needle) return null;
    const all = listSkillsFromDir(rootSkillsDir);
    const exact = all.find((s) => s.name === needle || s.id === needle);
    if (exact) return exact;
    const lower = needle.toLowerCase();
    return all.find((s) => s.name.toLowerCase() === lower || s.id.toLowerCase() === lower) ?? null;
  }

  function upsertSkillOnDisk(params: {
    rootSkillsDir: string;
    existingId?: string;
    name: string;
    description?: string;
    contentOrBody: string;
    authorDisplayName: string;
    byBot: boolean;
    allowOverwrite: boolean;
    turnId?: string;
  }): LoadedSkillRecord {
    const parsed = parseSkillMarkdownFrontmatter(params.contentOrBody);
    const resolvedName = String(params.name || parsed.name || "").trim();
    if (!resolvedName) {
      throw ConnectRpcError.invalidArgument("Skill name must be non-empty");
    }
    const rawContentTrimmed = String(params.contentOrBody ?? "").trim();
    if (!rawContentTrimmed) {
      throw ConnectRpcError.invalidArgument("Skill content must be non-empty");
    }
    const resolvedDesc =
      params.description !== undefined
        ? String(params.description).trim()
        : String(parsed.description ?? `Skill ${resolvedName}`).trim();

    fs.mkdirSync(params.rootSkillsDir, { recursive: true });
    const existing = params.existingId
      ? readSkillFromFolder(params.rootSkillsDir, params.existingId)
      : findSkillByNameOrId(params.rootSkillsDir, resolvedName);

    if (existing && !params.allowOverwrite) {
      throw new ConnectRpcError(
        `Skill "${resolvedName}" already exists`,
        ConnectCode.AlreadyExists,
      );
    }

    const skillId = existing?.id ?? slugifySkillId(resolvedName);
    const folderPath = path.join(params.rootSkillsDir, skillId);
    fs.mkdirSync(folderPath, { recursive: true });

    const formattedMd = formatSkillMarkdownFile(
      resolvedName,
      resolvedDesc,
      params.contentOrBody,
    );
    const skillFilePath = path.join(folderPath, "SKILL.md");
    const prevVersion = existing ? sha256Hex(existing.rawContent).slice(0, 16) : "";
    writeFileAtomicSync(skillFilePath, formattedMd);
    const nextVersion = sha256Hex(formattedMd).slice(0, 16);

    const nowMs = Date.now();
    const author: SkillAuthorMeta = {
      displayName: params.authorDisplayName || "Owner",
      byBot: params.byBot,
      atMs: nowMs,
    };

    const revEntry: SkillRevisionEntry = {
      id: `rev_${crypto.randomUUID().slice(0, 12)}`,
      skill: resolvedName,
      atMs: nowMs,
      byBot: params.byBot,
      content: rawContentTrimmed,
      description: resolvedDesc,
      resultVersion: nextVersion,
      created: !existing,
      rolledBack: false,
      authorDisplayName: author.displayName,
      replacedVersion: prevVersion,
      ...(params.turnId ? { turnId: params.turnId } : {}),
    };

    const meta: PersistedSkillMeta = {
      id: skillId,
      name: resolvedName,
      description: resolvedDesc,
      updatedAtMs: nowMs,
      added: existing?.added ?? author,
      changed: author,
      revisions: [...(existing?.revisions ?? []), revEntry].slice(-50),
      fileHistory: existing?.fileHistory ?? [],
    };
    writeFileAtomicSync(path.join(folderPath, ".skill-meta.json"), JSON.stringify(meta, null, 2));

    const loaded = readSkillFromFolder(params.rootSkillsDir, skillId);
    if (!loaded) {
      throw ConnectRpcError.internal(`Failed to load saved skill "${skillId}"`);
    }
    return loaded;
  }

  function removeSkillFromDisk(rootSkillsDir: string, nameOrId: string): boolean {
    const existing = findSkillByNameOrId(rootSkillsDir, nameOrId);
    if (!existing) return false;
    if (!isRealpathInsideRoot(rootSkillsDir, existing.folderPath)) {
      throw ConnectRpcError.permissionDenied("Refusing to remove skill outside confined directory");
    }
    fs.rmSync(existing.folderPath, { recursive: true, force: true });
    return true;
  }

  function toProtoPluginSkill(rec: LoadedSkillRecord): Record<string, unknown> {
    return {
      name: rec.name,
      description: rec.description,
      sourcePath: `skills/${rec.id}/SKILL.md`,
      ...(rec.sourceUrl ? { sourceUrl: rec.sourceUrl } : {}),
      content: rec.rawContent,
      environments: [],
      referenceItems: [],
      updatedAtMs: BigInt(rec.updatedAtMs),
      ...(rec.lastUsedAtMs && rec.lastUsedAtMs > 0 ? { lastUsedAtMs: BigInt(rec.lastUsedAtMs) } : {}),
      ...(rec.added
        ? {
            added: {
              displayName: rec.added.displayName,
              byBot: rec.added.byBot,
              atMs: BigInt(rec.added.atMs),
            },
          }
        : {}),
      ...(rec.changed
        ? {
            changed: {
              displayName: rec.changed.displayName,
              byBot: rec.changed.byBot,
              atMs: BigInt(rec.changed.atMs),
            },
          }
        : {}),
    };
  }

  function toProtoAgentSkill(rec: LoadedSkillRecord, source: "bot" | "workflow"): Record<string, unknown> {
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      body: rec.body,
      source,
      updatedAtMs: BigInt(rec.updatedAtMs),
      ...(rec.lastUsedAtMs && rec.lastUsedAtMs > 0 ? { lastUsedAtMs: BigInt(rec.lastUsedAtMs) } : {}),
    };
  }

  function buildBotSkillsPluginsPayload(agentId: string): {
    marketplace: Record<string, unknown>;
    plugins: Record<string, unknown>[];
    pluginSkills: Record<string, unknown>[];
  } {
    const records = listSkillsFromDir(resolveAgentBotSkillsDir(agentId));
    const pluginSkills = records.map(toProtoPluginSkill);
    return {
      marketplace: { ...DEFAULT_MARKETPLACE },
      plugins: [
        {
          pluginId: 1n,
          name: "bot-skills",
          displayName: "Bot Skills",
          description: "",
          ownedByMarketplace: false,
          installMode: "manual",
          isBotSkills: true,
          skills: pluginSkills,
        },
      ],
      pluginSkills,
    };
  }

  function buildSkillFileListForFolder(rec: LoadedSkillRecord): {
    files: Array<Record<string, unknown>>;
    history: Array<Record<string, unknown>>;
  } {
    const files: Array<Record<string, unknown>> = [];
    const walk = (dir: string, relPrefix: string) => {
      if (!fs.existsSync(dir)) return;
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dirent.name.startsWith(".")) continue;
        const abs = path.join(dir, dirent.name);
        if (!isRealpathInsideRoot(rec.folderPath, abs)) continue;
        const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          walk(abs, rel);
        } else if (dirent.isFile()) {
          const buf = fs.readFileSync(abs);
          files.push({
            path: rel,
            size: BigInt(buf.byteLength),
            sha256: sha256Hex(buf),
            text: isProbablyUtf8Text(buf, dirent.name),
          });
        }
      }
    };
    walk(rec.folderPath, "");
    files.sort((a, b) => {
      if (a.path === "SKILL.md") return -1;
      if (b.path === "SKILL.md") return 1;
      return String(a.path).localeCompare(String(b.path));
    });
    const history = (rec.fileHistory ?? []).map((h) => ({
      id: h.id,
      atMs: BigInt(Math.trunc(h.atMs)),
      line: h.line,
      paths: [...h.paths],
    }));
    return { files, history };
  }

  // ---------------------------------------------------------------------------
  // Files & Library Storage Helpers
  // ---------------------------------------------------------------------------
  function readFilesMetaMap(dirPath: string): Record<string, PersistedFileMetaEntry> {
    const metaFile = path.join(dirPath, ".files-meta.json");
    if (!fs.existsSync(metaFile)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      return parsed && typeof parsed === "object" ? (parsed as Record<string, PersistedFileMetaEntry>) : {};
    } catch {
      return {};
    }
  }

  function writeFilesMetaMap(dirPath: string, map: Record<string, PersistedFileMetaEntry>): void {
    writeFileAtomicSync(path.join(dirPath, ".files-meta.json"), JSON.stringify(map, null, 2));
  }

  function listConfinedFiles(
    rootDir: string,
    mode: "agent" | "user",
  ): { items: Array<Record<string, unknown>>; totalBytes: number } {
    if (!fs.existsSync(rootDir)) {
      return { items: [], totalBytes: 0 };
    }
    const metaMap = readFilesMetaMap(rootDir);
    const rows: Array<{ sortMs: number; name: string; proto: Record<string, unknown>; size: number }> = [];
    let totalBytes = 0;

    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return { items: [], totalBytes: 0 };
    }

    for (const dirent of entries) {
      if (dirent.name.startsWith(".") || RESERVED_AGENT_ROOT_ENTRIES.has(dirent.name)) {
        continue;
      }
      const fullPath = path.join(rootDir, dirent.name);
      if (!isRealpathInsideRoot(rootDir, fullPath)) {
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;

      const meta = metaMap[dirent.name] ?? {};
      const updatedAtMs = Math.trunc(meta.updatedAtMs ?? st.mtimeMs ?? Date.now());
      const size = st.size;
      totalBytes += size;

      if (mode === "agent") {
        const etag =
          meta.etag ||
          crypto
            .createHash("sha256")
            .update(`${dirent.name}:${size}:${updatedAtMs}`)
            .digest("hex");
        rows.push({
          sortMs: updatedAtMs,
          name: dirent.name,
          size,
          proto: {
            name: dirent.name,
            path: `files/${dirent.name}`,
            sizeBytes: BigInt(size),
            contentType: meta.contentType || guessMimeTypeFromFilename(dirent.name),
            updatedAtMs: BigInt(updatedAtMs),
            etag,
            aliasPath: `/workspace/files/${dirent.name}`,
            sentByPerson: meta.sentByPerson ?? true,
            savedToFiles: meta.savedToFiles ?? true,
          },
        });
      } else {
        rows.push({
          sortMs: updatedAtMs,
          name: dirent.name,
          size,
          proto: {
            name: dirent.name,
            path: dirent.name,
            sizeBytes: BigInt(size),
            updatedAtMs: BigInt(updatedAtMs),
            aliasPath: dirent.name,
            sentByPerson: meta.sentByPerson ?? true,
            savedToFiles: meta.savedToFiles ?? true,
          },
        });
      }
    }

    rows.sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name));
    return {
      items: rows.map((r) => r.proto),
      totalBytes,
    };
  }

  function requireNonEmptyAgentId(rawAgentId: unknown, rpcName: string): string {
    const agentId = String(rawAgentId ?? "").trim();
    if (!agentId) {
      throw ConnectRpcError.invalidArgument(`${rpcName} requires non-empty agentId`);
    }
    assertSafePosixSegment(agentId, "agentId");
    return agentId;
  }

  // ---------------------------------------------------------------------------
  // Unary RPC Registrar Binding (works with `{ registerUnary }` OR `ConnectRpcDispatcher`)
  // ---------------------------------------------------------------------------
  const registrar = dispatcher as MemoryControllerRpcRegistrar;
  const bindUnary = (
    methodName: string,
    handler: (
      req: any,
      principal: AuthenticatedPrincipal,
      ctx: ConnectHandlerContext,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ): void => {
    if (typeof registrar.registerUnary === "function") {
      registrar.registerUnary(GROK_BOT_SERVICE_NAME, methodName, handler);
      return;
    }
    const fullKey = `${GROK_BOT_SERVICE_NAME}/${methodName}`;
    const mutableReadSet = registrar.implementedReadMethods as Set<string> | undefined;
    mutableReadSet?.add(fullKey);
    mutableReadSet?.add(methodName);
    const mutableUnary = registrar.unary as Record<string, ConnectUnaryHandler> | undefined;
    if (!mutableUnary) {
      throw new Error(
        `registerMemoryController requires dispatcher.registerUnary or mutable dispatcher.unary`,
      );
    }
    mutableUnary[fullKey] = async (req, ctx) => {
      const principal = deps.auth.authenticateRequest(ctx.req);
      if (!principal) {
        throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
      }
      const out = await handler(req, principal, ctx);
      return new ctx.method.O(out as PartialMessage<AnyMessage>);
    };
  };

  // ===========================================================================
  // 3.1 Memory RPCs (`ListGrokBotUserBotMemories`, `GetGrokBotTeamContextSummary`, `PromoteGrokBotMemoriesToTeam`)
  // ===========================================================================
  bindUnary("ListGrokBotUserBotMemories", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotUserBotMemories");
    deps.assertAgentOwnership(agentId, principal);
    const memories = collectAggregatedMemoriesForAgent(agentId, principal.userId);
    return { memories };
  });

  bindUnary("GetGrokBotAgentPage", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "GetGrokBotAgentPage");
    deps.assertAgentOwnership(agentId, principal);
    const botSkillRecords = listSkillsFromDir(resolveAgentBotSkillsDir(agentId));
    let profileDescription = "";
    try {
      const profilePath = path.join(resolveAgentDir(agentId), "profile.json");
      if (fs.existsSync(profilePath)) {
        const parsed = JSON.parse(fs.readFileSync(profilePath, "utf8")) as { description?: unknown };
        if (typeof parsed?.description === "string") {
          profileDescription = parsed.description.trim();
        }
      }
    } catch {}
    return {
      about: {
        description: profileDescription,
      },
      updates: {
        days: [],
        weeks: [],
        months: [],
      },
      outcomes: {
        outcomes: [],
      },
      setup: {
        collaboratorsCanSetUpAutomations: true,
      },
      brain: {},
      learnedRules: {},
      edit: {},
      files: {},
      knowledge: {
        skills: botSkillRecords.map((r) => ({
          name: r.name,
          description: r.description,
          body: r.body,
        })),
        instructions: profileDescription,
      },
      access: {
        connectors: [],
      },
      people: {
        people: [
          {
            displayName: principal.email || "Owner",
            isViewer: true,
            userId: principal.userId,
          },
        ],
      },
      knowledgeAdds: {
        skills: true,
        reference: true,
        referenceFiles: true,
      },
    };
  });

  bindUnary("GetGrokBotTeamContextSummary", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "GetGrokBotTeamContextSummary");
    deps.assertAgentOwnership(agentId, principal);

    const allMemories = collectAggregatedMemoriesForAgent(agentId, principal.userId);
    const promotedIds = readPromotedFactIds(agentId);
    const learned = allMemories
      .filter((m) => promotedIds.has(m.factId))
      .map((m) => ({
        factId: m.factId,
        text: m.text,
        learnedAtMs: m.learnedAtMs,
      }));
    const { pluginSkills } = buildBotSkillsPluginsPayload(agentId);

    return {
      ...(learned.length > 0
        ? {
            summary: {
              memoryVersion: 1,
              generatedAtMs: learned[0]!.learnedAtMs,
              prose: learned
                .map((entry) => `- ${entry.text}`)
                .join("\n")
                .slice(0, 2000),
              summaryModel: deps.config.openaiModel || "local-summary",
            },
          }
        : {}),
      stale: false,
      skills: pluginSkills,
      learned,
      memoryCount: learned.length,
    };
  });

  bindUnary("PromoteGrokBotMemoriesToTeam", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "PromoteGrokBotMemoriesToTeam");
    deps.assertAgentOwnership(agentId, principal);

    const requestedIds: string[] = Array.isArray(req?.factIds)
      ? req.factIds.map((id: unknown) => String(id ?? "").trim()).filter(Boolean).slice(0, 100)
      : [];

    const allMemories = collectAggregatedMemoriesForAgent(agentId, principal.userId);
    const byId = new Map(allMemories.map((m) => [m.factId, m]));
    const promotedSet = readPromotedFactIds(agentId);

    const created: Array<{ factId: string; text: string; learnedAtMs: bigint }> = [];
    const alreadyInTeam: Array<{ factId: string; text: string; learnedAtMs: bigint }> = [];

    for (const fid of new Set(requestedIds)) {
      const fact = byId.get(fid);
      if (!fact) continue;
      if (promotedSet.has(fid)) {
        alreadyInTeam.push(fact);
      } else {
        promotedSet.add(fid);
        created.push(fact);
      }
    }

    writePromotedFactIds(agentId, promotedSet);
    const keptPrivateCount = allMemories.filter((m) => !promotedSet.has(m.factId)).length;

    await emitAgentStateChanged({
      agentId,
      families: ["memoryFacts"],
      changedAtMs: Date.now(),
    });

    return {
      created,
      alreadyInTeam,
      keptPrivateCount,
    };
  });

  // ===========================================================================
  // 3.2 Skills & Plugins Side-Panel RPCs
  // ===========================================================================
  bindUnary("ListGrokBotAgentBotSkills", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotAgentBotSkills");
    deps.assertAgentOwnership(agentId, principal);
    const { pluginSkills } = buildBotSkillsPluginsPayload(agentId);
    return {
      skills: pluginSkills,
      marksReferenceRemovals: true,
    };
  });

  bindUnary("GetGrokBotAgentPlugins", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "GetGrokBotAgentPlugins");
    deps.assertAgentOwnership(agentId, principal);
    const { marketplace, plugins } = buildBotSkillsPluginsPayload(agentId);
    return {
      marketplace,
      plugins,
      serviceAccountsEnabled: false,
      delegatedAuthAvailable: false,
      shareablePluginIds: [],
      offeredServiceAccountPluginIds: [],
      skillLinksInChat: true,
      grokConnectors: [],
      grokConnectorsUnavailable: false,
    };
  });

  bindUnary("ListGrokBotAgentSkills", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotAgentSkills");
    deps.assertAgentOwnership(agentId, principal);
    const botRecords = listSkillsFromDir(resolveAgentBotSkillsDir(agentId));
    return {
      skills: botRecords.map((r) => toProtoAgentSkill(r, "bot")),
      ...(req?.includeOtherSkillCounts
        ? {
            otherSkillCounts: {
              builtIn: 0,
              connectedApps: 0,
            },
          }
        : {}),
    };
  });

  bindUnary("ListGrokBotUserSkills", (_req, principal) => {
    const userSkills = listSkillsFromDir(resolveUserSkillsDir(principal.userId));
    return {
      skills: userSkills.map((r) => toProtoAgentSkill(r, "workflow")),
      heldOnBox: false,
    };
  });

  bindUnary("AddGrokBotAgentSkill", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "AddGrokBotAgentSkill");
    deps.assertAgentOwnership(agentId, principal);

    const content = String(req?.content ?? "");
    const parsed = parseSkillMarkdownFrontmatter(content);
    const rawName = String(req?.name ?? parsed.name ?? "").trim();
    if (!rawName) {
      throw ConnectRpcError.invalidArgument("AddGrokBotAgentSkill requires skill name");
    }

    const created = upsertSkillOnDisk({
      rootSkillsDir: resolveAgentBotSkillsDir(agentId),
      name: rawName,
      ...(req?.description !== undefined ? { description: String(req.description) } : {}),
      contentOrBody: content,
      authorDisplayName: principal.email || "Owner",
      byBot: false,
      allowOverwrite: false,
    });

    await emitAgentStateChanged({
      agentId,
      families: ["botSkills"],
      changedAtMs: Date.now(),
    });

    const { marketplace, plugins } = buildBotSkillsPluginsPayload(agentId);
    return {
      marketplace,
      plugins,
      skill: toProtoPluginSkill(created),
    };
  });

  bindUnary("UpdateGrokBotAgentSkill", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "UpdateGrokBotAgentSkill");
    deps.assertAgentOwnership(agentId, principal);

    const name = String(req?.name ?? "").trim();
    if (!name) {
      throw ConnectRpcError.invalidArgument("UpdateGrokBotAgentSkill requires name");
    }

    const botSkillsDir = resolveAgentBotSkillsDir(agentId);
    const existing = findSkillByNameOrId(botSkillsDir, name);
    if (!existing) {
      throw ConnectRpcError.notFound(`Skill "${name}" not found on agent "${agentId}"`);
    }

    if (req?.expectedContent !== undefined && req.expectedContent !== null) {
      const expContent = String(req.expectedContent);
      if (expContent !== existing.rawContent && expContent !== existing.body) {
        throw new ConnectRpcError(
          "The skill changed since it was read.",
          ConnectCode.Aborted,
        );
      }
    }

    if (req?.expectedDescription !== undefined && req.expectedDescription !== null) {
      const expDesc = String(req.expectedDescription);
      if (expDesc !== existing.description) {
        throw new ConnectRpcError(
          "The skill description changed since it was read.",
          ConnectCode.Aborted,
        );
      }
    }

    const updated = upsertSkillOnDisk({
      rootSkillsDir: botSkillsDir,
      existingId: existing.id,
      name: existing.name,
      description:
        req?.description !== undefined ? String(req.description) : existing.description,
      contentOrBody: String(req?.content ?? ""),
      authorDisplayName: principal.email || "Owner",
      byBot: false,
      allowOverwrite: true,
    });

    await emitAgentStateChanged({
      agentId,
      families: ["botSkills"],
      changedAtMs: Date.now(),
    });

    const { marketplace, plugins } = buildBotSkillsPluginsPayload(agentId);
    return {
      marketplace,
      plugins,
      skill: toProtoPluginSkill(updated),
    };
  });

  bindUnary("RemoveGrokBotAgentSkill", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "RemoveGrokBotAgentSkill");
    deps.assertAgentOwnership(agentId, principal);

    const name = String(req?.name ?? "").trim();
    if (!name) {
      throw ConnectRpcError.invalidArgument("RemoveGrokBotAgentSkill requires name");
    }

    removeSkillFromDisk(resolveAgentBotSkillsDir(agentId), name);

    await emitAgentStateChanged({
      agentId,
      families: ["botSkills"],
      changedAtMs: Date.now(),
    });

    const { marketplace, plugins } = buildBotSkillsPluginsPayload(agentId);
    return {
      marketplace,
      plugins,
    };
  });

  bindUnary("MakeGrokBotAgentSkillPrivate", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "MakeGrokBotAgentSkillPrivate");
    deps.assertAgentOwnership(agentId, principal);

    const name = String(req?.name ?? "").trim();
    const botSkillsDir = resolveAgentBotSkillsDir(agentId);
    const existing = findSkillByNameOrId(botSkillsDir, name);
    if (!existing) {
      throw ConnectRpcError.notFound(`Skill "${name}" not found on agent "${agentId}"`);
    }

    const privateSkill = upsertSkillOnDisk({
      rootSkillsDir: resolveUserSkillsDir(principal.userId),
      name: existing.name,
      description: existing.description,
      contentOrBody: existing.rawContent,
      authorDisplayName: principal.email || "Owner",
      byBot: false,
      allowOverwrite: true,
    });

    removeSkillFromDisk(botSkillsDir, existing.id);

    await emitAgentStateChanged({
      agentId,
      families: ["botSkills"],
      changedAtMs: Date.now(),
    });

    return {
      skillId: privateSkill.id,
    };
  });

  const resolveScopedSkillRoot = (
    req: any,
    principal: AuthenticatedPrincipal,
    rpcName: string,
  ): { agentId: string; rootDir: string; isLibraryScope: boolean } => {
    const rawAgentId = String(req?.agentId ?? "").trim();
    if (rawAgentId) {
      assertSafePosixSegment(rawAgentId, "agentId");
      deps.assertAgentOwnership(rawAgentId, principal);
    }
    const isLibraryScope = Number(req?.scope ?? 0) === GROK_BOT_SKILL_FILES_SCOPE_LIBRARY;
    if (!isLibraryScope && !rawAgentId) {
      throw ConnectRpcError.invalidArgument(`${rpcName} requires agentId for bot-scoped skills`);
    }
    return {
      agentId: rawAgentId,
      rootDir: isLibraryScope
        ? resolveUserSkillsDir(principal.userId)
        : resolveAgentBotSkillsDir(rawAgentId),
      isLibraryScope,
    };
  };

  bindUnary("ListGrokBotSkillFiles", (req, principal) => {
    const { rootDir } = resolveScopedSkillRoot(req, principal, "ListGrokBotSkillFiles");
    const skillId = String(req?.skillId ?? "").trim();
    const rec = findSkillByNameOrId(rootDir, skillId);
    if (!rec) {
      throw ConnectRpcError.notFound(`Skill "${skillId}" not found`);
    }
    return {
      list: buildSkillFileListForFolder(rec),
    };
  });

  bindUnary("ReadGrokBotSkillFile", (req, principal) => {
    const { rootDir } = resolveScopedSkillRoot(req, principal, "ReadGrokBotSkillFile");
    const skillId = String(req?.skillId ?? "").trim();
    const relPath = assertSafeRelativeSubpath(req?.path ?? "SKILL.md", "path");
    const rec = findSkillByNameOrId(rootDir, skillId);
    if (!rec) {
      throw ConnectRpcError.notFound(`Skill "${skillId}" not found`);
    }
    const targetFile = path.join(rec.folderPath, relPath);
    if (!fs.existsSync(targetFile) || !isRealpathInsideRoot(rec.folderPath, targetFile)) {
      throw ConnectRpcError.notFound(`Skill file "${relPath}" not found`);
    }
    const buf = fs.readFileSync(targetFile);
    const isText = isProbablyUtf8Text(buf, relPath);
    return {
      file: {
        path: relPath,
        size: BigInt(buf.byteLength),
        sha256: sha256Hex(buf),
        text: isText,
      },
      ...(isText ? { text: buf.toString("utf8") } : {}),
    };
  });

  bindUnary("SaveGrokBotSkillFile", async (req, principal) => {
    const { agentId, rootDir } = resolveScopedSkillRoot(req, principal, "SaveGrokBotSkillFile");
    const skillId = String(req?.skillId ?? "").trim();
    const relPath = assertSafeRelativeSubpath(req?.path ?? "SKILL.md", "path");
    const rec = findSkillByNameOrId(rootDir, skillId);
    if (!rec) {
      throw ConnectRpcError.notFound(`Skill "${skillId}" not found`);
    }

    const targetFile = path.join(rec.folderPath, relPath);
    const openedSha = String(req?.openedSha256 ?? "").trim();
    let currentSha = "";
    let prevText: string | null = null;
    if (fs.existsSync(targetFile)) {
      if (!isRealpathInsideRoot(rec.folderPath, targetFile)) {
        return {
          result: {
            case: "refused",
            value: { reason: "Target path escapes skill directory" },
          },
        };
      }
      const existingBytes = fs.readFileSync(targetFile);
      currentSha = sha256Hex(existingBytes);
      prevText = existingBytes.toString("utf8");
    }

    if (openedSha !== currentSha) {
      return {
        result: {
          case: "stale",
          value: {
            message: "Skill file changed on disk",
            list: buildSkillFileListForFolder(rec),
          },
        },
      };
    }

    const nextText = String(req?.text ?? "");
    const nextBytes = Buffer.from(nextText, "utf8");
    writeFileAtomicSync(targetFile, nextBytes);
    const nextSha = sha256Hex(nextBytes);

    // Record change history for rollback
    const metaPath = path.join(rec.folderPath, ".skill-meta.json");
    let meta: PersistedSkillMeta = {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      updatedAtMs: Date.now(),
      revisions: rec.revisions,
      fileHistory: rec.fileHistory,
    };
    if (fs.existsSync(metaPath)) {
      try {
        meta = {
          ...meta,
          ...(JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<PersistedSkillMeta>),
          updatedAtMs: Date.now(),
        };
      } catch {}
    }
    const changeEntry: SkillFilesChangeEntry = {
      id: `chg_${crypto.randomUUID().slice(0, 12)}`,
      atMs: Date.now(),
      line: `Updated ${relPath}`,
      paths: [relPath],
      snapshots: { [relPath]: prevText },
    };
    meta.fileHistory = [...(meta.fileHistory ?? []), changeEntry].slice(-30);
    writeFileAtomicSync(metaPath, JSON.stringify(meta, null, 2));

    const refreshed = readSkillFromFolder(rootDir, rec.id) ?? rec;
    if (agentId) {
      await emitAgentStateChanged({
        agentId,
        families: ["botSkills"],
        changedAtMs: Date.now(),
      });
    }

    return {
      result: {
        case: "saved",
        value: {
          file: {
            path: relPath,
            size: BigInt(nextBytes.byteLength),
            sha256: nextSha,
            text: true,
          },
          list: buildSkillFileListForFolder(refreshed),
        },
      },
    };
  });

  bindUnary("DeleteGrokBotLibrarySkillFiles", async (req, principal) => {
    const rawAgentId = String(req?.agentId ?? "").trim();
    if (rawAgentId) {
      assertSafePosixSegment(rawAgentId, "agentId");
      deps.assertAgentOwnership(rawAgentId, principal);
    }
    const skillId = String(req?.skillId ?? "").trim();
    if (!skillId) {
      throw ConnectRpcError.invalidArgument("DeleteGrokBotLibrarySkillFiles requires skillId");
    }
    removeSkillFromDisk(resolveUserSkillsDir(principal.userId), skillId);
    if (rawAgentId) {
      await emitAgentStateChanged({
        agentId: rawAgentId,
        families: ["botSkills"],
        changedAtMs: Date.now(),
      });
    }
    return {};
  });

  bindUnary("ListGrokBotSkillRevisions", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotSkillRevisions");
    deps.assertAgentOwnership(agentId, principal);
    const name = String(req?.name ?? "").trim();
    const rec = findSkillByNameOrId(resolveAgentBotSkillsDir(agentId), name);
    if (!rec) {
      return {
        revisions: [],
        skillVersion: "",
        turnRevisionId: "",
      };
    }
    const currentVersion = sha256Hex(rec.rawContent).slice(0, 16);
    const revisions = [...rec.revisions]
      .reverse()
      .map((rev) => ({
        id: rev.id,
        skill: rev.skill,
        atMs: BigInt(rev.atMs),
        author: rev.byBot
          ? GROK_BOT_SKILL_REVISION_AUTHOR_BOT
          : GROK_BOT_SKILL_REVISION_AUTHOR_PERSON,
        content: rev.content,
        description: rev.description,
        resultVersion: rev.resultVersion,
        created: rev.created,
        rolledBack: rev.rolledBack,
        writtenBy: {
          displayName: rev.authorDisplayName,
          byBot: rev.byBot,
          atMs: BigInt(rev.atMs),
        },
        replacedVersion: rev.replacedVersion,
        ...(rev.turnId ? { turnId: rev.turnId } : {}),
      }));
    const turnId = String(req?.turnId ?? "").trim();
    const matchedTurnRev = turnId ? rec.revisions.find((r) => r.turnId === turnId)?.id ?? "" : "";
    return {
      revisions,
      skillVersion: currentVersion,
      turnRevisionId: matchedTurnRev,
    };
  });

  bindUnary("RevertGrokBotSkill", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "RevertGrokBotSkill");
    deps.assertAgentOwnership(agentId, principal);
    const name = String(req?.name ?? "").trim();
    const revisionId = String(req?.revisionId ?? "").trim();
    const botSkillsDir = resolveAgentBotSkillsDir(agentId);
    const rec = findSkillByNameOrId(botSkillsDir, name);
    if (!rec) {
      throw ConnectRpcError.notFound(`Skill "${name}" not found`);
    }
    const currentVersion = sha256Hex(rec.rawContent).slice(0, 16);
    const expectedVersion = String(req?.skillVersion ?? "").trim();
    if (expectedVersion && expectedVersion !== currentVersion) {
      throw new ConnectRpcError("Skill changed since revisions were loaded.", ConnectCode.Aborted);
    }
    const targetRev = rec.revisions.find((r) => r.id === revisionId);
    if (!targetRev) {
      throw ConnectRpcError.notFound(`Revision "${revisionId}" not found`);
    }
    const updated = upsertSkillOnDisk({
      rootSkillsDir: botSkillsDir,
      existingId: rec.id,
      name: rec.name,
      description: targetRev.description,
      contentOrBody: targetRev.content,
      authorDisplayName: principal.email || "Owner",
      byBot: false,
      allowOverwrite: true,
    });
    await emitAgentStateChanged({
      agentId,
      families: ["botSkills"],
      changedAtMs: Date.now(),
    });
    return {
      skill: toProtoPluginSkill(updated),
      removed: false,
    };
  });

  bindUnary("RollBackGrokBotSkillFiles", async (req, principal) => {
    const { agentId, rootDir } = resolveScopedSkillRoot(req, principal, "RollBackGrokBotSkillFiles");
    const skillId = String(req?.skillId ?? "").trim();
    const changeId = String(req?.changeId ?? "").trim();
    const rec = findSkillByNameOrId(rootDir, skillId);
    if (!rec) {
      return {
        result: {
          case: "refused",
          value: { reason: `Skill "${skillId}" not found` },
        },
      };
    }
    const entry = rec.fileHistory.find((h) => h.id === changeId);
    if (!entry || !entry.snapshots) {
      return {
        result: {
          case: "refused",
          value: { reason: `Change "${changeId}" cannot be rolled back` },
        },
      };
    }
    for (const [relPath, snapshotContent] of Object.entries(entry.snapshots)) {
      const safeRel = assertSafeRelativeSubpath(relPath, "path");
      const target = path.join(rec.folderPath, safeRel);
      if (snapshotContent === null) {
        if (fs.existsSync(target) && isRealpathInsideRoot(rec.folderPath, target)) {
          fs.rmSync(target, { force: true });
        }
      } else {
        writeFileAtomicSync(target, snapshotContent);
      }
    }
    const refreshed = readSkillFromFolder(rootDir, rec.id) ?? rec;
    if (agentId) {
      await emitAgentStateChanged({
        agentId,
        families: ["botSkills"],
        changedAtMs: Date.now(),
      });
    }
    return {
      result: {
        case: "rolledBack",
        value: buildSkillFileListForFolder(refreshed),
      },
    };
  });

  bindUnary("ListGrokBotAgentSkillSources", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotAgentSkillSources");
    deps.assertAgentOwnership(agentId, principal);
    return {
      sources: [],
      canManage: false,
      maxSources: 0,
    };
  });

  // ===========================================================================
  // 3.3 Agent Files, User Store Files & Library Side-Panel RPCs
  // ===========================================================================
  bindUnary("ListGrokBotAgentFiles", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotAgentFiles");
    deps.assertAgentOwnership(agentId, principal);
    const { items, totalBytes } = listConfinedFiles(resolveAgentFilesDir(agentId), "agent");
    return {
      files: items,
      nextPageToken: "",
      totalBytes: BigInt(totalBytes),
      canEdit: true,
    };
  });

  bindUnary("ListGrokBotUserStoreFiles", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotUserStoreFiles");
    deps.assertAgentOwnership(agentId, principal);
    const { items } = listConfinedFiles(resolveUserStoreFilesDir(principal.userId), "user");
    return {
      files: items,
    };
  });

  bindUnary("BeginGrokBotAgentFileUpload", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "BeginGrokBotAgentFileUpload");
    deps.assertAgentOwnership(agentId, principal);

    const rawSize = req?.sizeBytes !== undefined ? Number(BigInt(req.sizeBytes)) : 0;
    if (!Number.isFinite(rawSize) || rawSize < 0) {
      throw ConnectRpcError.invalidArgument("sizeBytes must be a non-negative integer");
    }
    if (rawSize > MAX_AGENT_FILE_UPLOAD_BYTES) {
      throw ConnectRpcError.invalidArgument(
        `File size ${rawSize} exceeds maximum allowed ${MAX_AGENT_FILE_UPLOAD_BYTES} bytes`,
      );
    }

    let finalName: string;
    try {
      finalName = sanitizeAttachmentBasename(String(req?.fileName ?? ""));
    } catch (err) {
      throw ConnectRpcError.invalidArgument(
        err instanceof Error ? err.message : "Invalid fileName",
      );
    }
    if (finalName.startsWith(".") || RESERVED_AGENT_ROOT_ENTRIES.has(finalName)) {
      throw ConnectRpcError.invalidArgument(`Reserved filename "${finalName}" is not allowed`);
    }

    const expectedSha256Hex = String(req?.sha256Hex ?? "").trim().toLowerCase();
    if (expectedSha256Hex && !/^[0-9a-f]{64}$/.test(expectedSha256Hex)) {
      throw ConnectRpcError.invalidArgument("sha256Hex must be a 64-character lowercase hex digest");
    }

    const contentType =
      String(req?.contentType ?? "").trim() || guessMimeTypeFromFilename(finalName);
    const rand = crypto.randomBytes(12).toString("hex");
    const safeSlug = finalName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    const blobKey = `lib-${rand}-${safeSlug}`;
    const ownerStr = String(principal.userId);

    blobOwnership.setExclusiveOwner(blobKey, ownerStr);
    const signedPut = signBlobUrl(blobKey, "PUT", DEFAULT_PRESIGNED_BLOB_TTL_MS, ownerStr);

    pendingUploads.set(blobKey, {
      uploadToken: blobKey,
      blobKey,
      ownerUserId: principal.userId,
      agentId,
      finalName,
      expectedSizeBytes: rawSize,
      expectedSha256Hex,
      contentType,
      expiresAtMs: signedPut.expiresAtMs,
    });

    return {
      uploadToken: blobKey,
      finalName,
      url: signedPut.url,
      headers: {
        "content-type": contentType,
      },
      expiresAtMs: BigInt(signedPut.expiresAtMs),
    };
  });

  bindUnary("FinishGrokBotAgentFileUpload", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "FinishGrokBotAgentFileUpload");
    deps.assertAgentOwnership(agentId, principal);

    const uploadToken = String(req?.uploadToken ?? "").trim();
    if (!uploadToken) {
      throw ConnectRpcError.invalidArgument("FinishGrokBotAgentFileUpload requires uploadToken");
    }

    const pending = pendingUploads.get(uploadToken);
    if (!pending) {
      throw ConnectRpcError.notFound(`Unknown or expired uploadToken "${uploadToken}"`);
    }
    if (pending.ownerUserId !== principal.userId) {
      throw ConnectRpcError.permissionDenied("Upload token belongs to another user");
    }
    if (pending.agentId !== agentId) {
      throw ConnectRpcError.invalidArgument(
        `Upload token was issued for agent "${pending.agentId}", not "${agentId}"`,
      );
    }

    const blobPath = path.join(blobsDir, pending.blobKey);
    if (!fs.existsSync(blobPath)) {
      throw new ConnectRpcError(
        `Uploaded blob for "${pending.finalName}" not found; PUT to presigned URL first`,
        ConnectCode.FailedPrecondition,
      );
    }

    const bytes = fs.readFileSync(blobPath);
    if (bytes.byteLength > MAX_AGENT_FILE_UPLOAD_BYTES) {
      throw ConnectRpcError.invalidArgument(
        `Uploaded payload exceeds ${MAX_AGENT_FILE_UPLOAD_BYTES} bytes`,
      );
    }
    if (pending.expectedSizeBytes > 0 && bytes.byteLength !== pending.expectedSizeBytes) {
      throw ConnectRpcError.invalidArgument(
        `Uploaded byte size ${bytes.byteLength} does not match declared ${pending.expectedSizeBytes}`,
      );
    }

    const actualSha = sha256Hex(bytes);
    if (pending.expectedSha256Hex && actualSha !== pending.expectedSha256Hex) {
      throw ConnectRpcError.invalidArgument(
        `SHA-256 mismatch: expected ${pending.expectedSha256Hex}, got ${actualSha}`,
      );
    }

    const filesDir = resolveAgentFilesDir(agentId);
    fs.mkdirSync(filesDir, { recursive: true });
    const destPath = path.join(filesDir, pending.finalName);
    writeFileAtomicSync(destPath, bytes);

    const nowMs = Date.now();
    const metaMap = readFilesMetaMap(filesDir);
    metaMap[pending.finalName] = {
      contentType: pending.contentType,
      etag: actualSha,
      updatedAtMs: nowMs,
      sentByPerson: true,
      savedToFiles: true,
    };
    writeFilesMetaMap(filesDir, metaMap);
    pendingUploads.delete(uploadToken);

    // Best-effort mirror to remote `:1337` sandbox worker `/workspace/files/<finalName>` if active
    if (deps.fileBridge) {
      try {
        const available = await deps.fileBridge.fileBox.isAvailable(agentId);
        if (available) {
          await deps.fileBridge.fileBox.uploadFile(
            undefined as any,
            agentId,
            `/workspace/files/${pending.finalName}`,
            bytes,
          );
        }
      } catch {}
    }

    await emitAgentStateChanged({
      agentId,
      families: ["libraryFiles"],
      changedAtMs: nowMs,
    });

    return {
      file: {
        name: pending.finalName,
        path: `files/${pending.finalName}`,
        sizeBytes: BigInt(bytes.byteLength),
        contentType: pending.contentType,
        updatedAtMs: BigInt(nowMs),
        etag: actualSha,
        aliasPath: `/workspace/files/${pending.finalName}`,
        sentByPerson: true,
        savedToFiles: true,
      },
    };
  });

  bindUnary("DeleteGrokBotAgentFile", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "DeleteGrokBotAgentFile");
    deps.assertAgentOwnership(agentId, principal);

    const rawName = String(req?.name ?? "").trim().replace(/^files\//, "");
    let safeName: string;
    try {
      safeName = sanitizeAttachmentBasename(rawName);
    } catch {
      throw ConnectRpcError.invalidArgument(`Invalid agent file name "${rawName}"`);
    }
    if (rawName.includes("..") || rawName.includes("/") || safeName !== rawName) {
      throw ConnectRpcError.invalidArgument(`Path traversal rejected in "${rawName}"`);
    }

    const filesDir = resolveAgentFilesDir(agentId);
    const targetPath = path.join(filesDir, safeName);
    if (fs.existsSync(targetPath)) {
      if (!isRealpathInsideRoot(filesDir, targetPath)) {
        throw ConnectRpcError.permissionDenied("Refusing to delete symlink outside files directory");
      }
      fs.rmSync(targetPath, { force: true });
      const metaMap = readFilesMetaMap(filesDir);
      if (metaMap[safeName]) {
        delete metaMap[safeName];
        writeFilesMetaMap(filesDir, metaMap);
      }
    }

    await emitAgentStateChanged({
      agentId,
      families: ["libraryFiles"],
      changedAtMs: Date.now(),
    });

    return {};
  });

  bindUnary("DeleteGrokBotUserStoreFile", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "DeleteGrokBotUserStoreFile");
    deps.assertAgentOwnership(agentId, principal);

    const rawPath = String(req?.path ?? "").trim();
    let safeName: string;
    try {
      safeName = sanitizeAttachmentBasename(rawPath);
    } catch {
      throw ConnectRpcError.invalidArgument(`Invalid user store file path "${rawPath}"`);
    }
    if (rawPath.includes("..") || rawPath.includes("/") || safeName !== rawPath) {
      throw ConnectRpcError.invalidArgument(`Path traversal rejected in "${rawPath}"`);
    }

    const userDir = resolveUserStoreFilesDir(principal.userId);
    const targetPath = path.join(userDir, safeName);
    if (fs.existsSync(targetPath)) {
      if (!isRealpathInsideRoot(userDir, targetPath)) {
        throw ConnectRpcError.permissionDenied("Refusing to delete symlink outside user store");
      }
      fs.rmSync(targetPath, { force: true });
      const metaMap = readFilesMetaMap(userDir);
      if (metaMap[safeName]) {
        delete metaMap[safeName];
        writeFilesMetaMap(userDir, metaMap);
      }
    }

    await emitAgentStateChanged({
      agentId,
      families: ["libraryFiles"],
      changedAtMs: Date.now(),
    });

    return {};
  });

  bindUnary("MakeGrokBotAgentFilePrivate", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "MakeGrokBotAgentFilePrivate");
    deps.assertAgentOwnership(agentId, principal);

    const rawName = String(req?.name ?? "").trim().replace(/^files\//, "");
    let safeName: string;
    try {
      safeName = sanitizeAttachmentBasename(rawName);
    } catch {
      throw ConnectRpcError.invalidArgument(`Invalid file name "${rawName}"`);
    }
    if (rawName.includes("..") || rawName.includes("/") || safeName !== rawName) {
      throw ConnectRpcError.invalidArgument(`Path traversal rejected in "${rawName}"`);
    }

    const filesDir = resolveAgentFilesDir(agentId);
    const srcPath = path.join(filesDir, safeName);
    if (!fs.existsSync(srcPath) || !isRealpathInsideRoot(filesDir, srcPath)) {
      throw ConnectRpcError.notFound(`Agent file "${safeName}" not found`);
    }

    const bytes = fs.readFileSync(srcPath);
    const userDir = resolveUserStoreFilesDir(principal.userId);
    fs.mkdirSync(userDir, { recursive: true });
    const dstPath = path.join(userDir, safeName);
    writeFileAtomicSync(dstPath, bytes);
    fs.rmSync(srcPath, { force: true });

    const nowMs = Date.now();
    const agentMeta = readFilesMetaMap(filesDir);
    const oldEntry = agentMeta[safeName];
    if (oldEntry) {
      delete agentMeta[safeName];
      writeFilesMetaMap(filesDir, agentMeta);
    }
    const userMeta = readFilesMetaMap(userDir);
    userMeta[safeName] = {
      ...oldEntry,
      updatedAtMs: nowMs,
      sentByPerson: true,
      savedToFiles: true,
    };
    writeFilesMetaMap(userDir, userMeta);

    await emitAgentStateChanged({
      agentId,
      families: ["libraryFiles"],
      changedAtMs: nowMs,
    });

    return {
      file: {
        name: safeName,
        path: safeName,
        sizeBytes: BigInt(bytes.byteLength),
        updatedAtMs: BigInt(nowMs),
        aliasPath: safeName,
        sentByPerson: true,
        savedToFiles: true,
      },
    };
  });

  bindUnary("ResolveGrokBotAgentFileReads", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ResolveGrokBotAgentFileReads");
    deps.assertAgentOwnership(agentId, principal);

    const isUserStore = Number(req?.store ?? 1) === GROK_BOT_AGENT_FILE_STORE_USER;
    const baseDir = isUserStore
      ? resolveUserStoreFilesDir(principal.userId)
      : resolveAgentFilesDir(agentId);
    const metaMap = readFilesMetaMap(baseDir);
    const reqPaths: string[] = Array.isArray(req?.paths) ? req.paths.map(String) : [];
    const ownerStr = String(principal.userId);

    const reads = reqPaths.map((requestedPath) => {
      const stripped = requestedPath
        .trim()
        .replace(/^\/workspace\/files\//, "")
        .replace(/^files\//, "");
      let safeName = "";
      try {
        safeName = sanitizeAttachmentBasename(stripped);
      } catch {
        return {
          path: requestedPath,
          outcome: GROK_BOT_ATTACHMENT_READ_OUTCOME_NOT_IN_STORE,
        };
      }
      if (stripped.includes("..") || stripped.includes("/") || safeName !== stripped) {
        return {
          path: requestedPath,
          outcome: GROK_BOT_ATTACHMENT_READ_OUTCOME_NOT_IN_STORE,
        };
      }
      const fullPath = path.join(baseDir, safeName);
      if (!fs.existsSync(fullPath) || !isRealpathInsideRoot(baseDir, fullPath)) {
        return {
          path: requestedPath,
          outcome: GROK_BOT_ATTACHMENT_READ_OUTCOME_NOT_IN_STORE,
        };
      }

      const bytes = fs.readFileSync(fullPath);
      const digest = sha256Hex(bytes);
      const extRaw = path.posix.extname(safeName).toLowerCase();
      const safeExt = /^[.][a-z0-9]{1,12}$/.test(extRaw) ? extRaw : ".bin";
      const blobKey = `libread-${principal.userId}-${digest.slice(0, 32)}${safeExt}`;
      const stagedPath = path.join(blobsDir, blobKey);
      if (!fs.existsSync(stagedPath)) {
        writeFileAtomicSync(stagedPath, bytes);
      }
      blobOwnership.addOwner(blobKey, ownerStr);
      const signedGet = signBlobUrl(blobKey, "GET", DEFAULT_PRESIGNED_BLOB_TTL_MS, ownerStr);
      const meta = metaMap[safeName] ?? {};

      return {
        path: requestedPath,
        outcome: GROK_BOT_ATTACHMENT_READ_OUTCOME_STORE,
        url: signedGet.url,
        expiresAtMs: BigInt(signedGet.expiresAtMs),
        contentType: meta.contentType || guessMimeTypeFromFilename(safeName),
        sizeBytes: BigInt(bytes.byteLength),
        etag: meta.etag || digest,
      };
    });

    return { reads };
  });

  // Library Pins, Docs & Orders
  const resolveLibraryPinsFile = (agentId: string, userId: number): string =>
    path.join(resolveAgentDir(agentId), `.library-pins-user-${Math.trunc(userId)}.json`);

  const readLibraryPins = (agentId: string, userId: number): any[] => {
    const p = resolveLibraryPinsFile(agentId, userId);
    if (!fs.existsSync(p)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const writeLibraryPins = (agentId: string, userId: number, pins: any[]): void => {
    writeFileAtomicSync(resolveLibraryPinsFile(agentId, userId), JSON.stringify(pins, null, 2));
  };

  bindUnary("ListGrokBotLibraryPins", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotLibraryPins");
    deps.assertAgentOwnership(agentId, principal);
    const stored = readLibraryPins(agentId, principal.userId);
    return {
      pins: stored.map(deserializePinFromDisk),
    };
  });

  bindUnary("SetGrokBotLibraryPin", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "SetGrokBotLibraryPin");
    deps.assertAgentOwnership(agentId, principal);
    const current = readLibraryPins(agentId, principal.userId);
    if (req?.pin) {
      const serialized = serializePinForDisk(req.pin);
      const key = pinIdentityKey(deserializePinFromDisk(serialized));
      const filtered = current.filter(
        (item) => pinIdentityKey(deserializePinFromDisk(item)) !== key,
      );
      const next = req.isPinned ? [...filtered, serialized] : filtered;
      writeLibraryPins(agentId, principal.userId, next);
      return {
        pins: next.map(deserializePinFromDisk),
      };
    }
    return {
      pins: current.map(deserializePinFromDisk),
    };
  });

  bindUnary("MergeGrokBotLibraryPins", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "MergeGrokBotLibraryPins");
    deps.assertAgentOwnership(agentId, principal);
    const byKey = new Map<string, any>();
    for (const item of readLibraryPins(agentId, principal.userId)) {
      byKey.set(pinIdentityKey(deserializePinFromDisk(item)), item);
    }
    const incoming: any[] = Array.isArray(req?.pins) ? req.pins : [];
    for (const pin of incoming) {
      const serialized = serializePinForDisk(pin);
      byKey.set(pinIdentityKey(deserializePinFromDisk(serialized)), serialized);
    }
    const merged = [...byKey.values()];
    writeLibraryPins(agentId, principal.userId, merged);
    return {
      pins: merged.map(deserializePinFromDisk),
    };
  });

  bindUnary("ListGrokBotLibraryDocs", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotLibraryDocs");
    deps.assertAgentOwnership(agentId, principal);
    return { docs: [] };
  });

  const archivedOrdersByAgent = new Map<string, Map<string, PersistedLibraryOrder>>();

  bindUnary("ListGrokBotLibraryOrders", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotLibraryOrders");
    deps.assertAgentOwnership(agentId, principal);
    return { orders: [] };
  });

  bindUnary("SetGrokBotLibraryOrderArchived", async (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "SetGrokBotLibraryOrderArchived");
    deps.assertAgentOwnership(agentId, principal);
    const orderKey = String(req?.orderKey ?? "").trim();
    const archived = Boolean(req?.archived);
    if (orderKey) {
      let map = archivedOrdersByAgent.get(agentId);
      if (!map) {
        map = new Map();
        archivedOrdersByAgent.set(agentId, map);
      }
      map.set(orderKey, { key: orderKey, archived });
    }
    await emitAgentStateChanged({
      agentId,
      families: ["libraryOrders"],
      changedAtMs: Date.now(),
    });
    return { archived };
  });

  // ===========================================================================
  // 3.4 Running Subagents Side-Panel RPC (`ListGrokBotSubagents`)
  // ===========================================================================
  bindUnary("ListGrokBotSubagents", (req, principal) => {
    const agentId = requireNonEmptyAgentId(req?.agentId, "ListGrokBotSubagents");
    deps.assertAgentOwnership(agentId, principal);

    const activeMap = runningSubagentsByAgent.get(agentId);
    if (!activeMap || activeMap.size === 0) {
      return { subagents: [] };
    }

    const nowMs = Date.now();
    const subagents = [...activeMap.values()].map((sub) => ({
      subagentId: sub.subagentId,
      subagentType: sub.subagentType || "task",
      title: sub.title,
      startedAtMs: BigInt(Math.trunc(sub.startedAtMs)),
      freshUntilMs: BigInt(Math.trunc(sub.freshUntilMs ?? nowMs + 120_000)),
      ...(sub.activity
        ? {
            activity: {
              kind: sub.activity.kind,
              tool: sub.activity.tool,
              detail: sub.activity.detail,
              target: sub.activity.target ?? "",
              callId: sub.activity.callId ?? "",
            },
          }
        : {}),
      activityAtMs: BigInt(Math.trunc(sub.activityAtMs ?? (sub.activity ? nowMs : 0))),
    }));

    return { subagents };
  });

  // ===========================================================================
  // Exported `MemoryControllerHandle` Implementation
  // ===========================================================================
  const applyExplicitMemoryAction: MemoryControllerHandle["applyExplicitMemoryAction"] = async (
    input,
  ) => {
    const agentId = requireNonEmptyAgentId(input.agentId, "applyExplicitMemoryAction");
    const scope = input.scope === "user" ? "user" : "agent";
    const tier = input.tier ?? "log";
    const memoryDir =
      scope === "user" ? resolveUserMemoryShardDir(agentId) : resolveAgentMemoryDir(agentId);

    if (input.action === "write") {
      const { added, factId, normalized } = stampExplicitAndWriteMemoryDir(
        memoryDir,
        input.fact,
        tier,
        Date.now(),
      );
      if (!normalized) {
        return { ok: false, message: "Memory fact cannot be empty." };
      }
      await fanOutMemoryFactsChanged(agentId, scope);
      return {
        ok: true,
        message: added
          ? `Remembered (${scope}/${tier}): ${normalized}`
          : `Already remembered and marked explicit (${scope}): ${normalized}`,
        factId,
      };
    }

    const { removed, factId, normalized } = forgetFromMemoryDir(memoryDir, input.fact);
    if (!removed) {
      return {
        ok: false,
        message: `No matching fact found in ${scope} memory.`,
      };
    }
    await fanOutMemoryFactsChanged(agentId, scope);
    return {
      ok: true,
      message: `Forgot (${scope}): ${normalized}`,
      factId,
    };
  };

  const applyUpdateStateAction: MemoryControllerHandle["applyUpdateStateAction"] = async (
    input,
  ) => {
    if (input.target === "memory") {
      const res = await applyExplicitMemoryAction({
        agentId: input.agentId,
        action: input.action,
        fact: input.fact,
        tier: input.tier,
        scope: input.scope,
      });
      return {
        ok: res.ok,
        message: res.message,
        ...(res.factId ? { id: res.factId } : {}),
      };
    }

    const agentId = requireNonEmptyAgentId(input.agentId, "applyUpdateStateAction(skill)");
    const botSkillsDir = resolveAgentBotSkillsDir(agentId);
    if (input.action === "write") {
      const skillName = String(input.name ?? input.id ?? "").trim();
      const body = String(input.body ?? "").trim();
      if (!skillName || !body) {
        return {
          ok: false,
          message: "Skill name and non-empty body are required.",
        };
      }
      const saved = upsertSkillOnDisk({
        rootSkillsDir: botSkillsDir,
        ...(input.id ? { existingId: slugifySkillId(input.id) } : {}),
        name: skillName,
        description: input.description ?? `Skill ${skillName}`,
        contentOrBody: body,
        authorDisplayName: input.byBot === false ? "Owner" : "Bot",
        byBot: input.byBot !== false,
        allowOverwrite: true,
      });
      await emitAgentStateChanged({
        agentId,
        families: ["botSkills"],
        changedAtMs: Date.now(),
      });
      return {
        ok: true,
        message: `Saved skill "${saved.name}" (id ${saved.id}).`,
        id: saved.id,
      };
    }

    const targetKey = String(input.id ?? input.name ?? "").trim();
    if (!targetKey) {
      return { ok: false, message: "Skill id or name is required to delete." };
    }
    const deleted = removeSkillFromDisk(botSkillsDir, targetKey);
    if (!deleted) {
      return { ok: false, message: `No skill "${targetKey}" found.` };
    }
    await emitAgentStateChanged({
      agentId,
      families: ["botSkills"],
      changedAtMs: Date.now(),
    });
    return {
      ok: true,
      message: `Deleted skill "${targetKey}".`,
      id: targetKey,
    };
  };

  const controllerHandle: MemoryControllerHandle = {
    recordTurnForSynthesis(input) {
      if (closed) return;
      const agentId = String(input.agentId ?? "").trim();
      if (!agentId) return;
      try {
        assertSafePosixSegment(agentId, "agentId");
      } catch {
        return;
      }
      if (!isMemorableExchange(input.userText)) {
        return;
      }
      const activeSynth = memoryExt?.synthesisService;
      if (!activeSynth || typeof activeSynth.recordTurn !== "function") {
        return;
      }
      fs.mkdirSync(resolveAgentDir(agentId), { recursive: true });
      activeSynth.recordTurn(agentId, {
        occurredAt: input.occurredAtMs ?? Date.now(),
        user: input.userText,
        assistant: input.assistantText,
      });
    },

    async flushSynthesisNow(): Promise<readonly string[]> {
      if (closed) return [];
      const activeSynth = memoryExt?.synthesisService;
      if (!activeSynth || typeof activeSynth.runNow !== "function") {
        return [];
      }
      const outcomes = await activeSynth.runNow();
      return Array.isArray(outcomes) ? outcomes.map(String) : [];
    },

    applyExplicitMemoryAction,
    applyUpdateStateAction,

    async upsertRunningSubagent(agentId, subagent, emitListChanged) {
      if (closed) return;
      const safeAgentId = requireNonEmptyAgentId(agentId, "upsertRunningSubagent");
      let map = runningSubagentsByAgent.get(safeAgentId);
      if (!map) {
        map = new Map();
        runningSubagentsByAgent.set(safeAgentId, map);
      }
      const isNew = !map.has(subagent.subagentId);
      map.set(subagent.subagentId, { ...subagent });

      const nowMs = Date.now();
      if (isNew || emitListChanged) {
        // Binary Rule §2.3.3: omit `subagentActivity` so client re-fetches `ListGrokBotSubagents`
        await emitAgentStateChanged({
          agentId: safeAgentId,
          families: ["subagents"],
          changedAtMs: nowMs,
        });
      } else if (subagent.activity) {
        await emitAgentStateChanged({
          agentId: safeAgentId,
          families: [],
          changedAtMs: nowMs,
          subagentActivity: [
            {
              subagentId: subagent.subagentId,
              activity: {
                kind: subagent.activity.kind,
                tool: subagent.activity.tool,
                detail: subagent.activity.detail,
                target: subagent.activity.target ?? "",
                callId: subagent.activity.callId ?? "",
              },
              atMs: BigInt(Math.trunc(subagent.activityAtMs ?? nowMs)),
            },
          ],
        });
      }
    },

    async removeRunningSubagent(agentId, subagentId) {
      if (closed) return;
      const safeAgentId = requireNonEmptyAgentId(agentId, "removeRunningSubagent");
      const map = runningSubagentsByAgent.get(safeAgentId);
      if (!map || !map.has(subagentId)) return;
      map.delete(subagentId);
      if (map.size === 0) {
        runningSubagentsByAgent.delete(safeAgentId);
      }
      await emitAgentStateChanged({
        agentId: safeAgentId,
        families: ["subagents"],
        changedAtMs: Date.now(),
      });
    },

    close() {
      if (closed) return;
      closed = true;
      if (activeMemoryByWatchHub.get(deps.watchHub) === handle) {
        activeMemoryByWatchHub.delete(deps.watchHub);
      }
      pendingUploads.clear();
      runningSubagentsByAgent.clear();

      if (typeof rawBroadcastFrame === "function") {
        (deps.watchHub as any).publishAgentStateChanged = origPublishAgentStateChanged;
      }
      if (memoryExt && origCreateAgentState) {
        memoryExt.createAgentState = origCreateAgentState;
      }
      if (synthService && origRunAgent) {
        synthService.runAgent = origRunAgent;
      }
      if (createdSynthesisInternally && memoryExt?.synthesisService) {
        try {
          memoryExt.synthesisService.dispose?.();
        } catch {}
        memoryExt.synthesisService = null;
      }
    },
  };
  const handle: MemoryControllerHandle = controllerHandle;
  activeMemoryByWatchHub.set(deps.watchHub, handle);
  return handle;
}
