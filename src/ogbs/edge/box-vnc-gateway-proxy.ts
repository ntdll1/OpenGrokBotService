import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

import type { OpenGrokBotConfig } from "../config.ts";
import { ConnectCodec } from "../proto/connect-framing.ts";
import type { ConnectRpcDispatcher } from "../proto/connect-framing.ts";
import type { PkceAuthController } from "./pkce-auth-controller.ts";

export interface RecordedHttpTraceEntry {
  readonly method: string;
  readonly url: string;
  readonly statusCode: number;
  readonly timestampMs: number;
}

export interface BoxVncGatewayProxyHandler {
  handleHttpProxy?(req: IncomingMessage, res: ServerResponse): Promise<boolean> | boolean;
  handleWebSocketUpgrade?(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> | boolean;
}

/**
 * M1 HTTP/WS shell for same-origin `/box-vnc/*`, `/box-fork-vnc/*`, `/box-gateway/*`, and `WS /websockify`.
 * In M1/M2 (`sandboxEnabled = false`), returns 404 cleanly; upgraded in M3 with full RBAC & `:6080/:6081/:1340` forwarding.
 */
export class BoxVncGatewayProxy implements BoxVncGatewayProxyHandler {
  private readonly config: OpenGrokBotConfig;

  constructor(config: OpenGrokBotConfig) {
    this.config = config;
  }

  public async handleHttpProxy(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (
      pathname.startsWith("/box-vnc/") ||
      pathname.startsWith("/box-fork-vnc/") ||
      pathname.startsWith("/box-gateway/")
    ) {
      if (!this.config.sandboxEnabled) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "sandbox_disabled" }));
        return true;
      }
    }
    return false;
  }

  public async handleWebSocketUpgrade(req: IncomingMessage, socket: Duplex, _head: Buffer): Promise<boolean> {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (
      pathname === "/websockify" ||
      pathname.startsWith("/box-vnc/") ||
      pathname.startsWith("/box-fork-vnc/")
    ) {
      if (!this.config.sandboxEnabled) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return true;
      }
    }
    return false;
  }
}

export interface HttpEdgeServerOptions {
  readonly config: OpenGrokBotConfig;
  readonly auth: PkceAuthController;
  readonly dispatcher: ConnectRpcDispatcher;
  readonly codec?: ConnectCodec;
  readonly boxProxy?: BoxVncGatewayProxyHandler;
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
    "Connect-Protocol-Version, Connect-Content-Encoding, Content-Encoding",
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
    this.boxProxy = options.boxProxy ?? new BoxVncGatewayProxy(options.config);
    this.maxTraceEntries = options.maxTraceEntries ?? 1000;
    this.blobsDir = path.join(options.config.dataDir, "blobs");
    fs.mkdirSync(this.blobsDir, { recursive: true });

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

  private recordTrace(req: IncomingMessage, res: ServerResponse): void {
    const entry: RecordedHttpTraceEntry = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      statusCode: res.statusCode,
      timestampMs: Date.now(),
    };
    if (this.requestTrace.length >= this.maxTraceEntries) {
      this.requestTrace.shift();
    }
    this.requestTrace.push(entry);
  }

  public signBlobPresignedUrl(rawKey: string, method: "PUT" | "GET", ttlMs = 900_000): string {
    const exp = Date.now() + ttlMs;
    const sig = crypto
      .createHmac("sha256", this.config.jwtSecret)
      .update(`blob:${method}:${rawKey}:${exp}`)
      .digest("base64url");
    return `${this.config.publicBaseUrl}/blobs/${encodeURIComponent(rawKey)}?m=${method}&exp=${exp}&sig=${sig}`;
  }

  private verifyBlobPresignedQuery(reqUrl: string, rawKey: string, effectiveMethod: "PUT" | "GET"): boolean {
    const qIndex = reqUrl.indexOf("?");
    if (qIndex === -1) return false;
    const params = new URLSearchParams(reqUrl.slice(qIndex + 1));
    const m = params.get("m");
    const expRaw = params.get("exp");
    const sig = params.get("sig");
    if (m !== effectiveMethod || !expRaw || !sig) return false;
    const exp = Number.parseInt(expRaw, 10);
    if (!Number.isFinite(exp) || exp < Date.now()) return false;
    const expected = crypto
      .createHmac("sha256", this.config.jwtSecret)
      .update(`blob:${effectiveMethod}:${rawKey}:${exp}`)
      .digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private async handleBlobRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";
    if (!pathname.startsWith("/blobs/")) {
      return false;
    }
    const rawKey = decodeURIComponent(pathname.slice("/blobs/".length));
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(rawKey) || rawKey.includes("..")) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "invalid_blob_key" }));
      return true;
    }

    const effectiveMethod: "PUT" | "GET" | undefined =
      req.method === "PUT" ? "PUT" : req.method === "GET" || req.method === "HEAD" ? "GET" : undefined;
    if (!effectiveMethod) {
      return false;
    }

    const hasBearer = this.auth.authenticateRequest(req) !== null;
    const hasPresigned = this.verifyBlobPresignedQuery(rawUrl, rawKey, effectiveMethod);
    if (!hasBearer && !hasPresigned) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_blob_access" }));
      return true;
    }

    const filePath = path.join(this.blobsDir, rawKey);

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
      await fs.promises.writeFile(filePath, Buffer.concat(chunks));
      res.writeHead(200, { ETag: `"${rawKey}"`, "Content-Length": "0" });
      res.end();
      return true;
    }

    try {
      const stat = await fs.promises.stat(filePath);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(stat.size),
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
        version: "0.2.0",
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
    try {
      if (this.boxProxy.handleWebSocketUpgrade && (await this.boxProxy.handleWebSocketUpgrade(req, socket, head))) {
        return;
      }
    } catch {
      // Fall through to socket close
    }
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
  }
}
