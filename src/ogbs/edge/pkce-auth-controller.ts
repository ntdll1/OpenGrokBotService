import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OpenGrokBotConfig } from "../config.ts";

export const DEFAULT_OWNER_USER_ID = 1;
export const DEFAULT_OWNER_AUTH_ID = "github|user_01LOCALOWNER00000000000000";
export const DEFAULT_OWNER_EMAIL = "owner@local.internal";

export const PKCE_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const REFRESH_ROTATION_GRACE_MS = 60_000;
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const DEFAULT_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type PkceChallengeStatus = "pending" | "approved" | "denied" | "consumed";

export interface PkceChallengeRecord {
  uuid: string;
  challenge: string;
  status: PkceChallengeStatus;
  userId: number | null;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface OwnerProfile {
  userId: number;
  authId: string;
  email: string;
  user_id: number;
  auth_id: string;
}

export interface AuthenticatedPrincipal {
  userId: number;
  authId: string;
  email: string;
  sub: string;
}

export interface PublicEcJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  use: "sig";
  alg: "ES256";
  kid: string;
}

export interface PkceAuthControllerOptions {
  now?: () => number;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlMs?: number;
}

interface AuthKeyRow {
  kid: string;
  alg: string;
  private_key_pem: string;
  public_key_pem: string;
  public_jwk_json: string;
  created_at_ms: number;
}

interface UserRow {
  user_id: number;
  auth_id: string;
  email: string;
  created_at_ms: number;
}

interface ChallengeRow {
  uuid: string;
  challenge: string;
  status: PkceChallengeStatus;
  user_id: number | null;
  created_at_ms: number;
  expires_at_ms: number;
}

interface RefreshTokenRow {
  token_hash: string;
  family_id: string;
  user_id: number;
  mode: "A" | "B";
  created_at_ms: number;
  expires_at_ms: number;
  revoked: number;
  superseded_at_ms: number | null;
  replacement_access_token: string | null;
  replacement_refresh_token: string | null;
  replacement_expires_in: number | null;
}

interface RotatedTokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function pkceS256Challenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function base64UrlEncodeJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function base64UrlDecodeJson(segment: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function timingSafePasswordEqual(provided: string, expected: string): boolean {
  const bufA = Buffer.from(provided, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  const digestA = crypto.createHash("sha256").update(bufA).digest();
  const digestB = crypto.createHash("sha256").update(bufB).digest();
  const digestsMatch = crypto.timingSafeEqual(digestA, digestB);
  return digestsMatch && bufA.byteLength === bufB.byteLength;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isAutoUpdatePath(pathname: string): boolean {
  if (pathname.startsWith("/api/update")) {
    return true;
  }
  if (pathname === "/updates" || pathname.startsWith("/updates/")) {
    return true;
  }
  if (/^\/update\/(darwin|win32|linux)-/.test(pathname)) {
    return true;
  }
  return false;
}

async function readRequestBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBodyParams(rawBody: string, contentType: string | undefined): Record<string, string> {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return {};
  }
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("application/json") || trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Expected JSON object body");
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      } else if (typeof v === "number" || typeof v === "boolean") {
        out[k] = String(v);
      }
    }
    return out;
  }

  const params = new URLSearchParams(trimmed);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Length": Buffer.byteLength(html, "utf8"),
  });
  res.end(html);
}

export class PkceAuthController {
  private readonly config: OpenGrokBotConfig;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshTokenTtlMs: number;

  private readonly es256Kid: string;
  private readonly es256PrivateKey: crypto.KeyObject;
  private readonly es256PublicKey: crypto.KeyObject;
  private readonly es256PublicJwk: PublicEcJwk;
  private closed = false;
  private onInteractiveSessionIssued?: (principal: AuthenticatedPrincipal) => Promise<void> | void;

  public setOnInteractiveSessionIssued(
    handler: ((principal: AuthenticatedPrincipal) => Promise<void> | void) | undefined,
  ): void {
    this.onInteractiveSessionIssued = handler;
  }

