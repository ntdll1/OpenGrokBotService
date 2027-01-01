import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ExecutorResourceAccessor,
  ReadyBoxConnection,
  SandContext,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";
import type { OpenGrokBotConfig } from "../config.ts";
import {
  ConnectCode,
  ConnectRpcError,
  type ConnectErrorCode,
} from "../proto/connect-framing.ts";
import { createDetachedSandContext } from "./remote-worker-sand-box.ts";
import type { IRemoteFileBox, WorkerEndpoint } from "./worker-pool-registry.ts";

const localRequire = createRequire(import.meta.url);
let cachedPortedCore: typeof PortedCoreNamespace | null = null;

function getPortedCore(): typeof PortedCoreNamespace {
  if (!cachedPortedCore) {
    cachedPortedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;
  }
  return cachedPortedCore;
}

/** Default remote sandbox directory used to stage user-uploaded attachments before a turn. */
export const DEFAULT_REMOTE_STAGING_ROOT = "/tmp/ogbs-uploads";

/** Default remote sandbox directory where user/global skills (`<skillId>/SKILL.md` + helper files) live. */
export const DEFAULT_REMOTE_SKILLS_ROOT = "/home/box/.sand/workflows";

/** Canonical mount root for `aiserver.v1.AgentStoreService` inside `sand` containers. */
export const AGENT_STORE_MOUNT_ROOT = "/cursor/stores";

/** Canonical box data roots recognized by `Grok Bot 1.17.0` (`isBoxAgentMediaPath` / `Tc`). */
export const SAND_BOX_DATA_ROOT = "/home/box/sand-data";
export const SAND_BOX_MODEL_VISIBLE_DATA_ROOT = "/home/box/agent-data";

/**
 * Normalizes a client-supplied attachment path or `file://` URI into a clean local/POSIX path.
 */
export function normalizeAttachmentReadPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("file:")) {
    return trimmed;
  }
  try {
    return fileURLToPath(trimmed);
  } catch {
    const stripped = trimmed.replace(/^file:\/+/, "/");
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}

export const ALLOWED_AGENT_MEDIA_SUBDIRS: ReadonlySet<string> = new Set([
  "attachments",
  "assets",
]);

export interface ParsedAgentMediaReference {
  readonly agentId: string;
  readonly subDir: string | undefined;
  readonly relSegments: readonly string[];
}

/**
 * Parses explicit `/agents/<agentId>/...` references across model-visible box aliases
 * (`/home/box/agent-data/agents/...`, `/home/box/sand-data/agents/...`), Host-A
 * `${cursorScratchDir}/agents/...`, and POSIX `/agents/<agentId>/...` paths.
 * Throws `ConnectRpcError.permissionDenied` immediately on control characters or `..` traversal.
 */
export function parseExplicitAgentMediaReference(
  normalizedPath: string,
  cursorScratchDir?: string,
): ParsedAgentMediaReference | null {
  if (/[\u0000-\u001f\u007f]/.test(normalizedPath)) {
    throw ConnectRpcError.permissionDenied("Attachment path contains illegal control characters");
  }
  const posixView = normalizedPath.replace(/\\/g, "/");

  for (const boxRoot of [SAND_BOX_MODEL_VISIBLE_DATA_ROOT, SAND_BOX_DATA_ROOT]) {
    const base = `${boxRoot}/agents`;
    if (posixView === base || posixView.startsWith(`${base}/`)) {
      const rest = posixView.slice(base.length).replace(/^\/+/, "");
      const rawSegs = rest.length > 0 ? rest.split("/") : [];
      if (rawSegs.some((s) => s === "" || s === "." || s === "..")) {
        throw ConnectRpcError.permissionDenied(`Path traversal rejected in "${normalizedPath}"`);
      }
      if (rawSegs.length === 0) {
        throw ConnectRpcError.permissionDenied(`Missing agentId in "${normalizedPath}"`);
      }
      return {
        agentId: rawSegs[0]!,
        subDir: rawSegs[1],
        relSegments: rawSegs.slice(2),
      };
    }
  }

  if (cursorScratchDir) {
    if (posixView.split("/").includes("..")) {
      const candidateProbe = path.resolve(normalizedPath);
      const scratchResolved = path.resolve(cursorScratchDir);
      if (
        candidateProbe === scratchResolved ||
        candidateProbe.startsWith(`${scratchResolved}${path.sep}`)
      ) {
        throw ConnectRpcError.permissionDenied(`Path traversal rejected in "${normalizedPath}"`);
      }
    }
    const agentsRoot = path.resolve(cursorScratchDir, "agents");
    const resolvedCandidate = path.resolve(normalizedPath);
    if (
      resolvedCandidate === agentsRoot ||
      resolvedCandidate.startsWith(`${agentsRoot}${path.sep}`)
    ) {
      const rel = path.relative(agentsRoot, resolvedCandidate);
      const segs = rel.length > 0 ? rel.split(path.sep).filter(Boolean) : [];
      if (segs.length === 0) {
        throw ConnectRpcError.permissionDenied("Direct access to agents root directory is forbidden");
      }
      return {
        agentId: segs[0]!,
        subDir: segs[1],
        relSegments: segs.slice(2),
      };
    }
  }

  const genericMatch = /(?:^|\/)agents\/([^/]+)(?:\/(.*))?$/.exec(posixView);
  if (genericMatch?.[1]) {
    const agentSeg = genericMatch[1];
    if (agentSeg === "." || agentSeg === "..") {
      throw ConnectRpcError.permissionDenied(`Invalid agent segment in "${normalizedPath}"`);
    }
    const tail = (genericMatch[2] ?? "").replace(/\/+$/, "");
    const tailSegs = tail.length > 0 ? tail.split("/") : [];
    if (tailSegs.some((s) => s === "" || s === "." || s === "..")) {
      throw ConnectRpcError.permissionDenied(`Path traversal rejected in "${normalizedPath}"`);
    }
    return {
      agentId: agentSeg,
      subDir: tailSegs[0],
      relSegments: tailSegs.slice(1),
    };
  }

  return null;
}

/**
 * Resolves a normalized attachment path (including `/home/box/agent-data/agents/...` or
 * `/home/box/sand-data/agents/...` model-visible aliases) to a Host-A local filesystem candidate.
 */
export function resolveHostPathForAttachmentRead(
  normalizedPath: string,
  cursorScratchDir?: string,
  resolveAgentDir?: (agentId: string) => string | undefined,
): string {
  for (const boxRoot of [SAND_BOX_MODEL_VISIBLE_DATA_ROOT, SAND_BOX_DATA_ROOT]) {
    const prefix = `${boxRoot}/agents/`;
    if (normalizedPath.startsWith(prefix)) {
      const rel = normalizedPath.slice(prefix.length);
      const segments = rel.split("/").filter(Boolean);
      if (segments.length > 0 && !segments.some((s) => s === "." || s === "..")) {
        const [targetAgentId, ...rest] = segments;
        const customAgentDir = targetAgentId ? resolveAgentDir?.(targetAgentId) : undefined;
        if (customAgentDir) {
          return path.resolve(customAgentDir, ...rest);
        }
        if (cursorScratchDir) {
          return path.resolve(cursorScratchDir, "agents", ...segments);
        }
      }
    }
  }
  return path.resolve(normalizedPath);
}

/**
 * Verifies that `candidatePath` is lexically beneath at least one `allowedRoots` directory AND,
 * if present on disk, that `await fs.promises.realpath(candidatePath)` resolves strictly beneath
 * `await fs.promises.realpath(allowedRoot) + path.sep` (blocking all file & directory symlink escapes).
 */
export async function verifyRealpathStrictlyUnderRoots(
  candidatePath: string,
  allowedRoots: readonly string[],
): Promise<{ status: "ok"; realPath: string; sizeBytes: number } | { status: "not-found" }> {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoots = allowedRoots.map((r) => path.resolve(r));
  const matchingRoots = resolvedRoots.filter((root) =>
    resolvedCandidate.startsWith(`${root}${path.sep}`),
  );
  if (matchingRoots.length === 0) {
    throw ConnectRpcError.permissionDenied(
      `Attachment path "${candidatePath}" is outside allowed agent (attachments|assets) roots`,
    );
  }

  let lst: fs.Stats;
  try {
    lst = await fs.promises.lstat(resolvedCandidate);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      // Walk up ancestors inside `matchingRoots` to ensure an intermediate symlinked directory did not escape
      for (const root of matchingRoots) {
        if (!fs.existsSync(root)) {
          continue;
        }
        const realRoot = await fs.promises.realpath(root);
        let cursor = path.dirname(resolvedCandidate);
        while (cursor === root || cursor.startsWith(`${root}${path.sep}`)) {
          if (fs.existsSync(cursor)) {
            let realCursor: string;
            try {
              realCursor = await fs.promises.realpath(cursor);
            } catch {
              throw ConnectRpcError.permissionDenied(
                `Dangling symlink directory rejected in "${candidatePath}"`,
              );
            }
            if (realCursor !== realRoot && !realCursor.startsWith(`${realRoot}${path.sep}`)) {
              throw ConnectRpcError.permissionDenied(
                `Symlink directory escape rejected for "${candidatePath}"`,
              );
            }
            break;
          }
          const parent = path.dirname(cursor);
          if (parent === cursor) break;
          cursor = parent;
        }
      }
      return { status: "not-found" };
    }
    throw ConnectRpcError.permissionDenied(
      `Attachment path "${candidatePath}" cannot be accessed`,
    );
  }

  const realAllowedRoots: string[] = [];
  for (const root of matchingRoots) {
    if (fs.existsSync(root)) {
      realAllowedRoots.push(await fs.promises.realpath(root));
    }
  }
  if (realAllowedRoots.length === 0) {
    throw ConnectRpcError.permissionDenied(
      `Allowed agent attachment root does not exist for "${candidatePath}"`,
    );
  }

  let realCandidate: string;
  try {
    realCandidate = await fs.promises.realpath(resolvedCandidate);
  } catch {
    // `lstat` succeeded (e.g. `lst.isSymbolicLink() === true`) while `realpath` failed -> dangling symlink!
    void lst;
    throw ConnectRpcError.permissionDenied(
      `Dangling or escaping symlink rejected for "${candidatePath}"`,
    );
  }

  const isStrictlyConfined = realAllowedRoots.some((realRoot) =>
    realCandidate.startsWith(`${realRoot}${path.sep}`),
  );
  if (!isStrictlyConfined) {
    throw ConnectRpcError.permissionDenied(
      `Symlink escape rejected: "${candidatePath}" resolved outside allowed agent media directory`,
    );
  }

  const st = await fs.promises.stat(realCandidate);
  if (!st.isFile()) {
    throw ConnectRpcError.permissionDenied(
      `Attachment path "${candidatePath}" is not a regular file`,
    );
  }

  return {
    status: "ok",
    realPath: realCandidate,
    sizeBytes: st.size,
  };
}

/** Default byte ceiling (64 MiB) for cross-host attachment staging and remote artifact pulls. */
export const DEFAULT_MAX_BRIDGE_FILE_BYTES = 64 * 1024 * 1024;

/** Default byte limit (4 MiB) for `AgentStoreService/ReadAgentStoreFile` text responses when omitted. */
export const DEFAULT_AGENT_STORE_READ_BYTE_LIMIT = 4 * 1024 * 1024;

/** Default presigned `/blobs/<key>` URL lifetime (15 minutes). */
export const DEFAULT_PRESIGNED_BLOB_TTL_MS = 15 * 60 * 1000;

/** Allowed remote sandbox roots from which `SendMessage` / `SendToUser` artifacts may be pulled. */
export const DEFAULT_ALLOWED_REMOTE_ARTIFACT_ROOTS: readonly string[] = Object.freeze([
  "/workspace",
  "/home/box",
  "/tmp",
  AGENT_STORE_MOUNT_ROOT,
]);

/**
 * Container paths that are unconditionally forbidden for remote artifact downloads and store reads,
 * even if custom roots are configured.
 */
export const SENSITIVE_FORBIDDEN_BOX_PREFIXES: readonly string[] = Object.freeze([
  "/etc",
  "/run/sand-exec-peer-auth",
  "/var/run/sand-exec-peer-auth",
  "/proc",
  "/sys",
  "/dev",
  "/root",
]);

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** Blob keys must NEVER start with `.` (blocks `.blob-owners.json` and dotfiles). */
const SAFE_BLOB_KEY_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
export const BLOB_OWNERS_METADATA_FILENAME = ".blob-owners.json";
export const SYSTEM_BLOB_OWNER = "__system__";
const ASCII_CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/g;
const HAS_CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

/** Protobuf numeric enum constants matching `aiserver.v1.GrokBotAttachmentReadOutcome`. */
export const AttachmentReadOutcome = Object.freeze({
  UNSPECIFIED: 0,
  STORE: 1,
  NOT_IN_STORE: 2,
  NO_STORAGE: 3,
} as const);

/** Protobuf numeric enum constants matching `aiserver.v1.AgentStoreDirectoryListingMode`. */
export const StoreDirectoryListingMode = Object.freeze({
  UNSPECIFIED: 0,
  DIRECTORY_PAGE: 1,
  COMPLETE_FLAT_STORE: 2,
  COMPLETE_FLAT_SUBTREE: 3,
  FLAT_STORE_PAGE: 4,
} as const);

/** Protobuf numeric enum constants matching `aiserver.v1.AgentStoreDocumentVisibility`. */
export const StoreDocumentVisibility = Object.freeze({
  UNSPECIFIED: 0,
  PRIVATE: 1,
  TEAM_VIEW: 2,
  PUBLIC: 3,
} as const);

export type RemoteFileBridgeErrorCode =
  | "INVALID_FILENAME"
  | "INVALID_PATH_SEGMENT"
  | "INVALID_REMOTE_PATH"
  | "REMOTE_PATH_FORBIDDEN"
  | "STORE_PATH_OUTSIDE_CONFINEMENT"
  | "STORE_SYMLINK_ESCAPE"
  | "STORE_READ_ONLY"
  | "FILE_EMPTY"
  | "FILE_TOO_LARGE"
  | "ARTIFACT_TOO_LARGE"
  | "REMOTE_FILE_NOT_FOUND"
  | "LOCAL_SOURCE_NOT_FOUND"
  | "REMOTE_BOX_UNAVAILABLE"
  | "REMOTE_TRANSFER_FAILED";

export class RemoteFileBridgeError extends ConnectRpcError {
  public readonly bridgeCode: RemoteFileBridgeErrorCode;
  public readonly targetPath?: string;

  constructor(options: {
    message: string;
    bridgeCode: RemoteFileBridgeErrorCode;
    connectCode: ConnectErrorCode;
    targetPath?: string;
    cause?: unknown;
  }) {
    super(options.message, options.connectCode, { cause: options.cause });
    this.name = "RemoteFileBridgeError";
    this.bridgeCode = options.bridgeCode;
    this.targetPath = options.targetPath;
  }
}

/**
 * Optional metadata returned by `IInspectableRemoteFileBox.listDirectory` / `statFile`
 * (used by test stubs or optimized `RoutingWorkerSandBox` implementations; falls back
 * transparently to `:1337` `ReadyBoxConnection.resourceAccessor` when absent).
 */
export interface RemoteBoxEntryStat {
  /** Entry name or POSIX path relative to the queried directory. */
  name: string;
  /** Absolute POSIX path inside the sandbox container. */
  boxPath?: string;
  isDirectory: boolean;
  isSymlink?: boolean;
  /** Resolved symlink target when `isSymlink` is true. */
  realpath?: string;
  sizeBytes?: number;
  lastModifiedMs?: number;
  etag?: string;
}

/**
 * Optional extensions over `IRemoteFileBox` for direct symlink `realpath` checks and directory listings.
 * `RemoteFileAndStoreBridge` only requires `IRemoteFileBox`, automatically probing `:1337`
 * `ReadyBoxConnection.resourceAccessor` (`shellExecutorResource` / `lsExecutorResource`) when these
 * optional methods are not provided on `fileBox`.
 */
export interface IInspectableRemoteFileBox extends IRemoteFileBox {
  realpath?(ctx: SandContext, agentId: string, boxPath: string): Promise<string>;
  listDirectory?(ctx: SandContext, agentId: string, boxDirPath: string): Promise<RemoteBoxEntryStat[]>;
}

