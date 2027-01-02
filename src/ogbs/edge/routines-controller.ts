import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import type { BridgeRegistrableTool } from "../acp/internal-mcp-tool-bridge.ts";
import type { WorkerPoolRegistry } from "../box/worker-pool-registry.ts";
import type { OpenGrokBotConfig } from "../config.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import {
  ConnectCode,
  ConnectRpcError,
  type ConnectHandlerContext,
  type ConnectRpcDispatcher,
  type ConnectUnaryHandler,
} from "../proto/connect-framing.ts";
import {
  normalizeGrokBotSessionId,
  type ServerTranscriptLedgerDb,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";

export const ROUTINES_DB_FILENAME = "routines-automations.db";
export const CONTROL_PLANE_STATE_FILENAME = "control-plane-state.json";

/** Matches `e4c9fc7-core.cjs` `L441906` (`var AUTOMATION_WAKE_CUE = "[routine]"`). */
export const AUTOMATION_WAKE_CUE = "[routine]";

/** Matches `e4c9fc7-core.cjs` `L583204` (`var SAND_AUTOMATION_MIN_INTERVAL_MS = 5 * 6e4`). */
export const SAND_AUTOMATION_MIN_INTERVAL_MS = 5 * 60_000;

/** Matches `Grok Bot 1.17.0` `dist/node-agent-coordinator/main.cjs` Tag-8 family string. */
export const WATCH_FAMILY_AUTOMATIONS = "automations";

// Protobuf enum values from `aiserver-v1-descriptors.ts`
const AUTOMATION_ACTION_OPEN = 1;
const AUTOMATION_ACTION_TOGGLE = 2;
const AUTOMATION_ACTION_EDIT = 3;
const AUTOMATION_ACTION_DELETE = 4;

const AUTOMATION_POLICY_ACTION_CREATE = 1;
const AUTOMATION_POLICY_ACTION_CHANGE_POLICY = 2;

const AUTOMATION_SUGGESTION_ACCEPT_RESULT_ADDED = 1;
const AUTOMATION_SUGGESTION_ACCEPT_RESULT_ALREADY_ADDED = 2;

const AGENT_AUTOMATION_RERUN_RESULT_STARTED = 1;

export type RoutineTriggerSource = "manual" | "scheduled" | "card" | "page";

export interface AutomationRunHistoryEntry {
  readonly id: string;
  readonly trigger: RoutineTriggerSource;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly status: "ok" | "running" | "error";
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly entryId?: string;
  readonly detail?: string;
  readonly reportedOutcome?: {
    readonly kind: "done" | "failed";
    readonly summary?: string;
  };
}

export interface RoutinePurchaseRecord {
  readonly automationId: string;
  readonly maxPrice: number;
  readonly maxTotal: number;
  readonly currency: string;
  readonly storeDomain: string;
  readonly expiresAtMs: number;
  readonly cardVaultItemId: string;
  readonly storeUrl: string;
  readonly itemTitle: string;
  readonly variant: string;
  readonly shipToVaultItemId: string;
  readonly shipToName?: string;
  readonly shipToAddress?: string;
}

export interface AutomationRoutineRecord {
  readonly automationId: string;
  readonly routineId: string;
  readonly agentId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly prompt: string;
  readonly schedule: string;
  readonly timeZone: string;
  readonly triggerDescription: string;
  readonly isEnabled: boolean;
  readonly isTeamRoutine: boolean;
  readonly runAsUserId: number;
  readonly runAsDisplayName: string;
  readonly runAsBot: boolean;
  readonly isPosterRoutine: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly lastRunAtMs: number | null;
  readonly nextRunAtMs: number | null;
  readonly runs: readonly AutomationRunHistoryEntry[];
  readonly filePath: string;
}

export interface CreateAutomationRoutineInput {
  readonly agentId: string;
  readonly ownerUserId: string | number;
  readonly automationId?: string;
  readonly name: string;
  readonly prompt: string;
  readonly schedule: string;
  readonly timeZone?: string;
  readonly triggerDescription?: string;
  readonly isEnabled?: boolean;
  readonly isTeamRoutine?: boolean;
  readonly runAsDisplayName?: string;
  readonly runAsBot?: boolean;
  readonly bypassMinimumIntervalCheck?: boolean;
}

export interface UpdateAutomationRoutinePatch {
  readonly name?: string;
  readonly prompt?: string;
  readonly schedule?: string;
  readonly timeZone?: string;
  readonly triggerDescription?: string;
  readonly isEnabled?: boolean;
  readonly isTeamRoutine?: boolean;
  readonly bypassMinimumIntervalCheck?: boolean;
}

export type UpdateStateRoutineAction = "create" | "update" | "pause" | "resume" | "delete";

export interface UpdateStateRoutineInput {
  readonly agentId: string;
  readonly ownerUserId: string | number;
  readonly target?: string;
  readonly action: UpdateStateRoutineAction;
  readonly id?: string;
  readonly name?: string;
  readonly prompt?: string;
  readonly schedule?: string;
  readonly trigger?: { readonly type?: string; readonly schedule?: string };
  readonly enabled?: boolean;
  readonly timeZone?: string;
}

export interface UpdateStateRoutineResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly reason?: string;
  readonly routine?: AutomationRoutineRecord;
}

export interface RoutineTurnExecutionArgs {
  readonly agentId: string;
  readonly sessionId: string;
  readonly routine: AutomationRoutineRecord;
  readonly wakePrompt: string;
  readonly trigger: RoutineTriggerSource;
  readonly runId: string;
  readonly instructionOverride?: string;
}

export interface RoutineTurnExecutionOutcome {
  readonly assistantReply?: string;
  readonly entryId?: string;
  readonly requestId?: string;
  readonly silent?: boolean;
  readonly skipDefaultLedgerCommit?: boolean;
}

export type RoutineTurnCallback = (
  args: RoutineTurnExecutionArgs,
) => Promise<RoutineTurnExecutionOutcome | void> | RoutineTurnExecutionOutcome | void;

export interface RoutinesControllerDeps {
  readonly config: OpenGrokBotConfig;
  readonly auth: PkceAuthController;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  readonly host?: BootedOpenSandHost;
  readonly workerPool?: WorkerPoolRegistry;
  readonly dbPath?: string;
  readonly resolveAgentOwnerUserId?: (agentId: string) => string | undefined;
  readonly onRunRoutineTurn?: RoutineTurnCallback;
  readonly minimumIntervalMs?: number;
  readonly schedulerTickMs?: number;
  readonly now?: () => number;
}

// ============================================================================
// Cron & Fixed-Interval Schedule Parser, Minimum-Interval Guard & Next-Run Evaluator
// ============================================================================

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_ALIASES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export interface ParsedFiveFieldCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseCronFieldToken(
  token: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  normalizeSevenToZero = false,
): Set<number> {
  const out = new Set<number>();
  const replaceAlias = (raw: string): string => {
    if (!aliases) return raw;
    const upper = raw.toUpperCase();
    return aliases[upper] !== undefined ? String(aliases[upper]) : raw;
  };

  for (const part of token.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Empty cron field segment in "${token}"`);
    }
    const slashParts = trimmed.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step segment "${trimmed}"`);
    }
    const [rangePartRaw, stepRaw] = slashParts;
    const step = stepRaw !== undefined ? Number.parseInt(stepRaw, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${String(stepRaw)}"`);
    }

    const rangePart = rangePartRaw ?? "*";
    let rangeStart = min;
    let rangeEnd = max;
    if (rangePart !== "*" && rangePart !== "?") {
      const dashParts = rangePart.split("-");
      if (dashParts.length === 1) {
        const single = Number.parseInt(replaceAlias(dashParts[0]!), 10);
        if (!Number.isInteger(single)) {
          throw new Error(`Invalid cron value "${rangePart}"`);
        }
        const normalizedSingle = normalizeSevenToZero && single === 7 ? 0 : single;
        if (normalizedSingle < min || normalizedSingle > max) {
          throw new Error(`Cron value ${single} out of bounds [${min}, ${max}]`);
        }
        if (stepRaw === undefined) {
          out.add(normalizedSingle);
          continue;
        }
        rangeStart = normalizedSingle;
        rangeEnd = max;
      } else if (dashParts.length === 2) {
        let s = Number.parseInt(replaceAlias(dashParts[0]!), 10);
        let e = Number.parseInt(replaceAlias(dashParts[1]!), 10);
        if (!Number.isInteger(s) || !Number.isInteger(e)) {
          throw new Error(`Invalid cron range "${rangePart}"`);
        }
        if (normalizeSevenToZero && s === 7) s = 0;
        if (normalizeSevenToZero && e === 7 && s === 0) e = 0;
        const maxBound = normalizeSevenToZero ? 7 : max;
        if (s < min || s > maxBound || e < min || e > maxBound || s > e) {
          throw new Error(`Cron range "${rangePart}" out of bounds [${min}, ${max}]`);
        }
        rangeStart = s;
        rangeEnd = e;
      } else {
        throw new Error(`Malformed cron range "${rangePart}"`);
      }
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      const normalized = normalizeSevenToZero && v === 7 ? 0 : v;
      if (normalized >= min && normalized <= max) {
        out.add(normalized);
      }
    }
  }

  if (out.size === 0) {
    throw new Error(`Cron field "${token}" matched zero values`);
  }
  return out;
}

export function expandCronMacro(rawSchedule: string): string {
  const trimmed = rawSchedule.trim();
  switch (trimmed.toLowerCase()) {
    case "@hourly":
      return "0 * * * *";
    case "@daily":
    case "@midnight":
      return "0 0 * * *";
    case "@weekly":
      return "0 0 * * 0";
    case "@monthly":
      return "0 0 1 * *";
    default:
      return trimmed;
  }
}

