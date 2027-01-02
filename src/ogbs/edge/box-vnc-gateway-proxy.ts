import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

import {
  BlobOwnershipStore,
  SYSTEM_BLOB_OWNER,
  inferMimeType,
  isValidBlobKey,
  sha256Hex,
  signPresignedBlobHttpUrl,
  verifyPresignedBlobQuery,
} from "../box/remote-file-and-store-bridge.ts";
import {
  WorkerAccessError,
  WorkerPoolRegistry,
  buildForkWindowVncUrl,
  buildPrimaryVncUrl,
  formatWorkerHostForUrl,
  isValidWorkerId,
  type WorkerEndpoint,
} from "../box/worker-pool-registry.ts";
import type { OpenForeverBoxServiceApi } from "../box/remote-worker-sand-box.ts";
import type { OpenGrokBotConfig } from "../config.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import { ConnectCodec } from "../proto/connect-framing.ts";
import type { ConnectRpcDispatcher } from "../proto/connect-framing.ts";
import type { PkceAuthController } from "./pkce-auth-controller.ts";

export const VNC_SESSION_COOKIE_NAME = "ogbs_vnc_token";

/**
 * Strictly audited `:1340` `sand-host` subpaths permitted through `/box-gateway/<worker_id>/*`.
 * All other paths (including `/local-exec*`, `/webauthn*`, legacy bot-harness `/api/*`, and `..`)
 * are rejected with `403 Forbidden`.
 */
export const ALLOWED_BOX_GATEWAY_SUBPATHS: ReadonlySet<string> = new Set<string>([
  "/health",
  "/events",
  "/events/echo",
  "/api/getForeverBoxStatus",
  "/api/ensureForeverBox",
  "/api/handBackForeverBox",
  "/api/setScreenSeat",
  "/api/getHostSettings",
  "/api/setHostSettings",
]);

const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set<string>([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const GATEWAY_STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set<string>([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "origin",
  "cookie",
  "authorization",
  "x-sand-gateway-credential",
  "x-sand-gateway-token",
  "x-anyrun-network-token",
  "x-anyrun-port-token",
]);

const VNC_HTTP_STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set<string>([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "origin",
  "cookie",
  "authorization",
  "x-sand-gateway-credential",
  "x-sand-gateway-token",
  "x-anyrun-network-token",
  "x-anyrun-port-token",
]);

const WS_FORWARDED_HEADER_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
  "user-agent",
]);

export interface RecordedHttpTraceEntry {
  readonly method: string;
  readonly url: string;
  readonly statusCode: number;
  readonly timestampMs: number;
}

export interface BoxVncGatewayProxyHandler {
  handleHttpProxy?(req: IncomingMessage, res: ServerResponse): Promise<boolean> | boolean;
  handleWebSocketUpgrade?(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onUpgradeStatus?: (statusCode: number) => void,
  ): Promise<boolean> | boolean;
  close?(): Promise<void> | void;
}

export interface BoxVncGatewayProxyOptions {
  readonly workerPool?: WorkerPoolRegistry;
  readonly auth?: PkceAuthController;
  readonly connectTimeoutMs?: number;
  /**
   * Optional authoritative in-process `/box-gateway/<worker_id>/*` controller.
   * When provided (or synthesized automatically via `host`), all 9 allowlisted
   * `/box-gateway/<worker_id>/*` routes are served directly by the control-plane
   * process without dialing `:1340` inside the sandbox container.
   * When omitted, `BoxVncGatewayProxy` preserves legacy reverse-proxy forwarding to
   * `worker.host:worker.gatewayPort` (`test/m3-vnc-proxy.test.ts` backward compatibility).
   */
  readonly inProcessGateway?: InProcessBoxGatewayBackend;
  /**
   * Convenience binding: passing `host` automatically creates an authoritative
   * in-process gateway backend via `createOpenSandHostGatewayBackend`.
   */
  readonly host?: BootedOpenSandHost;
  readonly inProcessGatewayOptions?: Omit<
    CreateOpenSandHostGatewayBackendOptions,
    "host" | "config" | "workerPool"
  >;
}

export class InProcessGatewayHttpError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string;
  public readonly extra?: Record<string, unknown>;

  constructor(
    statusCode: number,
    message: string,
    options?: {
      errorCode?: string;
      extra?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "InProcessGatewayHttpError";
    this.statusCode = statusCode;
    this.errorCode = options?.errorCode ?? message;
    this.extra = options?.extra;
  }
}

export interface ScreenSeatReservation {
  readonly workerId: string;
  readonly userId: string;
  readonly boxId?: string;
  readonly kind: string;
  readonly reservationId: string;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
}

export interface InProcessGatewayRequestContext {
  readonly worker: WorkerEndpoint;
  readonly userId: number | string;
  readonly networkToken: string;
  readonly publicBaseUrl: string;
  readonly queryParams: URLSearchParams;
  readonly req: IncomingMessage;
}

export interface InProcessBoxGatewayHealth {
  readonly ok: true;
  readonly pid: number;
  readonly isBusy: boolean;
  readonly busyOnlyAwaitingApproval?: boolean;
  readonly activeAgentId: string | null;
  readonly startedAt: number;
  readonly lastBusyAtMs: number;
}

export interface InProcessBoxGatewayEvent {
  readonly channel: string;
  readonly payload: unknown;
}

export interface InProcessBoxGatewayBackend {
  probeWorkerReachable(worker: WorkerEndpoint, signal?: AbortSignal): Promise<boolean>;
  getHealth(ctx: InProcessGatewayRequestContext): Promise<InProcessBoxGatewayHealth>;
  subscribeEvents(
    ctx: InProcessGatewayRequestContext,
    onEvent: (event: InProcessBoxGatewayEvent) => void,
  ): () => void;
  getForeverBoxStatus(
    args: { id: string },
    ctx: InProcessGatewayRequestContext,
  ): Promise<Record<string, unknown> | null>;
  ensureForeverBox(
    args: { id: string },
    ctx: InProcessGatewayRequestContext,
  ): Promise<Record<string, unknown> | null>;
  handBackForeverBox(
    args: { id: string; trigger?: string; requestId?: string },
    ctx: InProcessGatewayRequestContext,
  ): Promise<null>;
  setScreenSeat(
    args: { id: string; boxId?: string },
    ctx: InProcessGatewayRequestContext,
  ): Promise<boolean>;
  getHostSettings(
    ctx: InProcessGatewayRequestContext,
  ): Promise<Record<string, unknown>>;
  setHostSettings(
    update: Record<string, unknown>,
    ctx: InProcessGatewayRequestContext,
  ): Promise<Record<string, unknown>>;
  getActiveScreenSeats?(workerId?: string): ReadonlyArray<ScreenSeatReservation>;
  close?(): Promise<void> | void;
}

export interface CreateOpenSandHostGatewayBackendOptions {
  readonly host: BootedOpenSandHost;
  readonly config: OpenGrokBotConfig;
  readonly workerPool?: WorkerPoolRegistry;
  readonly resolveAgentOwnerUserId?: (agentId: string) => string | undefined;
  /** Short `:1337` reachability probe timeout in ms (defaults to `1500`). */
  readonly probeTimeoutMs?: number;
  /** Micro-cache TTL in ms for healthy `:1337` reachability results (defaults to `400`). */
  readonly probeCacheTtlMs?: number;
  /** Human VNC/Teach screen-seat heartbeat lease TTL in ms (defaults to `90_000`). */
  readonly screenSeatTtlMs?: number;
  readonly now?: () => number;
}

type PrefixedRouteKind = "vnc" | "fork-vnc" | "gateway";

interface ParsedPrefixedRoute {
  readonly kind: PrefixedRouteKind;
  readonly rawWorkerSegment: string;
  readonly rawSubpath: string;
}

type ProxyAuthResult =
  | {
      readonly ok: true;
      readonly worker: WorkerEndpoint;
      readonly userId: number | string;
      readonly cookieToken: string;
      readonly shouldSetCookie: boolean;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 403;
      readonly error: string;
    };

function splitRawUrl(rawUrl: string): { rawPathname: string; rawQuery: string } {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) {
    return { rawPathname: rawUrl || "/", rawQuery: "" };
  }
  return {
    rawPathname: rawUrl.slice(0, qIndex) || "/",
    rawQuery: rawUrl.slice(qIndex + 1),
  };
}

function parsePrefixedRoute(rawPathname: string): ParsedPrefixedRoute | null {
  const prefixes: ReadonlyArray<{ kind: PrefixedRouteKind; base: string; slash: string }> = [
    { kind: "vnc", base: "/box-vnc", slash: "/box-vnc/" },
    { kind: "fork-vnc", base: "/box-fork-vnc", slash: "/box-fork-vnc/" },
    { kind: "gateway", base: "/box-gateway", slash: "/box-gateway/" },
  ];

  for (const entry of prefixes) {
    if (rawPathname === entry.base) {
      return { kind: entry.kind, rawWorkerSegment: "", rawSubpath: "/" };
    }
    if (rawPathname.startsWith(entry.slash)) {
      const rest = rawPathname.slice(entry.slash.length);
      const nextSlash = rest.indexOf("/");
      if (nextSlash === -1) {
        return {
          kind: entry.kind,
          rawWorkerSegment: rest,
          rawSubpath: "/",
        };
      }
      return {
        kind: entry.kind,
        rawWorkerSegment: rest.slice(0, nextSlash),
        rawSubpath: rest.slice(nextSlash) || "/",
      };
    }
  }
  return null;
}

function hasPathTraversalOrUnsafeEncoding(rawSegmentOrPath: string): boolean {
  const lower = rawSegmentOrPath.toLowerCase();
  if (
    lower.includes("%00") ||
    lower.includes("%2f") ||
    lower.includes("%5c") ||
    rawSegmentOrPath.includes("\0") ||
    rawSegmentOrPath.includes("\\")
  ) {
    return true;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegmentOrPath);
  } catch {
    return true;
  }

  if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes("..")) {
    return true;
  }

  const segments = decoded.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      return true;
    }
  }
  return false;
}

function parseCookieValues(cookieHeader: string | string[] | undefined, targetName: string): string[] {
  if (!cookieHeader) {
    return [];
  }
  const joined = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  const values: string[] = [];
  for (const part of joined.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const name = part.slice(0, eqIdx).trim();
    if (name !== targetName) {
      continue;
    }
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) {
      continue;
    }
    try {
      values.push(decodeURIComponent(rawVal));
    } catch {
      values.push(rawVal);
    }
  }
  return values;
}

function isEncryptedRequest(req: IncomingMessage): boolean {
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

function buildForwardedQueryWithoutNetworkToken(rawQuery: string): string {
  if (!rawQuery) {
    return "";
  }
  const params = new URLSearchParams(rawQuery);
  params.delete("network_token");
  const serialized = params.toString();
  return serialized.length > 0 ? `?${serialized}` : "";
}

function writeJsonError(res: ServerResponse, statusCode: number, error: string, extra?: Record<string, unknown>): void {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }
  const body = JSON.stringify({ error, ...extra });
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(body)));
  res.writeHead(statusCode);
  res.end(body);
}

function writeUpgradeErrorAndDestroy(socket: Duplex, statusCode: 400 | 401 | 403 | 404 | 502): void {
  const reason: Record<400 | 401 | 403 | 404 | 502, string> = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    502: "Bad Gateway",
  };
  try {
    if (!socket.destroyed && socket.writable) {
      socket.write(
        `HTTP/1.1 ${statusCode} ${reason[statusCode]}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${reason[statusCode].length}\r\nConnection: close\r\n\r\n${reason[statusCode]}`,
      );
    }
  } catch {
    // Ignore write failure on closing socket
  }
  try {
    socket.destroy();
  } catch {
    // Ignore destroy error
  }
}

function resolveForkDisplayTarget(
  params: URLSearchParams,
  forceForkRoute: boolean,
  fallbackCandidate?: string,
): { isFork: boolean; forkToken?: string; invalidDisplay?: boolean } {
  const rawCandidate =
    params.get("token") ??
    params.get("display") ??
    params.get("windowIndex") ??
    params.get("window") ??
    fallbackCandidate ??
    null;

  if (rawCandidate === null || rawCandidate.trim().length === 0) {
    return { isFork: forceForkRoute };
  }

  const trimmed = rawCandidate.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 999) {
      return { isFork: forceForkRoute, invalidDisplay: true };
    }
    if (parsed >= 2) {
      return { isFork: true, forkToken: String(parsed) };
    }
    return {
      isFork: forceForkRoute,
      ...(forceForkRoute ? { forkToken: String(parsed) } : {}),
    };
  }

  if (!/^[A-Za-z0-9._-]{1,64}$/.test(trimmed) || trimmed === "." || trimmed.includes("..")) {
    return { isFork: forceForkRoute, invalidDisplay: true };
  }

  return { isFork: true, forkToken: trimmed };
}

function extractFallbackForkTokenFromUpgrade(
  rawSubpath: string | undefined,
  refererHeader: string | string[] | undefined,
): string | undefined {
  if (typeof rawSubpath === "string") {
    const m = /^\/websockify\/([^/?#]+)$/.exec(rawSubpath);
    if (m?.[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  const rawRef = Array.isArray(refererHeader) ? refererHeader[0] : refererHeader;
  if (typeof rawRef === "string" && rawRef.trim().length > 0) {
    try {
      const refUrl = new URL(rawRef);
      const candidate =
        refUrl.searchParams.get("token") ??
        refUrl.searchParams.get("display") ??
        refUrl.searchParams.get("windowIndex") ??
        refUrl.searchParams.get("window");
      if (candidate && candidate.trim().length > 0) {
        return candidate.trim();
      }
    } catch {
      // Ignore malformed Referer header
    }
  }
  return undefined;
}

const GATEWAY_ECHO_NONCE_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const GATEWAY_SSE_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_GATEWAY_COMMAND_BODY_BYTES = 4 * 1024 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeGatewayJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly = false,
): void {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }
  const body = Buffer.from(JSON.stringify(payload ?? null), "utf8");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(body.byteLength));
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("x-sand-mint-dedupe", "1");
  res.writeHead(statusCode);
  res.end(headOnly ? undefined : body);
}

function writeGatewayJsonError(
  res: ServerResponse,
  statusCode: number,
  error: string,
  extra?: Record<string, unknown>,
): void {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }
  const body = Buffer.from(JSON.stringify({ error, ...extra }), "utf8");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(body.byteLength));
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(statusCode);
  res.end(body);
}