/** Minimal `AttachmentsService` contract matching `HostExtensions.Attachments` in `e4c9fc7-core.cjs`. */
export interface HostAttachmentsServiceLike {
  ingestBytes(
    agentDir: string,
    filename: string,
    data: Uint8Array,
  ): Promise<{ absolutePath: string; hash?: string; bytes?: number }>;
  ingest?(
    agentDir: string,
    sourcePath: string,
  ): Promise<{ absolutePath: string; hash?: string; bytes?: number }>;
}

/** Minimal `SkillStore` item shape compatible with `FileSkillStore.list()` / `GlobalSkillLibrary`. */
export interface SkillStoreEntryLike {
  id: string;
  name?: string;
  description?: string;
  body?: string;
  filePath?: string | null;
  helperScripts?: readonly string[];
  /** Optional explicit helper file payloads for in-memory skill stores (`relPath -> content`). */
  files?: Readonly<Record<string, string | Uint8Array>>;
}

/** Minimal `SkillStore` contract compatible with `FileSkillStore` (`session.skills`). */
export interface HostSkillStoreLike {
  list?: () => Iterable<SkillStoreEntryLike>;
  listAll?: () => Iterable<SkillStoreEntryLike>;
  getLocation?: () => string | null | undefined;
}

export interface StageUserAttachmentSource {
  /** Original client-reported filename (may contain untrusted `../` or `\` segments). */
  fileName: string;
  /** Raw bytes in memory (highest precedence if supplied). */
  bytes?: Uint8Array;
  /** Key inside `${DATA_DIR}/blobs/<blobKey>` from a completed `/blobs/<key>` upload. */
  blobKey?: string;
  /** Same-origin `/blobs/<key>` URL (signed or unsigned) from `BeginGrokBotAttachmentUpload`. */
  blobUrl?: string;
  /** Host-A local filesystem path (e.g. from `AttachmentsService`). */
  localPath?: string;
  /** Optional explicit MIME type override; inferred from magic bytes + extension when omitted. */
  mimeType?: string;
}

export interface StageUserAttachmentInput extends StageUserAttachmentSource {
  agentId: string;
  messageId?: string;
  /** Optional override for staging root (defaults to `bridge.stagingRootDir`, `/tmp/ogbs-uploads`). */
  stagingRootDir?: string;
  /** Optional override for max upload size in bytes (defaults to `bridge.maxUploadBytes`, 64 MiB). */
  maxBytes?: number;
  /** Optional pre-reserved basenames in the same message batch for collision-free naming. */
  usedBasenames?: Set<string>;
  /**
   * Optional direct `:1337` `ExecutorResourceAccessor`; when supplied alongside `useExecDaemonHelper`,
   * uploads via `portedCore.uploadFileViaExecDaemon` instead of `fileBox.uploadFile`.
   */
  resourceAccessor?: ExecutorResourceAccessor;
}

export interface StageUserAttachmentsBatchInput {
  agentId: string;
  messageId?: string;
  attachments: readonly StageUserAttachmentSource[];
  stagingRootDir?: string;
  maxBytes?: number;
  resourceAccessor?: ExecutorResourceAccessor;
}

export interface StagedRemoteAttachment {
  agentId: string;
  messageId: string;
  originalFileName: string;
  safeBasename: string;
  remotePath: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
  workerId?: string;
}

export interface PullRemoteArtifactInput {
  agentId: string;
  remotePath: string;
  /** Optional Host-A `agentDir` for `AttachmentsService.ingestBytes(agentDir, safeBasename, bytes)`. */
  agentDir?: string;
  /** Optional filename override (always sanitized via `sanitizeAttachmentBasename`). */
  fileName?: string;
  /** Maximum permitted artifact byte size (defaults to `bridge.maxArtifactBytes`, 64 MiB). */
  maxBytes?: number;
  /** Presigned URL TTL in ms (defaults to 15 minutes). */
  presignTtlMs?: number;
  /** Optional owning tenant `userId` to bind on the ingested `/blobs/att-*` record & presigned URL. */
  ownerUserId?: string | number;
}

export interface GrokBotAttachmentReadDescriptor {
  path: string;
  outcome: number;
  url: string;
  expiresAtMs: number;
  contentType: string;
  sizeBytes: number;
  etag: string;
}

export interface PulledRemoteArtifact {
  agentId: string;
  remotePath: string;
  safeBasename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  /** Host-A path returned by `AttachmentsService.ingestBytes` when `attachmentsService` is wired. */
  ingestedPath?: string;
  /** Content-addressed key written under `${DATA_DIR}/blobs/<blobKey>` when blob storage is wired. */
  blobKey?: string;
  /** Absolute Host-A file path under `${DATA_DIR}/blobs/<blobKey>` when blob storage is wired. */
  blobPath?: string;
  /** Same-origin HMAC-signed `GET /blobs/<blobKey>?m=GET&exp=...&sig=...` URL for client preview/download. */
  downloadUrl?: string;
  expiresAtMs?: number;
  workerId?: string;
  attachmentRead: GrokBotAttachmentReadDescriptor;
}

export interface SyncSkillsForAgentInput {
  agentId: string;
  /** Explicit skill descriptors (supports in-memory tests and custom skill registries). */
  skills?: readonly SkillStoreEntryLike[];
  /** `FileSkillStore`-compatible instance (`session.skills`). */
  skillStore?: HostSkillStoreLike;
  /** Host-A directory containing `<skillId>/SKILL.md` folders. */
  skillsDir?: string;
  /** Target POSIX directory inside the remote worker sandbox (defaults to `/home/box/.sand/workflows`). */
  remoteSkillsRootDir?: string;
  /** Forces re-upload of all skill files even if their SHA-256 matches the cached digest. */
  force?: boolean;
}

export interface SyncedSkillFileRecord {
  relativePath: string;
  remotePath: string;
  sha256: string;
  sizeBytes: number;
  uploaded: boolean;
}

export interface SyncedSkillSummary {
  skillId: string;
  remoteSkillDir: string;
  remoteSkillFilePath: string;
  files: SyncedSkillFileRecord[];
}

export interface SkillSyncReport {
  agentId: string;
  workerId?: string;
  remoteSkillsRootDir: string;
  libraryFingerprint: string;
  uploadedPaths: string[];
  skippedPaths: string[];
  uploadedBytes: number;
  skills: SyncedSkillSummary[];
}

export interface ReadAgentStoreFileInput {
  agentId?: string;
  storeId?: string;
  relativePath?: string;
  shareId?: string;
  contentByteLimit?: number;
}

export interface ReadAgentStoreFileOutput {
  content: string;
  documentOwnerView: {
    visibility: number;
    canShareToTeam: boolean;
  };
  contentTruncated: boolean;
}

export interface ListAgentStoreDirectoryInput {
  agentId?: string;
  storeId?: string;
  shareId?: string;
  relativePath?: string;
  pageSize?: number;
  pageToken?: string;
  preferCompleteFlatStore?: boolean;
  tombstoneMode?: number;
  tombstonesSinceMs?: number | bigint;
  ifVersionEqual?: string;
  allowPaginatedFlatStore?: boolean;
}

export interface AgentStoreFileEntryOutput {
  relPath: string;
  etag: string;
  sizeBytes: number;
  lastModifiedMs: number;
}

export interface ListAgentStoreDirectoryOutput {
  files: AgentStoreFileEntryOutput[];
  subdirs: string[];
  nextPageToken: string;
  mode: number;
  tombstones: never[];
  removedSubdirs: never[];
  listingComplete: boolean;
  tombstoneWatermarkMs: number;
  tombstoneFloorMs: number;
  version: string;
  notModified: boolean;
}

export interface PresignAgentStoreReadsInput {
  agentId?: string;
  storeId?: string;
  shareId?: string;
  relPaths?: readonly string[];
  relPathEtags?: readonly string[];
  isIfMatchFallback?: boolean;
}

export interface PresignAgentStoreReadsOutput {
  instructions: Array<{
    relPath: string;
    url: string;
    expiresAtMs: number;
    ifMatch: string;
  }>;
}

export interface RemoteFileAndStoreBridgeOptions {
  /** Decoupled remote sandbox file transport (`IRemoteFileBox` from `worker-pool-registry.ts`). */
  readonly fileBox: IInspectableRemoteFileBox;
  /** Optional `OpenGrokBotConfig` providing `dataDir`, `publicBaseUrl`, and `jwtSecret` for `/blobs/*`. */
  readonly config?: Pick<OpenGrokBotConfig, "dataDir" | "publicBaseUrl" | "jwtSecret"> & {
    readonly cursorScratchDir?: string;
  };
  /** Optional explicit Host-A `${DATA_DIR}/blobs` directory (overrides `path.join(config.dataDir, "blobs")`). */
  readonly blobsDir?: string;
  /** Optional custom presigned blob URL signer (e.g. `boxVncGatewayProxy.signBlobPresignedUrl`). */
  readonly signBlobUrl?: (
    blobKey: string,
    method: "PUT" | "GET",
    ttlMs?: number,
    ownerUserId?: string | number,
  ) => string;
  /** Optional Host-A `AttachmentsService` (`HostExtensions.Attachments`) for `ingestBytes(...)`. */
  readonly attachmentsService?: HostAttachmentsServiceLike;
  /** Optional resolver mapping `agentId -> Host-A agentDir` for `AttachmentsService.ingestBytes`. */
  readonly resolveAgentDir?: (agentId: string) => string | undefined;
  /** Optional explicit confined Host-A attachment roots per `agentId` for `stageUserAttachment` (`localPath`). */
  readonly allowedStageLocalRootsForAgent?: (agentId: string) => readonly string[];
  /** Optional resolver mapping `agentId -> ownerUserId` for `/blobs/<key>` tenant ownership binding. */
  readonly resolveAgentOwnerUserId?: (agentId: string) => string | undefined;
  /** Optional default `SkillStore` or resolver mapping `agentId -> HostSkillStoreLike`. */
  readonly resolveSkillStore?: (agentId: string) => HostSkillStoreLike | undefined;
  /** Remote sandbox staging directory for user uploads (default `/tmp/ogbs-uploads`). */
  readonly stagingRootDir?: string;
  /** Remote sandbox root directory for synced `SkillStore` folders (default `/home/box/.sand/workflows`). */
  readonly remoteSkillsRootDir?: string;
  /** Allowed remote sandbox roots for `SendMessage` artifact pulls. */
  readonly allowedArtifactRoots?: readonly string[];
  /** Maximum bytes permitted per user attachment upload (default 64 MiB). */
  readonly maxUploadBytes?: number;
  /** Maximum bytes permitted per remote artifact download (default 64 MiB). */
  readonly maxArtifactBytes?: number;
  /** Default `agentId` used for `AgentStoreService` reads when request carries only `storeId`. */
  readonly defaultStoreAgentId?: string;
  /** Injectable clock for deterministic timestamps & presigned URL expirations. */
  readonly now?: () => number;
}

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/tsx; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".sql": "application/sql",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".wasm": "application/wasm",
});

export function sha256Hex(data: Uint8Array | string): string {
  const hash = crypto.createHash("sha256");
  if (typeof data === "string") {
    hash.update(data, "utf8");
  } else {
    hash.update(data);
  }
  return hash.digest("hex");
}

/**
 * Infers MIME type using binary magic headers first and POSIX filename extension second.
 */
export function inferMimeType(fileName: string, data?: Uint8Array): string {
  if (data && data.byteLength >= 4) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      data.byteLength >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    ) {
      return "image/png";
    }
    // JPEG: FF D8 FF
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
      return "image/jpeg";
    }
    // GIF87a / GIF89a
    if (
      data.byteLength >= 6 &&
      data[0] === 0x47 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x38 &&
      (data[4] === 0x37 || data[4] === 0x39) &&
      data[5] === 0x61
    ) {
      return "image/gif";
    }
    // WebP: RIFF....WEBP
    if (
      data.byteLength >= 12 &&
      data[0] === 0x52 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x46 &&
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50
    ) {
      return "image/webp";
    }
    // PDF: %PDF-
    if (
      data.byteLength >= 5 &&
      data[0] === 0x25 &&
      data[1] === 0x50 &&
      data[2] === 0x44 &&
      data[3] === 0x46 &&
      data[4] === 0x2d
    ) {
      return "application/pdf";
    }
    // ZIP: PK\x03\x04
    if (data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04) {
      return "application/zip";
    }
    // GZIP: 1F 8B
    if (data[0] === 0x1f && data[1] === 0x8b) {
      return "application/gzip";
    }
    // WASM: 00 61 73 6D
    if (data[0] === 0x00 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d) {
      return "application/wasm";
    }
  }

  const normalized = fileName.replace(/\\/g, "/");
  const ext = path.posix.extname(path.posix.basename(normalized)).toLowerCase();
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

/**
 * Strictly sanitizes an untrusted attachment filename using `path.posix.basename(...)` after
 * normalizing Windows `\` separators and stripping ASCII control characters.
 * Rejects empty results, `.` and `..` so user uploads can never traverse outside the staging folder.
 */
export function sanitizeAttachmentBasename(
  rawFileName: unknown,
  options?: { fallbackBasename?: string; maxLength?: number },
): string {
  if (typeof rawFileName !== "string") {
    throw new RemoteFileBridgeError({
      message: `Invalid attachment filename type: ${typeof rawFileName}`,
      bridgeCode: "INVALID_FILENAME",
      connectCode: ConnectCode.InvalidArgument,
    });
  }

  // Normalize Windows backslashes before `path.posix.basename` so `..\foo\bar.png` -> `bar.png`
  const slashNormalized = rawFileName.replace(/\\/g, "/").replace(ASCII_CONTROL_CHAR_REGEX, "");
  // Strip trailing slashes only if not valid? Wait: `../../` has basename `..` which must be rejected!
  // Check if raw ends with `/` or `/.` or `/..` so directory-only traversal strings like `../../` never turn into a parent folder name:
  const trimmedRaw = slashNormalized.trim();
  if (
    trimmedRaw.length === 0 ||
    trimmedRaw.endsWith("/") ||
    trimmedRaw === "." ||
    trimmedRaw === ".." ||
    trimmedRaw.endsWith("/.") ||
    trimmedRaw.endsWith("/..")
  ) {
    if (options?.fallbackBasename) {
      return sanitizeAttachmentBasename(options.fallbackBasename);
    }
    throw new RemoteFileBridgeError({
      message: `Invalid or empty attachment filename "${rawFileName}"`,
      bridgeCode: "INVALID_FILENAME",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawFileName,
    });
  }

  let base = path.posix.basename(trimmedRaw).replace(/[\\/]/g, "").trim();
  // Prevent hidden dot-only filenames like "..." or "." or ".."
  if (base.length === 0 || base === "." || base === ".." || /^\.+$/.test(base)) {
    if (options?.fallbackBasename) {
      return sanitizeAttachmentBasename(options.fallbackBasename);
    }
    throw new RemoteFileBridgeError({
      message: `Attachment filename "${rawFileName}" resolves to an invalid basename`,
      bridgeCode: "INVALID_FILENAME",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawFileName,
    });
  }

  const maxLength = options?.maxLength ?? 180;
  if (base.length > maxLength) {
    const ext = path.posix.extname(base).slice(0, 24);
    const stemMax = Math.max(1, maxLength - ext.length);
    const stem = base.slice(0, base.length - ext.length).slice(0, stemMax);
    base = `${stem}${ext}`;
  }

  return base;
}

/**
 * Validates a single staging/skill directory identifier segment (`agentId`, `messageId`, `skillId`)
 * against `/^[A-Za-z0-9._-]{1,128}$/` while forbidding `.` and `..`.
 */
export function assertSafePosixSegment(rawSegment: unknown, label: string): string {
  if (typeof rawSegment !== "string") {
    throw new RemoteFileBridgeError({
      message: `${label} must be a string`,
      bridgeCode: "INVALID_PATH_SEGMENT",
      connectCode: ConnectCode.InvalidArgument,
    });
  }
  const trimmed = rawSegment.trim();
  if (
    !SAFE_SEGMENT_PATTERN.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..")
  ) {
    throw new RemoteFileBridgeError({
      message: `Invalid ${label} "${rawSegment}": must match /^[A-Za-z0-9._-]{1,128}$/ without "." or ".."`,
      bridgeCode: "INVALID_PATH_SEGMENT",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawSegment,
    });
  }
  return trimmed;
}

function isWithinPosixRoot(rootDir: string, candidatePath: string, allowEqualRoot = false): boolean {
  const normalizedRoot = rootDir === "/" ? "/" : rootDir.replace(/\/+$/, "");
  if (allowEqualRoot && candidatePath === normalizedRoot) {
    return true;
  }
  const prefix = normalizedRoot === "/" ? "/" : `${normalizedRoot}/`;
  return candidatePath.startsWith(prefix);
}

