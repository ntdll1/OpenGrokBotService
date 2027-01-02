import crypto from "node:crypto";
import { Timestamp } from "@bufbuild/protobuf";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";
import type { ConnectHandlerContext, ConnectStreamWriter } from "../proto/connect-framing.ts";
import {
  DEFAULT_CLIENT_STATE_USER_ID,
  normalizeGrokBotSessionId,
} from "./server-transcript-ledger-db.ts";
import type {
  LedgerTranscriptDeleteRecord,
  LedgerTranscriptEntryRecord,
  PersistedAgentClientState,
  ServerTranscriptLedgerDb,
  TranscriptLedgerMutationEvent,
  UpsertAgentClientStateInput,
} from "./server-transcript-ledger-db.ts";

export const DEFAULT_WATCH_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_WATCH_ABSOLUTE_LIFETIME_MS = 3_600_000;
export const DEFAULT_WATCH_INLINE_BODY_MAX_BYTES = 262_144;
export const DEFAULT_LIVE_STATE_STALE_AFTER_MS = 120_000;
export const DEFAULT_LIVE_STATE_RENEWAL_INTERVAL_MS = 30_000;

export interface WatchGrokBotTranscriptsHubOptions {
  readonly ledger?: ServerTranscriptLedgerDb;
  readonly now?: () => number;
  readonly heartbeatIntervalMs?: number;
  readonly absoluteLifetimeMs?: number;
  readonly defaultInlineBodyMaxBytes?: number;
  readonly liveStateStaleAfterMs?: number;
  readonly liveStateRenewalIntervalMs?: number;
  readonly canUserAccessAgent?: (userId: number, agentId: string) => boolean;
}

export interface WatchCursorInput {
  readonly agentId: string;
  readonly generation?: number;
  readonly afterUpdatedSeq?: bigint | number;
  readonly sessionId?: string;
}

export interface WatchTranscriptsRequestLike {
  readonly cursors?: readonly WatchCursorInput[];
  readonly includeUnlistedAgents?: boolean;
  readonly inlineBodyMaxBytes?: number;
  readonly acceptReplyPreviews?: boolean;
}

export interface WatchEntryInput {
  readonly seq: number | bigint;
  readonly entryKind: string;
  readonly body?: Uint8Array;
  readonly updatedSeq: number | bigint;
  readonly entryId?: string;
  readonly bodyOmitted?: boolean;
  readonly taskNumbers?: readonly number[];
}

export interface WatchDeleteInput {
  readonly seq: number | bigint;
  readonly updatedSeq: number | bigint;
  readonly entryId?: string;
}

export interface PublishWatchRowsInput {
  readonly agentId: string;
  readonly generation: number;
  readonly sessionId?: string | null;
  readonly entries?: readonly WatchEntryInput[];
  readonly deletes?: readonly WatchDeleteInput[];
  readonly replay?: boolean;
  readonly unlisted?: boolean;
}

export interface PublishWatchClearedInput {
  readonly agentId: string;
  readonly newGeneration: number;
  readonly sessionId?: string | null;
  readonly unlisted?: boolean;
}

export interface PublishWatchCursorTooOldInput {
  readonly agentId: string;
  readonly generation: number;
  readonly sessionId?: string | null;
  readonly unlisted?: boolean;
}

export interface TurnSettlementInput {
  readonly turnId: string;
  readonly outcome: string;
  readonly settledAtMs?: number | bigint;
  readonly clientNonce?: string;
}

export interface EmittedTurnSettlement {
  readonly turnId: string;
  readonly outcome: string;
  readonly settledAtMs: bigint;
  readonly clientNonce: string;
}

export interface UpdateAgentLiveStateInput {
  readonly agentId: string;
  readonly isRunning: boolean;
  readonly isComposingMessage?: boolean;
  readonly isRetrying?: boolean;
  readonly activity?: Record<string, unknown>;
  readonly awaiting?: Record<string, unknown>;
  readonly boxHandoffRequestId?: string;
  readonly boxHandoffInstruction?: string;
  readonly sessionId?: string;
  readonly activeGroupMemberId?: string;
  readonly hasRunningSubagents?: boolean;
  readonly surfaceTaskId?: string;
  readonly workingTaskIds?: readonly string[];
  readonly lastTurnSettlement?: TurnSettlementInput;
}

export interface EmittedAgentLiveState {
  readonly agentId: string;
  readonly isRunning: boolean;
  readonly isComposingMessage: boolean;
  readonly isRetrying: boolean;
  readonly activity?: Record<string, unknown>;
  readonly awaiting?: Record<string, unknown>;
  readonly updatedAtMs: bigint;
  readonly staleAfterMs: bigint;
  readonly boxHandoffRequestId?: string;
  readonly boxHandoffInstruction?: string;
  readonly sessionId: string;
  readonly activeGroupMemberId?: string;
  readonly hasRunningSubagents: boolean;
  readonly surfaceTaskId?: string;
  readonly workingTaskIds: string[];
  readonly lastTurnSettlement?: EmittedTurnSettlement;
}

export interface ComputerActionInput {
  readonly agentId: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly button?: string;
  readonly count?: number;
  readonly atMs?: number | bigint;
}

export interface PublishAgentStateChangedInput {
  readonly agentId: string;
  readonly families: readonly string[];
  readonly changedAtMs?: number | bigint;
  readonly subagentActivity?: readonly Record<string, unknown>[];
}

export interface PublishTurnFailedInput {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly turnId: string;
  readonly code: number;
  readonly summary: string;
  readonly failedAtMs?: number | bigint;
  readonly errorDetails?: Record<string, unknown>;
  readonly account?: number;
  readonly clientNonces?: readonly string[];
}

export interface PublishRosterChangedInput {
  readonly kind: number;
  readonly agentId: string;
  readonly changedAtMs?: number | bigint;
  readonly agent?: Record<string, unknown>;
  readonly changedFields?: readonly number[];
  readonly ownerUserId?: number;
}

export interface BoxStateInput {
  readonly runState: number;
  readonly recreateInFlight?: boolean;
  readonly imageUpdateAvailable?: boolean;
  readonly hostVersion?: string;
  readonly hostUpdateAvailable?: boolean;
  readonly diskPressure?: number;
  readonly updatedAtMs?: number | bigint;
  readonly imageTag?: string;
  readonly staticSnapshotPath?: string;
  readonly imageGitSha?: string;
  readonly staticSnapshotMatchesPin?: boolean;
  readonly staticSnapshotPin?: string;
}

export interface PublishBoxStateInput {
  readonly snapshot?: boolean;
  readonly state: BoxStateInput;
  readonly ownerUserId?: number;
  readonly agentId?: string;
}

export interface PublishPageTitleChangedInput {
  readonly storeId: string;
  readonly canvasId?: string;
  readonly page?: { readonly case: "canvasId"; readonly value: string } | { readonly case: undefined };
  readonly title: string;
  readonly changedAtMs?: number | bigint;
  readonly contentChanged?: boolean;
  readonly dataChangedIds?: readonly string[];
  readonly dataChangedRunId?: string;
  readonly ownerUserId?: number;
  readonly agentId?: string;
}