async function readGatewayJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_GATEWAY_COMMAND_BODY_BYTES,
): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    req.resume();
    return {};
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new InProcessGatewayHttpError(413, "Request body is too large.", {
        errorCode: "gateway_body_too_large",
      });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new InProcessGatewayHttpError(
      400,
      `command body is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { errorCode: "invalid_json_body", cause: err },
    );
  }
}

function unwrapGatewayArgsObject(parsedBody: unknown): Record<string, unknown> {
  if (!isPlainRecord(parsedBody)) {
    throw new InProcessGatewayHttpError(400, "command body must be a JSON object", {
      errorCode: "invalid_gateway_args",
    });
  }
  if (
    !("id" in parsedBody) &&
    !("agentId" in parsedBody) &&
    Object.keys(parsedBody).length === 1 &&
    isPlainRecord(parsedBody.args)
  ) {
    return parsedBody.args;
  }
  return parsedBody;
}

function extractRequiredIdArg(
  methodName: string,
  parsedBody: unknown,
  queryParams: URLSearchParams,
): { id: string; argsRecord: Record<string, unknown> } {
  const argsRecord = unwrapGatewayArgsObject(parsedBody);
  const rawId =
    argsRecord.id ??
    argsRecord.agentId ??
    queryParams.get("id") ??
    queryParams.get("agentId");
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    throw new InProcessGatewayHttpError(400, `${methodName}: expected non-empty string id`, {
      errorCode: "invalid_gateway_args",
    });
  }
  return { id: rawId.trim(), argsRecord };
}

function resolveRequestPublicBaseUrl(config: OpenGrokBotConfig, req: IncomingMessage): string {
  const configured = typeof config.publicBaseUrl === "string" ? config.publicBaseUrl.trim() : "";
  if (configured.length > 0 && !configured.endsWith(":0")) {
    return configured.replace(/\/+$/, "");
  }
  const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
  if (hostHeader.length > 0) {
    const scheme = isEncryptedRequest(req) ? "https" : "http";
    return `${scheme}://${hostHeader}`;
  }
  const fallbackHost =
    config.listenHost === "0.0.0.0" || config.listenHost === "::"
      ? "127.0.0.1"
      : config.listenHost;
  return `http://${fallbackHost}:${config.listenPort}`;
}

function parseWindowIndexFromRawVncUrl(
  rawVncUrl: unknown,
  worker: WorkerEndpoint,
): number | undefined {
  if (typeof rawVncUrl !== "string" || rawVncUrl.trim().length === 0) {
    return undefined;
  }
  try {
    const u = new URL(rawVncUrl);
    const directTok =
      u.searchParams.get("token") ??
      u.searchParams.get("display") ??
      u.searchParams.get("windowIndex") ??
      u.searchParams.get("window");
    if (directTok && /^\d+$/.test(directTok)) {
      const idx = Number.parseInt(directTok, 10);
      if (Number.isInteger(idx) && idx >= 1 && idx <= 999) {
        return idx;
      }
    }
    const wsPath = u.searchParams.get("path");
    if (wsPath) {
      const qPos = wsPath.indexOf("?");
      if (qPos >= 0) {
        const inner = new URLSearchParams(wsPath.slice(qPos + 1));
        const innerTok = inner.get("token") ?? inner.get("display");
        if (innerTok && /^\d+$/.test(innerTok)) {
          const idx = Number.parseInt(innerTok, 10);
          if (Number.isInteger(idx) && idx >= 1 && idx <= 999) {
            return idx;
          }
        }
      }
    }
    const portNum = u.port ? Number.parseInt(u.port, 10) : 0;
    if (portNum === worker.vncPort || u.pathname.startsWith("/box-vnc/")) {
      return 1;
    }
  } catch {
    // Ignore unparseable URL
  }
  return undefined;
}

function normalizeHandoffInfo(
  rawHandoff: unknown,
): { instruction: string; requestId: string } | null {
  if (!isPlainRecord(rawHandoff)) {
    return null;
  }
  if (
    typeof rawHandoff.instruction === "string" &&
    typeof rawHandoff.requestId === "string"
  ) {
    return {
      instruction: rawHandoff.instruction,
      requestId: rawHandoff.requestId,
    };
  }
  return null;
}

function rewriteAuthoritativeForeverBoxStatus(input: {
  agentId: string;
  rawStatus: Record<string, unknown> | null | undefined;
  worker: WorkerEndpoint;
  publicBaseUrl: string;
  networkToken: string;
  assignedWindowIndex?: number;
  handoff?: unknown;
  versionState?: { hostVersion?: string | null; hostUpdateAvailable?: boolean | null };
  diskPressureLevel?: string | null;
}): Record<string, unknown> {
  const {
    agentId,
    rawStatus,
    worker,
    publicBaseUrl,
    networkToken,
    assignedWindowIndex,
    handoff,
    versionState,
    diskPressureLevel,
  } = input;

  const rawHostVersion =
    typeof versionState?.hostVersion === "string" && versionState.hostVersion.length > 0
      ? versionState.hostVersion
      : typeof rawStatus?.hostVersion === "string" && rawStatus.hostVersion.length > 0
        ? rawStatus.hostVersion
        : "1893b61";
  const resolvedHostVersion = rawHostVersion === "e4c9fc7" ? "1893b61" : rawHostVersion;
  const resolvedHostUpdateAvailable =
    typeof versionState?.hostUpdateAvailable === "boolean"
      ? versionState.hostUpdateAvailable
      : typeof rawStatus?.hostUpdateAvailable === "boolean"
        ? rawStatus.hostUpdateAvailable
        : false;
  const resolvedImageUpdateAvailable =
    typeof rawStatus?.imageUpdateAvailable === "boolean" ? rawStatus.imageUpdateAvailable : false;
  const resolvedHandoff = normalizeHandoffInfo(handoff ?? rawStatus?.handoff);

  if (rawStatus?.vncDisabled === true) {
    return {
      agentId,
      state: "running",
      vncUrl: null,
      vncDisabled: true,
      ...(rawStatus.vncDisabledByTeam === true ? { vncDisabledByTeam: true } : {}),
      ...(rawStatus.isTeamHosted === true ? { isTeamHosted: true } : {}),
      imageUpdateAvailable: resolvedImageUpdateAvailable,
      handoff: resolvedHandoff,
      hostVersion: resolvedHostVersion,
      hostUpdateAvailable: resolvedHostUpdateAvailable,
    };
  }

  const hasAssignedForkWindow =
    typeof assignedWindowIndex === "number" &&
    Number.isInteger(assignedWindowIndex) &&
    assignedWindowIndex >= 2 &&
    assignedWindowIndex <= 999;

  const forkWindowUrls = new Map<number, string>();

  if (rawStatus?.state === "running" && Array.isArray(rawStatus.windows)) {
    for (const entry of rawStatus.windows) {
      if (!isPlainRecord(entry) || typeof entry.windowIndex !== "number") {
        continue;
      }
      const winIdx = entry.windowIndex;
      if (!Number.isInteger(winIdx) || winIdx < 2 || winIdx > 999) {
        continue;
      }
      forkWindowUrls.set(
        winIdx,
        buildForkWindowVncUrl(publicBaseUrl, worker.workerId, winIdx, networkToken),
      );
    }
  }

  const parsedRawWinIdx =
    rawStatus?.state === "running"
      ? parseWindowIndexFromRawVncUrl(rawStatus.vncUrl, worker)
      : undefined;
  if (parsedRawWinIdx !== undefined && parsedRawWinIdx >= 2) {
    forkWindowUrls.set(
      parsedRawWinIdx,
      buildForkWindowVncUrl(publicBaseUrl, worker.workerId, parsedRawWinIdx, networkToken),
    );
  }

  if (hasAssignedForkWindow) {
    forkWindowUrls.set(
      assignedWindowIndex,
      buildForkWindowVncUrl(publicBaseUrl, worker.workerId, assignedWindowIndex, networkToken),
    );
  }

  const hasPullProgress =
    isPlainRecord(rawStatus?.pull) &&
    typeof rawStatus.pull.percent === "number" &&
    Number.isFinite(rawStatus.pull.percent) &&
    rawStatus?.state !== "running";

  if (forkWindowUrls.size === 0 || hasPullProgress) {
    return {
      agentId,
      state: "absent",
      vncUrl: null,
      ...(hasPullProgress ? { pull: { percent: (rawStatus!.pull as any).percent } } : {}),
      imageUpdateAvailable: resolvedImageUpdateAvailable,
      handoff: resolvedHandoff,
      hostVersion: resolvedHostVersion,
      hostUpdateAvailable: resolvedHostUpdateAvailable,
    };
  }

  const effectiveWindowIndex = hasAssignedForkWindow
    ? assignedWindowIndex
    : parsedRawWinIdx !== undefined && parsedRawWinIdx >= 2
      ? parsedRawWinIdx
      : [...forkWindowUrls.keys()].sort((a, b) => a - b)[0]!;

  const activeVncUrl =
    forkWindowUrls.get(effectiveWindowIndex) ??
    buildForkWindowVncUrl(publicBaseUrl, worker.workerId, effectiveWindowIndex, networkToken);
  const windows = [...forkWindowUrls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([windowIndex, vncUrl]) => ({ windowIndex, vncUrl }));

  const out: Record<string, unknown> = {
    agentId,
    state: "running",
    vncUrl: activeVncUrl,
    windows,
    imageUpdateAvailable: resolvedImageUpdateAvailable,
    handoff: resolvedHandoff,
    hostVersion: resolvedHostVersion,
    hostUpdateAvailable: resolvedHostUpdateAvailable,
  };

  const effectiveDiskPressure =
    diskPressureLevel ??
    (isPlainRecord(rawStatus?.diskPressure) ? rawStatus.diskPressure.level : undefined);
  if (effectiveDiskPressure === "soft" || effectiveDiskPressure === "hard") {
    out.diskPressure = { level: effectiveDiskPressure };
  }

  if (rawStatus?.isTeamHosted === true) {
    out.isTeamHosted = true;
  }

  return out;
}

const ALLOWED_HOST_SETTINGS_KEYS: ReadonlySet<string> = new Set<string>([
  "accountChangedFields",
  "autoReviewInstructions",
  "computerUseModel",
  "effectiveTeamId",
  "experimentOverrides",
  "featureFlagOverrides",
  "hasSeenOnboarding",
  "hasSeenOnboardingAccountScope",
  "localToolPermission",
  "localToolPermissionByMachineId",
  "mcpBoxServers",
  "mcpCustomInstructions",
  "mcpCustomInstructionsAccountScope",
  "mcpCustomInstructionsByServerId",
  "mcpDisabledToolsByServerId",
  "mcpHeldAccountScopes",
  "messagesEnabled",
  "notifications",
  "osLocale",
  "pinnedAgentIds",
  "selectedTeam",
  "selectedTeamId",
  "selectedWorkspace",
  "sidebarSections",
  "toolPermissions",
  "userTimeZone",
  "userTimeZoneOverride",
  "webauthnProxyEnabled",
]);

function buildDefaultHostSettings(): Record<string, unknown> {
  return {
    notifications: {
      isEnabled: true,
      allowedApps: [],
      minIntervalMs: 60_000,
      maxPerWindow: 5,
      windowMs: 300_000,
    },
    selectedTeam: null,
    mcpCustomInstructions: {},
    mcpCustomInstructionsByServerId: {},
    mcpDisabledToolsByServerId: {},
    mcpHeldAccountScopes: [],
    mcpBoxServers: [],
    autoReviewInstructions: {
      isEnabled: false,
      allowInstructions: [],
      blockInstructions: [],
    },
    localToolPermission: "ask",
    localToolPermissionByMachineId: {},
    webauthnProxyEnabled: false,
    messagesEnabled: false,
    sidebarSections: [],
    hasSeenOnboardingAccountScope: null,
  };
}

function sanitizeHostSettingsSnapshot(raw: unknown): Record<string, unknown> {
  const base = buildDefaultHostSettings();
  if (!isPlainRecord(raw)) {
    return base;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_HOST_SETTINGS_KEYS.has(k) || v === undefined) {
      continue;
    }
    if (
      (k === "computerUseModel" ||
        k === "userTimeZone" ||
        k === "userTimeZoneOverride" ||
        k === "osLocale" ||
        k === "mcpCustomInstructionsAccountScope" ||
        k === "selectedTeamId" ||
        k === "effectiveTeamId") &&
      v === null
    ) {
      delete out[k];
      continue;
    }
    out[k] = structuredClone(v);
  }

  if (
    !isPlainRecord(out.notifications) ||
    typeof out.notifications.isEnabled !== "boolean" ||
    !Array.isArray(out.notifications.allowedApps) ||
    typeof out.notifications.minIntervalMs !== "number" ||
    typeof out.notifications.maxPerWindow !== "number" ||
    typeof out.notifications.windowMs !== "number"
  ) {
    out.notifications = base.notifications;
  }

  if (
    !isPlainRecord(out.autoReviewInstructions) ||
    typeof out.autoReviewInstructions.isEnabled !== "boolean" ||
    !Array.isArray(out.autoReviewInstructions.allowInstructions) ||
    !Array.isArray(out.autoReviewInstructions.blockInstructions)
  ) {
    out.autoReviewInstructions = base.autoReviewInstructions;
  }

  if (
    out.localToolPermission !== "always" &&
    out.localToolPermission !== "ask" &&
    out.localToolPermission !== "never"
  ) {
    out.localToolPermission = "ask";
  }

  if (!Array.isArray(out.mcpBoxServers)) {
    out.mcpBoxServers = [];
  }
  if (!isPlainRecord(out.mcpCustomInstructions)) {
    out.mcpCustomInstructions = {};
  }
  if (typeof out.webauthnProxyEnabled !== "boolean") {
    out.webauthnProxyEnabled = false;
  }
  if (Array.isArray(out.sidebarSections)) {
    out.sidebarSections = out.sidebarSections
      .filter((s) => isPlainRecord(s) && typeof s.id === "string" && typeof s.name === "string")
      .map((s: any) => ({
        id: String(s.id),
        name: String(s.name),
        agentIds: Array.isArray(s.agentIds) ? s.agentIds.map((id: unknown) => String(id)) : [],
        isCollapsed: Boolean(s.isCollapsed),
      }));
  }
  if (isPlainRecord(out.selectedTeam)) {
    const teamId = out.selectedTeam.teamId;
    const accountScope = out.selectedTeam.accountScope;
    if (
      typeof teamId === "number" &&
      Number.isSafeInteger(teamId) &&
      teamId > 0 &&
      typeof accountScope === "string" &&
      accountScope.length > 0
    ) {
      out.selectedTeam = {
        accountScope,
        teamId,
        ...(out.selectedTeam.kind === "team" ? { kind: "team" } : {}),
      };
    } else {
      out.selectedTeam = null;
    }
  } else if (out.selectedTeam !== undefined) {
    out.selectedTeam = null;
  }

  return out;
}