function hitsSensitiveForbiddenBoxPath(resolvedPosixPath: string): string | undefined {
  for (const forbidden of SENSITIVE_FORBIDDEN_BOX_PREFIXES) {
    if (isWithinPosixRoot(forbidden, resolvedPosixPath, true)) {
      return forbidden;
    }
  }
  return undefined;
}

/**
 * Validates and canonicalizes a remote sandbox artifact path referenced by `SendMessage` / `SendToUser`.
 * Enforces absolute POSIX syntax, rejects `..` escapes and sensitive container directories
 * (`/etc`, `/run/sand-exec-peer-auth`, `/proc`, `/sys`, `/dev`, `/root`), and confines reads to
 * allowed sandbox roots (`/workspace`, `/home/box`, `/tmp`, `/cursor/stores`).
 */
export function resolveConfinedRemoteArtifactPath(
  rawRemotePath: unknown,
  allowedRoots: readonly string[] = DEFAULT_ALLOWED_REMOTE_ARTIFACT_ROOTS,
): string {
  if (typeof rawRemotePath !== "string" || rawRemotePath.trim().length === 0) {
    throw new RemoteFileBridgeError({
      message: "Remote artifact path must be a non-empty POSIX path",
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
    });
  }
  if (HAS_CONTROL_CHAR_REGEX.test(rawRemotePath) || rawRemotePath.includes("\\")) {
    throw new RemoteFileBridgeError({
      message: `Remote artifact path contains illegal control or backslash characters: "${rawRemotePath}"`,
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawRemotePath,
    });
  }
  const trimmed = rawRemotePath.trim();
  if (!trimmed.startsWith("/")) {
    throw new RemoteFileBridgeError({
      message: `Remote artifact path must be an absolute POSIX path: "${rawRemotePath}"`,
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawRemotePath,
    });
  }

  const segments = trimmed.split("/");
  if (segments.includes("..")) {
    throw new RemoteFileBridgeError({
      message: `Remote artifact path traversal ("..") is forbidden: "${rawRemotePath}"`,
      bridgeCode: "REMOTE_PATH_FORBIDDEN",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRemotePath,
    });
  }

  const resolved = path.posix.resolve("/", trimmed);
  const forbiddenPrefix = hitsSensitiveForbiddenBoxPath(resolved);
  if (forbiddenPrefix) {
    throw new RemoteFileBridgeError({
      message: `Access to sensitive container path "${resolved}" (under "${forbiddenPrefix}") is forbidden`,
      bridgeCode: "REMOTE_PATH_FORBIDDEN",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRemotePath,
    });
  }

  const inAllowedRoot = allowedRoots.some((root) => isWithinPosixRoot(root, resolved, false));
  if (!inAllowedRoot) {
    throw new RemoteFileBridgeError({
      message: `Remote artifact path "${resolved}" lies outside permitted sandbox roots (${allowedRoots.join(", ")})`,
      bridgeCode: "REMOTE_PATH_FORBIDDEN",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRemotePath,
    });
  }

  return resolved;
}

export interface ConfinedAgentStoreResolution {
  storeRoot: string;
  boxPath: string;
  normalizedRelPath: string;
}

/**
 * Strictly confines an `AgentStoreService` `(storeId, relativePath)` lookup beneath `/cursor/stores`
 * using `path.posix.resolve("/cursor/stores", ...)`.
 * Any attempt to traverse via `..`, backslashes, NUL/control bytes, or absolute paths outside
 * `/cursor/stores` (such as `/etc/shadow` or `/run/sand-exec-peer-auth/token.sha256`) throws
 * `RemoteFileBridgeError` (`PermissionDenied` / `InvalidArgument`).
 */
export function resolveConfinedAgentStorePath(options: {
  storeId?: string;
  relativePath?: string;
  allowRoot?: boolean;
}): ConfinedAgentStoreResolution {
  const rawStoreId = options.storeId ?? "";
  const rawRelPath = options.relativePath ?? "";
  const allowRoot = options.allowRoot === true;

  if (typeof rawStoreId !== "string" || typeof rawRelPath !== "string") {
    throw new RemoteFileBridgeError({
      message: "AgentStore storeId and relativePath must be strings",
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
    });
  }

  if (HAS_CONTROL_CHAR_REGEX.test(rawStoreId) || HAS_CONTROL_CHAR_REGEX.test(rawRelPath)) {
    throw new RemoteFileBridgeError({
      message: "AgentStore path contains illegal control characters",
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
    });
  }

  let storeRoot = AGENT_STORE_MOUNT_ROOT;
  const trimmedStoreId = rawStoreId.trim();
  if (trimmedStoreId.length > 0) {
    if (
      trimmedStoreId.includes("/") ||
      trimmedStoreId.includes("\\") ||
      trimmedStoreId === "." ||
      trimmedStoreId === ".." ||
      trimmedStoreId.includes("..") ||
      !SAFE_SEGMENT_PATTERN.test(trimmedStoreId)
    ) {
      throw new RemoteFileBridgeError({
        message: `AgentStore storeId "${rawStoreId}" escapes ${AGENT_STORE_MOUNT_ROOT} confinement`,
        bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
        connectCode: ConnectCode.PermissionDenied,
        targetPath: rawStoreId,
      });
    }
    storeRoot = path.posix.resolve(AGENT_STORE_MOUNT_ROOT, trimmedStoreId);
    if (!isWithinPosixRoot(AGENT_STORE_MOUNT_ROOT, storeRoot, false)) {
      throw new RemoteFileBridgeError({
        message: `AgentStore storeId "${rawStoreId}" resolved outside ${AGENT_STORE_MOUNT_ROOT}`,
        bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
        connectCode: ConnectCode.PermissionDenied,
        targetPath: rawStoreId,
      });
    }
  }

  const slashNormalizedRel = rawRelPath.replace(/\\/g, "/").trim();
  if (rawRelPath.includes("\\")) {
    throw new RemoteFileBridgeError({
      message: `AgentStore relativePath "${rawRelPath}" contains forbidden backslash separators`,
      bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRelPath,
    });
  }

  // Reject any `..` segment anywhere in the input before & after `path.posix.resolve`
  if (slashNormalizedRel.split("/").includes("..")) {
    throw new RemoteFileBridgeError({
      message: `AgentStore path traversal ("..") outside ${AGENT_STORE_MOUNT_ROOT} is forbidden: "${rawRelPath}"`,
      bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRelPath,
    });
  }

  const effectiveRel =
    slashNormalizedRel === "" || slashNormalizedRel === "." ? "." : slashNormalizedRel;
  const resolved = path.posix.resolve(storeRoot, effectiveRel);

  const forbiddenPrefix = hitsSensitiveForbiddenBoxPath(resolved);
  if (forbiddenPrefix) {
    throw new RemoteFileBridgeError({
      message: `AgentStore access to sensitive path "${resolved}" is forbidden`,
      bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRelPath,
    });
  }

  if (
    !isWithinPosixRoot(AGENT_STORE_MOUNT_ROOT, resolved, allowRoot) ||
    !isWithinPosixRoot(storeRoot, resolved, allowRoot)
  ) {
    // Distinguish empty file path on ReadAgentStoreFile (`resolved === storeRoot`) vs true escape outside `/cursor/stores`
    if (!allowRoot && (resolved === storeRoot || resolved === AGENT_STORE_MOUNT_ROOT) && !slashNormalizedRel.startsWith("/")) {
      throw new RemoteFileBridgeError({
        message: `AgentStore file read requires a non-empty file path under ${storeRoot}`,
        bridgeCode: "INVALID_REMOTE_PATH",
        connectCode: ConnectCode.InvalidArgument,
        targetPath: rawRelPath,
      });
    }
    throw new RemoteFileBridgeError({
      message: `Path "${rawRelPath}" resolved to "${resolved}", escaping ${storeRoot} confinement`,
      bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawRelPath,
    });
  }

  const normalizedRelPath =
    resolved === storeRoot ? "" : path.posix.relative(storeRoot, resolved);

  return {
    storeRoot,
    boxPath: resolved,
    normalizedRelPath,
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function deduplicateBasename(safeBasename: string, usedBasenames: Set<string>): string {
  if (!usedBasenames.has(safeBasename)) {
    usedBasenames.add(safeBasename);
    return safeBasename;
  }
  const ext = path.posix.extname(safeBasename);
  const stem = safeBasename.slice(0, safeBasename.length - ext.length) || "file";
  let counter = 2;
  while (usedBasenames.has(`${stem}-${counter}${ext}`)) {
    counter += 1;
  }
  const candidate = `${stem}-${counter}${ext}`;
  usedBasenames.add(candidate);
  return candidate;
}

export function extractBlobKeyFromUrl(rawUrl: string): string {
  let pathname: string;
  if (rawUrl.startsWith("/")) {
    pathname = rawUrl.split("?")[0] ?? "/";
  } else {
    try {
      pathname = new URL(rawUrl).pathname;
    } catch {
      throw new RemoteFileBridgeError({
        message: `Invalid blobUrl "${rawUrl}"`,
        bridgeCode: "INVALID_REMOTE_PATH",
        connectCode: ConnectCode.InvalidArgument,
        targetPath: rawUrl,
      });
    }
  }
  const marker = "/blobs/";
  const idx = pathname.indexOf(marker);
  if (idx === -1) {
    throw new RemoteFileBridgeError({
      message: `blobUrl "${rawUrl}" does not reference a /blobs/<key> endpoint`,
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawUrl,
    });
  }
  return decodeURIComponent(pathname.slice(idx + marker.length));
}

export function isValidBlobKey(rawKey: string): boolean {
  return (
    typeof rawKey === "string" &&
    !rawKey.startsWith(".") &&
    !rawKey.includes("..") &&
    SAFE_BLOB_KEY_PATTERN.test(rawKey)
  );
}

export function assertValidBlobKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith(".") || trimmed.includes("..")) {
    throw new RemoteFileBridgeError({
      message: `Forbidden blob key "${rawKey}"`,
      bridgeCode: "INVALID_PATH_SEGMENT",
      connectCode: ConnectCode.PermissionDenied,
      targetPath: rawKey,
    });
  }
  if (!SAFE_BLOB_KEY_PATTERN.test(trimmed)) {
    throw new RemoteFileBridgeError({
      message: `Invalid blob key "${rawKey}"`,
      bridgeCode: "INVALID_PATH_SEGMENT",
      connectCode: ConnectCode.InvalidArgument,
      targetPath: rawKey,
    });
  }
  return trimmed;
}

/**
 * Signs a same-origin `/blobs/<blobKey>` HMAC-SHA256 URL, optionally binding `u=<ownerUserId>`
 * inside the signed payload so `PUT /blobs/<blobKey>` records tenant ownership on write.
 */
export function signPresignedBlobHttpUrl(params: {
  publicBaseUrl: string;
  jwtSecret: string;
  blobKey: string;
  method: "PUT" | "GET";
  expiresAtMs: number;
  ownerUserId?: string | number;
}): string {
  const validKey = assertValidBlobKey(params.blobKey);
  const base = params.publicBaseUrl.replace(/\/+$/, "");
  const uid =
    params.ownerUserId !== undefined && String(params.ownerUserId).trim().length > 0
      ? String(params.ownerUserId).trim()
      : undefined;
  if (uid !== undefined) {
    const sig = crypto
      .createHmac("sha256", params.jwtSecret)
      .update(`blob:${params.method}:${validKey}:${params.expiresAtMs}:${uid}`)
      .digest("base64url");
    return `${base}/blobs/${encodeURIComponent(validKey)}?m=${params.method}&exp=${params.expiresAtMs}&u=${encodeURIComponent(uid)}&sig=${sig}`;
  }
  const sig = crypto
    .createHmac("sha256", params.jwtSecret)
    .update(`blob:${params.method}:${validKey}:${params.expiresAtMs}`)
    .digest("base64url");
  return `${base}/blobs/${encodeURIComponent(validKey)}?m=${params.method}&exp=${params.expiresAtMs}&sig=${sig}`;
}

/**
 * Verifies an HMAC-SHA256 presigned `/blobs/<rawKey>` query string (`?m=PUT|GET&exp=...[&u=...]&sig=...`).
 */
export function verifyPresignedBlobQuery(params: {
  reqUrl: string;
  jwtSecret: string;
  rawKey: string;
  effectiveMethod: "PUT" | "GET";
  nowMs?: number;
}): { valid: boolean; signedOwnerUserId?: string } {
  if (!isValidBlobKey(params.rawKey)) {
    return { valid: false };
  }
  const qIndex = params.reqUrl.indexOf("?");
  if (qIndex === -1) {
    return { valid: false };
  }
  const search = new URLSearchParams(params.reqUrl.slice(qIndex + 1));
  const m = search.get("m");
  const expRaw = search.get("exp");
  const sig = search.get("sig");
  const uidRaw = search.get("u");
  if (m !== params.effectiveMethod || !expRaw || !sig) {
    return { valid: false };
  }
  const exp = Number.parseInt(expRaw, 10);
  if (!Number.isFinite(exp) || exp < (params.nowMs ?? Date.now())) {
    return { valid: false };
  }
  const payload =
    uidRaw !== null && uidRaw.length > 0
      ? `blob:${params.effectiveMethod}:${params.rawKey}:${exp}:${uidRaw}`
      : `blob:${params.effectiveMethod}:${params.rawKey}:${exp}`;
  const expected = crypto
    .createHmac("sha256", params.jwtSecret)
    .update(payload)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false };
  }
  return uidRaw !== null && uidRaw.length > 0
    ? { valid: true, signedOwnerUserId: uidRaw }
    : { valid: true };
}

/**
 * Lightweight persisted tenant ownership registry for `${DATA_DIR}/blobs/<key>`, stored at
 * `${blobsDir}/.blob-owners.json` (which itself is blocked from `/blobs/*` HTTP access because
 * leading-dot keys return `403 Forbidden`). Shared per canonical `blobsDir` in-process and
 * refreshed automatically when on-disk metadata changes.
 */
export class BlobOwnershipStore {
  private static readonly instances = new Map<string, BlobOwnershipStore>();

  public static forBlobsDir(blobsDir: string): BlobOwnershipStore {
    const canonicalDir = path.resolve(blobsDir);
    let existing = BlobOwnershipStore.instances.get(canonicalDir);
    if (!existing) {
      existing = new BlobOwnershipStore(canonicalDir);
      BlobOwnershipStore.instances.set(canonicalDir, existing);
    }
    return existing;
  }

  public readonly blobsDir: string;
  public readonly metadataFilePath: string;
  private readonly ownersByKey = new Map<string, Set<string>>();
  private lastLoadedMtimeMs = -1;

  private constructor(canonicalBlobsDir: string) {
    this.blobsDir = canonicalBlobsDir;
    this.metadataFilePath = path.join(canonicalBlobsDir, BLOB_OWNERS_METADATA_FILENAME);
    this.reloadFromDiskIfNeeded(true);
  }

  private reloadFromDiskIfNeeded(force = false): void {
    try {
      if (!fs.existsSync(this.metadataFilePath)) {
        if (this.lastLoadedMtimeMs !== -1) {
          this.ownersByKey.clear();
          this.lastLoadedMtimeMs = -1;
        }
        return;
      }
      const st = fs.statSync(this.metadataFilePath);
      if (!force && st.mtimeMs === this.lastLoadedMtimeMs) {
        return;
      }
      const raw = JSON.parse(fs.readFileSync(this.metadataFilePath, "utf8")) as {
        owners?: Record<string, string[] | string>;
      };
      this.ownersByKey.clear();
      const mapObj =
        raw && typeof raw === "object" && raw.owners && typeof raw.owners === "object"
          ? raw.owners
          : (raw as unknown as Record<string, string[] | string>);
      if (mapObj && typeof mapObj === "object") {
        for (const [k, v] of Object.entries(mapObj)) {
          if (!isValidBlobKey(k)) continue;
          const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
          const clean = arr.map((x) => String(x).trim()).filter(Boolean);
          if (clean.length > 0) {
            this.ownersByKey.set(k, new Set(clean));
          }
        }
      }
      this.lastLoadedMtimeMs = st.mtimeMs;
    } catch {
      // Ignore corrupt or concurrently replaced metadata snapshot
    }
  }

