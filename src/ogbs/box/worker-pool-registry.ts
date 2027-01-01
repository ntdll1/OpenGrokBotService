import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  BoxEnvironmentUpdate,
  EnsureWindowOptions,
  ExecutorResourceAccessor,
  ReadyBoxConnection,
  SandBoxWindow,
  SandContext,
} from "../../ported/e4c9fc7-core.cjs";
import type { OpenGrokBotConfig, SandboxWorkerConfig } from "../config.ts";

/**
 * Strict whitelist pattern for `workerId` values used in URL path segments
 * (`/box-vnc/<worker_id>/*`, `/box-fork-vnc/<worker_id>/*`, `/box-gateway/<worker_id>/*`).
 * Additionally `.` and any `..` substring are explicitly rejected to block path traversal.
 */
export const WORKER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Domain separator used to derive the dedicated HMAC-SHA256 `network_token` signing subkey. */
export const NETWORK_TOKEN_SUBKEY_CONTEXT = "ogbs:sandbox-network-token:v1";

/** Default `network_token` TTL (1 hour). */
export const DEFAULT_NETWORK_TOKEN_TTL_MS = 3_600_000;

const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

export type WorkerIsolationMode = "exclusive-per-user" | "shared";

export type WorkerAccessErrorCode =
  | "INVALID_WORKER_ID"
  | "INVALID_USER_ID"
  | "INVALID_AGENT_ID"
  | "INVALID_WORKER_CONFIG"
  | "WORKER_NOT_FOUND"
  | "WORKER_DISABLED"
  | "WORKER_FORBIDDEN"
  | "NO_WORKER_AVAILABLE";

export class WorkerAccessError extends Error {
  public readonly statusCode: 400 | 403 | 404 | 503;
  public readonly code: WorkerAccessErrorCode;
  public readonly workerId?: string;
  public readonly userId?: string;

  constructor(options: {
    message: string;
    statusCode: 400 | 403 | 404 | 503;
    code: WorkerAccessErrorCode;
    workerId?: string;
    userId?: string;
  }) {
    super(options.message);
    this.name = "WorkerAccessError";
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.workerId = options.workerId;
    this.userId = options.userId;
  }
}

export interface WorkerEndpoint extends SandboxWorkerConfig {
  workerId: string;
  host: string;
  execPort: number;
  windowRouterPort: number;
  gatewayPort: number;
  vncPort: number;
  forkVncPort: number;
  execToken: string;
  execPeerToken?: string;
  gatewayToken: string;
  enabled: boolean;
  healthy: boolean;
  lastCheckedAtMs: number | null;
  execBaseUrl: string;
  windowRouterBaseUrl: string;
  gatewayBaseUrl: string;
  vncBaseUrl: string;
  forkVncBaseUrl: string;
}

export interface WorkerEndpointInput {
  workerId: string;
  host?: string;
  execPort?: number;
  windowRouterPort?: number;
  gatewayPort?: number;
  vncPort?: number;
  forkVncPort?: number;
  execUrl?: string;
  windowRouterUrl?: string;
  gatewayUrl?: string;
  vncUrl?: string;
  forkVncUrl?: string;
  execToken?: string;
  execPeerToken?: string;
  gatewayToken?: string;
  enabled?: boolean;
  healthy?: boolean;
  lastCheckedAtMs?: number | null;
}

export interface WorkerLeaseRecord {
  userId: string;
  agentId: string;
  workerId: string;
  assignedAtMs: number;
  updatedAtMs: number;
}

export interface NetworkTokenClaims {
  userId: number | string;
  workerId: string;
  iatMs: number;
  expMs: number;
  scope?: "sandbox-network";
}

export interface MintNetworkTokenInput {
  userId: number | string;
  workerId: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface VerifyNetworkTokenOptions {
  expectedWorkerId?: string;
  nowMs?: number;
  /**
   * When `true` (the default), verifies in real time that `claims.userId` still holds an active
   * lease on an enabled `claims.workerId` in this `WorkerPoolRegistry`.
   */
  checkLeaseRbac?: boolean;
}

export interface BuildEnsureSandBoxEndpointsInput {
  userId: number | string;
  agentId?: string;
  workerId?: string;
  publicBaseUrl?: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface EnsureSandBoxEndpoints {
  worker: WorkerEndpoint;
  networkToken: string;
  vncUrl: string;
  forkVncBaseUrl: string;
  gatewayUrl: string;
  expiresAtMs: number;
  credentialsRefreshAfterSeconds: number;
}

export interface WorkerPoolRegistryOptions {
  /** Explicit worker list overriding `SANDBOX_WORKERS_JSON` and single-worker `config.defaultWorker`. */
  readonly workers?: readonly WorkerEndpointInput[];
  /** Raw JSON array string of `WorkerEndpointInput` items (alternative to `env.SANDBOX_WORKERS_JSON`). */
  readonly workersJson?: string;
  /** Optional environment source for `SANDBOX_WORKERS_JSON` lookup. */
  readonly env?: NodeJS.ProcessEnv;
  /** SQLite path; defaults to `path.join(config.dataDir, "worker-pool.db")`. Supports `":memory:"`. */
  readonly dbPath?: string;
  /** Convenience flag setting `dbPath = ":memory:"` for isolated unit tests. */
  readonly inMemory?: boolean;
  /** Tenant isolation policy; defaults strictly to `"exclusive-per-user"`. */
  readonly isolationMode?: WorkerIsolationMode;
  /** Optional fallback `userId` used by `resolveWorkerForAgent` when an `agentId` has no explicit binding. */
  readonly defaultAgentUserId?: number | string;
  /** Injectable clock for deterministic TTL and lease timestamp testing. */
  readonly now?: () => number;
}

export type SandBoxRunStateLabel = "running" | "hibernated" | "starting" | "absent";

/**
 * Cross-module contract implemented by `RoutingWorkerSandBox` (`M3-T1`) and consumed by
 * `RemoteFileAndStoreBridge` (`M3-T2`) for zero-shared-disk `:1337` file staging,
 * remote artifact downloads, `SkillStore` sync, and `/cursor/stores` inspection.
 */
export interface IRemoteFileBox {
  isAvailable(agentId?: string): Promise<boolean>;
  ensureReady(ctx: SandContext, agentId: string): Promise<ReadyBoxConnection>;
  uploadFile(ctx: SandContext, agentId: string, boxPath: string, data: Uint8Array): Promise<void>;
  downloadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    opts?: { maxBytes?: number },
  ): Promise<Buffer>;
  resolveWorkerForAgent(agentId: string): WorkerEndpoint | undefined;
}

/**
 * Complete inner `SandBox` contract implemented by `RoutingWorkerSandBox` (`M3-T1`) and wrapped
 * by `e4c9fc7`'s native `HostBox` + `ForeverBoxService`.
 */
export interface IRoutingWorkerSandBox extends IRemoteFileBox {
  runState(ctx: SandContext, agentId: string): Promise<SandBoxRunStateLabel>;
  ensureWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    opts?: EnsureWindowOptions,
  ): Promise<SandBoxWindow>;
  releaseWindow(ctx: SandContext, agentId: string): Promise<void>;
  agentMcpHost(ctx: SandContext, agentId: string): Promise<unknown>;
  applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
  loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown>;
  mcpResourceAccessor(ctx: SandContext): Promise<ExecutorResourceAccessor>;
  listBoxes(): WorkerEndpoint[];
  maxWindows(): number;
  describe?(): string;
  isPreparing?(agentId: string): boolean;
  getAgentWindowIndex?(agentId: string): number | undefined;
  getAssignedWindowIndexes?(): Map<string, number> | Record<string, number>;
  refreshAssignedWindows?(ctx: SandContext): Promise<void>;
  getTerminalsFolder?(): string;
  getShellKeepAwakeCapMs?(): number | undefined;
  dispose?(): void | Promise<void>;
}

