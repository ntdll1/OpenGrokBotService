import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import { ConnectRpcError } from "../proto/connect-framing.ts";
import type { ServerTranscriptLedgerDb } from "../transcript-watch/server-transcript-ledger-db.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;
const { GroupChatOrchestrator } = portedCore;

const GROK_BOT_AGENT_KIND_ROOM = 2;
const GROK_BOT_TURN_FAILURE_ACCOUNT_OWNER = 1;

export const DEFAULT_MAX_BOT_CHAIN_HOPS = 3;
export const DEFAULT_ROOM_MAX_MEMBER_MESSAGES = 10;
export const DEFAULT_ROOM_MAX_MESSAGES_PER_MEMBER_STEP = 3;

export interface ActiveRoomTurnState {
  readonly roomId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly epoch: number;
  readonly startedAtMs: number;
  preempted: boolean;
  activeMemberId?: string;
  readonly donePromise: Promise<void>;
}

export interface GroupRoomsControllerDeps {
  readonly host: BootedOpenSandHost;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  readonly resolveHostAgentDir: (agentId: string, session?: any) => string;
  readonly listRawHostAgents: () => Promise<any[]>;
  readonly authorizeMemberOwner: (memberAgentId: string, principal: AuthenticatedPrincipal) => void;
  readonly flushAgentPublisherDrained: (agentId: string) => Promise<void>;
  readonly healOpenTurnEntriesInLedger: (agentId: string, sessionId: string) => void;
  readonly syncAgentPreviewClientState: (agentId: string, userId?: number) => void;
  readonly resolveSessionAlias: (agentId: string) => string;
  readonly predictNextSendEntryId: (entries: readonly any[]) => string;
  readonly isIntentionalAbortError: (err: unknown) => boolean;
  readonly classifyFailureCode: (err: unknown) => number;
  readonly summarizeError: (err: unknown) => string;
  readonly maxBotChainHops?: number;
  readonly maxMemberMessagesPerTurn?: number;
  readonly maxMessagesPerMemberStep?: number;
}

export function isRoomRawHostAgent(raw: any): boolean {
  return Boolean(
    raw?.isGroup === true ||
      raw?.kind === "room" ||
      raw?.kind === GROK_BOT_AGENT_KIND_ROOM ||
      (raw?.isGroup === undefined &&
        Array.isArray(raw?.memberAgentIds) &&
        raw.memberAgentIds.length > 0),
  );
}

/**
 * Checks whether a group post text represents an explicit silence / pass token
 * (`""`, `"(pass)"`, `"pass"`, `"NO_REPLY"`, `"[NO_REPLY]"`, `"(no_reply)"`).
 */
export function isSilentGroupPassContent(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return true;
  if (/^\(?\s*pass\s*\)?[.!]?$/i.test(trimmed)) return true;
  if (/^[\[({]?\s*no[_ -]?reply\s*[\])}]?[.!]?$/i.test(trimmed)) return true;
  return false;
}

export function stripLeadingGroupPassToken(rawText: string): string {
  const trimmed = rawText.trim();
  if (isSilentGroupPassContent(trimmed)) return "";
  const leadingMatch = /^(?:\(\s*pass\s*\)|\[\s*no[_ -]?reply\s*\])[.!]?\s*(?:[-—–:;,]+\s*)?/i.exec(
    trimmed,
  );
  if (!leadingMatch) return rawText;
  const remainder = trimmed.slice(leadingMatch[0].length).trim();
  return /\w/.test(remainder) ? remainder : "";
}

/**
 * Enforces `e4c9fc7` `deliverableGroupPost` `SendMessage`-only room silence semantics:
 * empty / `(pass)` / `NO_REPLY` text posts are dropped (`undefined`) so silent bots
 * produce zero bubbles in the shared room transcript.
 */