  private flushToDisk(): void {
    try {
      fs.mkdirSync(this.blobsDir, { recursive: true });
      const serializedOwners: Record<string, string[]> = {};
      for (const [k, set] of this.ownersByKey.entries()) {
        if (set.size > 0) {
          serializedOwners[k] = [...set];
        }
      }
      const payload = JSON.stringify({ version: 1, owners: serializedOwners }, null, 2);
      const tmpFile = `${this.metadataFilePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpFile, this.metadataFilePath);
      try {
        this.lastLoadedMtimeMs = fs.statSync(this.metadataFilePath).mtimeMs;
      } catch {}
    } catch {
      // Best-effort persistence if directory was cleaned up during shutdown
    }
  }

  public addOwner(blobKey: string, ownerUserId: string | number): void {
    if (!isValidBlobKey(blobKey)) return;
    const uid = String(ownerUserId).trim();
    if (!uid) return;
    this.reloadFromDiskIfNeeded();
    let set = this.ownersByKey.get(blobKey);
    if (!set) {
      set = new Set<string>();
      this.ownersByKey.set(blobKey, set);
    }
    if (!set.has(uid)) {
      set.add(uid);
      this.flushToDisk();
    }
  }

  public setExclusiveOwner(blobKey: string, ownerUserId: string | number): void {
    if (!isValidBlobKey(blobKey)) return;
    const uid = String(ownerUserId).trim();
    if (!uid) return;
    this.reloadFromDiskIfNeeded();
    const prev = this.ownersByKey.get(blobKey);
    if (prev && prev.size === 1 && prev.has(uid)) {
      return;
    }
    this.ownersByKey.set(blobKey, new Set([uid]));
    this.flushToDisk();
  }

  public getOwners(blobKey: string): readonly string[] {
    if (!isValidBlobKey(blobKey)) return [];
    this.reloadFromDiskIfNeeded();
    const set = this.ownersByKey.get(blobKey);
    return set ? [...set] : [];
  }

  public hasAnyOwner(blobKey: string): boolean {
    return this.getOwners(blobKey).length > 0;
  }

  public isOwnedBy(blobKey: string, userId: string | number): boolean {
    const uid = String(userId).trim();
    if (!uid) return false;
    return this.getOwners(blobKey).includes(uid);
  }

  public hasWriteConflict(blobKey: string, userId: string | number): boolean {
    const uid = String(userId).trim();
    const owners = this.getOwners(blobKey);
    if (owners.length === 0) {
      return false;
    }
    return !(owners.length === 1 && owners[0] === uid);
  }
}

function buildBlobKey(sha256: string, safeBasename: string): string {
  const extRaw = path.posix.extname(safeBasename).toLowerCase();
  const safeExt = /^[.][a-z0-9]{1,12}$/.test(extRaw) ? extRaw : ".bin";
  return `att-${sha256.slice(0, 40)}${safeExt}`;
}

function serializeSkillMarkdown(skill: SkillStoreEntryLike): string {
  const rawBody = (skill.body ?? "").trim();
  if (rawBody.startsWith("---\n") || rawBody.startsWith("---\r\n")) {
    return rawBody.endsWith("\n") ? rawBody : `${rawBody}\n`;
  }
  const name = (skill.name ?? skill.id).replace(/[\r\n]+/g, " ").trim();
  const description = (skill.description ?? `Skill ${name}`).replace(/[\r\n]+/g, " ").trim();
  const lines = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    rawBody,
    "",
  ];
  return lines.join("\n");
}

function isNotFoundLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const anyErr = err as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
  if (anyErr.code === "ENOENT" || anyErr.code === ConnectCode.NotFound) {
    return true;
  }
  if (anyErr.name === "BoxFileUnreadableError") {
    return true;
  }
  const msg = typeof anyErr.message === "string" ? anyErr.message.toLowerCase() : "";
  if (
    msg.includes("enoent") ||
    msg.includes("file missing") ||
    msg.includes("no such file or directory") ||
    msg.includes("not found")
  ) {
    return true;
  }
  if (anyErr.cause && anyErr.cause !== err) {
    return isNotFoundLikeError(anyErr.cause);
  }
  return false;
}

function isTooLargeLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const anyErr = err as { name?: unknown; message?: unknown; bridgeCode?: unknown };
  if (anyErr.name === "BoxFileTooLargeError" || anyErr.bridgeCode === "ARTIFACT_TOO_LARGE") {
    return true;
  }
  const msg = typeof anyErr.message === "string" ? anyErr.message.toLowerCase() : "";
  return (
    msg.includes("boxfiletoolarge") ||
    msg.includes("over the ") && msg.includes("-byte limit") ||
    msg.includes("exceeds maxbytes") ||
    msg.includes("too large")
  );
}

interface CachedArtifactRecord {
  agentId: string;
  remotePath: string;
  ingestedPath?: string;
  blobKey?: string;
  blobPath?: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

/**
 * Zero-shared-disk cross-host file & store bridge (`M3-T2`) built strictly against `IRemoteFileBox`.
 *
 * Capabilities:
 * 1. Cross-host user attachment upload staging (`stageUserAttachment` / `stageUserAttachments`)
 *    with strict `path.posix.basename` traversal sanitization;
 * 2. Remote `SendMessage` / `SendToUser` artifact pull (`pullRemoteArtifact`,
 *    `createTranscriptAttachmentIngestor`, `resolveAttachmentReads`) into Host-A `AttachmentsService`
 *    and `${DATA_DIR}/blobs` with presigned download URLs and size/path guards;
 * 3. Pre-turn `SkillStore` SHA-256 content-hash incremental sync (`syncSkillsForAgent`);
 * 4. Confined `/cursor/stores` read-only `:1337` adapter for `aiserver.v1.AgentStoreService`
 *    (`readAgentStoreFile`, `listAgentStoreDirectory`, `presignAgentStoreReads`,
 *    `createAgentStoreServiceHandlers`).
 */
export class RemoteFileAndStoreBridge {
  public readonly fileBox: IInspectableRemoteFileBox;
  public readonly stagingRootDir: string;
  public readonly remoteSkillsRootDir: string;
  public readonly allowedArtifactRoots: readonly string[];
  public readonly maxUploadBytes: number;
  public readonly maxArtifactBytes: number;
  public readonly blobsDir: string | undefined;
  public readonly blobOwnershipStore: BlobOwnershipStore | undefined;

  private readonly config:
    | (Pick<OpenGrokBotConfig, "dataDir" | "publicBaseUrl" | "jwtSecret"> & {
        readonly cursorScratchDir?: string;
      })
    | undefined;
  private readonly customSignBlobUrl:
    | ((
        blobKey: string,
        method: "PUT" | "GET",
        ttlMs?: number,
        ownerUserId?: string | number,
      ) => string)
    | undefined;
  private readonly attachmentsService: HostAttachmentsServiceLike | undefined;
  private readonly resolveAgentDir: ((agentId: string) => string | undefined) | undefined;
  private readonly allowedStageLocalRootsForAgent:
    | ((agentId: string) => readonly string[])
    | undefined;
  private resolveAgentOwnerUserId: ((agentId: string) => string | undefined) | undefined;
  private readonly resolveSkillStore: ((agentId: string) => HostSkillStoreLike | undefined) | undefined;
  private readonly defaultStoreAgentId: string;
  private readonly now: () => number;

  /**
   * Incremental skill SHA-256 ledger keyed by `workerScopeKey -> Map<remotePosixPath, sha256Hex>`.
   */
  private readonly syncedSkillHashesByWorker = new Map<string, Map<string, string>>();
  private readonly syncedLibraryFingerprintByWorker = new Map<string, string>();

  /**
   * Lookup index of pulled remote artifacts keyed by `${agentId}\0${path}` (both remote box path
   * and Host-A ingested local path) so `ResolveGrokBotAttachmentReads` resolves immediately.
   */
  private readonly pulledArtifactsIndex = new Map<string, CachedArtifactRecord>();

  constructor(options: RemoteFileAndStoreBridgeOptions) {
    this.fileBox = options.fileBox;
    this.config = options.config;
    this.customSignBlobUrl = options.signBlobUrl;
    this.attachmentsService = options.attachmentsService;
    this.resolveAgentDir = options.resolveAgentDir;
    this.allowedStageLocalRootsForAgent = options.allowedStageLocalRootsForAgent;
    this.resolveAgentOwnerUserId = options.resolveAgentOwnerUserId;
    this.resolveSkillStore = options.resolveSkillStore;
    this.stagingRootDir = (options.stagingRootDir ?? DEFAULT_REMOTE_STAGING_ROOT).replace(/\/+$/, "");
    this.remoteSkillsRootDir = (
      options.remoteSkillsRootDir ?? DEFAULT_REMOTE_SKILLS_ROOT
    ).replace(/\/+$/, "");
    this.allowedArtifactRoots = options.allowedArtifactRoots ?? DEFAULT_ALLOWED_REMOTE_ARTIFACT_ROOTS;
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_BRIDGE_FILE_BYTES;
    this.maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_BRIDGE_FILE_BYTES;
    this.defaultStoreAgentId = options.defaultStoreAgentId ?? "store-reader";
    this.now = options.now ?? (() => Date.now());

    const resolvedBlobsDir =
      options.blobsDir ??
      (options.config?.dataDir ? path.join(options.config.dataDir, "blobs") : undefined);
    if (resolvedBlobsDir) {
      fs.mkdirSync(resolvedBlobsDir, { recursive: true });
      this.blobOwnershipStore = BlobOwnershipStore.forBlobsDir(resolvedBlobsDir);
    }
    this.blobsDir = resolvedBlobsDir;
  }

  public setAgentOwnerResolverIfUnset(resolver: (agentId: string) => string | undefined): void {
    if (!this.resolveAgentOwnerUserId) {
      this.resolveAgentOwnerUserId = resolver;
    }
  }

  /**
   * Signs a same-origin `/blobs/<blobKey>` URL compatible with `HttpEdgeServer.signBlobPresignedUrl`.
   */
  public signBlobDownloadUrl(
    blobKey: string,
    ttlMs = DEFAULT_PRESIGNED_BLOB_TTL_MS,
    ownerUserId?: string | number,
  ): { url: string; expiresAtMs: number } | undefined {
    const validKey = assertValidBlobKey(blobKey);
    const expiresAtMs = this.now() + ttlMs;
    if (this.customSignBlobUrl) {
      return {
        url: this.customSignBlobUrl(validKey, "GET", ttlMs, ownerUserId),
        expiresAtMs,
      };
    }
    if (this.config?.publicBaseUrl && this.config?.jwtSecret) {
      return {
        url: signPresignedBlobHttpUrl({
          publicBaseUrl: this.config.publicBaseUrl,
          jwtSecret: this.config.jwtSecret,
          blobKey: validKey,
          method: "GET",
          expiresAtMs,
          ...(ownerUserId !== undefined ? { ownerUserId } : {}),
        }),
        expiresAtMs,
      };
    }
    return undefined;
  }

  private getAllowedStageLocalRoots(safeAgentId: string): string[] {
    const roots: string[] = [];
    const agentDir = this.resolveAgentDir?.(safeAgentId);
    const resolvedDataDir = this.config?.dataDir ? path.resolve(this.config.dataDir) : undefined;
    const resolvedScratchDir = this.config?.cursorScratchDir
      ? path.resolve(this.config.cursorScratchDir)
      : undefined;
    const resolvedAgentRoot = agentDir ? path.resolve(agentDir) : undefined;

    if (resolvedAgentRoot) {
      roots.push(
        path.resolve(resolvedAgentRoot, "attachments"),
        path.resolve(resolvedAgentRoot, "assets"),
      );
    }
    const extraRoots = this.allowedStageLocalRootsForAgent?.(safeAgentId) ?? [];
    for (const r of extraRoots) {
      const resolved = path.resolve(r);
      if (
        resolved === path.parse(resolved).root ||
        (resolvedDataDir && resolved === resolvedDataDir) ||
        (resolvedScratchDir && resolved === resolvedScratchDir) ||
        (resolvedAgentRoot && resolved === resolvedAgentRoot)
      ) {
        throw new RemoteFileBridgeError({
          message: `Configured stage local root "${r}" is overly broad and forbidden`,
          bridgeCode: "REMOTE_PATH_FORBIDDEN",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: r,
        });
      }
      roots.push(resolved);
    }
    return roots;
  }

  // ==========================================================================
  // ① Cross-Host User Attachment Upload Staging
  // ==========================================================================

  private async loadStageSourceBytes(
    source: StageUserAttachmentSource,
    safeAgentId: string,
  ): Promise<Buffer> {
    if (source.bytes !== undefined) {
      return Buffer.isBuffer(source.bytes)
        ? source.bytes
        : Buffer.from(source.bytes.buffer, source.bytes.byteOffset, source.bytes.byteLength);
    }

    const blobKey =
      source.blobKey !== undefined
        ? assertValidBlobKey(source.blobKey)
        : source.blobUrl !== undefined
          ? assertValidBlobKey(extractBlobKeyFromUrl(source.blobUrl))
          : undefined;

    if (blobKey !== undefined) {
      if (!this.blobsDir) {
        throw new RemoteFileBridgeError({
          message: `Cannot resolve blob "${blobKey}": blobsDir is not configured on RemoteFileAndStoreBridge`,
          bridgeCode: "LOCAL_SOURCE_NOT_FOUND",
          connectCode: ConnectCode.FailedPrecondition,
          targetPath: blobKey,
        });
      }
      const agentOwner = this.resolveAgentOwnerUserId?.(safeAgentId);
      if (
        agentOwner !== undefined &&
        this.blobOwnershipStore &&
        this.blobOwnershipStore.hasAnyOwner(blobKey) &&
        !this.blobOwnershipStore.isOwnedBy(blobKey, agentOwner)
      ) {
        throw new RemoteFileBridgeError({
          message: `Blob "${blobKey}" belongs to another tenant and cannot be staged for agent "${safeAgentId}"`,
          bridgeCode: "REMOTE_PATH_FORBIDDEN",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: blobKey,
        });
      }
      const blobFilePath = path.resolve(this.blobsDir, blobKey);
      const normalizedBlobsRoot = path.resolve(this.blobsDir);
      if (!blobFilePath.startsWith(`${normalizedBlobsRoot}${path.sep}`)) {
        throw new RemoteFileBridgeError({
          message: `Blob key "${blobKey}" escaped blobsDir`,
          bridgeCode: "INVALID_PATH_SEGMENT",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: blobKey,
        });
      }
      try {
        const realBlobsRoot = await fs.promises.realpath(normalizedBlobsRoot);
        const realBlobFile = await fs.promises.realpath(blobFilePath);
        if (!realBlobFile.startsWith(`${realBlobsRoot}${path.sep}`)) {
          throw new RemoteFileBridgeError({
            message: `Blob "${blobKey}" symlink escape rejected`,
            bridgeCode: "REMOTE_PATH_FORBIDDEN",
            connectCode: ConnectCode.PermissionDenied,
            targetPath: blobKey,
          });
        }
        return await fs.promises.readFile(realBlobFile);
      } catch (err) {
        if (err instanceof RemoteFileBridgeError) {
          throw err;
        }
        if (isNotFoundLikeError(err)) {
          throw new RemoteFileBridgeError({
            message: `Uploaded blob "${blobKey}" was not found on Host-A`,
            bridgeCode: "LOCAL_SOURCE_NOT_FOUND",
            connectCode: ConnectCode.NotFound,
            targetPath: blobKey,
            cause: err,
          });
        }
        throw err;
      }
    }

    if (source.localPath !== undefined) {
      if (typeof source.localPath !== "string" || source.localPath.trim().length === 0) {
        throw new RemoteFileBridgeError({
          message: "Attachment localPath must be a non-empty string",
          bridgeCode: "INVALID_REMOTE_PATH",
          connectCode: ConnectCode.InvalidArgument,
        });
      }

      // Defense-in-depth (`P0-SEC-1`): strictly confine Host-A `localPath` via `realpath`
      // to `${resolveAgentDir(agentId)}/(attachments|assets)` (or explicit `allowedStageLocalRootsForAgent`).
      const allowedStageRoots = this.getAllowedStageLocalRoots(safeAgentId);
      if (allowedStageRoots.length === 0) {
        throw new RemoteFileBridgeError({
          message: `Host-A localPath attachment staging is forbidden without confined agent attachment roots for agent "${safeAgentId}"`,
          bridgeCode: "REMOTE_PATH_FORBIDDEN",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: source.localPath,
        });
      }

      let normalizedLocal: string;
      let parsedAgentRef: ParsedAgentMediaReference | null;
      try {
        normalizedLocal = normalizeAttachmentReadPath(source.localPath);
        parsedAgentRef = parseExplicitAgentMediaReference(
          normalizedLocal,
          this.config?.cursorScratchDir,
        );
      } catch (err) {
        throw new RemoteFileBridgeError({
          message: err instanceof Error ? err.message : "Invalid attachment localPath",
          bridgeCode: "REMOTE_PATH_FORBIDDEN",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: source.localPath,
          cause: err,
        });
      }

      if (parsedAgentRef) {
        if (parsedAgentRef.agentId !== safeAgentId) {
          throw new RemoteFileBridgeError({
            message: `Cross-agent localPath staging denied: path references agent "${parsedAgentRef.agentId}", expected "${safeAgentId}"`,
            bridgeCode: "REMOTE_PATH_FORBIDDEN",
            connectCode: ConnectCode.PermissionDenied,
            targetPath: source.localPath,
          });
        }
        if (
          !parsedAgentRef.subDir ||
          !ALLOWED_AGENT_MEDIA_SUBDIRS.has(parsedAgentRef.subDir) ||
          parsedAgentRef.relSegments.length === 0
        ) {
          throw new RemoteFileBridgeError({
            message: `Host-A localPath must reside inside agent attachments/ or assets/: "${source.localPath}"`,
            bridgeCode: "REMOTE_PATH_FORBIDDEN",
            connectCode: ConnectCode.PermissionDenied,
            targetPath: source.localPath,
          });
        }
      }

      const candidateLocal = resolveHostPathForAttachmentRead(
        normalizedLocal,
        this.config?.cursorScratchDir,
        this.resolveAgentDir,
      );

      let verified: Awaited<ReturnType<typeof verifyRealpathStrictlyUnderRoots>>;
      try {
        verified = await verifyRealpathStrictlyUnderRoots(candidateLocal, allowedStageRoots);
      } catch (err) {
        if (err instanceof ConnectRpcError && err.code === ConnectCode.PermissionDenied) {
          throw new RemoteFileBridgeError({
            message: err.message,
            bridgeCode: "REMOTE_PATH_FORBIDDEN",
            connectCode: ConnectCode.PermissionDenied,
            targetPath: source.localPath,
            cause: err,
          });
        }
        throw err;
      }

      if (verified.status === "not-found") {
        throw new RemoteFileBridgeError({
          message: `Local attachment file not found on Host-A: "${source.localPath}"`,
          bridgeCode: "LOCAL_SOURCE_NOT_FOUND",
          connectCode: ConnectCode.NotFound,
          targetPath: source.localPath,
        });
      }

      return await fs.promises.readFile(verified.realPath);
    }

    throw new RemoteFileBridgeError({
      message: "stageUserAttachment requires one of bytes, blobKey, blobUrl, or localPath",
      bridgeCode: "INVALID_REMOTE_PATH",
      connectCode: ConnectCode.InvalidArgument,
    });
  }

  /**
   * Stages a single user-uploaded attachment from Host-A (`bytes`, `/blobs/<key>`, or local
   * `AttachmentsService` file) into the remote Worker sandbox under
   * `<stagingRootDir>/<safeAgentId>/<safeMessageId>/<safeBasename>` via `IRemoteFileBox.uploadFile`
   * (or `uploadFileViaExecDaemon` when an explicit `:1337` `resourceAccessor` is supplied).
   */
  public async stageUserAttachment(
    ctx: SandContext,
    input: StageUserAttachmentInput,
  ): Promise<StagedRemoteAttachment> {
    const safeAgentId = assertSafePosixSegment(input.agentId, "agentId");
    const safeMessageId = assertSafePosixSegment(
      input.messageId && input.messageId.trim().length > 0
        ? input.messageId
        : `msg-${this.now()}`,
      "messageId",
    );

    const baseSafeName = sanitizeAttachmentBasename(input.fileName);
    const safeBasename = input.usedBasenames
      ? deduplicateBasename(baseSafeName, input.usedBasenames)
      : baseSafeName;

    const rootDir = (input.stagingRootDir ?? this.stagingRootDir).replace(/\/+$/, "");
    if (!rootDir.startsWith("/") || rootDir.split("/").includes("..")) {
      throw new RemoteFileBridgeError({
        message: `Invalid remote stagingRootDir "${rootDir}"`,
        bridgeCode: "INVALID_REMOTE_PATH",
        connectCode: ConnectCode.InvalidArgument,
        targetPath: rootDir,
      });
    }

    const remotePath = path.posix.resolve(rootDir, safeAgentId, safeMessageId, safeBasename);
    const expectedDirPrefix = `${path.posix.resolve("/", rootDir)}/${safeAgentId}/${safeMessageId}/`;
    if (!remotePath.startsWith(expectedDirPrefix)) {
      throw new RemoteFileBridgeError({
        message: `Staged path "${remotePath}" escaped expected staging directory "${expectedDirPrefix}"`,
        bridgeCode: "REMOTE_PATH_FORBIDDEN",
        connectCode: ConnectCode.PermissionDenied,
        targetPath: remotePath,
      });
    }

    const payload = await this.loadStageSourceBytes(input, safeAgentId);
    const maxBytes = input.maxBytes ?? this.maxUploadBytes;
    if (payload.byteLength > maxBytes) {
      throw new RemoteFileBridgeError({
        message: `User attachment "${safeBasename}" (${payload.byteLength} bytes) exceeds maximum upload limit of ${maxBytes} bytes`,
        bridgeCode: "FILE_TOO_LARGE",
        connectCode: ConnectCode.ResourceExhausted,
        targetPath: remotePath,
      });
    }

    await this.assertBoxAvailable(safeAgentId);

    try {
      if (input.resourceAccessor) {
        await getPortedCore().uploadFileViaExecDaemon(
          ctx,
          input.resourceAccessor,
          remotePath,
          payload,
        );
      } else {
        await this.fileBox.uploadFile(ctx, safeAgentId, remotePath, payload);
      }
    } catch (err) {
      if (err instanceof RemoteFileBridgeError) {
        throw err;
      }
      throw new RemoteFileBridgeError({
        message: `Failed to stage user attachment "${safeBasename}" to remote sandbox "${remotePath}": ${err instanceof Error ? err.message : String(err)}`,
        bridgeCode: "REMOTE_TRANSFER_FAILED",
        connectCode: ConnectCode.Unavailable,
        targetPath: remotePath,
        cause: err,
      });
    }

    const sha256 = sha256Hex(payload);
    const mimeType = input.mimeType ?? inferMimeType(safeBasename, payload);
    const worker = this.fileBox.resolveWorkerForAgent(safeAgentId);

    return {
      agentId: safeAgentId,
      messageId: safeMessageId,
      originalFileName: input.fileName,
      safeBasename,
      remotePath,
      sizeBytes: payload.byteLength,
      sha256,
      mimeType,
      ...(worker ? { workerId: worker.workerId } : {}),
    };
  }

  /**
   * Stages a batch of user attachments for a single message turn, guaranteeing collision-free
   * basenames inside `<stagingRootDir>/<agentId>/<messageId>/`.
   */
  public async stageUserAttachments(
    ctx: SandContext,
    input: StageUserAttachmentsBatchInput,
  ): Promise<StagedRemoteAttachment[]> {
    const usedBasenames = new Set<string>();
    const messageId =
      input.messageId && input.messageId.trim().length > 0
        ? input.messageId
        : `msg-${this.now()}`;
    const staged: StagedRemoteAttachment[] = [];
    for (const item of input.attachments) {
      staged.push(
        await this.stageUserAttachment(ctx, {
          ...item,
          agentId: input.agentId,
          messageId,
          stagingRootDir: input.stagingRootDir,
          maxBytes: input.maxBytes,
          usedBasenames,
          resourceAccessor: input.resourceAccessor,
        }),
      );
    }
    return staged;
  }

  // ==========================================================================
  // ② Remote Sandbox `SendMessage` Artifact Pull & Ingestion
  // ==========================================================================

  /**
   * Pulls a file generated inside the remote Worker sandbox (referenced by `SendMessage` /
   * `SendToUser` or browser screenshots), enforces path confinement and `maxBytes` (default 64 MiB),
   * infers MIME type, ingests into Host-A `AttachmentsService.ingestBytes(...)` and/or
   * `${DATA_DIR}/blobs`, and builds a signed download descriptor for `Grok Bot 1.17.0`.
   */
  public async pullRemoteArtifact(
    ctx: SandContext,
    input: PullRemoteArtifactInput,
  ): Promise<PulledRemoteArtifact> {
    const safeAgentId = assertSafePosixSegment(input.agentId, "agentId");
    const confinedRemotePath = resolveConfinedRemoteArtifactPath(
      input.remotePath,
      this.allowedArtifactRoots,
    );
    const safeBasename = sanitizeAttachmentBasename(
      input.fileName ?? path.posix.basename(confinedRemotePath),
    );
    const maxBytes = input.maxBytes ?? this.maxArtifactBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new RemoteFileBridgeError({
        message: `Invalid maxBytes (${String(maxBytes)}) for pullRemoteArtifact`,
        bridgeCode: "INVALID_REMOTE_PATH",
        connectCode: ConnectCode.InvalidArgument,
      });
    }

    await this.assertBoxAvailable(safeAgentId);

    let downloaded: Buffer;
    try {
      const raw = await this.fileBox.downloadFile(ctx, safeAgentId, confinedRemotePath, {
        maxBytes,
      });
      downloaded = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    } catch (err) {
      if (err instanceof RemoteFileBridgeError) {
        throw err;
      }
      if (isTooLargeLikeError(err)) {
        throw new RemoteFileBridgeError({
          message: `Remote artifact "${confinedRemotePath}" exceeds maximum allowed download size of ${maxBytes} bytes`,
          bridgeCode: "ARTIFACT_TOO_LARGE",
          connectCode: ConnectCode.ResourceExhausted,
          targetPath: confinedRemotePath,
          cause: err,
        });
      }
      if (isNotFoundLikeError(err)) {
        throw new RemoteFileBridgeError({
          message: `Remote artifact "${confinedRemotePath}" does not exist in worker sandbox for agent "${safeAgentId}"`,
          bridgeCode: "REMOTE_FILE_NOT_FOUND",
          connectCode: ConnectCode.NotFound,
          targetPath: confinedRemotePath,
          cause: err,
        });
      }
      throw new RemoteFileBridgeError({
        message: `Failed to download remote artifact "${confinedRemotePath}": ${err instanceof Error ? err.message : String(err)}`,
        bridgeCode: "REMOTE_TRANSFER_FAILED",
        connectCode: ConnectCode.Unavailable,
        targetPath: confinedRemotePath,
        cause: err,
      });
    }

    if (downloaded.byteLength === 0) {
      throw new RemoteFileBridgeError({
        message: `Remote artifact "${confinedRemotePath}" is empty (0 bytes)`,
        bridgeCode: "FILE_EMPTY",
        connectCode: ConnectCode.InvalidArgument,
        targetPath: confinedRemotePath,
      });
    }

    if (downloaded.byteLength > maxBytes) {
      throw new RemoteFileBridgeError({
        message: `Remote artifact "${confinedRemotePath}" (${downloaded.byteLength} bytes) exceeds maximum allowed download size of ${maxBytes} bytes`,
        bridgeCode: "ARTIFACT_TOO_LARGE",
        connectCode: ConnectCode.ResourceExhausted,
        targetPath: confinedRemotePath,
      });
    }

    const sha256 = sha256Hex(downloaded);
    const mimeType = inferMimeType(safeBasename, downloaded);
    const worker = this.fileBox.resolveWorkerForAgent(safeAgentId);

    let ingestedPath: string | undefined;
    const effectiveAgentDir = input.agentDir ?? this.resolveAgentDir?.(safeAgentId);
    if (this.attachmentsService && effectiveAgentDir) {
      const ingestRes = await this.attachmentsService.ingestBytes(
        effectiveAgentDir,
        safeBasename,
        downloaded,
      );
      ingestedPath = ingestRes.absolutePath;
    }

    const effectiveOwnerUserId =
      input.ownerUserId !== undefined
        ? String(input.ownerUserId).trim()
        : this.resolveAgentOwnerUserId?.(safeAgentId);

    let blobKey: string | undefined;
    let blobPath: string | undefined;
    if (this.blobsDir) {
      blobKey = buildBlobKey(sha256, safeBasename);
      blobPath = path.join(this.blobsDir, blobKey);
      try {
        await fs.promises.access(blobPath, fs.constants.F_OK);
      } catch {
        const tmpPath = `${blobPath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
        await fs.promises.writeFile(tmpPath, downloaded);
        await fs.promises.rename(tmpPath, blobPath);
      }
      if (effectiveOwnerUserId) {
        this.blobOwnershipStore?.addOwner(blobKey, effectiveOwnerUserId);
      }
    }

    const presignTtlMs = input.presignTtlMs ?? DEFAULT_PRESIGNED_BLOB_TTL_MS;
    const signed = blobKey
      ? this.signBlobDownloadUrl(blobKey, presignTtlMs, effectiveOwnerUserId)
      : undefined;

    const record: CachedArtifactRecord = {
      agentId: safeAgentId,
      remotePath: confinedRemotePath,
      ...(ingestedPath ? { ingestedPath } : {}),
      ...(blobKey ? { blobKey } : {}),
      ...(blobPath ? { blobPath } : {}),
      mimeType,
      sizeBytes: downloaded.byteLength,
      sha256,
    };

    this.pulledArtifactsIndex.set(`${safeAgentId}\0${confinedRemotePath}`, record);
    this.pulledArtifactsIndex.set(`${safeAgentId}\0${safeBasename}`, record);
    if (ingestedPath) {
      this.pulledArtifactsIndex.set(`${safeAgentId}\0${ingestedPath}`, record);
      const normalizedIngested = ingestedPath.replace(/\\/g, "/");
      const agentMediaMatch = /\/agents\/([^/]+)\/(attachments|assets)\/([^/]+)$/.exec(
        normalizedIngested,
      );
      if (agentMediaMatch) {
        const [, mediaAgentId, bucket, mediaFile] = agentMediaMatch;
        this.pulledArtifactsIndex.set(
          `${safeAgentId}\0${SAND_BOX_MODEL_VISIBLE_DATA_ROOT}/agents/${mediaAgentId}/${bucket}/${mediaFile}`,
          record,
        );
        this.pulledArtifactsIndex.set(
          `${safeAgentId}\0${SAND_BOX_DATA_ROOT}/agents/${mediaAgentId}/${bucket}/${mediaFile}`,
          record,
        );
      }
    }

    const attachmentRead: GrokBotAttachmentReadDescriptor = {
      path: ingestedPath ?? confinedRemotePath,
      outcome: signed ? AttachmentReadOutcome.STORE : AttachmentReadOutcome.NO_STORAGE,
      url: signed?.url ?? "",
      expiresAtMs: signed?.expiresAtMs ?? 0,
      contentType: mimeType,
      sizeBytes: downloaded.byteLength,
      etag: `"${sha256}"`,
    };

    return {
      agentId: safeAgentId,
      remotePath: confinedRemotePath,
      safeBasename,
      mimeType,
      sizeBytes: downloaded.byteLength,
      sha256,
      ...(ingestedPath ? { ingestedPath } : {}),
      ...(blobKey ? { blobKey } : {}),
      ...(blobPath ? { blobPath } : {}),
      ...(signed ? { downloadUrl: signed.url, expiresAtMs: signed.expiresAtMs } : {}),
      ...(worker ? { workerId: worker.workerId } : {}),
      attachmentRead,
    };
  }