interface WorkerLeaseRow {
  user_id: string;
  agent_id: string;
  worker_id: string;
  assigned_at_ms: number;
  updated_at_ms: number;
}

/**
 * Validates `workerId` against `/^[A-Za-z0-9._-]{1,64}$/` while rejecting `.` and any `..` sequence.
 */
export function isValidWorkerId(workerId: unknown): workerId is string {
  if (typeof workerId !== "string") {
    return false;
  }
  if (!WORKER_ID_PATTERN.test(workerId)) {
    return false;
  }
  if (workerId === "." || workerId.includes("..")) {
    return false;
  }
  return true;
}

export function assertValidWorkerId(workerId: unknown): string {
  if (!isValidWorkerId(workerId)) {
    throw new WorkerAccessError({
      message: `Invalid sandbox workerId "${String(workerId)}": must match /^[A-Za-z0-9._-]{1,64}$/ without "." or ".."`,
      statusCode: 400,
      code: "INVALID_WORKER_ID",
      workerId: typeof workerId === "string" ? workerId : undefined,
    });
  }
  return workerId;
}

export function normalizeUserId(userId: number | string): string {
  if (typeof userId === "number") {
    if (!Number.isFinite(userId)) {
      throw new WorkerAccessError({
        message: `Invalid userId: ${String(userId)}`,
        statusCode: 400,
        code: "INVALID_USER_ID",
      });
    }
    return String(userId);
  }
  if (typeof userId === "string") {
    const trimmed = userId.trim();
    if (trimmed.length === 0) {
      throw new WorkerAccessError({
        message: "Invalid userId: empty string",
        statusCode: 400,
        code: "INVALID_USER_ID",
      });
    }
    return trimmed;
  }
  throw new WorkerAccessError({
    message: `Invalid userId type: ${typeof userId}`,
    statusCode: 400,
    code: "INVALID_USER_ID",
  });
}

function tryNormalizeUserId(userId: unknown): string | null {
  if (typeof userId !== "number" && typeof userId !== "string") {
    return null;
  }
  try {
    return normalizeUserId(userId);
  } catch {
    return null;
  }
}

function normalizeOptionalAgentId(agentId: string | undefined): string {
  if (agentId === undefined) {
    return "";
  }
  if (typeof agentId !== "string") {
    throw new WorkerAccessError({
      message: `Invalid agentId type: ${typeof agentId}`,
      statusCode: 400,
      code: "INVALID_AGENT_ID",
    });
  }
  return agentId.trim();
}

function assertNonEmptyAgentId(agentId: string): string {
  if (typeof agentId !== "string" || agentId.trim().length === 0) {
    throw new WorkerAccessError({
      message: "agentId must be a non-empty string",
      statusCode: 400,
      code: "INVALID_AGENT_ID",
    });
  }
  return agentId.trim();
}

export function formatWorkerHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[") && !trimmed.endsWith("]")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function normalizeHostForTransport(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function assertValidPort(port: number, label: string, workerId: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new WorkerAccessError({
      message: `Invalid ${label} (${String(port)}) for worker "${workerId}"`,
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
      workerId,
    });
  }
  return port;
}

function parseEndpointUrl(
  rawUrl: string | undefined,
  fallbackHost: string,
  fallbackPort: number,
  workerId: string,
  label: string,
): { host: string; port: number; baseUrl?: string } {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return { host: fallbackHost, port: fallbackPort };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WorkerAccessError({
      message: `Invalid ${label} URL "${rawUrl}" for worker "${workerId}"`,
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
      workerId,
    });
  }
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  assertValidPort(port, label, workerId);
  const host = normalizeHostForTransport(parsed.hostname);
  if (!host) {
    throw new WorkerAccessError({
      message: `Missing hostname in ${label} URL "${rawUrl}" for worker "${workerId}"`,
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
      workerId,
    });
  }
  return {
    host,
    port,
    baseUrl: `${parsed.protocol}//${formatWorkerHostForUrl(host)}:${port}`,
  };
}