export function normalizeRoomDeliverablePost(rawMsg: any): Record<string, unknown> | undefined {
  if (!rawMsg || typeof rawMsg !== "object") {
    return undefined;
  }
  const msgType = typeof rawMsg.type === "string" ? rawMsg.type : "";
  if (!msgType) {
    return undefined;
  }
  if (msgType === "text") {
    const rawContent = typeof rawMsg.content === "string" ? rawMsg.content : "";
    const cleaned = stripLeadingGroupPassToken(rawContent);
    if (cleaned.trim().length === 0 || isSilentGroupPassContent(cleaned)) {
      return undefined;
    }
    return cleaned === rawContent
      ? (rawMsg as Record<string, unknown>)
      : { ...(rawMsg as Record<string, unknown>), content: cleaned };
  }
  return rawMsg as Record<string, unknown>;
}

export function orderRoundSpeakers(memberIds: readonly string[], round: number): string[] {
  if (memberIds.length === 0) return [];
  const offset = ((round % memberIds.length) + memberIds.length) % memberIds.length;
  return [...memberIds.slice(offset), ...memberIds.slice(0, offset)];
}

export function buildMemberMentionHandles(member: { id: string; name: string }): string[] {
  const handles = new Set<string>();
  const idLower = member.id.trim().toLowerCase();
  if (idLower) {
    handles.add(idLower);
  }
  const rawNameLower = member.name.trim().toLowerCase().replace(/^@+/, "").trim();
  if (rawNameLower) {
    handles.add(rawNameLower);
    handles.add(rawNameLower.replace(/\s+/g, ""));
    const strippedBot = rawNameLower.replace(/[-_\s]*bot$/i, "").trim();
    if (strippedBot.length >= 3) {
      handles.add(strippedBot);
    }
    const firstWord = rawNameLower.split(/\s+/)[0];
    if (firstWord && firstWord.length >= 2) {
      handles.add(firstWord);
    }
  }
  return [...handles];
}

function findMentionBoundaryIndex(lowerText: string, handle: string): number {
  if (!handle) return -1;
  const needle = `@${handle}`;
  let idx = lowerText.indexOf(needle);
  while (idx >= 0) {
    const before = idx > 0 ? lowerText[idx - 1] : undefined;
    const after = lowerText[idx + needle.length];
    const isBeforeWord = before !== undefined && /[a-z0-9]/i.test(before);
    const isAfterWord = after !== undefined && /[a-z0-9_-]/i.test(after);
    if (!isBeforeWord && !isAfterWord) {
      return idx;
    }
    idx = lowerText.indexOf(needle, idx + 1);
  }
  return -1;
}

/**
 * Extracts `@BotName` / `@agentId` / `@everyone` / `@all` mentions in exact appearance order.
 */
export function extractOrderedRoomMentions(
  text: string,
  members: ReadonlyArray<{ id: string; name: string }>,
): { isEveryone: boolean; memberIds: string[] } {
  const lower = text.toLowerCase();
  const isEveryone = /(?:^|[^a-z0-9])@(?:everyone|all)\b/i.test(lower);
  const hits: Array<{ id: string; pos: number }> = [];
  for (const member of members) {
    let bestPos = -1;
    for (const handle of buildMemberMentionHandles(member)) {
      const pos = findMentionBoundaryIndex(lower, handle);
      if (pos >= 0 && (bestPos < 0 || pos < bestPos)) {
        bestPos = pos;
      }
    }
    if (bestPos >= 0) {
      hits.push({ id: member.id, pos: bestPos });
    }
  }
  hits.sort((a, b) => a.pos - b.pos);
  return {
    isEveryone,
    memberIds: hits.map((h) => h.id),
  };
}

