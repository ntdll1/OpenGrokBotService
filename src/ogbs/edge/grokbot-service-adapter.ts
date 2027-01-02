import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MethodKind } from "@bufbuild/protobuf";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import type { OpenGrokBotConfig } from "../config.ts";
import type { AcpLiveStreamingBubbleHandle, AcpLiveStreamingSink } from "../acp/acp-sand-runner.ts";
import {
  ALLOWED_AGENT_MEDIA_SUBDIRS,
  AttachmentReadOutcome,
  BlobOwnershipStore,
  DEFAULT_MAX_BRIDGE_FILE_BYTES,
  DEFAULT_PRESIGNED_BLOB_TTL_MS,
  RemoteFileAndStoreBridge,
  SENSITIVE_FORBIDDEN_BOX_PREFIXES,
  assertValidBlobKey,
  extractBlobKeyFromUrl,
  inferMimeType,
  normalizeAttachmentReadPath,
  parseExplicitAgentMediaReference,
  resolveConfinedAgentStorePath,
  resolveHostPathForAttachmentRead,
  sanitizeAttachmentBasename,
  sha256Hex,
  signPresignedBlobHttpUrl,
  verifyPresignedBlobQuery,
  verifyRealpathStrictlyUnderRoots,
  type GrokBotAttachmentReadDescriptor,
  type HostAttachmentsServiceLike,
  type IInspectableRemoteFileBox,
  type StageUserAttachmentSource,
} from "../box/remote-file-and-store-bridge.ts";
import type { OpenForeverBoxServiceApi } from "../box/remote-worker-sand-box.ts";
import {
  WorkerAccessError,
  type WorkerEndpoint,
  type WorkerPoolRegistry,
} from "../box/worker-pool-registry.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import {
  AISERVER_V1_SERVICES_BY_TYPE_NAME,
  lookupMessageType,
} from "../proto/aiserver-v1-descriptors.ts";
import {
  ConnectCode,
  ConnectRpcError,
} from "../proto/connect-framing.ts";
import type {
  ConnectHandlerContext,
  ConnectRpcDispatcher,
  ConnectServerStreamHandler,
  ConnectStreamWriter,
  ConnectUnaryHandler,
} from "../proto/connect-framing.ts";
import {
  normalizeGrokBotSessionId,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { ServerTranscriptLedgerDb } from "../transcript-watch/server-transcript-ledger-db.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import {
  GroupRoomsController,
  isRoomRawHostAgent,
} from "./group-rooms-controller.ts";
import { buildStatsigBootstrapResponse } from "./statsig-bootstrap-data.ts";
import {
  registerAiAudioController,
  type AiAudioController,
} from "./ai-audio-controller.ts";
import {
  IsolatedWriteOnlySecretVault,
  registerApprovalsDraftsController,
  type ApprovalsDraftsControllerHandle,
  type DraftSendExecutor,
  type SecretTargetRouter,
} from "./approvals-drafts-controller.ts";
import {
  createFormsWidgetsCardTools,
  registerFormsWidgetsController,
  type FormsWidgetsControllerHandle,
  type MutableConnectRpcDispatcher,
  type VaultSavedEntry,
  type VaultSecretEntry,
} from "./forms-widgets-controller.ts";
import {
  registerFtsSearchController,
  type FtsSearchController,
} from "./fts-search-controller.ts";
import {
  registerMemoryController,
  type MemoryControllerHandle,
} from "./memory-controller.ts";
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";
import {
  registerReactionsController,
  type ReactionsController,
} from "./reactions-controller.ts";
import {
  registerRoutinesController,
  type RoutinesController,
} from "./routines-controller.ts";

// Verified enum constants from `aiserver-v1-descriptors.ts`
const SAND_ACCESS_STATE_GRANTED = 1;
const SAND_ACCESS_BLOCK_REASON_NONE = 1;
const SAND_FREE_TIER_STANDING_COVERED = 1;

const ENSURE_MAIN_OUTCOME_CREATED = 1;
const ENSURE_MAIN_OUTCOME_HAS_MAIN_AGENT = 3;

const GROK_BOT_AGENT_VISIBILITY_OWNER = 1;
const GROK_BOT_AGENT_KIND_AGENT = 1;
const GROK_BOT_AGENT_KIND_ROOM = 2;
const GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL = 2;
const GROK_BOT_AGENT_VIEWER_ACCESS_DIRECT = 1;
const GROK_BOT_AGENT_VIEWER_ACCESS_GROUP = 2;
const GROK_BOT_AGENT_BOT_TYPE_ASSISTANT = 1;

const GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED = 1;
const GROK_BOT_ROSTER_CHANGE_KIND_AGENT_UPDATED = 2;
const GROK_BOT_ROSTER_CHANGE_KIND_AGENT_DELETED = 3;
const GROK_BOT_ROSTER_CHANGE_KIND_ROOM_MEMBERS_CHANGED = 5;
const GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED = 7;

const SAND_BOX_RUN_STATE_ABSENT = 1;
const SAND_BOX_RUN_STATE_HIBERNATED = 2;
const SAND_BOX_RUN_STATE_RUNNING = 3;
const SAND_BOX_RUN_STATE_STARTING = 4;

const GROK_BOT_ATTACHMENT_UPLOAD_MODE_SINGLE_PUT = 2;
const GROK_BOT_ATTACHMENT_UPLOAD_MODE_REFUSED = 4;
const GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TOO_LARGE = 1;
const GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_INCOMPLETE = 4;

const GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE = 3;
const GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL = 2;
const GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE = 3;

const GROK_BOT_SEND_STATUS_NOT_FOUND = 1;
const GROK_BOT_SEND_STATUS_ACCEPTED = 2;
const GROK_BOT_SEND_STATUS_REJECTED = 3;
const GROK_BOT_SEND_STATUS_PENDING = 4;
const GROK_BOT_SEND_STATUS_UNKNOWN_DURABILITY = 5;

const GROK_BOT_TURN_FAILURE_CODE_INTERNAL = 1;
const GROK_BOT_TURN_FAILURE_CODE_TIMEOUT = 2;
const GROK_BOT_TURN_FAILURE_CODE_RATE_LIMIT = 4;
const GROK_BOT_TURN_FAILURE_ACCOUNT_OWNER = 1;

const HOST_ACCOUNT_SLOT = "__default__";
const CONVERSATION_BLOBS_FILENAME = "conversation-blobs.db";
const STORE_DB_FILENAME = "store.db";
const MAX_PERSISTED_SEND_ACCEPTANCES = 512;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export interface PersistedSendAcceptanceRecord {
  agentId: string;
  sessionId: string;
  messageId: string;
  echoEntryId: string;
  acceptedAtMs: number;
  status: "accepted" | "rejected" | "pending";
  rejectionCode?: string;
}

interface StreamingSendBubbleState {
  readonly toolCallId: string;
  entryId: string;
  readonly timestampMs: number;
  argsBuf: string;
  lastEmittedContent?: string;
  seq?: bigint;
  finalized: boolean;
}

interface ActiveTurnTracker {
  readonly agentId: string;
  sessionId: string;
  turnId: string;
  clientNonce: string;
  readonly clientNonces: string[];
  readonly startedAtMs: number;
  readonly reservedEntryIds: Set<string>;
  readonly streamingSendByToolCallId: Map<string, StreamingSendBubbleState>;
  uncaughtError?: unknown;
  interruptRequested: boolean;
  readonly donePromise: Promise<void>;
}

interface TurnAlsContext {
  readonly agentId: string;
  readonly sessionId: string;
  readonly session: any;
  readonly tracker: ActiveTurnTracker;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendAcceptanceKey(agentId: string, messageId: string): string {
  return `${agentId}\0${messageId}`;
}

function isValidSandAgentId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 255 &&
    id === id.trim() &&
    !id.includes("/") &&
    !id.includes("\\") &&
    !id.includes("\0") &&
    !id.includes("..") &&
    id !== "." &&
    id !== ".."
  );
}

function isIntentionalTurnAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const anyErr = err as Record<string, unknown>;
  if (anyErr.intentional === true) {
    return true;
  }
  const name = typeof anyErr.name === "string" ? anyErr.name : "";
  if (
    name === "SandRunAbortError" ||
    name === "SandTurnInterruptedBeforeDispatchError" ||
    name === "AbortError"
  ) {
    return true;
  }
  const msg = typeof anyErr.message === "string" ? anyErr.message : "";
  return /aborted|interrupted|cancelled|canceled|superseded/i.test(msg) && name.includes("Abort");
}

function classifyTurnFailureCode(err: unknown): number {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
  if (/timeout|timed out|deadline/i.test(msg)) {
    return GROK_BOT_TURN_FAILURE_CODE_TIMEOUT;
  }
  if (/429|rate[_ -]?limit|too many requests/i.test(msg)) {
    return GROK_BOT_TURN_FAILURE_CODE_RATE_LIMIT;
  }
  return GROK_BOT_TURN_FAILURE_CODE_INTERNAL;
}

function summarizeTurnError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim();
  }
  const text = String(err ?? "Agent turn failed").trim();
  return text.length > 0 ? text : "Agent turn failed";
}

/**
 * Extracts a partial JSON string property (e.g. `"content"` or `"text"`) from an in-flight
 * `tool-call-delta` JSON buffer before the closing quote/brace has arrived.
 */
function extractPartialJsonStringField(
  partialJson: string,
  fieldNames: readonly string[],
): string | undefined {
  for (const field of fieldNames) {
    const pattern = new RegExp(`"${field}"\\s*:\\s*"`, "g");
    const match = pattern.exec(partialJson);
    if (!match) {
      continue;
    }
    let idx = match.index + match[0].length;
    let out = "";
    while (idx < partialJson.length) {
      const ch = partialJson[idx]!;
      if (ch === '"') {
        return out;
      }
      if (ch === "\\") {
        if (idx + 1 >= partialJson.length) {
          // Trailing incomplete escape sequence; wait for next delta chunk
          return out;
        }
        const esc = partialJson[idx + 1]!;
        switch (esc) {
          case '"':
          case "\\":
          case "/":
            out += esc;
            idx += 2;
            break;
          case "b":
            out += "\b";
            idx += 2;
            break;
          case "f":
            out += "\f";
            idx += 2;
            break;
          case "n":
            out += "\n";
            idx += 2;
            break;
          case "r":
            out += "\r";
            idx += 2;
            break;
          case "t":
            out += "\t";
            idx += 2;
            break;
          case "u": {
            if (idx + 6 > partialJson.length) {
              return out;
            }
            const hex = partialJson.slice(idx + 2, idx + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(Number.parseInt(hex, 16));
              idx += 6;
            } else {
              idx += 2;
            }
            break;
          }
          default:
            out += esc;
            idx += 2;
            break;
        }
        continue;
      }
      out += ch;
      idx += 1;
    }
    return out;
  }
  return undefined;
}

/**
 * Mirrors `e4c9fc7` `nextEntryId` (`L692979`) so live streaming bubbles receive the exact
 * deterministic `entryId` (`t0s0`, `t0a0`, `t1u`, ...) that `SandAgentDb` commits on completion.
 */
function predictNextTranscriptEntryId(
  entries: readonly any[],
  kind: "user-message" | "assistant-message" | "send-message",
  extraUsedIds?: Iterable<string>,
): string {
  const existingIds = new Set<string>();
  for (const e of entries) {
    if (e && typeof e.id === "string" && e.id.length > 0) {
      existingIds.add(e.id);
    }
  }
  if (extraUsedIds) {
    for (const id of extraUsedIds) {
      if (id) existingIds.add(id);
    }
  }

  let userMessageCount = 0;
  for (const e of entries) {
    if (e?.kind === "message" && e?.role === "user") {
      userMessageCount += 1;
    }
  }

  const pickFirstUnused = (mint: (index: number) => string, startIndex: number): string => {
    let index = startIndex;
    let candidate = mint(index);
    while (existingIds.has(candidate)) {
      index += 1;
      candidate = mint(index);
    }
    return candidate;
  };

  if (kind === "user-message") {
    return pickFirstUnused((turn) => `t${turn}u`, userMessageCount);
  }

  const turnLabel = userMessageCount === 0 ? "b" : String(userMessageCount - 1);
  if (kind === "assistant-message") {
    let trailingAssistant = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e) continue;
      if (e.kind === "message" && e.role === "user") break;
      if (e.kind === "message" && e.role === "assistant") trailingAssistant += 1;
    }
    return pickFirstUnused((idx) => `t${turnLabel}a${idx}`, trailingAssistant);
  }

  let trailingSend = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e) continue;
    if (e.kind === "message" && e.role === "user") break;
    if (e.kind === "send-message") trailingSend += 1;
  }
  return pickFirstUnused((idx) => `t${turnLabel}s${idx}`, trailingSend);
}

function healStrandedTranscriptObject(
  raw: Record<string, unknown>,
): { changed: boolean; healed: Record<string, unknown> } {
  let changed = false;
  const copy: Record<string, unknown> = { ...raw };
  if (copy.streaming === true) {
    copy.streaming = false;
    changed = true;
  }
  if (copy.isStreaming === true) {
    copy.isStreaming = false;
    changed = true;
  }
  if (copy.kind === "tool-call" && (copy.status === "pending" || copy.status === "running")) {
    copy.status = "failed";
    changed = true;
  }
  return { changed, healed: copy };
}

export interface PersistedMachineEntry {
  machineId: string;
  label: string;
  localToolPermission: string;
  messagesEnabled: boolean;
  kind: string;
  lastRegisteredAtMs: number;
  lastHeartbeatAtMs: number;
  credential: string;
  ownerUserId?: number;
}

export interface PersistedMcpSettings {
  servers: unknown[];
  customInstructionsByName: Record<string, unknown>;
}

export interface PersistedPerUserRuntimeSettings {
  pinnedAgentIds: string[];
  autoPinnedMainAgentId?: string;
  initialDefaultMainSeeded?: boolean;
  xChatPinnedAgentIds: string[];
  sidebarSectionsJson: unknown[];
  hasSeenOnboarding: boolean;
  termsSeenAtMs: number;
  autoReviewInstructions: Record<string, unknown>;
  jobRole: string;
  userTimeZone: string;
  userTimeZoneOverride: string;
  updatedAtMs: number;
}

export interface PersistedUserControlState {
  termsSeenAtMs: number;
  hasSeenOnboarding: boolean;
  mainAgentId: string;
  mainAgentIdByUser?: Record<string, string>;
  pinnedAgentIds: string[];
  xChatPinnedAgentIds: string[];
  sidebarSectionsJson: unknown[];
  userTimeZone: string;
  userTimeZoneOverride: string;
  jobRole: string;
  autoReviewInstructions: Record<string, unknown>;
  mcpSettings: Record<string, unknown>;
  mcpSettingsByUser?: Record<string, PersistedMcpSettings>;
  userSettingsByUser?: Record<string, PersistedPerUserRuntimeSettings>;
  machines: Record<string, PersistedMachineEntry>;
  sendAcceptances?: Record<string, PersistedSendAcceptanceRecord>;
  agentOwners?: Record<string, string>;
  legacyAgentIdByAgentId?: Record<string, string>;
  agentIdByLegacyAgentId?: Record<string, string>;
  agentVoices?: Record<
    string,
    {
      voiceId?: string;
      voiceSpeed?: number;
      voiceLanguage?: string;
    }
  >;
  agentDraftingDisabled?: Record<string, boolean>;
  agentAutoReview?: Record<
    string,
    {
      approvalMode?: number;
      skillEdits?: number;
    }
  >;
  updatedAtMs: number;
}

export interface GrokBotServiceAdapterDeps {
  readonly config: OpenGrokBotConfig;
  readonly auth: PkceAuthController;
  readonly host: BootedOpenSandHost;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  readonly workerPool?: WorkerPoolRegistry;
  readonly fileBox?: IInspectableRemoteFileBox;
  readonly fileBridge?: RemoteFileAndStoreBridge;
  readonly userComputerHeartbeatMs?: number;
  /** Maximum Bot-to-Bot `@mention` relay hops per room turn (defaults to 3). */
  readonly maxBotChainHops?: number;
  /** Optional custom outbound draft executor for `SendGrokBotDraft`. */
  readonly draftExecutor?: DraftSendExecutor;
  /** Optional custom write-only secret router for `SubmitGrokBotSecret`. */
  readonly secretRouter?: SecretTargetRouter;
  /** Optional override for Two-Stage Memory Synthesis debounce interval (ms). */
  readonly memorySynthesisDebounceMs?: number;
  /** Optional override for Routines cron scheduler tick interval (ms). */
  readonly routinesSchedulerTickMs?: number;
  /** Optional hook for M3 EnsureSandBox / GetSandBoxRunState delegation. */
  readonly ensureSandBoxOverride?: (
    req: AnyMessage,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>>;
  readonly getSandBoxRunStateOverride?: (
    req: AnyMessage,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>>;
}

function makeMessageInstance(typeName: string, init: Record<string, unknown>): AnyMessage {
  const mt = lookupMessageType(typeName);
  if (!mt) {
    return init as unknown as AnyMessage;
  }
  return new mt(init as PartialMessage<AnyMessage>);
}

function toBigIntMs(ms: number | undefined, fallbackMs: number): bigint {
  const n = typeof ms === "number" && Number.isFinite(ms) ? Math.trunc(ms) : Math.trunc(fallbackMs);
  return BigInt(n);
}

/**
 * Northbound ConnectRPC service adapter bridging unmodified Grok Bot `1.17.0+` desktop clients
 * (`GrokBotService`, `DashboardService`, `AnalyticsService`, and safe read-only auxiliary tabs)
 * onto the ported `e4c9fc7` `SandHost`, `ServerTranscriptLedgerDb`, and `WatchGrokBotTranscriptsHub`.
 */
export class GrokBotServiceAdapter {
  private readonly deps: GrokBotServiceAdapterDeps;
  public readonly fileBridge: RemoteFileAndStoreBridge | undefined;
  public readonly groupRooms: GroupRoomsController;
  public readonly formsWidgetsCardTools: ReturnType<typeof createFormsWidgetsCardTools>;
  public readonly secretVault: IsolatedWriteOnlySecretVault;
  public routinesController: RoutinesController | undefined;
  public formsWidgetsHandle: FormsWidgetsControllerHandle | undefined;
  public memoryController: MemoryControllerHandle | undefined;
  public ftsSearchController: FtsSearchController | undefined;
  public aiAudioController: AiAudioController | undefined;
  public approvalsDraftsController: ApprovalsDraftsControllerHandle | undefined;
  public reactionsController: ReactionsController | undefined;
  private readonly savedVaultFields = new Map<string, VaultSavedEntry>();
  private readonly savedVaultSecretKeys = new Set<string>();
  private readonly stateFilePath: string;
  private state: PersistedUserControlState;
  private readonly userComputerHeartbeatMs: number;
  private readonly blobsDir: string;
  private readonly blobOwnership: BlobOwnershipStore;

  private readonly agentOwners = new Map<string, string>();
  private readonly legacyAgentIdByAgentId = new Map<string, string>();
  private readonly agentIdByLegacyAgentId = new Map<string, string>();
  private readonly inFlightAgentCreates = new Map<string, Promise<void>>();
  private readonly acceptedSends = new Map<string, PersistedSendAcceptanceRecord>();
  private readonly inFlightAcceptances = new Map<string, Promise<PersistedSendAcceptanceRecord>>();
  private readonly activeTurnsByAgent = new Map<string, ActiveTurnTracker>();
  private readonly settlingTurnsByAgent = new Map<string, Promise<void>>();
  private readonly lastSessionAliasByAgent = new Map<string, string>();
  private readonly resetEpochByAgent = new Map<string, number>();
  private readonly standaloneAcpStreamingBubbles = new Map<string, StreamingSendBubbleState>();
  private adapterClosed = false;
  private readonly pendingKickstartByAgentId = new Set<string>();
  private readonly pendingKickstartWakeResolvers = new Set<() => void>();
  private readonly pendingKickstartTasks = new Set<Promise<void>>();
  private readonly activatedSandBoxUsers = new Set<string>();
  private readonly activatedSandBoxAgents = new Set<string>();
  private readonly turnAls = new AsyncLocalStorage<TurnAlsContext>();
  private readonly pendingAttachmentUploads = new Map<
    string,
    {
      uploadToken: string;
      blobKey: string;
      ownerUserId: string;
      agentId: string;
      fileName: string;
      expectedSizeBytes: number;
      expiresAtMs: number;
    }
  >();
  private readonly completedAttachmentUploads = new Map<
    string,
    {
      blobKey: string;
      ownerUserId: string;
      agentId: string;
      fileName: string;
      sizeBytes: number;
      contentType: string;
    }
  >();

  constructor(deps: GrokBotServiceAdapterDeps) {
    this.deps = deps;
    this.userComputerHeartbeatMs = deps.userComputerHeartbeatMs ?? 15_000;
    fs.mkdirSync(deps.config.dataDir, { recursive: true });
    this.stateFilePath = path.join(deps.config.dataDir, "control-plane-state.json");
    this.state = this.loadOrInitState();
    this.state.mainAgentIdByUser = this.state.mainAgentIdByUser ?? {};
    this.state.mcpSettingsByUser = this.state.mcpSettingsByUser ?? {};
    this.state.userSettingsByUser = this.state.userSettingsByUser ?? {};
    const defaultOwnerUid = this.getDefaultOwnerUserIdStr();
    if (this.state.mainAgentId && !this.state.mainAgentIdByUser[defaultOwnerUid]) {
      this.state.mainAgentIdByUser[defaultOwnerUid] = this.state.mainAgentId;
    }
    this.getUserRuntimeSettings(defaultOwnerUid);
    this.getMcpSettingsForUser(defaultOwnerUid);
    if (this.state.agentOwners) {
      for (const [aid, uid] of Object.entries(this.state.agentOwners)) {
        if (typeof aid === "string" && aid.length > 0 && typeof uid === "string" && uid.length > 0) {
          this.agentOwners.set(aid, uid);
          if (this.deps.workerPool) {
            try {
              const parsedUid = Number.parseInt(uid, 10);
              this.deps.workerPool.bindAgentToUser(
                aid,
                Number.isFinite(parsedUid) && String(parsedUid) === uid ? parsedUid : uid,
              );
            } catch {
              // Non-fatal: keep booting even if an archived tenant binding cannot be restored
            }
          }
        }
      }
    }
    if (this.state.agentIdByLegacyAgentId) {
      for (const [legacyId, aid] of Object.entries(this.state.agentIdByLegacyAgentId)) {
        if (typeof legacyId === "string" && legacyId.trim().length > 0 && typeof aid === "string" && aid.trim().length > 0) {
          this.agentIdByLegacyAgentId.set(legacyId.trim(), aid.trim());
          if (!this.legacyAgentIdByAgentId.has(aid.trim())) {
            this.legacyAgentIdByAgentId.set(aid.trim(), legacyId.trim());
          }
        }
      }
    }
    if (this.state.legacyAgentIdByAgentId) {
      for (const [aid, legacyId] of Object.entries(this.state.legacyAgentIdByAgentId)) {
        if (typeof aid === "string" && aid.trim().length > 0 && typeof legacyId === "string" && legacyId.trim().length > 0) {
          this.legacyAgentIdByAgentId.set(aid.trim(), legacyId.trim());
          this.agentIdByLegacyAgentId.set(legacyId.trim(), aid.trim());
        }
      }
    }
    if (this.state.sendAcceptances) {
      for (const [k, rec] of Object.entries(this.state.sendAcceptances)) {
        if (rec && typeof rec.agentId === "string" && typeof rec.messageId === "string") {
          this.acceptedSends.set(k, rec);
        }
      }
    }

    if (deps.fileBridge) {
      this.fileBridge = deps.fileBridge;
      this.fileBridge.setAgentOwnerResolverIfUnset((agentId: string) =>
        this.getBoundOwnerForAgent(agentId),
      );
    } else if (deps.workerPool?.isEnabled()) {
      const foreverBoxApi = (deps.host.extensions as any)?.api?.("forever-box") as
        | Partial<OpenForeverBoxServiceApi>
        | undefined;
      const candidateFileBox = deps.fileBox ?? foreverBoxApi?.routingSandBox;
      if (candidateFileBox) {
        const attachmentsApi = (deps.host.extensions as any)?.api?.("attachments") as
          | HostAttachmentsServiceLike
          | undefined;
        this.fileBridge = new RemoteFileAndStoreBridge({
          fileBox: candidateFileBox,
          config: deps.config,
          attachmentsService: attachmentsApi,
          resolveAgentDir: (agentId: string) => this.resolveHostAgentDir(agentId),
          resolveAgentOwnerUserId: (agentId: string) => this.getBoundOwnerForAgent(agentId),
          resolveSkillStore: (agentId: string) => {
            const tm = deps.host.sandHost.transcript as any;
            const live =
              tm?.sessions?.liveSessions?.get?.(agentId) ??
              (tm?.sessions?.activeSession?.id === agentId ? tm.sessions.activeSession : undefined);
            return live?.skills;
          },
        });
      }
    }

    this.blobsDir = this.fileBridge?.blobsDir ?? path.join(deps.config.dataDir, "blobs");
    fs.mkdirSync(this.blobsDir, { recursive: true });
    this.blobOwnership = BlobOwnershipStore.forBlobsDir(this.blobsDir);
    this.secretVault = new IsolatedWriteOnlySecretVault();
    this.formsWidgetsCardTools = createFormsWidgetsCardTools({
      ledgerDb: deps.ledgerDb,
      host: deps.host,
      flushAgentPublisher: (agentId: string) => this.flushAgentPublisherDrained(agentId),
    });

    this.groupRooms = new GroupRoomsController({
      host: deps.host,
      ledgerDb: deps.ledgerDb,
      watchHub: deps.watchHub,
      resolveHostAgentDir: (agentId: string, session?: any) => this.resolveHostAgentDir(agentId, session),
      listRawHostAgents: () => this.listRawHostAgents(),
      authorizeMemberOwner: (memberAgentId: string, principal: AuthenticatedPrincipal) => {
        this.ensurePrincipalWorkerForAgent(memberAgentId, principal, {
          requireRegisteredOrOwned: true,
        });
      },
      flushAgentPublisherDrained: (agentId: string) => this.flushAgentPublisherDrained(agentId),
      healOpenTurnEntriesInLedger: (agentId: string, sessionId: string) =>
        this.healOpenTurnEntriesInLedger(agentId, sessionId),
      syncAgentPreviewClientState: (agentId: string, userId?: number) =>
        this.syncAgentPreviewClientState(agentId, userId),
      resolveSessionAlias: (agentId: string) => this.lastSessionAliasByAgent.get(agentId) ?? "",
      predictNextSendEntryId: (entries: readonly any[]) =>
        predictNextTranscriptEntryId(entries, "send-message"),
      isIntentionalAbortError: isIntentionalTurnAbortError,
      classifyFailureCode: classifyTurnFailureCode,
      summarizeError: summarizeTurnError,
      ...(deps.maxBotChainHops !== undefined ? { maxBotChainHops: deps.maxBotChainHops } : {}),
    });

    // 1. Heal any stranded `streaming: true` / `isStreaming: true` / pending `tool-call` entries from prior crashes
    this.recoverStrandedEntriesOnStartup();

    // 2. Wire `SandHost` / `TranscriptManager` / `InferencePort` live turn lifecycle & token streaming bridge
    this.installTurnAndStreamingBridge();
    this.groupRooms.installBridge();

    // 3. Wire `RoutingTurnExecutionProvider` live ACP streaming sink & session resolver
    this.installAcpStreamingBridge();

    // 4. Enforce per-tenant stream/snapshot/broadcast isolation on `WatchGrokBotTranscriptsHub`
    this.deps.watchHub.setAgentAccessAuthorizer((userId: number, agentId: string) =>
      this.canUserAccessAgent(userId, agentId),
    );

    // 5. Auto-provision initial default Main Bot (`tbs0` + `tbs1` 5-option widget + star pin)
    //    when an interactive PKCE desktop login completes (`/auth/poll` 200), matching 1:1 official
    //    Grok Bot 1.17.0 isolated-deployment post-login home screen expectations.
    this.deps.auth.setOnInteractiveSessionIssued?.(async (principal) => {
      if (this.adapterClosed) {
        return;
      }
      if (!this.getUserRuntimeSettings(principal.userId).initialDefaultMainSeeded) {
        await this.ensureDefaultMainAgentForPrincipal(principal);
      }
    });
  }

  private installAcpStreamingBridge(): void {
    const routingProvider = this.deps.host.routingTurnExecutionProvider;
    if (!routingProvider) {
      return;
    }
    routingProvider.setSessionIdResolver((agentId: string) => this.lastSessionAliasByAgent.get(agentId) ?? "");

    const sink: AcpLiveStreamingSink = {
      upsertStreamingText: ({
        agentId,
        sessionId,
        streamKey,
        content,
        timestampMs,
        requestId,
        session,
      }): AcpLiveStreamingBubbleHandle | undefined => {
        if (!this.deps.ledgerDb.isOpen || content.length === 0) {
          return undefined;
        }
        const tracker = this.activeTurnsByAgent.get(agentId);
        if (tracker?.interruptRequested) {
          return undefined;
        }

        const effectiveSessionId = tracker ? tracker.sessionId : normalizeGrokBotSessionId(sessionId);
        const effectiveTurnId = tracker?.turnId || requestId;
        const bubbleMap = tracker
          ? tracker.streamingSendByToolCallId
          : this.standaloneAcpStreamingBubbles;
        const reservedIds = tracker?.reservedEntryIds ?? new Set<string>();

        let bubble = bubbleMap.get(streamKey);
        if (!bubble) {
          bubble = {
            toolCallId: streamKey,
            entryId: "",
            timestampMs,
            argsBuf: "",
            finalized: false,
          };
          bubbleMap.set(streamKey, bubble);
        }
        if (bubble.finalized || content === bubble.lastEmittedContent) {
          return bubble.entryId ? { entryId: bubble.entryId, seq: bubble.seq } : undefined;
        }

        if (!bubble.entryId) {
          const dbEntries =
            typeof (session as any)?.db?.getTranscriptEntries === "function"
              ? (session as any).db.getTranscriptEntries()
              : [];
          const predictedId = predictNextTranscriptEntryId(
            dbEntries,
            "send-message",
            reservedIds,
          );
          reservedIds.add(predictedId);
          bubble.entryId = predictedId;
        }

        bubble.lastEmittedContent = content;
        const rec = this.deps.ledgerDb.upsertLiveStreamingEntry({
          agentId,
          sessionId: effectiveSessionId,
          ...(bubble.seq !== undefined ? { seq: bubble.seq } : {}),
          entryId: bubble.entryId,
          entryKind: "send-message",
          body: {
            id: bubble.entryId,
            kind: "send-message",
            timestampMs: bubble.timestampMs,
            ...(effectiveTurnId ? { requestId: effectiveTurnId } : {}),
            streaming: true,
            message: {
              type: "text",
              content,
            },
          },
        });
        bubble.seq = rec.seq;
        return {
          entryId: bubble.entryId,
          seq: rec.seq,
        };
      },
      retractStreamingText: ({ agentId, sessionId, streamKey, handle }) => {
        const tracker = this.activeTurnsByAgent.get(agentId);
        const effectiveSessionId = tracker ? tracker.sessionId : normalizeGrokBotSessionId(sessionId);
        const bubble =
          tracker?.streamingSendByToolCallId.get(streamKey) ??
          this.standaloneAcpStreamingBubbles.get(streamKey);
        this.standaloneAcpStreamingBubbles.delete(streamKey);
        if (bubble) {
          bubble.finalized = true;
        }
        const seqToDelete = bubble?.seq ?? handle?.seq;
        const entryIdToDelete = bubble?.entryId || handle?.entryId;
        if (seqToDelete !== undefined && entryIdToDelete && this.deps.ledgerDb.isOpen) {
          try {
            this.deps.ledgerDb.commitFromPublisher({
              agentId,
              sessionId: effectiveSessionId,
              generation: this.deps.ledgerDb.getCurrentGeneration(agentId, effectiveSessionId),
              entries: [],
              deletes: [
                {
                  seq: Number(seqToDelete),
                  updatedSeq: 0,
                  entryId: entryIdToDelete,
                },
              ],
            });
          } catch {
            // Non-fatal preview retraction guard
          }
        }
      },
      updateLiveStatus: ({ agentId, sessionId, status, detail }) => {
        const tracker = this.activeTurnsByAgent.get(agentId);
        if (tracker?.interruptRequested) {
          return;
        }
        const effectiveSessionId = tracker ? tracker.sessionId : normalizeGrokBotSessionId(sessionId);
        void this.deps.watchHub
          .updateAgentLiveState({
            agentId,
            sessionId: effectiveSessionId,
            isRunning: true,
            isComposingMessage: false,
            activity: {
              kind: "tool_call",
              tool: status || "UpdateState",
              detail: detail ?? "",
              callId: `state_${Date.now()}`,
            },
          })
          .catch(() => {});
      },
    };

    routingProvider.setLiveStreamingSink(sink);
  }

  private resolveHostAgentDir(agentId: string, session?: any): string {
    const tm = this.deps.host.sandHost.transcript as any;
    if (typeof tm?.sessionStore?.getAgentDir === "function" && agentId) {
      return tm.sessionStore.getAgentDir(agentId);
    }
    if (session?.dbPath) {
      return path.dirname(String(session.dbPath));
    }
    return path.join(this.deps.config.cursorScratchDir, "agents", agentId || "default");
  }

  private resolveHostSkillsDir(agentId: string, session?: any): string | undefined {
    const agentSkills = path.join(this.resolveHostAgentDir(agentId, session), "skills");
    if (fs.existsSync(agentSkills)) {
      return agentSkills;
    }
    const explicitLoc = session?.skills?.getLocation?.();
    if (typeof explicitLoc === "string" && explicitLoc.length > 0 && fs.existsSync(explicitLoc)) {
      return explicitLoc;
    }
    const globalSkills = path.join(this.deps.config.cursorScratchDir, "skills");
    if (fs.existsSync(globalSkills)) {
      return globalSkills;
    }
    return undefined;
  }

  private signPresignedBlobUrl(
    blobKey: string,
    method: "PUT" | "GET",
    ttlMs = DEFAULT_PRESIGNED_BLOB_TTL_MS,
    ownerUserId?: string | number,
  ): { url: string; expiresAtMs: number; ttlMs: number } {
    const expiresAtMs = Date.now() + ttlMs;
    const url = signPresignedBlobHttpUrl({
      publicBaseUrl: this.deps.config.publicBaseUrl,
      jwtSecret: this.deps.config.jwtSecret,
      blobKey,
      method,
      expiresAtMs,
      ...(ownerUserId !== undefined ? { ownerUserId } : {}),
    });
    return {
      url,
      expiresAtMs,
      ttlMs,
    };
  }

  private mapWorkerErrorToConnect(err: unknown): never {
    if (err instanceof ConnectRpcError) {
      throw err;
    }
    if (err instanceof WorkerAccessError) {
      switch (err.code) {
        case "NO_WORKER_AVAILABLE":
          throw ConnectRpcError.unavailable(err.message);
        case "WORKER_FORBIDDEN":
        case "WORKER_DISABLED":
          throw ConnectRpcError.permissionDenied(err.message);
        case "WORKER_NOT_FOUND":
          throw ConnectRpcError.notFound(err.message);
        default:
          throw ConnectRpcError.invalidArgument(err.message);
      }
    }
    throw err;
  }

  private getDefaultOwnerUserIdNum(): number {
    return this.deps.auth.getDefaultOwnerProfile().userId;
  }

  private getDefaultOwnerUserIdStr(): string {
    return String(this.getDefaultOwnerUserIdNum());
  }

  private rawAgentExistsInHost(agentId: string): boolean {
    const trimmed = agentId.trim();
    if (!trimmed || !isValidSandAgentId(trimmed)) {
      return false;
    }
    const tm = this.deps.host.sandHost.transcript as any;
    return Boolean(tm?.sessionStore?.agentExists?.(trimmed));
  }

  private async withAgentCreateLock<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const uniqueKeys = [...new Set(keys.map((k) => k.trim()).filter((k) => k.length > 0))].sort();
    if (uniqueKeys.length === 0) {
      return await fn();
    }
    const predecessors = uniqueKeys
      .map((k) => this.inFlightAgentCreates.get(k))
      .filter((p): p is Promise<void> => p !== undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const k of uniqueKeys) {
      this.inFlightAgentCreates.set(k, gate);
    }
    try {
      if (predecessors.length > 0) {
        await Promise.all(predecessors);
      }
      return await fn();
    } finally {
      for (const k of uniqueKeys) {
        if (this.inFlightAgentCreates.get(k) === gate) {
          this.inFlightAgentCreates.delete(k);
        }
      }
      release();
    }
  }

  private recordAgentLegacyId(agentId: string, legacyAgentId: string | undefined): void {
    const trimmedAgentId = agentId.trim();
    const trimmedLegacyId = typeof legacyAgentId === "string" ? legacyAgentId.trim() : "";
    if (!trimmedAgentId || !trimmedLegacyId) {
      return;
    }
    const prevLegacy = this.legacyAgentIdByAgentId.get(trimmedAgentId);
    const prevAgent = this.agentIdByLegacyAgentId.get(trimmedLegacyId);
    if (prevLegacy === trimmedLegacyId && prevAgent === trimmedAgentId) {
      return;
    }
    if (prevLegacy && prevLegacy !== trimmedLegacyId && this.agentIdByLegacyAgentId.get(prevLegacy) === trimmedAgentId) {
      this.agentIdByLegacyAgentId.delete(prevLegacy);
    }
    this.legacyAgentIdByAgentId.set(trimmedAgentId, trimmedLegacyId);
    this.agentIdByLegacyAgentId.set(trimmedLegacyId, trimmedAgentId);
    this.state.legacyAgentIdByAgentId = Object.fromEntries(this.legacyAgentIdByAgentId.entries());
    this.state.agentIdByLegacyAgentId = Object.fromEntries(this.agentIdByLegacyAgentId.entries());
    this.saveState();
  }

  private removeAgentLegacyId(agentId: string): void {
    const trimmedAgentId = agentId.trim();
    if (!trimmedAgentId) {
      return;
    }
    const prevLegacy = this.legacyAgentIdByAgentId.get(trimmedAgentId);
    let mutated = false;
    if (this.legacyAgentIdByAgentId.delete(trimmedAgentId)) {
      mutated = true;
    }
    if (prevLegacy && this.agentIdByLegacyAgentId.get(prevLegacy) === trimmedAgentId) {
      this.agentIdByLegacyAgentId.delete(prevLegacy);
      mutated = true;
    }
    for (const [legacyKey, mappedId] of this.agentIdByLegacyAgentId.entries()) {
      if (mappedId === trimmedAgentId) {
        this.agentIdByLegacyAgentId.delete(legacyKey);
        mutated = true;
      }
    }
    if (mutated) {
      this.state.legacyAgentIdByAgentId = Object.fromEntries(this.legacyAgentIdByAgentId.entries());
      this.state.agentIdByLegacyAgentId = Object.fromEntries(this.agentIdByLegacyAgentId.entries());
    }
  }

  private resolveMachineOwnerUserId(entry: PersistedMachineEntry): number {
    if (typeof entry.ownerUserId === "number" && Number.isFinite(entry.ownerUserId)) {
      return entry.ownerUserId;
    }
    return this.getDefaultOwnerUserIdNum();
  }

  private normalizeMcpSettings(raw: unknown): PersistedMcpSettings {
    const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      servers: Array.isArray(obj.servers) ? [...obj.servers] : [],
      customInstructionsByName:
        typeof obj.customInstructionsByName === "object" &&
        obj.customInstructionsByName !== null &&
        !Array.isArray(obj.customInstructionsByName)
          ? { ...(obj.customInstructionsByName as Record<string, unknown>) }
          : {},
    };
  }