function applyHostSettingsUpdate(
  current: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = structuredClone(current);

  if (isPlainRecord(update.notifications)) {
    const prevNotif = isPlainRecord(next.notifications)
      ? next.notifications
      : (buildDefaultHostSettings().notifications as Record<string, unknown>);
    next.notifications = {
      isEnabled:
        typeof update.notifications.isEnabled === "boolean"
          ? update.notifications.isEnabled
          : prevNotif.isEnabled,
      allowedApps: Array.isArray(update.notifications.allowedApps)
        ? update.notifications.allowedApps.filter((x): x is string => typeof x === "string")
        : prevNotif.allowedApps,
      minIntervalMs:
        typeof update.notifications.minIntervalMs === "number" &&
        Number.isFinite(update.notifications.minIntervalMs)
          ? update.notifications.minIntervalMs
          : prevNotif.minIntervalMs,
      maxPerWindow:
        typeof update.notifications.maxPerWindow === "number" &&
        Number.isFinite(update.notifications.maxPerWindow)
          ? update.notifications.maxPerWindow
          : prevNotif.maxPerWindow,
      windowMs:
        typeof update.notifications.windowMs === "number" &&
        Number.isFinite(update.notifications.windowMs)
          ? update.notifications.windowMs
          : prevNotif.windowMs,
    };
  }

  if ("mcpCustomInstructionsAccountScope" in update) {
    if (update.mcpCustomInstructionsAccountScope === null) {
      delete next.mcpCustomInstructionsAccountScope;
    } else if (typeof update.mcpCustomInstructionsAccountScope === "string") {
      next.mcpCustomInstructionsAccountScope = update.mcpCustomInstructionsAccountScope;
    }
  }

  if ("selectedTeam" in update) {
    if (update.selectedTeam === null) {
      next.selectedTeam = null;
      delete next.selectedTeamId;
    } else if (
      isPlainRecord(update.selectedTeam) &&
      typeof update.selectedTeam.teamId === "number" &&
      Number.isSafeInteger(update.selectedTeam.teamId) &&
      update.selectedTeam.teamId > 0 &&
      typeof update.selectedTeam.accountScope === "string" &&
      update.selectedTeam.accountScope.length > 0
    ) {
      next.selectedTeam = {
        accountScope: update.selectedTeam.accountScope,
        teamId: update.selectedTeam.teamId,
        ...(update.selectedTeam.kind === "team" ? { kind: "team" } : {}),
      };
      next.selectedTeamId = update.selectedTeam.teamId;
    }
  }

  if ("selectedWorkspace" in update) {
    if (update.selectedWorkspace === null) {
      next.selectedWorkspace = null;
    } else if (
      isPlainRecord(update.selectedWorkspace) &&
      typeof update.selectedWorkspace.accountScope === "string"
    ) {
      if (update.selectedWorkspace.kind === "personal") {
        next.selectedWorkspace = {
          kind: "personal",
          accountScope: update.selectedWorkspace.accountScope,
        };
      } else if (
        typeof update.selectedWorkspace.teamId === "number" &&
        Number.isSafeInteger(update.selectedWorkspace.teamId)
      ) {
        next.selectedWorkspace = {
          ...(update.selectedWorkspace.kind === "team" ? { kind: "team" } : {}),
          accountScope: update.selectedWorkspace.accountScope,
          teamId: update.selectedWorkspace.teamId,
        };
      }
    }
  }

  if (isPlainRecord(update.mcpCustomInstructions)) {
    next.mcpCustomInstructions = Object.fromEntries(
      Object.entries(update.mcpCustomInstructions).filter(([, v]) => typeof v === "string"),
    );
  }
  if (isPlainRecord(update.mcpCustomInstructionsByServerId)) {
    next.mcpCustomInstructionsByServerId = Object.fromEntries(
      Object.entries(update.mcpCustomInstructionsByServerId).filter(
        ([, v]) => typeof v === "string",
      ),
    );
  }
  if (isPlainRecord(update.mcpDisabledToolsByServerId)) {
    next.mcpDisabledToolsByServerId = Object.fromEntries(
      Object.entries(update.mcpDisabledToolsByServerId)
        .filter(([, v]) => Array.isArray(v))
        .map(([k, v]) => [k, (v as unknown[]).filter((x): x is string => typeof x === "string")]),
    );
  }
  if (Array.isArray(update.mcpBoxServers)) {
    next.mcpBoxServers = update.mcpBoxServers.filter((x): x is string => typeof x === "string");
  }
  if (typeof update.userTimeZone === "string") {
    next.userTimeZone = update.userTimeZone;
  }
  if (typeof update.osLocale === "string") {
    next.osLocale = update.osLocale;
  }
  if (typeof update.userTimeZoneOverride === "string") {
    next.userTimeZoneOverride = update.userTimeZoneOverride;
  }
  if (isPlainRecord(update.autoReviewInstructions)) {
    const ar = update.autoReviewInstructions;
    if (
      typeof ar.isEnabled === "boolean" &&
      Array.isArray(ar.allowInstructions) &&
      Array.isArray(ar.blockInstructions)
    ) {
      next.autoReviewInstructions = {
        isEnabled: ar.isEnabled,
        allowInstructions: ar.allowInstructions.filter((x): x is string => typeof x === "string"),
        blockInstructions: ar.blockInstructions.filter((x): x is string => typeof x === "string"),
        ...(ar.approvalMode === "auto_review" ||
        ar.approvalMode === "read_only" ||
        ar.approvalMode === "run_everything" ||
        ar.approvalMode === null
          ? { approvalMode: ar.approvalMode }
          : {}),
      };
    }
  }
  if (isPlainRecord(update.toolPermissions) && isPlainRecord(update.toolPermissions.scopes)) {
    next.toolPermissions = structuredClone(update.toolPermissions);
  }
  if (
    update.localToolPermission === "always" ||
    update.localToolPermission === "ask" ||
    update.localToolPermission === "never"
  ) {
    next.localToolPermission = update.localToolPermission;
    if (
      typeof update.localToolPermissionMachineId === "string" &&
      update.localToolPermissionMachineId.trim().length > 0
    ) {
      const byMachine = isPlainRecord(next.localToolPermissionByMachineId)
        ? { ...next.localToolPermissionByMachineId }
        : {};
      byMachine[update.localToolPermissionMachineId.trim()] = update.localToolPermission;
      next.localToolPermissionByMachineId = byMachine;
    }
  }
  if (isPlainRecord(update.localToolPermissionByMachineId)) {
    const byMachine: Record<string, string> = {};
    for (const [mId, perm] of Object.entries(update.localToolPermissionByMachineId)) {
      if (perm === "always" || perm === "ask" || perm === "never") {
        byMachine[mId] = perm;
      }
    }
    next.localToolPermissionByMachineId = byMachine;
  }
  if (typeof update.webauthnProxyEnabled === "boolean") {
    next.webauthnProxyEnabled = update.webauthnProxyEnabled;
  }
  if (typeof update.messagesEnabled === "boolean" || update.messagesEnabled === null) {
    next.messagesEnabled = update.messagesEnabled;
  }
  if (Array.isArray(update.pinnedAgentIds)) {
    next.pinnedAgentIds = update.pinnedAgentIds.filter((x): x is string => typeof x === "string");
  }
  if (Array.isArray(update.sidebarSections)) {
    next.sidebarSections = update.sidebarSections
      .filter((s) => isPlainRecord(s) && typeof s.id === "string" && typeof s.name === "string")
      .map((s: any) => ({
        id: String(s.id),
        name: String(s.name),
        agentIds: Array.isArray(s.agentIds) ? s.agentIds.map((id: unknown) => String(id)) : [],
        isCollapsed: Boolean(s.isCollapsed),
      }));
  }
  if (typeof update.hasSeenOnboarding === "boolean" || update.hasSeenOnboarding === null) {
    next.hasSeenOnboarding = update.hasSeenOnboarding;
  }
  if ("computerUseModel" in update) {
    if (update.computerUseModel === null) {
      delete next.computerUseModel;
    } else if (
      isPlainRecord(update.computerUseModel) &&
      typeof update.computerUseModel.modelId === "string" &&
      typeof update.computerUseModel.maxMode === "boolean" &&
      Array.isArray(update.computerUseModel.parameters)
    ) {
      next.computerUseModel = {
        modelId: update.computerUseModel.modelId,
        maxMode: update.computerUseModel.maxMode,
        parameters: update.computerUseModel.parameters
          .filter((p) => isPlainRecord(p) && typeof p.id === "string" && typeof p.value === "string")
          .map((p: any) => ({ id: String(p.id), value: String(p.value) })),
      };
    }
  }
  if (isPlainRecord(update.featureFlagOverrides)) {
    next.featureFlagOverrides = Object.fromEntries(
      Object.entries(update.featureFlagOverrides).filter(([, v]) => typeof v === "boolean"),
    );
  }
  if (isPlainRecord(update.experimentOverrides)) {
    next.experimentOverrides = structuredClone(update.experimentOverrides);
  }

  return sanitizeHostSettingsSnapshot(next);
}

async function probeWorkerExecDaemonOnce(
  worker: WorkerEndpoint,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!worker.enabled || !Number.isInteger(worker.execPort) || worker.execPort <= 0) {
    return false;
  }
  if (signal?.aborted) {
    return false;
  }

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(reachable);
    };

    const headers: OutgoingHttpHeaders = {
      host: `${formatWorkerHostForUrl(worker.host)}:${worker.execPort}`,
      "content-type": "application/proto",
      "content-length": "0",
      "connect-protocol-version": "1",
      ...(worker.execToken ? { authorization: `Bearer ${worker.execToken}` } : {}),
      ...(typeof worker.execPeerToken === "string" && worker.execPeerToken.trim().length > 0
        ? { "x-exec-daemon-peer-token": worker.execPeerToken.trim() }
        : {}),
    };

    const req = http.request(
      {
        host: worker.host,
        port: worker.execPort,
        method: "POST",
        path: "/agent.v1.ControlService/Ping",
        headers,
        agent: false,
      },
      (res) => {
        res.resume();
        const code = res.statusCode ?? 502;
        finish(code >= 200 && code < 300);
      },
    );

    req.on("socket", (sock: Socket) => {
      sock.setNoDelay(true);
    });

    req.on("error", () => {
      finish(false);
    });

    const onAbort = () => {
      if (!req.destroyed) {
        req.destroy();
      }
      finish(false);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (!req.destroyed) {
        req.destroy();
      }
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    req.end();
  });
}

/**
 * Factory creating the authoritative in-process `/box-gateway/<worker_id>/*` controller
 * backed directly by `OpenGrokBotService`'s `BootedOpenSandHost` (`ForeverBoxService`,
 * `RoutingWorkerSandBox`, `session` handoff controller, and per-tenant `SandHostSettings`).
 *
 * Eliminates all network dependencies on container `:1340` (`SAND_SUPERVISOR_ENABLED=0` ready)
 * and prevents split-brain window owner-token collisions even if `:1340` is open in a container.
 */
