import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MethodKind } from "@bufbuild/protobuf";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import type { OpenGrokBotConfig } from "../config.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import {
  AISERVER_V1_SERVICES_BY_TYPE_NAME,
  lookupMessageType,
} from "../proto/aiserver-v1-descriptors.ts";
import {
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
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";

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

export interface PersistedUserControlState {
  termsSeenAtMs: number;
  hasSeenOnboarding: boolean;
  mainAgentId: string;
  pinnedAgentIds: string[];
  xChatPinnedAgentIds: string[];
  sidebarSectionsJson: unknown[];
  userTimeZone: string;
  userTimeZoneOverride: string;
  jobRole: string;
  autoReviewInstructions: Record<string, unknown>;
  mcpSettings: Record<string, unknown>;
  machines: Record<
    string,
    {
      machineId: string;
      label: string;
      localToolPermission: string;
      messagesEnabled: boolean;
      kind: string;
      lastRegisteredAtMs: number;
      lastHeartbeatAtMs: number;
      credential: string;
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
  readonly userComputerHeartbeatMs?: number;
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
  private readonly stateFilePath: string;
  private state: PersistedUserControlState;
  private readonly userComputerHeartbeatMs: number;

  constructor(deps: GrokBotServiceAdapterDeps) {
    this.deps = deps;
    this.userComputerHeartbeatMs = deps.userComputerHeartbeatMs ?? 15_000;
    fs.mkdirSync(deps.config.dataDir, { recursive: true });
    this.stateFilePath = path.join(deps.config.dataDir, "control-plane-state.json");
    this.state = this.loadOrInitState();
  }

  private loadOrInitState(): PersistedUserControlState {
    if (fs.existsSync(this.stateFilePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, "utf8")) as Partial<PersistedUserControlState>;
        return {
          termsSeenAtMs: typeof parsed.termsSeenAtMs === "number" ? parsed.termsSeenAtMs : 0,
          hasSeenOnboarding: Boolean(parsed.hasSeenOnboarding ?? true),
          mainAgentId: typeof parsed.mainAgentId === "string" ? parsed.mainAgentId : "",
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
          machines:
            typeof parsed.machines === "object" && parsed.machines !== null
              ? parsed.machines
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
      pinnedAgentIds: [],
      xChatPinnedAgentIds: [],
      sidebarSectionsJson: [],
      userTimeZone: "UTC",
      userTimeZoneOverride: "",
      jobRole: "",
      autoReviewInstructions: { isEnabled: false, allowInstructions: [], blockInstructions: [] },
      mcpSettings: { servers: [], customInstructionsByName: {} },
      machines: {},
      updatedAtMs: now,
    };
  }

  private saveState(): void {
    this.state.updatedAtMs = Date.now();
    const tmp = `${this.stateFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.stateFilePath);
  }

  public setTermsSeenAtMs(tsMs: number): void {
    this.state.termsSeenAtMs = tsMs;
    this.saveState();
  }

  private requireAuth(ctx: ConnectHandlerContext): AuthenticatedPrincipal {
    const principal = this.deps.auth.authenticateRequest(ctx.req);
    if (!principal) {
      throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
    }
    return principal;
  }

  private buildStatsigBootstrapJson(): string {
    return JSON.stringify({
      feature_gates: {
        sand_transcript_server_tail: {
          name: "sand_transcript_server_tail",
          value: true,
          rule_id: "default",
          secondary_exposures: [],
        },
        sand_user_form: {
          name: "sand_user_form",
          value: true,
          rule_id: "default",
          secondary_exposures: [],
        },
        sand_widget_v0: {
          name: "sand_widget_v0",
          value: true,
          rule_id: "default",
          secondary_exposures: [],
        },
      },
      dynamic_configs: {},
      layer_configs: {},
    });
  }

  private buildRuntimeSettingsMessage(): Record<string, unknown> {
    return {
      updatedAtMs: toBigIntMs(this.state.updatedAtMs, Date.now()),
      pinnedAgents: { agentIds: [...this.state.pinnedAgentIds] },
      sidebarSections: { sections: [...this.state.sidebarSectionsJson] },
      hasSeenOnboarding: this.state.hasSeenOnboarding,
      mainAgentId: this.state.mainAgentId,
      termsSeenAtMs: toBigIntMs(this.state.termsSeenAtMs, 0),
      autoReviewInstructions: this.state.autoReviewInstructions,
      jobRole: this.state.jobRole,
      userTimeZoneOverride: this.state.userTimeZoneOverride,
      xChatPinnedAgents: { agentIds: [...this.state.xChatPinnedAgentIds] },
    };
  }

  private async listRawHostAgents(): Promise<any[]> {
    const raw = await this.deps.host.sandHost.transcript.listAgents();
    return Array.isArray(raw) ? raw : [];
  }

  private mapHostAgentToProto(
    raw: any,
    allRawById: ReadonlyMap<string, any>,
    principal: AuthenticatedPrincipal,
  ): Record<string, unknown> {
    const id = String(raw?.id ?? raw?.agentId ?? "");
    const isRoom = Boolean(raw?.isGroup || raw?.kind === "room" || Array.isArray(raw?.memberIds));
    const now = Date.now();
    const createdAtMs = toBigIntMs(raw?.createdAtMs ?? raw?.createdAt, now);
    const updatedAtMs = toBigIntMs(raw?.updatedAtMs ?? raw?.updatedAt, now);
    const clientState = this.deps.ledgerDb.getAgentClientState(id, principal.userId);

    const memberIds: string[] = isRoom && Array.isArray(raw?.memberIds)
      ? raw.memberIds.map((m: unknown) => String(m))
      : [];

    const seatedBots = memberIds.map((memberId) => {
      const m = allRawById.get(memberId);
      return {
        agentId: memberId,
        name: String(m?.name ?? memberId),
        avatarShape: String(m?.avatarShape ?? "circle"),
        avatarColor: String(m?.avatarColor ?? "#3b82f6"),
        ownerDisplayName: "Local Owner",
      };
    });

    return {
      id,
      legacyAgentId: id,
      agentId: id,
      name: String(raw?.name ?? (isRoom ? "Room" : "Assistant")),
      description: String(raw?.description ?? ""),
      title: String(raw?.title ?? raw?.name ?? ""),
      avatarShape: String(raw?.avatarShape ?? "circle"),
      avatarColor: String(raw?.avatarColor ?? (isRoom ? "#8b5cf6" : "#3b82f6")),
      avatarVersion: String(raw?.avatarVersion ?? "1"),
      createdAtMs,
      updatedAtMs,
      harness: "temporal",
      role: String(raw?.role ?? ""),
      visibility: GROK_BOT_AGENT_VISIBILITY_OWNER,
      viewerIsOwner: true,
      viewerCanManage: true,
      kind: isRoom ? GROK_BOT_AGENT_KIND_ROOM : GROK_BOT_AGENT_KIND_AGENT,
      memberAgentIds: memberIds,
      ownerDisplayName: "Local Owner",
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
    const all = await this.listRawHostAgents();
    const byId = new Map<string, any>(all.map((a) => [String(a?.id ?? a?.agentId ?? ""), a]));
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
      () => {
        const configJson = this.buildStatsigBootstrapJson();
        const hash = crypto.createHash("sha256").update(configJson).digest("hex").slice(0, 16);
        return {
          config: configJson,
          notModified: false,
          responseHash: hash,
        };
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
      freeTier: {
        standing: SAND_FREE_TIER_STANDING_COVERED,
      },
    }));

    registerUnary("aiserver.v1.DashboardService", "GetSandUsageStatus", () => ({
      usagePercent: 0,
      hasAvailableUsage: true,
      hasNonZeroIncludedLimit: true,
      wouldRefuseSend: false,
      isUnified: true,
    }));

    registerUnary("aiserver.v1.DashboardService", "RegisterSandMachine", (req) => {
      const now = Date.now();
      const machineId = String(req?.replacedMachineId || `machine_${crypto.randomUUID().slice(0, 12)}`);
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
      };
      this.saveState();
      return {
        credential,
        expiresAtMs: BigInt(now + 24 * 3600_000),
        credentialHeld: true,
      };
    });

    registerUnary("aiserver.v1.DashboardService", "ListSandMachines", () => ({
      machines: Object.values(this.state.machines).map((m) => ({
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

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotTermsSeen", () => ({
      termsSeenAtMs: toBigIntMs(this.state.termsSeenAtMs, 0),
      coveredByPaperAddendum: true,
    }));

    registerUnary("aiserver.v1.GrokBotService", "MarkGrokBotTermsSeen", () => {
      const now = Date.now();
      this.state.termsSeenAtMs = now;
      this.saveState();
      return {
        termsSeenAtMs: BigInt(now),
        coveredByPaperAddendum: true,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotUserRuntimeSettings", () => ({
      settings: this.buildRuntimeSettingsMessage(),
    }));

    registerUnary("aiserver.v1.GrokBotService", "UpdateGrokBotUserRuntimeSettings", async (req) => {
      if (req?.pinnedAgents?.agentIds) {
        this.state.pinnedAgentIds = [...req.pinnedAgents.agentIds].map(String);
      }
      if (req?.xChatPinnedAgents?.agentIds) {
        this.state.xChatPinnedAgentIds = [...req.xChatPinnedAgents.agentIds].map(String);
      }
      if (req?.sidebarSections?.sections) {
        this.state.sidebarSectionsJson = [...req.sidebarSections.sections];
      }
      if (typeof req?.hasSeenOnboarding === "boolean") {
        this.state.hasSeenOnboarding = req.hasSeenOnboarding;
      }
      if (typeof req?.userTimeZone === "string" && req.userTimeZone.length > 0) {
        this.state.userTimeZone = req.userTimeZone;
      }
      if (typeof req?.userTimeZoneOverride === "string") {
        this.state.userTimeZoneOverride = req.userTimeZoneOverride;
      }
      this.saveState();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED,
        agentId: this.state.mainAgentId || "",
        changedAtMs: Date.now(),
      });
      return {
        settings: this.buildRuntimeSettingsMessage(),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotMainAgent", async (req) => {
      const agentId = String(req?.agentId ?? "").trim();
      this.state.mainAgentId = agentId;
      if (agentId && !this.state.pinnedAgentIds.includes(agentId)) {
        this.state.pinnedAgentIds.unshift(agentId);
      }
      this.saveState();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_USER_SETTINGS_CHANGED,
        agentId,
        changedAtMs: Date.now(),
      });
      return {
        settings: this.buildRuntimeSettingsMessage(),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "EnsureGrokBotDefaultMainAgent", async (_req, principal) => {
      const existing = await this.listRawHostAgents();
      const nonRooms = existing.filter((a) => !a?.isGroup);
      if (this.state.mainAgentId && nonRooms.some((a) => String(a.id) === this.state.mainAgentId)) {
        return {
          agentId: this.state.mainAgentId,
          outcome: ENSURE_MAIN_OUTCOME_HAS_MAIN_AGENT,
        };
      }
      if (nonRooms.length > 0) {
        const firstId = String(nonRooms[0].id);
        this.state.mainAgentId = firstId;
        this.saveState();
        return {
          agentId: firstId,
          outcome: ENSURE_MAIN_OUTCOME_HAS_MAIN_AGENT,
        };
      }

      const created = await this.deps.host.sandHost.transcript.createAgent(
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
      this.state.mainAgentId = newId;
      if (!this.state.pinnedAgentIds.includes(newId)) {
        this.state.pinnedAgentIds.push(newId);
      }
      this.saveState();

      const protoAgent = await this.getMappedAgentOrThrow(newId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED,
        agentId: newId,
        changedAtMs: Date.now(),
        agent: protoAgent,
      });

      return {
        agentId: newId,
        outcome: ENSURE_MAIN_OUTCOME_CREATED,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotUserMcpSettings", () => ({
      settings: {
        ...this.state.mcpSettings,
        userTimeZone: this.state.userTimeZone,
        userTimeZoneOverride: this.state.userTimeZoneOverride,
        updatedAtMs: toBigIntMs(this.state.updatedAtMs, Date.now()),
      },
    }));

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotUserMcpSettings", (req) => {
      if (req?.settings) {
        this.state.mcpSettings = {
          servers: Array.isArray(req.settings.servers) ? req.settings.servers : [],
          customInstructionsByName:
            typeof req.settings.customInstructionsByName === "object" && req.settings.customInstructionsByName !== null
              ? req.settings.customInstructionsByName
              : {},
        };
      }
      this.saveState();
      return {
        settings: {
          ...this.state.mcpSettings,
          userTimeZone: this.state.userTimeZone,
          userTimeZoneOverride: this.state.userTimeZoneOverride,
          updatedAtMs: toBigIntMs(this.state.updatedAtMs, Date.now()),
        },
      };
    });

    // -------------------------------------------------------------------------
    // 4. GrokBotService — Roster (Temporal Agents & Multi-Bot Rooms CRUD)
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotAgents", async (_req, principal) => {
      const all = await this.listRawHostAgents();
      const byId = new Map<string, any>(all.map((a) => [String(a?.id ?? a?.agentId ?? ""), a]));
      const agents = all.map((raw) => this.mapHostAgentToProto(raw, byId, principal));
      return {
        agents,
        slackConnections: [],
        teamsConnections: [],
        xConnections: [],
        truncated: false,
      };
    });

    const handleCreateAgent = async (req: any, principal: AuthenticatedPrincipal) => {
      const requestedName = String(req?.name || "Assistant").trim() || "Assistant";
      const created = await this.deps.host.sandHost.transcript.createAgent(
        {
          ...(req?.agentId ? { id: String(req.agentId) } : {}),
          name: requestedName,
          description: String(req?.description ?? ""),
          title: String(req?.title ?? requestedName),
          avatarShape: String(req?.avatarShape || "circle"),
          avatarColor: String(req?.avatarColor || "#3b82f6"),
          purpose: String(req?.purpose ?? ""),
        },
        String(req?.origin || "user"),
        {
          harness: "temporal",
          isIntroductionSuppressed: true,
          isKickstartRequested: false,
        },
      );
      const agentId = String(created.agent.id);
      if (!this.state.mainAgentId) {
        this.state.mainAgentId = agentId;
        this.saveState();
      }
      const protoAgent = await this.getMappedAgentOrThrow(agentId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED,
        agentId,
        changedAtMs: Date.now(),
        agent: protoAgent,
      });
      return {
        agent: protoAgent,
        harness: GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL,
      };
    };

    registerUnary("aiserver.v1.GrokBotService", "CreateGrokBotTemporalAgent", handleCreateAgent);
    registerUnary("aiserver.v1.GrokBotService", "CreateGrokBotAgent", handleCreateAgent);

    registerUnary("aiserver.v1.GrokBotService", "UpdateGrokBotAgent", async (req, principal) => {
      const agentId = String(req?.id ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("UpdateGrokBotAgent requires id");
      }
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
      });
      return { agent: protoAgent };
    });

    registerUnary("aiserver.v1.GrokBotService", "DeleteGrokBotAgent", async (req) => {
      const agentId = String(req?.id ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("DeleteGrokBotAgent requires id");
      }
      await this.deps.host.sandHost.transcript.deleteAgents([agentId]);
      this.deps.ledgerDb.deleteAgentData(agentId);
      if (this.state.mainAgentId === agentId) {
        this.state.mainAgentId = "";
      }
      this.state.pinnedAgentIds = this.state.pinnedAgentIds.filter((id) => id !== agentId);
      this.saveState();
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_DELETED,
        agentId,
        changedAtMs: Date.now(),
      });
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "CreateGrokBotRoom", async (req, principal) => {
      const name = String(req?.name || "Multi-Bot Room").trim() || "Multi-Bot Room";
      const memberIds = Array.isArray(req?.memberAgentIds)
        ? req.memberAgentIds.map(String).filter(Boolean)
        : [];
      const createdGroup = await (this.deps.host.sandHost.transcript as any).createGroup({
        ...(req?.agentId ? { id: String(req.agentId) } : {}),
        name,
        description: String(req?.description ?? ""),
        memberIds,
      });
      const roomId = String(createdGroup.agent.id);
      const protoRoom = await this.getMappedAgentOrThrow(roomId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_AGENT_CREATED,
        agentId: roomId,
        changedAtMs: Date.now(),
        agent: protoRoom,
      });
      return { agent: protoRoom };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotRoomMembers", async (req, principal) => {
      const roomId = String(req?.agentId ?? "").trim();
      if (!roomId) {
        throw ConnectRpcError.invalidArgument("SetGrokBotRoomMembers requires agentId");
      }
      const memberIds = Array.isArray(req?.memberAgentIds)
        ? req.memberAgentIds.map(String).filter(Boolean)
        : [];
      await this.deps.host.sandHost.transcript.setGroupMembers(roomId, memberIds);
      const protoRoom = await this.getMappedAgentOrThrow(roomId, principal);
      await this.deps.watchHub.publishRosterChanged({
        kind: GROK_BOT_ROSTER_CHANGE_KIND_ROOM_MEMBERS_CHANGED,
        agentId: roomId,
        changedAtMs: Date.now(),
        agent: protoRoom,
      });
      return { agent: protoRoom };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentClientState", async (req, principal) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("SetGrokBotAgentClientState requires agentId");
      }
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
      async (req, writer, _principal, ctx) => {
        await this.deps.watchHub.handleWatchStream(req, writer, ctx);
      },
    );

    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotTranscriptEntries", (req) => {
      const agentId = String(req?.agentId ?? "").trim();
      if (!agentId) {
        throw ConnectRpcError.invalidArgument("ListGrokBotTranscriptEntries requires agentId");
      }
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
    // 6. GrokBotService — M1/M2 Sandbox Offline Placeholders & Migration Stream
    // -------------------------------------------------------------------------
    registerUnary("aiserver.v1.GrokBotService", "EnsureSandBox", async (req, principal, ctx) => {
      if (this.deps.ensureSandBoxOverride) {
        return await this.deps.ensureSandBoxOverride(req, principal, ctx);
      }
      return {
        runState: SAND_BOX_RUN_STATE_ABSENT,
        vncDisabled: true,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "GetSandBoxRunState", async (req, principal, ctx) => {
      if (this.deps.getSandBoxRunStateOverride) {
        return await this.deps.getSandBoxRunStateOverride(req, principal, ctx);
      }
      return {
        state: SAND_BOX_RUN_STATE_ABSENT,
        imageUpdateAvailable: false,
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
    registerUnary("aiserver.v1.GrokBotService", "IssueGrokBotUserComputerCredential", (req) => {
      const now = Date.now();
      const machineId = String(req?.machineId || "default-machine");
      const existing = this.state.machines[machineId]?.credential;
      const credential = existing || `uc_cred_${crypto.randomBytes(24).toString("base64url")}`;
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

    return {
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
  }
}