export function getWorkerExecBaseUrl(worker: Pick<SandboxWorkerConfig, "host" | "execPort">): string {
  return `http://${formatWorkerHostForUrl(worker.host)}:${worker.execPort}`;
}

export function getWorkerWindowRouterBaseUrl(
  worker: Pick<SandboxWorkerConfig, "host" | "windowRouterPort">,
): string {
  return `http://${formatWorkerHostForUrl(worker.host)}:${worker.windowRouterPort}`;
}

export function getWorkerGatewayBaseUrl(
  worker: Pick<SandboxWorkerConfig, "host" | "gatewayPort">,
): string {
  return `http://${formatWorkerHostForUrl(worker.host)}:${worker.gatewayPort}`;
}

export function getWorkerVncBaseUrl(worker: Pick<SandboxWorkerConfig, "host" | "vncPort">): string {
  return `http://${formatWorkerHostForUrl(worker.host)}:${worker.vncPort}`;
}

export function getWorkerForkVncBaseUrl(
  worker: Pick<SandboxWorkerConfig, "host" | "forkVncPort">,
): string {
  return `http://${formatWorkerHostForUrl(worker.host)}:${worker.forkVncPort}`;
}

export function normalizeWorkerEndpoint(
  input: WorkerEndpointInput,
  defaults?: Partial<SandboxWorkerConfig>,
): WorkerEndpoint {
  if (!input || typeof input !== "object") {
    throw new WorkerAccessError({
      message: "Worker endpoint configuration must be an object",
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
    });
  }

  const workerId = assertValidWorkerId(input.workerId);
  const baseHostRaw = input.host ?? defaults?.host ?? "127.0.0.1";
  if (typeof baseHostRaw !== "string" || baseHostRaw.trim().length === 0) {
    throw new WorkerAccessError({
      message: `Invalid host for worker "${workerId}"`,
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
      workerId,
    });
  }

  const fallbackHost = normalizeHostForTransport(baseHostRaw);
  const execParsed = parseEndpointUrl(
    input.execUrl,
    fallbackHost,
    input.execPort ?? defaults?.execPort ?? 1337,
    workerId,
    "execPort",
  );
  const host = input.host ? fallbackHost : execParsed.host;

  const routerParsed = parseEndpointUrl(
    input.windowRouterUrl,
    host,
    input.windowRouterPort ?? defaults?.windowRouterPort ?? 1339,
    workerId,
    "windowRouterPort",
  );
  const gatewayParsed = parseEndpointUrl(
    input.gatewayUrl,
    host,
    input.gatewayPort ?? defaults?.gatewayPort ?? 1340,
    workerId,
    "gatewayPort",
  );
  const vncParsed = parseEndpointUrl(
    input.vncUrl,
    host,
    input.vncPort ?? defaults?.vncPort ?? 6080,
    workerId,
    "vncPort",
  );
  const forkVncParsed = parseEndpointUrl(
    input.forkVncUrl,
    host,
    input.forkVncPort ?? defaults?.forkVncPort ?? 6081,
    workerId,
    "forkVncPort",
  );

  const execPort = assertValidPort(execParsed.port, "execPort", workerId);
  const windowRouterPort = assertValidPort(routerParsed.port, "windowRouterPort", workerId);
  const gatewayPort = assertValidPort(gatewayParsed.port, "gatewayPort", workerId);
  const vncPort = assertValidPort(vncParsed.port, "vncPort", workerId);
  const forkVncPort = assertValidPort(forkVncParsed.port, "forkVncPort", workerId);

  const execTokenRaw = input.execToken ?? defaults?.execToken ?? "local";
  const execToken = typeof execTokenRaw === "string" && execTokenRaw.trim().length > 0
    ? execTokenRaw.trim()
    : "local";

  const execPeerTokenRaw = input.execPeerToken ?? defaults?.execPeerToken;
  const execPeerToken =
    typeof execPeerTokenRaw === "string" && execPeerTokenRaw.trim().length > 0
      ? execPeerTokenRaw.trim()
      : undefined;

  const gatewayTokenRaw = input.gatewayToken ?? defaults?.gatewayToken ?? "";
  const gatewayToken = typeof gatewayTokenRaw === "string" ? gatewayTokenRaw.trim() : "";

  const enabled = input.enabled ?? true;
  const healthy = input.healthy ?? true;
  const lastCheckedAtMs = input.lastCheckedAtMs ?? null;

  return {
    workerId,
    host,
    execPort,
    windowRouterPort,
    gatewayPort,
    vncPort,
    forkVncPort,
    execToken,
    ...(execPeerToken !== undefined ? { execPeerToken } : {}),
    gatewayToken,
    enabled: Boolean(enabled),
    healthy: Boolean(healthy),
    lastCheckedAtMs: typeof lastCheckedAtMs === "number" && Number.isFinite(lastCheckedAtMs)
      ? lastCheckedAtMs
      : null,
    execBaseUrl: execParsed.baseUrl ?? getWorkerExecBaseUrl({ host, execPort }),
    windowRouterBaseUrl:
      routerParsed.baseUrl ?? getWorkerWindowRouterBaseUrl({ host: routerParsed.host, windowRouterPort }),
    gatewayBaseUrl:
      gatewayParsed.baseUrl ?? getWorkerGatewayBaseUrl({ host: gatewayParsed.host, gatewayPort }),
    vncBaseUrl: vncParsed.baseUrl ?? getWorkerVncBaseUrl({ host: vncParsed.host, vncPort }),
    forkVncBaseUrl:
      forkVncParsed.baseUrl ?? getWorkerForkVncBaseUrl({ host: forkVncParsed.host, forkVncPort }),
  };
}