export function createOpenSandHostGatewayBackend(
  options: CreateOpenSandHostGatewayBackendOptions,
): InProcessBoxGatewayBackend {
  const { host, config } = options;
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? 1_500);
  const healthyCacheTtlMs = Math.max(0, options.probeCacheTtlMs ?? 400);
  const unhealthyCacheTtlMs = Math.min(150, healthyCacheTtlMs);
  const screenSeatTtlMs = Math.max(1_000, options.screenSeatTtlMs ?? 90_000);

  const probeCache = new Map<
    string,
    { fingerprint: string; reachable: boolean; expiresAtMs: number }
  >();
  const inFlightProbes = new Map<string, Promise<boolean>>();
  const tenantHostSettings = new Map<string, Record<string, unknown>>();
  const screenSeats = new Map<string, ScreenSeatReservation>();

  const resolveForeverBoxApi = (): Partial<OpenForeverBoxServiceApi> | undefined => {
    try {
      return host.extensions.api<Partial<OpenForeverBoxServiceApi>>("forever-box");
    } catch {
      return undefined;
    }
  };

  const resolvePool = (): WorkerPoolRegistry | undefined => {
    return options.workerPool ?? resolveForeverBoxApi()?.pool;
  };

  const controlPlaneStatePath = path.join(config.dataDir, "control-plane-state.json");
  let cachedStateMtimeMs = -1;
  let cachedAgentOwners: Record<string, string> = {};
  let cachedAgentIdByLegacyId: Record<string, string> = {};

  const readControlPlaneAgentMaps = (): {
    agentOwners: Record<string, string>;
    agentIdByLegacyId: Record<string, string>;
  } => {
    try {
      const stat = fs.statSync(controlPlaneStatePath);
      if (stat.mtimeMs !== cachedStateMtimeMs) {
        const parsed = JSON.parse(fs.readFileSync(controlPlaneStatePath, "utf8")) as Record<
          string,
          unknown
        >;
        cachedAgentOwners = isPlainRecord(parsed.agentOwners)
          ? (Object.fromEntries(
              Object.entries(parsed.agentOwners).filter(
                ([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0,
              ),
            ) as Record<string, string>)
          : {};
        cachedAgentIdByLegacyId = isPlainRecord(parsed.agentIdByLegacyAgentId)
          ? (Object.fromEntries(
              Object.entries(parsed.agentIdByLegacyAgentId).filter(
                ([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0,
              ),
            ) as Record<string, string>)
          : {};
        cachedStateMtimeMs = stat.mtimeMs;
      }
    } catch {
      // Non-fatal when control-plane-state.json has not been written yet
    }
    return {
      agentOwners: cachedAgentOwners,
      agentIdByLegacyId: cachedAgentIdByLegacyId,
    };
  };

  const resolveBoundOwnerForAgent = (agentId: string): string | undefined => {
    const trimmed = agentId.trim();
    if (!trimmed) {
      return undefined;
    }
    const pool = resolvePool();
    const poolBound = pool?.getBoundUserForAgent(trimmed);
    if (poolBound !== undefined) {
      return poolBound;
    }
    const customBound = options.resolveAgentOwnerUserId?.(trimmed);
    if (customBound !== undefined) {
      return customBound;
    }
    const { agentOwners, agentIdByLegacyId } = readControlPlaneAgentMaps();
    if (agentOwners[trimmed] !== undefined) {
      return agentOwners[trimmed];
    }
    const mappedAgentId = agentIdByLegacyId[trimmed];
    if (mappedAgentId !== undefined) {
      return (
        pool?.getBoundUserForAgent(mappedAgentId) ??
        options.resolveAgentOwnerUserId?.(mappedAgentId) ??
        agentOwners[mappedAgentId]
      );
    }
    return undefined;
  };

  const assertAgentAccessibleByUser = (agentId: string, userId: number | string): void => {
    const boundOwner = resolveBoundOwnerForAgent(agentId);
    if (boundOwner !== undefined && boundOwner !== String(userId)) {
      throw new InProcessGatewayHttpError(
        403,
        `Agent "${agentId}" belongs to a different tenant`,
        { errorCode: "forbidden_agent_access" },
      );
    }
  };

  const canUserReceiveAgentEvent = (agentId: string, userId: number | string): boolean => {
    const boundOwner = resolveBoundOwnerForAgent(agentId);
    return boundOwner === undefined || boundOwner === String(userId);
  };

  const probeWorkerReachable = async (
    worker: WorkerEndpoint,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (!worker.enabled) {
      return false;
    }
    const fingerprint = `${worker.workerId}|${worker.host}|${worker.execPort}|${worker.execToken}|${worker.execPeerToken ?? ""}`;
    const nowMs = now();

    if (!signal) {
      const cached = probeCache.get(worker.workerId);
      if (cached && cached.fingerprint === fingerprint && cached.expiresAtMs > nowMs) {
        return cached.reachable;
      }
      const existingInFlight = inFlightProbes.get(fingerprint);
      if (existingInFlight) {
        return await existingInFlight;
      }
    }

    const task = (async () => {
      const ok = await probeWorkerExecDaemonOnce(worker, probeTimeoutMs, signal);
      const completedAt = now();
      const ttl = ok ? healthyCacheTtlMs : unhealthyCacheTtlMs;
      if (ttl > 0 && !signal?.aborted) {
        probeCache.set(worker.workerId, {
          fingerprint,
          reachable: ok,
          expiresAtMs: completedAt + ttl,
        });
      }
      return ok;
    })();

    if (!signal) {
      inFlightProbes.set(fingerprint, task);
    }
    try {
      return await task;
    } finally {
      if (!signal && inFlightProbes.get(fingerprint) === task) {
        inFlightProbes.delete(fingerprint);
      }
    }
  };

  const assertWorkerReachable = async (ctx: InProcessGatewayRequestContext): Promise<void> => {
    const reachable = await probeWorkerReachable(ctx.worker);
    if (!reachable) {
      throw new InProcessGatewayHttpError(
        502,
        `Sandbox worker "${ctx.worker.workerId}" (:1337) is unreachable`,
        {
          errorCode: "worker_unreachable",
          extra: { ok: false, workerId: ctx.worker.workerId },
        },
      );
    }
  };

  const readVersionAndHandoffMeta = (agentId: string) => {
    const sandHostAny = host.sandHost as any;
    let handoff: unknown = null;
    let versionState:
      | { hostVersion?: string | null; hostUpdateAvailable?: boolean | null }
      | undefined;
    try {
      handoff = sandHostAny?.session?.pendingHandoff?.(agentId) ?? null;
    } catch {
      handoff = null;
    }
    try {
      versionState = sandHostAny?.hostUpgrade?.getVersionState?.();
    } catch {
      versionState = undefined;
    }
    const foreverBoxApi = resolveForeverBoxApi();
    const diskPressureLevel = foreverBoxApi?.diskPressureLevel ?? null;
    const assignedWindowIndex = foreverBoxApi?.routingSandBox?.getAgentWindowIndex(agentId);
    return { handoff, versionState, diskPressureLevel, assignedWindowIndex, foreverBoxApi };
  };

  const getOrInitTenantSettings = (userId: number | string): Record<string, unknown> => {
    const key = String(userId);
    const existing = tenantHostSettings.get(key);
    if (existing) {
      return existing;
    }
    let seededRaw: unknown;
    try {
      const settingsExt = (host.extensions as any).api?.("settings");
      seededRaw = settingsExt?.getHostSettings?.();
    } catch {
      seededRaw = undefined;
    }
    const sanitized = sanitizeHostSettingsSnapshot(seededRaw);
    tenantHostSettings.set(key, sanitized);
    return sanitized;
  };

  const pruneExpiredScreenSeats = (nowMs: number): void => {
    for (const [seatKey, seat] of screenSeats.entries()) {
      if (seat.expiresAtMs <= nowMs) {
        screenSeats.delete(seatKey);
      }
    }
  };

  return {
    probeWorkerReachable,

    async getHealth(ctx: InProcessGatewayRequestContext): Promise<InProcessBoxGatewayHealth> {
      await assertWorkerReachable(ctx);
      let isBusy = false;
      let busyOnlyAwaitingApproval: boolean | undefined;
      let activeAgentId: string | null = null;
      let lastBusyAtMs = startedAt;

      try {
        const rawHealth = (host.sandHost as any)?.getHealth?.();
        if (isPlainRecord(rawHealth)) {
          isBusy = Boolean(rawHealth.isBusy);
          if (typeof rawHealth.busyOnlyAwaitingApproval === "boolean") {
            busyOnlyAwaitingApproval = rawHealth.busyOnlyAwaitingApproval;
          }
          if (typeof rawHealth.activeAgentId === "string") {
            activeAgentId = canUserReceiveAgentEvent(rawHealth.activeAgentId, ctx.userId)
              ? rawHealth.activeAgentId
              : null;
          }
          if (typeof rawHealth.lastBusyAtMs === "number" && Number.isFinite(rawHealth.lastBusyAtMs)) {
            lastBusyAtMs = rawHealth.lastBusyAtMs;
          }
        }
      } catch {
        // Retain safe control-plane defaults
      }

      return {
        ok: true,
        pid: process.pid,
        isBusy,
        ...(busyOnlyAwaitingApproval !== undefined ? { busyOnlyAwaitingApproval } : {}),
        activeAgentId,
        startedAt,
        lastBusyAtMs,
      };
    },

    subscribeEvents(
      ctx: InProcessGatewayRequestContext,
      onEvent: (event: InProcessBoxGatewayEvent) => void,
    ): () => void {
      const foreverBoxApi = resolveForeverBoxApi();
      if (!foreverBoxApi || typeof foreverBoxApi.subscribe !== "function") {
        return () => {};
      }
      return foreverBoxApi.subscribe((rawPayload: unknown) => {
        if (!isPlainRecord(rawPayload) || typeof rawPayload.agentId !== "string") {
          return;
        }
        const agentId = rawPayload.agentId;
        if (!canUserReceiveAgentEvent(agentId, ctx.userId)) {
          return;
        }
        const pool = resolvePool();
        if (pool) {
          const leases = pool.listLeases({ userId: ctx.userId });
          const agentLease = leases.find((l) => l.agentId === agentId);
          if (agentLease && agentLease.workerId !== ctx.worker.workerId) {
            return;
          }
        }
        const meta = readVersionAndHandoffMeta(agentId);
        const liveBaseUrl =
          typeof config.publicBaseUrl === "string" &&
          config.publicBaseUrl.trim().length > 0 &&
          !config.publicBaseUrl.trim().endsWith(":0")
            ? config.publicBaseUrl.trim().replace(/\/+$/, "")
            : ctx.publicBaseUrl;
        const rewritten = rewriteAuthoritativeForeverBoxStatus({
          agentId,
          rawStatus: rawPayload,
          worker: ctx.worker,
          publicBaseUrl: liveBaseUrl,
          networkToken: ctx.networkToken,
          assignedWindowIndex: meta.assignedWindowIndex,
          handoff: meta.handoff,
          versionState: meta.versionState,
          diskPressureLevel: meta.diskPressureLevel,
        });
        onEvent({
          channel: "forever-box",
          payload: rewritten,
        });
      });
    },

    async getForeverBoxStatus(
      args: { id: string },
      ctx: InProcessGatewayRequestContext,
    ): Promise<Record<string, unknown>> {
      assertAgentAccessibleByUser(args.id, ctx.userId);
      await assertWorkerReachable(ctx);

      const meta = readVersionAndHandoffMeta(args.id);
      let rawStatus: Record<string, unknown> | undefined;
      if (typeof meta.foreverBoxApi?.getStatus === "function") {
        try {
          const res = await meta.foreverBoxApi.getStatus({ id: args.id });
          if (isPlainRecord(res)) {
            rawStatus = res;
          }
        } catch {
          rawStatus = undefined;
        }
      }

      const postMeta = readVersionAndHandoffMeta(args.id);
      return rewriteAuthoritativeForeverBoxStatus({
        agentId: args.id,
        rawStatus,
        worker: ctx.worker,
        publicBaseUrl: ctx.publicBaseUrl,
        networkToken: ctx.networkToken,
        assignedWindowIndex: postMeta.assignedWindowIndex,
        handoff: postMeta.handoff,
        versionState: postMeta.versionState,
        diskPressureLevel: postMeta.diskPressureLevel,
      });
    },

    async ensureForeverBox(
      args: { id: string },
      ctx: InProcessGatewayRequestContext,
    ): Promise<Record<string, unknown>> {
      assertAgentAccessibleByUser(args.id, ctx.userId);
      await assertWorkerReachable(ctx);

      const pool = resolvePool();
      if (pool) {
        const boundOwner = pool.getBoundUserForAgent(args.id);
        if (boundOwner === undefined || boundOwner === String(ctx.userId)) {
          try {
            pool.assignWorkerForUser(ctx.userId, args.id);
          } catch {
            // Keep existing validated worker lease
          }
        }
      }

      const meta = readVersionAndHandoffMeta(args.id);
      let rawStatus: Record<string, unknown> | undefined;
      const runEnsure = async () => {
        if (typeof meta.foreverBoxApi?.ensure === "function") {
          const res = await meta.foreverBoxApi.ensure({ id: args.id });
          if (isPlainRecord(res)) {
            rawStatus = res;
          }
        } else if (typeof meta.foreverBoxApi?.routingSandBox?.ensureReady === "function") {
          const conn = await meta.foreverBoxApi.routingSandBox.ensureReady(
            undefined as any,
            args.id,
          );
          if (isPlainRecord(conn)) {
            rawStatus = { state: "running", vncUrl: conn.vncUrl };
          }
        }
      };
      if (
        typeof meta.foreverBoxApi?.ensure === "function" ||
        typeof meta.foreverBoxApi?.routingSandBox?.ensureReady === "function"
      ) {
        try {
          await runEnsure();
        } catch (err) {
          probeCache.delete(ctx.worker.workerId);
          const stillReachable = await probeWorkerReachable(ctx.worker);
          if (!stillReachable) {
            throw new InProcessGatewayHttpError(
              502,
              `Sandbox worker "${ctx.worker.workerId}" (:1337) became unreachable during ensureForeverBox`,
              {
                errorCode: "worker_unreachable",
                extra: { ok: false, workerId: ctx.worker.workerId },
                cause: err,
              },
            );
          }
        }
      }

      const postMeta = readVersionAndHandoffMeta(args.id);
      return rewriteAuthoritativeForeverBoxStatus({
        agentId: args.id,
        rawStatus,
        worker: ctx.worker,
        publicBaseUrl: ctx.publicBaseUrl,
        networkToken: ctx.networkToken,
        assignedWindowIndex: postMeta.assignedWindowIndex,
        handoff: postMeta.handoff,
        versionState: postMeta.versionState,
        diskPressureLevel: postMeta.diskPressureLevel,
      });
    },

    async handBackForeverBox(
      args: { id: string; trigger?: string; requestId?: string },
      ctx: InProcessGatewayRequestContext,
    ): Promise<null> {
      assertAgentAccessibleByUser(args.id, ctx.userId);
      const trigger =
        typeof args.trigger === "string" && args.trigger.trim().length > 0
          ? args.trigger.trim()
          : "button";
      try {
        await (host.sandHost as any)?.session?.endHandoff?.(args.id, trigger);
      } catch {
        // Safe no-op if agent currently has no active browser handoff
      }
      return null;
    },

    async setScreenSeat(
      args: { id: string; boxId?: string },
      ctx: InProcessGatewayRequestContext,
    ): Promise<boolean> {
      const rawSeat = args.id.trim();
      if (rawSeat.length === 0 || rawSeat.length > 256) {
        throw new InProcessGatewayHttpError(400, "setScreenSeat: invalid seat id", {
          errorCode: "invalid_gateway_args",
        });
      }
      const boxId =
        typeof args.boxId === "string" && args.boxId.trim().length > 0
          ? args.boxId.trim()
          : undefined;
      if (boxId !== undefined && boxId.length > 256) {
        throw new InProcessGatewayHttpError(400, "setScreenSeat: invalid boxId", {
          errorCode: "invalid_gateway_args",
        });
      }

      const isRelease = rawSeat.startsWith("-");
      const stripped = (
        rawSeat.startsWith("+") || rawSeat.startsWith("-") ? rawSeat.slice(1) : rawSeat
      ).trim();
      const colonIdx = stripped.indexOf(":");
      const kind = colonIdx > 0 ? stripped.slice(0, colonIdx).trim() : "interactive";
      const reservationId = (colonIdx > 0 ? stripped.slice(colonIdx + 1) : stripped).trim();
      if (!kind || !reservationId) {
        throw new InProcessGatewayHttpError(400, "setScreenSeat: malformed seat reservation token", {
          errorCode: "invalid_gateway_args",
        });
      }

      // Enforce cross-tenant isolation on `boxId` and any known agent-bound `stripped` / `reservationId`
      // while allowing uncontested random seat UUIDs (`+control:<randomSeatUuid>`) for valid tenants.
      if (boxId !== undefined) {
        assertAgentAccessibleByUser(boxId, ctx.userId);
      }
      assertAgentAccessibleByUser(stripped, ctx.userId);
      if (reservationId !== stripped) {
        assertAgentAccessibleByUser(reservationId, ctx.userId);
      }

      const nowMs = now();
      pruneExpiredScreenSeats(nowMs);

      const userKey = String(ctx.userId);
      const mapKey = `${ctx.worker.workerId}|${userKey}|${kind}|${reservationId}`;
      if (isRelease) {
        screenSeats.delete(mapKey);
        return false;
      }

      screenSeats.set(mapKey, {
        workerId: ctx.worker.workerId,
        userId: userKey,
        ...(boxId !== undefined ? { boxId } : {}),
        kind,
        reservationId,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + screenSeatTtlMs,
      });
      return false;
    },

    async getHostSettings(ctx: InProcessGatewayRequestContext): Promise<Record<string, unknown>> {
      return structuredClone(getOrInitTenantSettings(ctx.userId));
    },

    async setHostSettings(
      update: Record<string, unknown>,
      ctx: InProcessGatewayRequestContext,
    ): Promise<Record<string, unknown>> {
      const current = getOrInitTenantSettings(ctx.userId);
      const updated = applyHostSettingsUpdate(current, update);
      tenantHostSettings.set(String(ctx.userId), updated);
      return structuredClone(updated);
    },

    getActiveScreenSeats(workerId?: string): ReadonlyArray<ScreenSeatReservation> {
      pruneExpiredScreenSeats(now());
      const all = [...screenSeats.values()];
      return workerId === undefined ? all : all.filter((s) => s.workerId === workerId);
    },

    close(): void {
      probeCache.clear();
      inFlightProbes.clear();
      screenSeats.clear();
    },
  };
}

interface ActiveInProcessSseStream {
  readonly workerId: string;
  readonly userId: string;
  sendEcho(nonce: string): void;
  close(): void;
}

/**
 * Same-origin VNC (`/box-vnc/<worker_id>/*` -> `:6080`), Fork-VNC (`/box-fork-vnc/<worker_id>/*` -> `:6081`),
 * Websockify (`WS /websockify` + path-prefixed `/websockify*`), and Forever-Box Gateway
 * (`/box-gateway/<worker_id>/*` -> `:1340`) reverse proxy with strict tenant RBAC,
 * `Kit()`-immune Path-Scoped Cookie subresource auth, 9-route gateway allowlist, and header sanitization.
 */
export class BoxVncGatewayProxy implements BoxVncGatewayProxyHandler {
  private readonly config: OpenGrokBotConfig;
  private workerPool: WorkerPoolRegistry | undefined;
  private ownedFallbackPool: WorkerPoolRegistry | undefined;
  private auth: PkceAuthController | undefined;
  private inProcessGateway: InProcessBoxGatewayBackend | undefined;
  private readonly hostOption: BootedOpenSandHost | undefined;
  private readonly inProcessGatewayOptions:
    | Omit<CreateOpenSandHostGatewayBackendOptions, "host" | "config" | "workerPool">
    | undefined;
  private readonly activeInProcessSseStreams = new Set<ActiveInProcessSseStream>();
  private readonly connectTimeoutMs: number;

  constructor(config: OpenGrokBotConfig, options?: BoxVncGatewayProxyOptions) {
    this.config = config;
    this.workerPool = options?.workerPool;
    this.auth = options?.auth;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? 10_000;
    this.inProcessGateway = options?.inProcessGateway;
    this.hostOption = options?.host;
    this.inProcessGatewayOptions = options?.inProcessGatewayOptions;
  }

  public attachAuthIfUnset(auth: PkceAuthController): void {
    if (!this.auth) {
      this.auth = auth;
    }
  }

  public attachWorkerPoolIfUnset(workerPool: WorkerPoolRegistry): void {
    if (!this.workerPool) {
      this.workerPool = workerPool;
    }
  }

  public attachInProcessGateway(gateway: InProcessBoxGatewayBackend): void {
    this.inProcessGateway = gateway;
  }

  public attachInProcessGatewayIfUnset(gateway: InProcessBoxGatewayBackend): void {
    if (!this.inProcessGateway) {
      this.inProcessGateway = gateway;
    }
  }

  public getInProcessGateway(): InProcessBoxGatewayBackend | undefined {
    return this.resolveActiveInProcessGateway(this.workerPool);
  }

  private resolveActiveInProcessGateway(
    pool?: WorkerPoolRegistry,
  ): InProcessBoxGatewayBackend | undefined {
    if (this.inProcessGateway) {
      return this.inProcessGateway;
    }
    if (this.hostOption) {
      this.inProcessGateway = createOpenSandHostGatewayBackend({
        host: this.hostOption,
        config: this.config,
        workerPool: pool ?? this.workerPool,
        ...this.inProcessGatewayOptions,
      });
      return this.inProcessGateway;
    }
    return undefined;
  }

  private resolveActiveWorkerPool(): WorkerPoolRegistry | null {
    if (this.workerPool) {
      return this.workerPool.isEnabled() ? this.workerPool : null;
    }
    if (!this.config.sandboxEnabled) {
      return null;
    }
    if (!this.ownedFallbackPool) {
      this.ownedFallbackPool = new WorkerPoolRegistry(this.config, {
        inMemory: true,
        env: {},
      });
    }
    return this.ownedFallbackPool.isEnabled() ? this.ownedFallbackPool : null;
  }

  public close(): void {
    for (const sse of [...this.activeInProcessSseStreams]) {
      sse.close();
    }
    this.activeInProcessSseStreams.clear();
    void this.inProcessGateway?.close?.();
    if (this.ownedFallbackPool) {
      this.ownedFallbackPool.close();
      this.ownedFallbackPool = undefined;
    }
  }

  private authenticateProxyRequest(input: {
    req: IncomingMessage;
    pool: WorkerPoolRegistry;
    queryParams: URLSearchParams;
    expectedWorkerId: string | undefined;
    allowCookieAuth: boolean;
  }): ProxyAuthResult {
    const { req, pool, queryParams, expectedWorkerId, allowCookieAuth } = input;

    // 1. Explicit `?network_token=<tok>` query parameter (authoritative when present)
    if (queryParams.has("network_token")) {
      const queryTok = (queryParams.get("network_token") ?? "").trim();
      if (!queryTok) {
        return { ok: false, statusCode: 401, error: "missing_network_token" };
      }

      const rawClaims = pool.verifyNetworkToken(queryTok, { checkLeaseRbac: false });
      if (!rawClaims) {
        return { ok: false, statusCode: 401, error: "invalid_network_token" };
      }

      if (expectedWorkerId !== undefined && rawClaims.workerId !== expectedWorkerId) {
        return { ok: false, statusCode: 403, error: "cross_worker_token_forbidden" };
      }

      const targetWorkerId = expectedWorkerId ?? rawClaims.workerId;
      const liveClaims = pool.verifyNetworkToken(queryTok, {
        expectedWorkerId: targetWorkerId,
        checkLeaseRbac: true,
      });
      if (!liveClaims) {
        return { ok: false, statusCode: 403, error: "worker_lease_forbidden" };
      }

      const worker = pool.getWorker(targetWorkerId);
      if (!worker || !worker.enabled) {
        return { ok: false, statusCode: 403, error: "worker_disabled" };
      }

      return {
        ok: true,
        worker,
        userId: liveClaims.userId,
        cookieToken: queryTok,
        shouldSetCookie: allowCookieAuth,
      };
    }

    let sawInvalidCredential = false;

    // 2. `Authorization: Bearer <jwt>` control-plane user token
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.trim().length > 0) {
      const principal = this.auth?.authenticateRequest(req) ?? null;
      if (principal) {
        let targetWorkerId = expectedWorkerId;
        if (targetWorkerId === undefined) {
          const leases = pool.listLeases({ userId: principal.userId });
          targetWorkerId = leases.find((l) => pool.canUserAccessWorker(principal.userId, l.workerId))?.workerId;
        }
        if (!targetWorkerId || !pool.canUserAccessWorker(principal.userId, targetWorkerId)) {
          return { ok: false, statusCode: 403, error: "worker_access_forbidden" };
        }
        try {
          const worker = pool.assertUserCanAccessWorker(principal.userId, targetWorkerId);
          const cookieToken = allowCookieAuth
            ? pool.mintNetworkToken({ userId: principal.userId, workerId: worker.workerId })
            : "";
          return {
            ok: true,
            worker,
            userId: principal.userId,
            cookieToken,
            shouldSetCookie: allowCookieAuth,
          };
        } catch (err) {
          if (err instanceof WorkerAccessError) {
            return { ok: false, statusCode: 403, error: err.code.toLowerCase() };
          }
          throw err;
        }
      } else {
        sawInvalidCredential = true;
      }
    }

    // 3. `x-anyrun-network-token` header (`Kit()` host-scoped header immunity: validates userId -> targetWorkerId lease)
    const rawHeaderToken = req.headers["x-anyrun-network-token"];
    const headerToken = Array.isArray(rawHeaderToken) ? rawHeaderToken[0] : rawHeaderToken;
    if (typeof headerToken === "string" && headerToken.trim().length > 0) {
      const trimmedTok = headerToken.trim();
      const rawClaims = pool.verifyNetworkToken(trimmedTok, { checkLeaseRbac: false });
      if (rawClaims) {
        const targetWorkerId = expectedWorkerId ?? rawClaims.workerId;
        if (!pool.canUserAccessWorker(rawClaims.userId, targetWorkerId)) {
          return { ok: false, statusCode: 403, error: "worker_access_forbidden" };
        }
        try {
          const worker = pool.assertUserCanAccessWorker(rawClaims.userId, targetWorkerId);
          const cookieToken = allowCookieAuth
            ? rawClaims.workerId === worker.workerId
              ? trimmedTok
              : pool.mintNetworkToken({ userId: rawClaims.userId, workerId: worker.workerId })
            : "";
          return {
            ok: true,
            worker,
            userId: rawClaims.userId,
            cookieToken,
            shouldSetCookie: allowCookieAuth,
          };
        } catch (err) {
          if (err instanceof WorkerAccessError) {
            return { ok: false, statusCode: 403, error: err.code.toLowerCase() };
          }
          throw err;
        }
      } else {
        sawInvalidCredential = true;
      }
    }

    // 4. Path-Scoped VNC Session Cookie (`HttpOnly; SameSite=Lax; Path=/box-(fork-)?vnc/<worker_id>/`)
    if (allowCookieAuth) {
      const cookieTokens = parseCookieValues(req.headers.cookie, VNC_SESSION_COOKIE_NAME);
      if (cookieTokens.length > 0) {
        let sawForbiddenOrRevokedCookie = false;
        for (const cookieTok of cookieTokens) {
          const rawClaims = pool.verifyNetworkToken(cookieTok, { checkLeaseRbac: false });
          if (!rawClaims) {
            sawInvalidCredential = true;
            continue;
          }
          if (expectedWorkerId !== undefined && rawClaims.workerId !== expectedWorkerId) {
            sawForbiddenOrRevokedCookie = true;
            continue;
          }
          const targetWorkerId = expectedWorkerId ?? rawClaims.workerId;
          const liveClaims = pool.verifyNetworkToken(cookieTok, {
            expectedWorkerId: targetWorkerId,
            checkLeaseRbac: true,
          });
          if (!liveClaims) {
            sawForbiddenOrRevokedCookie = true;
            continue;
          }
          const worker = pool.getWorker(targetWorkerId);
          if (!worker || !worker.enabled) {
            sawForbiddenOrRevokedCookie = true;
            continue;
          }
          return {
            ok: true,
            worker,
            userId: liveClaims.userId,
            cookieToken: cookieTok,
            shouldSetCookie: false,
          };
        }

        if (sawForbiddenOrRevokedCookie) {
          return { ok: false, statusCode: 403, error: "cookie_worker_forbidden_or_revoked" };
        }
        return { ok: false, statusCode: 401, error: "invalid_vnc_cookie" };
      }
    }

    return {
      ok: false,
      statusCode: 401,
      error: sawInvalidCredential ? "invalid_credentials" : "unauthorized",
    };
  }

  public async handleHttpProxy(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    const { rawPathname, rawQuery } = splitRawUrl(rawUrl);
    const parsedRoute = parsePrefixedRoute(rawPathname);
    if (!parsedRoute) {
      return false;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }

    const pool = this.resolveActiveWorkerPool();
    if (!pool) {
      writeJsonError(res, 404, "sandbox_disabled");
      return true;
    }

    const workerSegmentTraversal = hasPathTraversalOrUnsafeEncoding(parsedRoute.rawWorkerSegment);
    let decodedWorkerId = "";
    if (!workerSegmentTraversal) {
      try {
        decodedWorkerId = decodeURIComponent(parsedRoute.rawWorkerSegment);
      } catch {
        writeJsonError(res, 400, "invalid_worker_id");
        return true;
      }
    }

    if (workerSegmentTraversal) {
      writeJsonError(res, 403, "forbidden_path");
      return true;
    }

    if (!isValidWorkerId(decodedWorkerId)) {
      writeJsonError(res, 400, "invalid_worker_id");
      return true;
    }

    const queryParams = new URLSearchParams(rawQuery);

    if (parsedRoute.kind === "vnc" || parsedRoute.kind === "fork-vnc") {
      return await this.handleVncStaticProxy({
        req,
        res,
        pool,
        kind: parsedRoute.kind,
        workerId: decodedWorkerId,
        rawSubpath: parsedRoute.rawSubpath,
        rawQuery,
        queryParams,
      });
    }

    return await this.handleBoxGatewayProxy({
      req,
      res,
      pool,
      workerId: decodedWorkerId,
      rawSubpath: parsedRoute.rawSubpath,
      rawQuery,
      queryParams,
    });
  }

  private async handleVncStaticProxy(input: {
    req: IncomingMessage;
    res: ServerResponse;
    pool: WorkerPoolRegistry;
    kind: "vnc" | "fork-vnc";
    workerId: string;
    rawSubpath: string;
    rawQuery: string;
    queryParams: URLSearchParams;
  }): Promise<boolean> {
    const { req, res, pool, kind, workerId, rawSubpath, rawQuery, queryParams } = input;

    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD, OPTIONS");
      writeJsonError(res, 405, "method_not_allowed");
      return true;
    }

    const authResult = this.authenticateProxyRequest({
      req,
      pool,
      queryParams,
      expectedWorkerId: workerId,
      allowCookieAuth: true,
    });
    if (!authResult.ok) {
      writeJsonError(res, authResult.statusCode, authResult.error);
      return true;
    }

    if (hasPathTraversalOrUnsafeEncoding(rawSubpath)) {
      writeJsonError(res, 403, "forbidden_path");
      return true;
    }

    const worker = authResult.worker;
    const targetPort = kind === "vnc" ? worker.vncPort : worker.forkVncPort;
    const upstreamHeaders = this.buildSanitizedHttpRequestHeaders(
      req.headers,
      VNC_HTTP_STRIPPED_REQUEST_HEADERS,
      worker.host,
      targetPort,
    );

    const cookieScopePrefix = kind === "vnc" ? "/box-vnc" : "/box-fork-vnc";
    const cookiePath = `${cookieScopePrefix}/${encodeURIComponent(worker.workerId)}/`;
    const setCookieHeader =
      authResult.shouldSetCookie && authResult.cookieToken
        ? `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(authResult.cookieToken)}; Path=${cookiePath}; HttpOnly; SameSite=Lax${isEncryptedRequest(req) ? "; Secure" : ""}`
        : undefined;

    const normalizedSubpath = rawSubpath.startsWith("/") ? rawSubpath : `/${rawSubpath}`;
    const upstreamPath = `${normalizedSubpath}${buildForwardedQueryWithoutNetworkToken(rawQuery)}`;

    await this.forwardHttpRequest({
      req,
      res,
      targetHost: worker.host,
      targetPort,
      upstreamPath,
      upstreamHeaders,
      isSseStream: false,
      setCookieHeader,
    });
    return true;
  }

  private async handleBoxGatewayProxy(input: {
    req: IncomingMessage;
    res: ServerResponse;
    pool: WorkerPoolRegistry;
    workerId: string;
    rawSubpath: string;
    rawQuery: string;
    queryParams: URLSearchParams;
  }): Promise<boolean> {
    const { req, res, pool, workerId, rawSubpath, rawQuery, queryParams } = input;

    const authResult = this.authenticateProxyRequest({
      req,
      pool,
      queryParams,
      expectedWorkerId: workerId,
      allowCookieAuth: false,
    });
    if (!authResult.ok) {
      writeJsonError(res, authResult.statusCode, authResult.error);
      return true;
    }

    if (hasPathTraversalOrUnsafeEncoding(rawSubpath) || rawSubpath.includes("//")) {
      writeJsonError(res, 403, "forbidden_gateway_path");
      return true;
    }

    let decodedSubpath: string;
    try {
      decodedSubpath = decodeURIComponent(rawSubpath);
    } catch {
      writeJsonError(res, 403, "forbidden_gateway_path");
      return true;
    }

    if (!ALLOWED_BOX_GATEWAY_SUBPATHS.has(rawSubpath) || !ALLOWED_BOX_GATEWAY_SUBPATHS.has(decodedSubpath)) {
      writeJsonError(res, 403, "forbidden_gateway_route", { path: decodedSubpath });
      return true;
    }

    const inProcessBackend = this.resolveActiveInProcessGateway(pool);
    if (inProcessBackend) {
      await this.handleInProcessBoxGateway({
        req,
        res,
        pool,
        backend: inProcessBackend,
        worker: authResult.worker,
        userId: authResult.userId,
        subpath: decodedSubpath,
        queryParams,
      });
      return true;
    }

    const worker = authResult.worker;
    const upstreamHeaders = this.buildSanitizedHttpRequestHeaders(
      req.headers,
      GATEWAY_STRIPPED_REQUEST_HEADERS,
      worker.host,
      worker.gatewayPort,
    );
    upstreamHeaders.authorization = `Bearer ${worker.gatewayToken}`;

    const upstreamPath = `${decodedSubpath}${buildForwardedQueryWithoutNetworkToken(rawQuery)}`;
    const isSseStream = decodedSubpath === "/events";

    await this.forwardHttpRequest({
      req,
      res,
      targetHost: worker.host,
      targetPort: worker.gatewayPort,
      upstreamPath,
      upstreamHeaders,
      isSseStream,
    });
    return true;
  }

  private resolveGatewayNetworkToken(input: {
    req: IncomingMessage;
    pool: WorkerPoolRegistry;
    queryParams: URLSearchParams;
    userId: number | string;
    workerId: string;
  }): string {
    const { req, pool, queryParams, userId, workerId } = input;
    const queryTok = (queryParams.get("network_token") ?? "").trim();
    if (queryTok.length > 0) {
      const claims = pool.verifyNetworkToken(queryTok, {
        expectedWorkerId: workerId,
        checkLeaseRbac: true,
      });
      if (claims && String(claims.userId) === String(userId)) {
        return queryTok;
      }
    }

    const rawHeaderTok = req.headers["x-anyrun-network-token"];
    const headerTok = (Array.isArray(rawHeaderTok) ? rawHeaderTok[0] : rawHeaderTok)?.trim() ?? "";
    if (headerTok.length > 0) {
      const claims = pool.verifyNetworkToken(headerTok, {
        expectedWorkerId: workerId,
        checkLeaseRbac: true,
      });
      if (claims && String(claims.userId) === String(userId)) {
        return headerTok;
      }
    }

    return pool.mintNetworkToken({ userId, workerId });
  }

  private async handleInProcessBoxGateway(input: {
    req: IncomingMessage;
    res: ServerResponse;
    pool: WorkerPoolRegistry;
    backend: InProcessBoxGatewayBackend;
    worker: WorkerEndpoint;
    userId: number | string;
    subpath: string;
    queryParams: URLSearchParams;
  }): Promise<void> {
    const { req, res, pool, backend, worker, userId, subpath, queryParams } = input;
    const method = (req.method ?? "GET").toUpperCase();

    const ctx: InProcessGatewayRequestContext = {
      worker,
      userId,
      networkToken: this.resolveGatewayNetworkToken({
        req,
        pool,
        queryParams,
        userId,
        workerId: worker.workerId,
      }),
      publicBaseUrl: resolveRequestPublicBaseUrl(this.config, req),
      queryParams,
      req,
    };

    try {
      if (subpath === "/health") {
        if (method !== "GET" && method !== "HEAD") {
          res.setHeader("Allow", "GET, HEAD, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        req.resume();
        const health = await backend.getHealth(ctx);
        writeGatewayJson(res, 200, health, method === "HEAD");
        return;
      }

      if (subpath === "/events") {
        if (method !== "GET") {
          res.setHeader("Allow", "GET, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        req.resume();
        const reachable = await backend.probeWorkerReachable(worker);
        if (!reachable) {
          writeGatewayJsonError(res, 502, "worker_unreachable", {
            ok: false,
            workerId: worker.workerId,
          });
          return;
        }

        const rawChannels = queryParams.get("channels");
        const subscribedChannels =
          rawChannels !== null
            ? new Set(
                rawChannels
                  .split(",")
                  .map((c) => c.trim())
                  .filter((c) => c.length > 0),
              )
            : undefined;
        const filterSet =
          subscribedChannels && subscribedChannels.size > 0 ? subscribedChannels : undefined;

        (req.socket as Socket | undefined)?.setNoDelay?.(true);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.writeHead(200);
        res.flushHeaders();
        res.write("retry: 1000\n\n:ping\n\n");

        await new Promise<void>((resolve) => {
          let closed = false;
          const writeChunkSafe = (chunk: string) => {
            if (closed || res.destroyed || res.writableEnded) {
              return;
            }
            try {
              res.write(chunk);
            } catch {
              cleanup();
            }
          };

          const heartbeatTimer = setInterval(() => {
            writeChunkSafe(":ping\n\n");
          }, GATEWAY_SSE_HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();

          const unsubscribeBackend = backend.subscribeEvents(ctx, (event) => {
            if (filterSet && !filterSet.has(event.channel)) {
              return;
            }
            writeChunkSafe(`data: ${JSON.stringify(event)}\n\n`);
          });

          const streamHandle: ActiveInProcessSseStream = {
            workerId: worker.workerId,
            userId: String(userId),
            sendEcho: (nonce: string) => {
              writeChunkSafe(`:echo ${nonce}\n\n`);
            },
            close: () => {
              cleanup();
            },
          };

          const cleanup = () => {
            if (closed) {
              return;
            }
            closed = true;
            clearInterval(heartbeatTimer);
            this.activeInProcessSseStreams.delete(streamHandle);
            try {
              unsubscribeBackend();
            } catch {
              // Ignore unsubscribe failure
            }
            if (!res.destroyed && !res.writableEnded) {
              try {
                res.end();
              } catch {
                // Ignore end failure on closing socket
              }
            }
            resolve();
          };

          this.activeInProcessSseStreams.add(streamHandle);
          req.once("aborted", cleanup);
          res.once("close", cleanup);
          res.once("error", cleanup);
        });
        return;
      }

      if (subpath === "/events/echo") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        const bodyNonce =
          isPlainRecord(parsedBody) && typeof parsedBody.nonce === "string"
            ? parsedBody.nonce
            : undefined;
        const nonce = queryParams.get("nonce") ?? bodyNonce ?? null;
        if (nonce === null || !GATEWAY_ECHO_NONCE_PATTERN.test(nonce)) {
          writeGatewayJsonError(
            res,
            400,
            "echo needs a nonce of 1 to 64 letters, digits, or dashes",
          );
          return;
        }
        const userKey = String(userId);
        let matchedStreams = 0;
        for (const stream of this.activeInProcessSseStreams) {
          if (stream.workerId === worker.workerId && stream.userId === userKey) {
            stream.sendEcho(nonce);
            matchedStreams += 1;
          }
        }
        writeGatewayJson(res, 200, { ok: true, streams: matchedStreams });
        return;
      }

      if (subpath === "/api/getForeverBoxStatus") {
        if (method !== "POST" && method !== "GET") {
          res.setHeader("Allow", "POST, GET, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        const { id } = extractRequiredIdArg("getForeverBoxStatus", parsedBody, queryParams);
        const status = await backend.getForeverBoxStatus({ id }, ctx);
        writeGatewayJson(res, 200, status);
        return;
      }

      if (subpath === "/api/ensureForeverBox") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        const { id } = extractRequiredIdArg("ensureForeverBox", parsedBody, queryParams);
        const status = await backend.ensureForeverBox({ id }, ctx);
        writeGatewayJson(res, 200, status);
        return;
      }

      if (subpath === "/api/handBackForeverBox") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        const { id, argsRecord } = extractRequiredIdArg(
          "handBackForeverBox",
          parsedBody,
          queryParams,
        );
        const trigger = typeof argsRecord.trigger === "string" ? argsRecord.trigger : undefined;
        const requestId =
          typeof argsRecord.requestId === "string" ? argsRecord.requestId : undefined;
        const result = await backend.handBackForeverBox(
          {
            id,
            ...(trigger !== undefined ? { trigger } : {}),
            ...(requestId !== undefined ? { requestId } : {}),
          },
          ctx,
        );
        writeGatewayJson(res, 200, result);
        return;
      }

      if (subpath === "/api/setScreenSeat") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        const { id, argsRecord } = extractRequiredIdArg("setScreenSeat", parsedBody, queryParams);
        const rawBoxId =
          argsRecord.boxId ??
          argsRecord.box_id ??
          queryParams.get("boxId") ??
          queryParams.get("box_id");
        if (rawBoxId !== undefined && rawBoxId !== null && typeof rawBoxId !== "string") {
          throw new InProcessGatewayHttpError(400, "setScreenSeat: boxId must be a string", {
            errorCode: "invalid_gateway_args",
          });
        }
        const boxId =
          typeof rawBoxId === "string" && rawBoxId.trim().length > 0
            ? rawBoxId.trim()
            : undefined;
        const result = await backend.setScreenSeat(
          {
            id,
            ...(boxId !== undefined ? { boxId } : {}),
          },
          ctx,
        );
        writeGatewayJson(res, 200, result);
        return;
      }

      if (subpath === "/api/getHostSettings") {
        if (method !== "POST" && method !== "GET") {
          res.setHeader("Allow", "POST, GET, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        if (!isPlainRecord(parsedBody)) {
          throw new InProcessGatewayHttpError(400, "getHostSettings: expected JSON object", {
            errorCode: "invalid_gateway_args",
          });
        }
        const settings = await backend.getHostSettings(ctx);
        writeGatewayJson(res, 200, settings);
        return;
      }

      if (subpath === "/api/setHostSettings") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST, OPTIONS");
          writeGatewayJsonError(res, 405, "method_not_allowed");
          return;
        }
        const parsedBody = await readGatewayJsonBody(req);
        const update = unwrapGatewayArgsObject(parsedBody);
        const settings = await backend.setHostSettings(update, ctx);
        writeGatewayJson(res, 200, settings);
        return;
      }

      writeJsonError(res, 403, "forbidden_gateway_route", { path: subpath });
    } catch (err) {
      if (err instanceof InProcessGatewayHttpError) {
        writeGatewayJsonError(res, err.statusCode, err.errorCode, {
          message: err.message,
          ...err.extra,
        });
        return;
      }
      writeGatewayJsonError(res, 500, "gateway_internal_error", {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private buildSanitizedHttpRequestHeaders(
    incoming: IncomingHttpHeaders,
    strippedLowerNames: ReadonlySet<string>,
    targetHost: string,
    targetPort: number,
  ): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = {};
    for (const [rawName, rawValue] of Object.entries(incoming)) {
      if (rawValue === undefined) {
        continue;
      }
      const lower = rawName.toLowerCase();
      if (strippedLowerNames.has(lower)) {
        continue;
      }
      out[lower] = rawValue;
    }
    out.host = `${formatWorkerHostForUrl(targetHost)}:${targetPort}`;
    return out;
  }

  private async forwardHttpRequest(input: {
    req: IncomingMessage;
    res: ServerResponse;
    targetHost: string;
    targetPort: number;
    upstreamPath: string;
    upstreamHeaders: OutgoingHttpHeaders;
    isSseStream: boolean;
    setCookieHeader?: string;
  }): Promise<void> {
    const {
      req,
      res,
      targetHost,
      targetPort,
      upstreamPath,
      upstreamHeaders,
      isSseStream,
      setCookieHeader,
    } = input;

    (req.socket as Socket | undefined)?.setNoDelay?.(true);

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      };

      const upstreamReq = http.request(
        {
          host: targetHost,
          port: targetPort,
          method: req.method ?? "GET",
          path: upstreamPath,
          headers: upstreamHeaders,
          agent: false,
        },
        (upstreamRes) => {
          clearTimeout(connectTimer);

          const statusCode = upstreamRes.statusCode ?? 502;
          const preserveEdgeCors = res.hasHeader("Access-Control-Allow-Origin");

          for (const [headerName, headerValue] of Object.entries(upstreamRes.headers)) {
            if (headerValue === undefined) {
              continue;
            }
            const lower = headerName.toLowerCase();
            if (HOP_BY_HOP_HEADERS.has(lower)) {
              continue;
            }
            if (preserveEdgeCors && lower.startsWith("access-control-")) {
              continue;
            }
            if (lower === "set-cookie" && setCookieHeader) {
              continue;
            }
            res.setHeader(headerName, headerValue);
          }

          if (setCookieHeader) {
            const existingCookies = upstreamRes.headers["set-cookie"];
            if (Array.isArray(existingCookies) && existingCookies.length > 0) {
              res.setHeader("Set-Cookie", [...existingCookies, setCookieHeader]);
            } else {
              res.setHeader("Set-Cookie", setCookieHeader);
            }
          }

          const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
          const streamUnbuffered = isSseStream || contentType.includes("text/event-stream");
          if (streamUnbuffered) {
            if (!res.hasHeader("Cache-Control")) {
              res.setHeader("Cache-Control", "no-cache, no-transform");
            }
            res.setHeader("X-Accel-Buffering", "no");
          }

          res.writeHead(statusCode);
          if (streamUnbuffered) {
            res.flushHeaders();
          }

          if (req.method === "HEAD") {
            upstreamRes.resume();
            res.end();
            finish();
            return;
          }

          upstreamRes.on("data", (chunk: Buffer) => {
            if (!res.destroyed && !res.writableEnded) {
              res.write(chunk);
            }
          });

          upstreamRes.on("end", () => {
            if (!res.destroyed && !res.writableEnded) {
              res.end();
            }
            finish();
          });

          upstreamRes.on("error", () => {
            if (!res.destroyed && !res.writableEnded) {
              res.destroy();
            }
            finish();
          });
        },
      );

      upstreamReq.on("socket", (sock: Socket) => {
        sock.setNoDelay(true);
      });

      const connectTimer = setTimeout(() => {
        upstreamReq.destroy(new Error("Upstream connect timeout"));
      }, this.connectTimeoutMs);
      connectTimer.unref?.();

      const abortUpstream = () => {
        clearTimeout(connectTimer);
        if (!upstreamReq.destroyed) {
          upstreamReq.destroy();
        }
        finish();
      };

      req.once("aborted", abortUpstream);
      res.once("close", () => {
        if (!res.writableEnded) {
          abortUpstream();
        } else {
          clearTimeout(connectTimer);
          finish();
        }
      });

      upstreamReq.on("error", (err: Error) => {
        clearTimeout(connectTimer);
        if (!res.headersSent) {
          writeJsonError(res, 502, "upstream_unavailable", { message: err.message });
        } else if (!res.destroyed && !res.writableEnded) {
          res.destroy();
        }
        finish();
      });

      if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
        req.resume();
        upstreamReq.end();
      } else {
        req.on("error", abortUpstream);
        req.pipe(upstreamReq);
      }
    });
  }

  public async handleWebSocketUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onUpgradeStatus?: (statusCode: number) => void,
  ): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    const { rawPathname, rawQuery } = splitRawUrl(rawUrl);

    const isRootWebsockify = rawPathname === "/websockify" || rawPathname === "/websockify/";
    const parsedRoute = isRootWebsockify ? null : parsePrefixedRoute(rawPathname);

    if (
      !isRootWebsockify &&
      (!parsedRoute || (parsedRoute.kind !== "vnc" && parsedRoute.kind !== "fork-vnc"))
    ) {
      return false;
    }

    const rejectUpgrade = (statusCode: 400 | 401 | 403 | 404 | 502): true => {
      onUpgradeStatus?.(statusCode);
      writeUpgradeErrorAndDestroy(socket, statusCode);
      return true;
    };

    // Attach defensive error handler and disable Nagle immediately on client upgrade socket
    socket.on("error", () => {
      // Prevent unhandled socket errors on abrupt client close
    });
    (socket as Socket).setNoDelay?.(true);

    const pool = this.resolveActiveWorkerPool();
    if (!pool) {
      return rejectUpgrade(404);
    }

    const upgradeHeader = String(req.headers.upgrade ?? "").toLowerCase();
    if (upgradeHeader !== "websocket") {
      return rejectUpgrade(400);
    }

    const queryParams = new URLSearchParams(rawQuery);
    let expectedWorkerId: string | undefined;

    if (parsedRoute) {
      if (
        hasPathTraversalOrUnsafeEncoding(parsedRoute.rawWorkerSegment) ||
        hasPathTraversalOrUnsafeEncoding(parsedRoute.rawSubpath)
      ) {
        return rejectUpgrade(403);
      }
      let decodedWorkerId: string;
      try {
        decodedWorkerId = decodeURIComponent(parsedRoute.rawWorkerSegment);
      } catch {
        return rejectUpgrade(400);
      }
      if (!isValidWorkerId(decodedWorkerId)) {
        return rejectUpgrade(400);
      }
      expectedWorkerId = decodedWorkerId;
    } else {
      const explicitQueryWorker = queryParams.get("workerId") ?? queryParams.get("worker_id");
      if (explicitQueryWorker !== null && explicitQueryWorker.trim().length > 0) {
        const trimmedWorker = explicitQueryWorker.trim();
        if (!isValidWorkerId(trimmedWorker)) {
          return rejectUpgrade(400);
        }
        expectedWorkerId = trimmedWorker;
      }
    }

    const authResult = this.authenticateProxyRequest({
      req,
      pool,
      queryParams,
      expectedWorkerId,
      allowCookieAuth: true,
    });
    if (!authResult.ok) {
      return rejectUpgrade(authResult.statusCode);
    }

    const forceForkRoute = parsedRoute?.kind === "fork-vnc";
    const fallbackForkCandidate = extractFallbackForkTokenFromUpgrade(
      parsedRoute?.rawSubpath,
      req.headers.referer,
    );
    const forkTarget = resolveForkDisplayTarget(queryParams, forceForkRoute, fallbackForkCandidate);
    if (forkTarget.invalidDisplay) {
      return rejectUpgrade(400);
    }

    const worker = authResult.worker;
    const targetPort = forkTarget.isFork ? worker.forkVncPort : worker.vncPort;

    const upstreamParams = new URLSearchParams();
    if (forkTarget.isFork && forkTarget.forkToken) {
      upstreamParams.set("token", forkTarget.forkToken);
    }
    const bridgeToken = queryParams.get("bridge_token");
    if (bridgeToken && bridgeToken.trim().length > 0) {
      upstreamParams.set("bridge_token", bridgeToken.trim());
    }
    const upstreamQuery = upstreamParams.toString();
    const upstreamPath = upstreamQuery.length > 0 ? `/websockify?${upstreamQuery}` : "/websockify";

    const upstreamHeaders: OutgoingHttpHeaders = {
      host: `${formatWorkerHostForUrl(worker.host)}:${targetPort}`,
      upgrade: "websocket",
      connection: "Upgrade",
    };
    for (const [rawName, rawValue] of Object.entries(req.headers)) {
      if (rawValue === undefined) {
        continue;
      }
      const lower = rawName.toLowerCase();
      if (WS_FORWARDED_HEADER_ALLOWLIST.has(lower)) {
        upstreamHeaders[rawName] = rawValue;
      }
    }

    const status = await this.tunnelWebSocketUpgrade({
      clientSocket: socket,
      clientHead: head,
      targetHost: worker.host,
      targetPort,
      upstreamPath,
      upstreamHeaders,
    });
    onUpgradeStatus?.(status);
    return true;
  }

  private async tunnelWebSocketUpgrade(input: {
    clientSocket: Duplex;
    clientHead: Buffer;
    targetHost: string;
    targetPort: number;
    upstreamPath: string;
    upstreamHeaders: OutgoingHttpHeaders;
  }): Promise<number> {
    const {
      clientSocket,
      clientHead,
      targetHost,
      targetPort,
      upstreamPath,
      upstreamHeaders,
    } = input;

    return await new Promise<number>((resolve) => {
      let handshakeDone = false;
      const finishHandshake = (statusCode: number) => {
        if (handshakeDone) {
          return;
        }
        handshakeDone = true;
        resolve(statusCode);
      };

      const upstreamReq = http.request({
        host: targetHost,
        port: targetPort,
        method: "GET",
        path: upstreamPath,
        headers: upstreamHeaders,
        agent: false,
      });

      upstreamReq.on("socket", (sock: Socket) => {
        sock.setNoDelay(true);
      });

      const handshakeTimer = setTimeout(() => {
        upstreamReq.destroy(new Error("Upstream WebSocket upgrade timeout"));
      }, this.connectTimeoutMs);
      handshakeTimer.unref?.();

      const onPreUpgradeClientClose = () => {
        clearTimeout(handshakeTimer);
        if (!upstreamReq.destroyed) {
          upstreamReq.destroy();
        }
        finishHandshake(499);
      };
      clientSocket.once("close", onPreUpgradeClientClose);

      upstreamReq.once("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
        clearTimeout(handshakeTimer);
        clientSocket.off("close", onPreUpgradeClientClose);

        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          finishHandshake(499);
          return;
        }

        upstreamSocket.setNoDelay(true);

        const resolvedStatus = upstreamRes.statusCode ?? 101;
        let statusAndHeaders = `HTTP/1.1 ${resolvedStatus} ${upstreamRes.statusMessage || "Switching Protocols"}\r\n`;
        const rawHeaders = upstreamRes.rawHeaders;
        for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
          const hName = rawHeaders[i]!.replace(/[\r\n]/g, "");
          const hVal = rawHeaders[i + 1]!.replace(/[\r\n]/g, "");
          statusAndHeaders += `${hName}: ${hVal}\r\n`;
        }
        statusAndHeaders += "\r\n";

        let tornDown = false;
        const teardownTunnel = () => {
          if (tornDown) {
            return;
          }
          tornDown = true;
          try {
            clientSocket.unpipe(upstreamSocket);
          } catch {}
          try {
            upstreamSocket.unpipe(clientSocket);
          } catch {}
          if (!clientSocket.destroyed) {
            clientSocket.destroy();
          }
          if (!upstreamSocket.destroyed) {
            upstreamSocket.destroy();
          }
        };

        clientSocket.on("error", teardownTunnel);
        clientSocket.on("close", teardownTunnel);
        clientSocket.on("end", teardownTunnel);
        upstreamSocket.on("error", teardownTunnel);
        upstreamSocket.on("close", teardownTunnel);
        upstreamSocket.on("end", teardownTunnel);

        try {
          clientSocket.write(statusAndHeaders);
          if (clientHead && clientHead.byteLength > 0) {
            upstreamSocket.write(clientHead);
          }
          if (upstreamHead && upstreamHead.byteLength > 0) {
            clientSocket.write(upstreamHead);
          }
          clientSocket.pipe(upstreamSocket);
          upstreamSocket.pipe(clientSocket);
        } catch {
          teardownTunnel();
        }

        finishHandshake(resolvedStatus);
      });

      upstreamReq.once("response", (upstreamRes) => {
        clearTimeout(handshakeTimer);
        clientSocket.off("close", onPreUpgradeClientClose);
        const code = upstreamRes.statusCode;
        upstreamRes.resume();
        const mappedStatus =
          code === 400 || code === 401 || code === 403 || code === 404 ? code : 502;
        writeUpgradeErrorAndDestroy(clientSocket, mappedStatus);
        upstreamReq.destroy();
        finishHandshake(mappedStatus);
      });

      upstreamReq.once("error", () => {
        clearTimeout(handshakeTimer);
        clientSocket.off("close", onPreUpgradeClientClose);
        writeUpgradeErrorAndDestroy(clientSocket, 502);
        finishHandshake(502);
      });

      upstreamReq.end();
    });
  }
}