  /**
   * Pulls multiple `SendMessage` remote sandbox artifact paths in order.
   */
  public async pullSendMessageArtifacts(
    ctx: SandContext,
    input: {
      agentId: string;
      remotePaths: readonly string[];
      agentDir?: string;
      maxBytes?: number;
    },
  ): Promise<PulledRemoteArtifact[]> {
    const results: PulledRemoteArtifact[] = [];
    for (const remotePath of input.remotePaths) {
      results.push(
        await this.pullRemoteArtifact(ctx, {
          agentId: input.agentId,
          remotePath,
          agentDir: input.agentDir,
          maxBytes: input.maxBytes,
        }),
      );
    }
    return results;
  }

  /**
   * Creates a drop-in attachment ingestor function compatible with `runner.setAttachmentIngestor`:
   * if `sourcePath` exists on Host-A locally, uses `fallbackLocalIngest` (or `attachmentsService.ingest`);
   * if `sourcePath` does not exist on Host-A (zero shared disk!), pulls it from the remote worker
   * via `pullRemoteArtifact` and returns the Host-A ingested path.
   */
  public createTranscriptAttachmentIngestor(options: {
    agentId: string;
    agentDir: string;
    ctx?: SandContext;
    maxBytes?: number;
    fallbackLocalIngest?: (agentDir: string, sourcePath: string) => Promise<{ absolutePath: string }>;
  }): (sourcePath: string) => Promise<string> {
    const ctx = options.ctx ?? {};
    const confinedLocalRoots = [
      path.resolve(options.agentDir, "attachments"),
      path.resolve(options.agentDir, "assets"),
    ];
    return async (sourcePath: string): Promise<string> => {
      if (typeof sourcePath === "string" && sourcePath.length > 0) {
        const normLocal = normalizeAttachmentReadPath(sourcePath);
        const candidateLocal = resolveHostPathForAttachmentRead(
          normLocal,
          this.config?.cursorScratchDir,
          (id) => (id === options.agentId ? options.agentDir : this.resolveAgentDir?.(id)),
        );
        const isUnderAgentMedia = confinedLocalRoots.some((root) =>
          candidateLocal.startsWith(`${root}${path.sep}`),
        );
        if (isUnderAgentMedia) {
          const verified = await verifyRealpathStrictlyUnderRoots(
            candidateLocal,
            confinedLocalRoots,
          );
          if (verified.status === "ok") {
            if (options.fallbackLocalIngest) {
              const res = await options.fallbackLocalIngest(options.agentDir, verified.realPath);
              return res.absolutePath;
            }
            if (this.attachmentsService?.ingest) {
              const res = await this.attachmentsService.ingest(options.agentDir, verified.realPath);
              return res.absolutePath;
            }
            const bytes = await fs.promises.readFile(verified.realPath);
            if (this.attachmentsService) {
              const res = await this.attachmentsService.ingestBytes(
                options.agentDir,
                sanitizeAttachmentBasename(verified.realPath),
                bytes,
              );
              return res.absolutePath;
            }
            return verified.realPath;
          }
        }
      }

      const pulled = await this.pullRemoteArtifact(ctx, {
        agentId: options.agentId,
        remotePath: sourcePath,
        agentDir: options.agentDir,
        maxBytes: options.maxBytes,
      });
      return pulled.ingestedPath ?? pulled.blobPath ?? pulled.remotePath;
    };
  }