/**
 * Multi-Bot `@mention` Room Orchestration Controller (`M5-T1A`).
 *
 * Bridges `e4c9fc7` `GroupChatGlue` + `GroupChatOrchestrator` onto `OpenGrokBotService`'s
 * dual-stack execution layer (Path A `SandAgentRunner` & Path B `AcpSandRunner`), providing:
 * - Tenant-isolated room member RBAC (`CreateGrokBotRoom` / `SetGrokBotRoomMembers`);
 * - `@BotName` / `@agentId` / `replyTo` priority wake routing;
 * - Bot-to-Bot `@mention` collaboration relay bounded by `maxBotChainHops`;
 * - Human Preemption (interrupting in-flight Bot chains immediately on new human message);
 * - `SendMessage`-only `deliverableGroupPost` silence discipline (0 draft / `NO_REPLY` leaks);
 * - Speaker attribution (`author: { id, name }`) aligned with `Grok Bot 1.17.0` renderer avatars.
 */
export class GroupRoomsController {
  private readonly deps: GroupRoomsControllerDeps;
  private maxBotChainHops: number;
  private readonly maxMemberMessagesPerTurn: number;
  private readonly maxMessagesPerMemberStep: number;
  private readonly activeRoomRuns = new Map<string, ActiveRoomTurnState>();
  private readonly roomPreemptEpochByRoom = new Map<string, number>();

  constructor(deps: GroupRoomsControllerDeps) {
    this.deps = deps;
    this.maxBotChainHops =
      typeof deps.maxBotChainHops === "number" &&
      Number.isFinite(deps.maxBotChainHops) &&
      deps.maxBotChainHops >= 0
        ? Math.trunc(deps.maxBotChainHops)
        : DEFAULT_MAX_BOT_CHAIN_HOPS;
    this.maxMemberMessagesPerTurn =
      typeof deps.maxMemberMessagesPerTurn === "number" && deps.maxMemberMessagesPerTurn > 0
        ? Math.trunc(deps.maxMemberMessagesPerTurn)
        : DEFAULT_ROOM_MAX_MEMBER_MESSAGES;
    this.maxMessagesPerMemberStep =
      typeof deps.maxMessagesPerMemberStep === "number" && deps.maxMessagesPerMemberStep > 0
        ? Math.trunc(deps.maxMessagesPerMemberStep)
        : DEFAULT_ROOM_MAX_MESSAGES_PER_MEMBER_STEP;
  }

  public getMaxBotChainHops(): number {
    return this.maxBotChainHops;
  }

  public setMaxBotChainHops(maxHops: number): void {
    if (Number.isFinite(maxHops) && maxHops >= 0) {
      this.maxBotChainHops = Math.trunc(maxHops);
    }
  }

  public isRoomAgentId(agentId: string): boolean {
    const trimmed = agentId.trim();
    if (!trimmed) return false;
    const tm = this.deps.host.sandHost.transcript as any;
    try {
      if (typeof tm?.groupChat?.isGroupAgentId === "function" && tm.groupChat.isGroupAgentId(trimmed)) {
        return true;
      }
      const agentDir = this.deps.resolveHostAgentDir(trimmed);
      return fs.existsSync(path.join(agentDir, "group.json"));
    } catch {
      return false;
    }
  }

  public hasActiveRoomRun(roomId: string): boolean {
    return this.activeRoomRuns.has(roomId.trim());
  }

  public getActiveRoomRun(roomId: string): ActiveRoomTurnState | undefined {
    return this.activeRoomRuns.get(roomId.trim());
  }

  /**
   * Validates that every requested member ID exists, is an individual Bot (not a nested Room),
   * and is owned by `principal` (throwing 403 `PermissionDenied` on cross-tenant member IDs).
   */
  public async validateAndAuthorizeRoomMemberIds(
    roomId: string | undefined,
    rawMemberIds: unknown,
    principal: AuthenticatedPrincipal,
  ): Promise<string[]> {
    const requested = Array.isArray(rawMemberIds)
      ? [...new Set(rawMemberIds.map((m) => String(m ?? "").trim()).filter(Boolean))]
      : [];
    if (requested.length === 0) {
      return [];
    }

    const allRaw = await this.deps.listRawHostAgents();
    const byId = new Map<string, any>(allRaw.map((a) => [String(a?.id ?? a?.agentId ?? ""), a]));

    for (const memberId of requested) {
      if (roomId && memberId === roomId) {
        throw ConnectRpcError.invalidArgument(`Room "${roomId}" cannot contain itself as a member`);
      }
      const target = byId.get(memberId);
      if (!target) {
        throw ConnectRpcError.notFound(`Member bot "${memberId}" not found`);
      }
      if (isRoomRawHostAgent(target)) {
        throw ConnectRpcError.invalidArgument(
          `Member "${memberId}" is a room; rooms can only contain individual bots`,
        );
      }
      this.deps.authorizeMemberOwner(memberId, principal);
    }

    return requested;
  }

