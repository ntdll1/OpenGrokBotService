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
  formatWorkerHostForUrl,
  isValidWorkerId,
  type WorkerEndpoint,
} from "../box/worker-pool-registry.ts";
import type { OpenGrokBotConfig } from "../config.ts";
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
): { isFork: boolean; forkToken?: string; invalidDisplay?: boolean } {
  const rawCandidate =
    params.get("token") ??
    params.get("display") ??
    params.get("windowIndex") ??
    params.get("window");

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
  private readonly connectTimeoutMs: number;

  constructor(config: OpenGrokBotConfig, options?: BoxVncGatewayProxyOptions) {
    this.config = config;
    this.workerPool = options?.workerPool;
    this.auth = options?.auth;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? 10_000;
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
    const forkTarget = resolveForkDisplayTarget(queryParams, forceForkRoute);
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
      });
    if (this.boxProxy instanceof BoxVncGatewayProxy) {
      this.boxProxy.attachAuthIfUnset(options.auth);
      if (options.workerPool) {
        this.boxProxy.attachWorkerPoolIfUnset(options.workerPool);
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
        version: "0.3.0",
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