  /**
   * Implements `GrokBotService/ResolveGrokBotAttachmentReads`: resolves already-pulled artifacts,
   * strictly confined Host-A `${agentDir}/(attachments|assets)` files (`realpath`-verified), or
   * on-demand remote sandbox paths into signed `/blobs/<key>` URLs.
   */
  public async resolveAttachmentReads(
    req: {
      agentId: string;
      sessionId?: string;
      paths: readonly string[];
      ownerUserId?: string | number;
    },
    ctx: SandContext = {},
  ): Promise<{ reads: GrokBotAttachmentReadDescriptor[] }> {
    const safeAgentId = assertSafePosixSegment(req.agentId, "agentId");
    const effectiveOwnerUserId =
      req.ownerUserId !== undefined
        ? String(req.ownerUserId).trim()
        : this.resolveAgentOwnerUserId?.(safeAgentId);
    const resolvedAgentDir = this.resolveAgentDir?.(safeAgentId);
    const allowedLocalRoots = resolvedAgentDir
      ? [
          path.resolve(resolvedAgentDir, "attachments"),
          path.resolve(resolvedAgentDir, "assets"),
        ]
      : [];
    const forbiddenHostControlRoots = [
      ...(this.config?.dataDir ? [path.resolve(this.config.dataDir)] : []),
      ...(this.config?.cursorScratchDir ? [path.resolve(this.config.cursorScratchDir)] : []),
      ...(resolvedAgentDir ? [path.resolve(resolvedAgentDir)] : []),
      ...(this.blobsDir ? [path.resolve(this.blobsDir)] : []),
    ];

    const reads: GrokBotAttachmentReadDescriptor[] = [];

    for (const rawPath of req.paths ?? []) {
      const normPath = normalizeAttachmentReadPath(rawPath);
      if (HAS_CONTROL_CHAR_REGEX.test(normPath)) {
        throw ConnectRpcError.permissionDenied(`Attachment path "${rawPath}" contains control characters`);
      }

      const posixNorm = normPath.replace(/\\/g, "/");
      for (const forbiddenPrefix of SENSITIVE_FORBIDDEN_BOX_PREFIXES) {
        if (posixNorm === forbiddenPrefix || posixNorm.startsWith(`${forbiddenPrefix}/`)) {
          throw ConnectRpcError.permissionDenied(
            `Forbidden sensitive system path "${rawPath}" rejected`,
          );
        }
      }

      // 1. Strict `/agents/<pathAgentId>/(attachments|assets)/<rel>` enforcement (`P0-SEC-2`)
      const parsedAgentRef = parseExplicitAgentMediaReference(
        normPath,
        this.config?.cursorScratchDir,
      );
      if (parsedAgentRef) {
        if (parsedAgentRef.agentId !== safeAgentId) {
          throw ConnectRpcError.permissionDenied(
            `Cross-agent attachment read denied: "${rawPath}" belongs to "${parsedAgentRef.agentId}", expected "${safeAgentId}"`,
          );
        }
        if (
          !parsedAgentRef.subDir ||
          !ALLOWED_AGENT_MEDIA_SUBDIRS.has(parsedAgentRef.subDir) ||
          parsedAgentRef.relSegments.length === 0
        ) {
          throw ConnectRpcError.permissionDenied(
            `Attachment read outside agent (attachments|assets) is forbidden: "${rawPath}"`,
          );
        }
      }

      const localCandidate = resolveHostPathForAttachmentRead(
        normPath,
        this.config?.cursorScratchDir,
        this.resolveAgentDir,
      );

      const isUnderAllowedAgentMedia = allowedLocalRoots.some((root) =>
        localCandidate.startsWith(`${root}${path.sep}`),
      );
      const isInsideHostControlRoot = forbiddenHostControlRoots.some(
        (root) => localCandidate === root || localCandidate.startsWith(`${root}${path.sep}`),
      );
      if (isInsideHostControlRoot && !isUnderAllowedAgentMedia) {
        throw ConnectRpcError.permissionDenied(
          `Host-A control-plane path "${rawPath}" is forbidden for attachment reads`,
        );
      }

      // 2. Check `pulledArtifactsIndex` cache AFTER authorization & cross-agent confinement checks
      const cached =
        this.pulledArtifactsIndex.get(`${safeAgentId}\0${rawPath}`) ??
        this.pulledArtifactsIndex.get(`${safeAgentId}\0${normPath}`) ??
        (!normPath.includes("/") && !normPath.includes("\\")
          ? this.pulledArtifactsIndex.get(`${safeAgentId}\0${normPath}`)
          : undefined);
      if (cached && cached.blobKey) {
        // If `rawPath` is a local ingested path inside `allowedLocalRoots` that still exists on disk,
        // verify it hasn't been replaced with a malicious symlink
        if (isUnderAllowedAgentMedia) {
          await verifyRealpathStrictlyUnderRoots(localCandidate, allowedLocalRoots);
        }
        if (effectiveOwnerUserId) {
          this.blobOwnershipStore?.addOwner(cached.blobKey, effectiveOwnerUserId);
        }
        const signed = this.signBlobDownloadUrl(
          cached.blobKey,
          DEFAULT_PRESIGNED_BLOB_TTL_MS,
          effectiveOwnerUserId,
        );
        reads.push({
          path: rawPath,
          outcome: signed ? AttachmentReadOutcome.STORE : AttachmentReadOutcome.NO_STORAGE,
          url: signed?.url ?? "",
          expiresAtMs: signed?.expiresAtMs ?? 0,
          contentType: cached.mimeType,
          sizeBytes: cached.sizeBytes,
          etag: `"${cached.sha256}"`,
        });
        continue;
      }

      // 3. Confined Host-A local attachment read (`${agentDir}/attachments` or `${agentDir}/assets` ONLY + `realpath`)
      if (parsedAgentRef !== null || isUnderAllowedAgentMedia) {
        if (allowedLocalRoots.length === 0) {
          throw ConnectRpcError.permissionDenied(
            `No allowed local attachment root configured for agent "${safeAgentId}"`,
          );
        }
        const verified = await verifyRealpathStrictlyUnderRoots(localCandidate, allowedLocalRoots);
        if (verified.status === "ok" && verified.sizeBytes > 0 && this.blobsDir) {
          const bytes = await fs.promises.readFile(verified.realPath);
          const digest = sha256Hex(bytes);
          const safeBase = sanitizeAttachmentBasename(path.basename(verified.realPath));
          const blobKey = `att-${digest.slice(0, 24)}-${safeBase}`.slice(0, 120);
          fs.mkdirSync(this.blobsDir, { recursive: true });
          const dstBlob = path.join(this.blobsDir, blobKey);
          if (!fs.existsSync(dstBlob)) {
            await fs.promises.writeFile(dstBlob, bytes);
          }
          if (effectiveOwnerUserId) {
            this.blobOwnershipStore?.addOwner(blobKey, effectiveOwnerUserId);
          }
          const mimeType = inferMimeType(safeBase, bytes);
          const signed = this.signBlobDownloadUrl(
            blobKey,
            DEFAULT_PRESIGNED_BLOB_TTL_MS,
            effectiveOwnerUserId,
          );
          reads.push({
            path: rawPath,
            outcome: signed ? AttachmentReadOutcome.STORE : AttachmentReadOutcome.NO_STORAGE,
            url: signed?.url ?? "",
            expiresAtMs: signed?.expiresAtMs ?? 0,
            contentType: mimeType,
            sizeBytes: bytes.byteLength,
            etag: `"${digest}"`,
          });
          continue;
        }
        reads.push({
          path: rawPath,
          outcome: AttachmentReadOutcome.NOT_IN_STORE,
          url: "",
          expiresAtMs: 0,
          contentType: "",
          sizeBytes: 0,
          etag: "",
        });
        continue;
      }

      // 4. Remote sandbox artifact path candidate (never reads Host-A local filesystem)
      if (normPath.startsWith("/") && (await this.fileBox.isAvailable(safeAgentId))) {
        try {
          const pulled = await this.pullRemoteArtifact(ctx, {
            agentId: safeAgentId,
            remotePath: normPath,
            ...(effectiveOwnerUserId ? { ownerUserId: effectiveOwnerUserId } : {}),
          });
          reads.push({
            ...pulled.attachmentRead,
            path: rawPath,
          });
          continue;
        } catch (err) {
          if (err instanceof RemoteFileBridgeError && err.bridgeCode === "REMOTE_FILE_NOT_FOUND") {
            reads.push({
              path: rawPath,
              outcome: AttachmentReadOutcome.NOT_IN_STORE,
              url: "",
              expiresAtMs: 0,
              contentType: "",
              sizeBytes: 0,
              etag: "",
            });
            continue;
          }
          throw err;
        }
      }

      reads.push({
        path: rawPath,
        outcome: AttachmentReadOutcome.NOT_IN_STORE,
        url: "",
        expiresAtMs: 0,
        contentType: "",
        sizeBytes: 0,
        etag: "",
      });
    }

    return { reads };
  }

  // ==========================================================================
  // ③ Pre-Turn `SkillStore` Incremental SHA-256 Sync
  // ==========================================================================

  /**
   * Clears cached SHA-256 skill hashes (for a specific worker/agent scope or globally),
   * e.g. when a remote `sand` container is recreated.
   */
  public invalidateSkillSyncCache(workerId?: string): void {
    if (workerId === undefined) {
      this.syncedSkillHashesByWorker.clear();
      this.syncedLibraryFingerprintByWorker.clear();
      return;
    }
    this.syncedSkillHashesByWorker.delete(workerId);
    this.syncedLibraryFingerprintByWorker.delete(workerId);
    this.syncedSkillHashesByWorker.delete(`agent:${workerId}`);
    this.syncedLibraryFingerprintByWorker.delete(`agent:${workerId}`);
  }