  public constructor(config: OpenGrokBotConfig, options: PkceAuthControllerOptions = {}) {
    this.config = config;
    this.now = options.now ?? (() => Date.now());
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    this.refreshTokenTtlMs = options.refreshTokenTtlMs ?? DEFAULT_REFRESH_TOKEN_TTL_MS;

    fs.mkdirSync(this.config.dataDir, { recursive: true });
    const dbPath = path.join(this.config.dataDir, "auth.db");
    this.db = new DatabaseSync(dbPath);

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS auth_keys (
        kid TEXT PRIMARY KEY,
        alg TEXT NOT NULL,
        private_key_pem TEXT NOT NULL,
        public_key_pem TEXT NOT NULL,
        public_jwk_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id INTEGER PRIMARY KEY,
        auth_id TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pkce_challenges (
        uuid TEXT PRIMARY KEY,
        challenge TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
        user_id INTEGER,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('A', 'B')),
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        superseded_at_ms INTEGER,
        replacement_access_token TEXT,
        replacement_refresh_token TEXT,
        replacement_expires_in INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens(family_id);
      CREATE INDEX IF NOT EXISTS idx_pkce_challenges_status ON pkce_challenges(status, expires_at_ms);
    `);

    this.seedDefaultOwner();
    const loadedKey = this.loadOrCreateEs256Key();
    this.es256Kid = loadedKey.kid;
    this.es256PrivateKey = loadedKey.privateKey;
    this.es256PublicKey = loadedKey.publicKey;
    this.es256PublicJwk = loadedKey.publicJwk;
  }

  private seedDefaultOwner(): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO users (user_id, auth_id, email, created_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(DEFAULT_OWNER_USER_ID, DEFAULT_OWNER_AUTH_ID, DEFAULT_OWNER_EMAIL, this.now());
  }

  private loadOrCreateEs256Key(): {
    kid: string;
    privateKey: crypto.KeyObject;
    publicKey: crypto.KeyObject;
    publicJwk: PublicEcJwk;
  } {
    const existing = this.db
      .prepare(
        `SELECT kid, alg, private_key_pem, public_key_pem, public_jwk_json, created_at_ms
         FROM auth_keys
         WHERE alg = 'ES256'
         ORDER BY created_at_ms ASC
         LIMIT 1`,
      )
      .get() as AuthKeyRow | undefined;

    if (existing) {
      return {
        kid: existing.kid,
        privateKey: crypto.createPrivateKey(existing.private_key_pem),
        publicKey: crypto.createPublicKey(existing.public_key_pem),
        publicJwk: JSON.parse(existing.public_jwk_json) as PublicEcJwk,
      };
    }

    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const exportedJwk = publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
    if (!exportedJwk.x || !exportedJwk.y) {
      throw new Error("Failed to export P-256 JWK coordinates");
    }

    const thumbprint = crypto
      .createHash("sha256")
      .update(`EC.P-256.${exportedJwk.x}.${exportedJwk.y}`, "utf8")
      .digest("base64url")
      .slice(0, 16);
    const kid = `ogbs-es256-${thumbprint}`;

    const publicJwk: PublicEcJwk = {
      kty: "EC",
      crv: "P-256",
      x: exportedJwk.x,
      y: exportedJwk.y,
      use: "sig",
      alg: "ES256",
      kid,
    };

    this.db
      .prepare(
        `INSERT INTO auth_keys (kid, alg, private_key_pem, public_key_pem, public_jwk_json, created_at_ms)
         VALUES (?, 'ES256', ?, ?, ?, ?)`,
      )
      .run(kid, privateKeyPem, publicKeyPem, JSON.stringify(publicJwk), this.now());

    return {
      kid,
      privateKey,
      publicKey,
      publicJwk,
    };
  }

  public getDefaultOwnerProfile(): OwnerProfile {
    const row = this.db
      .prepare(`SELECT user_id, auth_id, email, created_at_ms FROM users WHERE user_id = ?`)
      .get(DEFAULT_OWNER_USER_ID) as UserRow | undefined;

    const userId = row?.user_id ?? DEFAULT_OWNER_USER_ID;
    const authId = row?.auth_id ?? DEFAULT_OWNER_AUTH_ID;
    const email = row?.email ?? DEFAULT_OWNER_EMAIL;
    return {
      userId,
      authId,
      email,
      user_id: userId,
      auth_id: authId,
    };
  }

  public getPublicJwks(): { keys: PublicEcJwk[] } {
    return {
      keys: [this.es256PublicJwk],
    };
  }

  public listPendingChallenges(): PkceChallengeRecord[] {
    const nowMs = this.now();
    const rows = this.db
      .prepare(
        `SELECT uuid, challenge, status, user_id, created_at_ms, expires_at_ms
         FROM pkce_challenges
         WHERE status = 'pending' AND expires_at_ms > ?
         ORDER BY created_at_ms ASC`,
      )
      .all(nowMs) as unknown as ChallengeRow[];

    return rows.map((r) => ({
      uuid: r.uuid,
      challenge: r.challenge,
      status: r.status,
      userId: r.user_id,
      createdAtMs: r.created_at_ms,
      expiresAtMs: r.expires_at_ms,
    }));
  }

  public approveChallenge(uuid: string, password: string): { ok: true; uuid: string; status: "approved" } {
    if (!timingSafePasswordEqual(password, this.config.adminLoginPassword)) {
      const err = new Error("Invalid admin login password");
      (err as Error & { statusCode?: number }).statusCode = 401;
      throw err;
    }

    const nowMs = this.now();
    const row = this.db
      .prepare(
        `SELECT uuid, challenge, status, user_id, created_at_ms, expires_at_ms
         FROM pkce_challenges
         WHERE uuid = ?`,
      )
      .get(uuid) as ChallengeRow | undefined;

    if (!row || row.expires_at_ms <= nowMs) {
      const err = new Error(`PKCE challenge not found or expired: ${uuid}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (row.status === "consumed") {
      const err = new Error(`PKCE challenge already consumed: ${uuid}`);
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    this.db
      .prepare(`UPDATE pkce_challenges SET status = 'approved', user_id = ? WHERE uuid = ?`)
      .run(DEFAULT_OWNER_USER_ID, uuid);

    return { ok: true, uuid, status: "approved" };
  }

  public verifyAccessToken(token: string): AuthenticatedPrincipal | null {
    const trimmed = token.trim();
    const parts = trimmed.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return null;
    }

    const header = base64UrlDecodeJson(parts[0]);
    const payload = base64UrlDecodeJson(parts[1]);
    if (!header || !payload) {
      return null;
    }

    const alg = header.alg;
    const signingInput = `${parts[0]}.${parts[1]}`;

    if (alg === "HS256") {
      const expectedSig = crypto
        .createHmac("sha256", this.config.jwtSecret)
        .update(signingInput, "utf8")
        .digest();
      let actualSig: Buffer;
      try {
        actualSig = Buffer.from(parts[2], "base64url");
      } catch {
        return null;
      }
      if (
        actualSig.byteLength !== expectedSig.byteLength ||
        !crypto.timingSafeEqual(actualSig, expectedSig) ||
        parts[2] !== expectedSig.toString("base64url")
      ) {
        return null;
      }
    } else if (alg === "ES256") {
      if (typeof header.kid === "string" && header.kid !== this.es256Kid) {
        return null;
      }
      let actualSig: Buffer;
      try {
        actualSig = Buffer.from(parts[2], "base64url");
      } catch {
        return null;
      }
      if (actualSig.byteLength !== 64) {
        return null;
      }
      const verified = crypto.verify(
        "sha256",
        Buffer.from(signingInput, "utf8"),
        { key: this.es256PublicKey, dsaEncoding: "ieee-p1363" },
        actualSig,
      );
      if (!verified) {
        return null;
      }
      if (typeof payload.iss === "string" && payload.iss !== this.config.publicBaseUrl) {
        return null;
      }
      if (typeof payload.aud === "string" && payload.aud !== "opengrokbot") {
        return null;
      }
    } else {
      return null;
    }

    const exp = payload.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) {
      return null;
    }
    const nowSec = Math.floor(this.now() / 1000);
    if (exp <= nowSec) {
      return null;
    }

    const owner = this.getDefaultOwnerProfile();
    const sub = typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : owner.authId;
    const email = typeof payload.email === "string" && payload.email.length > 0 ? payload.email : owner.email;

    let userId = owner.userId;
    if (typeof payload.userId === "number" && Number.isInteger(payload.userId) && payload.userId > 0) {
      userId = payload.userId;
    } else if (alg === "ES256") {
      const parsedSub = Number.parseInt(sub, 10);
      if (Number.isInteger(parsedSub) && parsedSub > 0) {
        userId = parsedSub;
      }
    }

    const authId =
      typeof payload.auth_id === "string" && payload.auth_id.length > 0
        ? payload.auth_id
        : alg === "HS256"
          ? sub
          : owner.authId;

    return {
      userId,
      authId,
      email,
      sub,
    };
  }