export interface HttpEdgeServerOptions {
  readonly config: OpenGrokBotConfig;
  readonly auth: PkceAuthController;
  readonly dispatcher: ConnectRpcDispatcher;
  readonly codec?: ConnectCodec;
  readonly boxProxy?: BoxVncGatewayProxyHandler;
  readonly workerPool?: WorkerPoolRegistry;
  readonly inProcessGateway?: InProcessBoxGatewayBackend;
  readonly host?: BootedOpenSandHost;
  readonly maxTraceEntries?: number;
}

const CORS_ALLOW_HEADERS = [
  "Authorization",
  "Content-Type",
  "Content-Encoding",
  "Accept",
  "Accept-Encoding",
  "Connect-Protocol-Version",
  "Connect-Timeout-Ms",
  "Connect-Accept-Encoding",
  "Connect-Content-Encoding",
  "X-Ghost-Mode",
  "X-Cursor-Checksum",
  "X-Cursor-Client-Version",
  "X-Cursor-Client-Type",
  "X-Cursor-Timezone",
  "X-Cursor-Streaming",
  "X-Request-Id",
  "X-Amzn-Trace-Id",
  "X-Anyrun-Network-Token",
].join(", ");

function isTrustedCorsOrigin(origin: string, publicBaseUrl: string): boolean {
  if (
    origin.startsWith("app://") ||
    origin.startsWith("vscode-file://") ||
    origin.startsWith("file://") ||
    origin === "null"
  ) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    if (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    ) {
      return true;
    }
    const pub = new URL(publicBaseUrl);
    return parsed.origin === pub.origin;
  } catch {
    return false;
  }
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, publicBaseUrl: string): void {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0 && isTrustedCorsOrigin(origin, publicBaseUrl)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, HEAD");
  res.setHeader(
    "Access-Control-Allow-Headers",
    typeof req.headers["access-control-request-headers"] === "string"
      ? `${CORS_ALLOW_HEADERS}, ${req.headers["access-control-request-headers"]}`
      : CORS_ALLOW_HEADERS,
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Connect-Protocol-Version, Connect-Content-Encoding, Content-Encoding, Content-Range, Content-Length, Accept-Ranges, ETag",
  );
}