  private async collectSkillFilesToSync(
    input: SyncSkillsForAgentInput,
  ): Promise<
    Array<{
      skillId: string;
      files: Map<string, Buffer>;
    }>
  > {
    const bySkillId = new Map<string, Map<string, Buffer>>();

    const ensureSkillMap = (rawSkillId: string): { skillId: string; files: Map<string, Buffer> } => {
      const skillId = assertSafePosixSegment(rawSkillId, "skillId");
      let map = bySkillId.get(skillId);
      if (!map) {
        map = new Map<string, Buffer>();
        bySkillId.set(skillId, map);
      }
      return { skillId, files: map };
    };

    const addRelativeSkillFile = (
      files: Map<string, Buffer>,
      rawRelPath: string,
      content: string | Uint8Array,
    ): void => {
      if (HAS_CONTROL_CHAR_REGEX.test(rawRelPath) || rawRelPath.includes("\\")) {
        throw new RemoteFileBridgeError({
          message: `Skill relative file path "${rawRelPath}" contains illegal characters`,
          bridgeCode: "INVALID_REMOTE_PATH",
          connectCode: ConnectCode.InvalidArgument,
          targetPath: rawRelPath,
        });
      }
      const trimmed = rawRelPath.trim().replace(/^\/+/, "");
      if (trimmed.length === 0 || trimmed.split("/").some((s) => s === "" || s === "." || s === "..")) {
        throw new RemoteFileBridgeError({
          message: `Skill relative file path "${rawRelPath}" is invalid or attempts directory traversal`,
          bridgeCode: "INVALID_REMOTE_PATH",
          connectCode: ConnectCode.InvalidArgument,
          targetPath: rawRelPath,
        });
      }
      const buf =
        typeof content === "string"
          ? Buffer.from(content, "utf8")
          : Buffer.isBuffer(content)
            ? content
            : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      files.set(trimmed, buf);
    };

    const ingestLocalSkillFolder = async (skillId: string, folderPath: string): Promise<void> => {
      const { files } = ensureSkillMap(skillId);
      const rootReal = await fs.promises.realpath(folderPath);
      const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
        const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
          if (entry.name === "runs.json" || entry.name.startsWith(".")) {
            continue;
          }
          const fullPath = path.join(currentDir, entry.name);
          const realChild = await fs.promises.realpath(fullPath).catch(() => null);
          if (!realChild || (!realChild.startsWith(`${rootReal}${path.sep}`) && realChild !== rootReal)) {
            continue;
          }
          const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const st = await fs.promises.stat(realChild);
          if (st.isDirectory()) {
            await walk(realChild, relPath);
          } else if (st.isFile()) {
            const data = await fs.promises.readFile(realChild);
            addRelativeSkillFile(files, relPath, data);
          }
        }
      };
      await walk(rootReal, "");
    };

    // 1. Host-A `skillsDir` scan (`<skillsDir>/<skillId>/SKILL.md` + helper scripts)
    const skillStore = input.skillStore ?? this.resolveSkillStore?.(input.agentId);
    const candidateSkillsDir = input.skillsDir ?? skillStore?.getLocation?.() ?? undefined;
    if (candidateSkillsDir && fs.existsSync(candidateSkillsDir)) {
      const dirEntries = await fs.promises.readdir(candidateSkillsDir, { withFileTypes: true });
      dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of dirEntries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) {
          continue;
        }
        if (!SAFE_SEGMENT_PATTERN.test(entry.name) || entry.name === "." || entry.name.includes("..")) {
          continue;
        }
        const folderPath = path.join(candidateSkillsDir, entry.name);
        await ingestLocalSkillFolder(entry.name, folderPath);
      }
    }

    // 2. `SkillStore` (`listAll` / `list`) entries
    const storeEntries: SkillStoreEntryLike[] = [];
    if (skillStore) {
      const iter = skillStore.listAll ? skillStore.listAll() : skillStore.list ? skillStore.list() : [];
      for (const item of iter) {
        storeEntries.push(item);
      }
    }
    if (input.skills) {
      for (const item of input.skills) {
        storeEntries.push(item);
      }
    }

    for (const item of storeEntries) {
      const { skillId, files } = ensureSkillMap(item.id);
      if (item.filePath && fs.existsSync(item.filePath)) {
        const stat = await fs.promises.stat(item.filePath);
        if (stat.isFile()) {
          const folder = path.dirname(item.filePath);
          await ingestLocalSkillFolder(skillId, folder);
        }
      }
      if (!files.has("SKILL.md") && (item.body !== undefined || item.name !== undefined)) {
        addRelativeSkillFile(files, "SKILL.md", serializeSkillMarkdown(item));
      } else if (item.body !== undefined && !item.filePath) {
        // Explicit in-memory override
        addRelativeSkillFile(files, "SKILL.md", serializeSkillMarkdown(item));
      }
      if (item.files) {
        for (const [relPath, content] of Object.entries(item.files)) {
          addRelativeSkillFile(files, relPath, content);
        }
      }
    }

    const sortedSkillIds = [...bySkillId.keys()].sort();
    return sortedSkillIds
      .map((skillId) => ({ skillId, files: bySkillId.get(skillId)! }))
      .filter((s) => s.files.size > 0);
  }

  /**
   * Incrementally synchronizes `SKILL.md` and companion helper scripts for `agentId` to the remote
   * Worker sandbox before a turn starts. Only files whose SHA-256 content hash is new or modified
   * for the resolved worker are uploaded via `fileBox.uploadFile`.
   */
  public async syncSkillsForAgent(
    ctx: SandContext,
    input: SyncSkillsForAgentInput,
  ): Promise<SkillSyncReport> {
    const safeAgentId = assertSafePosixSegment(input.agentId, "agentId");
    const remoteRoot = (input.remoteSkillsRootDir ?? this.remoteSkillsRootDir).replace(/\/+$/, "");
    if (!remoteRoot.startsWith("/") || remoteRoot.split("/").includes("..")) {
      throw new RemoteFileBridgeError({
        message: `Invalid remoteSkillsRootDir "${remoteRoot}"`,
        bridgeCode: "INVALID_REMOTE_PATH",
        connectCode: ConnectCode.InvalidArgument,
        targetPath: remoteRoot,
      });
    }

    await this.assertBoxAvailable(safeAgentId);

    const worker = this.fileBox.resolveWorkerForAgent(safeAgentId);
    const workerScopeKey = worker ? worker.workerId : `agent:${safeAgentId}`;
    let workerHashes = this.syncedSkillHashesByWorker.get(workerScopeKey);
    if (!workerHashes) {
      workerHashes = new Map<string, string>();
      this.syncedSkillHashesByWorker.set(workerScopeKey, workerHashes);
    }

    const collected = await this.collectSkillFilesToSync(input);

    // Compute deterministic library fingerprint across all `(skillId, relativePath, sha256)` tuples
    const fingerprintHasher = crypto.createHash("sha256");
    const preparedSkills: Array<{
      skillId: string;
      remoteSkillDir: string;
      remoteSkillFilePath: string;
      entries: Array<{
        relativePath: string;
        remotePath: string;
        bytes: Buffer;
        sha256: string;
      }>;
    }> = [];

    for (const skill of collected) {
      const remoteSkillDir = path.posix.resolve(remoteRoot, skill.skillId);
      if (!isWithinPosixRoot(remoteRoot, remoteSkillDir, false)) {
        throw new RemoteFileBridgeError({
          message: `Skill "${skill.skillId}" escaped remoteSkillsRootDir "${remoteRoot}"`,
          bridgeCode: "REMOTE_PATH_FORBIDDEN",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: remoteSkillDir,
        });
      }
      const sortedRelPaths = [...skill.files.keys()].sort();
      const entries: Array<{
        relativePath: string;
        remotePath: string;
        bytes: Buffer;
        sha256: string;
      }> = [];

      for (const relPath of sortedRelPaths) {
        const remotePath = path.posix.resolve(remoteSkillDir, relPath);
        if (!isWithinPosixRoot(remoteSkillDir, remotePath, false)) {
          throw new RemoteFileBridgeError({
            message: `Skill file "${relPath}" escaped "${remoteSkillDir}"`,
            bridgeCode: "REMOTE_PATH_FORBIDDEN",
            connectCode: ConnectCode.PermissionDenied,
            targetPath: remotePath,
          });
        }
        const bytes = skill.files.get(relPath)!;
        const digest = sha256Hex(bytes);
        fingerprintHasher.update(`${skill.skillId}/${relPath}\0${digest}\n`, "utf8");
        entries.push({
          relativePath: relPath,
          remotePath,
          bytes,
          sha256: digest,
        });
      }

      preparedSkills.push({
        skillId: skill.skillId,
        remoteSkillDir,
        remoteSkillFilePath: path.posix.join(remoteSkillDir, "SKILL.md"),
        entries,
      });
    }

    const libraryFingerprint = fingerprintHasher.digest("hex");
    const uploadedPaths: string[] = [];
    const skippedPaths: string[] = [];
    let uploadedBytes = 0;
    const summaries: SyncedSkillSummary[] = [];

    for (const skill of preparedSkills) {
      const fileRecords: SyncedSkillFileRecord[] = [];
      for (const entry of skill.entries) {
        const previousHash = input.force ? undefined : workerHashes.get(entry.remotePath);
        const needsUpload = previousHash !== entry.sha256;
        if (needsUpload) {
          await this.fileBox.uploadFile(ctx, safeAgentId, entry.remotePath, entry.bytes);
          workerHashes.set(entry.remotePath, entry.sha256);
          uploadedPaths.push(entry.remotePath);
          uploadedBytes += entry.bytes.byteLength;
        } else {
          skippedPaths.push(entry.remotePath);
        }
        fileRecords.push({
          relativePath: entry.relativePath,
          remotePath: entry.remotePath,
          sha256: entry.sha256,
          sizeBytes: entry.bytes.byteLength,
          uploaded: needsUpload,
        });
      }
      summaries.push({
        skillId: skill.skillId,
        remoteSkillDir: skill.remoteSkillDir,
        remoteSkillFilePath: skill.remoteSkillFilePath,
        files: fileRecords,
      });
    }

    this.syncedLibraryFingerprintByWorker.set(workerScopeKey, libraryFingerprint);

    return {
      agentId: safeAgentId,
      ...(worker ? { workerId: worker.workerId } : {}),
      remoteSkillsRootDir: remoteRoot,
      libraryFingerprint,
      uploadedPaths,
      skippedPaths,
      uploadedBytes,
      skills: summaries,
    };
  }

  // ==========================================================================
  // ④ Confined `/cursor/stores` Read-Only `:1337` Adapter (`AgentStoreService`)
  // ==========================================================================

  private resolveStoreAgentId(explicitAgentId?: string, storeId?: string): string {
    if (explicitAgentId && explicitAgentId.trim().length > 0) {
      return assertSafePosixSegment(explicitAgentId, "agentId");
    }
    if (storeId && storeId.trim().length > 0 && SAFE_SEGMENT_PATTERN.test(storeId.trim())) {
      const trimmed = storeId.trim();
      if (trimmed !== "." && !trimmed.includes("..") && this.fileBox.resolveWorkerForAgent(trimmed)) {
        return trimmed;
      }
    }
    return this.defaultStoreAgentId;
  }

  /**
   * Executes a read-only shell command via `:1337` `shellExecutorResource` when available on
   * `ReadyBoxConnection.resourceAccessor`. Returns `null` if the `fileBox` stub does not expose
   * `shellExecutorResource` (e.g. lightweight in-memory `IRemoteFileBox` unit test doubles).
   */
  private async tryRunBoxShellStdout(
    ctx: SandContext,
    connection: ReadyBoxConnection | undefined,
    script: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
    const accessor =
      (connection as { remoteAccessor?: ExecutorResourceAccessor } | undefined)?.remoteAccessor ??
      connection?.resourceAccessor;
    if (!accessor || typeof accessor.get !== "function") {
      return null;
    }
    const effectiveCtx =
      ctx && typeof (ctx as { withName?: unknown }).withName === "function"
        ? ctx
        : createDetachedSandContext("remoteFileAndStoreBridge");
    let shellExec: { execute?: (c: SandContext, a: unknown) => Promise<any> } | undefined;
    try {
      shellExec = accessor.get(getPortedCore().shellExecutorResource);
    } catch {
      return null;
    }
    if (!shellExec || typeof shellExec.execute !== "function") {
      return null;
    }

    const command = `bash -lc ${shellSingleQuote(script)}`;
    const result = await shellExec.execute(effectiveCtx, {
      command,
      workingDirectory: "/",
      timeout: 10_000,
      toolCallId: `ogbs-store-inspect-${this.now()}`,
      skipApproval: true,
      parsingResult: {
        parsingFailed: false,
        executableCommands: [
          {
            name: "bash",
            args: [],
            fullText: command,
          },
        ],
        hasRedirects: false,
        hasCommandSubstitution: false,
      },
    });

    const outcome = result?.result;
    if (!outcome) {
      return null;
    }
    if (outcome.case === "success") {
      return {
        exitCode: Number(outcome.value.exitCode ?? 0),
        stdout: String(outcome.value.stdout ?? ""),
        stderr: String(outcome.value.stderr ?? ""),
      };
    }
    if (outcome.case === "failure") {
      return {
        exitCode: Number(outcome.value.exitCode ?? 1),
        stdout: String(outcome.value.stdout ?? ""),
        stderr: String(outcome.value.stderr ?? ""),
      };
    }
    return null;
  }

  /**
   * Verifies that `boxPath` inside the remote container does not resolve via symlinks outside
   * `/cursor/stores` (nor `storeRoot`), blocking symlink escapes to `/etc/shadow` or
   * `/run/sand-exec-peer-auth/token.sha256`.
   */
  private async verifyRemoteStoreSymlinkConfinement(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    storeRoot: string,
    allowRoot: boolean,
    connection?: ReadyBoxConnection,
  ): Promise<string> {
    let resolvedRealPath: string | undefined;

    if (typeof this.fileBox.realpath === "function") {
      try {
        resolvedRealPath = await this.fileBox.realpath(ctx, agentId, boxPath);
      } catch (err) {
        if (isNotFoundLikeError(err)) {
          throw new RemoteFileBridgeError({
            message: `AgentStore path not found: "${boxPath}"`,
            bridgeCode: "REMOTE_FILE_NOT_FOUND",
            connectCode: ConnectCode.NotFound,
            targetPath: boxPath,
            cause: err,
          });
        }
        throw err;
      }
    } else {
      const conn = connection ?? (await this.fileBox.ensureReady(ctx, agentId));
      const shellOut = await this.tryRunBoxShellStdout(
        ctx,
        conn,
        `realpath -e -- ${shellSingleQuote(boxPath)}`,
      );
      if (shellOut !== null) {
        if (shellOut.exitCode !== 0) {
          throw new RemoteFileBridgeError({
            message: `AgentStore path not found: "${boxPath}"`,
            bridgeCode: "REMOTE_FILE_NOT_FOUND",
            connectCode: ConnectCode.NotFound,
            targetPath: boxPath,
          });
        }
        resolvedRealPath = shellOut.stdout.trim();
      }
    }

    if (resolvedRealPath !== undefined) {
      const normalizedReal = path.posix.resolve("/", resolvedRealPath);
      const forbidden = hitsSensitiveForbiddenBoxPath(normalizedReal);
      if (
        forbidden ||
        !isWithinPosixRoot(AGENT_STORE_MOUNT_ROOT, normalizedReal, allowRoot) ||
        !isWithinPosixRoot(storeRoot, normalizedReal, allowRoot)
      ) {
        throw new RemoteFileBridgeError({
          message: `Symlink escape blocked: "${boxPath}" resolves to "${normalizedReal}" outside ${storeRoot}`,
          bridgeCode: "STORE_SYMLINK_ESCAPE",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: boxPath,
        });
      }
      return normalizedReal;
    }

    return boxPath;
  }

  /**
   * Implements `aiserver.v1.AgentStoreService/ReadAgentStoreFile` over `:1337` / `IRemoteFileBox`,
   * strictly confined beneath `/cursor/stores`.
   */
  public async readAgentStoreFile(
    ctx: SandContext,
    req: ReadAgentStoreFileInput,
  ): Promise<ReadAgentStoreFileOutput> {
    const { storeRoot, boxPath } = resolveConfinedAgentStorePath({
      storeId: req.storeId,
      relativePath: req.relativePath,
      allowRoot: false,
    });

    const agentId = this.resolveStoreAgentId(req.agentId, req.storeId);
    await this.assertBoxAvailable(agentId);

    const requestedLimit =
      typeof req.contentByteLimit === "number" && req.contentByteLimit > 0
        ? Math.min(req.contentByteLimit, this.maxArtifactBytes)
        : DEFAULT_AGENT_STORE_READ_BYTE_LIMIT;

    await this.verifyRemoteStoreSymlinkConfinement(ctx, agentId, boxPath, storeRoot, false);

    let bytes: Buffer;
    let contentTruncated = false;

    try {
      const raw = await this.fileBox.downloadFile(ctx, agentId, boxPath, {
        maxBytes: this.maxArtifactBytes,
      });
      bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    } catch (err) {
      if (err instanceof RemoteFileBridgeError) {
        throw err;
      }
      if (isNotFoundLikeError(err)) {
        throw new RemoteFileBridgeError({
          message: `AgentStore file not found: "${boxPath}"`,
          bridgeCode: "REMOTE_FILE_NOT_FOUND",
          connectCode: ConnectCode.NotFound,
          targetPath: boxPath,
          cause: err,
        });
      }
      if (isTooLargeLikeError(err)) {
        throw new RemoteFileBridgeError({
          message: `AgentStore file "${boxPath}" exceeds read byte limit (${requestedLimit} bytes)`,
          bridgeCode: "ARTIFACT_TOO_LARGE",
          connectCode: ConnectCode.ResourceExhausted,
          targetPath: boxPath,
          cause: err,
        });
      }
      throw new RemoteFileBridgeError({
        message: `Failed to read AgentStore file "${boxPath}": ${err instanceof Error ? err.message : String(err)}`,
        bridgeCode: "REMOTE_TRANSFER_FAILED",
        connectCode: ConnectCode.Unavailable,
        targetPath: boxPath,
        cause: err,
      });
    }

    if (bytes.byteLength > requestedLimit) {
      bytes = bytes.subarray(0, requestedLimit);
      contentTruncated = true;
    }

    return {
      content: bytes.toString("utf8"),
      documentOwnerView: {
        visibility: StoreDocumentVisibility.PRIVATE,
        canShareToTeam: false,
      },
      contentTruncated,
    };
  }

  private async listRemoteStoreEntriesRaw(
    ctx: SandContext,
    agentId: string,
    targetDir: string,
    storeRoot: string,
    recursive: boolean,
  ): Promise<{ files: AgentStoreFileEntryOutput[]; subdirs: string[] }> {
    // Path A: `IInspectableRemoteFileBox.listDirectory` (in-memory/mock box or direct box driver)
    if (typeof this.fileBox.listDirectory === "function") {
      const files: AgentStoreFileEntryOutput[] = [];
      const subdirsSet = new Set<string>();

      const walkBoxDir = async (dirPath: string): Promise<void> => {
        const entries = await this.fileBox.listDirectory!(ctx, agentId, dirPath);
        for (const entry of entries) {
          const childPath = entry.boxPath
            ? path.posix.resolve("/", entry.boxPath)
            : path.posix.resolve(dirPath, entry.name);

          if (!isWithinPosixRoot(storeRoot, childPath, false)) {
            throw new RemoteFileBridgeError({
              message: `Directory entry "${childPath}" escaped ${storeRoot}`,
              bridgeCode: "STORE_PATH_OUTSIDE_CONFINEMENT",
              connectCode: ConnectCode.PermissionDenied,
              targetPath: childPath,
            });
          }

          const realTarget = entry.realpath
            ? path.posix.resolve("/", entry.realpath)
            : typeof this.fileBox.realpath === "function"
              ? path.posix.resolve("/", await this.fileBox.realpath(ctx, agentId, childPath))
              : childPath;

          if (
            hitsSensitiveForbiddenBoxPath(realTarget) ||
            !isWithinPosixRoot(AGENT_STORE_MOUNT_ROOT, realTarget, false) ||
            !isWithinPosixRoot(storeRoot, realTarget, false)
          ) {
            throw new RemoteFileBridgeError({
              message: `Symlink escape blocked during directory listing: "${childPath}" -> "${realTarget}"`,
              bridgeCode: "STORE_SYMLINK_ESCAPE",
              connectCode: ConnectCode.PermissionDenied,
              targetPath: childPath,
            });
          }

          const relToStore = path.posix.relative(storeRoot, childPath);
          if (entry.isDirectory) {
            if (recursive) {
              await walkBoxDir(childPath);
            } else {
              subdirsSet.add(path.posix.relative(targetDir, childPath));
            }
          } else {
            const sizeBytes = entry.sizeBytes ?? 0;
            const lastModifiedMs = entry.lastModifiedMs ?? this.now();
            const etag =
              entry.etag ?? `"${sha256Hex(`${relToStore}:${sizeBytes}:${lastModifiedMs}`).slice(0, 32)}"`;
            files.push({
              relPath: recursive ? relToStore : path.posix.relative(targetDir, childPath),
              etag,
              sizeBytes,
              lastModifiedMs,
            });
          }
        }
      };

      await walkBoxDir(targetDir);
      files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
      const subdirs = [...subdirsSet].sort();
      return { files, subdirs };
    }

    // Path B: Live `:1337` `ReadyBoxConnection.resourceAccessor` (`shellExecutorResource` or `lsExecutorResource`)
    const conn = await this.fileBox.ensureReady(ctx, agentId);
    await this.verifyRemoteStoreSymlinkConfinement(ctx, agentId, targetDir, storeRoot, true, conn);

    const nodeListingScript = [
      `node -e '`,
      `const fs = require("node:fs");`,
      `const path = require("node:path");`,
      `const crypto = require("node:crypto");`,
      `const targetDir = process.argv[1];`,
      `const storeRoot = process.argv[2];`,
      `const mountRoot = process.argv[3];`,
      `const recursive = process.argv[4] === "1";`,
      `if (!fs.existsSync(targetDir)) { process.stdout.write(JSON.stringify({ missing: true })); process.exit(0); }`,
      `const within = (r, p) => p.startsWith(r === "/" ? "/" : r + "/");`,
      `const files = []; const subdirs = [];`,
      `function walk(dir) {`,
      `  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {`,
      `    const full = path.posix.join(dir, d.name);`,
      `    let real;`,
      `    try { real = fs.realpathSync(full); } catch { continue; }`,
      `    if (!within(mountRoot, real) || !within(storeRoot, real)) {`,
      `      process.stdout.write(JSON.stringify({ symlinkEscape: { path: full, real } }));`,
      `      process.exit(0);`,
      `    }`,
      `    const st = fs.statSync(real);`,
      `    if (st.isDirectory()) {`,
      `      if (recursive) walk(full); else subdirs.push(path.posix.relative(targetDir, full));`,
      `    } else if (st.isFile()) {`,
      `      const rel = recursive ? path.posix.relative(storeRoot, full) : path.posix.relative(targetDir, full);`,
      `      const mtimeMs = Math.floor(st.mtimeMs);`,
      `      const etag = "\\"" + crypto.createHash("sha256").update(rel + ":" + st.size + ":" + mtimeMs).digest("hex").slice(0, 32) + "\\"";`,
      `      files.push({ relPath: rel, etag, sizeBytes: st.size, lastModifiedMs: mtimeMs });`,
      `    }`,
      `  }`,
      `}`,
      `walk(targetDir);`,
      `files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));`,
      `subdirs.sort();`,
      `process.stdout.write(JSON.stringify({ files, subdirs }));`,
      `' ${shellSingleQuote(targetDir)} ${shellSingleQuote(storeRoot)} ${shellSingleQuote(AGENT_STORE_MOUNT_ROOT)} ${recursive ? "'1'" : "'0'"}`,
    ].join(" ");

    const shellOut = await this.tryRunBoxShellStdout(ctx, conn, nodeListingScript);
    if (shellOut !== null && shellOut.exitCode === 0 && shellOut.stdout.trim().length > 0) {
      const parsed = JSON.parse(shellOut.stdout) as {
        missing?: boolean;
        symlinkEscape?: { path: string; real: string };
        files?: AgentStoreFileEntryOutput[];
        subdirs?: string[];
      };
      if (parsed.symlinkEscape) {
        throw new RemoteFileBridgeError({
          message: `Symlink escape blocked during directory listing: "${parsed.symlinkEscape.path}" -> "${parsed.symlinkEscape.real}"`,
          bridgeCode: "STORE_SYMLINK_ESCAPE",
          connectCode: ConnectCode.PermissionDenied,
          targetPath: parsed.symlinkEscape.path,
        });
      }
      if (parsed.missing) {
        return { files: [], subdirs: [] };
      }
      return {
        files: parsed.files ?? [],
        subdirs: parsed.subdirs ?? [],
      };
    }

    // Fallback to `:1337` `lsExecutorResource`
    const accessor =
      (conn as { remoteAccessor?: ExecutorResourceAccessor } | undefined)?.remoteAccessor ??
      conn?.resourceAccessor;
    if (accessor && typeof accessor.get === "function") {
      const effectiveCtx =
        ctx && typeof (ctx as { withName?: unknown }).withName === "function"
          ? ctx
          : createDetachedSandContext("remoteFileAndStoreBridgeLs");
      let lsExec: { execute?: (c: SandContext, a: unknown) => Promise<any> } | undefined;
      try {
        lsExec = accessor.get(getPortedCore().lsExecutorResource);
      } catch {
        lsExec = undefined;
      }
      if (lsExec && typeof lsExec.execute === "function") {
        const lsRes = await lsExec.execute(effectiveCtx, {
          path: targetDir,
          ignore: [],
          toolCallId: `ogbs-store-ls-${this.now()}`,
        });
        if (lsRes?.result?.case === "success") {
          const rootNode = lsRes.result.value?.directoryTreeRoot;
          const files: AgentStoreFileEntryOutput[] = [];
          const subdirs: string[] = [];
          if (rootNode) {
            for (const dirNode of rootNode.childrenDirs ?? []) {
              const abs = String(dirNode.absPath ?? "");
              const name = abs ? path.posix.basename(abs) : "";
              if (name) {
                subdirs.push(name);
              }
            }
            for (const fileNode of rootNode.childrenFiles ?? []) {
              const name = String(fileNode.name ?? "");
              if (name) {
                files.push({
                  relPath: name,
                  etag: `"${sha256Hex(`${targetDir}/${name}`).slice(0, 32)}"`,
                  sizeBytes: 0,
                  lastModifiedMs: this.now(),
                });
              }
            }
          }
          files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
          subdirs.sort();
          return { files, subdirs };
        }
      }
    }

    return { files: [], subdirs: [] };
  }

  /**
   * Implements `aiserver.v1.AgentStoreService/ListAgentStoreDirectory` over `:1337` / `IRemoteFileBox`,
   * strictly confined beneath `/cursor/stores`.
   */
  public async listAgentStoreDirectory(
    ctx: SandContext,
    req: ListAgentStoreDirectoryInput,
  ): Promise<ListAgentStoreDirectoryOutput> {
    const { storeRoot, boxPath, normalizedRelPath } = resolveConfinedAgentStorePath({
      storeId: req.storeId,
      relativePath: req.relativePath,
      allowRoot: true,
    });

    const agentId = this.resolveStoreAgentId(req.agentId, req.storeId);
    await this.assertBoxAvailable(agentId);

    const recursive = Boolean(req.preferCompleteFlatStore);
    const { files: allFiles, subdirs: allSubdirs } = await this.listRemoteStoreEntriesRaw(
      ctx,
      agentId,
      boxPath,
      storeRoot,
      recursive,
    );

    const version = `"${sha256Hex(JSON.stringify({ f: allFiles, d: allSubdirs })).slice(0, 32)}"`;
    const nowMs = this.now();

    if (req.ifVersionEqual && req.ifVersionEqual === version) {
      return {
        files: [],
        subdirs: [],
        nextPageToken: "",
        mode: recursive
          ? normalizedRelPath
            ? StoreDirectoryListingMode.COMPLETE_FLAT_SUBTREE
            : StoreDirectoryListingMode.COMPLETE_FLAT_STORE
          : StoreDirectoryListingMode.DIRECTORY_PAGE,
        tombstones: [],
        removedSubdirs: [],
        listingComplete: true,
        tombstoneWatermarkMs: nowMs,
        tombstoneFloorMs: 0,
        version,
        notModified: true,
      };
    }

    const pageSize =
      typeof req.pageSize === "number" && req.pageSize > 0 ? Math.floor(req.pageSize) : 0;
    const startOffset =
      req.pageToken && /^\d+$/.test(req.pageToken) ? Number.parseInt(req.pageToken, 10) : 0;

    let pageFiles = allFiles;
    let nextPageToken = "";
    let listingComplete = true;
    if (pageSize > 0 && (startOffset > 0 || allFiles.length > pageSize)) {
      pageFiles = allFiles.slice(startOffset, startOffset + pageSize);
      if (startOffset + pageSize < allFiles.length) {
        nextPageToken = String(startOffset + pageSize);
        listingComplete = false;
      }
    }

    const mode = recursive
      ? pageSize > 0 && !listingComplete
        ? StoreDirectoryListingMode.FLAT_STORE_PAGE
        : normalizedRelPath
          ? StoreDirectoryListingMode.COMPLETE_FLAT_SUBTREE
          : StoreDirectoryListingMode.COMPLETE_FLAT_STORE
      : StoreDirectoryListingMode.DIRECTORY_PAGE;

    return {
      files: pageFiles,
      subdirs: startOffset === 0 ? allSubdirs : [],
      nextPageToken,
      mode,
      tombstones: [],
      removedSubdirs: [],
      listingComplete,
      tombstoneWatermarkMs: nowMs,
      tombstoneFloorMs: 0,
      version,
      notModified: false,
    };
  }

  /**
   * Implements `aiserver.v1.AgentStoreService/PresignAgentStoreReads`: validates `/cursor/stores`
   * confinement for every `relPath`, pulls bytes via `:1337` into `${DATA_DIR}/blobs`, and returns
   * presigned same-origin `GET /blobs/<key>` instructions.
   */
  public async presignAgentStoreReads(
    ctx: SandContext,
    req: PresignAgentStoreReadsInput,
  ): Promise<PresignAgentStoreReadsOutput> {
    const agentId = this.resolveStoreAgentId(req.agentId, req.storeId);
    const instructions: PresignAgentStoreReadsOutput["instructions"] = [];

    for (const relPath of req.relPaths ?? []) {
      const { storeRoot, boxPath } = resolveConfinedAgentStorePath({
        storeId: req.storeId,
        relativePath: relPath,
        allowRoot: false,
      });
      await this.verifyRemoteStoreSymlinkConfinement(ctx, agentId, boxPath, storeRoot, false);

      const pulled = await this.pullRemoteArtifact(ctx, {
        agentId,
        remotePath: boxPath,
      });

      instructions.push({
        relPath,
        url: pulled.downloadUrl ?? "",
        expiresAtMs: pulled.expiresAtMs ?? 0,
        ifMatch: `"${pulled.sha256}"`,
      });
    }

    return { instructions };
  }

  /**
   * Builds ConnectRPC unary handlers for all 7 RPCs on `aiserver.v1.AgentStoreService`,
   * enforcing strict `/cursor/stores` read-only confinement.
   */
  public createAgentStoreServiceHandlers(options?: {
    resolveAgentId?: (req: Record<string, unknown>, principal?: unknown) => string | undefined;
    defaultCtx?: SandContext;
  }): {
    ReadAgentStoreFile: (
      req: Record<string, unknown>,
      principal?: unknown,
    ) => Promise<ReadAgentStoreFileOutput>;
    ListAgentStoreDirectory: (
      req: Record<string, unknown>,
      principal?: unknown,
    ) => Promise<ListAgentStoreDirectoryOutput>;
    PresignAgentStoreReads: (
      req: Record<string, unknown>,
      principal?: unknown,
    ) => Promise<PresignAgentStoreReadsOutput>;
    ListSharedAgentStores: () => Promise<{ listings: never[]; hasMore: boolean }>;
    PresignAgentStoreWrites: (req: Record<string, unknown>) => Promise<never>;
    WriteAgentStoreDocument: (req: Record<string, unknown>) => Promise<never>;
    SetAgentStoreDocumentVisibility: (req: Record<string, unknown>) => Promise<never>;
  } {
    const baseCtx = options?.defaultCtx ?? {};
    const pickAgentId = (req: Record<string, unknown>, principal?: unknown): string | undefined => {
      if (typeof req.agentId === "string" && req.agentId.trim().length > 0) {
        return req.agentId;
      }
      return options?.resolveAgentId?.(req, principal);
    };

    return {
      ReadAgentStoreFile: async (req, principal) =>
        await this.readAgentStoreFile(baseCtx, {
          agentId: pickAgentId(req, principal),
          storeId: typeof req.storeId === "string" ? req.storeId : undefined,
          relativePath: typeof req.relativePath === "string" ? req.relativePath : undefined,
          shareId: typeof req.shareId === "string" ? req.shareId : undefined,
          contentByteLimit:
            typeof req.contentByteLimit === "number" ? req.contentByteLimit : undefined,
        }),

      ListAgentStoreDirectory: async (req, principal) =>
        await this.listAgentStoreDirectory(baseCtx, {
          agentId: pickAgentId(req, principal),
          storeId: typeof req.storeId === "string" ? req.storeId : undefined,
          shareId: typeof req.shareId === "string" ? req.shareId : undefined,
          relativePath: typeof req.relativePath === "string" ? req.relativePath : undefined,
          pageSize: typeof req.pageSize === "number" ? req.pageSize : undefined,
          pageToken: typeof req.pageToken === "string" ? req.pageToken : undefined,
          preferCompleteFlatStore: Boolean(req.preferCompleteFlatStore),
          ifVersionEqual: typeof req.ifVersionEqual === "string" ? req.ifVersionEqual : undefined,
        }),

      PresignAgentStoreReads: async (req, principal) =>
        await this.presignAgentStoreReads(baseCtx, {
          agentId: pickAgentId(req, principal),
          storeId: typeof req.storeId === "string" ? req.storeId : undefined,
          shareId: typeof req.shareId === "string" ? req.shareId : undefined,
          relPaths: Array.isArray(req.relPaths)
            ? req.relPaths.filter((p): p is string => typeof p === "string")
            : [],
        }),

      ListSharedAgentStores: async () => ({
        listings: [],
        hasMore: false,
      }),

      PresignAgentStoreWrites: async (req) => {
        // Still run confinement check first so traversal attempts are flagged consistently
        const relPaths = Array.isArray(req.relPaths) ? req.relPaths : [];
        for (const relPath of relPaths) {
          if (typeof relPath === "string") {
            resolveConfinedAgentStorePath({
              storeId: typeof req.storeId === "string" ? req.storeId : undefined,
              relativePath: relPath,
              allowRoot: false,
            });
          }
        }
        throw new RemoteFileBridgeError({
          message: "AgentStoreService/PresignAgentStoreWrites is disabled: /cursor/stores adapter is read-only",
          bridgeCode: "STORE_READ_ONLY",
          connectCode: ConnectCode.PermissionDenied,
        });
      },

      WriteAgentStoreDocument: async (req) => {
        if (typeof req.documentId === "string") {
          resolveConfinedAgentStorePath({
            storeId: typeof req.storeId === "string" ? req.storeId : undefined,
            relativePath: req.documentId,
            allowRoot: false,
          });
        }
        throw new RemoteFileBridgeError({
          message: "AgentStoreService/WriteAgentStoreDocument is disabled: /cursor/stores adapter is read-only",
          bridgeCode: "STORE_READ_ONLY",
          connectCode: ConnectCode.PermissionDenied,
        });
      },

      SetAgentStoreDocumentVisibility: async (req) => {
        if (typeof req.documentId === "string") {
          resolveConfinedAgentStorePath({
            storeId: typeof req.storeId === "string" ? req.storeId : undefined,
            relativePath: req.documentId,
            allowRoot: false,
          });
        }
        throw new RemoteFileBridgeError({
          message: "AgentStoreService/SetAgentStoreDocumentVisibility is disabled: /cursor/stores adapter is read-only",
          bridgeCode: "STORE_READ_ONLY",
          connectCode: ConnectCode.PermissionDenied,
        });
      },
    };
  }

  private async assertBoxAvailable(agentId: string): Promise<void> {
    const available = await this.fileBox.isAvailable(agentId);
    if (!available) {
      throw new RemoteFileBridgeError({
        message: `No remote sandbox worker is available for agent "${agentId}"`,
        bridgeCode: "REMOTE_BOX_UNAVAILABLE",
        connectCode: ConnectCode.Unavailable,
      });
    }
  }
}

export type { WorkerEndpoint };