  public async setRoomMembers(
    roomId: string,
    rawMemberIds: unknown,
    principal: AuthenticatedPrincipal,
  ): Promise<string[]> {
    if (!this.isRoomAgentId(roomId)) {
      throw ConnectRpcError.invalidArgument(`Agent "${roomId}" is not a multi-bot room`);
    }
    const memberIds = await this.validateAndAuthorizeRoomMemberIds(roomId, rawMemberIds, principal);
    if (memberIds.length === 0) {
      const groupJsonPath = path.join(this.deps.resolveHostAgentDir(roomId), "group.json");
      fs.writeFileSync(
        groupJsonPath,
        `${JSON.stringify({ version: 1, memberIds: [] }, null, 2)}\n`,
        "utf8",
      );
    } else {
      await this.deps.host.sandHost.transcript.setGroupMembers(roomId, memberIds);
    }
    return memberIds;
  }

  /**
   * Preempts and interrupts an in-flight multi-bot chain in `roomId` immediately
   * (invoked on mid-chain Human Preemption `SendGrokBotUserMessage`, `InterruptGrokBotAgentRun`,
   * `StartFreshGrokBotConversation`, or `RollBackGrokBotConversation`).
   */
  public preemptActiveRoomTurn(
    roomId: string,
    reason = "human_preemption",
  ): { hadActiveRun: boolean; donePromise?: Promise<void> } {
    const trimmedRoomId = roomId.trim();
    const nextPreemptEpoch = (this.roomPreemptEpochByRoom.get(trimmedRoomId) ?? 0) + 1;
    this.roomPreemptEpochByRoom.set(trimmedRoomId, nextPreemptEpoch);

    const activeRoom = this.activeRoomRuns.get(trimmedRoomId);
    const tm = this.deps.host.sandHost.transcript as any;
    let hadActiveRun = false;

    if (activeRoom) {
      hadActiveRun = true;
      activeRoom.preempted = true;
      try {
        const currentEpoch = Number(
          tm?.sendPipeline?.turnEpochs?.get?.(trimmedRoomId) ?? activeRoom.epoch,
        );
        tm?.sendPipeline?.turnEpochs?.set?.(trimmedRoomId, currentEpoch + 1);
      } catch {}

      const activeMemberId = activeRoom.activeMemberId;
      if (activeMemberId) {
        try {
          tm?.runnerRegistry?.activeGroupMemberRunners?.get?.(activeMemberId)?.interrupt?.(reason);
        } catch {}
        try {
          tm?.runnerRegistry?.interruptRun?.(activeMemberId, reason, "user_interrupt");
        } catch {}
      }
    }

    try {
      const groupConfigPath = path.join(this.deps.resolveHostAgentDir(trimmedRoomId), "group.json");
      if (fs.existsSync(groupConfigPath)) {
        const parsed = JSON.parse(fs.readFileSync(groupConfigPath, "utf8")) as {
          memberIds?: unknown[];
        };
        const memberIds = Array.isArray(parsed?.memberIds) ? parsed.memberIds.map(String) : [];
        for (const mid of memberIds) {
          const memberRunner = tm?.runnerRegistry?.activeGroupMemberRunners?.get?.(mid);
          if (memberRunner) {
            hadActiveRun = true;
            try {
              memberRunner.interrupt?.(reason);
            } catch {}
          }
        }
      }
    } catch {}

    return {
      hadActiveRun,
      ...(activeRoom ? { donePromise: activeRoom.donePromise } : {}),
    };
  }