export interface ClientEventInput {
  readonly eventId: string;
  readonly createdAt?: Timestamp | Date | number;
  readonly expiresAt?: Timestamp | Date | number;
  readonly recipient?: Record<string, unknown>;
  readonly payload?: Record<string, unknown>;
}

export interface PublishClientEventInput {
  readonly event: ClientEventInput;
  readonly ownerUserId?: number;
  readonly agentId?: string;
}

export interface PublishReplyPreviewInput {
  readonly agentId: string;
  readonly sessionId?: string | null;
  readonly entryId: string;
  readonly seq: number;
  readonly text: string;
  readonly withdrawn?: boolean;
  readonly timestampMs?: number | bigint;
  readonly expiresAtMs?: number | bigint;
}

export interface RemoteBrowserEgressWantInput {
  readonly browserId: string;
  readonly ownerHash: string;
  readonly seq?: number | bigint;
  readonly computer: string;
}

export interface PublishRemoteBrowserEgressInput {
  readonly snapshot?: boolean;
  readonly wants: readonly RemoteBrowserEgressWantInput[];
  readonly ownerUserId?: number;
  readonly agentId?: string;
}

interface SubscribedCursorEntry {
  readonly agentId: string;
  readonly canonicalSessionId: string;
  readonly echoedSessionAliases: string[];
  generation: number;
  afterUpdatedSeq: bigint;
}

interface WatchSubscriber {
  readonly id: string;
  readonly userId: number;
  readonly writer: ConnectStreamWriter<AnyMessage>;
  readonly includeUnlistedAgents: boolean;
  readonly inlineBodyMaxBytes: number;
  readonly acceptReplyPreviews: boolean;
  readonly cursorsByKey: Map<string, SubscribedCursorEntry>;
  readonly agentIds: Set<string>;
  readonly closeStream: () => void;
}

function toBigInt(val: number | bigint | undefined, fallback: number): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isFinite(val)) return BigInt(Math.trunc(val));
  return BigInt(Math.trunc(fallback));
}

function toTimestamp(val: Timestamp | Date | number | undefined): Timestamp | undefined {
  if (val === undefined) return undefined;
  if (val instanceof Timestamp) return val;
  if (val instanceof Date) return Timestamp.fromDate(val);
  return Timestamp.fromDate(new Date(val));
}

function cursorMapKey(agentId: string, canonicalSessionId: string): string {
  return `${agentId}\0${canonicalSessionId}`;
}

/**
 * Formats a transcript entry for `WatchGrokBotTranscripts` enforcing the `inline_body_max_bytes`
 * truncation contract (`spec-rpc-and-streaming.md` §3.3):
 * - When `body.byteLength > inlineBodyMaxBytes`: omits `body` (`undefined`), sets `bodyOmitted: true`,
 *   and leaves `blobHash` strictly `undefined` so the `1.17.0` client re-fetches via `ListGrokBotTranscriptEntries`.
 * - Otherwise includes `body`, sets `bodyOmitted: false`, and leaves `blobHash` strictly `undefined`.
 */
export function formatWatchTranscriptEntry(
  entry: WatchEntryInput,
  inlineBodyMaxBytes: number,
): Record<string, unknown> {
  const seq = typeof entry.seq === "bigint" ? entry.seq : BigInt(Math.trunc(entry.seq));
  const updatedSeq = typeof entry.updatedSeq === "bigint" ? entry.updatedSeq : BigInt(Math.trunc(entry.updatedSeq));
  const taskNumbers = entry.taskNumbers ? [...entry.taskNumbers] : [];

  const isOversized =
    Boolean(entry.bodyOmitted) ||
    (entry.body instanceof Uint8Array && entry.body.byteLength > inlineBodyMaxBytes);

  if (isOversized) {
    return {
      seq,
      entryKind: entry.entryKind,
      updatedSeq,
      ...(entry.entryId !== undefined ? { entryId: entry.entryId } : {}),
      bodyOmitted: true,
      ...(taskNumbers.length > 0 ? { taskNumbers } : {}),
      // Note: `body` and `blobHash` MUST remain omitted / undefined!
    };
  }

  return {
    seq,
    entryKind: entry.entryKind,
    ...(entry.body !== undefined ? { body: entry.body } : {}),
    updatedSeq,
    ...(entry.entryId !== undefined ? { entryId: entry.entryId } : {}),
    bodyOmitted: false,
    ...(taskNumbers.length > 0 ? { taskNumbers } : {}),
    // Note: `blobHash` MUST remain undefined!
  };
}

function formatWatchTranscriptDelete(del: WatchDeleteInput): Record<string, unknown> {
  return {
    seq: typeof del.seq === "bigint" ? del.seq : BigInt(Math.trunc(del.seq)),
    updatedSeq: typeof del.updatedSeq === "bigint" ? del.updatedSeq : BigInt(Math.trunc(del.updatedSeq)),
    ...(del.entryId !== undefined && del.entryId.length > 0 ? { entryId: del.entryId } : {}),
  };
}

/**
 * Multiplexed `GrokBotService/WatchGrokBotTranscripts` streaming hub supporting all 15
 * `GrokBotTranscriptWatchFrame` branches, per-cursor `session_id` alias echoing,
 * `inline_body_max_bytes` truncation (`bodyOmitted: true`, `blobHash: undefined`),
 * periodic 15s keep-alive heartbeats, and `GrokBotAgentLiveState` monotonic `updatedAtMs`
 * + `120_000ms` relative TTL renewal every `30_000ms`.
 */
export class WatchGrokBotTranscriptsHub {
  private readonly now: () => number;
  readonly heartbeatIntervalMs: number;
  readonly absoluteLifetimeMs: number;
  readonly defaultInlineBodyMaxBytes: number;
  readonly liveStateStaleAfterMs: number;
  readonly liveStateRenewalIntervalMs: number;

  private ledger: ServerTranscriptLedgerDb | undefined;
  private unsubscribeLedger: (() => void) | undefined;

  private readonly subscribers = new Map<string, WatchSubscriber>();
  private readonly unlistedAgentIds = new Set<string>();

  private readonly liveStates = new Map<string, EmittedAgentLiveState>();
  private readonly lastLiveUpdatedAtMsByAgent = new Map<string, number>();
  private readonly liveRenewalTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly subscriberWriteChains = new WeakMap<WatchSubscriber, Promise<unknown>>();

  private readonly clientStatesByUser = new Map<number, Map<string, PersistedAgentClientState>>();
  private agentAccessAuthorizer: ((userId: number, agentId: string) => boolean) | undefined;
  private closed = false;

