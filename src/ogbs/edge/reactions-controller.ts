import crypto from "node:crypto";

import type {
  BridgeRegistrableTool,
  McpCallToolResult,
} from "../acp/internal-mcp-tool-bridge.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import {
  ConnectRpcError,
  type ConnectHandlerContext,
} from "../proto/connect-framing.ts";
import {
  MAX_LIST_TRANSCRIPT_LIMIT,
  normalizeGrokBotSessionId,
  type LedgerTranscriptEntryRecord,
  type ServerTranscriptLedgerDb,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";

export const SAND_REACTION_SELF = "me" as const;
export const SAND_REACTION_AGENT = "agent" as const;
export const SAND_REACT_TO_MESSAGE_TOOL_NAME = "ReactToMessage" as const;

export const DEFAULT_QUICK_REACTION_EMOJIS = [
  "👍",
  "👎",
  "❤️",
  "😂",
  "🎉",
] as const;

export const MESSAGE_ADDRESS_EXACT = /^t(?:\d+u(?:a\d+)?|(?:\d+|b)[as]\d+)$/;

export const REACTABLE_TRANSCRIPT_ENTRY_KINDS = Object.freeze([
  "message",
  "send-message",
  "user-attachment",
] as const);

export type ReactableTranscriptEntryKind =
  (typeof REACTABLE_TRANSCRIPT_ENTRY_KINDS)[number];

const REACTABLE_KIND_SET: ReadonlySet<string> = new Set<string>(
  REACTABLE_TRANSCRIPT_ENTRY_KINDS,
);

export interface SandMessageReaction {
  readonly emoji: string;
  readonly by: string;
  readonly name?: string;
}

export type SandFeedbackEntryState = "prompt" | "improve" | "voted";
export type SandFeedbackSentiment = "up" | "down";

export interface SandFeedbackTranscriptEntry {
  readonly id: string;
  readonly kind: "feedback";
  readonly requestId: string;
  readonly state: SandFeedbackEntryState;
  readonly sentiment?: SandFeedbackSentiment;
  readonly type?: "meeting" | "page";
  readonly meetingId?: string;
  readonly canvasId?: string;
  readonly timestampMs: number;
}

export interface FeedbackReportAuditRecord {
  readonly reportId: string;
  readonly userId: number;
  readonly authId: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly entryId?: string;
  readonly requestId: string;
  readonly sentiment: "UNSPECIFIED" | "UP" | "DOWN" | "RETRACTED";
  readonly categories: readonly string[];
  readonly comment?: string;
  readonly canonicalModelName?: string;
  readonly source: "UNSPECIFIED" | "IDE" | "GLASS" | "SAND";
  readonly variant: "UNSPECIFIED" | "PROMINENT" | "INLINE";
  readonly recordedAtMs: number;
}

/**
 * Minimal unary route registrar matching `GrokBotServiceAdapter.createDispatcher()`'s `registerUnary`.
 */
export type RegisterConnectUnaryMethod = (
  serviceFullName: string,
  methodName: string,
  handler: (
    req: any,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options?: { allowUnauthenticated?: boolean },
) => void;

export interface ReactionsControllerDeps {
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub?: WatchGrokBotTranscriptsHub;
  readonly host?: BootedOpenSandHost;
  /**
   * Enforces tenant RBAC for `agentId` (throws `ConnectRpcError.permissionDenied` or `notFound`).
   * Also returns whether the caller is the primary owner of `agentId` (`true` -> `by = "me"`,
   * `false` -> `by = principal.authId`).
   */
  readonly assertAgentAccess: (
    agentId: string,
    principal: AuthenticatedPrincipal,
  ) => { isOwner: boolean } | void;
  /**
   * Optional hook to drain `TranscriptEntryPublisher` after mutating `SandAgentDb`
   * (wired to `GrokBotServiceAdapter.flushAgentPublisherDrained`).
   */
  readonly flushAgentPublisher?: (agentId: string) => Promise<void>;
  /**
   * Optional check returning `true` when `agentId` is a multi-bot room (`GROK_BOT_AGENT_KIND_ROOM`).
   */
  readonly isRoomAgent?: (agentId: string) => boolean;
  /**
   * When `true` (default `false`), adding a user reaction to an assistant message on an idle 1:1
   * agent triggers `e4c9fc7`'s hidden reaction wake prompt (`resumeWithHiddenPrompt`).
   */
  readonly enableReactionWakePrompt?: boolean;
  /** Optional sink notified whenever a `VoteGrokBotFeedback` or `ReportAgentFeedback` record is stored. */
  readonly onFeedbackReport?: (
    record: FeedbackReportAuditRecord,
  ) => void | Promise<void>;
  /** Optional deterministic clock for unit tests. */
  readonly now?: () => number;
  /** Cap on retained in-memory `FeedbackReportAuditRecord` entries (default `500`). */
  readonly maxAuditRecords?: number;
}

export interface ApplyAgentReactionInput {
  /** Target conversation ID (1:1 `agentId` or multi-bot `roomId`). */
  readonly conversationAgentId: string;
  /** Reacting bot's `agentId` (used for `reaction.by` and room self-reaction guard). */
  readonly actorAgentId: string;
  /** Optional reacting bot display name (populated onto `reaction.name` in multi-bot rooms). */
  readonly actorDisplayName?: string;
  /** `[t0u]`-style message address (with or without brackets) or exact `entryId`. */
  readonly messageAddress: string;
  /** Unicode emoji string (`1..16` UTF-16 code units after trimming). */
  readonly emoji: string;
  /** Optional session alias (`""` / `"default"`). */
  readonly sessionId?: string;
  /** Whether the turn is executing inside a multi-bot room (`false` = 1:1 user-entry-only rule). */
  readonly isGroupRoom?: boolean;
}

export type ApplyAgentReactionResult =
  | {
      readonly ok: true;
      readonly added: boolean;
      readonly entryId: string;
      readonly normalizedAddress: string;
      readonly emoji: string;
      readonly record: LedgerTranscriptEntryRecord;
      readonly toolResultText: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_address"
        | "invalid_emoji"
        | "entry_not_found"
        | "forbidden_target";
      readonly toolResultText: string;
    };

export interface AppendFeedbackPromptInput {
  readonly agentId: string;
  readonly requestId: string;
  readonly sessionId?: string;
  readonly entryId?: string;
  readonly type?: "meeting" | "page";
  readonly meetingId?: string;
  readonly canvasId?: string;
  readonly timestampMs?: number;
}

export interface BuildReactToMessageMcpToolOptions {
  readonly conversationAgentId: string;
  readonly actorAgentId: string;
  readonly actorDisplayName?: string;
  readonly sessionId?: string;
  readonly isGroupRoom?: boolean;
  readonly offerEndTurn?: boolean;
  readonly onEndTurnRequested?: () => void;
  readonly getBlockReason?: () => string | undefined;
}

export interface ReactionsController {
  /** Unary ConnectRPC handler for `aiserver.v1.GrokBotService/ReactToGrokBotMessage`. */
  handleReactToGrokBotMessage(
    req: unknown,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Promise<{ refusal?: { failureCode: string; message: string } }>;

  /** Unary ConnectRPC handler for `aiserver.v1.GrokBotService/VoteGrokBotFeedback`. */
  handleVoteGrokBotFeedback(
    req: unknown,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Promise<{ refusal?: { failureCode: string; message: string } }>;

  /** Unary ConnectRPC handler for `aiserver.v1.AiService/ReportAgentFeedback`. */
  handleReportAgentFeedback(
    req: unknown,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Promise<Record<string, never>>;

  /**
   * Programmatic entry point for Agent `ReactToMessage` tool calls (both Path B `InternalMcpToolBridge`
   * and Path A transport hooks), enforcing 1:1 user-only vs. room non-self target rules and `1.17.0`
   * single-slot-per-reactor toggle-or-replace semantics.
   */
  applyAgentReaction(
    input: ApplyAgentReactionInput,
  ): Promise<ApplyAgentReactionResult>;

  /**
   * Builds a `BridgeRegistrableTool` (`name: "ReactToMessage"`) ready to be mounted in
   * `InternalMcpToolBridge` / `AcpSandRunner` per-turn toolsets.
   */
  createReactToMessageMcpTool(
    options: BuildReactToMessageMcpToolOptions,
  ): BridgeRegistrableTool;

  /**
   * Appends an initial `kind: "feedback"` (`state: "prompt"`, `id: fb-${requestId}`) entry into
   * `SandAgentDb` (when present) and `ServerTranscriptLedgerDb` (idempotent on `entryId`).
   */
  appendFeedbackPrompt(
    input: AppendFeedbackPromptInput,
  ): Promise<LedgerTranscriptEntryRecord | undefined>;

  /** Returns recorded feedback audit records (newest last) for diagnostics and E2E assertions. */
  listFeedbackAuditRecords(filter?: {
    agentId?: string;
    requestId?: string;
  }): readonly FeedbackReportAuditRecord[];
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeReactionsList(
  raw: readonly unknown[] | undefined,
): SandMessageReaction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const clean: SandMessageReaction[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const emoji = typeof rec.emoji === "string" ? rec.emoji.trim() : "";
    const by = typeof rec.by === "string" ? rec.by.trim() : "";
    if (emoji.length === 0 || by.length === 0) {
      continue;
    }
    const name =
      typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim()
        : undefined;
    clean.push(name !== undefined ? { emoji, by, name } : { emoji, by });
  }
  return clean;
}

/**
 * Pure helper implementing `1.17.0` single-slot-per-reactor toggle-or-replace semantics.
 * Returns `undefined` when no reactions remain so callers omit `"reactions"` from JSON `body`.
 */
export function applySingleSlotReactionToggle(
  existing: readonly SandMessageReaction[] | undefined,
  input: {
    readonly emoji: string;
    readonly by: string;
    readonly name?: string;
    readonly matchesReactor?: (candidateBy: string) => boolean;
  },
): { readonly next: SandMessageReaction[] | undefined; readonly added: boolean } {
  const trimmedEmoji = input.emoji.trim();
  const trimmedBy = input.by.trim();
  const trimmedName =
    typeof input.name === "string" && input.name.trim().length > 0
      ? input.name.trim()
      : undefined;
  const matches =
    input.matchesReactor ?? ((candidateBy: string) => candidateBy === trimmedBy);

  const sanitized = sanitizeReactionsList(existing);

  let currentReactorEmoji: string | undefined;
  for (const r of sanitized) {
    if (matches(r.by)) {
      currentReactorEmoji = r.emoji;
    }
  }

  const hadSameEmoji = currentReactorEmoji === trimmedEmoji;
  const filtered = sanitized.filter((r) => !matches(r.by));

  if (!hadSameEmoji) {
    filtered.push(
      trimmedName !== undefined
        ? { emoji: trimmedEmoji, by: trimmedBy, name: trimmedName }
        : { emoji: trimmedEmoji, by: trimmedBy },
    );
    return { next: filtered, added: true };
  }

  return {
    next: filtered.length > 0 ? filtered : undefined,
    added: false,
  };
}

/**
 * Strips optional surrounding `[...]` brackets and whitespace from an LLM-supplied message address.
 */
export function normalizeMessageAddress(rawAddress: string): string {
  if (typeof rawAddress !== "string") {
    return "";
  }
  let trimmed = rawAddress.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isUserMessageEntry(entry: Record<string, unknown>): boolean {
  return (
    (entry.kind === "message" && entry.role === "user") ||
    entry.kind === "user-attachment"
  );
}

function extractQuotableEntryText(entry: Record<string, unknown>): string {
  if (entry.kind === "message") {
    return typeof entry.content === "string" ? entry.content : "";
  }
  if (entry.kind === "send-message") {
    const msg = entry.message;
    if (msg && typeof msg === "object" && !Array.isArray(msg)) {
      const msgObj = msg as Record<string, unknown>;
      if (msgObj.type === "text" && typeof msgObj.content === "string") {
        return msgObj.content;
      }
      if (
        msgObj.type === "widget" &&
        msgObj.widget &&
        typeof msgObj.widget === "object"
      ) {
        const prompt = (msgObj.widget as Record<string, unknown>).prompt;
        return typeof prompt === "string" ? prompt : "";
      }
    }
  }
  return "";
}

export function buildReactionWakePrompt(args: {
  readonly entry: Record<string, unknown>;
  readonly emoji: string;
}): string | undefined {
  const { entry, emoji } = args;
  if (isUserMessageEntry(entry)) {
    return undefined;
  }
  const normalized = extractQuotableEntryText(entry).replace(/\s+/g, " ").trim();
  const fallbackId =
    typeof entry.id === "string" && entry.id.length > 0 ? entry.id : "message";
  const quote =
    normalized.length === 0
      ? fallbackId
      : normalized.length > 80
        ? `${normalized.slice(0, 80)}\u2026`
        : normalized;
  return `[The user reacted ${emoji} to your message: "${quote}". You don't need to reply; act on it only if it's useful (e.g. acknowledge, adjust, or continue).]`;
}

function parseJsonBodyObject(
  bytes: Uint8Array,
): Record<string, unknown> | undefined {
  try {
    const raw = textDecoder.decode(bytes);
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed body JSON
  }
  return undefined;
}

type NormalizedFeedbackVoteAction = 1 | 2 | 3 | 4;

function parseFeedbackVoteAction(
  raw: unknown,
): NormalizedFeedbackVoteAction | undefined {
  if (typeof raw === "number") {
    if (raw === 1 || raw === 2 || raw === 3 || raw === 4) {
      return raw;
    }
    return undefined;
  }
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase();
    if (upper === "1" || upper === "UP" || upper === "GROK_BOT_FEEDBACK_ACTION_UP") {
      return 1;
    }
    if (
      upper === "2" ||
      upper === "DOWN" ||
      upper === "GROK_BOT_FEEDBACK_ACTION_DOWN"
    ) {
      return 2;
    }
    if (
      upper === "3" ||
      upper === "SUBMIT" ||
      upper === "GROK_BOT_FEEDBACK_ACTION_SUBMIT"
    ) {
      return 3;
    }
    if (
      upper === "4" ||
      upper === "REVERT" ||
      upper === "GROK_BOT_FEEDBACK_ACTION_REVERT"
    ) {
      return 4;
    }
  }
  return undefined;
}

function parseReportSentiment(
  raw: unknown,
): FeedbackReportAuditRecord["sentiment"] {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "UP";
      case 2:
        return "DOWN";
      case 3:
        return "RETRACTED";
      default:
        return "UNSPECIFIED";
    }
  }
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase().replace(/^SENTIMENT_/, "");
    if (upper === "UP" || upper === "1") return "UP";
    if (upper === "DOWN" || upper === "2") return "DOWN";
    if (upper === "RETRACTED" || upper === "3") return "RETRACTED";
  }
  return "UNSPECIFIED";
}

function parseReportSource(raw: unknown): FeedbackReportAuditRecord["source"] {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "IDE";
      case 2:
        return "GLASS";
      case 3:
        return "SAND";
      default:
        return "UNSPECIFIED";
    }
  }
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase().replace(/^SOURCE_/, "");
    if (upper === "IDE" || upper === "1") return "IDE";
    if (upper === "GLASS" || upper === "2") return "GLASS";
    if (upper === "SAND" || upper === "3") return "SAND";
  }
  return "UNSPECIFIED";
}