  private getMcpSettingsForUser(userId: number | string): PersistedMcpSettings {
    const uid = String(userId);
    if (!this.state.mcpSettingsByUser) {
      this.state.mcpSettingsByUser = {};
    }
    const existing = this.state.mcpSettingsByUser[uid];
    if (existing) {
      return existing;
    }
    const initialized =
      uid === this.getDefaultOwnerUserIdStr()
        ? this.normalizeMcpSettings(this.state.mcpSettings)
        : { servers: [], customInstructionsByName: {} };
    this.state.mcpSettingsByUser[uid] = initialized;
    if (uid === this.getDefaultOwnerUserIdStr()) {
      this.state.mcpSettings = { ...initialized };
    }
    return initialized;
  }

  private setMcpSettingsForUser(userId: number | string, raw: unknown): PersistedMcpSettings {
    const uid = String(userId);
    if (!this.state.mcpSettingsByUser) {
      this.state.mcpSettingsByUser = {};
    }
    const normalized = this.normalizeMcpSettings(raw);
    this.state.mcpSettingsByUser[uid] = normalized;
    if (uid === this.getDefaultOwnerUserIdStr()) {
      this.state.mcpSettings = { ...normalized };
    }
    return normalized;
  }

  private normalizePerUserRuntimeSettings(
    raw: Partial<PersistedPerUserRuntimeSettings> | undefined,
    isDefaultOwner: boolean,
  ): PersistedPerUserRuntimeSettings {
    const now = Date.now();
    return {
      pinnedAgentIds: Array.isArray(raw?.pinnedAgentIds) ? raw.pinnedAgentIds.map(String) : [],
      ...(typeof raw?.autoPinnedMainAgentId === "string" && raw.autoPinnedMainAgentId.length > 0
        ? { autoPinnedMainAgentId: raw.autoPinnedMainAgentId }
        : {}),
      ...(typeof raw?.initialDefaultMainSeeded === "boolean"
        ? { initialDefaultMainSeeded: raw.initialDefaultMainSeeded }
        : {}),
      xChatPinnedAgentIds: Array.isArray(raw?.xChatPinnedAgentIds)
        ? raw.xChatPinnedAgentIds.map(String)
        : [],
      sidebarSectionsJson: Array.isArray(raw?.sidebarSectionsJson) ? [...raw.sidebarSectionsJson] : [],
      hasSeenOnboarding:
        typeof raw?.hasSeenOnboarding === "boolean" ? raw.hasSeenOnboarding : isDefaultOwner,
      termsSeenAtMs: typeof raw?.termsSeenAtMs === "number" ? raw.termsSeenAtMs : 0,
      autoReviewInstructions:
        typeof raw?.autoReviewInstructions === "object" && raw.autoReviewInstructions !== null
          ? { ...raw.autoReviewInstructions }
          : { isEnabled: false, allowInstructions: [], blockInstructions: [] },
      jobRole: typeof raw?.jobRole === "string" ? raw.jobRole : "",
      userTimeZone: typeof raw?.userTimeZone === "string" && raw.userTimeZone ? raw.userTimeZone : "UTC",
      userTimeZoneOverride:
        typeof raw?.userTimeZoneOverride === "string" ? raw.userTimeZoneOverride : "",
      updatedAtMs: typeof raw?.updatedAtMs === "number" ? raw.updatedAtMs : now,
    };
  }

  private getUserRuntimeSettings(userId: number | string): PersistedPerUserRuntimeSettings {
    const uid = String(userId);
    if (!this.state.userSettingsByUser) {
      this.state.userSettingsByUser = {};
    }
    const existing = this.state.userSettingsByUser[uid];
    if (existing) {
      return existing;
    }
    const isDefaultOwner = uid === this.getDefaultOwnerUserIdStr();
    const initialized = isDefaultOwner
      ? this.normalizePerUserRuntimeSettings(
          {
            pinnedAgentIds: this.state.pinnedAgentIds,
            xChatPinnedAgentIds: this.state.xChatPinnedAgentIds,
            sidebarSectionsJson: this.state.sidebarSectionsJson,
            hasSeenOnboarding: this.state.hasSeenOnboarding,
            termsSeenAtMs: this.state.termsSeenAtMs,
            autoReviewInstructions: this.state.autoReviewInstructions,
            jobRole: this.state.jobRole,
            userTimeZone: this.state.userTimeZone,
            userTimeZoneOverride: this.state.userTimeZoneOverride,
            updatedAtMs: this.state.updatedAtMs,
          },
          true,
        )
      : this.normalizePerUserRuntimeSettings(undefined, false);
    this.state.userSettingsByUser[uid] = initialized;
    return initialized;
  }

  private mutateUserRuntimeSettings(
    userId: number | string,
    mutator: (settings: PersistedPerUserRuntimeSettings) => void,
  ): PersistedPerUserRuntimeSettings {
    const uid = String(userId);
    const entry = this.getUserRuntimeSettings(uid);
    mutator(entry);
    if (uid === this.getDefaultOwnerUserIdStr()) {
      this.state.pinnedAgentIds = [...entry.pinnedAgentIds];
      this.state.xChatPinnedAgentIds = [...entry.xChatPinnedAgentIds];
      this.state.sidebarSectionsJson = [...entry.sidebarSectionsJson];
      this.state.hasSeenOnboarding = entry.hasSeenOnboarding;
      this.state.termsSeenAtMs = entry.termsSeenAtMs;
      this.state.autoReviewInstructions = { ...entry.autoReviewInstructions };
      this.state.jobRole = entry.jobRole;
      this.state.userTimeZone = entry.userTimeZone;
      this.state.userTimeZoneOverride = entry.userTimeZoneOverride;
      this.state.updatedAtMs = entry.updatedAtMs;
    }
    return entry;
  }

  private authorizeSandBoxExplicitAgent(
    explicitAgentId: string,
    principal: AuthenticatedPrincipal,
    options?: { readOnly?: boolean },
  ): WorkerEndpoint | undefined {
    const trimmed = explicitAgentId.trim();
    const callerUid = String(principal.userId);
    const existingOwner = this.getBoundOwnerForAgent(trimmed);
    if (existingOwner !== undefined && existingOwner !== callerUid) {
      throw ConnectRpcError.permissionDenied(
        `Agent "${trimmed}" is bound to another user`,
      );
    }
    if (existingOwner !== callerUid) {
      if (callerUid !== this.getDefaultOwnerUserIdStr()) {
        throw ConnectRpcError.permissionDenied(
          `Agent "${trimmed}" is not owned by user "${callerUid}"`,
        );
      }
      if (!this.rawAgentExistsInHost(trimmed)) {
        throw ConnectRpcError.notFound(`agent not found: ${trimmed}`);
      }
    }
    if (options?.readOnly === true) {
      return undefined;
    }
    return this.ensurePrincipalWorkerForAgent(trimmed, principal);
  }

  private getBoundOwnerForAgent(agentId: string): string | undefined {
    const trimmed = agentId.trim();
    if (!trimmed) {
      return undefined;
    }
    return this.deps.workerPool?.getBoundUserForAgent(trimmed) ?? this.agentOwners.get(trimmed);
  }

  private canUserAccessAgent(userId: number | string, agentId: string): boolean {
    const trimmed = agentId.trim();
    if (!trimmed) {
      return false;
    }
    const callerUserId = String(userId);
    const bound = this.getBoundOwnerForAgent(trimmed);
    if (bound !== undefined) {
      return bound === callerUserId;
    }
    return callerUserId === this.getDefaultOwnerUserIdStr();
  }