  public authenticateRequest(req: IncomingMessage): AuthenticatedPrincipal | null {
    const rawHeader = req.headers.authorization;
    if (typeof rawHeader !== "string") {
      return null;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(rawHeader.trim());
    if (!match || !match[1]) {
      return null;
    }
    return this.verifyAccessToken(match[1]);
  }

  public async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = parsedUrl.pathname;

    if ((method === "GET" || method === "POST" || method === "HEAD") && isAutoUpdatePath(pathname)) {
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    if (method === "GET" && pathname === "/auth/use-mc-auth-sot") {
      if (this.config.oidcJwksMode) {
        sendJson(res, 200, {
          enabled: true,
          xaiClientId: "opengrokbot",
          xaiIssuer: this.config.publicBaseUrl,
          xaiTokenRelay: this.config.oidcTokenRelay,
        });
      } else {
        sendJson(res, 200, { enabled: false });
      }
      return true;
    }

    if (method === "GET" && pathname === "/.well-known/jwks.json") {
      sendJson(res, 200, this.getPublicJwks());
      return true;
    }

    if (method === "GET" && pathname === "/.well-known/openid-configuration") {
      const base = this.config.publicBaseUrl;
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/loginDeepControl`,
        token_endpoint: `${base}/oauth2/token`,
        jwks_uri: `${base}/.well-known/jwks.json`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
      return true;
    }

    if (pathname === "/loginDeepControl" && (method === "GET" || method === "POST")) {
      if (method === "GET") {
        this.handleGetLoginDeepControl(parsedUrl, res);
      } else {
        await this.handlePostLoginDeepControl(req, parsedUrl, res);
      }
      return true;
    }

    if (method === "GET" && pathname === "/auth/poll") {
      await this.handleGetAuthPoll(parsedUrl, res);
      return true;
    }

    if (method === "POST" && pathname === "/oauth/token") {
      await this.handlePostModeATokenRefresh(req, res);
      return true;
    }

    if (method === "POST" && pathname === "/auth/logout") {
      await this.handlePostLogout(req, res);
      return true;
    }

    if (method === "POST" && pathname === "/oauth2/token") {
      await this.handlePostModeBOAuth2Token(req, res, false);
      return true;
    }

    if (method === "POST" && pathname === "/auth/xai-browser-session/oauth2/token") {
      // Explicitly exempt req.headers.authorization from expired JWT rejection;
      // authenticate strictly via the form-encoded refresh_token inside the JSON payload.
      await this.handlePostModeBOAuth2Token(req, res, true);
      return true;
    }

    return false;
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private recordPendingChallengeIfAbsentOrExpired(uuid: string, challenge: string): ChallengeRow {
    const nowMs = this.now();
    const expiresAtMs = nowMs + PKCE_CHALLENGE_TTL_MS;

    return this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT uuid, challenge, status, user_id, created_at_ms, expires_at_ms
           FROM pkce_challenges
           WHERE uuid = ?`,
        )
        .get(uuid) as ChallengeRow | undefined;

      if (existing && existing.expires_at_ms > nowMs) {
        return existing;
      }

      this.db
        .prepare(
          `INSERT INTO pkce_challenges (uuid, challenge, status, user_id, created_at_ms, expires_at_ms)
           VALUES (?, ?, 'pending', NULL, ?, ?)
           ON CONFLICT(uuid) DO UPDATE SET
             challenge = excluded.challenge,
             status = 'pending',
             user_id = NULL,
             created_at_ms = excluded.created_at_ms,
             expires_at_ms = excluded.expires_at_ms`,
        )
        .run(uuid, challenge, nowMs, expiresAtMs);

      return {
        uuid,
        challenge,
        status: "pending",
        user_id: null,
        created_at_ms: nowMs,
        expires_at_ms: expiresAtMs,
      };
    });
  }

  private handleGetLoginDeepControl(parsedUrl: URL, res: ServerResponse): void {
    const uuid = parsedUrl.searchParams.get("uuid")?.trim() ?? "";
    const challenge = parsedUrl.searchParams.get("challenge")?.trim() ?? "";
    const mode = parsedUrl.searchParams.get("mode")?.trim() || "login";
    const redirectTarget = parsedUrl.searchParams.get("redirectTarget")?.trim() || "sand";

    let currentStatus: PkceChallengeStatus | "preview" = "preview";
    if (uuid && challenge) {
      const row = this.recordPendingChallengeIfAbsentOrExpired(uuid, challenge);
      currentStatus = row.status;
    }

    const html = this.renderLoginPageHtml({
      uuid,
      challenge,
      mode,
      redirectTarget,
      status: currentStatus,
    });
    sendHtml(res, 200, html);
  }

  private async handlePostLoginDeepControl(
    req: IncomingMessage,
    parsedUrl: URL,
    res: ServerResponse,
  ): Promise<void> {
    const wantsJson = (req.headers.accept ?? "").toLowerCase().includes("application/json");

    let params: Record<string, string>;
    try {
      const rawBody = await readRequestBody(req);
      params = parseBodyParams(rawBody, req.headers["content-type"]);
    } catch {
      if (wantsJson) {
        sendJson(res, 400, { ok: false, error: "invalid_request_body" });
      } else {
        sendHtml(
          res,
          400,
          this.renderLoginPageHtml({
            uuid: "",
            challenge: "",
            mode: "login",
            redirectTarget: "sand",
            status: "preview",
            errorMessage: "Malformed login form or JSON payload.",
          }),
        );
      }
      return;
    }

    const uuid = (params.uuid ?? parsedUrl.searchParams.get("uuid") ?? "").trim();
    const challenge = (params.challenge ?? parsedUrl.searchParams.get("challenge") ?? "").trim();
    const mode = (params.mode ?? parsedUrl.searchParams.get("mode") ?? "login").trim() || "login";
    const redirectTarget =
      (params.redirectTarget ?? parsedUrl.searchParams.get("redirectTarget") ?? "sand").trim() || "sand";
    const action = (params.action ?? "approve").trim().toLowerCase();
    const password = params.password ?? "";

    if (!uuid) {
      if (wantsJson) {
        sendJson(res, 400, { ok: false, error: "missing_uuid" });
      } else {
        sendHtml(
          res,
          400,
          this.renderLoginPageHtml({
            uuid: "",
            challenge,
            mode,
            redirectTarget,
            status: "preview",
            errorMessage: "Missing PKCE session UUID. Launch sign-in from the Grok Bot desktop app.",
          }),
        );
      }
      return;
    }

    const nowMs = this.now();
    let row = this.db
      .prepare(
        `SELECT uuid, challenge, status, user_id, created_at_ms, expires_at_ms
         FROM pkce_challenges
         WHERE uuid = ?`,
      )
      .get(uuid) as ChallengeRow | undefined;

    if ((!row || row.expires_at_ms <= nowMs) && challenge) {
      row = this.recordPendingChallengeIfAbsentOrExpired(uuid, challenge);
    }

    if (!row || row.expires_at_ms <= nowMs) {
      if (wantsJson) {
        sendJson(res, 404, { ok: false, error: "challenge_not_found_or_expired" });
      } else {
        sendHtml(
          res,
          404,
          this.renderLoginPageHtml({
            uuid,
            challenge,
            mode,
            redirectTarget,
            status: "preview",
            errorMessage: "PKCE sign-in session expired or not found. Please start sign-in again.",
          }),
        );
      }
      return;
    }

    if (challenge && row.challenge !== challenge) {
      if (wantsJson) {
        sendJson(res, 400, { ok: false, error: "challenge_mismatch" });
      } else {
        sendHtml(
          res,
          400,
          this.renderLoginPageHtml({
            uuid,
            challenge: row.challenge,
            mode,
            redirectTarget,
            status: row.status,
            errorMessage: "PKCE challenge mismatch for active session UUID.",
          }),
        );
      }
      return;
    }

    if (row.status === "consumed") {
      if (wantsJson) {
        sendJson(res, 409, { ok: false, error: "challenge_already_consumed" });
      } else {
        sendHtml(
          res,
          409,
          this.renderLoginPageHtml({
            uuid,
            challenge: row.challenge,
            mode,
            redirectTarget,
            status: "consumed",
            errorMessage: "This PKCE login challenge has already been consumed.",
          }),
        );
      }
      return;
    }

    if (action === "deny") {
      this.db
        .prepare(`UPDATE pkce_challenges SET status = 'denied' WHERE uuid = ? AND status != 'consumed'`)
        .run(uuid);

      if (wantsJson) {
        sendJson(res, 200, { ok: true, status: "denied" });
      } else {
        sendHtml(res, 200, this.renderOutcomePageHtml("denied", uuid));
      }
      return;
    }

    if (!timingSafePasswordEqual(password, this.config.adminLoginPassword)) {
      if (wantsJson) {
        sendJson(res, 401, { ok: false, error: "invalid_password" });
      } else {
        sendHtml(
          res,
          401,
          this.renderLoginPageHtml({
            uuid,
            challenge: row.challenge,
            mode,
            redirectTarget,
            status: row.status,
            errorMessage: "Invalid administrator password. Verify ADMIN_LOGIN_PASSWORD and retry.",
          }),
        );
      }
      return;
    }

    this.db
      .prepare(`UPDATE pkce_challenges SET status = 'approved', user_id = ? WHERE uuid = ?`)
      .run(DEFAULT_OWNER_USER_ID, uuid);

    if (wantsJson) {
      sendJson(res, 200, { ok: true, status: "approved" });
    } else {
      sendHtml(res, 200, this.renderOutcomePageHtml("approved", uuid));
    }
  }

  private async handleGetAuthPoll(parsedUrl: URL, res: ServerResponse): Promise<void> {
    const uuid = parsedUrl.searchParams.get("uuid")?.trim() ?? "";
    const verifier = parsedUrl.searchParams.get("verifier")?.trim() ?? "";

    if (!uuid) {
      sendJson(res, 404, { error: "pending" });
      return;
    }

    const nowMs = this.now();
    const outcome = this.runInTransaction(
      (): { status: number; body: unknown; issuedPrincipal?: AuthenticatedPrincipal } => {
      const row = this.db
        .prepare(
          `SELECT uuid, challenge, status, user_id, created_at_ms, expires_at_ms
           FROM pkce_challenges
           WHERE uuid = ?`,
        )
        .get(uuid) as ChallengeRow | undefined;

      if (!row || row.expires_at_ms <= nowMs || row.status === "pending") {
        return { status: 404, body: { error: "pending" } };
      }

      if (row.status === "denied") {
        return { status: 403, body: { error: "access_denied" } };
      }

      if (row.status === "consumed") {
        return { status: 403, body: { error: "challenge_already_consumed" } };
      }

      if (!verifier) {
        return { status: 403, body: { error: "invalid_verifier" } };
      }

      const computedChallenge = pkceS256Challenge(verifier);
      const expectedBuf = Buffer.from(row.challenge, "utf8");
      const computedBuf = Buffer.from(computedChallenge, "utf8");
      if (
        expectedBuf.byteLength !== computedBuf.byteLength ||
        !crypto.timingSafeEqual(expectedBuf, computedBuf)
      ) {
        return { status: 403, body: { error: "invalid_verifier" } };
      }

      const consumeRes = this.db
        .prepare(
          `UPDATE pkce_challenges
           SET status = 'consumed'
           WHERE uuid = ? AND status = 'approved' AND expires_at_ms > ?`,
        )
        .run(uuid, nowMs);

      if (consumeRes.changes !== 1) {
        return { status: 403, body: { error: "challenge_already_consumed" } };
      }

      const owner = this.getDefaultOwnerProfile();
      const userId = row.user_id ?? owner.userId;
      const userRow = this.db
        .prepare(`SELECT user_id, auth_id, email FROM users WHERE user_id = ?`)
        .get(userId) as { user_id: number; auth_id: string; email: string } | undefined;
      const issuedPrincipal: AuthenticatedPrincipal = {
        userId,
        authId: userRow?.auth_id ?? owner.authId,
        email: userRow?.email ?? owner.email,
        sub: userRow?.auth_id ?? owner.authId,
      };
      const familyId = crypto.randomUUID();
      const mode: "A" | "B" = this.config.oidcJwksMode ? "B" : "A";
      const minted = this.issueInitialSessionTokens(userId, familyId, mode);

      if (mode === "B") {
        return {
          status: 200,
          issuedPrincipal,
          body: {
            xaiAccessToken: minted.accessToken,
            xaiRefreshToken: minted.refreshToken,
            xaiAccessTokenExpiresAt: minted.expSeconds * 1000,
            xaiIssuer: this.config.publicBaseUrl,
          },
        };
      }

      return {
        status: 200,
        issuedPrincipal,
        body: {
          accessToken: minted.accessToken,
          refreshToken: minted.refreshToken,
          authId: issuedPrincipal.authId,
        },
      };
    });

    if (outcome.status === 200 && outcome.issuedPrincipal && this.onInteractiveSessionIssued) {
      try {
        await this.onInteractiveSessionIssued(outcome.issuedPrincipal);
      } catch (err) {
        console.error("[OpenGrokBotService] Interactive session bootstrap hook failed:", err);
      }
    }

    sendJson(res, outcome.status, outcome.body);
  }

  private async handlePostModeATokenRefresh(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: Record<string, string>;
    try {
      const rawBody = await readRequestBody(req);
      params = parseBodyParams(rawBody, req.headers["content-type"]);
    } catch {
      sendJson(res, 200, { shouldLogout: true });
      return;
    }

    const rawRefreshToken = (params.refresh_token ?? params.refreshToken ?? "").trim();
    if (!rawRefreshToken) {
      sendJson(res, 200, { shouldLogout: true });
      return;
    }

    const rotated = this.rotateRefreshTokenWithGrace(rawRefreshToken, "A");
    if (!rotated) {
      sendJson(res, 200, { shouldLogout: true });
      return;
    }

    sendJson(res, 200, {
      access_token: rotated.accessToken,
      refresh_token: rotated.refreshToken,
      accessToken: rotated.accessToken,
      refreshToken: rotated.refreshToken,
      shouldLogout: false,
    });
  }

  private async handlePostLogout(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: Record<string, string> = {};
    try {
      const rawBody = await readRequestBody(req);
      if (rawBody.trim().length > 0) {
        params = parseBodyParams(rawBody, req.headers["content-type"]);
      }
    } catch {
      // Ignore malformed body on logout and check Authorization header fallback
    }

    const rawRefreshToken = (params.refresh_token ?? params.refreshToken ?? "").trim();
    if (rawRefreshToken) {
      const tokenHash = sha256Hex(rawRefreshToken);
      const row = this.db
        .prepare(`SELECT family_id FROM refresh_tokens WHERE token_hash = ?`)
        .get(tokenHash) as { family_id: string } | undefined;

      if (row) {
        this.db.prepare(`UPDATE refresh_tokens SET revoked = 1 WHERE family_id = ?`).run(row.family_id);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    const familyOrUser = this.verifyBearerSignatureIgnoringExpiry(req.headers.authorization);
    if (familyOrUser) {
      if (familyOrUser.familyId) {
        this.db
          .prepare(`UPDATE refresh_tokens SET revoked = 1 WHERE family_id = ?`)
          .run(familyOrUser.familyId);
      } else {
        this.db
          .prepare(`UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?`)
          .run(familyOrUser.userId);
      }
    }

    sendJson(res, 200, { ok: true });
  }

  private async handlePostModeBOAuth2Token(
    req: IncomingMessage,
    res: ServerResponse,
    isRelayEndpoint: boolean,
  ): Promise<void> {
    let params: Record<string, string>;
    try {
      const rawBody = await readRequestBody(req);
      if (isRelayEndpoint) {
        const outer = parseBodyParams(rawBody, req.headers["content-type"] ?? "application/json");
        if (typeof outer.form === "string" && outer.form.trim().length > 0) {
          params = parseBodyParams(outer.form, "application/x-www-form-urlencoded");
        } else {
          params = outer;
        }
      } else {
        params = parseBodyParams(rawBody, req.headers["content-type"]);
      }
    } catch {
      sendJson(res, 400, {
        error: "invalid_request",
        error_description: "Malformed OAuth2 token request body",
      });
      return;
    }

    const grantType = (params.grant_type ?? "refresh_token").trim();
    if (grantType !== "refresh_token") {
      sendJson(res, 400, {
        error: "unsupported_grant_type",
        error_description: "Only grant_type=refresh_token is supported",
      });
      return;
    }

    const rawRefreshToken = (params.refresh_token ?? params.refreshToken ?? "").trim();
    if (!rawRefreshToken) {
      sendJson(res, 400, {
        error: "invalid_request",
        error_description: "Missing refresh_token",
      });
      return;
    }

    const rotated = this.rotateRefreshTokenWithGrace(rawRefreshToken, "B");
    if (!rotated) {
      sendJson(res, 400, {
        error: "invalid_grant",
        error_description: "Refresh token is invalid, expired, or revoked",
      });
      return;
    }

    sendJson(res, 200, {
      access_token: rotated.accessToken,
      refresh_token: rotated.refreshToken,
      token_type: "Bearer",
      expires_in: rotated.expiresIn,
    });
  }

  private issueInitialSessionTokens(
    userId: number,
    familyId: string,
    mode: "A" | "B",
  ): { accessToken: string; refreshToken: string; expSeconds: number; expiresIn: number } {
    const nowMs = this.now();
    const mintedJwt = this.mintAccessToken(userId, familyId, mode, nowMs);
    const refreshToken = `ogbs_rt_${crypto.randomBytes(32).toString("base64url")}`;
    const tokenHash = sha256Hex(refreshToken);

    this.db
      .prepare(
        `INSERT INTO refresh_tokens (
           token_hash, family_id, user_id, mode, created_at_ms, expires_at_ms, revoked,
           superseded_at_ms, replacement_access_token, replacement_refresh_token, replacement_expires_in
         ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL)`,
      )
      .run(tokenHash, familyId, userId, mode, nowMs, nowMs + this.refreshTokenTtlMs);

    return {
      accessToken: mintedJwt.token,
      refreshToken,
      expSeconds: mintedJwt.expSeconds,
      expiresIn: mintedJwt.expiresIn,
    };
  }

  private rotateRefreshTokenWithGrace(rawRefreshToken: string, targetMode: "A" | "B"): RotatedTokenPair | null {
    const tokenHash = sha256Hex(rawRefreshToken);
    const nowMs = this.now();

    return this.runInTransaction((): RotatedTokenPair | null => {
      const row = this.db
        .prepare(
          `SELECT token_hash, family_id, user_id, mode, created_at_ms, expires_at_ms, revoked,
                  superseded_at_ms, replacement_access_token, replacement_refresh_token, replacement_expires_in
           FROM refresh_tokens
           WHERE token_hash = ?`,
        )
        .get(tokenHash) as RefreshTokenRow | undefined;

      if (!row || row.revoked !== 0 || row.expires_at_ms <= nowMs || row.mode !== targetMode) {
        return null;
      }

      if (row.superseded_at_ms !== null) {
        const elapsedMs = nowMs - row.superseded_at_ms;
        if (
          elapsedMs >= 0 &&
          elapsedMs <= REFRESH_ROTATION_GRACE_MS &&
          row.replacement_access_token &&
          row.replacement_refresh_token
        ) {
          return {
            accessToken: row.replacement_access_token,
            refreshToken: row.replacement_refresh_token,
            expiresIn: row.replacement_expires_in ?? this.accessTokenTtlSeconds,
          };
        }
        return null;
      }

      const mintedJwt = this.mintAccessToken(row.user_id, row.family_id, targetMode, nowMs);
      const nextRefreshToken = `ogbs_rt_${crypto.randomBytes(32).toString("base64url")}`;
      const nextHash = sha256Hex(nextRefreshToken);

      this.db
        .prepare(
          `INSERT INTO refresh_tokens (
             token_hash, family_id, user_id, mode, created_at_ms, expires_at_ms, revoked,
             superseded_at_ms, replacement_access_token, replacement_refresh_token, replacement_expires_in
           ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL)`,
        )
        .run(nextHash, row.family_id, row.user_id, targetMode, nowMs, nowMs + this.refreshTokenTtlMs);

      this.db
        .prepare(
          `UPDATE refresh_tokens
           SET superseded_at_ms = ?,
               replacement_access_token = ?,
               replacement_refresh_token = ?,
               replacement_expires_in = ?
           WHERE token_hash = ?`,
        )
        .run(nowMs, mintedJwt.token, nextRefreshToken, mintedJwt.expiresIn, tokenHash);

      return {
        accessToken: mintedJwt.token,
        refreshToken: nextRefreshToken,
        expiresIn: mintedJwt.expiresIn,
      };
    });
  }

  private mintAccessToken(
    userId: number,
    familyId: string,
    mode: "A" | "B",
    nowMs: number,
  ): { token: string; expSeconds: number; expiresIn: number } {
    const owner = this.getDefaultOwnerProfile();
    const iat = Math.floor(nowMs / 1000);
    const expiresIn = this.accessTokenTtlSeconds;
    const exp = iat + expiresIn;
    const jti = crypto.randomUUID();

    if (mode === "B") {
      const header = {
        alg: "ES256",
        typ: "JWT",
        kid: this.es256Kid,
      };
      const payload = {
        iss: this.config.publicBaseUrl,
        aud: "opengrokbot",
        sub: String(userId),
        auth_id: owner.authId,
        email: owner.email,
        iat,
        exp,
        jti,
        fid: familyId,
      };
      const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
      const sig = crypto
        .sign("sha256", Buffer.from(signingInput, "utf8"), {
          key: this.es256PrivateKey,
          dsaEncoding: "ieee-p1363",
        })
        .toString("base64url");
      return {
        token: `${signingInput}.${sig}`,
        expSeconds: exp,
        expiresIn,
      };
    }

    const header = {
      alg: "HS256",
      typ: "JWT",
    };
    const payload = {
      sub: owner.authId,
      email: owner.email,
      userId,
      iat,
      exp,
      jti,
      fid: familyId,
    };
    const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
    const sig = crypto
      .createHmac("sha256", this.config.jwtSecret)
      .update(signingInput, "utf8")
      .digest("base64url");
    return {
      token: `${signingInput}.${sig}`,
      expSeconds: exp,
      expiresIn,
    };
  }

  private verifyBearerSignatureIgnoringExpiry(
    rawHeader: string | undefined,
  ): { userId: number; familyId?: string } | null {
    if (typeof rawHeader !== "string") {
      return null;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(rawHeader.trim());
    if (!match || !match[1]) {
      return null;
    }
    const parts = match[1].split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return null;
    }
    const header = base64UrlDecodeJson(parts[0]);
    const payload = base64UrlDecodeJson(parts[1]);
    if (!header || !payload) {
      return null;
    }

    const signingInput = `${parts[0]}.${parts[1]}`;
    if (header.alg === "HS256") {
      const expected = crypto.createHmac("sha256", this.config.jwtSecret).update(signingInput, "utf8").digest();
      let actual: Buffer;
      try {
        actual = Buffer.from(parts[2], "base64url");
      } catch {
        return null;
      }
      if (
        actual.byteLength !== expected.byteLength ||
        !crypto.timingSafeEqual(actual, expected) ||
        parts[2] !== expected.toString("base64url")
      ) {
        return null;
      }
    } else if (header.alg === "ES256") {
      if (typeof header.kid === "string" && header.kid !== this.es256Kid) {
        return null;
      }
      let actual: Buffer;
      try {
        actual = Buffer.from(parts[2], "base64url");
      } catch {
        return null;
      }
      if (
        actual.byteLength !== 64 ||
        !crypto.verify(
          "sha256",
          Buffer.from(signingInput, "utf8"),
          { key: this.es256PublicKey, dsaEncoding: "ieee-p1363" },
          actual,
        )
      ) {
        return null;
      }
    } else {
      return null;
    }

    const familyId = typeof payload.fid === "string" && payload.fid.length > 0 ? payload.fid : undefined;
    const userId =
      typeof payload.userId === "number" && Number.isInteger(payload.userId)
        ? payload.userId
        : DEFAULT_OWNER_USER_ID;
    return { userId, familyId };
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if SQLite already rolled back
      }
      throw err;
    }
  }

  private renderLoginPageHtml(opts: {
    uuid: string;
    challenge: string;
    mode: string;
    redirectTarget: string;
    status: PkceChallengeStatus | "preview";
    errorMessage?: string;
  }): string {
    const modeBadge = this.config.oidcJwksMode
      ? "Mode B · OIDC ES256 JWKS"
      : "Mode A · Isolated Bearer Session";
    const safeBaseUrl = escapeHtml(this.config.publicBaseUrl);
    const safeUuid = escapeHtml(opts.uuid || "unassigned-preview-session");
    const safeChallenge = escapeHtml(opts.challenge || "S256 challenge required from desktop client");
    const safeMode = escapeHtml(opts.mode);
    const safeRedirectTarget = escapeHtml(opts.redirectTarget);
    const safeOwner = escapeHtml(DEFAULT_OWNER_EMAIL);
    const safeAuthId = escapeHtml(DEFAULT_OWNER_AUTH_ID);

    const errorBanner = opts.errorMessage
      ? `<div class="error-notice" role="alert">${escapeHtml(opts.errorMessage)}</div>`
      : "";

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenGrokBotService · Desktop Client Sign-In</title>
  <style>
    :root {
      color-scheme: light;
    }
    * {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #111111;
    }
    body {
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 48px 24px;
    }
    .container {
      width: 100%;
      max-width: 440px;
    }
    .header {
      padding-bottom: 20px;
      margin-bottom: 24px;
      border-bottom: 1px solid #e5e5e5;
    }
    .wordmark {
      margin: 0 0 10px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #737373;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 24px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.25;
      color: #111111;
    }
    .lead {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: #525252;
    }
    .error-notice {
      margin: 0 0 20px;
      padding: 2px 0 2px 12px;
      border-left: 2px solid #dc2626;
      border-radius: 0;
      font-size: 13.5px;
      line-height: 1.45;
      color: #b91c1c;
    }
    .field-label {
      display: block;
      margin: 0 0 8px;
      font-size: 13px;
      font-weight: 500;
      color: #111111;
    }
    .password-input {
      display: block;
      width: 100%;
      height: 42px;
      padding: 0 12px;
      font-family: inherit;
      font-size: 14px;
      color: #111111;
      background: #ffffff;
      border: 1px solid #d4d4d4;
      border-radius: 0;
      appearance: none;
      -webkit-appearance: none;
      outline: none;
      transition: border-color 0.12s ease;
    }
    .password-input::placeholder {
      color: #737373;
    }
    .password-input:focus {
      border-color: #111111;
    }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 16px;
    }
    button {
      height: 40px;
      padding: 0 18px;
      font-family: inherit;
      font-size: 13.5px;
      font-weight: 500;
      border-radius: 0;
      appearance: none;
      -webkit-appearance: none;
      cursor: pointer;
      transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .btn-approve {
      flex: 1;
      background: #111111;
      color: #ffffff;
      border: 1px solid #111111;
    }
    .btn-approve:hover {
      background: #262626;
      border-color: #262626;
    }
    .btn-deny {
      background: transparent;
      color: #525252;
      border: 1px solid #d4d4d4;
    }
    .btn-deny:hover {
      border-color: #111111;
      color: #111111;
    }
    .session-summary {
      margin-top: 28px;
      padding-top: 18px;
      border-top: 1px solid #e5e5e5;
      display: grid;
      grid-template-columns: 88px 1fr;
      gap: 6px 12px;
      font-size: 12px;
      line-height: 1.5;
    }
    .meta-label {
      color: #737373;
    }
    .meta-value {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      color: #525252;
      overflow-wrap: anywhere;
    }
  </style>
</head>
<body>
  <main class="container">
    <header class="header">
      <p class="wordmark">OpenGrokBotService</p>
      <h1>Desktop Client Sign-In</h1>
      <p class="lead">Enter the administrator password to authorize this local Grok Bot desktop session.</p>
    </header>

    ${errorBanner}

    <form method="POST" action="/loginDeepControl">
      <input type="hidden" name="uuid" value="${escapeHtml(opts.uuid)}" />
      <input type="hidden" name="challenge" value="${escapeHtml(opts.challenge)}" />
      <input type="hidden" name="mode" value="${safeMode}" />
      <input type="hidden" name="redirectTarget" value="${safeRedirectTarget}" />

      <label class="field-label" for="password">Administrator Password</label>
      <input
        class="password-input"
        id="password"
        name="password"
        type="password"
        autocomplete="current-password"
        placeholder="Enter ADMIN_LOGIN_PASSWORD"
        autofocus
      />

      <div class="actions">
        <button type="submit" name="action" value="approve" class="btn-approve">
          Approve Sign-In
        </button>
        <button type="submit" name="action" value="deny" formnovalidate class="btn-deny">
          Deny
        </button>
      </div>
    </form>

    <section class="session-summary" aria-label="PKCE Session Summary">
      <div class="meta-label">Instance</div>
      <div class="meta-value">${safeBaseUrl}</div>
      <div class="meta-label">Account</div>
      <div class="meta-value">${safeOwner} (${safeAuthId})</div>
      <div class="meta-label">Session</div>
      <div class="meta-value">${safeUuid}</div>
      <div class="meta-label">State</div>
      <div class="meta-value">${safeRedirectTarget} · mode=${safeMode} · status=${escapeHtml(opts.status)}</div>
      <div class="meta-label">Protocol</div>
      <div class="meta-value">${escapeHtml(modeBadge)}</div>
      <div class="meta-label">Challenge</div>
      <div class="meta-value">${safeChallenge}</div>
    </section>
  </main>
</body>
</html>`;
  }

  private renderOutcomePageHtml(outcome: "approved" | "denied", uuid: string): string {
    const isApproved = outcome === "approved";
    const heading = isApproved
      ? "Desktop Sign-In Approved — Return to Grok Bot"
      : "Desktop Sign-In Request Denied";
    const detail = isApproved
      ? "Your Grok Bot desktop client will automatically complete the PKCE poll handshake within a few seconds. You may safely close this browser window."
      : "The PKCE sign-in session has been marked as denied. The desktop client will abort polling with HTTP 403.";

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(heading)}</title>
  <style>
    :root {
      color-scheme: light;
    }
    * {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #111111;
    }
    body {
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 48px 24px;
    }
    .container {
      width: 100%;
      max-width: 440px;
    }
    .wordmark {
      margin: 0 0 10px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #737373;
    }
    h1 {
      font-size: 22px;
      font-weight: 600;
      letter-spacing: -0.015em;
      line-height: 1.3;
      color: #111111;
      margin: 0 0 12px;
    }
    p {
      color: #525252;
      font-size: 14px;
      line-height: 1.55;
      margin: 0;
    }
    .meta {
      margin-top: 24px;
      padding-top: 16px;
      border-top: 1px solid #e5e5e5;
      border-radius: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      color: #737373;
      overflow-wrap: anywhere;
    }
  </style>
</head>
<body>
  <main class="container">
    <p class="wordmark">OpenGrokBotService</p>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(detail)}</p>
    <div class="meta">Instance: ${escapeHtml(this.config.publicBaseUrl)} · Session UUID: ${escapeHtml(uuid)}</div>
  </main>
</body>
</html>`;
  }
}