export function parseFiveFieldCron(rawSchedule: string): ParsedFiveFieldCron {
  const expanded = expandCronMacro(rawSchedule);
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Expected 5-field cron expression, received "${rawSchedule}"`);
  }
  const [minField, hourField, domField, monthField, dowField] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    minutes: parseCronFieldToken(minField, 0, 59),
    hours: parseCronFieldToken(hourField, 0, 23),
    daysOfMonth: parseCronFieldToken(domField, 1, 31),
    months: parseCronFieldToken(monthField, 1, 12, MONTH_ALIASES),
    daysOfWeek: parseCronFieldToken(dowField, 0, 6, DOW_ALIASES, true),
    domWildcard: domField === "*" || domField === "?",
    dowWildcard: dowField === "*" || dowField === "?",
  };
}

export function parseFixedIntervalMs(rawSchedule: string): number | null {
  const trimmed = rawSchedule.trim();
  const match = /^(?:@every|every|interval:)\s*(\d+)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d)?$/i.exec(
    trimmed,
  );
  if (!match) {
    return null;
  }
  const amount = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  const unit = (match[2] ?? "ms").toLowerCase();
  switch (unit) {
    case "ms":
      return Math.max(10, amount);
    case "s":
    case "sec":
    case "secs":
      return amount * 1_000;
    case "m":
    case "min":
    case "mins":
      return amount * 60_000;
    case "h":
    case "hr":
    case "hrs":
      return amount * 3_600_000;
    case "d":
      return amount * 86_400_000;
    default:
      return null;
  }
}

function getZonedDateComponents(
  epochMs: number,
  timeZone?: string,
): { month: number; day: number; hour: number; minute: number; dayOfWeek: number } {
  const d = new Date(epochMs);
  if (!timeZone || timeZone === "UTC" || timeZone === "Etc/UTC") {
    return {
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      dayOfWeek: d.getUTCDay(),
    };
  }
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    const parts = fmt.formatToParts(d);
    let month = d.getUTCMonth() + 1;
    let day = d.getUTCDate();
    let hour = d.getUTCHours();
    let minute = d.getUTCMinutes();
    let dayOfWeek = d.getUTCDay();
    for (const p of parts) {
      if (p.type === "month") month = Number.parseInt(p.value, 10);
      else if (p.type === "day") day = Number.parseInt(p.value, 10);
      else if (p.type === "hour") {
        const h = Number.parseInt(p.value, 10);
        hour = h === 24 ? 0 : h;
      } else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
      else if (p.type === "weekday") {
        const mapped = DOW_ALIASES[p.value.slice(0, 3).toUpperCase()];
        if (mapped !== undefined) dayOfWeek = mapped;
      }
    }
    return { month, day, hour, minute, dayOfWeek };
  } catch {
    return {
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      dayOfWeek: d.getUTCDay(),
    };
  }
}

export function computeNextScheduleRunAtMs(
  schedule: string,
  afterMs: number,
  timeZone = "UTC",
): number | null {
  const intervalMs = parseFixedIntervalMs(schedule);
  if (intervalMs !== null) {
    return Math.trunc(afterMs) + intervalMs;
  }

  let parsed: ParsedFiveFieldCron;
  try {
    parsed = parseFiveFieldCron(schedule);
  } catch {
    return null;
  }

  let cursorMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxIterations = 527_040; // 366 days in minutes
  for (let i = 0; i < maxIterations; i += 1) {
    const parts = getZonedDateComponents(cursorMs, timeZone);
    if (!parsed.months.has(parts.month)) {
      cursorMs += 60_000 * 60;
      cursorMs = Math.floor(cursorMs / 3_600_000) * 3_600_000;
      continue;
    }
    const domMatch = parsed.daysOfMonth.has(parts.day);
    const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
    const dayMatches =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? dowMatch
          : parsed.dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatches) {
      cursorMs += 60_000 * 60;
      cursorMs = Math.floor(cursorMs / 3_600_000) * 3_600_000;
      continue;
    }
    if (!parsed.hours.has(parts.hour)) {
      cursorMs += 60_000 * (60 - parts.minute);
      continue;
    }
    if (!parsed.minutes.has(parts.minute)) {
      cursorMs += 60_000;
      continue;
    }
    return cursorMs;
  }
  return null;
}

/**
 * Computes the minimum firing gap (in milliseconds) for a cron or fixed-interval schedule
 * to enforce `e4c9fc7`'s `SAND_AUTOMATION_MIN_INTERVAL_MS` (5-minute minimum interval guard).
 */
export function estimateScheduleMinIntervalMs(schedule: string): number | null {
  const fixed = parseFixedIntervalMs(schedule);
  if (fixed !== null) {
    return fixed;
  }

  let parsed: ParsedFiveFieldCron;
  try {
    parsed = parseFiveFieldCron(schedule);
  } catch {
    return null;
  }

  const sortedMins = [...parsed.minutes].sort((a, b) => a - b);
  if (sortedMins.length >= 2) {
    let minGapMinutes = 60;
    for (let i = 1; i < sortedMins.length; i += 1) {
      minGapMinutes = Math.min(minGapMinutes, sortedMins[i]! - sortedMins[i - 1]!);
    }
    if (parsed.hours.size > 1) {
      const sortedHours = [...parsed.hours].sort((a, b) => a - b);
      let hasAdjacentHour = false;
      for (let i = 1; i < sortedHours.length; i += 1) {
        if (sortedHours[i]! - sortedHours[i - 1]! === 1) hasAdjacentHour = true;
      }
      if (sortedHours[0] === 0 && sortedHours[sortedHours.length - 1] === 23) {
        hasAdjacentHour = true;
      }
      if (hasAdjacentHour) {
        const wrapGap = 60 - sortedMins[sortedMins.length - 1]! + sortedMins[0]!;
        minGapMinutes = Math.min(minGapMinutes, wrapGap);
      }
    }
    return minGapMinutes * 60_000;
  }

  // Only 1 minute per matching hour -> minimum gap is at least 1 hour (3,600,000 ms)
  if (parsed.hours.size >= 2) {
    const sortedHours = [...parsed.hours].sort((a, b) => a - b);
    let minHourGap = 24;
    for (let i = 1; i < sortedHours.length; i += 1) {
      minHourGap = Math.min(minHourGap, sortedHours[i]! - sortedHours[i - 1]!);
    }
    const wrapHourGap = 24 - sortedHours[sortedHours.length - 1]! + sortedHours[0]!;
    minHourGap = Math.min(minHourGap, wrapHourGap);
    return minHourGap * 3_600_000;
  }

  return 24 * 3_600_000;
}

export function describeScheduleHumanReadable(schedule: string): string {
  const intervalMs = parseFixedIntervalMs(schedule);
  if (intervalMs !== null) {
    if (intervalMs < 1_000) return `Every ${intervalMs} ms`;
    if (intervalMs % 3_600_000 === 0) return `Every ${intervalMs / 3_600_000} hour(s)`;
    if (intervalMs % 60_000 === 0) return `Every ${intervalMs / 60_000} minute(s)`;
    if (intervalMs % 1_000 === 0) return `Every ${intervalMs / 1_000} second(s)`;
    return `Every ${intervalMs} ms`;
  }
  const expanded = expandCronMacro(schedule);
  const parts = expanded.split(/\s+/);
  if (parts.length === 5) {
    const [m, h, dom, mon, dow] = parts;
    if (m?.startsWith("*/") && h === "*" && dom === "*" && mon === "*" && dow === "*") {
      return `Every ${m.slice(2)} minutes`;
    }
    if (/^\d+$/.test(m ?? "") && h === "*" && dom === "*" && mon === "*" && dow === "*") {
      return `Every hour at :${String(Number.parseInt(m!, 10)).padStart(2, "0")}`;
    }
    if (/^\d+$/.test(m ?? "") && /^\d+$/.test(h ?? "") && dom === "*" && mon === "*" && dow === "*") {
      const hh = String(Number.parseInt(h!, 10)).padStart(2, "0");
      const mm = String(Number.parseInt(m!, 10)).padStart(2, "0");
      return `Every day at ${hh}:${mm}`;
    }
    if (/^\d+$/.test(m ?? "") && /^\d+$/.test(h ?? "") && dom === "*" && mon === "*" && dow === "1-5") {
      const hh = String(Number.parseInt(h!, 10)).padStart(2, "0");
      const mm = String(Number.parseInt(m!, 10)).padStart(2, "0");
      return `Weekdays at ${hh}:${mm}`;
    }
  }
  return `Scheduled (${schedule.trim()})`;
}

/**
 * Formats the hidden `[routine]` wake prompt matching `e4c9fc7-core.cjs` `buildAutomationWakePrompt` (`L696495`).
 */
export function buildRoutineWakePrompt(
  routine: Pick<
    AutomationRoutineRecord,
    "automationId" | "name" | "prompt" | "schedule" | "triggerDescription" | "timeZone"
  >,
  options?: {
    readonly trigger?: RoutineTriggerSource;
    readonly timeZone?: string;
    readonly nowMs?: number;
    readonly instructionOverride?: string;
  },
): string {
  const isManual = options?.trigger === "manual" || options?.trigger === "card" || options?.trigger === "page";
  const firedIso = new Date(options?.nowMs ?? Date.now()).toISOString();
  const described = `${routine.triggerDescription} (${routine.schedule})`;
  const opening = isManual
    ? [
        `${AUTOMATION_WAKE_CUE} "${routine.name}" (folder ${routine.automationId}) was run on demand. Trigger: ${described}, started ${firedIso}.`,
        "The user pressed Run now on this routine in the app; this is that run, not a message they typed.",
      ]
    : [
        `${AUTOMATION_WAKE_CUE} "${routine.name}" (folder ${routine.automationId}) is due. Trigger: ${described}, fired ${firedIso}.`,
        "This is your own routine firing on schedule, not a message the user just typed.",
      ];

  const effectivePrompt = options?.instructionOverride?.trim() || routine.prompt;
  return [
    ...opening,
    "What you saved to do each time:",
    effectivePrompt,
    isManual
      ? "Carry this out now. Keep it self-contained, since the user asked to run this now, but typed nothing new."
      : "Carry this out now. Keep it self-contained, since the schedule asked for this, not the user just now.",
  ].join("\n");
}

// ============================================================================
// RoutinesController (`*Automation*` + `1.17.0` `*Routine*` + Cron Scheduler)
// ============================================================================

const activeRoutinesByDbPath = new Map<string, RoutinesController>();

export class RoutinesController {
  private readonly deps: RoutinesControllerDeps;
  private readonly config: OpenGrokBotConfig;
  private readonly auth: PkceAuthController;
  private readonly ledgerDb: ServerTranscriptLedgerDb;
  private readonly watchHub: WatchGrokBotTranscriptsHub;
  private readonly host?: BootedOpenSandHost;
  private readonly workerPool?: WorkerPoolRegistry;
  private readonly minimumIntervalMs: number;
  private readonly now: () => number;

  private readonly dbPath: string;
  private readonly resolvedDbPathKey: string | undefined;
  private readonly db: DatabaseSync;
  private readonly controlPlaneStatePath: string;
  private controlPlaneStateMtimeMs = -1;
  private controlPlaneOwnersCache = new Map<string, string>();
  private readonly explicitAgentOwners = new Map<string, string>();
  private readonly hostAutomationStores = new Map<string, any>();
  private readonly inFlightRoutineKeys = new Set<string>();

  private schedulerTimer: ReturnType<typeof setInterval> | undefined;
  private activeTickPromise: Promise<void> | undefined;
  private closed = false;

  constructor(deps: RoutinesControllerDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.auth = deps.auth;
    this.ledgerDb = deps.ledgerDb;
    this.watchHub = deps.watchHub;
    this.host = deps.host;
    this.workerPool = deps.workerPool;
    this.minimumIntervalMs =
      deps.minimumIntervalMs !== undefined
        ? Math.max(0, Math.trunc(deps.minimumIntervalMs))
        : SAND_AUTOMATION_MIN_INTERVAL_MS;
    this.now = deps.now ?? (() => Date.now());

    fs.mkdirSync(this.config.dataDir, { recursive: true });
    this.dbPath = deps.dbPath ?? path.join(this.config.dataDir, ROUTINES_DB_FILENAME);
    this.resolvedDbPathKey = this.dbPath !== ":memory:" ? path.resolve(this.dbPath) : undefined;
    if (this.resolvedDbPathKey) {
      const prev = activeRoutinesByDbPath.get(this.resolvedDbPathKey);
      if (prev && prev !== this && !prev.isClosed) {
        void prev.close();
      }
      activeRoutinesByDbPath.set(this.resolvedDbPathKey, this);
    }
    this.controlPlaneStatePath = path.join(this.config.dataDir, CONTROL_PLANE_STATE_FILENAME);

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();

    const tickMs = Math.max(20, Math.trunc(deps.schedulerTickMs ?? 1_000));
    this.schedulerTimer = setInterval(() => {
      if (this.closed) return;
      void this.tickScheduler();
    }, tickMs);
    this.schedulerTimer.unref?.();
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public purgeAgent(agentId: string): void {
    if (this.closed) return;
    const trimmed = agentId.trim();
    if (!trimmed) return;
    this.explicitAgentOwners.delete(trimmed);
    const cachedStore = this.hostAutomationStores.get(trimmed);
    if (cachedStore) {
      try {
        cachedStore?.dir?.dispose?.();
      } catch {}
      this.hostAutomationStores.delete(trimmed);
    }
    try {
      const autoRows = this.db
        .prepare(`SELECT automation_id FROM agent_automations WHERE agent_id = ?`)
        .all(trimmed) as Array<{ automation_id?: string }>;
      for (const r of autoRows) {
        if (r?.automation_id) {
          this.db
            .prepare(`DELETE FROM automation_webhook_keys WHERE automation_id = ?`)
            .run(r.automation_id);
        }
      }
      this.db.prepare(`DELETE FROM agent_automations WHERE agent_id = ?`).run(trimmed);
      this.db.prepare(`DELETE FROM agent_routine_policies WHERE agent_id = ?`).run(trimmed);
      this.db.prepare(`DELETE FROM agent_routine_purchases WHERE agent_id = ?`).run(trimmed);
    } catch {
      // Ignore cleanup errors if DB already closing
    }
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.resolvedDbPathKey && activeRoutinesByDbPath.get(this.resolvedDbPathKey) === this) {
      activeRoutinesByDbPath.delete(this.resolvedDbPathKey);
    }

    if (this.schedulerTimer !== undefined) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
    if (this.activeTickPromise) {
      try {
        await this.activeTickPromise;
      } catch {
        // Ignore shutdown tick errors
      }
    }
    for (const store of this.hostAutomationStores.values()) {
      try {
        store?.dir?.dispose?.();
      } catch {}
    }
    this.hostAutomationStores.clear();
    try {
      this.db.close();
    } catch {
      // Already closed
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS agent_automations (
        automation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        schedule TEXT NOT NULL,
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        trigger_description TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        is_team_routine INTEGER NOT NULL DEFAULT 0,
        run_as_user_id INTEGER NOT NULL DEFAULT 1,
        run_as_display_name TEXT NOT NULL DEFAULT 'Local Owner',
        run_as_bot INTEGER NOT NULL DEFAULT 0,
        is_poster_routine INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        last_run_at_ms INTEGER,
        next_run_at_ms INTEGER,
        runs_json TEXT NOT NULL DEFAULT '[]',
        file_path TEXT NOT NULL,
        PRIMARY KEY (agent_id, automation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_automations_due
        ON agent_automations(is_enabled, next_run_at_ms);

      CREATE TABLE IF NOT EXISTS agent_routine_policies (
        agent_id TEXT PRIMARY KEY,
        allow_collaborator_creation INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_routine_purchases (
        agent_id TEXT NOT NULL,
        automation_id TEXT NOT NULL,
        purchase_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (agent_id, automation_id)
      );

      CREATE TABLE IF NOT EXISTS automation_webhook_keys (
        automation_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        api_key TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
    `);
  }

  // --------------------------------------------------------------------------
  // Authentication & Strict Multi-Tenant Ownership Enforcement
  // --------------------------------------------------------------------------

  private requireAuth(ctx: ConnectHandlerContext): AuthenticatedPrincipal {
    const principal = this.auth.authenticateRequest(ctx.req);
    if (!principal) {
      throw new ConnectRpcError(
        "Missing or invalid Authorization Bearer token",
        ConnectCode.Unauthenticated,
      );
    }
    return principal;
  }

  public bindAgentOwner(agentId: string, ownerUserId: string | number): void {
    const trimmed = agentId.trim();
    const owner = String(ownerUserId).trim();
    if (!trimmed || !owner) return;
    this.explicitAgentOwners.set(trimmed, owner);
    this.workerPool?.bindAgentToUser(trimmed, owner);
  }

  private refreshControlPlaneOwnersCache(): void {
    try {
      if (!fs.existsSync(this.controlPlaneStatePath)) {
        return;
      }
      const stat = fs.statSync(this.controlPlaneStatePath);
      if (stat.mtimeMs === this.controlPlaneStateMtimeMs) {
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.controlPlaneStatePath, "utf8")) as {
        agentOwners?: Record<string, unknown>;
        mainAgentId?: unknown;
      };
      const next = new Map<string, string>();
      if (parsed.agentOwners && typeof parsed.agentOwners === "object") {
        for (const [aid, uid] of Object.entries(parsed.agentOwners)) {
          if (typeof aid === "string" && aid.trim() && (typeof uid === "string" || typeof uid === "number")) {
            next.set(aid.trim(), String(uid).trim());
          }
        }
      }
      if (typeof parsed.mainAgentId === "string" && parsed.mainAgentId.trim() && !next.has(parsed.mainAgentId.trim())) {
        next.set(parsed.mainAgentId.trim(), String(this.auth.getDefaultOwnerProfile().userId));
      }
      this.controlPlaneOwnersCache = next;
      this.controlPlaneStateMtimeMs = stat.mtimeMs;
    } catch {
      // Ignore state cache refresh error
    }
  }

  public resolveAgentOwnerUserId(agentId: string): string | undefined {
    const trimmed = agentId.trim();
    if (!trimmed) return undefined;

    const explicit = this.explicitAgentOwners.get(trimmed);
    if (explicit) return explicit;

    const custom = this.deps.resolveAgentOwnerUserId?.(trimmed);
    if (custom) return String(custom).trim();

    const poolBound = this.workerPool?.getBoundUserForAgent(trimmed);
    if (poolBound) return String(poolBound).trim();

    const row = this.db
      .prepare(`SELECT owner_user_id FROM agent_automations WHERE agent_id = ? LIMIT 1`)
      .get(trimmed) as { owner_user_id?: string } | undefined;
    if (row?.owner_user_id) return row.owner_user_id;

    this.refreshControlPlaneOwnersCache();
    const cached = this.controlPlaneOwnersCache.get(trimmed);
    if (cached) return cached;

    this.controlPlaneStateMtimeMs = -1;
    this.refreshControlPlaneOwnersCache();
    return this.controlPlaneOwnersCache.get(trimmed);
  }

  private agentExistsInHostOrLedger(agentId: string): boolean {
    const tm = this.host?.sandHost.transcript as any;
    if (typeof tm?.sessionStore?.agentExists === "function" && tm.sessionStore.agentExists(agentId)) {
      return true;
    }
    const stream = this.ledgerDb.getStreamState(agentId, "");
    return Boolean(stream && (stream.currentGeneration > 0 || stream.lastSeq > 0n));
  }

  public assertAgentAccess(
    agentId: string | undefined | null,
    principal: AuthenticatedPrincipal,
  ): string {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    if (!trimmed) {
      throw new ConnectRpcError("agentId is required", ConnectCode.InvalidArgument);
    }

    const callerUserId = String(principal.userId).trim();
    const owner = this.resolveAgentOwnerUserId(trimmed);

    if (owner !== undefined) {
      if (owner !== callerUserId) {
        throw new ConnectRpcError(
          `Agent "${trimmed}" belongs to another tenant`,
          ConnectCode.PermissionDenied,
        );
      }
      return trimmed;
    }

    const defaultOwnerId = String(this.auth.getDefaultOwnerProfile().userId).trim();
    if (callerUserId !== defaultOwnerId) {
      throw new ConnectRpcError(
        `Agent "${trimmed}" is not owned by user "${callerUserId}"`,
        ConnectCode.PermissionDenied,
      );
    }

    if (this.host && !this.agentExistsInHostOrLedger(trimmed)) {
      throw new ConnectRpcError(
        `Agent "${trimmed}" is not registered to user "${callerUserId}"`,
        ConnectCode.PermissionDenied,
      );
    }

    this.explicitAgentOwners.set(trimmed, callerUserId);
    return trimmed;
  }

  public canPrincipalAccessAgent(agentId: string, principal: AuthenticatedPrincipal): boolean {
    try {
      this.assertAgentAccess(agentId, principal);
      return true;
    } catch {
      return false;
    }
  }

  public async getOwnedAgentIdsForPrincipal(principal: AuthenticatedPrincipal): Promise<Set<string>> {
    const callerUserId = String(principal.userId).trim();
    const candidates = new Set<string>();

    this.refreshControlPlaneOwnersCache();
    for (const [aid, uid] of this.controlPlaneOwnersCache.entries()) {
      if (uid === callerUserId) candidates.add(aid);
    }
    for (const [aid, uid] of this.explicitAgentOwners.entries()) {
      if (uid === callerUserId) candidates.add(aid);
    }
    const dbRows = this.db
      .prepare(`SELECT DISTINCT agent_id FROM agent_automations WHERE owner_user_id = ?`)
      .all(callerUserId) as Array<{ agent_id: string }>;
    for (const r of dbRows) candidates.add(r.agent_id);

    if (this.host) {
      try {
        const hostAgents = await this.host.sandHost.transcript.listAgents();
        if (Array.isArray(hostAgents)) {
          for (const raw of hostAgents) {
            const id = String(raw?.id ?? raw?.agentId ?? "").trim();
            if (id) candidates.add(id);
          }
        }
      } catch {
        // Ignore host roster query failures
      }
    }

    const owned = new Set<string>();
    for (const aid of candidates) {
      if (this.canPrincipalAccessAgent(aid, principal)) {
        owned.add(aid);
      }
    }
    return owned;
  }

  // --------------------------------------------------------------------------
  // Tenant-Isolated Tag-8 `agent_state_changed` (`families: ["automations"]`)
  // --------------------------------------------------------------------------

  public async broadcastAutomationsStateChanged(
    agentId: string,
    ownerUserId?: string | number,
  ): Promise<number> {
    if (this.closed || this.watchHub.isClosed) {
      return 0;
    }
    const targetOwner =
      ownerUserId !== undefined
        ? String(ownerUserId).trim()
        : this.resolveAgentOwnerUserId(agentId);

    const internalSubs = (this.watchHub as unknown as {
      subscribers?: Map<
        string,
        {
          readonly userId: number;
          readonly writer?: { readonly req?: Parameters<PkceAuthController["authenticateRequest"]>[0] };
        }
      >;
    }).subscribers;
    const internalSafeWrite = (this.watchHub as unknown as {
      safeWrite?: (sub: unknown, frame: PartialMessage<AnyMessage>) => Promise<boolean>;
    }).safeWrite;

    if (targetOwner && internalSubs instanceof Map && typeof internalSafeWrite === "function") {
      const resolveSubscriberOwner = (sub: {
        readonly userId: number;
        readonly writer?: { readonly req?: Parameters<PkceAuthController["authenticateRequest"]>[0] };
      }): string => {
        const req = sub.writer?.req;
        if (req) {
          const authed = this.auth.authenticateRequest(req);
          if (authed) {
            return String(authed.userId).trim();
          }
        }
        return String(sub.userId).trim();
      };

      let hasForeignTenantSubscriber = false;
      for (const sub of internalSubs.values()) {
        if (resolveSubscriberOwner(sub) !== targetOwner) {
          hasForeignTenantSubscriber = true;
          break;
        }
      }
      if (hasForeignTenantSubscriber) {
        const frame: PartialMessage<AnyMessage> = {
          frame: {
            case: "agentStateChanged",
            value: {
              agentId,
              families: [WATCH_FAMILY_AUTOMATIONS],
              changedAtMs: BigInt(Math.trunc(this.now())),
            },
          },
        };
        let delivered = 0;
        const matchingSubs = [...internalSubs.values()].filter(
          (sub) => resolveSubscriberOwner(sub) === targetOwner,
        );
        await Promise.all(
          matchingSubs.map(async (sub) => {
            const ok = await internalSafeWrite.call(this.watchHub, sub, frame);
            if (ok) delivered += 1;
          }),
        );
        return delivered;
      }
    }

    return await this.watchHub.publishAgentStateChanged({
      agentId,
      families: [WATCH_FAMILY_AUTOMATIONS],
      changedAtMs: this.now(),
    });
  }

  // --------------------------------------------------------------------------
  // `e4c9fc7` `FileAutomationStore` Bidirectional Bridge & `asar-1.17` `Ci(e)` Serialization
  // --------------------------------------------------------------------------

  private resolveHostAgentDir(agentId: string): string {
    const tm = this.host?.sandHost.transcript as any;
    if (typeof tm?.sessionStore?.getAgentDir === "function") {
      return tm.sessionStore.getAgentDir(agentId);
    }
    return path.join(this.config.cursorScratchDir, "agents", agentId);
  }

  private getHostAutomationStore(agentId: string): any | undefined {
    const cached = this.hostAutomationStores.get(agentId);
    if (cached) {
      return cached;
    }
    const tm = this.host?.sandHost.transcript as any;
    if (typeof tm?.sessionStore?.automationStoreFor === "function") {
      try {
        const store = tm.sessionStore.automationStoreFor(agentId);
        if (store) {
          this.hostAutomationStores.set(agentId, store);
        }
        return store;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private syncHostAutomationsIntoSqlite(agentId: string, ownerUserId: string, timeZone = "UTC"): void {
    const store = this.getHostAutomationStore(agentId);
    if (!store || typeof store.list !== "function") return;
    try {
      const hostList = store.list();
      if (!Array.isArray(hostList) || hostList.length === 0) return;

      for (const rec of hostList) {
        const automationId = typeof rec?.id === "string" ? rec.id.trim() : "";
        if (!automationId) continue;

        const existing = this.db
          .prepare(`SELECT automation_id FROM agent_automations WHERE agent_id = ? AND automation_id = ?`)
          .get(agentId, automationId) as { automation_id?: string } | undefined;
        if (existing?.automation_id) continue;

        const schedule = typeof rec?.schedule === "string" && rec.schedule.trim() ? rec.schedule.trim() : "0 9 * * *";
        const isEnabled = Boolean(rec?.isEnabled ?? true);
        const createdAtMs =
          typeof rec?.createdAt === "number" && Number.isFinite(rec.createdAt) ? Math.trunc(rec.createdAt) : this.now();
        const nextRunAtMs =
          typeof rec?.nextRunAt === "number" && Number.isFinite(rec.nextRunAt)
            ? Math.trunc(rec.nextRunAt)
            : isEnabled
              ? computeNextScheduleRunAtMs(schedule, this.now(), timeZone)
              : null;
        const filePath =
          typeof rec?.filePath === "string" && rec.filePath
            ? rec.filePath
            : path.join(this.resolveHostAgentDir(agentId), "automations", automationId, "config.json");

        this.db
          .prepare(
            `INSERT OR IGNORE INTO agent_automations
             (automation_id, agent_id, owner_user_id, name, prompt, schedule, time_zone, trigger_description,
              is_enabled, is_team_routine, run_as_user_id, run_as_display_name, run_as_bot, is_poster_routine,
              created_at_ms, updated_at_ms, last_run_at_ms, next_run_at_ms, runs_json, file_path)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Local Owner', 0, 0, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            automationId,
            agentId,
            ownerUserId,
            typeof rec?.name === "string" && rec.name.trim() ? rec.name.trim() : automationId,
            typeof rec?.prompt === "string" ? rec.prompt : "",
            schedule,
            timeZone,
            typeof rec?.triggerDescription === "string" && rec.triggerDescription
              ? rec.triggerDescription
              : describeScheduleHumanReadable(schedule),
            isEnabled ? 1 : 0,
            Number.parseInt(ownerUserId, 10) || 1,
            createdAtMs,
            createdAtMs,
            typeof rec?.lastRunAt === "number" ? Math.trunc(rec.lastRunAt) : null,
            nextRunAtMs,
            JSON.stringify(Array.isArray(rec?.runs) ? rec.runs : []),
            filePath,
          );
      }
    } catch {
      // Ignore host FileAutomationStore read errors
    }
  }

  private mapDbRowToRecord(row: {
    automation_id: string;
    agent_id: string;
    owner_user_id: string;
    name: string;
    prompt: string;
    schedule: string;
    time_zone: string;
    trigger_description: string;
    is_enabled: number;
    is_team_routine: number;
    run_as_user_id: number;
    run_as_display_name: string;
    run_as_bot: number;
    is_poster_routine: number;
    created_at_ms: number;
    updated_at_ms: number;
    last_run_at_ms: number | null;
    next_run_at_ms: number | null;
    runs_json: string;
    file_path: string;
  }): AutomationRoutineRecord {
    let runs: AutomationRunHistoryEntry[] = [];
    try {
      const parsed = JSON.parse(row.runs_json);
      if (Array.isArray(parsed)) {
        runs = parsed as AutomationRunHistoryEntry[];
      }
    } catch {}

    return {
      automationId: row.automation_id,
      routineId: row.automation_id, // 1:1 dual-alias mapping
      agentId: row.agent_id,
      ownerUserId: row.owner_user_id,
      name: row.name,
      prompt: row.prompt,
      schedule: row.schedule,
      timeZone: row.time_zone,
      triggerDescription: row.trigger_description,
      isEnabled: row.is_enabled === 1,
      isTeamRoutine: row.is_team_routine === 1,
      runAsUserId: row.run_as_user_id,
      runAsDisplayName: row.run_as_display_name,
      runAsBot: row.run_as_bot === 1,
      isPosterRoutine: row.is_poster_routine === 1,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      lastRunAtMs: row.last_run_at_ms,
      nextRunAtMs: row.next_run_at_ms,
      runs,
      filePath: row.file_path,
    };
  }

  /**
   * Produces a JSON string strictly conforming to `Grok Bot 1.17.0` `asar-1.17` `Ci(e)` validator:
   * `id`, `name`, `prompt`, `trigger` (`{ type: "cron", schedule }`), `schedule`, `triggerDescription`,
   * `triggerPresentation` (`{ version: 1, trigger }`), `isEnabled`, `createdAt`, `lastRunAt`, `nextRunAt`,
   * `helperScripts`, `runs`, `filePath`.
   */
  public buildRecordJson(rec: AutomationRoutineRecord): string {
    const wireCronSchedule =
      parseFixedIntervalMs(rec.schedule) !== null ? "*/5 * * * *" : expandCronMacro(rec.schedule);
    const triggerObj = {
      type: "cron",
      schedule: wireCronSchedule,
    };
    return JSON.stringify({
      id: rec.automationId,
      automationId: rec.automationId,
      routineId: rec.routineId,
      name: rec.name,
      prompt: rec.prompt,
      trigger: triggerObj,
      schedule: wireCronSchedule,
      triggerDescription: rec.triggerDescription,
      triggerPresentation: {
        version: 1,
        trigger: triggerObj,
      },
      isEnabled: rec.isEnabled,
      provenance: "user",
      createdAt: rec.createdAtMs,
      lastRunAt: rec.lastRunAtMs,
      nextRunAt: rec.nextRunAtMs,
      helperScripts: [],
      runs: rec.runs,
      filePath: rec.filePath,
    });
  }

  public buildTriggerPresentationJson(rec: AutomationRoutineRecord): string {
    const wireCronSchedule =
      parseFixedIntervalMs(rec.schedule) !== null ? "*/5 * * * *" : expandCronMacro(rec.schedule);
    return JSON.stringify({
      version: 1,
      trigger: {
        type: "cron",
        schedule: wireCronSchedule,
      },
    });
  }

  private formatProtoAutomation(rec: AutomationRoutineRecord): Record<string, unknown> {
    return {
      automationId: rec.automationId,
      recordJson: this.buildRecordJson(rec),
      viewerPermissions: {
        allowedActions: [
          AUTOMATION_ACTION_OPEN,
          AUTOMATION_ACTION_TOGGLE,
          AUTOMATION_ACTION_EDIT,
          AUTOMATION_ACTION_DELETE,
        ],
      },
      ownerAgentId: rec.agentId,
    };
  }

  private formatProtoRoutine(
    rec: AutomationRoutineRecord,
    viewerPrincipal?: AuthenticatedPrincipal,
  ): Record<string, unknown> {
    const wireCronSchedule =
      parseFixedIntervalMs(rec.schedule) !== null ? "*/5 * * * *" : expandCronMacro(rec.schedule);
    return {
      automationId: rec.automationId,
      routineId: rec.routineId,
      name: rec.name,
      triggerDescription: rec.triggerDescription,
      triggerPresentationJson: this.buildTriggerPresentationJson(rec),
      schedule: wireCronSchedule,
      isEnabled: rec.isEnabled,
      ...(rec.nextRunAtMs !== null ? { nextRunAtMs: BigInt(Math.trunc(rec.nextRunAtMs)) } : {}),
      createdAtMs: BigInt(Math.trunc(rec.createdAtMs)),
      runAsUserId: rec.runAsUserId,
      runAsDisplayName: rec.runAsDisplayName,
      runAsIsViewer: viewerPrincipal ? viewerPrincipal.userId === rec.runAsUserId : true,
      recordJson: this.buildRecordJson(rec),
      viewerPermissions: {
        allowedActions: [
          AUTOMATION_ACTION_OPEN,
          AUTOMATION_ACTION_TOGGLE,
          AUTOMATION_ACTION_EDIT,
          AUTOMATION_ACTION_DELETE,
        ],
      },
      isTeamRoutine: rec.isTeamRoutine,
      viewerCanSetForTeam: true,
      runAsBot: rec.runAsBot,
      isPosterRoutine: rec.isPosterRoutine,
    };
  }

  private validateScheduleOrThrow(
    schedule: string,
    bypassMinimumIntervalCheck = false,
  ): void {
    const fixed = parseFixedIntervalMs(schedule);
    if (fixed === null) {
      try {
        parseFiveFieldCron(schedule);
      } catch (err) {
        throw new ConnectRpcError(
          `Invalid cron or interval schedule "${schedule}": ${(err as Error).message}`,
          ConnectCode.InvalidArgument,
        );
      }
    }

    if (!bypassMinimumIntervalCheck && this.minimumIntervalMs > 0) {
      const minGap = estimateScheduleMinIntervalMs(schedule);
      if (minGap !== null && minGap < this.minimumIntervalMs) {
        throw new ConnectRpcError(
          `routine schedules must be at least ${Math.round(this.minimumIntervalMs / 60_000) || 1} minutes apart (received "${schedule}")`,
          ConnectCode.InvalidArgument,
        );
      }
    }
  }

  // --------------------------------------------------------------------------
  // Management CRUD & `UpdateState(target="routine")` Execution
  // --------------------------------------------------------------------------

  public async createRoutine(
    input: CreateAutomationRoutineInput,
  ): Promise<AutomationRoutineRecord> {
    const agentId = input.agentId.trim();
    const owner = String(input.ownerUserId).trim();
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    const schedule = input.schedule.trim();
    if (!agentId || !name || !prompt || !schedule) {
      throw new ConnectRpcError(
        "agentId, name, prompt, and schedule are required",
        ConnectCode.InvalidArgument,
      );
    }

    this.validateScheduleOrThrow(schedule, input.bypassMinimumIntervalCheck === true);
    this.bindAgentOwner(agentId, owner);

    const nowMs = this.now();
    const timeZone = (input.timeZone ?? "UTC").trim() || "UTC";
    const isEnabled = input.isEnabled !== false;
    const isTeamRoutine = Boolean(input.isTeamRoutine ?? false);
    const triggerDescription =
      (input.triggerDescription ?? "").trim() || describeScheduleHumanReadable(schedule);
    const nextRunAtMs = isEnabled ? computeNextScheduleRunAtMs(schedule, nowMs, timeZone) : null;

    let automationId =
      input.automationId?.trim() ||
      `${name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "routine"}-${crypto.randomUUID().slice(0, 8)}`;

    const hostStore = this.getHostAutomationStore(agentId);
    let filePath = path.join(this.resolveHostAgentDir(agentId), "automations", automationId, "config.json");
    const minGap = estimateScheduleMinIntervalMs(schedule);
    if (
      hostStore &&
      parseFixedIntervalMs(schedule) === null &&
      (minGap === null || minGap >= SAND_AUTOMATION_MIN_INTERVAL_MS) &&
      !input.automationId
    ) {
      try {
        const hostRec = hostStore.upsert(
          {
            name,
            prompt,
            trigger: { type: "cron", schedule: expandCronMacro(schedule) },
            isEnabled,
          },
          "user",
          nowMs,
        );
        if (typeof hostRec?.id === "string" && hostRec.id.trim()) {
          automationId = hostRec.id.trim();
          if (typeof hostRec.filePath === "string" && hostRec.filePath) {
            filePath = hostRec.filePath;
          }
        }
      } catch {
        // Fallback to SQLite primary record
      }
    }

    const runAsUserId = Number.parseInt(owner, 10) || 1;
    const runAsDisplayName = (input.runAsDisplayName ?? "Local Owner").trim() || "Local Owner";
    const runAsBot = Boolean(input.runAsBot ?? false);

    this.db
      .prepare(
        `INSERT INTO agent_automations
         (automation_id, agent_id, owner_user_id, name, prompt, schedule, time_zone, trigger_description,
          is_enabled, is_team_routine, run_as_user_id, run_as_display_name, run_as_bot, is_poster_routine,
          created_at_ms, updated_at_ms, last_run_at_ms, next_run_at_ms, runs_json, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, '[]', ?)
         ON CONFLICT(agent_id, automation_id) DO UPDATE SET
           name = excluded.name,
           prompt = excluded.prompt,
           schedule = excluded.schedule,
           time_zone = excluded.time_zone,
           trigger_description = excluded.trigger_description,
           is_enabled = excluded.is_enabled,
           is_team_routine = excluded.is_team_routine,
           updated_at_ms = excluded.updated_at_ms,
           next_run_at_ms = excluded.next_run_at_ms`,
      )
      .run(
        automationId,
        agentId,
        owner,
        name,
        prompt,
        schedule,
        timeZone,
        triggerDescription,
        isEnabled ? 1 : 0,
        isTeamRoutine ? 1 : 0,
        runAsUserId,
        runAsDisplayName,
        runAsBot ? 1 : 0,
        nowMs,
        nowMs,
        nextRunAtMs,
        filePath,
      );

    await this.broadcastAutomationsStateChanged(agentId, owner);
    return this.getRoutineOrThrow(agentId, automationId, owner);
  }

  public getRoutineOrThrow(
    agentId: string,
    automationId: string,
    ownerUserId: string | number,
  ): AutomationRoutineRecord {
    const owner = String(ownerUserId).trim();
    this.syncHostAutomationsIntoSqlite(agentId, owner);
    const row = this.db
      .prepare(
        `SELECT * FROM agent_automations
         WHERE agent_id = ? AND automation_id = ? AND owner_user_id = ?`,
      )
      .get(agentId, automationId, owner) as any;
    if (!row) {
      throw new ConnectRpcError(
        `Routine "${automationId}" not found for agent "${agentId}"`,
        ConnectCode.NotFound,
      );
    }
    return this.mapDbRowToRecord(row);
  }

  public listAgentRoutines(
    agentId: string,
    ownerUserId: string | number,
    timeZone = "UTC",
  ): AutomationRoutineRecord[] {
    const owner = String(ownerUserId).trim();
    this.syncHostAutomationsIntoSqlite(agentId, owner, timeZone || "UTC");
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_automations
         WHERE agent_id = ? AND owner_user_id = ?
         ORDER BY
           CASE WHEN next_run_at_ms IS NULL THEN 1 ELSE 0 END ASC,
           next_run_at_ms ASC,
           created_at_ms ASC`,
      )
      .all(agentId, owner) as any[];
    return rows.map((r) => this.mapDbRowToRecord(r));
  }

  public async updateRoutine(
    agentId: string,
    automationId: string,
    ownerUserId: string | number,
    patch: UpdateAutomationRoutinePatch,
  ): Promise<AutomationRoutineRecord> {
    const owner = String(ownerUserId).trim();
    const current = this.getRoutineOrThrow(agentId, automationId, owner);

    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    const nextPrompt = patch.prompt !== undefined ? patch.prompt.trim() : current.prompt;
    const nextSchedule = patch.schedule !== undefined ? patch.schedule.trim() : current.schedule;
    const nextTimeZone =
      patch.timeZone !== undefined && patch.timeZone.trim() ? patch.timeZone.trim() : current.timeZone;
    const nextEnabled = patch.isEnabled !== undefined ? patch.isEnabled : current.isEnabled;
    const nextForTeam = patch.isTeamRoutine !== undefined ? patch.isTeamRoutine : current.isTeamRoutine;

    if (!nextName || !nextPrompt) {
      throw new ConnectRpcError("name and prompt must remain non-empty", ConnectCode.InvalidArgument);
    }
    if (patch.schedule !== undefined) {
      this.validateScheduleOrThrow(nextSchedule, patch.bypassMinimumIntervalCheck === true);
    }

    const nextDesc =
      patch.triggerDescription !== undefined
        ? patch.triggerDescription.trim()
        : patch.schedule !== undefined
          ? describeScheduleHumanReadable(nextSchedule)
          : current.triggerDescription;

    const nowMs = this.now();
    const nextRunAtMs = nextEnabled
      ? computeNextScheduleRunAtMs(nextSchedule, nowMs, nextTimeZone)
      : null;

    this.db
      .prepare(
        `UPDATE agent_automations
         SET name = ?, prompt = ?, schedule = ?, time_zone = ?, trigger_description = ?,
             is_enabled = ?, is_team_routine = ?, updated_at_ms = ?, next_run_at_ms = ?
         WHERE agent_id = ? AND automation_id = ? AND owner_user_id = ?`,
      )
      .run(
        nextName,
        nextPrompt,
        nextSchedule,
        nextTimeZone,
        nextDesc,
        nextEnabled ? 1 : 0,
        nextForTeam ? 1 : 0,
        nowMs,
        nextRunAtMs,
        agentId,
        automationId,
        owner,
      );

    const hostStore = this.getHostAutomationStore(agentId);
    try {
      if (patch.isEnabled !== undefined) {
        hostStore?.setEnabled?.(automationId, nextEnabled);
      }
      const minGap = estimateScheduleMinIntervalMs(nextSchedule);
      if (
        (patch.name !== undefined || patch.prompt !== undefined || patch.schedule !== undefined) &&
        parseFixedIntervalMs(nextSchedule) === null &&
        (minGap === null || minGap >= SAND_AUTOMATION_MIN_INTERVAL_MS)
      ) {
        hostStore?.update?.(
          automationId,
          {
            name: nextName,
            prompt: nextPrompt,
            trigger: { type: "cron", schedule: expandCronMacro(nextSchedule) },
            isEnabled: nextEnabled,
          },
          "user",
        );
      }
    } catch {}

    await this.broadcastAutomationsStateChanged(agentId, owner);
    return this.getRoutineOrThrow(agentId, automationId, owner);
  }

  public async deleteRoutine(
    agentId: string,
    automationId: string,
    ownerUserId: string | number,
  ): Promise<boolean> {
    const owner = String(ownerUserId).trim();
    const res = this.db
      .prepare(
        `DELETE FROM agent_automations
         WHERE agent_id = ? AND automation_id = ? AND owner_user_id = ?`,
      )
      .run(agentId, automationId, owner);

    this.db
      .prepare(`DELETE FROM agent_routine_purchases WHERE agent_id = ? AND automation_id = ?`)
      .run(agentId, automationId);

    try {
      this.getHostAutomationStore(agentId)?.remove?.(automationId);
    } catch {}

    if (res.changes > 0) {
      await this.broadcastAutomationsStateChanged(agentId, owner);
      return true;
    }
    return false;
  }

  /**
   * Executes `e4c9fc7` `UpdateState(target="routine", action="create"|"update"|"pause"|"resume"|"delete")`
   * mutations with full 5-minute interval validation, `FileAutomationStore` sync, and Tag-8 Watch notifications.
   */
  public async executeUpdateStateRoutine(
    input: UpdateStateRoutineInput,
  ): Promise<UpdateStateRoutineResult> {
    if (input.target !== undefined && input.target !== "routine") {
      return {
        ok: false,
        reason: `Unsupported UpdateState target "${input.target}"; expected "routine".`,
      };
    }

    const agentId = input.agentId.trim();
    const owner = String(input.ownerUserId).trim();
    const rawSchedule = input.schedule ?? input.trigger?.schedule;

    try {
      switch (input.action) {
        case "create": {
          if (!input.name?.trim() || !input.prompt?.trim() || !rawSchedule?.trim()) {
            return {
              ok: false,
              reason: 'UpdateState(target="routine", action="create") requires name, prompt, and schedule.',
            };
          }
          const created = await this.createRoutine({
            agentId,
            ownerUserId: owner,
            ...(input.id?.trim() ? { automationId: input.id.trim() } : {}),
            name: input.name,
            prompt: input.prompt,
            schedule: rawSchedule,
            ...(input.timeZone ? { timeZone: input.timeZone } : {}),
            isEnabled: input.enabled ?? true,
          });
          return {
            ok: true,
            message: `Saved routine "${created.name}" (folder ${created.automationId}).`,
            routine: created,
          };
        }

        case "update": {
          const id = input.id?.trim();
          if (!id) {
            return { ok: false, reason: 'UpdateState(target="routine", action="update") requires id.' };
          }
          const updated = await this.updateRoutine(agentId, id, owner, {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
            ...(rawSchedule !== undefined ? { schedule: rawSchedule } : {}),
            ...(input.enabled !== undefined ? { isEnabled: input.enabled } : {}),
            ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
          });
          return {
            ok: true,
            message: `Updated routine "${updated.name}" (folder ${updated.automationId}).`,
            routine: updated,
          };
        }

        case "pause": {
          const id = input.id?.trim();
          if (!id) {
            return { ok: false, reason: 'UpdateState(target="routine", action="pause") requires id.' };
          }
          const paused = await this.updateRoutine(agentId, id, owner, { isEnabled: false });
          return {
            ok: true,
            message: `Paused routine "${paused.name}" (folder ${paused.automationId}).`,
            routine: paused,
          };
        }

        case "resume": {
          const id = input.id?.trim();
          if (!id) {
            return { ok: false, reason: 'UpdateState(target="routine", action="resume") requires id.' };
          }
          const resumed = await this.updateRoutine(agentId, id, owner, {
            isEnabled: true,
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
            ...(rawSchedule !== undefined ? { schedule: rawSchedule } : {}),
          });
          return {
            ok: true,
            message: `Resumed routine "${resumed.name}" (folder ${resumed.automationId}).`,
            routine: resumed,
          };
        }

        case "delete": {
          const id = input.id?.trim();
          if (!id) {
            return { ok: false, reason: 'UpdateState(target="routine", action="delete") requires id.' };
          }
          const deleted = await this.deleteRoutine(agentId, id, owner);
          if (!deleted) {
            return { ok: false, reason: `no routine with folder "${id}" exists.` };
          }
          return {
            ok: true,
            message: `Deleted routine (folder ${id}).`,
          };
        }

        default:
          return {
            ok: false,
            reason: `Unknown routine action "${String(input.action)}".`,
          };
      }
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof ConnectRpcError ? err.rawMessage : (err as Error).message,
      };
    }
  }

  /**
   * Builds an `InternalMcpToolBridge`-compatible `UpdateState` tool for `target: "routine"`
   * so ACP / MCP agents can create, update, pause, resume, and delete scheduled routines mid-turn.
   */
  public createUpdateStateRoutineTool(
    agentId: string,
    ownerUserId: string | number,
  ): BridgeRegistrableTool {
    return {
      name: "UpdateState",
      description:
        'Manage scheduled agent routines (`target: "routine"`, `action: "create" | "update" | "pause" | "resume" | "delete"`).',
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["routine"] },
          action: { type: "string", enum: ["create", "update", "pause", "resume", "delete"] },
          id: { type: "string" },
          name: { type: "string" },
          prompt: { type: "string" },
          schedule: { type: "string" },
          enabled: { type: "boolean" },
          timeZone: { type: "string" },
        },
        required: ["target", "action"],
      },
      execute: async (args: Record<string, unknown>) => {
        const out = await this.executeUpdateStateRoutine({
          agentId,
          ownerUserId,
          target: typeof args.target === "string" ? args.target : "routine",
          action: String(args.action ?? "") as UpdateStateRoutineAction,
          ...(typeof args.id === "string" ? { id: args.id } : {}),
          ...(typeof args.name === "string" ? { name: args.name } : {}),
          ...(typeof args.prompt === "string" ? { prompt: args.prompt } : {}),
          ...(typeof args.schedule === "string" ? { schedule: args.schedule } : {}),
          ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
          ...(typeof args.timeZone === "string" ? { timeZone: args.timeZone } : {}),
        });
        if (!out.ok) {
          throw new Error(out.reason ?? "UpdateState routine operation failed");
        }
        return out.message ?? "ok";
      },
    };
  }

  // --------------------------------------------------------------------------
  // Hidden `[routine]` Turn Trigger (`RunNow` + Cron Due Scheduler)
  // --------------------------------------------------------------------------

  public async runRoutineNow(
    agentId: string,
    automationId: string,
    ownerUserId: string | number,
    options?: {
      readonly sessionId?: string;
      readonly trigger?: RoutineTriggerSource;
      readonly instructionOverride?: string;
    },
  ): Promise<AutomationRunHistoryEntry> {
    const owner = String(ownerUserId).trim();
    const routine = this.getRoutineOrThrow(agentId, automationId, owner);
    return await this.fireRoutineTurn(routine, options?.trigger ?? "manual", {
      sessionId: options?.sessionId,
      instructionOverride: options?.instructionOverride,
    });
  }

  private async fireRoutineTurn(
    routine: AutomationRoutineRecord,
    trigger: RoutineTriggerSource,
    options?: {
      readonly sessionId?: string;
      readonly instructionOverride?: string;
    },
  ): Promise<AutomationRunHistoryEntry> {
    const runKey = `${routine.agentId}\0${routine.automationId}`;
    this.inFlightRoutineKeys.add(runKey);

    const startedAt = this.now();
    const runId = `rrun_${crypto.randomUUID()}`;
    const canonicalSessionId = normalizeGrokBotSessionId(options?.sessionId);
    const wakePrompt = buildRoutineWakePrompt(routine, {
      trigger,
      timeZone: routine.timeZone,
      nowMs: startedAt,
      ...(options?.instructionOverride ? { instructionOverride: options.instructionOverride } : {}),
    });

    let status: "ok" | "error" = "ok";
    let assistantEntryId = `routine_${runId.slice(5, 13)}_a`;
    let requestId = `req_${runId.slice(5, 17)}`;
    let replyText = `Completed routine "${routine.name}": ${options?.instructionOverride || routine.prompt}`;
    let detail: string | undefined;

    try {
      let skipDefaultCommit = false;
      let silent = false;

      if (this.deps.onRunRoutineTurn) {
        const outcome = await this.deps.onRunRoutineTurn({
          agentId: routine.agentId,
          sessionId: canonicalSessionId,
          routine,
          wakePrompt,
          trigger,
          runId,
          ...(options?.instructionOverride ? { instructionOverride: options.instructionOverride } : {}),
        });
        if (outcome?.assistantReply !== undefined) {
          replyText = outcome.assistantReply;
        }
        if (outcome?.entryId) {
          assistantEntryId = outcome.entryId;
        }
        if (outcome?.requestId) {
          requestId = outcome.requestId;
        }
        if (outcome?.silent === true) {
          silent = true;
        }
        if (outcome?.skipDefaultLedgerCommit === true) {
          skipDefaultCommit = true;
        }
      }

      if (!skipDefaultCommit && this.ledgerDb.isOpen) {
        // 1. Commit the hidden `[routine]` wake prompt entry (`isHidden: true`) matching `e4c9fc7` `fireAutomation`
        const wakeEntryId = `routine_${runId.slice(5, 13)}_w`;
        this.ledgerDb.appendOrUpdateEntry({
          agentId: routine.agentId,
          sessionId: canonicalSessionId,
          entryId: wakeEntryId,
          entryKind: "message",
          body: {
            id: wakeEntryId,
            kind: "message",
            role: "user",
            isHidden: true,
            requestSource: "automation",
            requestId,
            timestampMs: startedAt,
            automationWake: {
              id: routine.automationId,
              name: routine.name,
            },
            content: wakePrompt,
          },
        });

        // 2. Commit the visible `send-message` turn output unless the routine chose silence
        if (!silent && replyText.trim().length > 0) {
          const finishedEntryTs = this.now();
          this.ledgerDb.appendOrUpdateEntry({
            agentId: routine.agentId,
            sessionId: canonicalSessionId,
            entryId: assistantEntryId,
            entryKind: "send-message",
            body: {
              id: assistantEntryId,
              kind: "send-message",
              timestampMs: finishedEntryTs,
              requestId,
              automationId: routine.automationId,
              routineId: routine.routineId,
              streaming: false,
              message: {
                type: "text",
                content: replyText,
              },
            },
          });
        }
      }
    } catch (err) {
      status = "error";
      detail = err instanceof Error ? err.message : String(err);
    } finally {
      this.inFlightRoutineKeys.delete(runKey);
    }

    const finishedAt = Math.max(startedAt, this.now());
    const runEntry: AutomationRunHistoryEntry = {
      id: runId,
      trigger,
      startedAt,
      finishedAt,
      status,
      sessionId: canonicalSessionId,
      requestId,
      entryId: assistantEntryId,
      ...(detail ? { detail } : {}),
      reportedOutcome:
        status === "ok"
          ? { kind: "done", summary: replyText.slice(0, 240) }
          : { kind: "failed", ...(detail ? { summary: detail.slice(0, 240) } : {}) },
    };

    const freshRow = this.db
      .prepare(
        `SELECT runs_json, is_enabled, schedule, time_zone
         FROM agent_automations
         WHERE agent_id = ? AND automation_id = ?`,
      )
      .get(routine.agentId, routine.automationId) as
      | { runs_json: string; is_enabled: number; schedule: string; time_zone: string }
      | undefined;

    if (freshRow) {
      let existingRuns: AutomationRunHistoryEntry[] = [];
      try {
        const parsed = JSON.parse(freshRow.runs_json);
        if (Array.isArray(parsed)) existingRuns = parsed;
      } catch {}
      const updatedRuns = [runEntry, ...existingRuns].slice(0, 20);
      const nextRunAtMs =
        freshRow.is_enabled === 1
          ? computeNextScheduleRunAtMs(freshRow.schedule, finishedAt, freshRow.time_zone)
          : null;

      this.db
        .prepare(
          `UPDATE agent_automations
           SET last_run_at_ms = ?, next_run_at_ms = ?, runs_json = ?, updated_at_ms = ?
           WHERE agent_id = ? AND automation_id = ?`,
        )
        .run(
          finishedAt,
          nextRunAtMs,
          JSON.stringify(updatedRuns),
          finishedAt,
          routine.agentId,
          routine.automationId,
        );

      try {
        this.getHostAutomationStore(routine.agentId)?.writeRuns?.(routine.automationId, updatedRuns);
      } catch {}
    }

    await this.broadcastAutomationsStateChanged(routine.agentId, routine.ownerUserId);
    return runEntry;
  }

  public async tickScheduler(): Promise<void> {
    if (this.closed || this.activeTickPromise) {
      return;
    }
    const run = (async () => {
      const nowMs = this.now();
      const dueRows = this.db
        .prepare(
          `SELECT * FROM agent_automations
           WHERE is_enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?
           ORDER BY next_run_at_ms ASC
           LIMIT 16`,
        )
        .all(nowMs) as any[];

      for (const row of dueRows) {
        if (this.closed) break;
        const rec = this.mapDbRowToRecord(row);
        const runKey = `${rec.agentId}\0${rec.automationId}`;
        if (this.inFlightRoutineKeys.has(runKey)) {
          continue;
        }
        const provisionalNext = computeNextScheduleRunAtMs(
          rec.schedule,
          Math.max(nowMs, rec.nextRunAtMs ?? nowMs),
          rec.timeZone,
        );
        this.db
          .prepare(
            `UPDATE agent_automations SET next_run_at_ms = ? WHERE agent_id = ? AND automation_id = ?`,
          )
          .run(provisionalNext, rec.agentId, rec.automationId);

        await this.fireRoutineTurn(rec, "scheduled");
      }
    })();

    const tracked: Promise<void> = run.finally(() => {
      if (this.activeTickPromise === tracked) {
        this.activeTickPromise = undefined;
      }
    });
    this.activeTickPromise = tracked;
    await tracked;
  }

  // --------------------------------------------------------------------------
  // ConnectRPC Dispatcher Registration (`*Automation*` & `*Routine*` Dual Aliases)
  // --------------------------------------------------------------------------

  public registerOntoDispatcher(dispatcher: ConnectRpcDispatcher): ConnectRpcDispatcher {
    const mutableDispatcher = dispatcher as {
      unary?: Record<string, ConnectUnaryHandler>;
      implementedReadMethods?: Set<string>;
    };
    if (!mutableDispatcher.unary) {
      mutableDispatcher.unary = {};
    }
    if (!(mutableDispatcher.implementedReadMethods instanceof Set)) {
      mutableDispatcher.implementedReadMethods = new Set<string>(
        dispatcher.implementedReadMethods ? [...dispatcher.implementedReadMethods] : [],
      );
    }

    const unary = mutableDispatcher.unary;
    const implementedReadMethods = mutableDispatcher.implementedReadMethods;

    const registerUnary = (
      serviceFullName: string,
      methodName: string,
      handler: (
        req: any,
        principal: AuthenticatedPrincipal,
        ctx: ConnectHandlerContext,
      ) => Promise<Record<string, unknown>> | Record<string, unknown>,
    ): void => {
      const fullKey = `${serviceFullName}/${methodName}`;
      implementedReadMethods.add(fullKey);
      implementedReadMethods.add(methodName);
      unary[fullKey] = async (req, ctx) => {
        const principal = this.requireAuth(ctx);
        const out = await handler(req, principal, ctx);
        return new ctx.method.O(out as PartialMessage<AnyMessage>);
      };
    };

    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotAgentAutomations", (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const list = this.listAgentRoutines(agentId, principal.userId, String(req?.timeZone || "UTC"));
      return {
        automations: list.map((r) => this.formatProtoAutomation(r)),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotAccountAutomations", async (req, principal) => {
      const timeZone = String(req?.timeZone || "UTC");
      const requestedIds: string[] = Array.isArray(req?.agentIds)
        ? req.agentIds.map((x: unknown) => String(x).trim()).filter(Boolean)
        : [];

      let targetAgentIds: string[];
      if (requestedIds.length > 0) {
        for (const id of requestedIds) {
          this.assertAgentAccess(id, principal);
        }
        targetAgentIds = requestedIds;
      } else {
        targetAgentIds = [...(await this.getOwnedAgentIdsForPrincipal(principal))];
      }

      return {
        agents: targetAgentIds.map((agentId) => {
          const list = this.listAgentRoutines(agentId, principal.userId, timeZone);
          return {
            agentId,
            automations: list.map((r) => this.formatProtoAutomation(r)),
            unavailable: false,
            readIndividually: false,
          };
        }),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentAutomationEnabled", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      const timeZone = String(req?.timeZone || "UTC");
      await this.updateRoutine(agentId, automationId, principal.userId, {
        isEnabled: Boolean(req?.isEnabled),
        ...(req?.timeZone ? { timeZone } : {}),
      });
      const list = this.listAgentRoutines(agentId, principal.userId, timeZone);
      return {
        automations: list.map((r) => this.formatProtoAutomation(r)),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "DeleteGrokBotAgentAutomation", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      await this.deleteRoutine(agentId, automationId, principal.userId);
      const list = this.listAgentRoutines(agentId, principal.userId, String(req?.timeZone || "UTC"));
      return {
        automations: list.map((r) => this.formatProtoAutomation(r)),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "RunGrokBotAgentAutomationNow", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      await this.runRoutineNow(agentId, automationId, principal.userId, {
        sessionId: typeof req?.sessionId === "string" ? req.sessionId : "",
        trigger: "manual",
      });
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "ListGrokBotAgentRoutines", (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const list = this.listAgentRoutines(agentId, principal.userId, String(req?.timeZone || "UTC"));
      const policyRow = this.db
        .prepare(`SELECT allow_collaborator_creation FROM agent_routine_policies WHERE agent_id = ?`)
        .get(agentId) as { allow_collaborator_creation?: number } | undefined;

      return {
        routines: list.map((r) => this.formatProtoRoutine(r, principal)),
        routinePolicy: {
          allowCollaboratorCreation: policyRow?.allow_collaborator_creation === 1,
          viewerAllowedActions: [
            AUTOMATION_POLICY_ACTION_CREATE,
            AUTOMATION_POLICY_ACTION_CHANGE_POLICY,
          ],
        },
        listenerChannels: [],
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentRoutineEnabled", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      const updated = await this.updateRoutine(agentId, automationId, principal.userId, {
        isEnabled: Boolean(req?.isEnabled),
        ...(req?.timeZone ? { timeZone: String(req.timeZone) } : {}),
      });
      return {
        routine: this.formatProtoRoutine(updated, principal),
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "DeleteGrokBotAgentRoutine", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      await this.deleteRoutine(agentId, automationId, principal.userId);
      return {};
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotAgentRoutineForTeam", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      const updated = await this.updateRoutine(agentId, automationId, principal.userId, {
        isTeamRoutine: Boolean(req?.forTeam),
        ...(req?.timeZone ? { timeZone: String(req.timeZone) } : {}),
      });
      return {
        routine: this.formatProtoRoutine(updated, principal),
      };
    });

    registerUnary(
      "aiserver.v1.GrokBotService",
      "SetGrokBotAgentAllowCollaboratorAutomationCreation",
      (req, principal) => {
        const agentId = this.assertAgentAccess(req?.id, principal);
        const allow = Boolean(req?.allow);
        this.db
          .prepare(
            `INSERT INTO agent_routine_policies (agent_id, allow_collaborator_creation, updated_at_ms)
             VALUES (?, ?, ?)
             ON CONFLICT(agent_id) DO UPDATE SET
               allow_collaborator_creation = excluded.allow_collaborator_creation,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(agentId, allow ? 1 : 0, this.now());

        return {
          routinePolicy: {
            allowCollaboratorCreation: allow,
            viewerAllowedActions: [
              AUTOMATION_POLICY_ACTION_CREATE,
              AUTOMATION_POLICY_ACTION_CHANGE_POLICY,
            ],
          },
        };
      },
    );

    registerUnary("aiserver.v1.GrokBotService", "AcceptGrokBotAutomationSuggestion", async (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const entryId = String(req?.entryId ?? "").trim() || `suggest_${crypto.randomUUID().slice(0, 8)}`;
      const suggestionAutoId = `auto-${entryId.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
      const existing = this.db
        .prepare(`SELECT automation_id FROM agent_automations WHERE agent_id = ? AND automation_id = ?`)
        .get(agentId, suggestionAutoId) as { automation_id?: string } | undefined;

      if (existing?.automation_id && !req?.acceptsAutomationUpdate) {
        return {
          result: AUTOMATION_SUGGESTION_ACCEPT_RESULT_ALREADY_ADDED,
          automationId: suggestionAutoId,
          message: "Routine already added",
        };
      }

      const created = await this.createRoutine({
        agentId,
        ownerUserId: principal.userId,
        automationId: suggestionAutoId,
        name: `Routine (${entryId})`,
        prompt: `Run scheduled check from ${entryId}`,
        schedule: "0 9 * * *",
        timeZone: String(req?.timeZone || "UTC"),
        isEnabled: true,
      });

      return {
        result: AUTOMATION_SUGGESTION_ACCEPT_RESULT_ADDED,
        automationId: created.automationId,
        message: `Added routine "${created.name}"`,
      };
    });

    registerUnary(
      "aiserver.v1.GrokBotService",
      "RerunGrokBotAgentAutomationFromCard",
      async (req, principal) => {
        const agentId = this.assertAgentAccess(req?.agentId, principal);
        const automationId = String(req?.automationId ?? "").trim();
        if (!automationId) {
          throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
        }
        await this.runRoutineNow(agentId, automationId, principal.userId, { trigger: "card" });
        return {
          result: AGENT_AUTOMATION_RERUN_RESULT_STARTED,
        };
      },
    );

    registerUnary(
      "aiserver.v1.GrokBotService",
      "RunGrokBotAgentAutomationFromPage",
      async (req, principal) => {
        const agentId = this.assertAgentAccess(req?.agentId, principal);
        const automationId = String(req?.automationId ?? "").trim();
        if (!automationId) {
          throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
        }
        const run = await this.runRoutineNow(agentId, automationId, principal.userId, {
          trigger: "page",
          ...(typeof req?.instruction === "string" && req.instruction.trim()
            ? { instructionOverride: req.instruction.trim() }
            : {}),
        });
        return {
          runId: run.id,
        };
      },
    );

    registerUnary("aiserver.v1.GrokBotService", "GetGrokBotRoutinePurchase", (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      const row = this.db
        .prepare(
          `SELECT purchase_json FROM agent_routine_purchases WHERE agent_id = ? AND automation_id = ?`,
        )
        .get(agentId, automationId) as { purchase_json?: string } | undefined;
      if (!row?.purchase_json) {
        return {
          spent: false,
          inactive: true,
          clearedByEdit: false,
          cardUnavailable: false,
        };
      }
      const p = JSON.parse(row.purchase_json) as RoutinePurchaseRecord;
      return {
        purchase: {
          automationId: p.automationId,
          maxPrice: p.maxPrice,
          maxTotal: p.maxTotal,
          currency: p.currency,
          storeDomain: p.storeDomain,
          expiresAtMs: BigInt(Math.trunc(p.expiresAtMs)),
          cardVaultItemId: p.cardVaultItemId,
          storeUrl: p.storeUrl,
          itemTitle: p.itemTitle,
          variant: p.variant,
          shipToVaultItemId: p.shipToVaultItemId,
        },
        spent: false,
        inactive: false,
        clearedByEdit: false,
        cardUnavailable: false,
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "SetGrokBotRoutinePurchase", (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      this.getRoutineOrThrow(agentId, automationId, principal.userId);
      const storeUrl = String(req?.storeUrl ?? "");
      let storeDomain = "";
      try {
        storeDomain = storeUrl ? new URL(storeUrl).hostname : "";
      } catch {}
      const maxPrice = typeof req?.maxPrice === "number" ? req.maxPrice : 0;
      const expiresAtMs = Number(req?.expiresAtMs ?? this.now() + 86_400_000);
      const rec: RoutinePurchaseRecord = {
        automationId,
        maxPrice,
        maxTotal: maxPrice,
        currency: "USD",
        storeDomain,
        expiresAtMs,
        cardVaultItemId: String(req?.cardVaultItemId ?? ""),
        storeUrl,
        itemTitle: String(req?.itemTitle ?? ""),
        variant: String(req?.variant ?? ""),
        shipToVaultItemId: String(req?.shipToVaultItemId ?? ""),
      };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO agent_routine_purchases (agent_id, automation_id, purchase_json, updated_at_ms)
           VALUES (?, ?, ?, ?)`,
        )
        .run(agentId, automationId, JSON.stringify(rec), this.now());

      return {
        purchase: {
          automationId: rec.automationId,
          maxPrice: rec.maxPrice,
          maxTotal: rec.maxTotal,
          currency: rec.currency,
          storeDomain: rec.storeDomain,
          expiresAtMs: BigInt(Math.trunc(rec.expiresAtMs)),
          cardVaultItemId: rec.cardVaultItemId,
          storeUrl: rec.storeUrl,
          itemTitle: rec.itemTitle,
          variant: rec.variant,
          shipToVaultItemId: rec.shipToVaultItemId,
        },
      };
    });

    registerUnary("aiserver.v1.GrokBotService", "ClearGrokBotRoutinePurchase", (req, principal) => {
      const agentId = this.assertAgentAccess(req?.agentId, principal);
      const automationId = String(req?.automationId ?? "").trim();
      this.db
        .prepare(`DELETE FROM agent_routine_purchases WHERE agent_id = ? AND automation_id = ?`)
        .run(agentId, automationId);
      return {};
    });

    registerUnary("aiserver.v1.DashboardService", "CreateAutomationWebhookApiKey", (req, principal) => {
      const automationId = String(req?.automationId ?? "").trim();
      if (!automationId) {
        throw new ConnectRpcError("automationId is required", ConnectCode.InvalidArgument);
      }
      const existing = this.db
        .prepare(
          `SELECT api_key, owner_user_id FROM automation_webhook_keys WHERE automation_id = ?`,
        )
        .get(automationId) as { api_key: string; owner_user_id: string } | undefined;
      if (existing) {
        if (existing.owner_user_id !== String(principal.userId)) {
          throw new ConnectRpcError("Webhook key owned by another tenant", ConnectCode.PermissionDenied);
        }
        return { apiKey: existing.api_key };
      }
      const apiKey = `ogbs_whk_${crypto.randomBytes(24).toString("base64url")}`;
      this.db
        .prepare(
          `INSERT INTO automation_webhook_keys (automation_id, owner_user_id, api_key, created_at_ms)
           VALUES (?, ?, ?, ?)`,
        )
        .run(automationId, String(principal.userId), apiKey, this.now());
      return { apiKey };
    });

    return dispatcher;
  }
}

/**
 * Plugin-style registration entry point for `M5-T2A`:
 * instantiates a `RoutinesController`, registers all `*Automation*` and `1.17.0` `*Routine*`
 * ConnectRPC handlers onto `dispatcher`, and returns the controller instance.
 */
export function registerRoutinesController(
  dispatcher: ConnectRpcDispatcher,
  deps: RoutinesControllerDeps,
): RoutinesController {
  const controller = new RoutinesController(deps);
  controller.registerOntoDispatcher(dispatcher);
  return controller;
}

export function createRoutinesController(deps: RoutinesControllerDeps): RoutinesController {
  return new RoutinesController(deps);
}