  constructor(options?: WatchGrokBotTranscriptsHubOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.heartbeatIntervalMs = Math.max(10, options?.heartbeatIntervalMs ?? DEFAULT_WATCH_HEARTBEAT_INTERVAL_MS);
    this.absoluteLifetimeMs = Math.max(100, options?.absoluteLifetimeMs ?? DEFAULT_WATCH_ABSOLUTE_LIFETIME_MS);
    this.defaultInlineBodyMaxBytes =
      options?.defaultInlineBodyMaxBytes && options.defaultInlineBodyMaxBytes > 0
        ? Math.trunc(options.defaultInlineBodyMaxBytes)
        : DEFAULT_WATCH_INLINE_BODY_MAX_BYTES;
    this.liveStateStaleAfterMs =
      options?.liveStateStaleAfterMs && options.liveStateStaleAfterMs > 0
        ? Math.trunc(options.liveStateStaleAfterMs)
        : DEFAULT_LIVE_STATE_STALE_AFTER_MS;
    this.liveStateRenewalIntervalMs = Math.max(
      10,
      options?.liveStateRenewalIntervalMs ?? DEFAULT_LIVE_STATE_RENEWAL_INTERVAL_MS,
    );
    this.agentAccessAuthorizer = options?.canUserAccessAgent;

    if (options?.ledger) {
      this.bindLedger(options.ledger);
    }
  }

  setAgentAccessAuthorizer(
    authorizer: ((userId: number, agentId: string) => boolean) | undefined,
  ): void {
    this.agentAccessAuthorizer = authorizer;
  }

  private canUserAccessAgent(userId: number, agentId: string): boolean {
    if (!this.agentAccessAuthorizer) {
      return true;
    }
    const trimmed = agentId.trim();
    if (!trimmed) {
      return false;
    }
    return this.agentAccessAuthorizer(userId, trimmed);
  }