/**
 * Primary Northbound HTTP + ConnectRPC + Blob + VNC/Gateway Edge Server for `OpenGrokBotService`.
 */
export class HttpEdgeServer {
  private readonly config: OpenGrokBotConfig;
  private readonly auth: PkceAuthController;
  private readonly codec: ConnectCodec;
  private readonly dispatcher: ConnectRpcDispatcher;
  private readonly boxProxy: BoxVncGatewayProxyHandler;
  private readonly blobsDir: string;
  private readonly blobOwners: BlobOwnershipStore;
  private readonly blobMetaCache = new Map<
    string,
    { mtimeMs: number; size: number; contentType: string; etag: string }
  >();
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private readonly requestTrace: RecordedHttpTraceEntry[] = [];
  private readonly maxTraceEntries: number;
  private listeningPort = 0;
  private closed = false;

  constructor(options: HttpEdgeServerOptions) {
    this.config = options.config;
    this.auth = options.auth;
    this.codec = options.codec ?? new ConnectCodec();
    this.dispatcher = options.dispatcher;
    this.boxProxy =
      options.boxProxy ??
      new BoxVncGatewayProxy(options.config, {
        auth: options.auth,
        workerPool: options.workerPool,
        inProcessGateway: options.inProcessGateway,
        host: options.host,
      });
    if (this.boxProxy instanceof BoxVncGatewayProxy) {
      this.boxProxy.attachAuthIfUnset(options.auth);
      if (options.workerPool) {
        this.boxProxy.attachWorkerPoolIfUnset(options.workerPool);
      }
      if (options.inProcessGateway) {
        this.boxProxy.attachInProcessGatewayIfUnset(options.inProcessGateway);
      } else if (options.host) {
        this.boxProxy.attachInProcessGatewayIfUnset(
          createOpenSandHostGatewayBackend({
            host: options.host,
            config: options.config,
            workerPool: options.workerPool,
          }),
        );
      }
    }
    this.maxTraceEntries = options.maxTraceEntries ?? 1000;
    this.blobsDir = path.join(options.config.dataDir, "blobs");
    fs.mkdirSync(this.blobsDir, { recursive: true });
    this.blobOwners = BlobOwnershipStore.forBlobsDir(this.blobsDir);

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    this.server.on("connection", (socket: Socket) => {
      this.sockets.add(socket);
      socket.on("close", () => {
        this.sockets.delete(socket);
      });
    });

    this.server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(req, socket, head);
    });
  }

  public get port(): number {
    return this.listeningPort;
  }

  public get listenUrl(): string {
    const host =
      this.config.listenHost === "0.0.0.0" || this.config.listenHost === "::"
        ? "127.0.0.1"
        : this.config.listenHost;
    return `http://${host}:${this.listeningPort}`;
  }

  public getBoxProxy(): BoxVncGatewayProxyHandler {
    return this.boxProxy;
  }

  public attachInProcessGateway(gateway: InProcessBoxGatewayBackend): void {
    if (this.boxProxy instanceof BoxVncGatewayProxy) {
      this.boxProxy.attachInProcessGateway(gateway);
    }
  }

  public getRecordedRequests(): readonly RecordedHttpTraceEntry[] {
    return this.requestTrace;
  }

  public clearRecordedRequests(): void {
    this.requestTrace.length = 0;
  }

  private recordRawTrace(method: string, url: string, statusCode: number): void {
    const entry: RecordedHttpTraceEntry = {
      method,
      url,
      statusCode,
      timestampMs: Date.now(),
    };
    if (this.requestTrace.length >= this.maxTraceEntries) {
      this.requestTrace.shift();
    }
    this.requestTrace.push(entry);
  }

  private recordTrace(req: IncomingMessage, res: ServerResponse): void {
    this.recordRawTrace(req.method ?? "GET", req.url ?? "/", res.statusCode);
  }

  public signBlobPresignedUrl(
    rawKey: string,
    method: "PUT" | "GET",
    ttlMs = 900_000,
    ownerUserId?: string | number,
  ): string {
    const exp = Date.now() + ttlMs;
    return signPresignedBlobHttpUrl({
      publicBaseUrl: this.config.publicBaseUrl,
      jwtSecret: this.config.jwtSecret,
      blobKey: rawKey,
      method,
      expiresAtMs: exp,
      ...(ownerUserId !== undefined ? { ownerUserId } : {}),
    });
  }

  private verifyBlobPresignedQuery(
    reqUrl: string,
    rawKey: string,
    effectiveMethod: "PUT" | "GET",
  ): { valid: boolean; signedOwnerUserId?: string } {
    return verifyPresignedBlobQuery({
      reqUrl,
      jwtSecret: this.config.jwtSecret,
      rawKey,
      effectiveMethod,
    });
  }

  private async handleBlobRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";
    if (!pathname.startsWith("/blobs/")) {
      return false;
    }
    const rawEncodedKey = pathname.slice("/blobs/".length);
    let rawKey: string;
    try {
      rawKey = decodeURIComponent(rawEncodedKey);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "invalid_blob_key" }));
      return true;
    }

    // Explicitly block leading-dot metadata files (e.g. `.blob-owners.json`) and traversal with 403 Forbidden
    if (
      rawKey.startsWith(".") ||
      rawKey.includes("..") ||
      rawEncodedKey.toLowerCase().includes("%2e%2e")
    ) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "forbidden_blob_key" }));
      return true;
    }

    if (!isValidBlobKey(rawKey)) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "invalid_blob_key" }));
      return true;
    }

    const effectiveMethod: "PUT" | "GET" | undefined =
      req.method === "PUT" ? "PUT" : req.method === "GET" || req.method === "HEAD" ? "GET" : undefined;
    if (!effectiveMethod) {
      return false;
    }

    const bearerPrincipal = this.auth.authenticateRequest(req);
    const presigned = this.verifyBlobPresignedQuery(rawUrl, rawKey, effectiveMethod);
    if (!bearerPrincipal && !presigned.valid) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_blob_access" }));
      return true;
    }

    const filePath = path.resolve(this.blobsDir, rawKey);
    if (!filePath.startsWith(`${path.resolve(this.blobsDir)}${path.sep}`)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "forbidden_blob_key" }));
      return true;
    }

    // Enforce tenant ownership RBAC (`P2-SEC-1`) when accessed directly via `Authorization: Bearer <jwt>`
    // without a valid HMAC presigned URL.
    if (!presigned.valid && bearerPrincipal) {
      const callerUserId = String(bearerPrincipal.userId);
      const isManagedNamespace =
        rawKey.startsWith("att-") || rawKey.startsWith("upl-") || rawKey.startsWith("chk-");
      if (req.method === "PUT") {
        if (
          rawKey.startsWith("att-") ||
          this.blobOwners.hasWriteConflict(rawKey, callerUserId) ||
          (!this.blobOwners.hasAnyOwner(rawKey) && fs.existsSync(filePath))
        ) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "forbidden_blob_tenant_mismatch" }));
          return true;
        }
      } else {
        if (this.blobOwners.hasAnyOwner(rawKey)) {
          if (!this.blobOwners.isOwnedBy(rawKey, callerUserId)) {
            res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "forbidden_blob_tenant_mismatch" }));
            return true;
          }
        } else if (isManagedNamespace) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "forbidden_blob_unowned_artifact" }));
          return true;
        }
      }
    }

    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += b.byteLength;
        if (total > 64 * 1024 * 1024) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "blob_too_large" }));
          return true;
        }
        chunks.push(b);
      }
      const fullBuf = Buffer.concat(chunks);
      await fs.promises.writeFile(filePath, fullBuf);
      if (presigned.valid) {
        if (presigned.signedOwnerUserId) {
          this.blobOwners.setExclusiveOwner(rawKey, presigned.signedOwnerUserId);
        } else if (!this.blobOwners.hasAnyOwner(rawKey)) {
          this.blobOwners.setExclusiveOwner(rawKey, SYSTEM_BLOB_OWNER);
        }
      } else if (bearerPrincipal) {
        this.blobOwners.setExclusiveOwner(rawKey, String(bearerPrincipal.userId));
      }
      const st = await fs.promises.stat(filePath);
      const etag = `"${sha256Hex(fullBuf)}"`;
      this.blobMetaCache.set(rawKey, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        contentType: inferMimeType(rawKey, fullBuf),
        etag,
      });
      res.writeHead(200, { ETag: etag, "Content-Length": "0" });
      res.end();
      return true;
    }

    try {
      const stat = await fs.promises.stat(filePath);
      let meta = this.blobMetaCache.get(rawKey);
      if (!meta || meta.mtimeMs !== stat.mtimeMs || meta.size !== stat.size) {
        const bytes = await fs.promises.readFile(filePath);
        meta = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          contentType: inferMimeType(rawKey, bytes),
          etag: `"${sha256Hex(bytes)}"`,
        };
        this.blobMetaCache.set(rawKey, meta);
      }

      const rangeHeader =
        typeof req.headers.range === "string" ? req.headers.range.trim() : "";
      if (rangeHeader.startsWith("bytes=")) {
        const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        let first = -1;
        let last = -1;
        if (rangeMatch && stat.size > 0) {
          const [, startStr = "", endStr = ""] = rangeMatch;
          if (startStr.length > 0) {
            first = Number.parseInt(startStr, 10);
            last =
              endStr.length > 0
                ? Math.min(Number.parseInt(endStr, 10), stat.size - 1)
                : stat.size - 1;
          } else if (endStr.length > 0) {
            const suffixLen = Math.min(Number.parseInt(endStr, 10), stat.size);
            if (suffixLen > 0) {
              first = stat.size - suffixLen;
              last = stat.size - 1;
            }
          }
        }

        if (
          !rangeMatch ||
          stat.size === 0 ||
          !Number.isSafeInteger(first) ||
          !Number.isSafeInteger(last) ||
          first < 0 ||
          first >= stat.size ||
          first > last
        ) {
          res.writeHead(416, {
            "Content-Range": `bytes */${stat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": "0",
          });
          res.end();
          return true;
        }

        const chunkLen = last - first + 1;
        res.writeHead(206, {
          "Content-Type": meta.contentType,
          "Content-Length": String(chunkLen),
          "Content-Range": `bytes ${first}-${last}/${stat.size}`,
          "Accept-Ranges": "bytes",
          ETag: meta.etag,
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          fs.createReadStream(filePath, { start: first, end: last }).pipe(res);
        }
        return true;
      }

      res.writeHead(200, {
        "Content-Type": meta.contentType,
        "Content-Length": String(stat.size),
        "Accept-Ranges": "bytes",
        ETag: meta.etag,
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        fs.createReadStream(filePath).pipe(res);
      }
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "blob_not_found" }));
      } else {
        throw err;
      }
    }
    return true;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCorsHeaders(req, res, this.config.publicBaseUrl);

    res.on("finish", () => {
      this.recordTrace(req, res);
    });

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/healthz" || pathname === "/health")) {
      const body = JSON.stringify({
        ok: true,
        service: "open-grokbot-service",
        version: "0.5.1",
        sandboxEnabled: this.config.sandboxEnabled,
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(body)),
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    try {
      // 1. Auth, PKCE /loginDeepControl, /auth/poll, /oauth*, /.well-known/*, and /updates/* 204 routes
      if (await this.auth.handleHttpRequest(req, res)) {
        return;
      }

      // 2. Same-origin attachment blob storage (/blobs/<id>)
      if (await this.handleBlobRequest(req, res)) {
        return;
      }

      // 3. Same-origin VNC & Forever-Box Gateway proxy (/box-vnc/*, /box-fork-vnc/*, /box-gateway/*)
      if (this.boxProxy.handleHttpProxy && (await this.boxProxy.handleHttpProxy(req, res))) {
        return;
      }

      // 4. ConnectRPC unary & server-streaming services (/aiserver.v1.*/*)
      if (await this.codec.handleNodeRequest(req, res, this.dispatcher)) {
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found", path: pathname }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            error: "internal_error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let recorded = false;
    const recordUpgradeStatus = (statusCode: number) => {
      if (recorded) return;
      recorded = true;
      this.recordRawTrace("UPGRADE", req.url ?? "/", statusCode);
    };
    try {
      if (
        this.boxProxy.handleWebSocketUpgrade &&
        (await this.boxProxy.handleWebSocketUpgrade(req, socket, head, recordUpgradeStatus))
      ) {
        if (!recorded) {
          recordUpgradeStatus(101);
        }
        return;
      }
    } catch {
      // Fall through to socket close
    }
    recordUpgradeStatus(404);
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  }

  public async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address() as AddressInfo | null;
        this.listeningPort = addr?.port ?? this.config.listenPort;
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.config.listenPort, this.config.listenHost);
    });
    return this.listeningPort;
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    for (const sock of this.sockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore already-closed socket
      }
    }
    this.sockets.clear();

    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });

    await this.boxProxy.close?.();
  }
}