  /**
   * Installs the `GroupChatGlue` + `GroupChatOrchestrator` bridge onto `SandHost.transcript.groupChat`.
   */
  public installBridge(): void {
    const tm = this.deps.host.sandHost.transcript as any;
    const groupChat = tm?.groupChat;
    if (!groupChat || groupChat.__ogbsGroupRoomsBridgeInstalled) {
      return;
    }
    groupChat.__ogbsGroupRoomsBridgeInstalled = true;

    // 1. Route self-hosted `"temporal"` member Bots through `runLocalRoomMemberTurn` ->
    //    `RoutingTurnExecutionProvider.createGroupMemberRunner` (supporting both Path A & Path B)
    //    when no external cloud `temporalMemberDelegate` is attached.
    const origMemberKindOf =
      typeof groupChat.memberKindOf === "function" ? groupChat.memberKindOf.bind(groupChat) : undefined;
    groupChat.memberKindOf = (memberId: string) => {
      if (tm.temporalMemberDelegate == null) {
        return "local";
      }
      return origMemberKindOf ? origMemberKindOf(memberId) : "local";
    };

    // 2. Enforce `deliverableGroupPost` `SendMessage`-only silence discipline and stamp
    //    `author: { id: member.id, name: member.name }` + `streaming: false` for `Grok Bot 1.17.0`
    groupChat.postGroupMemberMessage = (
      roomSession: any,
      member: { id: string; name: string },
      rawMessage: any,
    ) => {
      const normalizedMessage = normalizeRoomDeliverablePost(rawMessage);
      if (!normalizedMessage) {
        return undefined;
      }
      const roomId = String(roomSession?.id ?? "");
      const author = { id: String(member.id), name: String(member.name) };
      const isActive =
        tm?.sessions?.activeSession?.id === roomId &&
        tm?.sessions?.inMemoryTranscriptAgentId === roomId;
      const existingEntries: any[] = isActive
        ? (tm?.sessions?.getActiveTranscript?.() ?? roomSession.db.getTranscriptEntries())
        : roomSession.db.getTranscriptEntries();
      const entryId = this.deps.predictNextSendEntryId(existingEntries);
      const entry: Record<string, unknown> = {
        kind: "send-message",
        id: entryId,
        message: normalizedMessage,
        timestampMs: Date.now(),
        streaming: false,
        author,
      };

      if (isActive && typeof tm.appendEntry === "function") {
        tm.appendEntry(entry);
      } else {
        roomSession.db.appendTranscriptEntry(entry);
        tm.sessionStore?.markSessionActivity?.(roomSession);
        void tm.roster?.emitAgentUpdate?.(roomId);
      }
      return entry;
    };

    // 3. Multi-Bot `@mention` priority orchestration + Bot-to-Bot `@mention` relay (`maxBotChainHops`)
    //    + Human Preemption + `WatchGrokBotTranscripts` `agent_state` & sidebar preview sync
    groupChat.runGroupTurn = async (roomSession: any, epoch: number, options2: any = {}) => {
      const roomId = String(roomSession?.id ?? "");
      const sessionId = this.deps.resolveSessionAlias(roomId);
      const preemptEpochAtStart = this.roomPreemptEpochByRoom.get(roomId) ?? 0;
      const turnId = `room_turn_${crypto.randomUUID()}`;
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const roomTurnState: ActiveRoomTurnState = {
        roomId,
        sessionId,
        turnId,
        epoch,
        startedAtMs: Date.now(),
        preempted: false,
        donePromise,
      };
      this.activeRoomRuns.set(roomId, roomTurnState);

      const isTurnCurrent = (): boolean => {
        if (roomTurnState.preempted) return false;
        if ((this.roomPreemptEpochByRoom.get(roomId) ?? 0) !== preemptEpochAtStart) return false;
        if (typeof tm?.sendPipeline?.currentTurnEpoch === "function") {
          return tm.sendPipeline.currentTurnEpoch(roomSession) === epoch;
        }
        return true;
      };

      try {
        await this.deps.flushAgentPublisherDrained(roomId);
        this.deps.syncAgentPreviewClientState(roomId);

        const config3 = groupChat.localGroupConfig?.(path.dirname(String(roomSession.dbPath)));
        if (!config3 || !Array.isArray(config3.memberIds) || config3.memberIds.length === 0) {
          return;
        }

        const members: Array<{ id: string; name: string; description: string }> =
          await groupChat.resolveGroupMembers(config3.memberIds);
        if (members.length === 0 || !isTurnCurrent()) {
          return;
        }
        const memberById = new Map(members.map((m) => [m.id, m]));

        await this.deps.watchHub.updateAgentLiveState({
          agentId: roomId,
          sessionId,
          isRunning: true,
          isComposingMessage: true,
        });

        const baseDeps = groupChat.groupOrchestratorDeps(
          roomSession,
          epoch,
          options2?.traceCtx,
          options2?.lane ?? "background",
          undefined,
          options2?.attachments,
        );
        const orchestrator = new GroupChatOrchestrator({
          ...baseDeps,
          isCurrent: isTurnCurrent,
          runMemberTurn: async (memberReq: any) => {
            if (!isTurnCurrent()) {
              return [];
            }
            const rawSent: any[] = await baseDeps.runMemberTurn(memberReq);
            const cleaned: Record<string, unknown>[] = [];
            for (const item of Array.isArray(rawSent) ? rawSent : []) {
              const norm = normalizeRoomDeliverablePost(item);
              if (norm) {
                cleaned.push(norm);
              }
            }
            return cleaned;
          },
        } as any);

        const groupIdentity = groupChat.groupIdentityFor(roomSession);
        const isAttachmentOnlyTurn = options2?.isAttachmentOnlyTurn === true;

        let currentSpeakers: string[] = [];
        let initialHiddenPrompt: string | undefined;

        if (options2?.addressed && typeof options2.addressed.memberId === "string") {
          if (memberById.has(options2.addressed.memberId)) {
            currentSpeakers = [options2.addressed.memberId];
            initialHiddenPrompt =
              typeof options2.addressed.hiddenPrompt === "string"
                ? options2.addressed.hiddenPrompt
                : undefined;
          }
        } else if (isAttachmentOnlyTurn) {
          currentSpeakers = orderRoundSpeakers(
            members.map((m) => m.id),
            0,
          );
        } else {
          const rawEntries: any[] = roomSession.db.getTranscriptEntries();
          const entryById = new Map<string, any>(
            rawEntries
              .filter((e) => e && typeof e.id === "string")
              .map((e) => [String(e.id), e]),
          );
          // Inspect ONLY the latest triggering human message (plus any contiguous entries sharing
          // the exact same `batchId` or `clientNonce`) so a preempting human message never re-wakes
          // bots addressed in an earlier superseded/cancelled turn.
          let latestUserEntry: any | undefined;
          let latestUserIdx = -1;
          for (let i = rawEntries.length - 1; i >= 0; i--) {
            const e = rawEntries[i];
            if (e?.kind === "message" && e?.role === "user") {
              latestUserEntry = e;
              latestUserIdx = i;
              break;
            }
          }
          const latestUser: any[] = [];
          if (latestUserEntry && latestUserIdx >= 0) {
            latestUser.push(latestUserEntry);
            const batchKey =
              typeof latestUserEntry.batchId === "string" && latestUserEntry.batchId.length > 0
                ? latestUserEntry.batchId
                : undefined;
            const nonceKey =
              typeof latestUserEntry.clientNonce === "string" &&
              latestUserEntry.clientNonce.length > 0
                ? latestUserEntry.clientNonce
                : undefined;
            if (batchKey || nonceKey) {
              for (let i = latestUserIdx - 1; i >= 0; i--) {
                const prev = rawEntries[i];
                if (prev?.kind !== "message" || prev?.role !== "user") break;
                const sameBatch = Boolean(batchKey && prev.batchId === batchKey);
                const sameNonce = Boolean(nonceKey && prev.clientNonce === nonceKey);
                if (sameBatch || sameNonce) {
                  latestUser.unshift(prev);
                } else {
                  break;
                }
              }
            }
          }

          let everyoneMentioned = false;
          const orderedTargets: string[] = [];
          const pushTarget = (id: string) => {
            if (memberById.has(id) && !orderedTargets.includes(id)) {
              orderedTargets.push(id);
            }
          };

          for (const uEntry of latestUser) {
            if (typeof uEntry?.replyTo === "string" && uEntry.replyTo.length > 0) {
              const repliedEntry = entryById.get(uEntry.replyTo);
              const repliedAuthorId = repliedEntry?.author?.id;
              if (typeof repliedAuthorId === "string") {
                pushTarget(repliedAuthorId);
              }
            }
            const contentText = typeof uEntry?.content === "string" ? uEntry.content : "";
            const parsedMentions = extractOrderedRoomMentions(contentText, members);
            if (parsedMentions.isEveryone) {
              everyoneMentioned = true;
            }
            for (const mid of parsedMentions.memberIds) {
              pushTarget(mid);
            }
          }

          if (everyoneMentioned || orderedTargets.length === 0) {
            currentSpeakers = orderRoundSpeakers(
              members.map((m) => m.id),
              0,
            );
          } else {
            currentSpeakers = orderedTargets;
          }
        }

        let totalPostedMessages = 0;
        let stepCounter = 0;
        const lastSpokenStepByMember = new Map<string, number>();
        const maxHops = this.maxBotChainHops;

        for (let hop = 0; hop <= maxHops; hop++) {
          if (!isTurnCurrent() || currentSpeakers.length === 0) {
            break;
          }
          if (totalPostedMessages >= this.maxMemberMessagesPerTurn) {
            break;
          }

          const hopPosts: Array<{
            speakerId: string;
            postedAtStep: number;
            message: Record<string, unknown>;
          }> = [];
          const isWindingDown =
            hop === maxHops ||
            this.maxMemberMessagesPerTurn - totalPostedMessages <= 2;

          for (const speakerId of currentSpeakers) {
            if (!isTurnCurrent() || totalPostedMessages >= this.maxMemberMessagesPerTurn) {
              break;
            }
            const member = memberById.get(speakerId);
            if (!member) continue;

            roomTurnState.activeMemberId = member.id;
            const memberTurnId = `member_turn_${crypto.randomUUID()}`;
            try {
              await this.deps.watchHub.updateAgentLiveState({
                agentId: roomId,
                sessionId,
                isRunning: true,
                isComposingMessage: true,
                activeGroupMemberId: member.id,
                activity: {
                  kind: "tool_call",
                  tool: "RoomMemberTurn",
                  detail: member.name,
                  callId: memberTurnId,
                },
              });
              await this.deps.watchHub.updateAgentLiveState({
                agentId: member.id,
                sessionId: "",
                isRunning: true,
                isComposingMessage: true,
              });
            } catch {}

            let spokenMessages: any[] = [];
            try {
              spokenMessages = await (orchestrator as any).runOneTurn(
                groupIdentity,
                member,
                members,
                isWindingDown,
                hop === 0 && isAttachmentOnlyTurn,
                hop === 0 ? initialHiddenPrompt : undefined,
              );
            } finally {
              if (roomTurnState.activeMemberId === member.id) {
                roomTurnState.activeMemberId = undefined;
              }
              try {
                await this.deps.watchHub.settleTurn(
                  member.id,
                  {
                    turnId: memberTurnId,
                    outcome: isTurnCurrent() ? "completed" : "cancelled",
                    settledAtMs: Date.now(),
                    clientNonce: "",
                  },
                  { sessionId: "" },
                );
              } catch {}
            }

            // Human Preemption guard: never write stale bubbles from an interrupted/superseded hop
            if (!isTurnCurrent()) {
              break;
            }

            const thisStep = ++stepCounter;
            lastSpokenStepByMember.set(member.id, thisStep);

            let memberStepCount = 0;
            for (const rawSpoken of Array.isArray(spokenMessages) ? spokenMessages : []) {
              const deliverable = normalizeRoomDeliverablePost(rawSpoken);
              if (!deliverable) continue;
              const appended = groupChat.postGroupMemberMessage(roomSession, member, deliverable);
              if (appended) {
                hopPosts.push({
                  speakerId: member.id,
                  postedAtStep: thisStep,
                  message: deliverable,
                });
                totalPostedMessages += 1;
                memberStepCount += 1;
                await this.deps.flushAgentPublisherDrained(roomId);
                this.deps.syncAgentPreviewClientState(roomId);
              }
              if (
                memberStepCount >= this.maxMessagesPerMemberStep ||
                totalPostedMessages >= this.maxMemberMessagesPerTurn
              ) {
                break;
              }
            }
          }

          if (!isTurnCurrent() || hopPosts.length === 0 || hop >= maxHops) {
            break;
          }

          // Compute next Bot-to-Bot relay hop speakers from `@mentions` in this hop's Bot posts,
          // skipping any Bot that already spoke after that mention in the current hop.
          const relayTargets: string[] = [];
          const maybeAddRelayTarget = (targetId: string, postedAtStep: number) => {
            if (!memberById.has(targetId) || relayTargets.includes(targetId)) {
              return;
            }
            const lastSpokenAt = lastSpokenStepByMember.get(targetId) ?? -1;
            if (lastSpokenAt < postedAtStep) {
              relayTargets.push(targetId);
            }
          };

          for (const post of hopPosts) {
            const textContent =
              post.message.type === "text" && typeof post.message.content === "string"
                ? post.message.content
                : "";
            if (!textContent) continue;
            const mentions = extractOrderedRoomMentions(textContent, members);
            if (mentions.isEveryone) {
              for (const m of members) {
                if (m.id !== post.speakerId) {
                  maybeAddRelayTarget(m.id, post.postedAtStep);
                }
              }
            } else {
              for (const mid of mentions.memberIds) {
                if (mid !== post.speakerId) {
                  maybeAddRelayTarget(mid, post.postedAtStep);
                }
              }
            }
          }

          currentSpeakers = relayTargets;
        }

        await tm.roster?.emitAgentUpdate?.(roomId);
      } catch (err) {
        if (!this.deps.isIntentionalAbortError(err) && isTurnCurrent()) {
          try {
            await this.deps.watchHub.publishTurnFailed({
              agentId: roomId,
              sessionId,
              turnId,
              code: this.deps.classifyFailureCode(err),
              summary: this.deps.summarizeError(err),
              failedAtMs: Date.now(),
              account: GROK_BOT_TURN_FAILURE_ACCOUNT_OWNER,
              clientNonces: [],
            });
          } catch {}
        }
      } finally {
        try {
          tm.runLifecycle?.endSessionRun?.(roomSession);
        } catch {}

        const isLatestRoomRun = this.activeRoomRuns.get(roomId) === roomTurnState;
        if (isLatestRoomRun) {
          this.activeRoomRuns.delete(roomId);
        }

        try {
          await this.deps.flushAgentPublisherDrained(roomId);
          this.deps.healOpenTurnEntriesInLedger(roomId, sessionId);
          this.deps.syncAgentPreviewClientState(roomId);
        } catch {}

        if (isLatestRoomRun) {
          try {
            await this.deps.watchHub.settleTurn(
              roomId,
              {
                turnId,
                outcome: roomTurnState.preempted ? "cancelled" : "completed",
                settledAtMs: Date.now(),
                clientNonce: "",
              },
              { sessionId },
            );
          } catch {}
        }
        resolveDone();
      }
    };
  }
}