function parseReportVariant(raw: unknown): FeedbackReportAuditRecord["variant"] {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "PROMINENT";
      case 2:
        return "INLINE";
      default:
        return "UNSPECIFIED";
    }
  }
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase().replace(/^VARIANT_/, "");
    if (upper === "PROMINENT" || upper === "1") return "PROMINENT";
    if (upper === "INLINE" || upper === "2") return "INLINE";
  }
  return "UNSPECIFIED";
}

function sanitizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        result.push(trimmed);
      }
    }
  }
  return result;
}

/**
 * Instantiates a standalone `ReactionsController` without attaching unary routes.
 */
export function createReactionsController(
  deps: ReactionsControllerDeps,
): ReactionsController {
  const now = deps.now ?? (() => Date.now());
  const maxAuditRecords = Math.max(1, deps.maxAuditRecords ?? 500);
  const auditRecords: FeedbackReportAuditRecord[] = [];
  const streamLocks = new Map<string, Promise<void>>();

  // Reference watchHub to keep explicit parity when supplied by caller
  void deps.watchHub;

  const withStreamLock = async <T>(
    agentId: string,
    canonicalSessionId: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const key = `${agentId}\u0000${canonicalSessionId}`;
    const prev = streamLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    streamLocks.set(key, tail);

    await prev;
    try {
      return await work();
    } finally {
      release();
      if (streamLocks.get(key) === tail) {
        streamLocks.delete(key);
      }
    }
  };

  const findEntryInLedger = (
    agentId: string,
    canonicalSessionId: string,
    targetEntryId: string,
  ): LedgerTranscriptEntryRecord | undefined => {
    const generation = deps.ledgerDb.getCurrentGeneration(
      agentId,
      canonicalSessionId,
    );
    let beforeSeq: bigint | undefined;
    for (let pageIdx = 0; pageIdx < 64; pageIdx++) {
      const page = deps.ledgerDb.listTranscriptEntries({
        agentId,
        sessionId: canonicalSessionId,
        generation,
        limit: MAX_LIST_TRANSCRIPT_LIMIT,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      });
      for (const row of page.entries) {
        if (row.entryId === targetEntryId) {
          return {
            agentId,
            sessionId: canonicalSessionId,
            generation: page.generation,
            seq: row.seq,
            updatedSeq: row.updatedSeq,
            entryId: row.entryId,
            entryKind: row.entryKind,
            body: row.body,
            bodyOmitted: false,
            taskNumbers: row.taskNumbers,
          };
        }
      }
      if (page.nextBeforeSeq === undefined) {
        break;
      }
      beforeSeq = page.nextBeforeSeq;
    }
    return undefined;
  };

  const drainHostPublisher = async (agentId: string): Promise<void> => {
    if (deps.flushAgentPublisher) {
      await deps.flushAgentPublisher(agentId);
      return;
    }
    if (!deps.host) {
      return;
    }
    const pubExt = (deps.host.extensions as any)?.api?.("transcript-publish");
    if (pubExt && typeof pubExt.flushAgent === "function") {
      for (let attempt = 0; attempt < 12; attempt++) {
        const state = await pubExt.flushAgent(agentId);
        if (state !== "dirty") {
          return;
        }
        await sleepMs(5);
      }
      return;
    }
    if (typeof deps.host.flushTranscriptPublisher === "function") {
      await deps.host.flushTranscriptPublisher(agentId);
    }
  };

  const syncMutateSandAgentDb = async (
    agentId: string,
    canonicalSessionId: string,
    entryId: string,
    transform: (prev: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<boolean> => {
    if (!deps.host || canonicalSessionId !== "") {
      return false;
    }
    const tm = (deps.host.sandHost as any)?.transcript;
    if (!tm) {
      return false;
    }
    let touched = false;
    const activeSession =
      tm?.sessions?.activeSession?.id === agentId
        ? tm.sessions.activeSession
        : undefined;
    const liveSession =
      activeSession ?? tm?.sessions?.liveSessions?.get?.(agentId);

    if (
      liveSession?.db &&
      typeof liveSession.db.updateTranscriptEntry === "function"
    ) {
      try {
        const updated = liveSession.db.updateTranscriptEntry(
          entryId,
          (prev: Record<string, unknown>) => transform(prev),
        );
        if (updated != null) {
          touched = true;
        }
      } catch {
        // Non-fatal if entry only exists in ServerTranscriptLedgerDb
      }
    }

    if (activeSession && Array.isArray(activeSession.entries)) {
      const idx = activeSession.entries.findIndex(
        (e: any) => e && typeof e === "object" && e.id === entryId,
      );
      if (idx >= 0) {
        activeSession.entries[idx] = transform(activeSession.entries[idx]);
        touched = true;
      }
    }

    if (touched) {
      await drainHostPublisher(agentId);
    }
    return touched;
  };

  const commitInPlaceMutation = async (
    existing: LedgerTranscriptEntryRecord,
    transform: (prev: Record<string, unknown>) => Record<string, unknown>,
    nextBodyObj: Record<string, unknown>,
  ): Promise<LedgerTranscriptEntryRecord> => {
    const beforeUpdatedSeq = existing.updatedSeq;
    const nextBodyBytes = textEncoder.encode(JSON.stringify(nextBodyObj));

    const touchedSandDb = await syncMutateSandAgentDb(
      existing.agentId,
      existing.sessionId,
      existing.entryId,
      transform,
    );

    if (touchedSandDb) {
      const afterDrain = findEntryInLedger(
        existing.agentId,
        existing.sessionId,
        existing.entryId,
      );
      if (
        afterDrain &&
        afterDrain.seq === existing.seq &&
        afterDrain.updatedSeq > beforeUpdatedSeq &&
        Buffer.compare(
          Buffer.from(afterDrain.body),
          Buffer.from(nextBodyBytes),
        ) === 0
      ) {
        return afterDrain;
      }
    }

    return deps.ledgerDb.appendOrUpdateEntry({
      agentId: existing.agentId,
      sessionId: existing.sessionId,
      generation: existing.generation,
      seq: existing.seq,
      entryId: existing.entryId,
      entryKind: existing.entryKind,
      body: nextBodyBytes,
      taskNumbers: existing.taskNumbers,
    });
  };

  const recordAudit = async (
    record: FeedbackReportAuditRecord,
  ): Promise<void> => {
    auditRecords.push(record);
    while (auditRecords.length > maxAuditRecords) {
      auditRecords.shift();
    }
    if (deps.onFeedbackReport) {
      await deps.onFeedbackReport(record);
    }
  };

  const controller: ReactionsController = {
    async handleReactToGrokBotMessage(req, principal) {
      const r = (req && typeof req === "object" ? req : {}) as Record<
        string,
        unknown
      >;
      const agentId = String(r.agentId ?? r.agent_id ?? "").trim();
      const entryId = String(r.entryId ?? r.entry_id ?? "").trim();
      const rawEmoji = typeof r.emoji === "string" ? r.emoji : "";
      const rawSessionId =
        typeof r.sessionId === "string"
          ? r.sessionId
          : typeof r.session_id === "string"
            ? r.session_id
            : "";

      if (agentId.length === 0 || entryId.length === 0) {
        throw ConnectRpcError.invalidArgument(
          "ReactToGrokBotMessage requires non-empty agent_id and entry_id",
        );
      }

      const access = deps.assertAgentAccess(agentId, principal);
      const isOwner =
        access && typeof access === "object" && "isOwner" in access
          ? Boolean(access.isOwner)
          : true;
      const reactorBy = isOwner
        ? SAND_REACTION_SELF
        : principal.authId || SAND_REACTION_SELF;

      const trimmedEmoji = rawEmoji.trim();
      if (trimmedEmoji.length === 0 || trimmedEmoji.length > 32) {
        return {
          refusal: {
            failureCode: "invalid_emoji",
            message: "Emoji must be a non-empty emoji string",
          },
        };
      }

      const canonicalSessionId = normalizeGrokBotSessionId(rawSessionId);

      const outcome = await withStreamLock(
        agentId,
        canonicalSessionId,
        async () => {
          const existing = findEntryInLedger(
            agentId,
            canonicalSessionId,
            entryId,
          );
          if (!existing) {
            return {
              refusal: {
                failureCode: "entry_not_found",
                message: "Target message entry was not found",
              },
            } as const;
          }

          const bodyObj = parseJsonBodyObject(existing.body);
          const effectiveKind =
            typeof bodyObj?.kind === "string"
              ? bodyObj.kind
              : existing.entryKind;

          if (!bodyObj || !REACTABLE_KIND_SET.has(effectiveKind)) {
            return {
              refusal: {
                failureCode: "invalid_reaction_target",
                message: "Reactions are only supported on message entries",
              },
            } as const;
          }

          const matchesReactor = isOwner
            ? (candidateBy: string) =>
                candidateBy === SAND_REACTION_SELF ||
                (Boolean(principal.authId) &&
                  candidateBy === principal.authId)
            : (candidateBy: string) => candidateBy === reactorBy;

          const transform = (
            prev: Record<string, unknown>,
          ): Record<string, unknown> => {
            const { next } = applySingleSlotReactionToggle(
              Array.isArray(prev.reactions)
                ? (prev.reactions as SandMessageReaction[])
                : undefined,
              {
                emoji: trimmedEmoji,
                by: reactorBy,
                matchesReactor,
              },
            );
            const copy: Record<string, unknown> = { ...prev };
            if (next !== undefined) {
              copy.reactions = next;
            } else {
              delete copy.reactions;
            }
            return copy;
          };

          const toggleRes = applySingleSlotReactionToggle(
            Array.isArray(bodyObj.reactions)
              ? (bodyObj.reactions as SandMessageReaction[])
              : undefined,
            {
              emoji: trimmedEmoji,
              by: reactorBy,
              matchesReactor,
            },
          );
          const nextBodyObj: Record<string, unknown> = { ...bodyObj };
          if (toggleRes.next !== undefined) {
            nextBodyObj.reactions = toggleRes.next;
          } else {
            delete nextBodyObj.reactions;
          }

          await commitInPlaceMutation(existing, transform, nextBodyObj);

          return {
            added: toggleRes.added,
            beforeBody: bodyObj,
          } as const;
        },
      );

      if ("refusal" in outcome && outcome.refusal) {
        return { refusal: outcome.refusal };
      }

      if (
        "added" in outcome &&
        outcome.added &&
        isOwner &&
        deps.enableReactionWakePrompt === true &&
        !deps.isRoomAgent?.(agentId)
      ) {
        const wakePrompt = buildReactionWakePrompt({
          entry: outcome.beforeBody,
          emoji: trimmedEmoji,
        });
        const tm = (deps.host?.sandHost as any)?.transcript;
        if (
          wakePrompt &&
          typeof tm?.boxHandoff?.resumeWithHiddenPrompt === "function"
        ) {
          void Promise.resolve(
            tm.boxHandoff.resumeWithHiddenPrompt(
              agentId,
              wakePrompt,
              "resume_after_reaction_failed",
            ),
          ).catch(() => {});
        }
      }

      return {};
    },

    async handleVoteGrokBotFeedback(req, principal) {
      const r = (req && typeof req === "object" ? req : {}) as Record<
        string,
        unknown
      >;
      const agentId = String(r.agentId ?? r.agent_id ?? "").trim();
      const entryId = String(r.entryId ?? r.entry_id ?? "").trim();
      const action = parseFeedbackVoteAction(r.action);
      const categories = sanitizeStringArray(r.categories);
      const rawComment =
        typeof r.comment === "string" && r.comment.length > 0
          ? r.comment
          : undefined;
      const rawSessionId =
        typeof r.sessionId === "string"
          ? r.sessionId
          : typeof r.session_id === "string"
            ? r.session_id
            : "";

      if (agentId.length === 0 || entryId.length === 0) {
        throw ConnectRpcError.invalidArgument(
          "VoteGrokBotFeedback requires non-empty agent_id and entry_id",
        );
      }
      if (action === undefined) {
        throw ConnectRpcError.invalidArgument(
          "VoteGrokBotFeedback requires a valid action",
        );
      }

      deps.assertAgentAccess(agentId, principal);

      const canonicalSessionId = normalizeGrokBotSessionId(rawSessionId);

      const outcome = await withStreamLock(
        agentId,
        canonicalSessionId,
        async () => {
          const existing = findEntryInLedger(
            agentId,
            canonicalSessionId,
            entryId,
          );
          const bodyObj = existing
            ? parseJsonBodyObject(existing.body)
            : undefined;
          const effectiveKind =
            typeof bodyObj?.kind === "string"
              ? bodyObj.kind
              : existing?.entryKind;

          if (!existing || !bodyObj || effectiveKind !== "feedback") {
            return {
              refusal: {
                failureCode: "feedback_target_unavailable",
                message: "Feedback prompt is no longer available",
              },
            } as const;
          }

          const computeTransition = (prev: Record<string, unknown>) => {
            const prevSentiment: SandFeedbackSentiment | undefined =
              prev.sentiment === "up" || prev.sentiment === "down"
                ? prev.sentiment
                : undefined;
            const isMeeting = prev.type === "meeting";

            let nextState: SandFeedbackEntryState;
            let nextSentiment: SandFeedbackSentiment | undefined;
            let auditSentiment: FeedbackReportAuditRecord["sentiment"];

            switch (action) {
              case 1: {
                // GROK_BOT_FEEDBACK_ACTION_UP
                nextState = "voted";
                nextSentiment = "up";
                auditSentiment = "UP";
                break;
              }
              case 2: {
                // GROK_BOT_FEEDBACK_ACTION_DOWN
                nextState = isMeeting ? "voted" : "improve";
                nextSentiment = "down";
                auditSentiment = "DOWN";
                break;
              }
              case 3: {
                // GROK_BOT_FEEDBACK_ACTION_SUBMIT
                nextState = "voted";
                nextSentiment = prevSentiment ?? "down";
                auditSentiment = nextSentiment === "up" ? "UP" : "DOWN";
                break;
              }
              case 4: {
                // GROK_BOT_FEEDBACK_ACTION_REVERT
                nextState = "prompt";
                nextSentiment = undefined;
                auditSentiment = "RETRACTED";
                break;
              }
            }

            const copy: Record<string, unknown> = {
              ...prev,
              state: nextState,
            };
            if (nextSentiment !== undefined) {
              copy.sentiment = nextSentiment;
            } else {
              delete copy.sentiment;
            }
            return { copy, auditSentiment };
          };

          const { copy: nextBodyObj, auditSentiment } =
            computeTransition(bodyObj);
          const transform = (prev: Record<string, unknown>) =>
            computeTransition(prev).copy;

          await commitInPlaceMutation(existing, transform, nextBodyObj);

          const requestId =
            typeof bodyObj.requestId === "string" &&
            bodyObj.requestId.trim().length > 0
              ? bodyObj.requestId.trim()
              : entryId;

          const auditRecord: FeedbackReportAuditRecord = {
            reportId: `fbr_${crypto.randomUUID().replace(/-/g, "")}`,
            userId: principal.userId,
            authId: principal.authId,
            agentId,
            sessionId: canonicalSessionId,
            entryId,
            requestId,
            sentiment: auditSentiment,
            categories: action === 4 ? [] : categories,
            ...(action !== 4 && rawComment !== undefined
              ? { comment: rawComment }
              : {}),
            source: "SAND",
            variant: "PROMINENT",
            recordedAtMs: now(),
          };

          return { auditRecord } as const;
        },
      );

      if ("refusal" in outcome && outcome.refusal) {
        return { refusal: outcome.refusal };
      }

      await recordAudit(outcome.auditRecord);
      return {};
    },

    async handleReportAgentFeedback(req, principal) {
      if (!principal || !principal.authId) {
        throw ConnectRpcError.unauthenticated(
          "ReportAgentFeedback requires an authenticated principal",
        );
      }

      const r = (req && typeof req === "object" ? req : {}) as Record<
        string,
        unknown
      >;
      const requestId = String(r.requestId ?? r.request_id ?? "").trim();
      const sentiment = parseReportSentiment(r.sentiment);
      const categories = sanitizeStringArray(r.categories);
      const comment =
        typeof r.comment === "string" && r.comment.length > 0
          ? r.comment
          : undefined;
      const canonicalModelNameRaw =
        r.canonicalModelName ?? r.canonical_model_name;
      const canonicalModelName =
        typeof canonicalModelNameRaw === "string" &&
        canonicalModelNameRaw.trim().length > 0
          ? canonicalModelNameRaw.trim()
          : undefined;
      const source = parseReportSource(r.source);
      const variant = parseReportVariant(r.variant);

      const auditRecord: FeedbackReportAuditRecord = {
        reportId: `fbr_${crypto.randomUUID().replace(/-/g, "")}`,
        userId: principal.userId,
        authId: principal.authId,
        requestId,
        sentiment,
        categories,
        ...(comment !== undefined ? { comment } : {}),
        ...(canonicalModelName !== undefined ? { canonicalModelName } : {}),
        source,
        variant,
        recordedAtMs: now(),
      };

      await recordAudit(auditRecord);
      return {};
    },

    async applyAgentReaction(input) {
      const normalizedAddress = normalizeMessageAddress(input.messageAddress);
      if (normalizedAddress.length === 0) {
        return {
          ok: false,
          reason: "invalid_address",
          toolResultText:
            "Error: message_address must be a non-empty message address such as [t0u].",
        };
      }

      const trimmedEmoji =
        typeof input.emoji === "string" ? input.emoji.trim() : "";
      if (trimmedEmoji.length === 0 || trimmedEmoji.length > 16) {
        return {
          ok: false,
          reason: "invalid_emoji",
          toolResultText:
            "Error: emoji must be a non-empty Unicode emoji (1..16 UTF-16 code units).",
        };
      }

      const conversationAgentId = String(
        input.conversationAgentId ?? "",
      ).trim();
      if (conversationAgentId.length === 0) {
        return {
          ok: false,
          reason: "entry_not_found",
          toolResultText: "Error: conversationAgentId is empty.",
        };
      }

      const actorBy =
        String(input.actorAgentId ?? "").trim() || SAND_REACTION_AGENT;
      const actorDisplayName =
        typeof input.actorDisplayName === "string" &&
        input.actorDisplayName.trim().length > 0
          ? input.actorDisplayName.trim()
          : undefined;
      const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
      const isGroupRoom =
        input.isGroupRoom ?? Boolean(deps.isRoomAgent?.(conversationAgentId));

      return withStreamLock(
        conversationAgentId,
        canonicalSessionId,
        async () => {
          const existing = findEntryInLedger(
            conversationAgentId,
            canonicalSessionId,
            normalizedAddress,
          );
          if (!existing) {
            return {
              ok: false,
              reason: "entry_not_found",
              toolResultText: `Error: Message "${normalizedAddress}" was not found in the transcript.`,
            } as const;
          }

          const bodyObj = parseJsonBodyObject(existing.body);
          const effectiveKind =
            typeof bodyObj?.kind === "string"
              ? bodyObj.kind
              : existing.entryKind;

          if (!bodyObj || !REACTABLE_KIND_SET.has(effectiveKind)) {
            return {
              ok: false,
              reason: "forbidden_target",
              toolResultText: `Error: Entry "${normalizedAddress}" does not support emoji reactions.`,
            } as const;
          }

          if (!isGroupRoom) {
            if (!isUserMessageEntry(bodyObj)) {
              return {
                ok: false,
                reason: "forbidden_target",
                toolResultText: `Error: In 1:1 conversations, ReactToMessage may only target user messages (cannot react to "${normalizedAddress}").`,
              } as const;
            }
          } else {
            const authorObj =
              bodyObj.author &&
              typeof bodyObj.author === "object" &&
              !Array.isArray(bodyObj.author)
                ? (bodyObj.author as Record<string, unknown>)
                : undefined;
            const authorId =
              typeof authorObj?.id === "string" ? authorObj.id : undefined;

            if (bodyObj.kind === "send-message" && authorId === actorBy) {
              return {
                ok: false,
                reason: "forbidden_target",
                toolResultText: `Error: Cannot react to your own message "${normalizedAddress}".`,
              } as const;
            }
            if (
              bodyObj.kind === "message" &&
              bodyObj.role === "assistant" &&
              (authorId === actorBy || authorId === undefined)
            ) {
              return {
                ok: false,
                reason: "forbidden_target",
                toolResultText: `Error: Cannot react to your own assistant message "${normalizedAddress}".`,
              } as const;
            }
          }

          const transform = (
            prev: Record<string, unknown>,
          ): Record<string, unknown> => {
            const { next } = applySingleSlotReactionToggle(
              Array.isArray(prev.reactions)
                ? (prev.reactions as SandMessageReaction[])
                : undefined,
              {
                emoji: trimmedEmoji,
                by: actorBy,
                ...(actorDisplayName !== undefined
                  ? { name: actorDisplayName }
                  : {}),
              },
            );
            const copy: Record<string, unknown> = { ...prev };
            if (next !== undefined) {
              copy.reactions = next;
            } else {
              delete copy.reactions;
            }
            return copy;
          };

          const toggleRes = applySingleSlotReactionToggle(
            Array.isArray(bodyObj.reactions)
              ? (bodyObj.reactions as SandMessageReaction[])
              : undefined,
            {
              emoji: trimmedEmoji,
              by: actorBy,
              ...(actorDisplayName !== undefined
                ? { name: actorDisplayName }
                : {}),
            },
          );
          const nextBodyObj: Record<string, unknown> = { ...bodyObj };
          if (toggleRes.next !== undefined) {
            nextBodyObj.reactions = toggleRes.next;
          } else {
            delete nextBodyObj.reactions;
          }

          const committed = await commitInPlaceMutation(
            existing,
            transform,
            nextBodyObj,
          );

          const toolResultText = `Reacted ${trimmedEmoji} on ${normalizedAddress}. (Reactions toggle: react the same emoji again to take it back.)`;

          return {
            ok: true,
            added: toggleRes.added,
            entryId: existing.entryId,
            normalizedAddress,
            emoji: trimmedEmoji,
            record: committed,
            toolResultText,
          } as const;
        },
      );
    },

    createReactToMessageMcpTool(options) {
      const includeEndTurn = options.offerEndTurn !== false;
      const properties: Record<string, unknown> = {
        message_address: {
          type: "string",
          minLength: 1,
          description:
            "The [t0u]-style address tag of the target message (or entryId). In 1:1 chats, only user messages; in multi-bot rooms, any user or other bot message.",
        },
        emoji: {
          type: "string",
          minLength: 1,
          maxLength: 16,
          description:
            "A single common Unicode emoji to react with, e.g. 👍, ❤️, 😂, 🎉, ✅.",
        },
      };
      if (includeEndTurn) {
        properties.end_turn = {
          type: "boolean",
          description:
            "Optional. Set true when this reaction is your entire reply and no further tools or SendMessage calls are needed.",
        };
      }
      const inputSchema: Record<string, unknown> = {
        type: "object",
        properties,
        required: ["message_address", "emoji"],
        additionalProperties: false,
      };

      return {
        name: SAND_REACT_TO_MESSAGE_TOOL_NAME,
        description:
          "Add or toggle an emoji reaction on a message in the transcript.",
        parameters: inputSchema,
        inputSchema,
        execute: async (
          arg0: unknown,
          _arg1?: unknown,
          arg2?: unknown,
        ): Promise<McpCallToolResult> => {
          const blockReason = options.getBlockReason?.();
          if (blockReason) {
            return {
              content: [{ type: "text", text: blockReason }],
              isError: true,
            };
          }

          const rawArgs =
            arg2 &&
            typeof arg2 === "object" &&
            !Array.isArray(arg2) &&
            ("message_address" in arg2 ||
              "messageAddress" in arg2 ||
              "emoji" in arg2)
              ? (arg2 as Record<string, unknown>)
              : arg0 && typeof arg0 === "object" && !Array.isArray(arg0)
                ? (arg0 as Record<string, unknown>)
                : {};

          const messageAddress = String(
            rawArgs.message_address ?? rawArgs.messageAddress ?? "",
          );
          const emoji = String(rawArgs.emoji ?? "");

          const result = await controller.applyAgentReaction({
            conversationAgentId: options.conversationAgentId,
            actorAgentId: options.actorAgentId,
            ...(options.actorDisplayName !== undefined
              ? { actorDisplayName: options.actorDisplayName }
              : {}),
            messageAddress,
            emoji,
            ...(options.sessionId !== undefined
              ? { sessionId: options.sessionId }
              : {}),
            ...(options.isGroupRoom !== undefined
              ? { isGroupRoom: options.isGroupRoom }
              : {}),
          });

          if (!result.ok) {
            return {
              content: [{ type: "text", text: result.toolResultText }],
              isError: true,
            };
          }

          if (includeEndTurn && rawArgs.end_turn === true) {
            options.onEndTurnRequested?.();
          }

          return {
            content: [{ type: "text", text: result.toolResultText }],
          };
        },
      };
    },

    async appendFeedbackPrompt(input) {
      const agentId = String(input.agentId ?? "").trim();
      const requestId = String(input.requestId ?? "").trim();
      if (agentId.length === 0 || requestId.length === 0) {
        return undefined;
      }

      const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
      const entryId =
        typeof input.entryId === "string" && input.entryId.trim().length > 0
          ? input.entryId.trim()
          : `fb-${requestId}`;

      return withStreamLock(agentId, canonicalSessionId, async () => {
        const already = findEntryInLedger(agentId, canonicalSessionId, entryId);
        if (already) {
          return already;
        }

        const timestampMs = input.timestampMs ?? now();
        const feedbackEntry: SandFeedbackTranscriptEntry = {
          id: entryId,
          kind: "feedback",
          requestId,
          state: "prompt",
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(input.meetingId !== undefined
            ? { meetingId: input.meetingId }
            : {}),
          ...(input.canvasId !== undefined ? { canvasId: input.canvasId } : {}),
          timestampMs,
        };
        const bodyBytes = textEncoder.encode(JSON.stringify(feedbackEntry));

        if (deps.host && canonicalSessionId === "") {
          const tm = (deps.host.sandHost as any)?.transcript;
          const activeSession =
            tm?.sessions?.activeSession?.id === agentId
              ? tm.sessions.activeSession
              : undefined;
          const liveSession =
            activeSession ?? tm?.sessions?.liveSessions?.get?.(agentId);
          if (
            liveSession?.db &&
            typeof liveSession.db.insertTranscriptEntries === "function"
          ) {
            try {
              liveSession.db.insertTranscriptEntries([feedbackEntry]);
              if (activeSession && Array.isArray(activeSession.entries)) {
                if (
                  !activeSession.entries.some(
                    (e: any) => e && typeof e === "object" && e.id === entryId,
                  )
                ) {
                  activeSession.entries.push(feedbackEntry);
                }
              }
              await drainHostPublisher(agentId);
              const fromPublisher = findEntryInLedger(
                agentId,
                canonicalSessionId,
                entryId,
              );
              if (fromPublisher) {
                return fromPublisher;
              }
            } catch {
              // Fall back to direct ledgerDb write
            }
          }
        }

        return deps.ledgerDb.appendOrUpdateEntry({
          agentId,
          sessionId: canonicalSessionId,
          entryId,
          entryKind: "feedback",
          body: bodyBytes,
        });
      });
    },

    listFeedbackAuditRecords(filter) {
      if (!filter) {
        return [...auditRecords];
      }
      return auditRecords.filter((rec) => {
        if (filter.agentId !== undefined && rec.agentId !== filter.agentId) {
          return false;
        }
        if (
          filter.requestId !== undefined &&
          rec.requestId !== filter.requestId
        ) {
          return false;
        }
        return true;
      });
    },
  };

  return controller;
}

/**
 * Instantiates `ReactionsController` and registers:
 * - `aiserver.v1.GrokBotService/ReactToGrokBotMessage`
 * - `aiserver.v1.GrokBotService/VoteGrokBotFeedback`
 * - `aiserver.v1.AiService/ReportAgentFeedback`
 * onto the edge `registerUnary` router (overriding the generic `Report*` no-op fallback for `ReportAgentFeedback`).
 */
export function registerReactionsController(
  registerUnary: RegisterConnectUnaryMethod,
  deps: ReactionsControllerDeps,
): ReactionsController {
  const controller = createReactionsController(deps);

  registerUnary(
    "aiserver.v1.GrokBotService",
    "ReactToGrokBotMessage",
    (req, principal, ctx) =>
      controller.handleReactToGrokBotMessage(req, principal, ctx),
  );

  registerUnary(
    "aiserver.v1.GrokBotService",
    "VoteGrokBotFeedback",
    (req, principal, ctx) =>
      controller.handleVoteGrokBotFeedback(req, principal, ctx),
  );

  registerUnary(
    "aiserver.v1.AiService",
    "ReportAgentFeedback",
    (req, principal, ctx) =>
      controller.handleReportAgentFeedback(req, principal, ctx),
  );

  return controller;
}