  private canSubscriberAccessAgent(subscriber: WatchSubscriber, agentId: string): boolean {
    return this.canUserAccessAgent(subscriber.userId, agentId);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get activeRenewalAgentIds(): string[] {
    return [...this.liveRenewalTimers.keys()];
  }

  get isClosed(): boolean {
    return this.closed;
  }

  bindLedger(ledger: ServerTranscriptLedgerDb): void {
    if (this.unsubscribeLedger) {
      this.unsubscribeLedger();
      this.unsubscribeLedger = undefined;
    }
    this.ledger = ledger;
    this.unsubscribeLedger = ledger.onMutation((event: TranscriptLedgerMutationEvent) => {
      if (this.closed) return;
      switch (event.kind) {
        case "rows":
          void this.publishRows({
            agentId: event.agentId,
            generation: event.generation,
            sessionId: event.rawSessionId ?? event.sessionId,
            entries: event.entries,
            deletes: event.deletes,
            replay: event.replay,
          });
          break;
        case "cleared":
          void this.publishCleared({
            agentId: event.agentId,
            newGeneration: event.newGeneration,
            sessionId: event.rawSessionId ?? event.sessionId,
          });
          break;
        case "cursor_too_old":
          void this.publishCursorTooOld({
            agentId: event.agentId,
            generation: event.generation,
            sessionId: event.rawSessionId ?? event.sessionId,
          });
          break;
        case "client_state":
          this.cacheClientStateInMemory(event.userId, event.state);
          void this.broadcastAgentClientState(event.state, false, event.userId);
          break;
      }
    });
  }

  setAgentUnlisted(agentId: string, unlisted: boolean): void {
    if (unlisted) {
      this.unlistedAgentIds.add(agentId);
    } else {
      this.unlistedAgentIds.delete(agentId);
    }
  }

  getAgentLiveState(agentId: string): EmittedAgentLiveState | undefined {
    return this.liveStates.get(agentId);
  }

  private cacheClientStateInMemory(userId: number, state: PersistedAgentClientState): void {
    let byAgent = this.clientStatesByUser.get(userId);
    if (!byAgent) {
      byAgent = new Map<string, PersistedAgentClientState>();
      this.clientStatesByUser.set(userId, byAgent);
    }
    byAgent.set(state.agentId, state);
  }

  private collectClientStatesSnapshot(userId: number): PersistedAgentClientState[] {
    const merged = new Map<string, PersistedAgentClientState>();
    if (this.ledger?.isOpen) {
      for (const s of this.ledger.listAgentClientStates(userId)) {
        merged.set(s.agentId, s);
      }
    }
    const mem = this.clientStatesByUser.get(userId);
    if (mem) {
      for (const [agentId, s] of mem.entries()) {
        const existing = merged.get(agentId);
        if (!existing || s.updatedAtMs >= existing.updatedAtMs) {
          merged.set(agentId, s);
        }
      }
    }
    return [...merged.values()].filter((s) => this.canUserAccessAgent(userId, s.agentId));
  }

  private nextLiveUpdatedAtMs(agentId: string): number {
    const prev = this.lastLiveUpdatedAtMsByAgent.get(agentId) ?? 0;
    const next = Math.max(prev + 1, Math.trunc(this.now()));
    this.lastLiveUpdatedAtMsByAgent.set(agentId, next);
    return next;
  }

  private clearLiveRenewalTimer(agentId: string): void {
    const timer = this.liveRenewalTimers.get(agentId);
    if (timer !== undefined) {
      clearInterval(timer);
      this.liveRenewalTimers.delete(agentId);
    }
  }

  private ensureLiveRenewalTimer(agentId: string): void {
    if (this.liveRenewalTimers.has(agentId) || this.closed) {
      return;
    }
    const timer = setInterval(() => {
      if (this.closed) {
        this.clearLiveRenewalTimer(agentId);
        return;
      }
      const current = this.liveStates.get(agentId);
      if (!current || !current.isRunning) {
        this.clearLiveRenewalTimer(agentId);
        return;
      }
      const renewedUpdatedAtMs = BigInt(this.nextLiveUpdatedAtMs(agentId));
      const renewed: EmittedAgentLiveState = {
        ...current,
        updatedAtMs: renewedUpdatedAtMs,
        staleAfterMs: BigInt(this.liveStateStaleAfterMs),
      };
      this.liveStates.set(agentId, renewed);
      void this.broadcastFrame(
        {
          frame: {
            case: "agentState",
            value: {
              snapshot: false,
              live: [renewed],
              client: [],
            },
          },
        },
        (sub) => this.canSubscriberAccessAgent(sub, agentId),
      );
    }, this.liveStateRenewalIntervalMs);
    timer.unref?.();
    this.liveRenewalTimers.set(agentId, timer);
  }

  private async safeWrite(subscriber: WatchSubscriber, frame: PartialMessage<AnyMessage>): Promise<boolean> {
    const prev = this.subscriberWriteChains.get(subscriber) ?? Promise.resolve();
    const run = prev.then(async () => {
      if (this.closed || subscriber.writer.isClosed) {
        this.subscribers.delete(subscriber.id);
        return false;
      }
      try {
        const ok = await subscriber.writer.write(frame);
        if (!ok || subscriber.writer.isClosed) {
          this.subscribers.delete(subscriber.id);
          return false;
        }
        return true;
      } catch {
        this.subscribers.delete(subscriber.id);
        return false;
      }
    });
    this.subscriberWriteChains.set(
      subscriber,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return await run;
  }

  private async broadcastFrame(
    frame: PartialMessage<AnyMessage>,
    predicate?: (subscriber: WatchSubscriber) => boolean,
  ): Promise<number> {
    if (this.closed || this.subscribers.size === 0) {
      return 0;
    }
    const targets = [...this.subscribers.values()].filter((sub) => !predicate || predicate(sub));
    if (targets.length === 0) return 0;

    let delivered = 0;
    await Promise.all(
      targets.map(async (sub) => {
        if (await this.safeWrite(sub, frame)) {
          delivered += 1;
        }
      }),
    );
    return delivered;
  }

  private resolveEchoedSessionAliases(
    subscriber: WatchSubscriber,
    agentId: string,
    canonicalSessionId: string,
    fallbackSessionId: string,
    unlisted = false,
  ): string[] {
    if (!this.canSubscriberAccessAgent(subscriber, agentId)) {
      return [];
    }
    const isUnlisted = unlisted || this.unlistedAgentIds.has(agentId);
    const cursorEntry = subscriber.cursorsByKey.get(cursorMapKey(agentId, canonicalSessionId));
    if (cursorEntry && cursorEntry.echoedSessionAliases.length > 0) {
      return cursorEntry.echoedSessionAliases;
    }
    if (isUnlisted && !subscriber.includeUnlistedAgents && !subscriber.agentIds.has(agentId)) {
      return [];
    }
    return [fallbackSessionId];
  }

  /**
   * ConnectRPC Server-Streaming handler for `aiserver.v1.GrokBotService/WatchGrokBotTranscripts`:
   * 1. Immediately emits Tag 1 `connected`.
   * 2. Immediately emits Tag 6 `agent_state` (`snapshot: true`).
   * 3. Performs catch-up for every cursor in `request.cursors`, echoing each cursor's `session_id` alias
   *    and enforcing `inline_body_max_bytes` truncation (`bodyOmitted: true`, `blobHash: undefined`).
   * 4. Starts a periodic Tag 5 `heartbeat` timer (`heartbeatIntervalMs`, default `15_000ms`),
   *    cleaning up immediately upon `writer.signal` abort or `hub.close()`.
   */
  async handleWatchStream(
    requestMsg: WatchTranscriptsRequestLike | AnyMessage,
    writer: ConnectStreamWriter<AnyMessage>,
    ctx?: Partial<ConnectHandlerContext> & { readonly userId?: number },
  ): Promise<void> {
    if (this.closed || writer.isClosed) {
      return;
    }

    const reqTyped = requestMsg as unknown as WatchTranscriptsRequestLike;
    const userId = ctx?.userId ?? DEFAULT_CLIENT_STATE_USER_ID;
    const streamId = `watch_${crypto.randomUUID()}`;
    const includeUnlistedAgents = reqTyped.includeUnlistedAgents === true;
    const inlineBodyMaxBytes =
      typeof reqTyped.inlineBodyMaxBytes === "number" && reqTyped.inlineBodyMaxBytes > 0
        ? Math.trunc(reqTyped.inlineBodyMaxBytes)
        : this.defaultInlineBodyMaxBytes;
    const acceptReplyPreviews = reqTyped.acceptReplyPreviews !== false;

    const cursorsByKey = new Map<string, SubscribedCursorEntry>();
    const agentIds = new Set<string>();
    const rawCursors = reqTyped.cursors ?? [];

    for (const c of rawCursors) {
      if (!c.agentId || !this.canUserAccessAgent(userId, c.agentId)) continue;
      const rawAlias = c.sessionId ?? "";
      const canonicalSessionId = normalizeGrokBotSessionId(rawAlias);
      const key = cursorMapKey(c.agentId, canonicalSessionId);
      agentIds.add(c.agentId);

      const existing = cursorsByKey.get(key);
      if (existing) {
        if (!existing.echoedSessionAliases.includes(rawAlias)) {
          existing.echoedSessionAliases.push(rawAlias);
        }
      } else {
        cursorsByKey.set(key, {
          agentId: c.agentId,
          canonicalSessionId,
          echoedSessionAliases: [rawAlias],
          generation: typeof c.generation === "number" ? Math.trunc(c.generation) : 0,
          afterUpdatedSeq:
            typeof c.afterUpdatedSeq === "bigint"
              ? c.afterUpdatedSeq
              : BigInt(Math.max(0, Math.trunc(Number(c.afterUpdatedSeq ?? 0)))),
        });
      }
    }

    // Snapshot initial state & catch-up synchronously before registering subscriber so live frames serialize cleanly after catch-up
    const initialLiveSnapshot = [...this.liveStates.values()].filter((st) =>
      this.canUserAccessAgent(userId, st.agentId),
    );
    const initialClientSnapshot = this.collectClientStatesSnapshot(userId);
    const catchUpFrames: Array<PartialMessage<AnyMessage>> = [];

    if (this.ledger?.isOpen) {
      for (const c of rawCursors) {
        if (!c.agentId || !this.canUserAccessAgent(userId, c.agentId)) continue;
        const echoedSessionId = c.sessionId ?? "";
        const canonicalSessionId = normalizeGrokBotSessionId(echoedSessionId);
        const cursorGen = typeof c.generation === "number" ? Math.trunc(c.generation) : 0;
        const afterSeq =
          typeof c.afterUpdatedSeq === "bigint"
            ? c.afterUpdatedSeq
            : BigInt(Math.max(0, Math.trunc(Number(c.afterUpdatedSeq ?? 0))));

        const diff = this.ledger.getChangesAfterCursor({
          agentId: c.agentId,
          sessionId: canonicalSessionId,
          generation: cursorGen,
          afterUpdatedSeq: afterSeq,
        });

        const tracked = cursorsByKey.get(cursorMapKey(c.agentId, canonicalSessionId));

        if (diff.status === "cleared") {
          if (tracked) {
            tracked.generation = diff.currentGeneration;
            tracked.afterUpdatedSeq = 0n;
          }
          catchUpFrames.push({
            frame: {
              case: "cleared",
              value: {
                agentId: c.agentId,
                newGeneration: diff.newGeneration,
                sessionId: echoedSessionId,
              },
            },
          });
        } else if (diff.status === "cursor_too_old") {
          catchUpFrames.push({
            frame: {
              case: "cursorTooOld",
              value: {
                agentId: c.agentId,
                generation: diff.generation,
                sessionId: echoedSessionId,
              },
            },
          });
        } else if (diff.entries.length > 0 || diff.deletes.length > 0) {
          if (tracked) {
            tracked.generation = diff.generation;
            let maxSeq = tracked.afterUpdatedSeq;
            for (const e of diff.entries) {
              if (e.updatedSeq > maxSeq) maxSeq = e.updatedSeq;
            }
            for (const d of diff.deletes) {
              if (d.updatedSeq > maxSeq) maxSeq = d.updatedSeq;
            }
            tracked.afterUpdatedSeq = maxSeq;
          }
          catchUpFrames.push({
            frame: {
              case: "rows",
              value: {
                agentId: c.agentId,
                generation: diff.generation,
                sessionId: echoedSessionId,
                replay: true,
                entries: diff.entries.map((entry: LedgerTranscriptEntryRecord) =>
                  formatWatchTranscriptEntry(entry, inlineBodyMaxBytes),
                ),
                deletes: diff.deletes.map((del: LedgerTranscriptDeleteRecord) => formatWatchTranscriptDelete(del)),
              },
            },
          });
        }
      }
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const subscriber: WatchSubscriber = {
      id: streamId,
      userId,
      writer,
      includeUnlistedAgents,
      inlineBodyMaxBytes,
      acceptReplyPreviews,
      cursorsByKey,
      agentIds,
      closeStream: () => {
        resolveDone();
      },
    };

    // Enqueue handshake + catch-up onto ConnectStreamWriter's serialized writeChain BEFORE registering for live pushes
    const connectedOk = await writer.write({
      frame: {
        case: "connected",
        value: {
          streamId,
          serverTimeMs: BigInt(Math.trunc(this.now())),
          absoluteLifetimeMs: BigInt(this.absoluteLifetimeMs),
        },
      },
    });
    if (!connectedOk || writer.isClosed || this.closed) {
      return;
    }

    const snapshotOk = await writer.write({
      frame: {
        case: "agentState",
        value: {
          snapshot: true,
          live: initialLiveSnapshot,
          client: initialClientSnapshot,
        },
      },
    });
    if (!snapshotOk || writer.isClosed || this.closed) {
      return;
    }

    for (const frame of catchUpFrames) {
      const ok = await writer.write(frame);
      if (!ok || writer.isClosed || this.closed) {
        return;
      }
    }

    if (writer.signal.aborted || writer.isClosed || this.closed) {
      return;
    }

    this.subscribers.set(streamId, subscriber);

    const onAbort = () => {
      resolveDone();
    };
    writer.signal.addEventListener("abort", onAbort, { once: true });

    const heartbeatTimer = setInterval(() => {
      if (this.closed || writer.isClosed) {
        resolveDone();
        return;
      }
      void this.safeWrite(subscriber, {
        frame: {
          case: "heartbeat",
          value: {
            serverTimeMs: BigInt(Math.trunc(this.now())),
          },
        },
      }).then((ok) => {
        if (!ok) resolveDone();
      });
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    const lifetimeTimer = setTimeout(() => {
      resolveDone();
    }, this.absoluteLifetimeMs);
    lifetimeTimer.unref?.();

    try {
      await donePromise;
    } finally {
      clearInterval(heartbeatTimer);
      clearTimeout(lifetimeTimer);
      writer.signal.removeEventListener("abort", onAbort);
      this.subscribers.delete(streamId);
    }
  }

  // ==========================================================================
  // Tag 2: `rows` (`GrokBotTranscriptWatchRows`)
  // ==========================================================================

  async publishRows(input: PublishWatchRowsInput): Promise<number> {
    if (this.closed || this.subscribers.size === 0) return 0;
    const rawEntries = input.entries ?? [];
    const rawDeletes = input.deletes ?? [];
    if (rawEntries.length === 0 && rawDeletes.length === 0) return 0;

    const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
    const fallbackSessionId = input.sessionId ?? canonicalSessionId;
    const formattedDeletes = rawDeletes.map(formatWatchTranscriptDelete);

    let delivered = 0;
    const subscribersSnapshot = [...this.subscribers.values()];

    await Promise.all(
      subscribersSnapshot.map(async (sub) => {
        const aliases = this.resolveEchoedSessionAliases(
          sub,
          input.agentId,
          canonicalSessionId,
          fallbackSessionId,
          Boolean(input.unlisted),
        );
        if (aliases.length === 0) return;

        const formattedEntries = rawEntries.map((entry) =>
          formatWatchTranscriptEntry(entry, sub.inlineBodyMaxBytes),
        );

        const tracked = sub.cursorsByKey.get(cursorMapKey(input.agentId, canonicalSessionId));
        if (tracked && input.generation >= tracked.generation) {
          tracked.generation = input.generation;
          for (const e of rawEntries) {
            const u = typeof e.updatedSeq === "bigint" ? e.updatedSeq : BigInt(Math.trunc(e.updatedSeq));
            if (u > tracked.afterUpdatedSeq) tracked.afterUpdatedSeq = u;
          }
          for (const d of rawDeletes) {
            const u = typeof d.updatedSeq === "bigint" ? d.updatedSeq : BigInt(Math.trunc(d.updatedSeq));
            if (u > tracked.afterUpdatedSeq) tracked.afterUpdatedSeq = u;
          }
        }

        let okForSubscriber = false;
        for (const echoedSessionId of aliases) {
          const ok = await this.safeWrite(sub, {
            frame: {
              case: "rows",
              value: {
                agentId: input.agentId,
                generation: input.generation,
                sessionId: echoedSessionId,
                replay: Boolean(input.replay),
                entries: formattedEntries,
                deletes: formattedDeletes,
              },
            },
          });
          if (ok) okForSubscriber = true;
        }
        if (okForSubscriber) delivered += 1;
      }),
    );

    return delivered;
  }

  // ==========================================================================
  // Tag 3: `cleared` (`GrokBotTranscriptWatchCleared`)
  // ==========================================================================

  async publishCleared(input: PublishWatchClearedInput): Promise<number> {
    if (this.closed || this.subscribers.size === 0) return 0;
    const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
    const fallbackSessionId = input.sessionId ?? canonicalSessionId;

    let delivered = 0;
    await Promise.all(
      [...this.subscribers.values()].map(async (sub) => {
        const aliases = this.resolveEchoedSessionAliases(
          sub,
          input.agentId,
          canonicalSessionId,
          fallbackSessionId,
          Boolean(input.unlisted),
        );
        if (aliases.length === 0) return;

        const tracked = sub.cursorsByKey.get(cursorMapKey(input.agentId, canonicalSessionId));
        if (tracked) {
          tracked.generation = input.newGeneration;
          tracked.afterUpdatedSeq = 0n;
        }

        let okForSub = false;
        for (const echoedSessionId of aliases) {
          const ok = await this.safeWrite(sub, {
            frame: {
              case: "cleared",
              value: {
                agentId: input.agentId,
                newGeneration: input.newGeneration,
                sessionId: echoedSessionId,
              },
            },
          });
          if (ok) okForSub = true;
        }
        if (okForSub) delivered += 1;
      }),
    );
    return delivered;
  }

  // ==========================================================================
  // Tag 4: `cursor_too_old` (`GrokBotTranscriptWatchCursorTooOld`)
  // ==========================================================================

  async publishCursorTooOld(input: PublishWatchCursorTooOldInput): Promise<number> {
    if (this.closed || this.subscribers.size === 0) return 0;
    const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
    const fallbackSessionId = input.sessionId ?? canonicalSessionId;

    let delivered = 0;
    await Promise.all(
      [...this.subscribers.values()].map(async (sub) => {
        const aliases = this.resolveEchoedSessionAliases(
          sub,
          input.agentId,
          canonicalSessionId,
          fallbackSessionId,
          Boolean(input.unlisted),
        );
        if (aliases.length === 0) return;

        let okForSub = false;
        for (const echoedSessionId of aliases) {
          const ok = await this.safeWrite(sub, {
            frame: {
              case: "cursorTooOld",
              value: {
                agentId: input.agentId,
                generation: input.generation,
                sessionId: echoedSessionId,
              },
            },
          });
          if (ok) okForSub = true;
        }
        if (okForSub) delivered += 1;
      }),
    );
    return delivered;
  }

  // ==========================================================================
  // Tag 5: `heartbeat` (`GrokBotTranscriptWatchHeartbeat`)
  // ==========================================================================

  async publishHeartbeat(serverTimeMs?: number | bigint): Promise<number> {
    return await this.broadcastFrame({
      frame: {
        case: "heartbeat",
        value: {
          serverTimeMs: toBigInt(serverTimeMs, this.now()),
        },
      },
    });
  }

  // ==========================================================================
  // Tag 6: `agent_state` (`GrokBotTranscriptWatchAgentState`)
  // ==========================================================================

  /**
   * Updates `GrokBotAgentLiveState` for `input.agentId` enforcing §3.4 lifecycle invariants:
   * 1. Strictly monotonic `updatedAtMs = Math.max(lastLiveUpdatedAtMs + 1, now())`.
   * 2. Relative duration `staleAfterMs = 120_000n` (never an absolute epoch timestamp) when `isRunning: true`.
   * 3. Automatic `30_000ms` (configurable) renewal broadcast timer while `isRunning: true`,
   *    cleared immediately when `isRunning: false`, `settleTurn()`, or `hub.close()`.
   */
  async updateAgentLiveState(input: UpdateAgentLiveStateInput): Promise<EmittedAgentLiveState> {
    const prev = this.liveStates.get(input.agentId);
    const updatedAtMs = BigInt(this.nextLiveUpdatedAtMs(input.agentId));
    const isRunning = Boolean(input.isRunning);

    let settlement: EmittedTurnSettlement | undefined = prev?.lastTurnSettlement;
    if (input.lastTurnSettlement) {
      settlement = {
        turnId: input.lastTurnSettlement.turnId,
        outcome: input.lastTurnSettlement.outcome,
        settledAtMs: toBigInt(input.lastTurnSettlement.settledAtMs, this.now()),
        clientNonce: input.lastTurnSettlement.clientNonce ?? "",
      };
    }

    const staleAfterMs = isRunning ? BigInt(this.liveStateStaleAfterMs) : 0n;

    const liveState: EmittedAgentLiveState = {
      agentId: input.agentId,
      isRunning,
      isComposingMessage: isRunning ? Boolean(input.isComposingMessage) : false,
      isRetrying: isRunning ? Boolean(input.isRetrying) : false,
      ...(isRunning && input.activity !== undefined ? { activity: input.activity } : {}),
      ...(isRunning && input.awaiting !== undefined ? { awaiting: input.awaiting } : {}),
      updatedAtMs,
      staleAfterMs,
      ...(input.boxHandoffRequestId !== undefined ? { boxHandoffRequestId: input.boxHandoffRequestId } : {}),
      ...(input.boxHandoffInstruction !== undefined ? { boxHandoffInstruction: input.boxHandoffInstruction } : {}),
      sessionId: input.sessionId ?? prev?.sessionId ?? "",
      ...(input.activeGroupMemberId !== undefined ? { activeGroupMemberId: input.activeGroupMemberId } : {}),
      hasRunningSubagents: isRunning ? Boolean(input.hasRunningSubagents) : false,
      ...(input.surfaceTaskId !== undefined ? { surfaceTaskId: input.surfaceTaskId } : {}),
      workingTaskIds: isRunning && input.workingTaskIds ? [...input.workingTaskIds] : [],
      ...(settlement !== undefined ? { lastTurnSettlement: settlement } : {}),
    };

    this.liveStates.set(input.agentId, liveState);

    if (isRunning) {
      this.ensureLiveRenewalTimer(input.agentId);
    } else {
      this.clearLiveRenewalTimer(input.agentId);
    }

    await this.broadcastFrame(
      {
        frame: {
          case: "agentState",
          value: {
            snapshot: false,
            live: [liveState],
            client: [],
          },
        },
      },
      (sub) => this.canSubscriberAccessAgent(sub, input.agentId),
    );

    return liveState;
  }

  /**
   * Guaranteed turn-settlement guard (`isRunning: false` + `lastTurnSettlement`),
   * immediately stopping the 30s live-state renewal timer for `agentId`.
   */
  async settleTurn(
    agentId: string,
    settlement: TurnSettlementInput,
    options?: { readonly sessionId?: string },
  ): Promise<EmittedAgentLiveState> {
    this.clearLiveRenewalTimer(agentId);
    return await this.updateAgentLiveState({
      agentId,
      isRunning: false,
      ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      lastTurnSettlement: settlement,
    });
  }

  private async broadcastAgentClientState(
    state: PersistedAgentClientState,
    snapshot: boolean,
    userId: number,
  ): Promise<number> {
    return await this.broadcastFrame(
      {
        frame: {
          case: "agentState",
          value: {
            snapshot,
            live: [],
            client: [state],
          },
        },
      },
      (sub) => sub.userId === userId && this.canSubscriberAccessAgent(sub, state.agentId),
    );
  }

  async updateAgentClientState(
    input: UpsertAgentClientStateInput,
    options?: { readonly userId?: number; readonly snapshot?: boolean },
  ): Promise<PersistedAgentClientState> {
    const userId = options?.userId ?? DEFAULT_CLIENT_STATE_USER_ID;

    if (this.ledger?.isOpen) {
      // `ledger.upsertAgentClientState` triggers `onMutation("client_state")`, which caches & broadcasts.
      return this.ledger.upsertAgentClientState(input, userId);
    }

    const existing = this.clientStatesByUser.get(userId)?.get(input.agentId);
    const prevUpdatedMs = existing ? Number(existing.updatedAtMs) : 0;
    const nextUpdatedMs = BigInt(Math.max(prevUpdatedMs + 1, Math.trunc(this.now())));

    let unreadCount =
      input.unreadCount !== undefined ? Math.max(0, Math.trunc(input.unreadCount)) : (existing?.unreadCount ?? 0);
    let lastViewedAtMs =
      input.lastViewedAtMs !== undefined ? BigInt(input.lastViewedAtMs) : existing?.lastViewedAtMs;
    if (input.markRead) {
      unreadCount = 0;
      lastViewedAtMs = nextUpdatedMs;
    } else if (input.markUnread) {
      unreadCount = Math.max(1, unreadCount);
    }

    const clearPreview = input.clearMessagePreview === true;
    const lastEntryId = clearPreview ? input.lastEntryId : (input.lastEntryId ?? existing?.lastEntryId);
    const lastEntryKind = clearPreview ? input.lastEntryKind : (input.lastEntryKind ?? existing?.lastEntryKind);
    const lastMessageId = clearPreview ? input.lastMessageId : (input.lastMessageId ?? existing?.lastMessageId);
    const lastMessagePreview = clearPreview
      ? input.lastMessagePreview
      : (input.lastMessagePreview ?? existing?.lastMessagePreview);
    const lastEntryPreview = clearPreview
      ? input.lastEntryPreview
      : (input.lastEntryPreview ?? existing?.lastEntryPreview);
    const lastEntryPreviewEntryId = clearPreview
      ? input.lastEntryPreviewEntryId
      : (input.lastEntryPreviewEntryId ?? existing?.lastEntryPreviewEntryId);

    const state: PersistedAgentClientState = {
      agentId: input.agentId,
      ...(lastViewedAtMs !== undefined ? { lastViewedAtMs } : {}),
      unreadCount,
      ...(input.lastActivityAtMs !== undefined
        ? { lastActivityAtMs: BigInt(input.lastActivityAtMs) }
        : existing?.lastActivityAtMs !== undefined
          ? { lastActivityAtMs: existing.lastActivityAtMs }
          : {}),
      ...(lastEntryId !== undefined ? { lastEntryId } : {}),
      ...(lastEntryKind !== undefined ? { lastEntryKind } : {}),
      ...(lastMessageId !== undefined ? { lastMessageId } : {}),
      ...(lastMessagePreview !== undefined ? { lastMessagePreview } : {}),
      ...(lastEntryPreview !== undefined ? { lastEntryPreview } : {}),
      ...(lastEntryPreviewEntryId !== undefined ? { lastEntryPreviewEntryId } : {}),
      notificationsEnabled: input.notificationsEnabled ?? existing?.notificationsEnabled ?? true,
      notifyOnUpdatesEnabled: input.notifyOnUpdatesEnabled ?? existing?.notifyOnUpdatesEnabled ?? false,
      hiddenFromSidebar: input.hiddenFromSidebar ?? existing?.hiddenFromSidebar ?? false,
      updatedAtMs: nextUpdatedMs,
      unreadThreadCount: input.markFollowedThreadsRead
        ? 0
        : (input.unreadThreadCount ?? existing?.unreadThreadCount ?? 0),
      notifyOnlyMe: input.notifyOnlyMe ?? existing?.notifyOnlyMe ?? false,
    };

    this.cacheClientStateInMemory(userId, state);
    await this.broadcastAgentClientState(state, Boolean(options?.snapshot), userId);
    return state;
  }

  // ==========================================================================
  // Tag 7: `computer_actions` (`GrokBotTranscriptWatchComputerActions`)
  // ==========================================================================

  async publishComputerActions(
    input: readonly ComputerActionInput[] | { readonly actions: readonly ComputerActionInput[] },
  ): Promise<number> {
    const actionsList: readonly ComputerActionInput[] = "actions" in input ? input.actions : input;
    const nowMs = this.now();
    if (!this.agentAccessAuthorizer) {
      return await this.broadcastFrame({
        frame: {
          case: "computerActions",
          value: {
            actions: actionsList.map((a: ComputerActionInput) => ({
              agentId: a.agentId,
              type: a.type,
              x: a.x,
              y: a.y,
              button: a.button ?? "",
              count: a.count ?? 1,
              atMs: toBigInt(a.atMs, nowMs),
            })),
          },
        },
      });
    }
    if (this.closed || this.subscribers.size === 0 || actionsList.length === 0) {
      return 0;
    }
    let delivered = 0;
    await Promise.all(
      [...this.subscribers.values()].map(async (sub) => {
        const allowed = actionsList.filter((a) => this.canSubscriberAccessAgent(sub, a.agentId));
        if (allowed.length === 0) return;
        const ok = await this.safeWrite(sub, {
          frame: {
            case: "computerActions",
            value: {
              actions: allowed.map((a: ComputerActionInput) => ({
                agentId: a.agentId,
                type: a.type,
                x: a.x,
                y: a.y,
                button: a.button ?? "",
                count: a.count ?? 1,
                atMs: toBigInt(a.atMs, nowMs),
              })),
            },
          },
        });
        if (ok) delivered += 1;
      }),
    );
    return delivered;
  }

  // ==========================================================================
  // Tag 8: `agent_state_changed` (`GrokBotTranscriptWatchAgentStateChanged`)
  // ==========================================================================

  async publishAgentStateChanged(input: PublishAgentStateChangedInput): Promise<number> {
    return await this.broadcastFrame(
      {
        frame: {
          case: "agentStateChanged",
          value: {
            agentId: input.agentId,
            families: [...input.families],
            changedAtMs: toBigInt(input.changedAtMs, this.now()),
            ...(input.subagentActivity ? { subagentActivity: [...input.subagentActivity] } : {}),
          },
        },
      },
      (sub) => this.canSubscriberAccessAgent(sub, input.agentId),
    );
  }

  // ==========================================================================
  // Tag 9: `turn_failed` (`GrokBotTranscriptWatchTurnFailed`)
  // ==========================================================================

  async publishTurnFailed(input: PublishTurnFailedInput): Promise<number> {
    if (this.closed || this.subscribers.size === 0) return 0;
    const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
    const fallbackSessionId = input.sessionId ?? canonicalSessionId;
    const failedAtMs = toBigInt(input.failedAtMs, this.now());

    let delivered = 0;
    await Promise.all(
      [...this.subscribers.values()].map(async (sub) => {
        const aliases = this.resolveEchoedSessionAliases(sub, input.agentId, canonicalSessionId, fallbackSessionId);
        if (aliases.length === 0) return;
        let okForSub = false;
        for (const echoedSessionId of aliases) {
          const ok = await this.safeWrite(sub, {
            frame: {
              case: "turnFailed",
              value: {
                agentId: input.agentId,
                sessionId: echoedSessionId,
                turnId: input.turnId,
                code: input.code,
                summary: input.summary,
                failedAtMs,
                ...(input.errorDetails !== undefined ? { errorDetails: input.errorDetails } : {}),
                account: input.account ?? 0,
                clientNonces: input.clientNonces ? [...input.clientNonces] : [],
              },
            },
          });
          if (ok) okForSub = true;
        }
        if (okForSub) delivered += 1;
      }),
    );
    return delivered;
  }

  // ==========================================================================
  // Tag 10: `roster_changed` (`GrokBotTranscriptWatchRosterChanged`)
  // ==========================================================================

  async publishRosterChanged(input: PublishRosterChangedInput): Promise<number> {
    return await this.broadcastFrame(
      {
        frame: {
          case: "rosterChanged",
          value: {
            kind: input.kind,
            agentId: input.agentId,
            changedAtMs: toBigInt(input.changedAtMs, this.now()),
            ...(input.agent !== undefined ? { agent: input.agent } : {}),
            changedFields: input.changedFields ? [...input.changedFields] : [],
          },
        },
      },
      (sub) => {
        if (input.ownerUserId !== undefined) {
          return sub.userId === input.ownerUserId;
        }
        if (input.agentId) {
          return this.canSubscriberAccessAgent(sub, input.agentId);
        }
        return true;
      },
    );
  }

  private matchesOptionalTenantScope(
    sub: WatchSubscriber,
    scope: { readonly ownerUserId?: number; readonly agentId?: string },
  ): boolean {
    if (scope.ownerUserId !== undefined) {
      return sub.userId === scope.ownerUserId;
    }
    if (typeof scope.agentId === "string" && scope.agentId.trim().length > 0) {
      return this.canSubscriberAccessAgent(sub, scope.agentId.trim());
    }
    return true;
  }

  // ==========================================================================
  // Tag 11: `box_state` (`GrokBotTranscriptWatchBoxState`)
  // ==========================================================================

  async publishBoxState(input: PublishBoxStateInput): Promise<number> {
    const s = input.state;
    return await this.broadcastFrame(
      {
        frame: {
          case: "boxState",
          value: {
            snapshot: Boolean(input.snapshot),
            state: {
              runState: s.runState,
              recreateInFlight: Boolean(s.recreateInFlight),
              ...(s.imageUpdateAvailable !== undefined ? { imageUpdateAvailable: s.imageUpdateAvailable } : {}),
              ...(s.hostVersion !== undefined ? { hostVersion: s.hostVersion } : {}),
              ...(s.hostUpdateAvailable !== undefined ? { hostUpdateAvailable: s.hostUpdateAvailable } : {}),
              diskPressure: s.diskPressure ?? 0,
              updatedAtMs: toBigInt(s.updatedAtMs, this.now()),
              ...(s.imageTag !== undefined ? { imageTag: s.imageTag } : {}),
              ...(s.staticSnapshotPath !== undefined ? { staticSnapshotPath: s.staticSnapshotPath } : {}),
              ...(s.imageGitSha !== undefined ? { imageGitSha: s.imageGitSha } : {}),
              ...(s.staticSnapshotMatchesPin !== undefined
                ? { staticSnapshotMatchesPin: s.staticSnapshotMatchesPin }
                : {}),
              ...(s.staticSnapshotPin !== undefined ? { staticSnapshotPin: s.staticSnapshotPin } : {}),
            },
          },
        },
      },
      (sub) => this.matchesOptionalTenantScope(sub, input),
    );
  }

  // ==========================================================================
  // Tag 12: `page_title_changed` (`GrokBotTranscriptWatchPageTitleChanged`)
  // ==========================================================================

  async publishPageTitleChanged(input: PublishPageTitleChangedInput): Promise<number> {
    const pageOneof =
      input.page ??
      (input.canvasId !== undefined ? { case: "canvasId" as const, value: input.canvasId } : { case: undefined });

    return await this.broadcastFrame(
      {
        frame: {
          case: "pageTitleChanged",
          value: {
            storeId: input.storeId,
            page: pageOneof,
            title: input.title,
            changedAtMs: toBigInt(input.changedAtMs, this.now()),
            contentChanged: Boolean(input.contentChanged),
            dataChangedIds: input.dataChangedIds ? [...input.dataChangedIds] : [],
            dataChangedRunId: input.dataChangedRunId ?? "",
          },
        },
      },
      (sub) => this.matchesOptionalTenantScope(sub, input),
    );
  }

  // ==========================================================================
  // Tag 13: `client_event` (`GrokBotTranscriptWatchClientEvent`)
  // ==========================================================================

  async publishClientEvent(input: PublishClientEventInput): Promise<number> {
    const createdAt = toTimestamp(input.event.createdAt);
    const expiresAt = toTimestamp(input.event.expiresAt);
    const recipient = input.event.recipient;
    const payload = input.event.payload;
    const inferredOwnerUserId =
      input.ownerUserId ??
      (typeof recipient?.userId === "number" && Number.isFinite(recipient.userId)
        ? recipient.userId
        : undefined);
    const inferredAgentId =
      input.agentId ??
      (typeof recipient?.agentId === "string" && recipient.agentId.trim().length > 0
        ? recipient.agentId.trim()
        : typeof payload?.agentId === "string" && payload.agentId.trim().length > 0
          ? payload.agentId.trim()
          : undefined);
    return await this.broadcastFrame(
      {
        frame: {
          case: "clientEvent",
          value: {
            event: {
              eventId: input.event.eventId,
              ...(createdAt !== undefined ? { createdAt } : {}),
              ...(expiresAt !== undefined ? { expiresAt } : {}),
              ...(input.event.recipient !== undefined ? { recipient: input.event.recipient } : {}),
              ...(input.event.payload !== undefined ? { payload: input.event.payload } : {}),
            },
          },
        },
      },
      (sub) =>
        this.matchesOptionalTenantScope(sub, {
          ...(inferredOwnerUserId !== undefined ? { ownerUserId: inferredOwnerUserId } : {}),
          ...(inferredAgentId !== undefined ? { agentId: inferredAgentId } : {}),
        }),
    );
  }

  // ==========================================================================
  // Tag 14: `reply_preview` (`GrokBotTranscriptWatchReplyPreview`)
  // ==========================================================================

  /**
   * Publishes a `reply_preview` (Tag 14) ONLY to subscribers where `acceptReplyPreviews !== false`.
   */
  async publishReplyPreview(input: PublishReplyPreviewInput): Promise<number> {
    if (this.closed || this.subscribers.size === 0) return 0;
    const canonicalSessionId = normalizeGrokBotSessionId(input.sessionId);
    const fallbackSessionId = input.sessionId ?? canonicalSessionId;
    const nowMs = this.now();
    const timestampMs = toBigInt(input.timestampMs, nowMs);
    const expiresAtMs = toBigInt(input.expiresAtMs, nowMs + 30_000);

    let delivered = 0;
    await Promise.all(
      [...this.subscribers.values()].map(async (sub) => {
        if (!sub.acceptReplyPreviews) {
          return;
        }
        const aliases = this.resolveEchoedSessionAliases(sub, input.agentId, canonicalSessionId, fallbackSessionId);
        if (aliases.length === 0) return;
        let okForSub = false;
        for (const echoedSessionId of aliases) {
          const ok = await this.safeWrite(sub, {
            frame: {
              case: "replyPreview",
              value: {
                agentId: input.agentId,
                sessionId: echoedSessionId,
                entryId: input.entryId,
                seq: Math.max(0, Math.trunc(input.seq)),
                text: input.text,
                withdrawn: Boolean(input.withdrawn),
                timestampMs,
                expiresAtMs,
              },
            },
          });
          if (ok) okForSub = true;
        }
        if (okForSub) delivered += 1;
      }),
    );
    return delivered;
  }

  // ==========================================================================
  // Tag 15: `remote_browser_egress` (`GrokBotTranscriptWatchRemoteBrowserEgress`)
  // ==========================================================================

  async publishRemoteBrowserEgress(input: PublishRemoteBrowserEgressInput): Promise<number> {
    return await this.broadcastFrame(
      {
        frame: {
          case: "remoteBrowserEgress",
          value: {
            snapshot: Boolean(input.snapshot),
            wants: input.wants.map((w) => ({
              browserId: w.browserId,
              ownerHash: w.ownerHash,
              seq: toBigInt(w.seq, 0),
              computer: w.computer,
            })),
          },
        },
      },
      (sub) => this.matchesOptionalTenantScope(sub, input),
    );
  }

  /**
   * Gracefully shuts down the hub, clearing all renewal & heartbeat timers,
   * closing active Connect stream writers, and detaching from the ledger.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.unsubscribeLedger) {
      this.unsubscribeLedger();
      this.unsubscribeLedger = undefined;
    }

    for (const timer of this.liveRenewalTimers.values()) {
      clearInterval(timer);
    }
    this.liveRenewalTimers.clear();

    const activeSubs = [...this.subscribers.values()];
    this.subscribers.clear();

    await Promise.all(
      activeSubs.map(async (sub) => {
        sub.closeStream();
        if (!sub.writer.isClosed) {
          try {
            await sub.writer.close();
          } catch {
            // Ignore disconnect errors on close
          }
        }
      }),
    );
  }
}