export function parseSandboxWorkersJson(
  rawJson: string,
  defaults?: Partial<SandboxWorkerConfig>,
): WorkerEndpoint[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new WorkerAccessError({
      message: `Failed to parse SANDBOX_WORKERS_JSON: ${err instanceof Error ? err.message : String(err)}`,
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
    });
  }
  if (!Array.isArray(parsed)) {
    throw new WorkerAccessError({
      message: "SANDBOX_WORKERS_JSON must be a JSON array of worker endpoint objects",
      statusCode: 400,
      code: "INVALID_WORKER_CONFIG",
    });
  }
  return parsed.map((entry) => normalizeWorkerEndpoint(entry as WorkerEndpointInput, defaults));
}

/**
 * Derives the dedicated 256-bit `network_token` HMAC key from `jwtSecret`:
 * `HMAC-SHA256("ogbs:sandbox-network-token:v1", jwtSecret)`.
 */
export function deriveNetworkTokenSubkey(jwtSecret: string): Buffer {
  if (typeof jwtSecret !== "string" || jwtSecret.trim().length === 0) {
    throw new Error("Cannot derive sandbox network_token subkey from an empty jwtSecret");
  }
  return crypto
    .createHmac("sha256", Buffer.from(jwtSecret, "utf8"))
    .update(NETWORK_TOKEN_SUBKEY_CONTEXT, "utf8")
    .digest();
}

function normalizeBaseUrl(publicBaseUrl: string): string {
  const trimmed = publicBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("publicBaseUrl must be a non-empty URL");
  }
  return trimmed;
}

/**
 * Builds the primary `:6080` VNC URL consumed by `1.17.0` `iot()`, `xv()`, and `bPn()`.
 * `bPn(vncUrl)` resolves `?path=` relative to `url.origin` root, while static ES module/CSS
 * subresources load under `/box-vnc/<workerId>/*`.
 */
export function buildPrimaryVncUrl(
  publicBaseUrl: string,
  workerId: string,
  networkToken: string,
): string {
  const base = normalizeBaseUrl(publicBaseUrl);
  const safeWorkerId = assertValidWorkerId(workerId);
  const encodedWorkerId = encodeURIComponent(safeWorkerId);
  const wsPath = `box-vnc/${safeWorkerId}/websockify`;
  return `${base}/box-vnc/${encodedWorkerId}/vnc.html?path=${encodeURIComponent(wsPath)}&network_token=${encodeURIComponent(networkToken)}`;
}

/**
 * Builds the `:6081` forked-window base URL consumed by `1.17.0` `mg()`.
 */
export function buildForkVncBaseUrl(publicBaseUrl: string, workerId: string): string {
  const base = normalizeBaseUrl(publicBaseUrl);
  const safeWorkerId = assertValidWorkerId(workerId);
  return `${base}/box-fork-vnc/${encodeURIComponent(safeWorkerId)}`;
}

/**
 * Helper reproducing `1.17.0` `mg(forkVncBaseUrl, windowIndex, networkToken)` URL construction
 * for secondary X11/Chromium displays (`windowIndex >= 2`).
 */
export function buildForkWindowVncUrl(
  publicBaseUrl: string,
  workerId: string,
  windowIndex: number,
  networkToken: string,
): string {
  const forkBase = buildForkVncBaseUrl(publicBaseUrl, workerId);
  const wsQueryPath = `websockify?token=${encodeURIComponent(String(windowIndex))}&network_token=${encodeURIComponent(networkToken)}`;
  return `${forkBase}/vnc.html?network_token=${encodeURIComponent(networkToken)}&path=${encodeURIComponent(wsQueryPath)}`;
}

/**
 * Builds the same-origin `:1340` `forever-box` gateway proxy URL (`/box-gateway/<workerId>`).
 */
export function buildBoxGatewayUrl(publicBaseUrl: string, workerId: string): string {
  const base = normalizeBaseUrl(publicBaseUrl);
  const safeWorkerId = assertValidWorkerId(workerId);
  return `${base}/box-gateway/${encodeURIComponent(safeWorkerId)}`;
}

export function buildWorkerSandboxUrls(input: {
  publicBaseUrl: string;
  workerId: string;
  networkToken: string;
}): {
  vncUrl: string;
  forkVncBaseUrl: string;
  gatewayUrl: string;
} {
  return {
    vncUrl: buildPrimaryVncUrl(input.publicBaseUrl, input.workerId, input.networkToken),
    forkVncBaseUrl: buildForkVncBaseUrl(input.publicBaseUrl, input.workerId),
    gatewayUrl: buildBoxGatewayUrl(input.publicBaseUrl, input.workerId),
  };
}

function cloneWorkerEndpoint(worker: WorkerEndpoint): WorkerEndpoint {
  return { ...worker };
}

/**
 * Persistent multi-worker sandbox pool registry, tenant RBAC lease manager,
 * and HMAC-SHA256 `network_token` authority for `OpenGrokBotService` Milestone 3+.
 */
export class WorkerPoolRegistry {
  private readonly config: OpenGrokBotConfig;
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly isolationMode: WorkerIsolationMode;
  private readonly defaultAgentUserId: number | string | undefined;
  private readonly now: () => number;
  private readonly networkTokenKey: Buffer;
  private readonly workers = new Map<string, WorkerEndpoint>();
  private closed = false;