  private resolveEffectiveOwnerUserId(agentId: string): number {
    const bound = this.getBoundOwnerForAgent(agentId);
    if (bound !== undefined) {
      const parsed = Number.parseInt(bound, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return this.deps.auth.getDefaultOwnerProfile().userId;
  }

  private getMainAgentIdForUser(userId: number | string): string {
    const uid = String(userId);
    const byUser = this.state.mainAgentIdByUser?.[uid];
    if (typeof byUser === "string" && byUser.length > 0) {
      return this.canUserAccessAgent(uid, byUser) ? byUser : "";
    }
    if (uid === this.getDefaultOwnerUserIdStr() && this.state.mainAgentId) {
      return this.canUserAccessAgent(uid, this.state.mainAgentId) ? this.state.mainAgentId : "";
    }
    return "";
  }

  private setMainAgentIdForUser(userId: number | string, agentId: string): void {
    const uid = String(userId);
    if (!this.state.mainAgentIdByUser) {
      this.state.mainAgentIdByUser = {};
    }
    if (agentId) {
      this.state.mainAgentIdByUser[uid] = agentId;
    } else {
      delete this.state.mainAgentIdByUser[uid];
    }
    if (uid === this.getDefaultOwnerUserIdStr()) {
      this.state.mainAgentId = agentId;
    }
  }

  private recordAgentOwner(agentId: string, userId: number | string): void {
    const trimmed = agentId.trim();
    const canonicalUser = String(userId).trim();
    if (!trimmed || !canonicalUser) {
      return;
    }
    const prev = this.agentOwners.get(trimmed);
    this.agentOwners.set(trimmed, canonicalUser);
    if (prev !== canonicalUser) {
      this.state.agentOwners = Object.fromEntries(this.agentOwners.entries());
      this.saveState();
    }
    this.deps.workerPool?.bindAgentToUser(trimmed, canonicalUser);
    this.ftsSearchController?.rebindAgentOwner(trimmed, canonicalUser);
    this.routinesController?.bindAgentOwner(trimmed, canonicalUser);
  }

  /**
   * Unconditionally enforces tenant ownership on `agentId` across both single-host and multi-worker
   * modes, binds `agentId -> principal.userId`, and idempotently assigns an exclusive worker when
   * `workerPool.isEnabled()`.
   */
  private ensurePrincipalWorkerForAgent(
    agentId: string | undefined,
    principal: AuthenticatedPrincipal,
    options?: {
      isCreate?: boolean;
      allowSyntheticStoreAgent?: boolean;
      requireRegisteredOrOwned?: boolean;
    },
  ): WorkerEndpoint | undefined {
    const trimmedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    const callerUserId = String(principal.userId);
    const defaultOwnerId = this.getDefaultOwnerUserIdStr();

    if (trimmedAgentId.length > 0) {
      const existingOwner = this.getBoundOwnerForAgent(trimmedAgentId);
      if (existingOwner !== undefined && existingOwner !== callerUserId) {
        throw ConnectRpcError.permissionDenied(
          `Agent "${trimmedAgentId}" is bound to another user`,
        );
      }

      if (options?.isCreate || options?.allowSyntheticStoreAgent) {
        this.recordAgentOwner(trimmedAgentId, callerUserId);
      } else if (existingOwner === undefined) {
        if (callerUserId !== defaultOwnerId) {
          throw ConnectRpcError.permissionDenied(
            `Agent "${trimmedAgentId}" is not owned by user "${callerUserId}"`,
          );
        }
        const tm = this.deps.host.sandHost.transcript as any;
        const existsInStore = Boolean(tm?.sessionStore?.agentExists?.(trimmedAgentId));
        if (options?.requireRegisteredOrOwned && !existsInStore) {
          throw ConnectRpcError.permissionDenied(
            `Agent "${trimmedAgentId}" is not registered to current user`,
          );
        }
        if (existsInStore) {
          this.recordAgentOwner(trimmedAgentId, callerUserId);
        }
      }
    }

    const pool = this.deps.workerPool;
    if (!pool || !pool.isEnabled()) {
      return undefined;
    }
    try {
      if (trimmedAgentId.length > 0) {
        return pool.assignWorkerForUser(principal.userId, trimmedAgentId);
      }
      return pool.assignWorkerForUser(principal.userId);
    } catch (err) {
      return this.mapWorkerErrorToConnect(err);
    }
  }

  /**
   * Resolves a tenant-bound `agentId` for `AgentStoreService` reads (whose protobuf requests
   * carry `storeId` rather than `agentId` on `ReadAgentStoreFile` / `ListAgentStoreDirectory`).
   */
  private resolveStoreAgentIdForPrincipal(
    explicitAgentId: unknown,
    principal: AuthenticatedPrincipal,
  ): string {
    if (typeof explicitAgentId === "string" && explicitAgentId.trim().length > 0) {
      const trimmed = explicitAgentId.trim();
      this.ensurePrincipalWorkerForAgent(trimmed, principal);
      return trimmed;
    }
    const syntheticId = `store-user-${principal.userId}`;
    this.ensurePrincipalWorkerForAgent(syntheticId, principal, {
      allowSyntheticStoreAgent: true,
    });
    return syntheticId;
  }

  private loadOrInitState(): PersistedUserControlState {
    if (fs.existsSync(this.stateFilePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, "utf8")) as Partial<PersistedUserControlState>;
        return {
          termsSeenAtMs: typeof parsed.termsSeenAtMs === "number" ? parsed.termsSeenAtMs : 0,
          hasSeenOnboarding: Boolean(parsed.hasSeenOnboarding ?? true),
          mainAgentId: typeof parsed.mainAgentId === "string" ? parsed.mainAgentId : "",
          mainAgentIdByUser:
            typeof parsed.mainAgentIdByUser === "object" && parsed.mainAgentIdByUser !== null
              ? Object.fromEntries(
                  Object.entries(parsed.mainAgentIdByUser).filter(
                    ([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "string",
                  ),
                )
              : {},
          pinnedAgentIds: Array.isArray(parsed.pinnedAgentIds) ? parsed.pinnedAgentIds : [],
          xChatPinnedAgentIds: Array.isArray(parsed.xChatPinnedAgentIds) ? parsed.xChatPinnedAgentIds : [],
          sidebarSectionsJson: Array.isArray(parsed.sidebarSectionsJson) ? parsed.sidebarSectionsJson : [],
          userTimeZone: typeof parsed.userTimeZone === "string" ? parsed.userTimeZone : "UTC",
          userTimeZoneOverride: typeof parsed.userTimeZoneOverride === "string" ? parsed.userTimeZoneOverride : "",
          jobRole: typeof parsed.jobRole === "string" ? parsed.jobRole : "",
          autoReviewInstructions:
            typeof parsed.autoReviewInstructions === "object" && parsed.autoReviewInstructions !== null
              ? parsed.autoReviewInstructions
              : { isEnabled: false, allowInstructions: [], blockInstructions: [] },
          mcpSettings:
            typeof parsed.mcpSettings === "object" && parsed.mcpSettings !== null
              ? parsed.mcpSettings
              : { servers: [], customInstructionsByName: {} },
          mcpSettingsByUser:
            typeof parsed.mcpSettingsByUser === "object" && parsed.mcpSettingsByUser !== null
              ? Object.fromEntries(
                  Object.entries(parsed.mcpSettingsByUser)
                    .filter(([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "object" && v !== null)
                    .map(([k, v]) => [k, this.normalizeMcpSettings(v)]),
                )
              : {},
          userSettingsByUser:
            typeof parsed.userSettingsByUser === "object" && parsed.userSettingsByUser !== null
              ? Object.fromEntries(
                  Object.entries(parsed.userSettingsByUser)
                    .filter(([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "object" && v !== null)
                    .map(([k, v]) => [
                      k,
                      this.normalizePerUserRuntimeSettings(
                        v as Partial<PersistedPerUserRuntimeSettings>,
                        k === String(this.deps.auth.getDefaultOwnerProfile().userId),
                      ),
                    ]),
                )
              : {},
          machines:
            typeof parsed.machines === "object" && parsed.machines !== null
              ? parsed.machines
              : {},
          sendAcceptances:
            typeof parsed.sendAcceptances === "object" && parsed.sendAcceptances !== null
              ? parsed.sendAcceptances
              : {},
          agentOwners:
            typeof parsed.agentOwners === "object" && parsed.agentOwners !== null
              ? parsed.agentOwners
              : {},
          legacyAgentIdByAgentId:
            typeof parsed.legacyAgentIdByAgentId === "object" && parsed.legacyAgentIdByAgentId !== null
              ? Object.fromEntries(
                  Object.entries(parsed.legacyAgentIdByAgentId).filter(
                    ([k, v]) => typeof k === "string" && k.trim().length > 0 && typeof v === "string" && v.trim().length > 0,
                  ),
                )
              : {},
          agentIdByLegacyAgentId:
            typeof parsed.agentIdByLegacyAgentId === "object" && parsed.agentIdByLegacyAgentId !== null
              ? Object.fromEntries(
                  Object.entries(parsed.agentIdByLegacyAgentId).filter(
                    ([k, v]) => typeof k === "string" && k.trim().length > 0 && typeof v === "string" && v.trim().length > 0,
                  ),
                )
              : {},
          agentVoices:
            typeof parsed.agentVoices === "object" && parsed.agentVoices !== null
              ? parsed.agentVoices
              : {},
          updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : Date.now(),
        };
      } catch {
        // Fall through to clean default state
      }
    }
    const now = Date.now();
    return {
      // Pre-acknowledge self-hosted onboarding by default while supporting explicit MarkGrokBotTermsSeen updates
      termsSeenAtMs: now,
      hasSeenOnboarding: true,
      mainAgentId: "",
      mainAgentIdByUser: {},
      pinnedAgentIds: [],
      xChatPinnedAgentIds: [],
      sidebarSectionsJson: [],
      userTimeZone: "UTC",
      userTimeZoneOverride: "",
      jobRole: "",
      autoReviewInstructions: { isEnabled: false, allowInstructions: [], blockInstructions: [] },
      mcpSettings: { servers: [], customInstructionsByName: {} },
      mcpSettingsByUser: {},
      userSettingsByUser: {},
      machines: {},
      sendAcceptances: {},
      agentOwners: {},
      legacyAgentIdByAgentId: {},
      agentIdByLegacyAgentId: {},
      agentVoices: {},
      updatedAtMs: now,
    };
  }

  private recordAcceptedSend(record: PersistedSendAcceptanceRecord): void {
    const key = sendAcceptanceKey(record.agentId, record.messageId);
    this.acceptedSends.set(key, record);
    if (this.acceptedSends.size > MAX_PERSISTED_SEND_ACCEPTANCES) {
      const oldestKey = this.acceptedSends.keys().next().value;
      if (oldestKey !== undefined) {
        this.acceptedSends.delete(oldestKey);
      }
    }
    this.state.sendAcceptances = Object.fromEntries(this.acceptedSends.entries());
    this.saveState();
  }

  private lookupAcceptedSend(
    agentId: string,
    messageId: string,
    sessionId?: string | null,
  ): PersistedSendAcceptanceRecord | undefined {
    const key = sendAcceptanceKey(agentId, messageId);
    const cached = this.acceptedSends.get(key);
    if (cached) {
      return cached;
    }

    const tm = this.deps.host.sandHost.transcript as any;
    try {
      const hostLookup = tm.promptAcceptanceStatus?.({
        accountSlot: HOST_ACCOUNT_SLOT,
        clientNonce: messageId,
      });
      if (
        hostLookup?.outcome === "found" &&
        hostLookup.record &&
        (!hostLookup.record.agentId || String(hostLookup.record.agentId) === agentId)
      ) {
        const rec: PersistedSendAcceptanceRecord = {
          agentId,
          sessionId: normalizeGrokBotSessionId(sessionId),
          messageId,
          echoEntryId: String(hostLookup.record.echoEntryId ?? ""),
          acceptedAtMs: Number(hostLookup.record.acceptedAtMs ?? Date.now()),
          status:
            hostLookup.record.status === "rejected"
              ? "rejected"
              : hostLookup.record.status === "pending"
                ? "pending"
                : "accepted",
          ...(hostLookup.record.rejectionCode ? { rejectionCode: String(hostLookup.record.rejectionCode) } : {}),
        };
        this.acceptedSends.set(key, rec);
        return rec;
      }
    } catch {
      // Fallback to transcript ledger scan below
    }

    if (this.deps.ledgerDb.isOpen) {
      const canonicalSessionId = normalizeGrokBotSessionId(sessionId);
      const page = this.deps.ledgerDb.listTranscriptEntries({
        agentId,
        sessionId: canonicalSessionId,
        limit: 200,
      });
      for (const row of page.entries) {
        if (row.entryKind !== "message" && row.entryKind !== "user-attachment") {
          continue;
        }
        try {
          const parsed = JSON.parse(utf8Decoder.decode(row.body)) as Record<string, unknown>;
          if (parsed && parsed.clientNonce === messageId) {
            const acceptedAtMs =
              typeof parsed.timestampMs === "number" && Number.isFinite(parsed.timestampMs)
                ? Math.trunc(parsed.timestampMs)
                : Date.now();
            const rec: PersistedSendAcceptanceRecord = {
              agentId,
              sessionId: canonicalSessionId,
              messageId,
              echoEntryId: row.entryId,
              acceptedAtMs,
              status: "accepted",
            };
            this.acceptedSends.set(key, rec);
            return rec;
          }
        } catch {
          // Ignore malformed JSON body
        }
      }
    }

    return undefined;
  }

  private bumpAgentResetEpoch(agentId: string): number {
    const next = (this.resetEpochByAgent.get(agentId) ?? 0) + 1;
    this.resetEpochByAgent.set(agentId, next);
    return next;
  }

  private async flushAgentPublisherDrained(agentId: string): Promise<void> {
    const pubExt = (this.deps.host.extensions as any)?.api?.("transcript-publish");
    if (pubExt && typeof pubExt.flushAgent === "function") {
      for (let attempt = 0; attempt < 12; attempt++) {
        const state = await pubExt.flushAgent(agentId);
        if (state !== "dirty") {
          return;
        }
        await sleepMs(5);
      }
    }
    await this.deps.host.flushTranscriptPublisher(agentId);
  }

  /**
   * Startup Crash Recovery: synchronously scans all existing `SandAgentDb` stores and
   * `ServerTranscriptLedgerDb` streams on boot, closing any stranded `streaming: true`,
   * `isStreaming: true`, or pending `tool-call` entries with strictly monotonic `updated_seq`.
   */
  private recoverStrandedEntriesOnStartup(): void {
    const tm = this.deps.host.sandHost.transcript as any;
    const discoveredAgentIds = new Set<string>();

    // 1. Heal per-agent `SandAgentDb` (`store.db`)
    try {
      const agentsRootDir: string =
        typeof tm?.sessionStore?.getRootDir === "function"
          ? tm.sessionStore.getRootDir()
          : path.join(this.deps.config.cursorScratchDir, "agents");

      if (fs.existsSync(agentsRootDir)) {
        for (const dirent of fs.readdirSync(agentsRootDir, { withFileTypes: true })) {
          if (!dirent.isDirectory()) continue;
          const agentId = dirent.name;
          discoveredAgentIds.add(agentId);
          const dbPath = path.join(agentsRootDir, agentId, STORE_DB_FILENAME);
          if (!fs.existsSync(dbPath)) continue;

          const liveSession =
            tm?.sessions?.activeSession?.id === agentId
              ? tm.sessions.activeSession
              : tm?.sessions?.liveSessions?.get?.(agentId);

          const healDb = (db: any) => {
            const entries = typeof db?.getTranscriptEntries === "function" ? db.getTranscriptEntries() : [];
            let healedAny = false;
            for (const entry of entries) {
              if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
              const { changed, healed } = healStrandedTranscriptObject(entry as Record<string, unknown>);
              if (changed) {
                db.updateTranscriptEntry(entry.id, () => healed);
                healedAny = true;
              }
            }
            if (healedAny && tm?.sessions?.inMemoryTranscriptAgentId === agentId) {
              tm.sessions.setActiveTranscript?.(agentId, db.getTranscriptEntries());
            }
          };

          if (liveSession?.db?.isOpen) {
            healDb(liveSession.db);
          } else if (typeof tm?.sessionStore?.createAgentDb === "function") {
            let tempDb: any;
            try {
              tempDb = tm.sessionStore.createAgentDb(dbPath);
              healDb(tempDb);
            } catch {
              // Ignore unopenable store during crash scan
            } finally {
              try {
                tempDb?.close?.();
              } catch {}
            }
          }
        }
      }
    } catch {
      // Non-fatal filesystem scan guard
    }

    // 2. Heal authoritative `ServerTranscriptLedgerDb` (`transcript-ledger.db`)
    if (!this.deps.ledgerDb.isOpen) {
      return;
    }

    const streamKeys = new Map<string, { agentId: string; sessionId: string }>();
    for (const agentId of discoveredAgentIds) {
      streamKeys.set(`${agentId}\0`, { agentId, sessionId: "" });
    }

    try {
      const rawSqlite = (this.deps.ledgerDb as any).db;
      if (rawSqlite && typeof rawSqlite.prepare === "function") {
        const rows = rawSqlite
          .prepare(
            `SELECT agent_id, session_id FROM transcript_streams
             UNION
             SELECT DISTINCT agent_id, session_id FROM server_transcript_rows`,
          )
          .all() as Array<{ agent_id?: unknown; session_id?: unknown }>;
        for (const r of rows) {
          if (typeof r?.agent_id === "string" && r.agent_id.length > 0) {
            const sessionId = typeof r.session_id === "string" ? r.session_id : "";
            streamKeys.set(`${r.agent_id}\0${sessionId}`, {
              agentId: r.agent_id,
              sessionId,
            });
          }
        }
      }
    } catch {
      // Fallback to discovered agent IDs only
    }

    for (const { agentId, sessionId } of streamKeys.values()) {
      let beforeSeq: bigint | undefined;
      for (;;) {
        const page = this.deps.ledgerDb.listTranscriptEntries({
          agentId,
          sessionId,
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          limit: 500,
        });
        for (const row of page.entries) {
          try {
            const parsed = JSON.parse(utf8Decoder.decode(row.body)) as Record<string, unknown>;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              continue;
            }
            const { changed, healed } = healStrandedTranscriptObject(parsed);
            if (changed) {
              this.deps.ledgerDb.appendOrUpdateEntry({
                agentId,
                sessionId,
                generation: page.generation,
                seq: row.seq,
                entryId: row.entryId,
                entryKind: row.entryKind,
                body: healed,
                taskNumbers: row.taskNumbers,
              });
            }
          } catch {
            // Skip non-JSON row payloads
          }
        }
        if (page.nextBeforeSeq === undefined || page.entries.length === 0) {
          break;
        }
        beforeSeq = page.nextBeforeSeq;
      }
    }
  }

  private healOpenTurnEntriesInLedger(agentId: string, sessionId: string): void {
    if (!this.deps.ledgerDb.isOpen) {
      return;
    }
    const page = this.deps.ledgerDb.listTranscriptEntries({
      agentId,
      sessionId,
      limit: 100,
    });
    for (const row of page.entries) {
      try {
        const parsed = JSON.parse(utf8Decoder.decode(row.body)) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          continue;
        }
        const { changed, healed } = healStrandedTranscriptObject(parsed);
        if (changed) {
          this.deps.ledgerDb.appendOrUpdateEntry({
            agentId,
            sessionId,
            generation: page.generation,
            seq: row.seq,
            entryId: row.entryId,
            entryKind: row.entryKind,
            body: healed,
            taskNumbers: row.taskNumbers,
          });
        }
      } catch {
        // Ignore non-JSON bodies
      }
    }
  }

  /**
   * Wires in-process live streaming and turn lifecycle hooks across `TranscriptManager.turnRuntime`,
   * `SandHost.hostEvents`, and `InferencePort.createSession` without modifying `open-extension-registry.ts`.
   */
  private installTurnAndStreamingBridge(): void {
    const tm = this.deps.host.sandHost.transcript as any;
    const hostEvents = (this.deps.host.sandHost as any).hostEvents;

    // Ensure offline `telemetry.brain.startTurn` returns a full `SandTurnTelemetry` handle
    // (`noteRetry`, `setModel`, `setRequestId`, `finalize`) when using M1's callable-bag stub
    if (tm?.telemetry) {
      let needsStartTurnPatch = true;
      try {
        const probe = tm.telemetry.startTurn?.({ conversationId: "__probe__", turnType: "new" });
        if (probe && typeof probe.finalize === "function" && typeof probe.setModel === "function") {
          probe.finalize("cancelled");
          needsStartTurnPatch = false;
        }
      } catch {
        needsStartTurnPatch = true;
      }
      if (needsStartTurnPatch) {
        tm.telemetry.startTurn = (_start?: unknown) => ({
          noteRetry: (_report?: unknown) => {},
          setModel: (_modelId?: string) => {},
          setRequestId: (_requestId?: string) => {},
          finalize: (_outcome?: string, _err?: unknown, _detail?: unknown) => {},
        });
      }
    }

    // Ensure offline M1 extension stubs provide turn-time methods required by `SandAgentRunner`
    const localToolPerm = (this.deps.host.extensions as any)?.api?.("local-tool-permission");
    if (localToolPerm && typeof localToolPerm === "object") {
      if (typeof localToolPerm.beginTurn !== "function") {
        localToolPerm.beginTurn = (_conversationId?: string) => {};
      }
      if (typeof localToolPerm.directionEpoch !== "function") {
        localToolPerm.directionEpoch = (_conversationId?: string) => 0;
      }
      if (typeof localToolPerm.endTurn !== "function") {
        localToolPerm.endTurn = (_conversationId?: string) => {};
      }
    }

    const foreverBoxApi = (this.deps.host.extensions as any)?.api?.("forever-box");
    if (foreverBoxApi && typeof foreverBoxApi === "object") {
      const dpr = (foreverBoxApi.diskPressureReminder ??= {});
      if (typeof dpr.claim !== "function") dpr.claim = (_claim?: unknown) => null;
      if (typeof dpr.commit !== "function") dpr.commit = (_claim?: unknown) => false;
      if (typeof dpr.release !== "function") dpr.release = (_claim?: unknown) => {};
      if (typeof dpr.forgetAgent !== "function") dpr.forgetAgent = (_agentId?: string) => {};
      if (typeof dpr.enroll !== "function") dpr.enroll = (_agentIds?: unknown) => {};
    }

    if (hostEvents && typeof hostEvents.subscribe === "function") {
      hostEvents.subscribe((_event: unknown) => {
        // Subscribed to SandHostEventBus so host-level notification & lifecycle channels stay active
      });
    }

    // 0. Tap `tm.createAttachmentIngestor` so remote sandbox `SendMessage` file artifacts are
    //    transparently pulled over `:1337` `downloadFile` into Host-A `AttachmentsService` & `/blobs/*`.
    if (tm && typeof tm.createAttachmentIngestor === "function" && !tm.__ogbsAttachmentIngestorTapped) {
      const origCreateAttachmentIngestor = tm.createAttachmentIngestor.bind(tm);
      tm.__ogbsAttachmentIngestorTapped = true;
      tm.createAttachmentIngestor = (session: any) => {
        const origIngestor = origCreateAttachmentIngestor(session);
        const bridge = this.fileBridge;
        if (!bridge) {
          return origIngestor;
        }
        const agentId = String(session?.id ?? "");
        if (!agentId) {
          return origIngestor;
        }
        const agentDir = this.resolveHostAgentDir(agentId, session);
        return bridge.createTranscriptAttachmentIngestor({
          agentId,
          agentDir,
          fallbackLocalIngest: async (_dir, sourcePath) => ({
            absolutePath: await origIngestor(sourcePath),
          }),
        });
      };
    }

    // 1. Tap `inference.port.createSession` -> `executor.stream` for token-by-token `SendMessage` / `SendToUser` streaming.
    //    Per `SandAgentRunner` protocol, plain assistant `text-delta` (including stop scratchpad text and `extractMemories` "NONE")
    //    is strictly private and must never be written to `ServerTranscriptLedgerDb`.
    const inferenceApi = (this.deps.host.extensions as any)?.api?.("inference");
    const inferencePort = inferenceApi?.port;
    if (inferencePort && typeof inferencePort.createSession === "function" && !inferencePort.__ogbsStreamTapped) {
      const origCreateSession = inferencePort.createSession.bind(inferencePort);
      inferencePort.__ogbsStreamTapped = true;
      inferencePort.createSession = (onRequestId?: (id: string) => void, sessionOpts?: Record<string, unknown>) => {
        const promptSession = origCreateSession(onRequestId, sessionOpts);
        if (!promptSession || typeof promptSession.getExecutor !== "function") {
          return promptSession;
        }
        const origGetExecutor = promptSession.getExecutor.bind(promptSession);
        return {
          ...promptSession,
          getExecutor: (...args: unknown[]) => {
            const executor = origGetExecutor(...args);
            if (!executor || typeof executor.stream !== "function" || executor.__ogbsExecutorTapped) {
              return executor;
            }
            const origStream = executor.stream.bind(executor);
            executor.__ogbsExecutorTapped = true;
            executor.stream = (streamCtx: any, invocationId: string, tools: any, streamOpts: any) => {
              const rawResult = origStream(streamCtx, invocationId, tools, streamOpts);
              const alsStore = this.turnAls.getStore();
              if (
                !alsStore ||
                this.activeTurnsByAgent.get(alsStore.agentId) !== alsStore.tracker ||
                sessionOpts?.isSubagent === true ||
                sessionOpts?.isSummarizationSession === true ||
                sessionOpts?.requestSource === "prewarm" ||
                sessionOpts?.skipLabeling === true ||
                !Array.isArray(tools) ||
                tools.length === 0 ||
                !rawResult?.fullStream
              ) {
                return rawResult;
              }
              const origFullStream: AsyncIterable<any> = rawResult.fullStream;
              const adapter = this;

              const tappedFullStream = (async function* () {
                const activeToolNames = new Map<string, string>();
                for await (const part of origFullStream) {
                  try {
                    if (
                      !alsStore.tracker.interruptRequested &&
                      adapter.deps.ledgerDb.isOpen
                    ) {
                      if (part?.type === "tool-call-streaming-start") {
                        const toolCallId = String(part.toolCallId ?? "");
                        const toolName = String(part.toolName ?? "");
                        activeToolNames.set(toolCallId, toolName);
                      } else if (part?.type === "tool-call-delta") {
                        const toolCallId = String(part.toolCallId ?? "");
                        const toolName = String(part.toolName || activeToolNames.get(toolCallId) || "");
                        const deltaText = typeof part.argsTextDelta === "string" ? part.argsTextDelta : "";
                        if (
                          toolCallId &&
                          (toolName === "SendMessage" || toolName === "SendToUser")
                        ) {
                          let bubble = alsStore.tracker.streamingSendByToolCallId.get(toolCallId);
                          if (!bubble) {
                            bubble = {
                              toolCallId,
                              entryId: "",
                              timestampMs: Date.now(),
                              argsBuf: "",
                              finalized: false,
                            };
                            alsStore.tracker.streamingSendByToolCallId.set(toolCallId, bubble);
                          }
                          bubble.argsBuf += deltaText;
                          const partialContent = extractPartialJsonStringField(bubble.argsBuf, [
                            "content",
                            "text",
                          ]);
                          if (
                            !bubble.finalized &&
                            partialContent !== undefined &&
                            partialContent.length > 0 &&
                            partialContent !== bubble.lastEmittedContent
                          ) {
                            if (!bubble.entryId) {
                              const dbEntries =
                                typeof alsStore.session?.db?.getTranscriptEntries === "function"
                                  ? alsStore.session.db.getTranscriptEntries()
                                  : [];
                              const predictedId = predictNextTranscriptEntryId(
                                dbEntries,
                                "send-message",
                                alsStore.tracker.reservedEntryIds,
                              );
                              alsStore.tracker.reservedEntryIds.add(predictedId);
                              bubble.entryId = predictedId;
                            }
                            bubble.lastEmittedContent = partialContent;
                            const rec = adapter.deps.ledgerDb.upsertLiveStreamingEntry({
                              agentId: alsStore.agentId,
                              sessionId: alsStore.tracker.sessionId,
                              ...(bubble.seq !== undefined ? { seq: bubble.seq } : {}),
                              entryId: bubble.entryId,
                              entryKind: "send-message",
                              body: {
                                id: bubble.entryId,
                                kind: "send-message",
                                timestampMs: bubble.timestampMs,
                                ...(alsStore.tracker.turnId ? { requestId: alsStore.tracker.turnId } : {}),
                                streaming: true,
                                message: {
                                  type: "text",
                                  content: partialContent,
                                },
                              },
                            });
                            bubble.seq = rec.seq;
                          }
                        }
                      }
                    }
                  } catch {
                    // Never disrupt model token stream on observer error
                  }
                  yield part;
                }
              })();

              return {
                ...rawResult,
                fullStream: tappedFullStream,
              };
            };
            return executor;
          },
        };
      };
    }

    // 2. Tap `tm.turnRuntime.handleAgentUpdate` to stamp `streaming: false` on durable `send-message` entries
    //    and forward live tool/retry activity to `WatchGrokBotTranscriptsHub`
    const turnRuntime = tm?.turnRuntime;
    if (turnRuntime && typeof turnRuntime.handleAgentUpdate === "function" && !turnRuntime.__ogbsUpdateTapped) {
      const origHandleAgentUpdate = turnRuntime.handleAgentUpdate.bind(turnRuntime);
      turnRuntime.__ogbsUpdateTapped = true;
      turnRuntime.handleAgentUpdate = (update: any, session?: any) => {
        const result = origHandleAgentUpdate(update, session);
        const resolvedSession =
          session ?? tm?.runLifecycle?.activeRunSession ?? tm?.sessions?.activeSession ?? undefined;
        const agentId = resolvedSession?.id ? String(resolvedSession.id) : "";
        const tracker = agentId ? this.activeTurnsByAgent.get(agentId) : undefined;

        if (update?.type === "request-id" && tracker && typeof update.requestId === "string" && update.requestId) {
          tracker.turnId = update.requestId;
        } else if (update?.type === "send-message" && typeof result === "string" && resolvedSession?.db?.isOpen) {
          const sendEntryId = result;
          try {
            resolvedSession.db.updateTranscriptEntry(sendEntryId, (existing: Record<string, unknown>) => ({
              ...existing,
              streaming: false,
            }));
            if (tm?.sessions?.inMemoryTranscriptAgentId === agentId) {
              tm.sessions.setActiveTranscript?.(agentId, resolvedSession.db.getTranscriptEntries());
            }
          } catch {
            // Non-fatal
          }
          if (tracker && update?.message?.type === "text") {
            tracker.reservedEntryIds.add(sendEntryId);
            let matchedBubble: StreamingSendBubbleState | undefined;
            for (const b of tracker.streamingSendByToolCallId.values()) {
              if (!b.finalized && b.entryId && b.entryId === sendEntryId) {
                matchedBubble = b;
                break;
              }
            }
            if (!matchedBubble) {
              for (const b of tracker.streamingSendByToolCallId.values()) {
                if (!b.finalized && b.lastEmittedContent !== undefined) {
                  matchedBubble = b;
                  break;
                }
              }
            }
            if (matchedBubble) {
              matchedBubble.finalized = true;
              if (
                matchedBubble.seq !== undefined &&
                matchedBubble.entryId &&
                matchedBubble.entryId !== sendEntryId &&
                this.deps.ledgerDb.isOpen
              ) {
                try {
                  this.deps.ledgerDb.commitFromPublisher({
                    agentId,
                    sessionId: tracker.sessionId,
                    generation: this.deps.ledgerDb.getCurrentGeneration(agentId, tracker.sessionId),
                    entries: [],
                    deletes: [
                      {
                        seq: Number(matchedBubble.seq),
                        updatedSeq: 0,
                        entryId: matchedBubble.entryId,
                      },
                    ],
                  });
                } catch {
                  // Non-fatal stale preview bubble retraction guard
                }
              }
            }
          } else if (tracker) {
            tracker.reservedEntryIds.add(sendEntryId);
          }
          void this.flushAgentPublisherDrained(agentId).catch(() => {});
        } else if (update?.type === "tool-call" && tracker && !tracker.interruptRequested) {
          const isPending = update.status === "pending";
          void this.deps.watchHub
            .updateAgentLiveState({
              agentId,
              sessionId: tracker.sessionId,
              isRunning: true,
              isComposingMessage: !isPending,
              ...(isPending
                ? {
                    activity: {
                      kind: "tool_call",
                      tool: String(update.name ?? ""),
                      detail: typeof update.summary === "string" ? update.summary : "",
                      callId: String(update.id ?? ""),
                    },
                  }
                : {}),
            })
            .catch(() => {});
        } else if (update?.type === "retrying" && tracker && !tracker.interruptRequested) {
          void this.deps.watchHub
            .updateAgentLiveState({
              agentId,
              sessionId: tracker.sessionId,
              isRunning: true,
              isRetrying: true,
            })
            .catch(() => {});
        }

        return result;
      };
    }

    // 3. Tap `tm.createAttachmentIngestor` and `tm.turnRuntime.runAgentTurn` so `runnerHooksFor`
    //    always binds `RemoteFileAndStoreBridge.createTranscriptAttachmentIngestor` (zero shared disk!)
    //    and pre-turn `syncSkillsForAgent` runs before every agent turn.
    if (typeof tm?.createAttachmentIngestor === "function" && !tm.__ogbsAttachmentIngestorTapped) {
      const origCreateAttachmentIngestor = tm.createAttachmentIngestor.bind(tm);
      tm.__ogbsAttachmentIngestorTapped = true;
      tm.createAttachmentIngestor = (session: any) => {
        const baseIngestor = origCreateAttachmentIngestor(session);
        const agentId = String(session?.id ?? "");
        if (!this.fileBridge || !agentId) {
          return baseIngestor;
        }
        return this.fileBridge.createTranscriptAttachmentIngestor({
          agentId,
          agentDir: this.resolveHostAgentDir(agentId, session),
          fallbackLocalIngest: async (_dir: string, src: string) => ({
            absolutePath: await baseIngestor(src),
          }),
        });
      };
    }

    if (turnRuntime && typeof turnRuntime.runAgentTurn === "function" && !turnRuntime.__ogbsRunAgentTurnTapped) {
      const origRunAgentTurn = turnRuntime.runAgentTurn.bind(turnRuntime);
      turnRuntime.__ogbsRunAgentTurnTapped = true;
      turnRuntime.runAgentTurn = async (
        session: any,
        runner: any,
        prompt: string,
        turnOptions: any,
        connectorScope: any,
      ) => {
        const agentId = String(session?.id ?? "");
        const tracker = this.activeTurnsByAgent.get(agentId);
        const execute = async () => {
          try {
            if (agentId) {
              await this.flushAgentPublisherDrained(agentId);
            }
            if (this.fileBridge && agentId) {
              if (
                typeof runner?.setAttachmentIngestor === "function" &&
                typeof tm?.createAttachmentIngestor === "function"
              ) {
                runner.setAttachmentIngestor(tm.createAttachmentIngestor(session));
              }
              if (await this.fileBridge.fileBox.isAvailable(agentId)) {
                await this.fileBridge.syncSkillsForAgent(
                  {},
                  {
                    agentId,
                    skillStore: session?.skills,
                    skillsDir: this.resolveHostSkillsDir(agentId, session),
                  },
                );
              }
            }
            return await origRunAgentTurn(session, runner, prompt, turnOptions, connectorScope);
          } catch (err) {
            if (tracker && !isIntentionalTurnAbortError(err) && !tracker.interruptRequested) {
              tracker.uncaughtError = err;
            }
            throw err;
          }
        };

        if (tracker) {
          return await this.turnAls.run(
            {
              agentId,
              sessionId: tracker.sessionId,
              session,
              tracker,
            },
            execute,
          );
        }
        return await execute();
      };
    }

    // 4. Tap `tm.turnRuntime.runTurn` to guarantee user-echo flush -> `agent_state(isRunning=true)` ->
    //    turn execution -> `finally` publisher flush + streaming bubble closure + `turnFailed` (on error) +
    //    `agent_state(isRunning=false, lastTurnSettlement)`
    if (turnRuntime && typeof turnRuntime.runTurn === "function" && !turnRuntime.__ogbsRunTurnTapped) {
      const origRunTurn = turnRuntime.runTurn.bind(turnRuntime);
      turnRuntime.__ogbsRunTurnTapped = true;
      turnRuntime.runTurn = async (
        session: any,
        runner: any,
        prompt: string,
        options2: any,
        epoch: number,
      ) => {
        const agentId = String(session?.id ?? "");
        const clientNonce = typeof options2?.clientNonce === "string" ? options2.clientNonce : "";
        const sessionId = this.lastSessionAliasByAgent.get(agentId) ?? "";
        let resolveDone!: () => void;
        const donePromise = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        const tracker: ActiveTurnTracker = {
          agentId,
          sessionId,
          turnId: `turn_${crypto.randomUUID()}`,
          clientNonce,
          clientNonces: clientNonce ? [clientNonce] : [],
          startedAtMs: Date.now(),
          reservedEntryIds: new Set<string>(),
          streamingSendByToolCallId: new Map<string, StreamingSendBubbleState>(),
          interruptRequested: false,
          donePromise,
        };
        this.activeTurnsByAgent.set(agentId, tracker);
        this.settlingTurnsByAgent.set(agentId, donePromise);

        try {
          // Flush durable user echo entry first so its `seq` precedes any live streaming delta rows
          await this.flushAgentPublisherDrained(agentId);

          await this.deps.watchHub.updateAgentLiveState({
            agentId,
            sessionId: tracker.sessionId,
            isRunning: true,
            isComposingMessage: true,
          });

          return await origRunTurn(session, runner, prompt, options2, epoch);
        } catch (err) {
          if (!isIntentionalTurnAbortError(err) && !tracker.interruptRequested) {
            tracker.uncaughtError = err;
          }
          throw err;
        } finally {
          if (this.activeTurnsByAgent.get(agentId) === tracker) {
            this.activeTurnsByAgent.delete(agentId);
          }

          try {
            // Close or retract any unfinalized in-memory streaming bubbles
            const committedDbIds = new Set<string>(
              typeof session?.db?.getTranscriptEntries === "function"
                ? (session.db.getTranscriptEntries() as Array<{ id?: string }>).map((e) => String(e?.id ?? ""))
                : [],
            );
            for (const bubble of tracker.streamingSendByToolCallId.values()) {
              if (!bubble.finalized && bubble.entryId && bubble.lastEmittedContent !== undefined && this.deps.ledgerDb.isOpen) {
                bubble.finalized = true;
                if (tracker.interruptRequested || committedDbIds.has(bubble.entryId)) {
                  this.deps.ledgerDb.upsertLiveStreamingEntry({
                    agentId,
                    sessionId: tracker.sessionId,
                    ...(bubble.seq !== undefined ? { seq: bubble.seq } : {}),
                    entryId: bubble.entryId,
                    entryKind: "send-message",
                    body: {
                      id: bubble.entryId,
                      kind: "send-message",
                      timestampMs: bubble.timestampMs,
                      ...(tracker.turnId ? { requestId: tracker.turnId } : {}),
                      streaming: false,
                      message: {
                        type: "text",
                        content: bubble.lastEmittedContent,
                      },
                    },
                  });
                } else if (bubble.seq !== undefined) {
                  this.deps.ledgerDb.commitFromPublisher({
                    agentId,
                    sessionId: tracker.sessionId,
                    generation: this.deps.ledgerDb.getCurrentGeneration(agentId, tracker.sessionId),
                    entries: [],
                    deletes: [
                      {
                        seq: Number(bubble.seq),
                        updatedSeq: 0,
                        entryId: bubble.entryId,
                      },
                    ],
                  });
                }
              }
            }

            await this.flushAgentPublisherDrained(agentId);
            this.healOpenTurnEntriesInLedger(agentId, tracker.sessionId);
            this.syncAgentPreviewClientState(agentId);
          } catch {
            // Continue to guaranteed settlement frame even if ledger already closed during shutdown
          }

          let dbSettlement: any;
          try {
            dbSettlement = session?.db?.isOpen ? session.db.getLastTurnSettlement?.() : undefined;
          } catch {
            dbSettlement = undefined;
          }

          let outcome: string;
          if (tracker.uncaughtError) {
            outcome = "error";
          } else if (tracker.interruptRequested) {
            outcome = "cancelled";
          } else if (typeof dbSettlement?.outcome === "string" && dbSettlement.outcome.length > 0) {
            outcome = dbSettlement.outcome;
          } else {
            outcome = "completed";
          }

          if (tracker.uncaughtError || outcome === "error") {
            const errToReport = tracker.uncaughtError ?? new Error("Agent turn failed");
            try {
              await this.deps.watchHub.publishTurnFailed({
                agentId,
                sessionId: tracker.sessionId,
                turnId: tracker.turnId,
                code: classifyTurnFailureCode(errToReport),
                summary: summarizeTurnError(errToReport),
                failedAtMs: Date.now(),
                account: GROK_BOT_TURN_FAILURE_ACCOUNT_OWNER,
                clientNonces: tracker.clientNonces,
              });
            } catch {
              // Ignore if watchHub already closed
            }
          }

          if (
            outcome === "completed" &&
            !this.groupRooms.isRoomAgentId(agentId) &&
            typeof prompt === "string" &&
            prompt.trim().length > 0
          ) {
            try {
              const allEntries: any[] =
                typeof session?.db?.getTranscriptEntries === "function"
                  ? session.db.getTranscriptEntries()
                  : [];
              let assistantText = "";
              for (let i = allEntries.length - 1; i >= 0; i--) {
                const entry = allEntries[i];
                if (!entry) continue;
                if (entry.kind === "message" && entry.role === "user") {
                  break;
                }
                if (
                  entry.kind === "send-message" &&
                  entry.message &&
                  typeof entry.message === "object" &&
                  (entry.message.type === "text" || entry.message.type === undefined)
                ) {
                  const text =
                    typeof entry.message.content === "string"
                      ? entry.message.content.trim()
                      : typeof entry.message.text === "string"
                        ? entry.message.text.trim()
                        : "";
                  if (text.length > 0) {
                    assistantText = text;
                    break;
                  }
                }
              }
              if (assistantText.length > 0) {
                this.memoryController?.recordTurnForSynthesis({
                  agentId,
                  userText: prompt,
                  assistantText,
                  occurredAtMs: Date.now(),
                });
              }
            } catch {
              // Non-fatal synthesis hook guard
            }
          }

          try {
            await this.deps.watchHub.settleTurn(
              agentId,
              {
                turnId: tracker.turnId,
                outcome,
                settledAtMs: Date.now(),
                clientNonce: tracker.clientNonce,
              },
              { sessionId: tracker.sessionId },
            );
          } catch {
            // Ignore if watchHub already closed
          } finally {
            if (this.settlingTurnsByAgent.get(agentId) === donePromise) {
              this.settlingTurnsByAgent.delete(agentId);
            }
            resolveDone();
          }
        }
      };
    }
  }

  /**
   * Appends a durable user echo entry (`clientNonce: messageId`, integer `timestampMs`) directly
   * when routing a mid-turn `SendGrokBotUserMessage` to `runner.steer(...)`, and registers acceptance
   * in both `PromptAcceptanceLedger` and `GrokBotServiceAdapter`.
   */
  private async appendSteeredUserEcho(params: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly messageId: string;
    readonly text: string;
    readonly richText?: string;
    readonly replyToId?: string;
    readonly composedAtMs?: number;
  }): Promise<PersistedSendAcceptanceRecord> {
    const tm = this.deps.host.sandHost.transcript as any;
    const lease = await tm.sessions.leaseBackgroundSession(params.agentId);
    try {
      const session = lease.session;
      const nowMs = Date.now();
      const timestampMs =
        typeof params.composedAtMs === "number" && Number.isFinite(params.composedAtMs) && params.composedAtMs > 0
          ? Math.trunc(params.composedAtMs)
          : nowMs;

      const isActiveOnScreen =
        tm.sessions.activeSession?.id === session.id && tm.sessions.inMemoryTranscriptAgentId === session.id;
      const currentEntries: any[] = isActiveOnScreen ? tm.getEntries() : session.db.getTranscriptEntries();
      const storedIds: Iterable<string> = tm.sessions.storedIdsAtLastDuplicate?.(session.id) ?? [];
      const echoEntryId = predictNextTranscriptEntryId(currentEntries, "user-message", storedIds);

      const userEntry: Record<string, unknown> = {
        kind: "message",
        id: echoEntryId,
        role: "user",
        content: params.text,
        ...(params.richText ? { richText: params.richText } : {}),
        ...(params.replyToId ? { replyTo: params.replyToId } : {}),
        isStreaming: false,
        timestampMs,
        clientNonce: params.messageId,
      };

      if (isActiveOnScreen) {
        tm.appendEntry(userEntry, { deferEmit: true });
      } else {
        session.db.appendTranscriptEntry(userEntry);
        tm.sessionStore.markSessionActivity?.(session);
      }

      // Mirror acceptance into `e4c9fc7` PromptAcceptanceLedger as well
      try {
        const digest = crypto
          .createHash("sha256")
          .update(JSON.stringify({ agentId: params.agentId, messageId: params.messageId, text: params.text }), "utf8")
          .digest("hex");
        tm.acceptanceLedger?.recordPending?.({
          accountSlot: HOST_ACCOUNT_SLOT,
          clientNonce: params.messageId,
          inputDigest: digest,
          agentId: params.agentId,
          echoEntryId,
        });
        tm.acceptanceLedger?.markAccepted?.({
          accountSlot: HOST_ACCOUNT_SLOT,
          clientNonce: params.messageId,
        });
      } catch {
        // Non-fatal mirror
      }

      await this.flushAgentPublisherDrained(params.agentId);

      const record: PersistedSendAcceptanceRecord = {
        agentId: params.agentId,
        sessionId: normalizeGrokBotSessionId(params.sessionId),
        messageId: params.messageId,
        echoEntryId,
        acceptedAtMs: nowMs,
        status: "accepted",
      };
      this.recordAcceptedSend(record);
      return record;
    } finally {
      lease?.[Symbol.dispose]?.();
    }
  }

  /**
   * Synchronizes `TranscriptEntryPublisher`'s internal per-agent ledger file so manual
   * `StartFresh` (`generation + 1`) and `RollBack` (`deletes`) mutations on `ServerTranscriptLedgerDb`
   * never emit duplicate `cleared` / `deletes` frames or regress generation numbers.
   */
  private async syncPublisherLedgerState(
    agentId: string,
    options: {
      readonly generation: number;
      readonly publishedThroughSeq: number;
      readonly anchorSeq?: number;
      readonly anchorId?: string;
    },
  ): Promise<void> {
    try {
      const pubExt = (this.deps.host.extensions as any)?.api?.("transcript-publish");
      const publisher = pubExt?.publisher;
      if (!publisher) {
        return;
      }
      const dirty = publisher.dirtyFor?.(agentId);
      if (dirty) {
        dirty.entryIds?.clear?.();
        dirty.deletedSeqs?.clear?.();
        dirty.cleared = false;
        dirty.resweep = false;
      }
      const existing = (await publisher.loadLedger?.(agentId)) ?? { version: 1, writerSeq: 0 };
      await publisher.saveLedger?.(agentId, {
        ...existing,
        version: existing.version ?? 1,
        generation: options.generation,
        writerSeq: Math.max(Number(existing.writerSeq ?? 0), options.publishedThroughSeq),
        publishedThroughSeq: options.publishedThroughSeq,
        anchorSeq: options.anchorSeq,
        anchorId: options.anchorId,
      });
    } catch {
      // Non-fatal publisher sync
    }
  }

  private async interruptAndEvictRunner(agentId: string, reason: string): Promise<boolean> {
    const tm = this.deps.host.sandHost.transcript as any;
    const tracker = this.activeTurnsByAgent.get(agentId);
    if (tracker) {
      tracker.interruptRequested = true;
    }

    const roomPreempt = this.groupRooms.isRoomAgentId(agentId)
      ? this.groupRooms.preemptActiveRoomTurn(agentId, reason)
      : { hadActiveRun: false };

    const hadViaTm = Boolean(tm.interruptAgentRun?.(agentId));
    const hadViaRegistry = Boolean(tm.runnerRegistry?.interruptRun?.(agentId, reason, "user_interrupt"));
    const settlingDone = this.settlingTurnsByAgent.get(agentId);
    const hadActiveRun =
      roomPreempt.hadActiveRun || hadViaTm || hadViaRegistry || Boolean(tracker) || Boolean(settlingDone);

    if (typeof tm.runLifecycle?.drainExclusiveRuns === "function") {
      await Promise.race([
        Promise.resolve(tm.runLifecycle.drainExclusiveRuns(agentId)).catch(() => {}),
        sleepMs(500),
      ]);
    }
    const waitDone = tracker?.donePromise ?? roomPreempt.donePromise ?? settlingDone;
    if (waitDone) {
      await Promise.race([waitDone, sleepMs(1500)]);
    }

    const cachedRunner = tm.runnerRegistry?.runners?.get?.(agentId);
    if (cachedRunner) {
      try {
        cachedRunner.interrupt?.(reason);
      } catch {}
      try {
        if (typeof cachedRunner.resetAsync === "function") {
          await cachedRunner.resetAsync();
        } else {
          cachedRunner.reset?.();
        }
      } catch {}
      tm.runnerRegistry.runners.delete(agentId);
    }

    const cachedGroupRunner = tm.runnerRegistry?.activeGroupMemberRunners?.get?.(agentId);
    if (cachedGroupRunner) {
      try {
        cachedGroupRunner.interrupt?.(reason);
      } catch {}
      try {
        if (typeof cachedGroupRunner.resetAsync === "function") {
          await cachedGroupRunner.resetAsync();
        } else {
          cachedGroupRunner.reset?.();
        }
      } catch {}
      tm.runnerRegistry.activeGroupMemberRunners.delete(agentId);
    }

    try {
      await this.deps.host.routingTurnExecutionProvider?.resetAgentAcpSessions(agentId);
    } catch {}

    return hadActiveRun;
  }

  private saveState(): void {
    this.state.updatedAtMs = Date.now();
    const tmp = `${this.stateFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.stateFilePath);
  }

  public setTermsSeenAtMs(tsMs: number, userId: number = this.getDefaultOwnerUserIdNum()): void {
    this.mutateUserRuntimeSettings(userId, (s) => {
      s.termsSeenAtMs = tsMs;
      s.updatedAtMs = Date.now();
    });
    this.saveState();
  }

  private requireAuth(ctx: ConnectHandlerContext): AuthenticatedPrincipal {
    const principal = this.deps.auth.authenticateRequest(ctx.req);
    if (!principal) {
      throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
    }
    return principal;
  }

  private syncAgentPreviewClientState(agentId: string, userId?: number): void {
    if (!agentId || !this.deps.ledgerDb.isOpen) return;
    try {
      const effectiveUserId = userId ?? this.resolveEffectiveOwnerUserId(agentId);
      const summary = this.deps.ledgerDb.getLatestVisibleMessageSummary(agentId, "");
      const existing = this.deps.ledgerDb.getAgentClientState(agentId, effectiveUserId);
      if (summary) {
        const existingActivityMs = Number(existing?.lastActivityAtMs ?? 0n);
        if (
          existing?.lastMessagePreview === summary.previewText &&
          existing?.lastMessageId === summary.entryId &&
          existing?.lastEntryId === summary.entryId &&
          existing?.lastEntryPreviewEntryId === summary.entryId &&
          existingActivityMs >= summary.timestampMs
        ) {
          return;
        }
        this.deps.ledgerDb.upsertAgentClientState(
          {
            agentId,
            lastActivityAtMs: Math.max(existingActivityMs, summary.timestampMs),
            lastEntryId: summary.entryId,
            lastEntryKind: summary.entryKind,
            lastMessageId: summary.entryId,
            lastMessagePreview: summary.previewText,
            lastEntryPreviewEntryId: summary.entryId,
            lastEntryPreview: {
              preview: {
                case: "text",
                value: {
                  text: summary.previewText,
                },
              },
            },
          },
          effectiveUserId,
        );
      } else if (
        existing &&
        (existing.lastMessagePreview !== undefined ||
          existing.lastEntryPreview !== undefined ||
          existing.lastMessageId !== undefined ||
          existing.lastEntryId !== undefined)
      ) {
        this.deps.ledgerDb.upsertAgentClientState(
          {
            agentId,
            clearMessagePreview: true,
          },
          effectiveUserId,
        );
      }
    } catch {
      // Non-fatal preview sync guard
    }
  }

  private buildStatsigBootstrapJson(userId: number | string = 1): string {
    return buildStatsigBootstrapResponse({ userId }).config;
  }

  private buildRuntimeSettingsMessage(principal?: AuthenticatedPrincipal): Record<string, unknown> {
    const targetUserId = principal ? principal.userId : this.getDefaultOwnerUserIdNum();
    const userSettings = this.getUserRuntimeSettings(targetUserId);
    const effectiveMainAgentId = principal
      ? this.getMainAgentIdForUser(principal.userId)
      : this.state.mainAgentId;
    const filterPinned = (ids: readonly string[]) =>
      principal ? ids.filter((id) => this.canUserAccessAgent(principal.userId, id)) : [...ids];
    return {
      updatedAtMs: toBigIntMs(userSettings.updatedAtMs, Date.now()),
      pinnedAgents: { agentIds: filterPinned(userSettings.pinnedAgentIds) },
      sidebarSections: { sections: [...userSettings.sidebarSectionsJson] },
      hasSeenOnboarding: userSettings.hasSeenOnboarding,
      mainAgentId: effectiveMainAgentId,
      termsSeenAtMs: toBigIntMs(userSettings.termsSeenAtMs, 0),
      autoReviewInstructions: userSettings.autoReviewInstructions,
      jobRole: userSettings.jobRole,
      userTimeZoneOverride: userSettings.userTimeZoneOverride,
      xChatPinnedAgents: { agentIds: filterPinned(userSettings.xChatPinnedAgentIds) },
    };
  }

  private async listRawHostAgents(): Promise<any[]> {
    const raw = await this.deps.host.sandHost.transcript.listAgents();
    return Array.isArray(raw) ? raw : [];
  }

  private async appendSeedEntryToHostAndLedger(
    agentId: string,
    entryBody: Record<string, unknown>,
  ): Promise<void> {
    const tm = this.deps.host.sandHost.transcript as any;
    if (tm?.sessions?.leaseBackgroundSession && tm?.sessionStore?.agentExists?.(agentId)) {
      const lease = await tm.sessions.leaseBackgroundSession(agentId);
      try {
        const session = lease.session;
        const isActiveOnScreen =
          tm.sessions.activeSession?.id === session.id &&
          tm.sessions.inMemoryTranscriptAgentId === session.id;
        if (isActiveOnScreen && typeof tm.appendEntry === "function") {
          tm.appendEntry(entryBody, { deferEmit: false });
        } else if (typeof session?.db?.appendTranscriptEntry === "function") {
          session.db.appendTranscriptEntry(entryBody);
          tm.sessionStore?.markSessionActivity?.(session);
        }
      } finally {
        lease?.[Symbol.dispose]?.();
      }
      await this.flushAgentPublisherDrained(agentId);
    }

    if (this.deps.ledgerDb.isOpen) {
      this.deps.ledgerDb.appendOrUpdateEntry({
        agentId,
        sessionId: "",
        entryId: String(entryBody.id),
        entryKind: String(entryBody.kind ?? "send-message"),
        body: entryBody,
      });
    }
  }

  private scheduleKickstartGreetingIfNeeded(
    agentId: string,
    principal: AuthenticatedPrincipal,
  ): void {
    if (
      this.adapterClosed ||
      !this.deps.ledgerDb.isOpen ||
      this.pendingKickstartByAgentId.has(agentId) ||
      this.deps.ledgerDb.listTranscriptEntries({ agentId, sessionId: "", limit: 1 }).entries
        .length > 0
    ) {
      return;
    }

    this.pendingKickstartByAgentId.add(agentId);
    const turnId = crypto.randomUUID();

    const task = (async () => {
      try {
        if (this.adapterClosed || !this.deps.ledgerDb.isOpen) {
          return;
        }
        await this.deps.watchHub.updateAgentLiveState({
          agentId,
          sessionId: "",
          isRunning: true,
          isComposingMessage: true,
        });

        await new Promise<void>((resolve) => {
          if (this.adapterClosed) {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            this.pendingKickstartWakeResolvers.delete(finish);
            resolve();
          };
          const timer = setTimeout(finish, 25);
          timer.unref?.();
          this.pendingKickstartWakeResolvers.add(finish);
        });

        if (
          this.adapterClosed ||
          !this.deps.ledgerDb.isOpen ||
          !this.rawAgentExistsInHost(agentId) ||
          this.deps.ledgerDb.listTranscriptEntries({ agentId, sessionId: "", limit: 1 }).entries
            .length > 0
        ) {
          return;
        }

        const nowMs = Date.now();
        const tbs0Entry: Record<string, unknown> = {
          kind: "send-message",
          id: "tbs0",
          message: {
            type: "text",
            content: "Hey! What would you like to use me for?",
          },
          timestampMs: nowMs,
          requestId: turnId,
          seq: 1,
        };

        await this.appendSeedEntryToHostAndLedger(agentId, tbs0Entry);
        this.syncAgentPreviewClientState(agentId, principal.userId);
        await this.deps.watchHub.updateAgentClientState(
          {
            agentId,
            unreadCount: 1,
            lastActivityAtMs: nowMs,
          },
          { userId: principal.userId },
        );
      } catch {
        // Non-fatal kickstart background greeting guard
      } finally {
        this.pendingKickstartByAgentId.delete(agentId);
        if (!this.adapterClosed) {
          try {
            await this.deps.watchHub.settleTurn(
              agentId,
              {
                turnId,
                outcome: "completed",
                settledAtMs: Date.now(),
                clientNonce: "",
              },
              { sessionId: "" },
            );
          } catch {
            // Ignore if watchHub already closed
          }
        }
      }
    })();

    this.pendingKickstartTasks.add(task);
    void task.finally(() => {
      this.pendingKickstartTasks.delete(task);
    });
  }

  private mapHostAgentToProto(
    raw: any,
    allRawById: ReadonlyMap<string, any>,
    principal: AuthenticatedPrincipal,
  ): Record<string, unknown> {
    const id = String(raw?.id ?? raw?.agentId ?? "");
    const isRoom = isRoomRawHostAgent(raw);
    const now = Date.now();
    this.syncAgentPreviewClientState(id, principal.userId);
    const clientState = this.deps.ledgerDb.getAgentClientState(id, principal.userId);
    const createdAtMs = toBigIntMs(raw?.createdAtMs ?? raw?.createdAt, now);
    const rawUpdatedAtMs = toBigIntMs(raw?.updatedAtMs ?? raw?.updatedAt, now);
    const updatedAtMs =
      clientState?.lastActivityAtMs !== undefined && clientState.lastActivityAtMs > rawUpdatedAtMs
        ? clientState.lastActivityAtMs
        : rawUpdatedAtMs;

    const rawMembers = Array.isArray(raw?.memberIds)
      ? raw.memberIds
      : Array.isArray(raw?.memberAgentIds)
        ? raw.memberAgentIds
        : [];
    const memberIds: string[] = isRoom ? rawMembers.map((m: unknown) => String(m)) : [];

    const seatedBots = isRoom
      ? memberIds.map((memberId) => {
          const m = allRawById.get(memberId);
          const memberOwnerName =
            typeof m?.ownerDisplayName === "string" && m.ownerDisplayName.trim().length > 0
              ? m.ownerDisplayName.trim()
              : undefined;
          return {
            agentId: memberId,
            name: String(m?.name ?? memberId),
            avatarShape: typeof m?.avatarShape === "string" ? m.avatarShape : "",
            avatarColor: typeof m?.avatarColor === "string" ? m.avatarColor : "",
            ...(memberOwnerName ? { ownerDisplayName: memberOwnerName } : {}),
          };
        })
      : [];

    const avatarVersion =
      typeof raw?.avatarVersion === "string" && raw.avatarVersion.trim().length > 0
        ? raw.avatarVersion.trim()
        : undefined;
    const explicitOwnerDisplayName =
      typeof raw?.ownerDisplayName === "string" && raw.ownerDisplayName.trim().length > 0
        ? raw.ownerDisplayName.trim()
        : undefined;

    const voiceCfg = this.state.agentVoices?.[id];
    const effectiveVoiceId =
      voiceCfg?.voiceId ?? (typeof raw?.voiceId === "string" && raw.voiceId ? raw.voiceId : undefined);
    const effectiveVoiceSpeed =
      voiceCfg?.voiceSpeed ??
      (typeof raw?.voiceSpeed === "number" && Number.isFinite(raw.voiceSpeed) ? raw.voiceSpeed : undefined);
    const effectiveVoiceLanguage =
      voiceCfg?.voiceLanguage ??
      (typeof raw?.voiceLanguage === "string" && raw.voiceLanguage ? raw.voiceLanguage : undefined);

    const legacyAgentId = this.legacyAgentIdByAgentId.get(id) ?? id;
    const draftingDisabled = Boolean(
      this.state.agentDraftingDisabled?.[id] ?? raw?.draftingDisabled ?? false,
    );
    const savedAutoReview = this.state.agentAutoReview?.[id];

    return {
      id,
      legacyAgentId,
      agentId: id,
      name: String(raw?.name ?? (isRoom ? "Room" : "Assistant")),
      description: String(raw?.description ?? ""),
      title: String(raw?.title ?? ""),
      avatarShape: typeof raw?.avatarShape === "string" ? raw.avatarShape : "",
      avatarColor: typeof raw?.avatarColor === "string" ? raw.avatarColor : "",
      ...(avatarVersion ? { avatarVersion } : {}),
      ...(effectiveVoiceId !== undefined ? { voiceId: effectiveVoiceId } : {}),
      ...(effectiveVoiceSpeed !== undefined ? { voiceSpeed: effectiveVoiceSpeed } : {}),
      ...(effectiveVoiceLanguage !== undefined ? { voiceLanguage: effectiveVoiceLanguage } : {}),
      createdAtMs,
      updatedAtMs,
      harness: "temporal",
      role: String(raw?.role ?? ""),
      visibility: GROK_BOT_AGENT_VISIBILITY_OWNER,
      viewerIsOwner: true,
      viewerCanManage: true,
      draftingDisabled,
      kind: isRoom ? GROK_BOT_AGENT_KIND_ROOM : GROK_BOT_AGENT_KIND_AGENT,
      memberAgentIds: memberIds,
      ...(explicitOwnerDisplayName ? { ownerDisplayName: explicitOwnerDisplayName } : {}),
      people: isRoom
        ? [
            {
              displayName: principal.email,
              isViewer: true,
              userId: principal.userId,
            },
          ]
        : [],
      viewerAccess: isRoom
        ? GROK_BOT_AGENT_VIEWER_ACCESS_GROUP
        : GROK_BOT_AGENT_VIEWER_ACCESS_DIRECT,
      accessOwnerOnly: true,
      ...(!isRoom
        ? {
            sharedWithOthers: false,
            autoReview: savedAutoReview ? { ...savedAutoReview } : {},
          }
        : {}),
      purpose: String(raw?.purpose ?? ""),
      origin: String(raw?.origin ?? "user"),
      hiddenFromSidebar: Boolean(clientState?.hiddenFromSidebar ?? false),
      botType: GROK_BOT_AGENT_BOT_TYPE_ASSISTANT,
      seatedBots,
    };
  }

  private async getMappedAgentOrThrow(
    agentId: string,
    principal: AuthenticatedPrincipal,
  ): Promise<Record<string, unknown>> {
    if (!this.canUserAccessAgent(principal.userId, agentId)) {
      throw ConnectRpcError.permissionDenied(`Agent "${agentId}" is not accessible by current user`);
    }
    const all = await this.listRawHostAgents();
    const visible = all.filter((a) =>
      this.canUserAccessAgent(principal.userId, String(a?.id ?? a?.agentId ?? "")),
    );
    const byId = new Map<string, any>(visible.map((a) => [String(a?.id ?? a?.agentId ?? ""), a]));
    const target = byId.get(agentId);
    if (!target) {
      throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
    }
    return this.mapHostAgentToProto(target, byId, principal);
  }

  public createDispatcher(): ConnectRpcDispatcher {
    const unary: Record<string, ConnectUnaryHandler> = {};
    const serverStream: Record<string, ConnectServerStreamHandler> = {};
    const implementedReadMethods = new Set<string>();

    const registerUnary = (
      serviceFullName: string,
      methodName: string,
      handler: (req: any, principal: AuthenticatedPrincipal, ctx: ConnectHandlerContext) => Promise<Record<string, unknown>> | Record<string, unknown>,
      options?: { allowUnauthenticated?: boolean },
    ) => {
      const fullKey = `${serviceFullName}/${methodName}`;
      implementedReadMethods.add(fullKey);
      implementedReadMethods.add(methodName);
      unary[fullKey] = async (req, ctx) => {
        const principal = options?.allowUnauthenticated
          ? (this.deps.auth.authenticateRequest(ctx.req) ?? {
              userId: 1,
              authId: this.deps.auth.getDefaultOwnerProfile().authId,
              email: this.deps.auth.getDefaultOwnerProfile().email,
              sub: this.deps.auth.getDefaultOwnerProfile().authId,
            })
          : this.requireAuth(ctx);
        const out = await handler(req, principal, ctx);
        return new ctx.method.O(out as PartialMessage<AnyMessage>);
      };
    };

    const registerStream = (
      serviceFullName: string,
      methodName: string,
      handler: (
        req: any,
        writer: ConnectStreamWriter<AnyMessage>,
        principal: AuthenticatedPrincipal,
        ctx: ConnectHandlerContext,
      ) => Promise<void> | void,
    ) => {
      const fullKey = `${serviceFullName}/${methodName}`;
      serverStream[fullKey] = async (req, writer, ctx) => {
        const principal = this.requireAuth(ctx);
        await handler(req, writer, principal, ctx);
      };
    };

    // -------------------------------------------------------------------------
    // 1. AnalyticsService (Statsig Feature Gate Bootstrap & Safe Telemetry No-Ops)
    // -------------------------------------------------------------------------
    registerUnary(
      "aiserver.v1.AnalyticsService",
      "BootstrapStatsig",
      (_req, principal) => {
        return buildStatsigBootstrapResponse({
          userId: principal?.userId ?? 1,
        });
      },
      { allowUnauthenticated: true },
    );

    // -------------------------------------------------------------------------
    // 2. DashboardService (Account Identity, Sand Access & Machine Presence)
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.DashboardService", "GetMe", (_req, principal) => ({
      authId: principal.authId,
      userId: principal.userId,
      email: principal.email,
      firstName: "Local",
      lastName: "Owner",
      publicUserId: `user_${principal.userId}`,
      hasIndividualPlan: true,
      membershipType: "pro",
      personalTeamDeployEnabled: true,
      unification: {
        isUnificationComplete: true,
        xaiEmail: principal.email,
        cursorLoginEmail: principal.email,
      },
    }));

    registerUnary("aiserver.v1.DashboardService", "GetTeams", () => ({
      teams: [],
    }));

    registerUnary("aiserver.v1.DashboardService", "GetUserPrivacyMode", () => ({
      privacyMode: 1, // PRIVACY_MODE_NO_STORAGE
      accountPrivacyMode: 1,
      hasAcknowledgedGracePeriodDisclaimer: true,
    }));

    registerUnary("aiserver.v1.DashboardService", "GetSandAccessStatus", () => ({
      state: SAND_ACCESS_STATE_GRANTED,
      blockReason: SAND_ACCESS_BLOCK_REASON_NONE,
      canSkipOnboarding: true,
      proAndSuperGrokPlansGrantAccess: true,
      isUnified: true,
      // Note: Grok Bot 1.17.0 treats any response carrying `freeTier` as `paidFeaturesHidden: true`,
      // hiding `infoPane.ComputerTab` (`ComputerScreenPreview`) & `BoxDesktopModal`. When sandbox
      // workers are enabled, omit `freeTier` so the live embedded noVNC Computer panel renders natively.
      ...(this.deps.workerPool?.isEnabled()
        ? {}
        : {
            freeTier: {
              standing: SAND_FREE_TIER_STANDING_COVERED,
            },
          }),
    }));

    registerUnary("aiserver.v1.DashboardService", "GetSandUsageStatus", () => ({
      usagePercent: 0,
      hasAvailableUsage: true,
      hasNonZeroIncludedLimit: true,
      wouldRefuseSend: false,
      isUnified: true,
    }));

    registerUnary("aiserver.v1.DashboardService", "RegisterSandMachine", (req, principal) => {
      const now = Date.now();
      const rawReplacedId =
        typeof req?.replacedMachineId === "string" ? req.replacedMachineId.trim() : "";
      if (rawReplacedId.length > 0) {
        const existingMachine = this.state.machines[rawReplacedId];
        if (
          existingMachine &&
          this.resolveMachineOwnerUserId(existingMachine) !== principal.userId
        ) {
          throw ConnectRpcError.permissionDenied(
            `Machine "${rawReplacedId}" belongs to another user`,
          );
        }
      }
      const machineId = rawReplacedId || `machine_${crypto.randomUUID().slice(0, 12)}`;
      const existingAtTarget = this.state.machines[machineId];
      if (
        existingAtTarget &&
        this.resolveMachineOwnerUserId(existingAtTarget) !== principal.userId
      ) {
        throw ConnectRpcError.permissionDenied(
          `Machine "${machineId}" belongs to another user`,
        );
      }
      const credential = `cred_${crypto.randomBytes(24).toString("base64url")}`;
      this.state.machines[machineId] = {
        machineId,
        label: String(req?.label || "Local Machine"),
        localToolPermission: String(req?.localToolPermission || "ask"),
        messagesEnabled: Boolean(req?.messagesEnabled ?? false),
        kind: String(req?.kind || "desktop"),
        lastRegisteredAtMs: now,
        lastHeartbeatAtMs: now,
        credential,
        ownerUserId: principal.userId,
      };
      this.saveState();
      return {
        credential,
        expiresAtMs: BigInt(now + 24 * 3600_000),
        credentialHeld: true,
      };
    });

    registerUnary("aiserver.v1.DashboardService", "ListSandMachines", (_req, principal) => ({
      machines: Object.values(this.state.machines)
        .filter((m) => this.resolveMachineOwnerUserId(m) === principal.userId)
        .map((m) => ({
          machineId: m.machineId,
          label: m.label,
          localToolPermission: m.localToolPermission,
          messagesEnabled: m.messagesEnabled,
          kind: m.kind,
          connected: false,
          lastHeartbeatAtMs: BigInt(m.lastHeartbeatAtMs),
          lastRegisteredAtMs: BigInt(m.lastRegisteredAtMs),
        })),
      currentMachineRemoved: false,
    }));

    registerUnary("aiserver.v1.DashboardService", "ShouldShowGrokBotTrainingOptInPopup", () => ({
      show: false,
      promptSeen: true,
      limitReprompt: true,
    }));

    // -------------------------------------------------------------------------
    // 3. GrokBotService — Capabilities, Terms, Runtime & MCP Settings
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotRuntimeCapabilities", () => ({
      capabilities: {
        durableIdentityEnabled: true,
        durableIdentityWritesEnabled: true,
        temporalCreationEnabled: true,
        agentMessagingEnabled: true,
        serverRoomsEnabled: true,
        helperAndDevCreationEnabled: false,
        roomMemberRegistrationEnabled: false,
      },
    }));

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotTermsSeen", (_req, principal) => {
      const userSettings = this.getUserRuntimeSettings(principal.userId);
      return {
        termsSeenAtMs: toBigIntMs(userSettings.termsSeenAtMs, 0),
        coveredByPaperAddendum: true,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "MarkGrokBotTermsSeen", (_req, principal) => {
      const now = Date.now();
      this.mutateUserRuntimeSettings(principal.userId, (s) => {
        s.termsSeenAtMs = now;
        s.updatedAtMs = now;
      });
      this.saveState();
      return {
        termsSeenAtMs: BigInt(now),
        coveredByPaperAddendum: true,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotUserRuntimeSettings", async (_req, principal) => {
      if (!this.getMainAgentIdForUser(principal.userId)) {
        const existing = await this.listRawHostAgents();
        const ownedNonRooms = existing.filter(
          (a) =>
            !isRoomRawHostAgent(a) &&
            this.canUserAccessAgent(principal.userId, String(a?.id ?? a?.agentId ?? "")),
        );
        if (ownedNonRooms.length > 0) {
          this.setMainAgentIdForUser(
            principal.userId,
            String(ownedNonRooms[0].id ?? ownedNonRooms[0].agentId),
          );
          this.saveState();
        }
      }
      return {
        settings: this.buildRuntimeSettingsMessage(principal),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "UpdateGrokBotUserRuntimeSettings", async (req, principal) => {
      const sanitizePinnedAgentIds = (rawIds: readonly unknown[]): string[] => {
        const ids = rawIds.map((x) => String(x ?? "").trim()).filter((x) => x.length > 0);
        for (const id of ids) {
          const boundOwner = this.getBoundOwnerForAgent(id);
          if (boundOwner !== undefined && boundOwner !== String(principal.userId)) {
            throw ConnectRpcError.permissionDenied(
              `Agent "${id}" belongs to another user`,
            );
          }
          if (!this.canUserAccessAgent(principal.userId, id) && this.rawAgentExistsInHost(id)) {
            throw ConnectRpcError.permissionDenied(
              `Agent "${id}" belongs to another user`,
            );
          }
        }
        return ids.filter((id) => this.canUserAccessAgent(principal.userId, id));
      };

      const nextPinned = req?.pinnedAgents?.agentIds
        ? sanitizePinnedAgentIds(req.pinnedAgents.agentIds)
        : undefined;
      const nextXChatPinned = req?.xChatPinnedAgents?.agentIds
        ? sanitizePinnedAgentIds(req.xChatPinnedAgents.agentIds)
        : undefined;

      const now = Date.now();
      this.mutateUserRuntimeSettings(principal.userId, (s) => {
        if (nextPinned !== undefined) {
          s.pinnedAgentIds = nextPinned;
          delete s.autoPinnedMainAgentId;
        }
        if (nextXChatPinned !== undefined) {
          s.xChatPinnedAgentIds = nextXChatPinned;
        }
        if (req?.sidebarSections?.sections) {
          s.sidebarSectionsJson = [...req.sidebarSections.sections];
        }
        if (typeof req?.hasSeenOnboarding === "boolean") {
          s.hasSeenOnboarding = req.hasSeenOnboarding;
        }
        if (typeof req?.userTimeZone === "string" && req.userTimeZone.length > 0) {
          s.userTimeZone = req.userTimeZone;
        }
        if (typeof req?.userTimeZoneOverride === "string") {
          s.userTimeZoneOverride = req.userTimeZoneOverride;
        }
        if (
          typeof req?.autoReviewInstructions === "object" &&
          req.autoReviewInstructions !== null
        ) {
          s.autoReviewInstructions = {
            ...s.autoReviewInstructions,
            ...(req.autoReviewInstructions as Record<string, unknown>),
          };
        }
        if (typeof req?.jobRole === "string") {
          s.jobRole = req.jobRole;
        }
        s.updatedAtMs = now;
      });
      this.saveState();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED,
        agentId: this.getMainAgentIdForUser(principal.userId) || "",
        changedAtMs: now,
        ownerUserId: principal.userId,
      });
      return {
        settings: this.buildRuntimeSettingsMessage(principal),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotMainAgent", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (agentId) {
        this.ensurePrincipalWorkerForAgent(agentId, principal);
      }
      this.mutateUserRuntimeSettings(principal.userId, (s) => {
        if (s.autoPinnedMainAgentId && s.autoPinnedMainAgentId !== agentId) {
          s.pinnedAgentIds = s.pinnedAgentIds.filter((id) => id !== s.autoPinnedMainAgentId);
          delete s.autoPinnedMainAgentId;
          s.updatedAtMs = Date.now();
        }
      });
      this.setMainAgentIdForUser(principal.userId, agentId);
      this.saveState();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED,
        agentId,
        changedAtMs: Date.now(),
        ownerUserId: principal.userId,
      });
      return {
        settings: this.buildRuntimeSettingsMessage(principal),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "EnsureGrokBotDefaultMainAgent", async (_req, principal) => {
      return await this.ensureDefaultMainAgentForPrincipal(principal);
    });

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotUserMcpSettings", (_req, principal) => {
      const mcp = this.getMcpSettingsForUser(principal.userId);
      const userSettings = this.getUserRuntimeSettings(principal.userId);
      return {
        settings: {
          ...mcp,
          userTimeZone: userSettings.userTimeZone,
          userTimeZoneOverride: userSettings.userTimeZoneOverride,
          updatedAtMs: toBigIntMs(userSettings.updatedAtMs, Date.now()),
        },
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotUserMcpSettings", (req, principal) => {
      const now = Date.now();
      const mcp = req?.settings
        ? this.setMcpSettingsForUser(principal.userId, req.settings)
        : this.getMcpSettingsForUser(principal.userId);
      const userSettings = this.mutateUserRuntimeSettings(principal.userId, (s) => {
        if (typeof req?.settings?.userTimeZone === "string" && req.settings.userTimeZone.length > 0) {
          s.userTimeZone = req.settings.userTimeZone;
        }
        if (
          !req?.keepUserTimeZoneOverride &&
          typeof req?.settings?.userTimeZoneOverride === "string" &&
          req.settings.userTimeZoneOverride.length > 0
        ) {
          s.userTimeZoneOverride = req.settings.userTimeZoneOverride;
        }
        s.updatedAtMs = now;
      });
      this.saveState();
      return {
        settings: {
          ...mcp,
          userTimeZone: userSettings.userTimeZone,
          userTimeZoneOverride: userSettings.userTimeZoneOverride,
          updatedAtMs: toBigIntMs(userSettings.updatedAtMs, now),
        },
      };
    });

    // -------------------------------------------------------------------------
    // 4. GrokBotService — Roster (Temporal Agents & Multi-Bot Rooms CRUD)
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotAgents", async (_req, principal) => {
      if (!this.getUserRuntimeSettings(principal.userId).initialDefaultMainSeeded) {
        await this.ensureDefaultMainAgentForPrincipal(principal);
      }
      this.ensurePrincipalWorkerForAgent(undefined, principal);
      const all = await this.listRawHostAgents();
      const visible = all.filter((raw) =>
        this.canUserAccessAgent(principal.userId, String(raw?.id ?? raw?.agentId ?? "")),
      );
      const byId = new Map<string, any>(visible.map((a) => [String(a?.id ?? a?.agentId ?? ""), a]));
      const agents = visible.map((raw) => this.mapHostAgentToProto(raw, byId, principal));
      const slackConnections = visible
        .filter((raw) => !isRoomRawHostAgent(raw))
        .map((raw) => {
          const aid = String(raw?.id ?? raw?.agentId ?? "");
          return {
            agentId: aid,
            connected: false,
            installUrl: `/api/v2/grok-bot/slack/agents/${encodeURIComponent(aid)}/install`,
            pendingAdminApproval: false,
          };
        });
      return {
        agents,
        slackConnections,
        teamsConnections: [],
        xConnections: [],
        truncated: false,
      };
    });

    const handleCreateAgent = async (req: any, principal: AuthenticatedPrincipal) => {
      const shouldKickstart =
        (req?.kickstartRequested === true || req?.kickstart_requested === true) &&
        req?.introductionSuppressed !== true &&
        req?.introduction_suppressed !== true;
      const rawAgentId =
        typeof req?.agentId === "string"
          ? req.agentId
          : typeof req?.agent_id === "string"
            ? req.agent_id
            : "";
      const rawLegacyAgentId =
        typeof req?.legacyAgentId === "string"
          ? req.legacyAgentId
          : typeof req?.legacy_agent_id === "string"
            ? req.legacy_agent_id
            : "";
      const requestedAgentId = rawAgentId.trim().length > 0 ? rawAgentId.trim() : undefined;
      const requestedLegacyAgentId =
        rawLegacyAgentId.trim().length > 0 ? rawLegacyAgentId.trim() : undefined;

      if (requestedAgentId !== undefined && !isValidSandAgentId(requestedAgentId)) {
        throw ConnectRpcError.invalidArgument(`Invalid agentId: "${requestedAgentId}"`);
      }
      if (requestedLegacyAgentId !== undefined && !isValidSandAgentId(requestedLegacyAgentId)) {
        throw ConnectRpcError.invalidArgument(`Invalid legacyAgentId: "${requestedLegacyAgentId}"`);
      }

      const lockKeys: string[] = [];
      if (requestedAgentId) lockKeys.push(requestedAgentId);
      if (requestedLegacyAgentId) lockKeys.push(requestedLegacyAgentId);

      return await this.withAgentCreateLock(lockKeys, async () => {
        const callerUserId = String(principal.userId);

        if (requestedAgentId) {
          const boundOwner = this.getBoundOwnerForAgent(requestedAgentId);
          if (boundOwner !== undefined && boundOwner !== callerUserId) {
            throw ConnectRpcError.permissionDenied(
              `Agent "${requestedAgentId}" is bound to another user`,
            );
          }
          const reverseMapped = this.agentIdByLegacyAgentId.get(requestedAgentId);
          if (
            reverseMapped !== undefined &&
            !this.canUserAccessAgent(principal.userId, reverseMapped)
          ) {
            throw ConnectRpcError.permissionDenied(
              `Agent "${requestedAgentId}" is bound to another user`,
            );
          }
          const resolvedExistingId = this.rawAgentExistsInHost(requestedAgentId)
            ? requestedAgentId
            : reverseMapped !== undefined && this.rawAgentExistsInHost(reverseMapped)
              ? reverseMapped
              : undefined;
          if (resolvedExistingId !== undefined) {
            if (!this.canUserAccessAgent(principal.userId, resolvedExistingId)) {
              throw ConnectRpcError.permissionDenied(
                `Agent "${requestedAgentId}" is bound to another user`,
              );
            }
            if (requestedLegacyAgentId !== undefined) {
              const existingForLegacy =
                this.agentIdByLegacyAgentId.get(requestedLegacyAgentId) ??
                (this.getBoundOwnerForAgent(requestedLegacyAgentId) !== undefined ||
                this.rawAgentExistsInHost(requestedLegacyAgentId)
                  ? requestedLegacyAgentId
                  : undefined);
              if (existingForLegacy !== undefined && existingForLegacy !== resolvedExistingId) {
                if (!this.canUserAccessAgent(principal.userId, existingForLegacy)) {
                  throw ConnectRpcError.permissionDenied(
                    `legacyAgentId "${requestedLegacyAgentId}" is bound to another user`,
                  );
                }
                throw new ConnectRpcError(
                  `legacyAgentId "${requestedLegacyAgentId}" is already bound to agent "${existingForLegacy}"`,
                  ConnectCode.AlreadyExists,
                );
              }
              if (
                !this.legacyAgentIdByAgentId.has(resolvedExistingId) &&
                existingForLegacy === undefined
              ) {
                this.recordAgentLegacyId(resolvedExistingId, requestedLegacyAgentId);
              }
            }
            this.ensurePrincipalWorkerForAgent(resolvedExistingId, principal);
            const existingProto = await this.getMappedAgentOrThrow(resolvedExistingId, principal);
            if (shouldKickstart) {
              this.scheduleKickstartGreetingIfNeeded(resolvedExistingId, principal);
            }
            return {
              agent: existingProto,
              harness: GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL,
            };
          } else if (reverseMapped !== undefined && reverseMapped !== requestedAgentId) {
            throw new ConnectRpcError(
              `Agent ID "${requestedAgentId}" conflicts with existing legacyAgentId mapping`,
              ConnectCode.AlreadyExists,
            );
          }
        }

        if (requestedLegacyAgentId) {
          const existingByLegacy =
            this.agentIdByLegacyAgentId.get(requestedLegacyAgentId) ??
            (this.getBoundOwnerForAgent(requestedLegacyAgentId) !== undefined ||
            this.rawAgentExistsInHost(requestedLegacyAgentId)
              ? requestedLegacyAgentId
              : undefined);
          if (existingByLegacy !== undefined) {
            const legacyBoundOwner = this.getBoundOwnerForAgent(existingByLegacy);
            if (
              (legacyBoundOwner !== undefined && legacyBoundOwner !== callerUserId) ||
              !this.canUserAccessAgent(principal.userId, existingByLegacy)
            ) {
              throw ConnectRpcError.permissionDenied(
                `Agent "${existingByLegacy}" (legacyAgentId "${requestedLegacyAgentId}") is bound to another user`,
              );
            }
            if (this.rawAgentExistsInHost(existingByLegacy)) {
              this.ensurePrincipalWorkerForAgent(existingByLegacy, principal);
              if (!this.legacyAgentIdByAgentId.has(existingByLegacy)) {
                this.recordAgentLegacyId(existingByLegacy, requestedLegacyAgentId);
              }
              const existingProto = await this.getMappedAgentOrThrow(existingByLegacy, principal);
              if (shouldKickstart) {
                this.scheduleKickstartGreetingIfNeeded(existingByLegacy, principal);
              }
              return {
                agent: existingProto,
                harness: GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL,
              };
            }
          }
        }

        const targetAgentId = requestedAgentId ?? requestedLegacyAgentId ?? crypto.randomUUID();
        this.ensurePrincipalWorkerForAgent(undefined, principal);

        const requestedName = String(req?.name || "Assistant").trim() || "Assistant";
        const requestedPurpose =
          typeof req?.purpose === "string" && req.purpose.trim().length > 0
            ? req.purpose.trim()
            : undefined;
        const requestedOrigin =
          typeof req?.origin === "string" && req.origin.trim().length > 0
            ? req.origin.trim()
            : "user";
        const requestedLanguage =
          typeof req?.language === "string" && req.language.trim().length > 0
            ? req.language.trim()
            : undefined;

        const tm = this.deps.host.sandHost.transcript as any;
        const createAgentFn =
          typeof tm?.createBackgroundAgent === "function"
            ? tm.createBackgroundAgent.bind(tm)
            : this.deps.host.sandHost.transcript.createAgent.bind(this.deps.host.sandHost.transcript);

        const created = await createAgentFn(
          {
            id: targetAgentId,
            name: requestedName,
            description: String(req?.description ?? ""),
            title: String(req?.title ?? ""),
            ...(typeof req?.avatarShape === "string" && req.avatarShape.trim().length > 0
              ? { avatarShape: req.avatarShape.trim() }
              : {}),
            ...(typeof req?.avatarColor === "string" && req.avatarColor.trim().length > 0
              ? { avatarColor: req.avatarColor.trim() }
              : {}),
            purpose: requestedPurpose ?? "",
          },
          requestedOrigin,
          {
            agentId: targetAgentId,
            ...(requestedPurpose !== undefined ? { purpose: requestedPurpose } : {}),
            ...(requestedLanguage !== undefined ? { language: requestedLanguage } : {}),
            harness: "temporal",
            isIntroductionSuppressed: true,
            isKickstartRequested: false,
          },
        );
        const agentId = String(created.agent.id);
        this.ensurePrincipalWorkerForAgent(agentId, principal, { isCreate: true });
        if (requestedLegacyAgentId !== undefined) {
          this.recordAgentLegacyId(agentId, requestedLegacyAgentId);
        }
        let promotedMain = false;
        if (!this.getMainAgentIdForUser(principal.userId)) {
          this.setMainAgentIdForUser(principal.userId, agentId);
          this.saveState();
          promotedMain = true;
        }
        const protoAgent = await this.getMappedAgentOrThrow(agentId, principal);
        await this.deps.watchHub.publishRosterChanged({
          kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED,
          agentId,
          changedAtMs: Date.now(),
          agent: protoAgent,
          ownerUserId: principal.userId,
        });
        if (promotedMain) {
          await this.deps.watchHub.publishRosterChanged({
            kind: GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED,
            agentId,
            changedAtMs: Date.now(),
            ownerUserId: principal.userId,
          });
        }
        if (shouldKickstart) {
          this.scheduleKickstartGreetingIfNeeded(agentId, principal);
        }
        return {
          agent: protoAgent,
          harness: GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL,
        };
      });
    };

    registerUnary("aiserver.v1.GrokBotService", "CreateGrokBotTemporalAgent", handleCreateAgent);
    registerUnary("aiserver.v1.GrokBotService", "CreateGrokBotAgent", handleCreateAgent);

    registerUnary("aiserver.v1.GrokBotService", "UpdateGrokBotAgent", async (req, principal) => {
      const agentId = String(req?.id ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("UpdateGrokBotAgent requires id");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);
      const patch: Record<string, unknown> = {};
      if (typeof req?.name === "string" && req.name.length > 0) patch.name = req.name;
      if (typeof req?.description === "string") patch.description = req.description;
      if (typeof req?.title === "string" && req.title.length > 0) patch.title = req.title;
      if (typeof req?.avatarShape === "string" && req.avatarShape.length > 0) patch.avatarShape = req.avatarShape;
      if (typeof req?.avatarColor === "string" && req.avatarColor.length > 0) patch.avatarColor = req.avatarColor;

      await this.deps.host.sandHost.transcript.updateAgent(agentId, patch);
      const protoAgent = await this.getMappedAgentOrThrow(agentId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_UPDATED,
        agentId,
        changedAtMs: Date.now(),
        agent: protoAgent,
        ownerUserId: principal.userId,
      });
      return { agent: protoAgent };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentDraftingDisabled", async (req, principal) => {
      const agentId = String(req?.id ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("SetGrokBotAgentDraftingDisabled requires id");
      }
      if (!this.canUserAccessAgent(principal.userId, agentId) || !this.rawAgentExistsInHost(agentId)) {
        throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
      }
      this.state.agentDraftingDisabled ??= {};
      this.state.agentDraftingDisabled[agentId] = Boolean(req?.disabled);
      this.saveState();
      const protoAgent = await this.getMappedAgentOrThrow(agentId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_UPDATED,
        agentId,
        changedAtMs: Date.now(),
        agent: protoAgent,
        ownerUserId: principal.userId,
      });
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentAutoReview", async (req, principal) => {
      const agentId = String(req?.id ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("SetGrokBotAgentAutoReview requires id");
      }
      if (!this.canUserAccessAgent(principal.userId, agentId) || !this.rawAgentExistsInHost(agentId)) {
        throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
      }
      this.state.agentAutoReview ??= {};
      const nextAr: { approvalMode?: number; skillEdits?: number } = {};
      if (typeof req?.autoReview?.approvalMode === "number") {
        nextAr.approvalMode = req.autoReview.approvalMode;
      }
      if (typeof req?.autoReview?.skillEdits === "number") {
        nextAr.skillEdits = req.autoReview.skillEdits;
      }
      this.state.agentAutoReview[agentId] = nextAr;
      this.saveState();
      const protoAgent = await this.getMappedAgentOrThrow(agentId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_UPDATED,
        agentId,
        changedAtMs: Date.now(),
        agent: protoAgent,
        ownerUserId: principal.userId,
      });
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "DeleteGrokBotAgent", async (req, principal) => {
      const agentId = String(req?.id ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("DeleteGrokBotAgent requires id");
      }
      const owner = this.getBoundOwnerForAgent(agentId);
      if (owner !== undefined && owner !== String(principal.userId)) {
        throw ConnectRpcError.permissionDenied(`Agent "${agentId}" is bound to another user`);
      }
      if (
        owner === undefined &&
        String(principal.userId) !== String(this.deps.auth.getDefaultOwnerProfile().userId)
      ) {
        throw ConnectRpcError.permissionDenied(`Agent "${agentId}" is not owned by current user`);
      }
      await this.interruptAndEvictRunner(agentId, "delete_agent");
      this.activatedSandBoxAgents.delete(agentId);
      try {
        const foreverBoxApi = (this.deps.host.extensions as any)?.api?.("forever-box") as
          | Partial<OpenForeverBoxServiceApi>
          | undefined;
        if (typeof foreverBoxApi?.releaseAgent === "function") {
          await foreverBoxApi.releaseAgent(agentId);
        } else if (typeof foreverBoxApi?.routingSandBox?.releaseWindow === "function") {
          await foreverBoxApi.routingSandBox.releaseWindow(undefined as any, agentId);
        }
      } catch {
        // Non-fatal if sandbox worker is offline or disabled during agent deletion
      }
      this.approvalsDraftsController?.expirePendingForAgent(agentId);
      this.routinesController?.purgeAgent(agentId);
      this.ftsSearchController?.onDeleteAgent(agentId);
      this.deps.host.routingTurnExecutionProvider?.clearAgentRoute(agentId);
      await this.deps.host.sandHost.transcript.deleteAgents([agentId]);
      this.deps.ledgerDb.deleteAgentData(agentId);
      try {
        const byAgentRoot = path.resolve(this.deps.config.cursorScratchDir, "user-memory", "by-agent");
        const shardCandidates = new Set<string>([encodeURIComponent(agentId)]);
        if (
          agentId !== "." &&
          agentId !== ".." &&
          !agentId.includes("/") &&
          !agentId.includes("\\") &&
          !agentId.includes("\0") &&
          path.basename(agentId) === agentId
        ) {
          shardCandidates.add(agentId);
        }
        for (const seg of shardCandidates) {
          if (!seg || seg === "." || seg === "..") continue;
          const targetShardDir = path.resolve(byAgentRoot, seg);
          if (targetShardDir.startsWith(`${byAgentRoot}${path.sep}`) && targetShardDir !== byAgentRoot) {
            fs.rmSync(targetShardDir, { recursive: true, force: true });
          }
        }
      } catch {
        // Non-fatal user-memory shard cleanup guard
      }
      this.agentOwners.delete(agentId);
      this.state.agentOwners = Object.fromEntries(this.agentOwners.entries());
      this.removeAgentLegacyId(agentId);
      if (this.state.agentVoices) {
        delete this.state.agentVoices[agentId];
      }
      if (this.state.agentDraftingDisabled) {
        delete this.state.agentDraftingDisabled[agentId];
      }
      if (this.state.agentAutoReview) {
        delete this.state.agentAutoReview[agentId];
      }
      if (this.state.mainAgentId === agentId) {
        this.state.mainAgentId = "";
      }
      if (this.state.mainAgentIdByUser) {
        for (const [uid, mid] of Object.entries(this.state.mainAgentIdByUser)) {
          if (mid === agentId) {
            delete this.state.mainAgentIdByUser[uid];
          }
        }
      }
      this.state.pinnedAgentIds = this.state.pinnedAgentIds.filter((id) => id !== agentId);
      if (this.state.userSettingsByUser) {
        for (const perUser of Object.values(this.state.userSettingsByUser)) {
          if (Array.isArray(perUser?.pinnedAgentIds)) {
            perUser.pinnedAgentIds = perUser.pinnedAgentIds.filter((id) => id !== agentId);
          }
          if (Array.isArray(perUser?.xChatPinnedAgentIds)) {
            perUser.xChatPinnedAgentIds = perUser.xChatPinnedAgentIds.filter((id) => id !== agentId);
          }
        }
      }
      this.saveState();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_DELETED,
        agentId,
        changedAtMs: Date.now(),
        ownerUserId: principal.userId,
      });
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "CreateGrokBotRoom", async (req, principal) => {
      const name = String(req?.name || "Multi-Bot Room").trim() || "Multi-Bot Room";
      const rawRoomId =
        typeof req?.agentId === "string"
          ? req.agentId
          : typeof req?.agent_id === "string"
            ? req.agent_id
            : "";
      const requestedRoomId = rawRoomId.trim().length > 0 ? rawRoomId.trim() : undefined;
      if (requestedRoomId !== undefined && !isValidSandAgentId(requestedRoomId)) {
        throw ConnectRpcError.invalidArgument(`Invalid room agentId: "${requestedRoomId}"`);
      }

      return await this.withAgentCreateLock(requestedRoomId ? [requestedRoomId] : [], async () => {
        const callerUserId = String(principal.userId);
        if (requestedRoomId) {
          const boundOwner = this.getBoundOwnerForAgent(requestedRoomId);
          if (boundOwner !== undefined && boundOwner !== callerUserId) {
            throw ConnectRpcError.permissionDenied(
              `Room "${requestedRoomId}" is bound to another user`,
            );
          }
          const reverseMapped = this.agentIdByLegacyAgentId.get(requestedRoomId);
          if (reverseMapped !== undefined) {
            if (!this.canUserAccessAgent(principal.userId, reverseMapped)) {
              throw ConnectRpcError.permissionDenied(
                `Room "${requestedRoomId}" is bound to another user`,
              );
            }
            throw new ConnectRpcError(
              `Agent ID "${requestedRoomId}" is already used by a non-room agent`,
              ConnectCode.AlreadyExists,
            );
          }
          if (this.rawAgentExistsInHost(requestedRoomId)) {
            if (!this.canUserAccessAgent(principal.userId, requestedRoomId)) {
              throw ConnectRpcError.permissionDenied(
                `Room "${requestedRoomId}" is bound to another user`,
              );
            }
            this.ensurePrincipalWorkerForAgent(requestedRoomId, principal);
            const existingProto = await this.getMappedAgentOrThrow(requestedRoomId, principal);
            if (existingProto.kind !== GROK_BOT_AGENT_KIND_ROOM) {
              throw new ConnectRpcError(
                `Agent ID "${requestedRoomId}" is already used by a non-room agent`,
                ConnectCode.AlreadyExists,
              );
            }
            return { agent: existingProto };
          }
        }

        const memberIds = await this.groupRooms.validateAndAuthorizeRoomMemberIds(
          requestedRoomId,
          req?.memberAgentIds,
          principal,
        );
        this.ensurePrincipalWorkerForAgent(undefined, principal);

        const tm = this.deps.host.sandHost.transcript as any;
        const avatarShape =
          typeof req?.avatarShape === "string" && req.avatarShape.trim().length > 0
            ? req.avatarShape.trim()
            : undefined;
        const avatarColor =
          typeof req?.avatarColor === "string" && req.avatarColor.trim().length > 0
            ? req.avatarColor.trim()
            : undefined;

        let roomId: string;
        if (
          requestedRoomId !== undefined &&
          typeof tm?.groupChat?.resolveGroupMemberIds === "function" &&
          typeof tm?.groupChat?.sealGroup === "function"
        ) {
          const resolvedMembers = await tm.groupChat.resolveGroupMemberIds(memberIds);
          const createAgentFn =
            typeof tm?.createBackgroundAgent === "function"
              ? tm.createBackgroundAgent.bind(tm)
              : this.deps.host.sandHost.transcript.createAgent.bind(
                  this.deps.host.sandHost.transcript,
                );
          const created = await createAgentFn(
            {
              id: requestedRoomId,
              name,
              description: String(req?.description ?? ""),
              ...(avatarShape ? { avatarShape } : {}),
              ...(avatarColor ? { avatarColor } : {}),
            },
            "user",
            {
              agentId: requestedRoomId,
              namedBy: null,
              harness: "temporal",
              isIntroductionSuppressed: true,
              isKickstartRequested: false,
            },
          );
          roomId = String(created.agent.id);
          tm.groupChat.sealGroup(roomId, resolvedMembers);
          await tm.roster?.emitAgents?.();
        } else {
          const createdGroup = await tm.createGroup({
            ...(requestedRoomId ? { id: requestedRoomId } : {}),
            name,
            description: String(req?.description ?? ""),
            memberIds,
          });
          roomId = String(createdGroup.agent.id);
          const avatarPatch: Record<string, unknown> = {};
          if (avatarShape) avatarPatch.avatarShape = avatarShape;
          if (avatarColor) avatarPatch.avatarColor = avatarColor;
          if (Object.keys(avatarPatch).length > 0) {
            await this.deps.host.sandHost.transcript.updateAgent(roomId, avatarPatch);
          }
        }

        this.ensurePrincipalWorkerForAgent(roomId, principal, { isCreate: true });
        const protoRoom = await this.getMappedAgentOrThrow(roomId, principal);
        await this.deps.watchHub.publishRosterChanged({
          kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED,
          agentId: roomId,
          changedAtMs: Date.now(),
          agent: protoRoom,
          ownerUserId: principal.userId,
        });
        return { agent: protoRoom };
      });
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotRoomMembers", async (req, principal) => {
      const roomId = String(req?.agentId ?? "").trim();
      if (!roomId) {
        throw ConnectRpcError.invalidArgument("SetGrokBotRoomMembers requires agentId");
      }
      this.ensurePrincipalWorkerForAgent(roomId, principal);
      await this.groupRooms.setRoomMembers(roomId, req?.memberAgentIds, principal);
      const protoRoom = await this.getMappedAgentOrThrow(roomId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_ROOM_MEMBERS_CHANGED,
        agentId: roomId,
        changedAtMs: Date.now(),
        agent: protoRoom,
        ownerUserId: principal.userId,
      });
      return { agent: protoRoom };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentClientState", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("SetGrokBotAgentClientState requires agentId");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);
      const existing = this.deps.ledgerDb.getAgentClientState(agentId, principal.userId);
      const now = Date.now();
      const updated = await this.deps.watchHub.updateAgentClientState(
        {
          agentId,
          ...(req?.markRead ? { unreadCount: 0, lastViewedAtMs: now } : {}),
          ...(req?.markUnread ? { unreadCount: Math.max(1, (existing?.unreadCount ?? 0) + 1) } : {}),
          ...(typeof req?.notificationsEnabled === "boolean"
            ? { notificationsEnabled: req.notificationsEnabled }
            : {}),
          ...(typeof req?.notifyOnUpdatesEnabled === "boolean"
            ? { notifyOnUpdatesEnabled: req.notifyOnUpdatesEnabled }
            : {}),
          ...(typeof req?.hiddenFromSidebar === "boolean"
            ? { hiddenFromSidebar: req.hiddenFromSidebar }
            : {}),
          ...(typeof req?.notifyOnlyMe === "boolean" ? { notifyOnlyMe: req.notifyOnlyMe } : {}),
        },
        { userId: principal.userId },
      );
      return {
        state: makeMessageInstance("aiserver.v1.GrokBotAgentClientState", updated as unknown as Record<string, unknown>),
      };
    });

    // -------------------------------------------------------------------------
    // 5. GrokBotService — WatchGrokBotTranscripts & ListGrokBotTranscriptEntries
    // -------------------------------------------------------------------------
    registerStream(
      "aiserver.v1.GrokBotService",
      "WatchGrokBotTranscripts",
      async (req, writer, principal, ctx) => {
        const rawCursors = Array.isArray(req?.cursors) ? req.cursors : [];
        for (const cursor of rawCursors) {
          const cursorAgentId =
            typeof cursor?.agentId === "string" ? cursor.agentId.trim() : "";
          if (cursorAgentId.length > 0) {
            this.ensurePrincipalWorkerForAgent(cursorAgentId, principal);
          }
        }
        await this.deps.watchHub.handleWatchStream(req, writer, {
          ...ctx,
          userId: principal.userId,
        });
      },
    );

    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotTranscriptEntries", (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("ListGrokBotTranscriptEntries requires agentId");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);
      const sessionId = normalizeGrokBotSessionId(req?.sessionId);
      const result = this.deps.ledgerDb.listTranscriptEntries({
        agentId,
        sessionId,
        ...(typeof req?.generation === "number" && req.generation > 0 ? { generation: req.generation } : {}),
        ...(req?.beforeSeq !== undefined && BigInt(req.beforeSeq) > 0n ? { beforeSeq: BigInt(req.beforeSeq) } : {}),
        ...(req?.afterUpdatedSeq !== undefined && BigInt(req.afterUpdatedSeq) > 0n
          ? { afterUpdatedSeq: BigInt(req.afterUpdatedSeq) }
          : {}),
        ...(typeof req?.limit === "number" && req.limit > 0 ? { limit: req.limit } : {}),
      });

      return {
        entries: result.entries.map((e) => ({
          seq: e.seq,
          entryKind: e.entryKind,
          body: e.body,
          updatedSeq: e.updatedSeq,
          entryId: e.entryId,
          bodyOmitted: false,
          taskNumbers: e.taskNumbers,
        })),
        deletes: result.deletes.map((d) => ({
          seq: d.seq,
          updatedSeq: d.updatedSeq,
          ...(d.entryId ? { entryId: d.entryId } : {}),
        })),
        generation: result.generation,
        updatedSeqLocked: true,
        ...(result.nextBeforeSeq !== undefined ? { nextBeforeSeq: result.nextBeforeSeq } : {}),
        deltaReset: result.deltaReset,
        cloudAgentPeerIds: [],
        cloudAgentPeerIdsKnown: true,
      };
    });

    // -------------------------------------------------------------------------
    // 5B. GrokBotService — Turn Dispatch, Steering, Interrupt, StartFresh & RollBack (M2-T2)
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "SendGrokBotUserMessage", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("SendGrokBotUserMessage requires agentId");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);
      const messageId = String(req?.messageId ?? "").trim() || crypto.randomUUID();
      const rawText = typeof req?.text === "string" ? req.text : "";
      const trimmedText = rawText.trim();
      const attachmentPaths = Array.isArray(req?.attachmentPaths)
        ? req.attachmentPaths.filter((p: unknown): p is string => typeof p === "string" && p.length > 0)
        : [];
      const attachmentNames = Array.isArray(req?.attachmentNames)
        ? req.attachmentNames.map((n: unknown) => (typeof n === "string" ? n : ""))
        : [];

      if (trimmedText.length === 0 && attachmentPaths.length === 0) {
        throw ConnectRpcError.invalidArgument("SendGrokBotUserMessage requires non-empty text or attachmentPaths");
      }

      const rawSessionId = typeof req?.sessionId === "string" ? req.sessionId : "";
      const canonicalSessionId = normalizeGrokBotSessionId(rawSessionId);
      this.lastSessionAliasByAgent.set(agentId, canonicalSessionId);

      // 1. Idempotency check on `(agentId, messageId)`
      const acceptanceKey = sendAcceptanceKey(agentId, messageId);
      const existingAccepted = this.lookupAcceptedSend(agentId, messageId, rawSessionId);
      if (existingAccepted) {
        return {
          dispatched: true,
          mode: GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE,
          delivery: GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE,
        };
      }

      const pendingInFlight = this.inFlightAcceptances.get(acceptanceKey);
      if (pendingInFlight) {
        await pendingInFlight;
        return {
          dispatched: true,
          mode: GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE,
          delivery: GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE,
        };
      }

      const tm = this.deps.host.sandHost.transcript as any;
      if (!tm?.sessionStore?.agentExists?.(agentId)) {
        throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
      }

      const dispatchAcceptPromise = (async (): Promise<PersistedSendAcceptanceRecord> => {
        const richText = typeof req?.richText === "string" && req.richText.length > 0 ? req.richText : undefined;
        const replyToId = typeof req?.replyToId === "string" && req.replyToId.length > 0 ? req.replyToId : undefined;
        const composedAtMs =
          req?.composedAtMs !== undefined && BigInt(req.composedAtMs) > 0n
            ? Number(BigInt(req.composedAtMs))
            : undefined;
        const enterEpochMs =
          req?.enterEpochMs !== undefined && BigInt(req.enterEpochMs) > 0n
            ? Number(BigInt(req.enterEpochMs))
            : undefined;

        // 2A. Multi-Bot Room Human Preemption: immediately preempt in-flight Bot chains on new human send
        const isRoomTarget = this.groupRooms.isRoomAgentId(agentId);
        if (isRoomTarget && this.groupRooms.hasActiveRoomRun(agentId)) {
          this.groupRooms.preemptActiveRoomTurn(agentId, "human_preemption");
        }

        // 2B. Check if an active 1v1 turn is already running for `agentId` -> route to `runner.steer(...)`!
        let activeTracker = this.activeTurnsByAgent.get(agentId);
        const isRunningInLifecycle = Boolean(tm.runLifecycle?.runningAgentIds?.()?.has?.(agentId));
        if (!isRoomTarget && (activeTracker || isRunningInLifecycle) && attachmentPaths.length === 0) {
          let steerOutcome:
            | boolean
            | { kind?: string; deliveredAtStepBoundary?: Promise<boolean> }
            | undefined;
          const deadline = Date.now() + 60;
          while (Date.now() <= deadline) {
            const liveRunner = tm.runnerRegistry?.runners?.get?.(agentId);
            if (liveRunner && typeof liveRunner.steer === "function") {
              steerOutcome = liveRunner.steer(trimmedText, { messageId });
              if (
                steerOutcome === true ||
                (typeof steerOutcome === "object" && steerOutcome?.kind === "steered")
              ) {
                break;
              }
              if (
                steerOutcome === false &&
                typeof liveRunner.isSteeringSupported === "function" &&
                liveRunner.isSteeringSupported() === false
              ) {
                break;
              }
            }
            activeTracker = this.activeTurnsByAgent.get(agentId);
            if (!activeTracker && !tm.runLifecycle?.runningAgentIds?.()?.has?.(agentId)) {
              break;
            }
            await sleepMs(3);
          }

          const wasSteered =
            steerOutcome === true ||
            (typeof steerOutcome === "object" && steerOutcome?.kind === "steered");

          if (wasSteered) {
            const resetEpochAtSteer = this.resetEpochByAgent.get(agentId) ?? 0;
            if (activeTracker) {
              activeTracker.clientNonces.push(messageId);
            }
            const steeredRecord = await this.appendSteeredUserEcho({
              agentId,
              sessionId: rawSessionId,
              messageId,
              text: trimmedText,
              ...(richText ? { richText } : {}),
              ...(replyToId ? { replyToId } : {}),
              ...(composedAtMs !== undefined ? { composedAtMs } : {}),
            });

            // Path A (`SandSteerInbox`) settles `deliveredAtStepBoundary = false` if the turn exited
            // its final step before draining `steerInbox`; Path B (`AcpSandRunner`) drains steers in-turn
            // via CLI lifecycle hooks + post-Stop continuation guard inside `AcpSandRunner.run`.
            if (
              typeof steerOutcome === "object" &&
              steerOutcome !== null &&
              steerOutcome.deliveredAtStepBoundary !== undefined
            ) {
              void Promise.resolve(steerOutcome.deliveredAtStepBoundary)
                .then((delivered) => {
                  if (
                    !delivered &&
                    !activeTracker?.interruptRequested &&
                    (this.resetEpochByAgent.get(agentId) ?? 0) === resetEpochAtSteer
                  ) {
                    void tm
                      .sendPrompt(trimmedText, {
                        agentId,
                        appendUserMessage: false,
                        awaitTurn: false,
                      })
                      .catch(() => {});
                  }
                })
                .catch(() => {});
            }

            return steeredRecord;
          }
        }

        // 3. Idle agent (or group room) -> strictly authorize every `attachmentPaths` item (`P0-SEC-1` & `P2-SEC-1`),
        //    stage cross-host attachments (if remote worker active), and dispatch non-blocking turn
        let effectiveAttachmentPaths = [...attachmentPaths];
        let effectiveAttachmentNames = [...attachmentNames];

        if (attachmentPaths.length > 0) {
          const callerUserId = String(principal.userId);
          const hostAgentDir = path.resolve(this.resolveHostAgentDir(agentId));
          const allowedAgentLocalRoots = [
            path.resolve(hostAgentDir, "attachments"),
            path.resolve(hostAgentDir, "assets"),
          ];
          const remoteStageActive = Boolean(
            this.fileBridge && (await this.fileBridge.fileBox.isAvailable(agentId)),
          );
          const stagingAgentPrefix =
            remoteStageActive && this.fileBridge
              ? `${this.fileBridge.stagingRootDir.replace(/\/+$/, "")}/${agentId}/`
              : "";
          const sourcesToStage: Array<{ index: number; source: StageUserAttachmentSource }> = [];

          const verifyLocalBlobFile = async (rawBlobKey: string): Promise<string> => {
            const validKey = assertValidBlobKey(rawBlobKey);
            const resolvedBlobsRoot = path.resolve(this.blobsDir);
            const candidateBlob = path.resolve(resolvedBlobsRoot, validKey);
            if (!candidateBlob.startsWith(`${resolvedBlobsRoot}${path.sep}`)) {
              throw ConnectRpcError.permissionDenied(`Blob key "${rawBlobKey}" escaped blobsDir`);
            }
            if (!fs.existsSync(candidateBlob)) {
              throw ConnectRpcError.notFound(`Uploaded blob "${validKey}" not found`);
            }
            const realBlobsRoot = await fs.promises.realpath(resolvedBlobsRoot);
            const realBlobPath = await fs.promises.realpath(candidateBlob);
            if (!realBlobPath.startsWith(`${realBlobsRoot}${path.sep}`)) {
              throw ConnectRpcError.permissionDenied(`Blob "${validKey}" symlink escape rejected`);
            }
            return realBlobPath;
          };

          for (let i = 0; i < attachmentPaths.length; i++) {
            const rawAttPath = attachmentPaths[i]!;
            if (
              remoteStageActive &&
              stagingAgentPrefix.length > 0 &&
              rawAttPath.startsWith(stagingAgentPrefix) &&
              !rawAttPath.includes("..") &&
              !rawAttPath.includes("\\") &&
              !/[\u0000-\u001f\u007f]/.test(rawAttPath)
            ) {
              continue;
            }

            const explicitName = attachmentNames[i]?.trim();
            const fallbackName = explicitName && explicitName.length > 0 ? explicitName : rawAttPath;
            const completed = this.completedAttachmentUploads.get(rawAttPath);

            // ① Completed upload token/alias belonging strictly to `principal.userId`
            if (completed) {
              if (completed.ownerUserId !== callerUserId) {
                throw ConnectRpcError.permissionDenied(
                  "Attachment upload record belongs to another tenant",
                );
              }
              const realBlobPath = await verifyLocalBlobFile(completed.blobKey);
              if (remoteStageActive) {
                sourcesToStage.push({
                  index: i,
                  source: {
                    fileName: explicitName || completed.fileName,
                    blobKey: completed.blobKey,
                  },
                });
              } else {
                effectiveAttachmentPaths[i] = realBlobPath;
                effectiveAttachmentNames[i] = explicitName || completed.fileName;
              }
              continue;
            }

            // ② `/blobs/<key>` alias or same-origin `/blobs/<key>` URL accessible by `principal.userId`
            const isBlobPathOrUrl =
              rawAttPath.startsWith("/blobs/") ||
              ((rawAttPath.startsWith("http://") || rawAttPath.startsWith("https://")) &&
                rawAttPath.includes("/blobs/"));
            if (isBlobPathOrUrl) {
              const extractedKey = assertValidBlobKey(extractBlobKeyFromUrl(rawAttPath));
              const presignedGet = verifyPresignedBlobQuery({
                reqUrl: rawAttPath,
                jwtSecret: this.deps.config.jwtSecret,
                rawKey: extractedKey,
                effectiveMethod: "GET",
              });
              const presignedPut = !presignedGet.valid
                ? verifyPresignedBlobQuery({
                    reqUrl: rawAttPath,
                    jwtSecret: this.deps.config.jwtSecret,
                    rawKey: extractedKey,
                    effectiveMethod: "PUT",
                  })
                : { valid: false as const };
              const activePresigned = presignedGet.valid ? presignedGet : presignedPut;

              if (activePresigned.valid) {
                if (
                  activePresigned.signedOwnerUserId &&
                  activePresigned.signedOwnerUserId !== callerUserId
                ) {
                  throw ConnectRpcError.permissionDenied(
                    `Presigned blob "${extractedKey}" belongs to another tenant`,
                  );
                }
              } else {
                const aliasCompleted = this.completedAttachmentUploads.get(`/blobs/${extractedKey}`);
                if (aliasCompleted && aliasCompleted.ownerUserId !== callerUserId) {
                  throw ConnectRpcError.permissionDenied(
                    `Blob "${extractedKey}" belongs to another tenant`,
                  );
                }
                if (!this.blobOwnership.isOwnedBy(extractedKey, callerUserId)) {
                  throw ConnectRpcError.permissionDenied(
                    `Blob "${extractedKey}" is not owned by current user`,
                  );
                }
              }

              const realBlobPath = await verifyLocalBlobFile(extractedKey);
              if (remoteStageActive) {
                sourcesToStage.push({
                  index: i,
                  source: {
                    fileName: fallbackName,
                    blobKey: extractedKey,
                  },
                });
              } else {
                effectiveAttachmentPaths[i] = realBlobPath;
                effectiveAttachmentNames[i] =
                  explicitName || sanitizeAttachmentBasename(extractedKey);
              }
              continue;
            }

            // ③ Strictly confined Host-A `${agentDir}/(attachments|assets)` file for THIS `agentId` (`realpath`-verified)
            const normLocal = normalizeAttachmentReadPath(rawAttPath);
            const parsedRef = parseExplicitAgentMediaReference(
              normLocal,
              this.deps.config.cursorScratchDir,
            );
            if (!parsedRef) {
              throw ConnectRpcError.permissionDenied(
                `Untrusted attachment path rejected: "${rawAttPath}"`,
              );
            }
            if (parsedRef.agentId !== agentId) {
              throw ConnectRpcError.permissionDenied(
                `Cross-agent attachment path rejected for agent "${agentId}"`,
              );
            }
            if (
              !parsedRef.subDir ||
              !ALLOWED_AGENT_MEDIA_SUBDIRS.has(parsedRef.subDir) ||
              parsedRef.relSegments.length === 0
            ) {
              throw ConnectRpcError.permissionDenied(
                `Attachment path must reside inside agent attachments/ or assets/: "${rawAttPath}"`,
              );
            }

            const candidateLocal = resolveHostPathForAttachmentRead(
              normLocal,
              this.deps.config.cursorScratchDir,
              (id) => this.resolveHostAgentDir(id),
            );
            const verifiedLocal = await verifyRealpathStrictlyUnderRoots(
              candidateLocal,
              allowedAgentLocalRoots,
            );
            if (verifiedLocal.status === "not-found") {
              throw ConnectRpcError.notFound(`Attachment file not found: "${rawAttPath}"`);
            }

            if (remoteStageActive) {
              sourcesToStage.push({
                index: i,
                source: {
                  fileName: fallbackName,
                  localPath: verifiedLocal.realPath,
                },
              });
            } else {
              effectiveAttachmentPaths[i] = verifiedLocal.realPath;
              effectiveAttachmentNames[i] =
                explicitName || path.basename(verifiedLocal.realPath);
            }
          }

          if (remoteStageActive && this.fileBridge && sourcesToStage.length > 0) {
            const stagedBatch = await this.fileBridge.stageUserAttachments(
              {},
              {
                agentId,
                messageId,
                attachments: sourcesToStage.map((s) => s.source),
              },
            );
            effectiveAttachmentNames = attachmentPaths.map(
              (p: string, idx: number) => attachmentNames[idx] || path.posix.basename(p),
            );
            for (let j = 0; j < sourcesToStage.length; j++) {
              const slotIdx = sourcesToStage[j]!.index;
              const stagedItem = stagedBatch[j]!;
              effectiveAttachmentPaths[slotIdx] = stagedItem.remotePath;
              effectiveAttachmentNames[slotIdx] = stagedItem.safeBasename;
            }
          }
        }

        const acceptedBeforeMs = Date.now();
        await tm.sendPrompt(rawText, {
          agentId,
          clientNonce: messageId,
          awaitTurn: false,
          ...(richText ? { richText } : {}),
          ...(replyToId ? { replyToId } : {}),
          ...(req?.isFork === true ? { isFork: true } : {}),
          ...(effectiveAttachmentPaths.length > 0 ? { attachmentPaths: effectiveAttachmentPaths } : {}),
          ...(effectiveAttachmentNames.length > 0 ? { attachmentNames: effectiveAttachmentNames } : {}),
          ...(typeof req?.traceparent === "string" && req.traceparent.length > 0
            ? { traceparent: req.traceparent }
            : {}),
          ...(enterEpochMs !== undefined ? { enterEpochMs } : {}),
          ...(composedAtMs !== undefined ? { composedAtMs } : {}),
          ...(typeof req?.mcpConfigJson === "string" && req.mcpConfigJson.length > 0
            ? { mcpConfigJson: req.mcpConfigJson }
            : {}),
          ...(typeof req?.machineId === "string" && req.machineId.length > 0 ? { machineId: req.machineId } : {}),
        });

        await this.flushAgentPublisherDrained(agentId);

        const lookedUp = this.lookupAcceptedSend(agentId, messageId, rawSessionId);
        const record: PersistedSendAcceptanceRecord = lookedUp ?? {
          agentId,
          sessionId: canonicalSessionId,
          messageId,
          echoEntryId: "",
          acceptedAtMs: acceptedBeforeMs,
          status: "accepted",
        };
        this.recordAcceptedSend(record);
        return record;
      })();

      this.inFlightAcceptances.set(acceptanceKey, dispatchAcceptPromise);
      try {
        await dispatchAcceptPromise;
      } finally {
        this.inFlightAcceptances.delete(acceptanceKey);
      }

      return {
        dispatched: true,
        mode: GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE,
        delivery: GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotSendStatus", (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      const messageId = String(req?.messageId ?? "").trim();
      if (!agentId || !messageId) {
        throw ConnectRpcError.invalidArgument("GetGrokBotSendStatus requires agentId and messageId");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);

      const found = this.lookupAcceptedSend(agentId, messageId, req?.sessionId);
      if (!found) {
        const tm = this.deps.host.sandHost.transcript as any;
        const rawLookup = tm?.promptAcceptanceStatus?.({
          accountSlot: HOST_ACCOUNT_SLOT,
          clientNonce: messageId,
        });
        if (rawLookup?.outcome === "unknown-durability") {
          return {
            status: GROK_BOT_SEND_STATUS_UNKNOWN_DURABILITY,
          };
        }
        return {
          status: GROK_BOT_SEND_STATUS_NOT_FOUND,
        };
      }

      const statusEnum =
        found.status === "rejected"
          ? GROK_BOT_SEND_STATUS_REJECTED
          : found.status === "pending"
            ? GROK_BOT_SEND_STATUS_PENDING
            : GROK_BOT_SEND_STATUS_ACCEPTED;

      return {
        status: statusEnum,
        ...(found.echoEntryId ? { echoEntryId: found.echoEntryId } : {}),
        ...(found.rejectionCode ? { rejectionCode: found.rejectionCode } : {}),
        acceptedAtMs: BigInt(found.acceptedAtMs),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "InterruptGrokBotAgentRun", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("InterruptGrokBotAgentRun requires agentId");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);
      const reason = typeof req?.reason === "string" && req.reason.trim().length > 0
        ? req.reason.trim()
        : "user_interrupt";
      const canonicalSessionId = normalizeGrokBotSessionId(req?.sessionId);

      const roomPreempt = this.groupRooms.isRoomAgentId(agentId)
        ? this.groupRooms.preemptActiveRoomTurn(agentId, reason)
        : { hadActiveRun: false };

      this.approvalsDraftsController?.expirePendingForAgent(agentId, {
        sessionId: canonicalSessionId,
      });

      const trackerBefore = this.activeTurnsByAgent.get(agentId);
      if (trackerBefore) {
        trackerBefore.interruptRequested = true;
      }

      const tm = this.deps.host.sandHost.transcript as any;
      const hadViaTm = Boolean(tm.interruptAgentRun?.(agentId));
      const hadViaRegistry = Boolean(tm.runnerRegistry?.interruptRun?.(agentId, reason, "user_interrupt"));
      const liveStateBefore = this.deps.watchHub.getAgentLiveState(agentId);
      const hadActiveRun =
        roomPreempt.hadActiveRun ||
        hadViaTm ||
        hadViaRegistry ||
        Boolean(trackerBefore) ||
        Boolean(liveStateBefore?.isRunning);

      if (hadActiveRun && typeof tm.runLifecycle?.drainExclusiveRuns === "function") {
        await Promise.race([
          Promise.resolve(tm.runLifecycle.drainExclusiveRuns(agentId)).catch(() => {}),
          sleepMs(500),
        ]);
      }
      if (trackerBefore) {
        await Promise.race([trackerBefore.donePromise, sleepMs(1500)]);
      }
      if (roomPreempt.donePromise) {
        await Promise.race([roomPreempt.donePromise, sleepMs(1500)]);
      }

      // Guarantee `isRunning: false` settlement even if the run was external or exited prior to runTurn wrapper
      if (this.deps.watchHub.getAgentLiveState(agentId)?.isRunning) {
        await this.deps.watchHub.settleTurn(
          agentId,
          {
            turnId: trackerBefore?.turnId ?? `turn_interrupted_${Date.now()}`,
            outcome: "cancelled",
            settledAtMs: Date.now(),
            clientNonce: trackerBefore?.clientNonce ?? "",
          },
          { sessionId: canonicalSessionId },
        );
      }

      return {
        hadActiveRun,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "StartFreshGrokBotConversation", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("StartFreshGrokBotConversation requires agentId");
      }
      const rawSessionId = typeof req?.sessionId === "string" ? req.sessionId : undefined;
      const canonicalSessionId = normalizeGrokBotSessionId(rawSessionId);

      const tm = this.deps.host.sandHost.transcript as any;
      if (!tm?.sessionStore?.agentExists?.(agentId)) {
        throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);

      this.bumpAgentResetEpoch(agentId);

      // ① & ② Interrupt active run and reset/evict cached `RunnerRegistry` runner
      await this.interruptAndEvictRunner(agentId, "start_fresh");
      tm.sendPipeline?.turnEpochs?.delete?.(agentId);
      tm.sendPipeline?.latestRecoverySends?.delete?.(agentId);
      tm.sendPipeline?.recoveryBreakEpochs?.delete?.(agentId);

      // ③ Clear `SandAgentDb` (`store.db`), `AgentStore` checkpoint structure, and `conversation-blobs.db`
      const lease = await tm.sessions.leaseBackgroundSession(agentId);
      try {
        const session = lease.session;
        session.db.clearConversation();
        if (tm.sessions.inMemoryTranscriptAgentId === agentId) {
          tm.sessions.setActiveTranscript?.(agentId, []);
        }
        const ctx = tm.sessionStore.ctx;
        await session.agentStore?.resetFromDb?.(ctx);

        const freshLiveSessions = new Set<any>();
        if (tm.sessions?.activeSession?.id === agentId) {
          freshLiveSessions.add(tm.sessions.activeSession);
        }
        const freshMappedLive = tm.sessions?.liveSessions?.get?.(agentId);
        if (freshMappedLive) {
          freshLiveSessions.add(freshMappedLive);
        }
        for (const liveSession of freshLiveSessions) {
          if (liveSession && liveSession !== session) {
            await liveSession.agentStore?.resetFromDb?.(ctx);
          }
        }

        const agentDir: string =
          typeof tm.sessionStore.getAgentDir === "function"
            ? tm.sessionStore.getAgentDir(agentId)
            : path.dirname(String(session.dbPath));
        const blobDbPath = path.join(agentDir, CONVERSATION_BLOBS_FILENAME);
        const dbPath = path.join(agentDir, STORE_DB_FILENAME);
        const workerPool =
          tm.sessionStore.maintenanceHost?.()?.requireWorkerPool?.() ??
          tm.sessionStore.materialization?.workerPool;
        if (workerPool && typeof workerPool.clearBlobs === "function") {
          await workerPool.clearBlobs(agentId, blobDbPath, dbPath);
        }
      } finally {
        lease?.[Symbol.dispose]?.();
      }

      // ④ Increment `(agentId, canonicalSessionId)` `generation` in `ServerTranscriptLedgerDb`
      //    (which emits `WatchFrame.cleared` via `watchHub.bindLedger`) and sync publisher generation
      const fresh = this.deps.ledgerDb.startFreshGeneration(agentId, rawSessionId);
      this.approvalsDraftsController?.expirePendingForAgent(agentId, {
        sessionId: canonicalSessionId,
      });
      this.ftsSearchController?.onStartFresh({
        agentId,
        sessionId: rawSessionId,
        newGeneration: fresh.newGeneration,
      });
      if (canonicalSessionId === "") {
        await this.syncPublisherLedgerState(agentId, {
          generation: fresh.newGeneration,
          publishedThroughSeq: 0,
        });
        this.syncAgentPreviewClientState(agentId, principal?.userId);
      }

      if (this.deps.watchHub.getAgentLiveState(agentId)?.isRunning) {
        await this.deps.watchHub.settleTurn(
          agentId,
          {
            turnId: `turn_fresh_${Date.now()}`,
            outcome: "cancelled",
            settledAtMs: Date.now(),
            clientNonce: "",
          },
          { sessionId: canonicalSessionId },
        );
      }

      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "RollBackGrokBotConversation", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("RollBackGrokBotConversation requires agentId");
      }
      const rawSessionId = typeof req?.sessionId === "string" ? req.sessionId : undefined;
      const canonicalSessionId = normalizeGrokBotSessionId(rawSessionId);

      const tm = this.deps.host.sandHost.transcript as any;
      if (!tm?.sessionStore?.agentExists?.(agentId)) {
        throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal);

      this.bumpAgentResetEpoch(agentId);

      // ① Interrupt active run and evict cached `runner` from `RunnerRegistry`
      await this.interruptAndEvictRunner(agentId, "rollback_conversation");
      await this.flushAgentPublisherDrained(agentId);

      // ② Locate latest user message (`kind === "message" && role === "user"`), delete it and trailing entries
      //    in `SandAgentDb`, and rewind `store.db` + `conversation-blobs.db` checkpoint root
      const deletedSandDbEntryIds: string[] = [];
      let remainingMaxSeq = 0;
      let remainingAnchorSeq: number | undefined;
      let remainingAnchorId: string | undefined;
      let didMutateSandDb = false;
      const lease = await tm.sessions.leaseBackgroundSession(agentId);
      try {
        const session = lease.session;
        const allEntries: any[] = session.db.getTranscriptEntries();
        let lastUserIdx = -1;
        for (let i = allEntries.length - 1; i >= 0; i--) {
          const entry = allEntries[i];
          if (entry?.kind === "message" && entry?.role === "user") {
            lastUserIdx = i;
            break;
          }
        }

        if (lastUserIdx >= 0) {
          didMutateSandDb = true;
          const rolledBackUserEntry = allEntries[lastUserIdx];
          const remainingEntries = allEntries.slice(0, lastUserIdx);
          const remainingUserEntries = remainingEntries.filter(
            (e) => e?.kind === "message" && e?.role === "user",
          );
          const entriesToDelete = allEntries.slice(lastUserIdx);

          for (const entry of entriesToDelete) {
            if (entry && typeof entry.id === "string") {
              deletedSandDbEntryIds.push(entry.id);
              session.db.deleteTranscriptEntry(entry.id);
            }
          }

          if (tm.sessions.inMemoryTranscriptAgentId === agentId) {
            tm.sessions.setActiveTranscript?.(agentId, session.db.getTranscriptEntries());
          }

          const ctx = tm.sessionStore.ctx;
          const agentDir: string =
            typeof tm.sessionStore.getAgentDir === "function"
              ? tm.sessionStore.getAgentDir(agentId)
              : path.dirname(String(session.dbPath));
          const blobDbPath = path.join(agentDir, CONVERSATION_BLOBS_FILENAME);
          const dbPath = path.join(agentDir, STORE_DB_FILENAME);
          const workerPool =
            tm.sessionStore.maintenanceHost?.()?.requireWorkerPool?.() ??
            tm.sessionStore.materialization?.workerPool;

          // Clear cached prompt prefix snapshots so next turn rebuilds strictly from rewound conversation state
          try {
            session.db.deleteKv?.("prompt_prefix_snapshot");
            session.db.deleteKv?.("prompt_section_snapshots");
          } catch {}

          if (remainingUserEntries.length === 0) {
            session.db.set("latestRootBlobId", new Uint8Array());
            await session.agentStore?.resetFromDb?.(ctx);
            await session.agentStore?.getBlobStore?.()?.flush?.(ctx);
            if (workerPool && typeof workerPool.clearBlobs === "function") {
              await workerPool.clearBlobs(agentId, blobDbPath, dbPath);
            }
          } else if (session.agentStore) {
            await session.agentStore.resetFromDb?.(ctx);
            const blobStore = session.agentStore.getBlobStore?.();
            const rawStructure = session.agentStore.getConversationStateStructure?.();
            const structure = typeof rawStructure?.clone === "function" ? rawStructure.clone() : undefined;
            if (structure) {
              const targetEntryId = typeof rolledBackUserEntry?.id === "string" ? rolledBackUserEntry.id : "";
              const targetText =
                typeof rolledBackUserEntry?.content === "string" ? rolledBackUserEntry.content.trim() : "";
              let mutated = false;

              if (Array.isArray(structure.turns) && structure.turns.length > 0) {
                let cutIdx = -1;
                // Match exact rolled-back user turn by `messageId` or user prompt text from the tail
                for (let i = structure.turns.length - 1; i >= 0; i--) {
                  try {
                    const singleProbe = structure.clone();
                    singleProbe.turns = [structure.turns[i]];
                    const deserialized = await session.agentStore.deserializeConversationStateStructure(
                      ctx,
                      singleProbe,
                    );
                    const ct = deserialized?.turns?.[0];
                    if (ct?.turn?.case === "agentConversationTurn") {
                      const um = ct.turn.value?.userMessage;
                      const umId = typeof um?.messageId === "string" ? um.messageId : "";
                      const umText = typeof um?.text === "string" ? um.text.trim() : "";
                      if (
                        (targetEntryId && umId === targetEntryId) ||
                        (targetText.length > 0 && umText === targetText)
                      ) {
                        cutIdx = i;
                        break;
                      }
                    }
                  } catch {
                    // Fallback to user-turn count below
                  }
                }

                if (cutIdx < 0) {
                  cutIdx = Math.min(remainingUserEntries.length, structure.turns.length - 1);
                }

                structure.turns = structure.turns.slice(0, cutIdx);
                if (Array.isArray(structure.turnTimings) && structure.turnTimings.length > cutIdx) {
                  structure.turnTimings = structure.turnTimings.slice(0, cutIdx);
                }
                mutated = true;
              }

              // Rewind `rootPromptMessagesJson` (which `ConversationStateHandle.fromStructure` hydrates into LLM prompt state)
              if (
                blobStore &&
                typeof blobStore.getBlob === "function" &&
                Array.isArray(structure.rootPromptMessagesJson) &&
                structure.rootPromptMessagesJson.length > 0
              ) {
                let msgCutIdx = -1;
                let lastUserMsgIdx = -1;
                for (let k = structure.rootPromptMessagesJson.length - 1; k >= 0; k--) {
                  try {
                    const msgBytes = await blobStore.getBlob(ctx, structure.rootPromptMessagesJson[k]);
                    if (!msgBytes) continue;
                    const msgJsonText = Buffer.from(msgBytes).toString("utf8");
                    const parsedMsg = JSON.parse(msgJsonText) as { role?: string; content?: unknown };
                    if (parsedMsg?.role === "user") {
                      if (lastUserMsgIdx < 0) {
                        lastUserMsgIdx = k;
                      }
                      if (
                        (targetEntryId && msgJsonText.includes(`[${targetEntryId}]`)) ||
                        (targetText.length > 0 && msgJsonText.includes(targetText))
                      ) {
                        msgCutIdx = k;
                        break;
                      }
                    }
                  } catch {
                    // Continue scanning remaining root prompt message blobs
                  }
                }

                if (msgCutIdx < 0 && lastUserMsgIdx >= 0) {
                  msgCutIdx = lastUserMsgIdx;
                }
                if (msgCutIdx >= 0) {
                  structure.rootPromptMessagesJson = structure.rootPromptMessagesJson.slice(0, msgCutIdx);
                  if (
                    typeof structure.messageCountAtLastCompaction === "number" &&
                    structure.messageCountAtLastCompaction > structure.rootPromptMessagesJson.length
                  ) {
                    structure.messageCountAtLastCompaction = undefined;
                  }
                  mutated = true;
                }
              }

              if (Array.isArray(structure.pendingToolCalls) && structure.pendingToolCalls.length > 0) {
                structure.pendingToolCalls = [];
                mutated = true;
              }
              if (targetEntryId && Array.isArray(structure.recentUserMessageIds)) {
                structure.recentUserMessageIds = structure.recentUserMessageIds.filter(
                  (id: unknown) => id !== targetEntryId,
                );
              }

              if (mutated) {
                await session.agentStore.handleCheckpoint(ctx, structure);
                await blobStore?.flush?.(ctx);

                const liveRoot = session.db.get("latestRootBlobId") as Uint8Array | undefined;
                if (
                  liveRoot &&
                  liveRoot.length > 0 &&
                  workerPool &&
                  typeof workerPool.clearStaleCheckpointRoots === "function"
                ) {
                  await workerPool
                    .clearStaleCheckpointRoots(
                      agentId,
                      blobDbPath,
                      Buffer.from(liveRoot).toString("hex"),
                      dbPath,
                    )
                    .catch(() => {});
                }
              }
            }
          }

          const liveSessionsToSync = new Set<any>();
          if (tm.sessions?.activeSession?.id === agentId) {
            liveSessionsToSync.add(tm.sessions.activeSession);
          }
          const mappedLive = tm.sessions?.liveSessions?.get?.(agentId);
          if (mappedLive) {
            liveSessionsToSync.add(mappedLive);
          }
          for (const liveSession of liveSessionsToSync) {
            if (liveSession && liveSession !== session) {
              await liveSession.agentStore?.resetFromDb?.(ctx);
            }
          }

          // Compute exact remaining SQLite `seq` anchor & watermark from `store.db` so `TranscriptEntryPublisher`
          // neither emits duplicate deletes nor triggers a false anchor-mismatch generation bump
          if (canonicalSessionId === "") {
            try {
              const rawInnerDb = (session.db as any)?.db;
              let seqRows: Array<{ seq?: number; id?: string }> | undefined;
              if (rawInnerDb && typeof rawInnerDb.prepare === "function") {
                seqRows = rawInnerDb
                  .prepare("SELECT seq, id FROM transcript_entries ORDER BY seq ASC")
                  .all() as Array<{ seq?: number; id?: string }>;
              } else if (typeof session.dbPath === "string" && fs.existsSync(session.dbPath)) {
                const roDb = new DatabaseSync(session.dbPath, { readOnly: true });
                try {
                  seqRows = roDb
                    .prepare("SELECT seq, id FROM transcript_entries ORDER BY seq ASC")
                    .all() as Array<{ seq?: number; id?: string }>;
                } finally {
                  roDb.close();
                }
              }
              if (seqRows && seqRows.length > 0) {
                const firstRow = seqRows[0]!;
                const lastRow = seqRows[seqRows.length - 1]!;
                if (typeof firstRow.seq === "number" && typeof firstRow.id === "string") {
                  remainingAnchorSeq = firstRow.seq;
                  remainingAnchorId = firstRow.id;
                }
                if (typeof lastRow.seq === "number") {
                  remainingMaxSeq = lastRow.seq;
                }
              }
            } catch {}

            await this.syncPublisherLedgerState(agentId, {
              generation: this.deps.ledgerDb.getCurrentGeneration(agentId, rawSessionId),
              publishedThroughSeq: remainingMaxSeq,
              anchorSeq: remainingAnchorSeq,
              anchorId: remainingAnchorId,
            });
          }
        }
      } finally {
        lease?.[Symbol.dispose]?.();
      }

      // ③ Emit authoritative monotonic `updated_seq` delete records in `ServerTranscriptLedgerDb` -> `WatchFrame.rows`
      //    and clear any trailing fs.watch dirty flags raised when `lease` disposed `store.db`
      this.deps.ledgerDb.rollBackLastTurn(agentId, rawSessionId, deletedSandDbEntryIds);
      this.approvalsDraftsController?.expirePendingForAgent(agentId, {
        sessionId: canonicalSessionId,
      });
      this.ftsSearchController?.onRollBack({
        agentId,
        sessionId: rawSessionId,
        deletedEntryIds: deletedSandDbEntryIds,
      });
      if (canonicalSessionId === "" && didMutateSandDb) {
        await this.syncPublisherLedgerState(agentId, {
          generation: this.deps.ledgerDb.getCurrentGeneration(agentId, rawSessionId),
          publishedThroughSeq: remainingMaxSeq,
          anchorSeq: remainingAnchorSeq,
          anchorId: remainingAnchorId,
        });
      }
      if (canonicalSessionId === "") {
        this.syncAgentPreviewClientState(agentId, principal?.userId);
      }

      if (this.deps.watchHub.getAgentLiveState(agentId)?.isRunning) {
        await this.deps.watchHub.settleTurn(
          agentId,
          {
            turnId: `turn_rollback_${Date.now()}`,
            outcome: "cancelled",
            settledAtMs: Date.now(),
            clientNonce: "",
          },
          { sessionId: canonicalSessionId },
        );
      }

      return {};
    });

    // -------------------------------------------------------------------------
    // 6. GrokBotService — M3 Sandbox Endpoints (`EnsureSandBox`, `GetSandBoxRunState`)
    //    & Cross-Host Attachment Bridge (`Begin/Complete/ResolveGrokBotAttachment*`)
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "BeginGrokBotAttachmentUpload", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      const ownerUserId = String(principal.userId);
      if (agentId) {
        this.ensurePrincipalWorkerForAgent(agentId, principal);
      }
      const maxBytes = this.fileBridge?.maxUploadBytes ?? DEFAULT_MAX_BRIDGE_FILE_BYTES;
      const requestedSize =
        req?.sizeBytes !== undefined ? Number(BigInt(req.sizeBytes)) : 0;
      if (requestedSize > maxBytes) {
        return {
          mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE_REFUSED,
          refusal: GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TOO_LARGE,
          limitBytes: BigInt(maxBytes),
        };
      }
      const safeName = sanitizeAttachmentBasename(String(req?.fileName || "attachment.bin"));
      const rand = crypto.randomBytes(10).toString("hex");
      const blobKey = `upl-${rand}-${safeName}`.slice(0, 120);
      const signedPut = this.signPresignedBlobUrl(
        blobKey,
        "PUT",
        DEFAULT_PRESIGNED_BLOB_TTL_MS,
        ownerUserId,
      );
      this.blobOwnership.setExclusiveOwner(blobKey, ownerUserId);
      this.pendingAttachmentUploads.set(blobKey, {
        uploadToken: blobKey,
        blobKey,
        ownerUserId,
        agentId,
        fileName: safeName,
        expectedSizeBytes: requestedSize,
        expiresAtMs: signedPut.expiresAtMs,
      });
      return {
        mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE_SINGLE_PUT,
        limitBytes: BigInt(maxBytes),
        uploadToken: blobKey,
        sessionExpiresAtMs: BigInt(signedPut.expiresAtMs),
        sessionTtlMs: BigInt(signedPut.ttlMs),
        put: {
          url: signedPut.url,
          expiresAtMs: BigInt(signedPut.expiresAtMs),
          expiresInMs: BigInt(signedPut.ttlMs),
        },
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "CompleteGrokBotAttachmentUpload", async (req, principal) => {
      const uploadToken = String(req?.uploadToken ?? "").trim();
      if (!uploadToken) {
        throw ConnectRpcError.invalidArgument("CompleteGrokBotAttachmentUpload requires uploadToken");
      }
      const callerUserId = String(principal.userId);
      const maxBytes = this.fileBridge?.maxUploadBytes ?? DEFAULT_MAX_BRIDGE_FILE_BYTES;
      const pending = this.pendingAttachmentUploads.get(uploadToken);
      if (pending && pending.ownerUserId !== callerUserId) {
        throw ConnectRpcError.permissionDenied(
          "Attachment upload token belongs to another user",
        );
      }
      const existingCompleted = this.completedAttachmentUploads.get(uploadToken);
      if (existingCompleted && existingCompleted.ownerUserId !== callerUserId) {
        throw ConnectRpcError.permissionDenied(
          "Completed attachment upload token belongs to another user",
        );
      }

      const blobKey = pending?.blobKey ?? assertValidBlobKey(uploadToken);
      if (this.blobOwnership.hasAnyOwner(blobKey) && !this.blobOwnership.isOwnedBy(blobKey, callerUserId)) {
        throw ConnectRpcError.permissionDenied(
          `Blob "${blobKey}" belongs to another user`,
        );
      }
      if (!pending && !existingCompleted && !this.blobOwnership.isOwnedBy(blobKey, callerUserId)) {
        throw ConnectRpcError.permissionDenied(
          `Upload token "${uploadToken}" was not initiated by current user`,
        );
      }

      const blobsDir = this.blobsDir;
      const blobPath = path.resolve(blobsDir, blobKey);
      if (!blobPath.startsWith(`${path.resolve(blobsDir)}${path.sep}`) || !fs.existsSync(blobPath)) {
        return {
          refusal: GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_INCOMPLETE,
          limitBytes: BigInt(maxBytes),
        };
      }
      const buf = await fs.promises.readFile(blobPath);
      if (buf.byteLength > maxBytes) {
        return {
          refusal: GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TOO_LARGE,
          limitBytes: BigInt(maxBytes),
        };
      }
      const fileName = pending?.fileName ?? existingCompleted?.fileName ?? sanitizeAttachmentBasename(blobKey);
      const agentId = pending?.agentId ?? existingCompleted?.agentId ?? "";
      const contentType = inferMimeType(fileName, buf);
      const alias = `/blobs/${blobKey}`;
      this.pendingAttachmentUploads.delete(uploadToken);
      this.blobOwnership.setExclusiveOwner(blobKey, callerUserId);
      const completedRecord = {
        blobKey,
        ownerUserId: callerUserId,
        agentId,
        fileName,
        sizeBytes: buf.byteLength,
        contentType,
      };
      this.completedAttachmentUploads.set(uploadToken, completedRecord);
      this.completedAttachmentUploads.set(alias, completedRecord);
      return {
        limitBytes: BigInt(maxBytes),
        alias,
        fileName,
        sizeBytes: BigInt(buf.byteLength),
        contentType,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "AbortGrokBotAttachmentUpload", async (req, principal) => {
      const uploadToken = String(req?.uploadToken ?? "").trim();
      const pending = this.pendingAttachmentUploads.get(uploadToken);
      if (pending) {
        if (pending.ownerUserId !== String(principal.userId)) {
          throw ConnectRpcError.permissionDenied(
            "Cannot abort an attachment upload owned by another user",
          );
        }
        this.pendingAttachmentUploads.delete(uploadToken);
        const blobsDir = this.blobsDir;
        const blobPath = path.resolve(blobsDir, pending.blobKey);
        if (blobPath.startsWith(`${path.resolve(blobsDir)}${path.sep}`)) {
          await fs.promises.rm(blobPath, { force: true }).catch(() => {});
        }
      }
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "UploadGrokBotAgentAttachmentChunk", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      const callerUserId = String(principal.userId);
      if (agentId) {
        this.ensurePrincipalWorkerForAgent(agentId, principal);
      }
      const safeName = sanitizeAttachmentBasename(String(req?.fileName || "chunk.bin"));
      const uploadId = sanitizeAttachmentBasename(String(req?.uploadId || crypto.randomBytes(8).toString("hex")));
      const blobKey = `chk-${uploadId}-${safeName}`.slice(0, 120);
      if (this.blobOwnership.hasWriteConflict(blobKey, callerUserId)) {
        throw ConnectRpcError.permissionDenied(
          "Attachment chunk uploadId belongs to another user",
        );
      }
      const blobsDir = this.blobsDir;
      fs.mkdirSync(blobsDir, { recursive: true });
      const blobPath = path.join(blobsDir, blobKey);

      const offset = req?.offset !== undefined ? Number(BigInt(req.offset)) : 0;
      const chunkBytes: Buffer =
        req?.data instanceof Uint8Array
          ? Buffer.from(req.data.buffer, req.data.byteOffset, req.data.byteLength)
          : typeof req?.data === "string"
            ? Buffer.from(req.data, "base64")
            : Buffer.alloc(0);

      const maxBytes = this.fileBridge?.maxUploadBytes ?? DEFAULT_MAX_BRIDGE_FILE_BYTES;
      if (offset < 0 || offset + chunkBytes.byteLength > maxBytes) {
        throw ConnectRpcError.invalidArgument("Attachment chunk exceeds maximum allowed upload size");
      }

      const fh = await fs.promises.open(blobPath, offset === 0 ? "w" : "r+");
      try {
        await fh.write(chunkBytes, 0, chunkBytes.byteLength, offset);
      } finally {
        await fh.close();
      }
      const stat = await fs.promises.stat(blobPath);
      const alias = `/blobs/${blobKey}`;
      this.blobOwnership.setExclusiveOwner(blobKey, callerUserId);
      this.completedAttachmentUploads.set(alias, {
        blobKey,
        ownerUserId: callerUserId,
        agentId,
        fileName: safeName,
        sizeBytes: stat.size,
        contentType: inferMimeType(safeName),
      });
      return {
        receivedBytes: BigInt(stat.size),
        path: alias,
        joinsOnTeamMachine: false,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "ResolveGrokBotAttachmentReads", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("ResolveGrokBotAttachmentReads requires agentId");
      }
      this.ensurePrincipalWorkerForAgent(agentId, principal, {
        requireRegisteredOrOwned: true,
      });
      const ownerUserId = String(principal.userId);
      const rawPaths = Array.isArray(req?.paths)
        ? req.paths.filter((p: unknown): p is string => typeof p === "string" && p.length > 0)
        : [];

      let descriptors: GrokBotAttachmentReadDescriptor[] = [];
      if (this.fileBridge) {
        const resolved = await this.fileBridge.resolveAttachmentReads({
          agentId,
          sessionId: typeof req?.sessionId === "string" ? req.sessionId : undefined,
          paths: rawPaths,
          ownerUserId,
        });
        descriptors = resolved.reads;
      } else {
        // Single-host mode (`fileBridge` absent): strictly confine Host-A reads to THIS `agentId`'s
        // `${agentDir}/(attachments|assets)` with `realpath` verification (NEVER `dataDir` or `cursorScratchDir`)!
        const hostAgentDir = path.resolve(this.resolveHostAgentDir(agentId));
        const allowedLocalRoots = [
          path.resolve(hostAgentDir, "attachments"),
          path.resolve(hostAgentDir, "assets"),
        ];
        const forbiddenHostControlRoots = [
          path.resolve(this.deps.config.dataDir),
          path.resolve(this.deps.config.cursorScratchDir),
          hostAgentDir,
          path.resolve(this.blobsDir),
        ];

        for (const rawPath of rawPaths) {
          const normPath = normalizeAttachmentReadPath(rawPath);
          if (/[\u0000-\u001f\u007f]/.test(normPath)) {
            throw ConnectRpcError.permissionDenied(`Attachment path "${rawPath}" contains control characters`);
          }
          const posixNorm = normPath.replace(/\\/g, "/");
          for (const forbiddenPrefix of SENSITIVE_FORBIDDEN_BOX_PREFIXES) {
            if (posixNorm === forbiddenPrefix || posixNorm.startsWith(`${forbiddenPrefix}/`)) {
              throw ConnectRpcError.permissionDenied(`Forbidden sensitive path "${rawPath}" rejected`);
            }
          }

          const parsedRef = parseExplicitAgentMediaReference(
            normPath,
            this.deps.config.cursorScratchDir,
          );
          if (parsedRef) {
            if (parsedRef.agentId !== agentId) {
              throw ConnectRpcError.permissionDenied(
                `Cross-agent attachment read denied: "${rawPath}" belongs to "${parsedRef.agentId}", expected "${agentId}"`,
              );
            }
            if (
              !parsedRef.subDir ||
              !ALLOWED_AGENT_MEDIA_SUBDIRS.has(parsedRef.subDir) ||
              parsedRef.relSegments.length === 0
            ) {
              throw ConnectRpcError.permissionDenied(
                `Attachment read outside agent (attachments|assets) is forbidden: "${rawPath}"`,
              );
            }
          }

          const candidateLocal = resolveHostPathForAttachmentRead(
            normPath,
            this.deps.config.cursorScratchDir,
            (id) => this.resolveHostAgentDir(id),
          );
          const isUnderAllowedMedia = allowedLocalRoots.some((root) =>
            candidateLocal.startsWith(`${root}${path.sep}`),
          );
          const isInsideControlRoot = forbiddenHostControlRoots.some(
            (root) => candidateLocal === root || candidateLocal.startsWith(`${root}${path.sep}`),
          );
          if (isInsideControlRoot && !isUnderAllowedMedia) {
            throw ConnectRpcError.permissionDenied(
              `Host-A control-plane path "${rawPath}" is forbidden for attachment reads`,
            );
          }

          if (parsedRef !== null || isUnderAllowedMedia) {
            const verified = await verifyRealpathStrictlyUnderRoots(
              candidateLocal,
              allowedLocalRoots,
            );
            if (verified.status === "ok" && verified.sizeBytes > 0) {
              const bytes = await fs.promises.readFile(verified.realPath);
              const digest = sha256Hex(bytes);
              const safeBase = sanitizeAttachmentBasename(path.basename(verified.realPath));
              const blobKey = `att-${digest.slice(0, 24)}-${safeBase}`.slice(0, 120);
              fs.mkdirSync(this.blobsDir, { recursive: true });
              const dstBlob = path.join(this.blobsDir, blobKey);
              if (!fs.existsSync(dstBlob)) {
                await fs.promises.writeFile(dstBlob, bytes);
              }
              this.blobOwnership.addOwner(blobKey, ownerUserId);
              const signedGet = this.signPresignedBlobUrl(
                blobKey,
                "GET",
                DEFAULT_PRESIGNED_BLOB_TTL_MS,
                ownerUserId,
              );
              descriptors.push({
                path: rawPath,
                outcome: AttachmentReadOutcome.STORE,
                url: signedGet.url,
                expiresAtMs: signedGet.expiresAtMs,
                contentType: inferMimeType(safeBase, bytes),
                sizeBytes: bytes.byteLength,
                etag: `"${digest}"`,
              });
              continue;
            }
          }

          descriptors.push({
            path: rawPath,
            outcome: AttachmentReadOutcome.NOT_IN_STORE,
            url: "",
            expiresAtMs: 0,
            contentType: "",
            sizeBytes: 0,
            etag: "",
          });
        }
      }

      return {
        reads: descriptors.map((r) => ({
          path: r.path,
          outcome: r.outcome,
          url: r.url,
          expiresAtMs: toBigIntMs(r.expiresAtMs, 0),
          contentType: r.contentType,
          sizeBytes: toBigIntMs(r.sizeBytes, 0),
          etag: r.etag,
        })),
      };
    });

    registerUnary(
      "aiserver.v1.GrokBotService",
      "ReadGrokBotAgentAttachmentChunk",
      async (req, principal) => {
        const rawPath = String(req?.path ?? "").trim();
        if (!rawPath) {
          throw ConnectRpcError.invalidArgument("ReadGrokBotAgentAttachmentChunk requires path");
        }
        const normalizedReqPath = normalizeAttachmentReadPath(rawPath);
        const parsedRef = parseExplicitAgentMediaReference(
          normalizedReqPath,
          this.deps.config.cursorScratchDir,
        );
        if (
          !parsedRef ||
          !parsedRef.agentId ||
          !parsedRef.subDir ||
          !ALLOWED_AGENT_MEDIA_SUBDIRS.has(parsedRef.subDir) ||
          parsedRef.relSegments.length === 0
        ) {
          throw ConnectRpcError.permissionDenied(
            `Attachment chunk read denied: path must reside under /agents/<agentId>/(attachments|assets)/: "${rawPath}"`,
          );
        }

        // Unconditionally enforce tenant ownership on `parsedRef.agentId` (both single-host & workerPool modes)
        this.ensurePrincipalWorkerForAgent(parsedRef.agentId, principal, {
          requireRegisteredOrOwned: true,
        });

        const hostAgentDir = path.resolve(this.resolveHostAgentDir(parsedRef.agentId));
        const allowedLocalRoots = [
          path.resolve(hostAgentDir, "attachments"),
          path.resolve(hostAgentDir, "assets"),
        ];
        const candidateLocal = resolveHostPathForAttachmentRead(
          normalizedReqPath,
          this.deps.config.cursorScratchDir,
          (id) => this.resolveHostAgentDir(id),
        );
        const verified = await verifyRealpathStrictlyUnderRoots(
          candidateLocal,
          allowedLocalRoots,
        );
        if (verified.status === "not-found") {
          throw ConnectRpcError.notFound(`attachment not found: ${rawPath}`);
        }

        const offset = Math.max(
          0,
          req?.offset !== undefined ? Number(BigInt(req.offset)) : 0,
        );
        const maxChunk = 4 * 1024 * 1024;
        const requestedLength =
          typeof req?.length === "number" && Number.isFinite(req.length) && req.length >= 0
            ? Math.min(Math.trunc(req.length), maxChunk)
            : maxChunk;
        const sliceLen = Math.max(0, Math.min(requestedLength, verified.sizeBytes - offset));
        let data = Buffer.alloc(0);
        if (sliceLen > 0) {
          const fh = await fs.promises.open(verified.realPath, "r");
          try {
            const buf = Buffer.alloc(sliceLen);
            const { bytesRead } = await fh.read(buf, 0, sliceLen, offset);
            data = bytesRead === sliceLen ? buf : buf.subarray(0, bytesRead);
          } finally {
            await fh.close();
          }
        }
        return {
          data,
          totalSize: BigInt(verified.sizeBytes),
        };
      },
    );

    registerUnary("aiserver.v1.GrokBotService", "EnsureSandBox", async (req, principal, ctx) => {
      if (this.deps.ensureSandBoxOverride) {
        return await this.deps.ensureSandBoxOverride(req, principal, ctx);
      }
      const explicitAgentId =
        typeof req?.teamBotAgentId === "string" && req.teamBotAgentId.trim().length > 0
          ? req.teamBotAgentId.trim()
          : undefined;
      if (explicitAgentId) {
        this.authorizeSandBoxExplicitAgent(explicitAgentId, principal);
      }
      const pool = this.deps.workerPool;
      if (!pool || !pool.isEnabled()) {
        return {
          runState: SAND_BOX_RUN_STATE_ABSENT,
          vncDisabled: true,
        };
      }

      try {
        const endpoints = pool.buildEnsureSandBoxEndpoints({
          userId: principal.userId,
          ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
          publicBaseUrl: this.deps.config.publicBaseUrl,
        });

        const userMainId = this.getMainAgentIdForUser(principal.userId);
        if (userMainId && this.canUserAccessAgent(principal.userId, userMainId)) {
          pool.assignWorkerForUser(principal.userId, userMainId);
        }

        this.activatedSandBoxUsers.add(String(principal.userId));
        if (explicitAgentId) {
          this.activatedSandBoxAgents.add(explicitAgentId);
        }

        return {
          cluster: "ogbs-local",
          tenantId: `user_${principal.userId}`,
          podId: endpoints.worker.workerId,
          networkToken: endpoints.networkToken,
          vncUrl: endpoints.vncUrl,
          terminalsFolder: "/tmp/terminals",
          imageUpdateAvailable: false,
          gatewayUrl: endpoints.gatewayUrl,
          gatewayToken: "",
          forkVncBaseUrl: endpoints.forkVncBaseUrl,
          runState: SAND_BOX_RUN_STATE_RUNNING,
          egressTunnelOwnership: true,
          image: {
            staticSnapshotPath: "sand-box-ce96f237fcb2-amd64.block_v1",
          },
          credentialsRefreshAfterSeconds: endpoints.credentialsRefreshAfterSeconds,
          vncDisabled: false,
          vncDisabledByTeam: false,
        };
      } catch (err) {
        return this.mapWorkerErrorToConnect(err);
      }
    });

    registerUnary("aiserver.v1.GrokBotService", "GetSandBoxRunState", async (req, principal, ctx) => {
      if (this.deps.getSandBoxRunStateOverride) {
        return await this.deps.getSandBoxRunStateOverride(req, principal, ctx);
      }
      const explicitAgentId =
        typeof req?.teamBotAgentId === "string" && req.teamBotAgentId.trim().length > 0
          ? req.teamBotAgentId.trim()
          : undefined;
      if (explicitAgentId) {
        this.authorizeSandBoxExplicitAgent(explicitAgentId, principal, { readOnly: true });
      }
      const pool = this.deps.workerPool;
      if (!pool || !pool.isEnabled()) {
        return {
          state: SAND_BOX_RUN_STATE_ABSENT,
          imageUpdateAvailable: false,
        };
      }
      const enabledWorkers = pool.listWorkers().filter((w) => w.enabled);
      if (enabledWorkers.length === 0) {
        return {
          state: SAND_BOX_RUN_STATE_ABSENT,
          imageUpdateAvailable: false,
        };
      }

      const foreverBoxApi = (this.deps.host.extensions as any)?.api?.("forever-box") as
        | Partial<OpenForeverBoxServiceApi>
        | undefined;
      const routingSandBox = foreverBoxApi?.routingSandBox;
      const callerUid = String(principal.userId);

      let isWoken = false;
      if (explicitAgentId) {
        const winIdx = routingSandBox?.getAgentWindowIndex?.(explicitAgentId);
        isWoken =
          (typeof winIdx === "number" && winIdx >= 2) ||
          this.activatedSandBoxAgents.has(explicitAgentId);
      } else if (this.activatedSandBoxUsers.has(callerUid)) {
        isWoken = true;
      } else if (routingSandBox) {
        for (const [aid, ownerUid] of this.agentOwners.entries()) {
          if (ownerUid === callerUid) {
            const winIdx = routingSandBox.getAgentWindowIndex(aid);
            if (typeof winIdx === "number" && winIdx >= 2) {
              isWoken = true;
              break;
            }
          }
        }
        if (!isWoken && callerUid === this.getDefaultOwnerUserIdStr()) {
          const rawAgents = await this.listRawHostAgents();
          for (const raw of rawAgents) {
            const aid = String(raw?.id ?? raw?.agentId ?? "");
            if (aid && this.canUserAccessAgent(principal.userId, aid)) {
              const winIdx = routingSandBox.getAgentWindowIndex(aid);
              if (typeof winIdx === "number" && winIdx >= 2) {
                isWoken = true;
                break;
              }
            }
          }
        }
      }

      return {
        state: isWoken ? SAND_BOX_RUN_STATE_RUNNING : SAND_BOX_RUN_STATE_HIBERNATED,
        imageUpdateAvailable: false,
        egressTunnelOwnership: true,
        image: {
          staticSnapshotPath: "sand-box-ce96f237fcb2-amd64.block_v1",
        },
      };
    });

    registerStream(
      "aiserver.v1.GrokBotService",
      "WatchSandBoxMigration",
      async (_req, _writer, _principal, ctx) => {
        // ConnectStreamWriter immediately flushes HTTP 200 headers on open.
        // Hold stream quietly open with zero non-terminal frames until client disconnect.
        if (ctx.signal.aborted) {
          return;
        }
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    );

    // -------------------------------------------------------------------------
    // 7. GrokBotService — 5 Idle `local-exec-daemon` Safe Stubs
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "IssueGrokBotUserComputerCredential", (req, principal) => {
      const now = Date.now();
      const rawMachineId = typeof req?.machineId === "string" ? req.machineId.trim() : "";
      let credential = "";
      if (rawMachineId.length > 0) {
        const entry = this.state.machines[rawMachineId];
        if (entry) {
          if (this.resolveMachineOwnerUserId(entry) !== principal.userId) {
            throw ConnectRpcError.permissionDenied(
              `Machine "${rawMachineId}" belongs to another user`,
            );
          }
          credential = entry.credential;
        }
      }
      if (!credential) {
        credential = `uc_cred_${crypto.randomBytes(24).toString("base64url")}`;
      }
      return {
        credential,
        expiresAtMs: BigInt(now + 3600_000),
        serverAuthoritative: true,
      };
    });

    registerStream(
      "aiserver.v1.GrokBotService",
      "WatchGrokBotUserComputerRequests",
      async (_req, writer, _principal, ctx) => {
        const streamId = `uc_stream_${crypto.randomUUID()}`;
        await writer.write({
          event: {
            case: "connected",
            value: {
              pendingRequestCount: 0,
              streamId,
              serverTimeMs: BigInt(Date.now()),
            },
          },
        } as unknown as PartialMessage<AnyMessage>);

        if (ctx.signal.aborted || writer.isClosed) {
          return;
        }

        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (ctx.signal.aborted || writer.isClosed) {
              clearInterval(timer);
              resolve();
              return;
            }
            void writer.write({
              event: {
                case: "heartbeat",
                value: {
                  pendingRequestCount: 0,
                },
              },
            } as unknown as PartialMessage<AnyMessage>);
          }, this.userComputerHeartbeatMs);
          timer.unref?.();

          ctx.signal.addEventListener(
            "abort",
            () => {
              clearInterval(timer);
              resolve();
            },
            { once: true },
          );
        });
      },
    );

    registerUnary("aiserver.v1.GrokBotService", "PollGrokBotUserComputerRequests", () => ({
      requests: [],
      sendToolList: false,
    }));

    registerUnary("aiserver.v1.GrokBotService", "WithdrawGrokBotUserComputerPresence", () => ({
      withdrawn: true,
    }));

    registerUnary("aiserver.v1.GrokBotService", "ReportGrokBotUserComputerStop", () => ({
      hadActiveRun: false,
      revokedAllow: false,
      expiredCards: 0,
    }));

    registerUnary("aiserver.v1.GrokBotService", "SyncOnePasswordConnections", () => ({
      usesPreviousIntegration: false,
    }));

    // -------------------------------------------------------------------------
    // 7B. AgentStoreService — Confined `/cursor/stores` Read-Only `:1337` Adapter (M3-T2/T4)
    //     All 7 RPCs enforce mandatory Bearer JWT (`requireAuth`) and strict `/cursor/stores` confinement.
    // -------------------------------------------------------------------------
    const requireActiveFileBridge = (): RemoteFileAndStoreBridge => {
      if (!this.fileBridge || !this.deps.workerPool?.isEnabled()) {
        throw new ConnectRpcError(
          "AgentStoreService requires an enabled sandbox worker pool",
          ConnectCode.FailedPrecondition,
        );
      }
      return this.fileBridge;
    };

    registerUnary("aiserver.v1.AgentStoreService", "ReadAgentStoreFile", async (req, principal) => {
      // Run confinement check first so traversal attempts always fail with PermissionDenied/InvalidArgument
      resolveConfinedAgentStorePath({
        storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
        relativePath: typeof req?.relativePath === "string" ? req.relativePath : undefined,
        allowRoot: false,
      });
      const bridge = requireActiveFileBridge();
      const agentId = this.resolveStoreAgentIdForPrincipal(req?.agentId, principal);
      const out = await bridge.readAgentStoreFile(
        {},
        {
          agentId,
          storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
          relativePath: typeof req?.relativePath === "string" ? req.relativePath : undefined,
          shareId: typeof req?.shareId === "string" ? req.shareId : undefined,
          contentByteLimit:
            typeof req?.contentByteLimit === "number" && req.contentByteLimit > 0
              ? req.contentByteLimit
              : undefined,
        },
      );
      return {
        content: out.content,
        documentOwnerView: out.documentOwnerView,
        contentTruncated: out.contentTruncated,
      };
    });

    registerUnary("aiserver.v1.AgentStoreService", "ListAgentStoreDirectory", async (req, principal) => {
      resolveConfinedAgentStorePath({
        storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
        relativePath: typeof req?.relativePath === "string" ? req.relativePath : undefined,
        allowRoot: true,
      });
      const bridge = requireActiveFileBridge();
      const agentId = this.resolveStoreAgentIdForPrincipal(req?.agentId, principal);
      const out = await bridge.listAgentStoreDirectory(
        {},
        {
          agentId,
          storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
          shareId: typeof req?.shareId === "string" ? req.shareId : undefined,
          relativePath: typeof req?.relativePath === "string" ? req.relativePath : undefined,
          pageSize: typeof req?.pageSize === "number" && req.pageSize > 0 ? req.pageSize : undefined,
          pageToken: typeof req?.pageToken === "string" ? req.pageToken : undefined,
          preferCompleteFlatStore: Boolean(req?.preferCompleteFlatStore),
          ifVersionEqual:
            typeof req?.ifVersionEqual === "string" && req.ifVersionEqual.length > 0
              ? req.ifVersionEqual
              : undefined,
        },
      );
      return {
        files: out.files.map((f) => ({
          relPath: f.relPath,
          etag: f.etag,
          sizeBytes: toBigIntMs(f.sizeBytes, 0),
          lastModifiedMs: toBigIntMs(f.lastModifiedMs, 0),
        })),
        subdirs: out.subdirs,
        nextPageToken: out.nextPageToken,
        mode: out.mode,
        tombstones: (out.tombstones as Array<{ relPath?: string; deletedAtMs?: number }>).map(
          (t) => ({
            relPath: t.relPath ?? "",
            deletedAtMs: toBigIntMs(t.deletedAtMs, 0),
          }),
        ),
        removedSubdirs: out.removedSubdirs,
        listingComplete: out.listingComplete,
        tombstoneWatermarkMs: toBigIntMs(out.tombstoneWatermarkMs, 0),
        tombstoneFloorMs: toBigIntMs(out.tombstoneFloorMs, 0),
        version: out.version,
        notModified: out.notModified,
      };
    });

    registerUnary("aiserver.v1.AgentStoreService", "PresignAgentStoreReads", async (req, principal) => {
      const relPaths = Array.isArray(req?.relPaths)
        ? req.relPaths.filter((p: unknown): p is string => typeof p === "string")
        : [];
      for (const relPath of relPaths) {
        resolveConfinedAgentStorePath({
          storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
          relativePath: relPath,
          allowRoot: false,
        });
      }
      const bridge = requireActiveFileBridge();
      const agentId = this.resolveStoreAgentIdForPrincipal(req?.agentId, principal);
      const out = await bridge.presignAgentStoreReads(
        {},
        {
          agentId,
          storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
          shareId: typeof req?.shareId === "string" ? req.shareId : undefined,
          relPaths,
        },
      );
      return {
        instructions: out.instructions.map((ins) => ({
          relPath: ins.relPath,
          url: ins.url,
          expiresAtMs: toBigIntMs(ins.expiresAtMs, 0),
          ifMatch: ins.ifMatch,
        })),
      };
    });

    registerUnary("aiserver.v1.AgentStoreService", "ListSharedAgentStores", async () => ({
      listings: [],
      hasMore: false,
    }));

    registerUnary("aiserver.v1.AgentStoreService", "PresignAgentStoreWrites", async (req) => {
      const relPaths = Array.isArray(req?.relPaths) ? req.relPaths : [];
      for (const relPath of relPaths) {
        if (typeof relPath === "string") {
          resolveConfinedAgentStorePath({
            storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
            relativePath: relPath,
            allowRoot: false,
          });
        }
      }
      throw ConnectRpcError.permissionDenied(
        "AgentStoreService/PresignAgentStoreWrites is disabled: /cursor/stores adapter is read-only",
      );
    });

    registerUnary("aiserver.v1.AgentStoreService", "WriteAgentStoreDocument", async (req) => {
      if (typeof req?.documentId === "string" && req.documentId.length > 0) {
        resolveConfinedAgentStorePath({
          storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
          relativePath: req.documentId,
          allowRoot: false,
        });
      }
      throw ConnectRpcError.permissionDenied(
        "AgentStoreService/WriteAgentStoreDocument is disabled: /cursor/stores adapter is read-only",
      );
    });

    registerUnary("aiserver.v1.AgentStoreService", "SetAgentStoreDocumentVisibility", async (req) => {
      if (typeof req?.documentId === "string" && req.documentId.length > 0) {
        resolveConfinedAgentStorePath({
          storeId: typeof req?.storeId === "string" ? req.storeId : undefined,
          relativePath: req.documentId,
          allowRoot: false,
        });
      }
      throw ConnectRpcError.permissionDenied(
        "AgentStoreService/SetAgentStoreDocumentVisibility is disabled: /cursor/stores adapter is read-only",
      );
    });

    // -------------------------------------------------------------------------
    // 7. Milestone 5 (`v0.5.1`) Default Production Controllers
    //    (Routines, Forms & Widgets, Memory/Skills/Files, SQLite FTS5 Search,
    //     AiService STT/TTS Audio + Voice, Approvals/Drafts/Secrets, Reactions)
    // -------------------------------------------------------------------------
    const dispatcherObj: ConnectRpcDispatcher & MutableConnectRpcDispatcher = {
      unary,
      serverStream,
      enablePrunedReadOnlyFallback: true,
      implementedReadMethods,
      authorizeFallback: (req) => {
        if (!this.deps.auth.authenticateRequest(req)) {
          throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
        }
      },
    };

    const assertKnownOrOwnedAgent = (
      rawAgentId: string,
      principal: AuthenticatedPrincipal,
      options?: { requireExistingForOwner?: boolean },
    ): string => {
      const trimmed = String(rawAgentId ?? "").trim();
      if (!trimmed) {
        throw ConnectRpcError.invalidArgument("agentId is required");
      }
      this.ensurePrincipalWorkerForAgent(trimmed, principal);
      if (options?.requireExistingForOwner) {
        const tm = this.deps.host.sandHost.transcript as any;
        const existsInHost = Boolean(tm?.sessionStore?.agentExists?.(trimmed));
        const existingOwner = this.getBoundOwnerForAgent(trimmed);
        if (!existsInHost && existingOwner === undefined) {
          const hasLedgerRows =
            this.deps.ledgerDb.isOpen &&
            this.deps.ledgerDb.listTranscriptEntries({
              agentId: trimmed,
              sessionId: "",
              limit: 1,
            }).entries.length > 0;
          if (!hasLedgerRows) {
            throw ConnectRpcError.notFound(`agent not found: ${trimmed}`);
          }
        }
      }
      return trimmed;
    };

    this.routinesController = registerRoutinesController(dispatcherObj, {
      config: this.deps.config,
      auth: this.deps.auth,
      ledgerDb: this.deps.ledgerDb,
      watchHub: this.deps.watchHub,
      host: this.deps.host,
      workerPool: this.deps.workerPool,
      resolveAgentOwnerUserId: (agentId: string) => this.getBoundOwnerForAgent(agentId),
      ...(this.deps.routinesSchedulerTickMs !== undefined
        ? { schedulerTickMs: this.deps.routinesSchedulerTickMs }
        : {}),
    });

    this.formsWidgetsHandle = registerFormsWidgetsController(dispatcherObj, {
      ledgerDb: this.deps.ledgerDb,
      host: this.deps.host,
      flushAgentPublisher: (agentId: string) => this.flushAgentPublisherDrained(agentId),
      authenticateRequest: (req) => this.deps.auth.authenticateRequest(req),
      authorizeAgentAccess: async (agentId, principal) => {
        const checkedId = assertKnownOrOwnedAgent(agentId, principal, {
          requireExistingForOwner: true,
        });
        return { isGroupRoom: this.groupRooms.isRoomAgentId(checkedId) };
      },
      vaultPort: {
        saveSubmittedFields: (entries: ReadonlyArray<VaultSavedEntry>) => {
          for (const entry of entries) {
            const key = `${entry.ownerUserId}\0${entry.scope}\0${entry.agentId ?? ""}\0${entry.kind}\0${entry.extraKey ?? entry.fieldId}`;
            this.savedVaultFields.set(key, entry);
          }
        },
        saveSecretFields: async (entries: ReadonlyArray<VaultSecretEntry>) => {
          const dispositions: Record<string, "stored" | "replaced"> = {};
          const ownerProfile = this.deps.auth.getDefaultOwnerProfile();
          for (const sec of entries) {
            const slotKey = `${sec.ownerUserId}\0${sec.scope}\0${sec.agentId}\0${sec.originHost ?? ""}\0${sec.fieldId}`;
            const alreadyHad = this.savedVaultSecretKeys.has(slotKey);
            this.savedVaultSecretKeys.add(slotKey);
            dispositions[sec.fieldId] = alreadyHad ? "replaced" : "stored";
            await this.secretVault.routeSecret({
              agentId: sec.agentId,
              sessionId: "",
              entryId: sec.entryId,
              label: sec.label,
              target: {
                kind: "bot-plugin-variable",
                pluginId: sec.originHost ? `user-form:${sec.originHost}` : "user-form",
                key: sec.fieldId,
              },
              value: sec.value,
              principal: {
                userId: Number.parseInt(sec.ownerUserId, 10) || ownerProfile.userId,
                authId: ownerProfile.authId,
                email: ownerProfile.email,
                sub: ownerProfile.authId,
              },
            });
          }
          return dispositions;
        },
      },
    });

    this.memoryController = registerMemoryController(
      {
        registerUnary,
        unary,
        implementedReadMethods,
      },
      {
        config: this.deps.config,
        auth: this.deps.auth,
        host: this.deps.host,
        watchHub: this.deps.watchHub,
        assertAgentOwnership: (agentId: string, principal: AuthenticatedPrincipal) => {
          assertKnownOrOwnedAgent(agentId, principal, { requireExistingForOwner: false });
        },
        listOwnedAgentIds: (userId: number) => {
          const targetOwner = String(userId);
          const defaultOwner = String(this.deps.auth.getDefaultOwnerProfile().userId);
          const ids = new Set<string>();
          for (const [aid, ownerStr] of this.agentOwners.entries()) {
            if (ownerStr === targetOwner) {
              ids.add(aid);
            }
          }
          if (targetOwner === defaultOwner) {
            const tm = this.deps.host.sandHost.transcript as any;
            try {
              const rawDir = path.join(this.deps.config.cursorScratchDir, "agents");
              if (fs.existsSync(rawDir)) {
                for (const entry of fs.readdirSync(rawDir)) {
                  const existingOwner = this.getBoundOwnerForAgent(entry);
                  if (
                    (existingOwner === undefined || existingOwner === defaultOwner) &&
                    tm?.sessionStore?.agentExists?.(entry)
                  ) {
                    ids.add(entry);
                  }
                }
              }
            } catch {}
          }
          return [...ids];
        },
        resolveAgentOwnerUserId: (agentId: string) => {
          const bound = this.getBoundOwnerForAgent(agentId);
          if (bound !== undefined) {
            const parsed = Number.parseInt(bound, 10);
            return Number.isFinite(parsed) ? parsed : undefined;
          }
          const tm = this.deps.host.sandHost.transcript as any;
          if (tm?.sessionStore?.agentExists?.(agentId)) {
            return this.deps.auth.getDefaultOwnerProfile().userId;
          }
          return undefined;
        },
        blobsDir: this.blobsDir,
        blobOwnership: this.blobOwnership,
        fileBridge: this.fileBridge,
        ...(this.deps.memorySynthesisDebounceMs !== undefined
          ? { synthesisDebounceMs: this.deps.memorySynthesisDebounceMs }
          : {}),
      },
    );

    this.ftsSearchController = registerFtsSearchController(
      {
        config: this.deps.config,
        ledgerDb: this.deps.ledgerDb,
        auth: this.deps.auth,
        getDefaultOwnerUserId: () => String(this.deps.auth.getDefaultOwnerProfile().userId),
        getBoundOwnerForAgent: (agentId: string) => this.getBoundOwnerForAgent(agentId),
        agentExists: (agentId: string) => {
          const tm = this.deps.host.sandHost.transcript as any;
          return Boolean(tm?.sessionStore?.agentExists?.(agentId));
        },
      },
      registerUnary,
    );

    this.aiAudioController = registerAiAudioController({
      registerUnary,
      config: this.deps.config,
      setAgentVoice: async ({ id, voiceId, voiceSpeed, voiceLanguage }, principal) => {
        const checkedId = assertKnownOrOwnedAgent(id, principal, {
          requireExistingForOwner: true,
        });
        this.state.agentVoices = this.state.agentVoices ?? {};
        const prev = this.state.agentVoices[checkedId] ?? {};
        const nextVoiceId =
          voiceId === undefined ? prev.voiceId : voiceId === "" ? undefined : voiceId;
        this.state.agentVoices[checkedId] = {
          ...(nextVoiceId !== undefined ? { voiceId: nextVoiceId } : {}),
          ...(voiceSpeed !== undefined
            ? { voiceSpeed }
            : prev.voiceSpeed !== undefined
              ? { voiceSpeed: prev.voiceSpeed }
              : {}),
          ...(voiceLanguage !== undefined
            ? { voiceLanguage }
            : prev.voiceLanguage !== undefined
              ? { voiceLanguage: prev.voiceLanguage }
              : {}),
        };
        this.saveState();
        const tm = this.deps.host.sandHost.transcript as any;
        if (tm?.sessionStore?.agentExists?.(checkedId)) {
          const protoAgent = await this.getMappedAgentOrThrow(checkedId, principal);
          await this.deps.watchHub.publishRosterChanged({
            kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_UPDATED,
            agentId: checkedId,
            changedAtMs: Date.now(),
            agent: protoAgent,
            ownerUserId: principal.userId,
          });
          return { agent: protoAgent };
        }
        return {
          agent: {
            id: checkedId,
            agentId: checkedId,
            ...this.state.agentVoices[checkedId],
          },
        };
      },
    });

    const defaultSelfHostedDraftExecutor: DraftSendExecutor = {
      executeDraftSend: async ({ draftCase, draftPayload }) => {
        const targetHint =
          typeof draftPayload.channel === "string" && draftPayload.channel.trim()
            ? draftPayload.channel.trim()
            : Array.isArray(draftPayload.to) && draftPayload.to.length > 0
              ? String(draftPayload.to[0])
              : typeof draftPayload.to === "string" && draftPayload.to.trim()
                ? draftPayload.to.trim()
                : draftCase;
        return {
          outcome: "sent",
          outcomeSummary: `delivered ${draftCase} draft (${targetHint})`,
        };
      },
    };

    this.approvalsDraftsController = registerApprovalsDraftsController(registerUnary, {
      transcriptStore: {
        ledgerDb: this.deps.ledgerDb,
        watchHub: this.deps.watchHub,
        mirrorEntryUpdateToHostDb: async ({ agentId, entryId, updatedBody }) => {
          const tm = this.deps.host.sandHost.transcript as any;
          if (!tm?.sessionStore?.agentExists?.(agentId) || !tm?.sessions?.leaseBackgroundSession) {
            return;
          }
          try {
            const lease = await tm.sessions.leaseBackgroundSession(agentId);
            try {
              lease.session?.db?.updateTranscriptEntry?.(entryId, () => updatedBody);
            } finally {
              lease?.[Symbol.dispose]?.();
            }
            await this.flushAgentPublisherDrained(agentId);
          } catch {
            // Non-fatal mirror for ledger-only entries
          }
        },
      },
      assertAgentAccess: (agentId: string, principal: AuthenticatedPrincipal) => {
        assertKnownOrOwnedAgent(agentId, principal, { requireExistingForOwner: false });
      },
      draftExecutor: this.deps.draftExecutor ?? defaultSelfHostedDraftExecutor,
      secretRouter: this.deps.secretRouter ?? this.secretVault,
      persistAutoReviewAlwaysRule: ({ agentId, proposedRule }) => {
        const trimmedRule = proposedRule.trim();
        if (!trimmedRule) return;
        const ownerUid = this.resolveEffectiveOwnerUserId(agentId);
        let changed = false;
        this.mutateUserRuntimeSettings(ownerUid, (s) => {
          const currentAllow = Array.isArray(s.autoReviewInstructions?.allowInstructions)
            ? (s.autoReviewInstructions.allowInstructions as string[])
            : [];
          if (!currentAllow.includes(trimmedRule)) {
            s.autoReviewInstructions = {
              ...s.autoReviewInstructions,
              allowInstructions: [...currentAllow, trimmedRule],
            };
            s.updatedAtMs = Date.now();
            changed = true;
          }
        });
        if (changed) {
          this.saveState();
        }
      },
      turnWakeDispatcher: {
        dispatchHiddenWakePrompt: async ({ agentId, sessionId, hiddenPrompt, reason }) => {
          const canonicalSession = normalizeGrokBotSessionId(sessionId);
          if (canonicalSession !== "") {
            return;
          }
          const tm = this.deps.host.sandHost.transcript as any;
          if (!tm?.sessionStore?.agentExists?.(agentId) || typeof tm?.sendPrompt !== "function") {
            return;
          }
          const hasInferenceConfigured =
            Boolean(this.deps.config.openaiApiKey?.trim()) ||
            Boolean(this.deps.host.routingTurnExecutionProvider?.getAgentRoute?.(agentId));
          if (!hasInferenceConfigured) {
            return;
          }
          try {
            void Promise.resolve(
              tm.sendPrompt(hiddenPrompt, {
                agentId,
                appendUserMessage: false,
                offRecordMessageId: `m5-wake:${reason}:${crypto.randomUUID()}`,
                awaitTurn: false,
              }),
            ).catch(() => {});
          } catch {
            // Swallow non-blocking wake errors
          }
        },
      },
    });

    // Sweep any stranded pending approval / sending draft cards on cold boot
    try {
      const bootAgentIds = new Set<string>(this.agentOwners.keys());
      const rawAgentsDir = path.join(this.deps.config.cursorScratchDir, "agents");
      if (fs.existsSync(rawAgentsDir)) {
        for (const dirName of fs.readdirSync(rawAgentsDir)) {
          if (dirName) bootAgentIds.add(dirName);
        }
      }
      if (bootAgentIds.size > 0) {
        this.approvalsDraftsController.sweepStrandedCards([...bootAgentIds]);
      }
    } catch {
      // Non-fatal boot sweep guard
    }

    this.reactionsController = registerReactionsController(registerUnary, {
      ledgerDb: this.deps.ledgerDb,
      watchHub: this.deps.watchHub,
      host: this.deps.host,
      flushAgentPublisher: (agentId: string) => this.flushAgentPublisherDrained(agentId),
      isRoomAgent: (agentId: string) => this.groupRooms.isRoomAgentId(agentId),
      assertAgentAccess: (agentId: string, principal: AuthenticatedPrincipal) => {
        const checkedId = assertKnownOrOwnedAgent(agentId, principal, {
          requireExistingForOwner: false,
        });
        const owner = this.getBoundOwnerForAgent(checkedId);
        return {
          isOwner: owner === undefined || owner === String(principal.userId),
        };
      },
    });

    // -------------------------------------------------------------------------
    // 8. Safe Read-Only & Telemetry Empty-Message Fallbacks Across Auxiliary Services
    //    (Prevents Unimplemented banners on unused Dashboard/Settings/Analytics tabs)
    // -------------------------------------------------------------------------
    const SAFE_EMPTY_FALLBACK_PREFIX = /^(?:Get|List|Check|Is|Has|Should|Fetch|Count|Report|Record|Track|Log|Ping)/;
    for (const [svcName, svcDesc] of AISERVER_V1_SERVICES_BY_TYPE_NAME.entries()) {
      for (const methodDesc of Object.values(svcDesc.methods)) {
        const fullKey = `${svcName}/${methodDesc.name}`;
        if (unary[fullKey] || methodDesc.kind !== MethodKind.Unary) {
          continue;
        }
        const isAnalyticsOrTelemetry =
          svcName === "aiserver.v1.AnalyticsService" || /^(?:Report|Record|Track|Log)/.test(methodDesc.name);
        if (isAnalyticsOrTelemetry) {
          unary[fullKey] = async (_req, ctx) => new ctx.method.O();
        } else if (SAFE_EMPTY_FALLBACK_PREFIX.test(methodDesc.name)) {
          unary[fullKey] = async (_req, ctx) => {
            this.requireAuth(ctx);
            return new ctx.method.O();
          };
        }
      }
    }

    return dispatcherObj;
  }

  public async ensureDefaultMainAgentForPrincipal(
    principal: AuthenticatedPrincipal,
  ): Promise<{ agentId: string; outcome: number }> {
    return await this.withAgentCreateLock([`__ensure_main_user__:${principal.userId}`], async () => {
      const existing = await this.listRawHostAgents();
      const ownedNonRooms = existing.filter(
        (a) =>
          !isRoomRawHostAgent(a) &&
          this.canUserAccessAgent(principal.userId, String(a?.id ?? a?.agentId ?? "")),
      );
      const currentMainId = this.getMainAgentIdForUser(principal.userId);
      if (
        currentMainId &&
        ownedNonRooms.some((a) => String(a?.id ?? a?.agentId ?? "") === currentMainId)
      ) {
        this.ensurePrincipalWorkerForAgent(currentMainId, principal);
        if (!this.getUserRuntimeSettings(principal.userId).initialDefaultMainSeeded) {
          this.mutateUserRuntimeSettings(principal.userId, (s) => {
            s.initialDefaultMainSeeded = true;
          });
          this.saveState();
        }
        return {
          agentId: currentMainId,
          outcome: ENSURE_MAIN_OUTCOME_HAS_MAIN_AGENT,
        };
      }
      if (ownedNonRooms.length > 0) {
        const firstId = String(ownedNonRooms[0].id ?? ownedNonRooms[0].agentId);
        this.ensurePrincipalWorkerForAgent(firstId, principal);
        this.setMainAgentIdForUser(principal.userId, firstId);
        this.mutateUserRuntimeSettings(principal.userId, (s) => {
          s.initialDefaultMainSeeded = true;
        });
        this.saveState();
        return {
          agentId: firstId,
          outcome: ENSURE_MAIN_OUTCOME_HAS_MAIN_AGENT,
        };
      }

      this.ensurePrincipalWorkerForAgent(undefined, principal);

      const tm = this.deps.host.sandHost.transcript as any;
      const createAgentFn =
        typeof tm?.createBackgroundAgent === "function"
          ? tm.createBackgroundAgent.bind(tm)
          : this.deps.host.sandHost.transcript.createAgent.bind(this.deps.host.sandHost.transcript);
      const created = await createAgentFn(
        {
          name: "Grok Bot",
          description: "Primary self-hosted temporal assistant",
        },
        "user",
        {
          harness: "temporal",
          isIntroductionSuppressed: true,
          isKickstartRequested: false,
        },
      );
      const newId = String(created.agent.id);
      this.ensurePrincipalWorkerForAgent(newId, principal, { isCreate: true });
      this.setMainAgentIdForUser(principal.userId, newId);
      this.mutateUserRuntimeSettings(principal.userId, (s) => {
        s.initialDefaultMainSeeded = true;
        if (s.pinnedAgentIds.length === 0) {
          s.pinnedAgentIds = [newId];
          s.autoPinnedMainAgentId = newId;
          s.updatedAtMs = Date.now();
        } else if (!s.pinnedAgentIds.includes(newId)) {
          s.pinnedAgentIds = [...s.pinnedAgentIds, newId];
          s.updatedAtMs = Date.now();
        }
      });
      this.saveState();

      const seedRequestId = crypto.randomUUID();
      const seedTs0 = Date.now();
      await this.appendSeedEntryToHostAndLedger(newId, {
        kind: "send-message",
        id: "tbs0",
        message: {
          type: "text",
          content:
            "Hi! I'm Grok Bot. Glad to be on your team! Let's figure out how I can be most useful to you.",
        },
        timestampMs: seedTs0,
        requestId: seedRequestId,
        seq: 1,
      });
      await this.formsWidgetsCardTools.emitWidgetCard({
        agentId: newId,
        entryId: "tbs1",
        requestId: seedRequestId,
        timestampMs: seedTs0 + 1,
        widget: {
          prompt: "What would you like me to help with most?",
          options: [
            {
              label: "Email and messages",
              value: "Help me stay on top of my email and messages",
            },
            {
              label: "Calendar and scheduling",
              value: "Help me manage my calendar and scheduling",
            },
            {
              label: "Research and writing",
              value: "Help me with research and writing",
            },
            {
              label: "Shopping, travel and errands",
              value: "Help me with shopping, travel and errands",
            },
            {
              label: "Keeping up with X",
              value: "Help me keep up with X: news, accounts and posts",
            },
          ],
          allowCustom: true,
        },
      });
      this.syncAgentPreviewClientState(newId, principal.userId);

      const protoAgent = await this.getMappedAgentOrThrow(newId, principal);
      const nowChanged = Date.now();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED,
        agentId: newId,
        changedAtMs: nowChanged,
        agent: protoAgent,
        ownerUserId: principal.userId,
      });
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED,
        agentId: newId,
        changedAtMs: nowChanged,
        ownerUserId: principal.userId,
      });

      return {
        agentId: newId,
        outcome: ENSURE_MAIN_OUTCOME_CREATED,
      };
    });
  }

  public async close(): Promise<void> {
    this.adapterClosed = true;
    this.deps.auth.setOnInteractiveSessionIssued?.(undefined);
    for (const wake of [...this.pendingKickstartWakeResolvers]) {
      try {
        wake();
      } catch {}
    }
    this.pendingKickstartWakeResolvers.clear();
    if (this.pendingKickstartTasks.size > 0) {
      await Promise.allSettled([...this.pendingKickstartTasks]);
    }
    try {
      this.approvalsDraftsController?.dispose();
    } catch {}
    try {
      await this.routinesController?.close();
    } catch {}
    try {
      this.memoryController?.close();
    } catch {}
    try {
      this.ftsSearchController?.close();
    } catch {}
  }
}