  constructor(config: OpenGrokBotConfig, options?: WorkerPoolRegistryOptions) {
    this.config = config;
    this.isolationMode = options?.isolationMode ?? "exclusive-per-user";
    this.defaultAgentUserId = options?.defaultAgentUserId;
    this.now = options?.now ?? (() => Date.now());
    this.networkTokenKey = deriveNetworkTokenSubkey(config.jwtSecret);

    if (options?.inMemory || options?.dbPath === ":memory:") {
      this.dbPath = ":memory:";
    } else {
      this.dbPath = path.resolve(options?.dbPath ?? path.join(config.dataDir, "worker-pool.db"));
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.initInitialWorkers(options);
  }

  private initSchema(): void {
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS worker_leases (
        user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT '',
        worker_id TEXT NOT NULL,
        assigned_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (user_id, agent_id)
      );

      CREATE INDEX IF NOT EXISTS idx_worker_leases_worker_id
        ON worker_leases (worker_id, assigned_at_ms ASC);

      CREATE INDEX IF NOT EXISTS idx_worker_leases_agent_id
        ON worker_leases (agent_id);

      CREATE TABLE IF NOT EXISTS agent_user_bindings (
        agent_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_user_bindings_user_id
        ON agent_user_bindings (user_id);
    `);
  }

  private initInitialWorkers(options?: WorkerPoolRegistryOptions): void {
    const defaults = this.config.defaultWorker;

    if (options?.workers !== undefined) {
      for (const item of options.workers) {
        this.registerWorker(item);
      }
      return;
    }

    const rawWorkersJson =
      options?.workersJson ??
      (options?.env !== undefined
        ? options.env.SANDBOX_WORKERS_JSON
        : (this.config.sandboxWorkersJson ?? process.env.SANDBOX_WORKERS_JSON));
    if (typeof rawWorkersJson === "string" && rawWorkersJson.trim().length > 0) {
      const parsed = parseSandboxWorkersJson(rawWorkersJson, defaults);
      for (const worker of parsed) {
        this.registerWorker(worker);
      }
      return;
    }

    if (this.config.sandboxEnabled) {
      this.registerWorker(this.config.defaultWorker);
    }
  }

  /**
   * Returns `true` iff at least one enabled worker is currently registered in the pool.
   * When `config.sandboxEnabled === false` and no explicit workers were supplied, returns `false`.
   */
  public isEnabled(): boolean {
    for (const worker of this.workers.values()) {
      if (worker.enabled) {
        return true;
      }
    }
    return false;
  }

  public getIsolationMode(): WorkerIsolationMode {
    return this.isolationMode;
  }

  public registerWorker(workerInput: WorkerEndpointInput): WorkerEndpoint {
    const normalized = normalizeWorkerEndpoint(workerInput, this.config.defaultWorker);
    this.workers.set(normalized.workerId, normalized);
    return cloneWorkerEndpoint(normalized);
  }

  public unregisterWorker(workerId: string): boolean {
    if (!isValidWorkerId(workerId)) {
      return false;
    }
    const existed = this.workers.delete(workerId);
    if (existed && !this.closed) {
      this.db.prepare("DELETE FROM worker_leases WHERE worker_id = ?").run(workerId);
    }
    return existed;
  }

  public listWorkers(): WorkerEndpoint[] {
    return Array.from(this.workers.values(), cloneWorkerEndpoint);
  }

  public getWorker(workerId: string): WorkerEndpoint | undefined {
    if (!isValidWorkerId(workerId)) {
      return undefined;
    }
    const found = this.workers.get(workerId);
    return found ? cloneWorkerEndpoint(found) : undefined;
  }

  public setWorkerHealth(workerId: string, healthy: boolean): WorkerEndpoint | undefined {
    assertValidWorkerId(workerId);
    const existing = this.workers.get(workerId);
    if (!existing) {
      return undefined;
    }
    existing.healthy = Boolean(healthy);
    existing.lastCheckedAtMs = this.now();
    return cloneWorkerEndpoint(existing);
  }

  public setWorkerEnabled(workerId: string, enabled: boolean): WorkerEndpoint | undefined {
    assertValidWorkerId(workerId);
    const existing = this.workers.get(workerId);
    if (!existing) {
      return undefined;
    }
    existing.enabled = Boolean(enabled);
    return cloneWorkerEndpoint(existing);
  }

  /**
   * Associates an `agentId` with its owning `userId` in SQLite so background turn execution
   * (`RoutingWorkerSandBox.forAgent`) and `:1337` file bridges can resolve the tenant's worker
   * without requiring an active HTTP request context.
   */
  public bindAgentToUser(agentId: string, userId: number | string): void {
    const canonicalAgentId = assertNonEmptyAgentId(agentId);
    const canonicalUserId = normalizeUserId(userId);
    const nowMs = this.now();

    const prevBinding = this.db
      .prepare("SELECT user_id FROM agent_user_bindings WHERE agent_id = ?")
      .get(canonicalAgentId) as { user_id: string } | undefined;

    if (prevBinding && prevBinding.user_id !== canonicalUserId) {
      this.db
        .prepare("DELETE FROM worker_leases WHERE user_id = ? AND agent_id = ?")
        .run(prevBinding.user_id, canonicalAgentId);
    }

    this.db
      .prepare(`
        INSERT INTO agent_user_bindings (agent_id, user_id, updated_at_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          user_id = excluded.user_id,
          updated_at_ms = excluded.updated_at_ms
      `)
      .run(canonicalAgentId, canonicalUserId, nowMs);
  }

  public getBoundUserForAgent(agentId: string): string | undefined {
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      return undefined;
    }
    const row = this.db
      .prepare("SELECT user_id FROM agent_user_bindings WHERE agent_id = ?")
      .get(agentId.trim()) as { user_id: string } | undefined;
    return row?.user_id;
  }

  private upsertLeaseRow(userId: string, agentId: string, workerId: string, nowMs: number): void {
    this.db
      .prepare(`
        INSERT INTO worker_leases (user_id, agent_id, worker_id, assigned_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, agent_id) DO UPDATE SET
          worker_id = excluded.worker_id,
          updated_at_ms = excluded.updated_at_ms
      `)
      .run(userId, agentId, workerId, nowMs, nowMs);
  }

  private isWorkerAssignableToUser(workerId: string, canonicalUserId: string): boolean {
    const worker = this.workers.get(workerId);
    if (!worker || !worker.enabled) {
      return false;
    }
    if (this.isolationMode === "exclusive-per-user") {
      const otherHolder = this.db
        .prepare("SELECT user_id FROM worker_leases WHERE worker_id = ? AND user_id != ? LIMIT 1")
        .get(workerId, canonicalUserId) as { user_id: string } | undefined;
      if (otherHolder) {
        return false;
      }
    }
    return true;
  }

  /**
   * Idempotently assigns or retrieves a `WorkerEndpoint` for `userId` (and optional `agentId`).
   * - If `(userId, agentId)` or `userId` already holds a persisted lease to an enabled worker
   *   still present in the pool, returns that exact worker.
   * - Otherwise picks an available healthy & enabled worker respecting `isolationMode`
   *   (`"exclusive-per-user"` by default, ensuring `userB` is never assigned `userA`'s worker).
   */
  public assignWorkerForUser(
    userId: number | string,
    agentId?: string,
  ): WorkerEndpoint | undefined {
    const canonicalUserId = normalizeUserId(userId);
    const canonicalAgentId = normalizeOptionalAgentId(agentId);
    const nowMs = this.now();

    if (canonicalAgentId.length > 0) {
      this.bindAgentToUser(canonicalAgentId, canonicalUserId);
    }

    // 1. Exact (userId, agentId) lease lookup
    const exactRow = this.db
      .prepare(
        "SELECT worker_id FROM worker_leases WHERE user_id = ? AND agent_id = ?",
      )
      .get(canonicalUserId, canonicalAgentId) as { worker_id: string } | undefined;

    if (exactRow) {
      if (this.isWorkerAssignableToUser(exactRow.worker_id, canonicalUserId)) {
        const existingWorker = this.workers.get(exactRow.worker_id)!;
        return cloneWorkerEndpoint(existingWorker);
      }
      // Clean up stale lease pointing to a removed/disabled worker
      this.db
        .prepare("DELETE FROM worker_leases WHERE user_id = ? AND worker_id = ?")
        .run(canonicalUserId, exactRow.worker_id);
    }

    // 2. Reuse any active worker already leased by this same user (e.g. tenant default "" lease)
    const userRows = this.db
      .prepare(
        "SELECT worker_id FROM worker_leases WHERE user_id = ? ORDER BY CASE WHEN agent_id = '' THEN 0 ELSE 1 END, assigned_at_ms ASC",
      )
      .all(canonicalUserId) as Array<{ worker_id: string }>;

    for (const row of userRows) {
      if (this.isWorkerAssignableToUser(row.worker_id, canonicalUserId)) {
        const existingWorker = this.workers.get(row.worker_id)!;
        this.upsertLeaseRow(canonicalUserId, canonicalAgentId, existingWorker.workerId, nowMs);
        if (canonicalAgentId.length > 0) {
          this.upsertLeaseRow(canonicalUserId, "", existingWorker.workerId, nowMs);
        }
        return cloneWorkerEndpoint(existingWorker);
      }
      this.db
        .prepare("DELETE FROM worker_leases WHERE user_id = ? AND worker_id = ?")
        .run(canonicalUserId, row.worker_id);
    }

    // 3. Allocate a healthy, enabled worker from the pool
    const candidateWorkers: Array<{ worker: WorkerEndpoint; distinctUsers: number }> = [];
    for (const worker of this.workers.values()) {
      if (!worker.enabled || !worker.healthy) {
        continue;
      }
      const leaseCountRow = this.db
        .prepare("SELECT COUNT(DISTINCT user_id) AS cnt FROM worker_leases WHERE worker_id = ?")
        .get(worker.workerId) as { cnt: number };
      const distinctUsers = Number(leaseCountRow?.cnt ?? 0);

      if (this.isolationMode === "exclusive-per-user" && distinctUsers > 0) {
        continue;
      }
      candidateWorkers.push({ worker, distinctUsers });
    }

    if (candidateWorkers.length === 0) {
      return undefined;
    }

    // Prefer completely unleased workers first, then least-loaded in registration order
    candidateWorkers.sort((a, b) => a.distinctUsers - b.distinctUsers);
    const chosen = candidateWorkers[0]!.worker;

    this.upsertLeaseRow(canonicalUserId, "", chosen.workerId, nowMs);
    if (canonicalAgentId.length > 0) {
      this.upsertLeaseRow(canonicalUserId, canonicalAgentId, chosen.workerId, nowMs);
    }

    return cloneWorkerEndpoint(chosen);
  }

  /**
   * Resolves the `WorkerEndpoint` for `agentId` without an HTTP request:
   * 1. Checks `agent_user_bindings` (or active `worker_leases` for `agentId`);
   * 2. Falls back to `fallbackUserId ?? options.defaultAgentUserId` when provided;
   * 3. Delegates to `assignWorkerForUser(resolvedUserId, agentId)`.
   */
  public resolveWorkerForAgent(
    agentId: string,
    fallbackUserId?: number | string,
  ): WorkerEndpoint | undefined {
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      return undefined;
    }
    const canonicalAgentId = agentId.trim();

    let resolvedUserId: number | string | undefined = this.getBoundUserForAgent(canonicalAgentId);

    if (resolvedUserId === undefined) {
      const existingLease = this.db
        .prepare(
          "SELECT user_id FROM worker_leases WHERE agent_id = ? ORDER BY updated_at_ms DESC LIMIT 1",
        )
        .get(canonicalAgentId) as { user_id: string } | undefined;
      if (existingLease) {
        resolvedUserId = existingLease.user_id;
      }
    }

    if (resolvedUserId === undefined) {
      resolvedUserId = fallbackUserId ?? this.defaultAgentUserId;
    }

    if (resolvedUserId === undefined) {
      return undefined;
    }

    return this.assignWorkerForUser(resolvedUserId, canonicalAgentId);
  }

  /**
   * Returns `true` iff `workerId` is valid, registered & enabled, and `userId` holds an active
   * authorized lease for `workerId` under the current `isolationMode`.
   */
  public canUserAccessWorker(userId: number | string, workerId: string): boolean {
    const canonicalUserId = tryNormalizeUserId(userId);
    if (!canonicalUserId || !isValidWorkerId(workerId)) {
      return false;
    }
    const worker = this.workers.get(workerId);
    if (!worker || !worker.enabled) {
      return false;
    }

    if (this.isolationMode === "exclusive-per-user") {
      const primaryOwner = this.db
        .prepare(
          "SELECT user_id FROM worker_leases WHERE worker_id = ? ORDER BY assigned_at_ms ASC, rowid ASC LIMIT 1",
        )
        .get(workerId) as { user_id: string } | undefined;
      return Boolean(primaryOwner && primaryOwner.user_id === canonicalUserId);
    }

    const lease = this.db
      .prepare("SELECT 1 AS ok FROM worker_leases WHERE user_id = ? AND worker_id = ? LIMIT 1")
      .get(canonicalUserId, workerId) as { ok: number } | undefined;
    return Boolean(lease);
  }

  /**
   * Enforces strict tenant-to-worker RBAC for `/box-vnc/<worker_id>/*`, `/box-fork-vnc/<worker_id>/*`,
   * `/box-gateway/<worker_id>/*`, and `mintNetworkToken`.
   * Throws `WorkerAccessError` (`statusCode: 400 | 403 | 404`).
   */
  public assertUserCanAccessWorker(userId: number | string, workerId: string): WorkerEndpoint {
    const canonicalUserId = normalizeUserId(userId);
    const validWorkerId = assertValidWorkerId(workerId);

    const worker = this.workers.get(validWorkerId);
    if (!worker) {
      throw new WorkerAccessError({
        message: `Sandbox worker "${validWorkerId}" was not found`,
        statusCode: 404,
        code: "WORKER_NOT_FOUND",
        workerId: validWorkerId,
        userId: canonicalUserId,
      });
    }

    if (!worker.enabled) {
      throw new WorkerAccessError({
        message: `Sandbox worker "${validWorkerId}" is disabled`,
        statusCode: 403,
        code: "WORKER_DISABLED",
        workerId: validWorkerId,
        userId: canonicalUserId,
      });
    }

    if (!this.canUserAccessWorker(canonicalUserId, validWorkerId)) {
      throw new WorkerAccessError({
        message: `User "${canonicalUserId}" is not authorized to access sandbox worker "${validWorkerId}"`,
        statusCode: 403,
        code: "WORKER_FORBIDDEN",
        workerId: validWorkerId,
        userId: canonicalUserId,
      });
    }

    return cloneWorkerEndpoint(worker);
  }

  /**
   * Revokes persisted worker lease(s) for `userId` (optionally scoped to `workerId`).
   * Immediately invalidates `canUserAccessWorker`, `assertUserCanAccessWorker`, and
   * RBAC-checked `verifyNetworkToken` calls for those leases.
   */
  public revokeUserLease(userId: number | string, workerId?: string): number {
    const canonicalUserId = normalizeUserId(userId);
    if (workerId !== undefined) {
      const validWorkerId = assertValidWorkerId(workerId);
      const res = this.db
        .prepare("DELETE FROM worker_leases WHERE user_id = ? AND worker_id = ?")
        .run(canonicalUserId, validWorkerId);
      return Number(res.changes ?? 0);
    }
    const res = this.db
      .prepare("DELETE FROM worker_leases WHERE user_id = ?")
      .run(canonicalUserId);
    return Number(res.changes ?? 0);
  }

  /** Alias for `revokeUserLease`. */
  public revokeLease(userId: number | string, workerId?: string): number {
    return this.revokeUserLease(userId, workerId);
  }

  public listLeases(filter?: {
    userId?: number | string;
    workerId?: string;
  }): WorkerLeaseRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (filter?.userId !== undefined) {
      clauses.push("user_id = ?");
      params.push(normalizeUserId(filter.userId));
    }
    if (filter?.workerId !== undefined) {
      clauses.push("worker_id = ?");
      params.push(assertValidWorkerId(filter.workerId));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT user_id, agent_id, worker_id, assigned_at_ms, updated_at_ms FROM worker_leases ${whereSql} ORDER BY assigned_at_ms ASC, user_id ASC, agent_id ASC`,
      )
      .all(...params) as unknown as WorkerLeaseRow[];

    return rows.map((row) => ({
      userId: row.user_id,
      agentId: row.agent_id,
      workerId: row.worker_id,
      assignedAtMs: Number(row.assigned_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  /**
   * Mints a compact HMAC-SHA256 `base64url(payload).base64url(mac)` sandbox `network_token`
   * after enforcing `assertUserCanAccessWorker(input.userId, input.workerId)`.
   */
  public mintNetworkToken(input: MintNetworkTokenInput): string {
    const worker = this.assertUserCanAccessWorker(input.userId, input.workerId);
    const iatMs = input.nowMs ?? this.now();
    const ttlMs = input.ttlMs ?? DEFAULT_NETWORK_TOKEN_TTL_MS;

    if (!Number.isFinite(iatMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`Invalid network_token timing parameters (iatMs=${String(iatMs)}, ttlMs=${String(ttlMs)})`);
    }

    const normalizedClaimUserId: number | string =
      typeof input.userId === "number" ? input.userId : normalizeUserId(input.userId);

    const claims: NetworkTokenClaims = {
      userId: normalizedClaimUserId,
      workerId: worker.workerId,
      iatMs,
      expMs: iatMs + ttlMs,
      scope: "sandbox-network",
    };

    const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const macB64 = crypto
      .createHmac("sha256", this.networkTokenKey)
      .update(payloadB64, "utf8")
      .digest("base64url");

    return `${payloadB64}.${macB64}`;
  }

  /**
   * Verifies a sandbox `network_token` in constant time (`crypto.timingSafeEqual`), checking
   * canonical signature, expiration (`nowMs < expMs`), optional `expectedWorkerId`, and live
   * tenant lease RBAC (`checkLeaseRbac`, default `true`). Returns `null` on any failure.
   */
  public verifyNetworkToken(
    token: string,
    options?: VerifyNetworkTokenOptions,
  ): NetworkTokenClaims | null {
    if (typeof token !== "string" || token.length === 0 || token.length > 4096) {
      return null;
    }

    const parts = token.split(".");
    if (parts.length !== 2) {
      return null;
    }

    const payloadB64 = parts[0]!;
    const macB64 = parts[1]!;
    if (
      !BASE64URL_SEGMENT_PATTERN.test(payloadB64) ||
      !BASE64URL_SEGMENT_PATTERN.test(macB64)
    ) {
      return null;
    }

    const expectedMacBuf = crypto
      .createHmac("sha256", this.networkTokenKey)
      .update(payloadB64, "utf8")
      .digest();
    const expectedMacB64 = expectedMacBuf.toString("base64url");

    const providedMacBuf = Buffer.from(macB64, "base64url");
    if (providedMacBuf.length !== expectedMacBuf.length) {
      return null;
    }
    if (!crypto.timingSafeEqual(providedMacBuf, expectedMacBuf)) {
      return null;
    }

    // Reject non-canonical trailing padding bits in base64url representation
    const providedMacAscii = Buffer.from(macB64, "utf8");
    const expectedMacAscii = Buffer.from(expectedMacB64, "utf8");
    if (
      providedMacAscii.length !== expectedMacAscii.length ||
      !crypto.timingSafeEqual(providedMacAscii, expectedMacAscii)
    ) {
      return null;
    }

    let parsed: unknown;
    try {
      const jsonText = Buffer.from(payloadB64, "base64url").toString("utf8");
      parsed = JSON.parse(jsonText);
    } catch {
      return null;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    const rawUserId = record.userId;
    const rawWorkerId = record.workerId;
    const rawIatMs = record.iatMs;
    const rawExpMs = record.expMs;
    const rawScope = record.scope;

    if (tryNormalizeUserId(rawUserId) === null) {
      return null;
    }
    if (!isValidWorkerId(rawWorkerId)) {
      return null;
    }
    if (
      typeof rawIatMs !== "number" ||
      !Number.isFinite(rawIatMs) ||
      typeof rawExpMs !== "number" ||
      !Number.isFinite(rawExpMs) ||
      rawExpMs <= rawIatMs
    ) {
      return null;
    }
    if (rawScope !== "sandbox-network") {
      return null;
    }

    const nowMs = options?.nowMs ?? this.now();
    if (nowMs >= rawExpMs) {
      return null;
    }

    if (options?.expectedWorkerId !== undefined) {
      if (!isValidWorkerId(options.expectedWorkerId) || rawWorkerId !== options.expectedWorkerId) {
        return null;
      }
    }

    const checkLeaseRbac = options?.checkLeaseRbac ?? true;
    if (checkLeaseRbac) {
      if (!this.canUserAccessWorker(rawUserId as number | string, rawWorkerId)) {
        return null;
      }
    }

    return {
      userId: rawUserId as number | string,
      workerId: rawWorkerId,
      iatMs: rawIatMs,
      expMs: rawExpMs,
      scope: "sandbox-network",
    };
  }

  /**
   * Allocates (or validates) the user's sandbox worker, mints an HMAC-signed `network_token`,
   * and builds the exact `EnsureSandBoxResponse` same-origin URLs required by `Grok Bot 1.17.0`
   * (`iot()`, `xv()`, `bPn()`, `mg()`, and `Kit()`).
   */
  public buildEnsureSandBoxEndpoints(
    input: BuildEnsureSandBoxEndpointsInput,
  ): EnsureSandBoxEndpoints {
    let worker: WorkerEndpoint | undefined;
    if (input.workerId !== undefined) {
      worker = this.assertUserCanAccessWorker(input.userId, input.workerId);
    } else {
      worker = this.assignWorkerForUser(input.userId, input.agentId);
    }

    if (!worker) {
      throw new WorkerAccessError({
        message: "No healthy enabled sandbox worker is currently available for this tenant",
        statusCode: 503,
        code: "NO_WORKER_AVAILABLE",
        userId: normalizeUserId(input.userId),
      });
    }

    const nowMs = input.nowMs ?? this.now();
    const ttlMs = input.ttlMs ?? DEFAULT_NETWORK_TOKEN_TTL_MS;
    const networkToken = this.mintNetworkToken({
      userId: input.userId,
      workerId: worker.workerId,
      ttlMs,
      nowMs,
    });

    const publicBaseUrl = input.publicBaseUrl ?? this.config.publicBaseUrl;
    const urls = buildWorkerSandboxUrls({
      publicBaseUrl,
      workerId: worker.workerId,
      networkToken,
    });

    const expiresAtMs = nowMs + ttlMs;
    const credentialsRefreshAfterSeconds = Math.max(30, Math.floor((ttlMs * 0.75) / 1000));

    return {
      worker,
      networkToken,
      vncUrl: urls.vncUrl,
      forkVncBaseUrl: urls.forkVncBaseUrl,
      gatewayUrl: urls.gatewayUrl,
      expiresAtMs,
      credentialsRefreshAfterSeconds,
    };
  }

  /**
   * Non-throwing variant of `buildEnsureSandBoxEndpoints` returning `null` when sandbox is disabled
   * or no healthy worker is available for allocation.
   */
  public tryBuildEnsureSandBoxEndpoints(
    input: BuildEnsureSandBoxEndpointsInput,
  ): EnsureSandBoxEndpoints | null {
    try {
      return this.buildEnsureSandBoxEndpoints(input);
    } catch (err) {
      if (err instanceof WorkerAccessError && err.code === "NO_WORKER_AVAILABLE") {
        return null;
      }
      throw err;
    }
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}
