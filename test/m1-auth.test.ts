import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { loadOpenGrokBotConfig, type OpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  DEFAULT_OWNER_AUTH_ID,
  DEFAULT_OWNER_EMAIL,
  DEFAULT_OWNER_USER_ID,
  PKCE_CHALLENGE_TTL_MS,
  PkceAuthController,
} from "../src/ogbs/edge/pkce-auth-controller.ts";

function makePkcePair(): { verifier: string; challenge: string; uuid: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();
  return { verifier, challenge, uuid };
}

async function startTestAuthServer(controller: PkceAuthController): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await controller.handleHttpRequest(req, res);
      if (!handled) {
        if (req.url === "/protected-probe") {
          const principal = controller.authenticateRequest(req);
          if (!principal) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(principal));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ handled: false }));
      }
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test("SQLite auth.db WAL pragma, required tables, and 5-minute PKCE challenge TTL expiration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-auth-sqlite-"));
  let fakeNowMs = 1_767_225_600_000;

  const config = loadOpenGrokBotConfig({
    DATA_DIR: tmpDir,
    ADMIN_LOGIN_PASSWORD: "ttl-password",
  });
  const controller = new PkceAuthController(config, { now: () => fakeNowMs });
  const srv = await startTestAuthServer(controller);

  t.after(async () => {
    await srv.close();
    controller.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const dbPath = path.join(tmpDir, "auth.db");
  assert.equal(fs.existsSync(dbPath), true);

  const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const journalRow = inspectDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    assert.equal(journalRow.journal_mode.toLowerCase(), "wal");

    const tables = (
      inspectDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const expectedTable of ["auth_keys", "pkce_challenges", "refresh_tokens", "users"]) {
      assert.ok(tables.includes(expectedTable), `Missing table ${expectedTable}`);
    }
  } finally {
    inspectDb.close();
  }

  // Unknown UUID returns 404
  const unknownPoll = await fetch(`${srv.baseUrl}/auth/poll?uuid=non-existent&verifier=abc`);
  assert.equal(unknownPoll.status, 404);

  // Create and approve a challenge, then advance past 5-minute TTL -> poll must return 404
  const pkce = makePkcePair();
  await fetch(
    `${srv.baseUrl}/loginDeepControl?challenge=${encodeURIComponent(pkce.challenge)}&uuid=${encodeURIComponent(pkce.uuid)}`,
  );
  controller.approveChallenge(pkce.uuid, "ttl-password");

  // Reloading GET /loginDeepControl while unexpired preserves 'approved' status
  const reloadHtml = await (
    await fetch(
      `${srv.baseUrl}/loginDeepControl?challenge=${encodeURIComponent(pkce.challenge)}&uuid=${encodeURIComponent(pkce.uuid)}`,
    )
  ).text();
  assert.match(reloadHtml, /status=approved/);

  fakeNowMs += PKCE_CHALLENGE_TTL_MS + 1;
  assert.equal(controller.listPendingChallenges().length, 0);
  const expiredPoll = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`,
  );
  assert.equal(expiredPoll.status, 404);
});

test("Mode A full PKCE handshake, verification, expiry, 60s concurrent refresh grace window, logout, and persistence", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-auth-mode-a-"));
  let fakeNowMs = 1_767_225_600_000;

  const config: OpenGrokBotConfig = loadOpenGrokBotConfig({
    DATA_DIR: tmpDir,
    PUBLIC_BASE_URL: "http://127.0.0.1:28443",
    ADMIN_LOGIN_PASSWORD: "super-secret-admin-pass",
    JWT_SECRET: "unit-test-fixed-jwt-secret-mode-a",
    OIDC_JWKS_MODE: "false",
  });

  const controller = new PkceAuthController(config, {
    now: () => fakeNowMs,
    accessTokenTtlSeconds: 3600,
  });
  const srv = await startTestAuthServer(controller);

  t.after(async () => {
    await srv.close();
    controller.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Default owner profile alignment
  const owner = controller.getDefaultOwnerProfile();
  assert.equal(owner.userId, DEFAULT_OWNER_USER_ID);
  assert.equal(owner.authId, DEFAULT_OWNER_AUTH_ID);
  assert.equal(owner.email, DEFAULT_OWNER_EMAIL);

  // 2. GET /auth/use-mc-auth-sot -> Mode A disabled
  const sotRes = await fetch(`${srv.baseUrl}/auth/use-mc-auth-sot`);
  assert.equal(sotRes.status, 200);
  assert.deepEqual(await sotRes.json(), { enabled: false });

  // 3. GET /loginDeepControl registers pending PKCE session & renders clean pure-white minimalist HTML login form
  const pkce = makePkcePair();
  const loginPageRes = await fetch(
    `${srv.baseUrl}/loginDeepControl?challenge=${encodeURIComponent(pkce.challenge)}&uuid=${encodeURIComponent(pkce.uuid)}&mode=login&redirectTarget=sand`,
  );
  assert.equal(loginPageRes.status, 200);
  const loginHtml = await loginPageRes.text();
  assert.match(loginHtml, /name="password"/);
  assert.ok(loginHtml.includes(config.publicBaseUrl));
  assert.ok(loginHtml.includes(pkce.uuid));
  assert.ok(!loginHtml.includes("https://fonts.googleapis.com"), "must not reference external static resources");
  assert.match(loginHtml, /color-scheme:\s*light/);
  assert.match(loginHtml, /background:\s*#ffffff/i);
  assert.ok(!/linear-gradient|radial-gradient|conic-gradient/i.test(loginHtml));
  assert.ok(!/box-shadow\s*:(?!\s*none)/i.test(loginHtml));
  assert.ok(!/border-radius\s*:\s*[1-9]/i.test(loginHtml));
  assert.ok(
    !/class="(?:shell|card|meta-grid|pill|brand-icon|dot|alert-dot)"/.test(loginHtml),
    "must not wrap login page in nested bordered boxes or pills",
  );

  const pendingList = controller.listPendingChallenges();
  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0]?.uuid, pkce.uuid);

  // 4. GET /auth/poll while pending -> MUST return HTTP 404 Not Found
  const pendingPollRes = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`,
  );
  assert.equal(pendingPollRes.status, 404);

  // 5. POST /loginDeepControl with wrong password -> HTTP 401 (both HTML and JSON)
  const badPassRes = await fetch(`${srv.baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      uuid: pkce.uuid,
      challenge: pkce.challenge,
      password: "wrong-password",
      action: "approve",
    }).toString(),
  });
  assert.equal(badPassRes.status, 401);
  const badPassHtml = await badPassRes.text();
  assert.match(badPassHtml, /border-left:\s*2px solid #dc2626/i);
  assert.ok(!/alert-dot/.test(badPassHtml));

  const badPassJsonRes = await fetch(`${srv.baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid: pkce.uuid, password: "wrong-password" }),
  });
  assert.equal(badPassJsonRes.status, 401);

  // Still pending after wrong password
  const stillPendingRes = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`,
  );
  assert.equal(stillPendingRes.status, 404);

  // 6. POST /loginDeepControl with valid password -> HTTP 200 approval page
  const approveRes = await fetch(`${srv.baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      uuid: pkce.uuid,
      password: "super-secret-admin-pass",
      action: "approve",
    }).toString(),
  });
  assert.equal(approveRes.status, 200);
  const approveHtml = await approveRes.text();
  assert.match(approveHtml, /Desktop Sign-In Approved — Return to Grok Bot/);
  assert.match(approveHtml, /color-scheme:\s*light/);
  assert.match(approveHtml, /background:\s*#ffffff/i);
  assert.ok(!/linear-gradient|radial-gradient|conic-gradient/i.test(approveHtml));
  assert.ok(!/box-shadow\s*:(?!\s*none)/i.test(approveHtml));
  assert.ok(!/border-radius\s*:\s*[1-9]/i.test(approveHtml));
  assert.ok(!/class="card"/.test(approveHtml));

  // 7. GET /auth/poll with WRONG verifier -> HTTP 403 Forbidden (does NOT burn approved session)
  const wrongVerifierRes = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=wrong-verifier-value`,
  );
  assert.equal(wrongVerifierRes.status, 403);

  // 8. GET /auth/poll with CORRECT verifier -> HTTP 200 OK + Mode A token payload
  const pollOkRes = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`,
  );
  assert.equal(pollOkRes.status, 200);
  const pollPayload = (await pollOkRes.json()) as {
    accessToken: string;
    refreshToken: string;
    authId: string;
  };
  assert.equal(pollPayload.authId, DEFAULT_OWNER_AUTH_ID);
  const modeAParts = pollPayload.accessToken.split(".");
  assert.equal(modeAParts.length, 3);
  const modeAClaims = JSON.parse(Buffer.from(modeAParts[1]!, "base64url").toString("utf8")) as {
    sub: string;
    email: string;
    userId: number;
    iat: number;
    exp: number;
  };
  assert.equal(modeAClaims.sub, DEFAULT_OWNER_AUTH_ID);
  assert.equal(modeAClaims.email, DEFAULT_OWNER_EMAIL);
  assert.equal(modeAClaims.userId, 1);
  assert.equal(modeAClaims.exp - modeAClaims.iat, 3600);
  assert.ok(pollPayload.refreshToken.startsWith("ogbs_rt_"));

  // 9. Second replay of GET /auth/poll with same UUID + verifier -> blocked (HTTP 403)
  const replayPollRes = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`,
  );
  assert.equal(replayPollRes.status, 403);

  // 10. authenticateRequest & verifyAccessToken validation + expiry enforcement
  const probeOk = await fetch(`${srv.baseUrl}/protected-probe`, {
    headers: { Authorization: `Bearer ${pollPayload.accessToken}` },
  });
  assert.equal(probeOk.status, 200);
  assert.deepEqual(await probeOk.json(), {
    userId: 1,
    authId: DEFAULT_OWNER_AUTH_ID,
    email: DEFAULT_OWNER_EMAIL,
    sub: DEFAULT_OWNER_AUTH_ID,
  });

  // Tampered signature must fail
  const tamperedToken = `${pollPayload.accessToken.slice(0, -4)}AAAA`;
  assert.equal(controller.verifyAccessToken(tamperedToken), null);

  // Advance clock past 3600s JWT TTL -> authenticateRequest rejects expired JWT
  const beforeExpiryMs = fakeNowMs;
  fakeNowMs += 3601 * 1000;
  const probeExpired = await fetch(`${srv.baseUrl}/protected-probe`, {
    headers: { Authorization: `Bearer ${pollPayload.accessToken}` },
  });
  assert.equal(probeExpired.status, 401);
  fakeNowMs = beforeExpiryMs + 5_000;

  // 11. Three concurrent POST /oauth/token calls (electron-main + coordinator + local-exec-daemon)
  // within the 60-second rotation grace window MUST idempotently return the exact same new pair
  const [refresh1, refresh2, refresh3] = await Promise.all([
    fetch(`${srv.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: pollPayload.refreshToken }),
    }),
    fetch(`${srv.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ refresh_token: pollPayload.refreshToken }).toString(),
    }),
    fetch(`${srv.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: pollPayload.refreshToken }),
    }),
  ]);

  assert.equal(refresh1.status, 200);
  assert.equal(refresh2.status, 200);
  assert.equal(refresh3.status, 200);

  const r1 = (await refresh1.json()) as Record<string, unknown>;
  const r2 = (await refresh2.json()) as Record<string, unknown>;
  const r3 = (await refresh3.json()) as Record<string, unknown>;

  assert.equal(r1.shouldLogout, false);
  assert.equal(r1.accessToken, r1.access_token);
  assert.equal(r1.refreshToken, r1.refresh_token);
  assert.notEqual(r1.accessToken, pollPayload.accessToken);
  assert.notEqual(r1.refreshToken, pollPayload.refreshToken);

  assert.deepEqual(r2, r1);
  assert.deepEqual(r3, r1);

  // Also test within grace window at +45 seconds
  fakeNowMs += 45_000;
  const withinGraceRes = await fetch(`${srv.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: pollPayload.refreshToken }),
  });
  assert.deepEqual(await withinGraceRes.json(), r1);

  // Past 60-second grace window (+20s => +65s total): old superseded refresh token is rejected
  fakeNowMs += 20_000;
  const expiredGraceRes = await fetch(`${srv.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: pollPayload.refreshToken }),
  });
  assert.equal(expiredGraceRes.status, 200);
  assert.deepEqual(await expiredGraceRes.json(), { shouldLogout: true });

  // Meanwhile, the newly rotated refreshToken is still valid and survives a controller restart
  const reopened = new PkceAuthController(config, { now: () => fakeNowMs });
  try {
    assert.notEqual(reopened.verifyAccessToken(String(r1.accessToken)), null);
  } finally {
    reopened.close();
  }

  // 12. Deny flow & JSON Accept approval flow
  const deniedPkce = makePkcePair();
  await fetch(
    `${srv.baseUrl}/loginDeepControl?challenge=${encodeURIComponent(deniedPkce.challenge)}&uuid=${encodeURIComponent(deniedPkce.uuid)}`,
  );
  const denyRes = await fetch(`${srv.baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid: deniedPkce.uuid, action: "deny" }),
  });
  assert.equal(denyRes.status, 200);
  assert.deepEqual(await denyRes.json(), { ok: true, status: "denied" });

  const deniedPoll = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(deniedPkce.uuid)}&verifier=${encodeURIComponent(deniedPkce.verifier)}`,
  );
  assert.equal(deniedPoll.status, 403);
  assert.deepEqual(await deniedPoll.json(), { error: "access_denied" });

  const jsonApprovePkce = makePkcePair();
  const jsonApproveRes = await fetch(`${srv.baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      uuid: jsonApprovePkce.uuid,
      challenge: jsonApprovePkce.challenge,
      password: "super-secret-admin-pass",
    }),
  });
  assert.equal(jsonApproveRes.status, 200);
  assert.deepEqual(await jsonApproveRes.json(), { ok: true, status: "approved" });

  // 13. POST /auth/logout revokes the refresh token family -> subsequent refresh returns shouldLogout: true
  const logoutRes = await fetch(`${srv.baseUrl}/auth/logout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: r1.refreshToken }),
  });
  assert.equal(logoutRes.status, 200);
  assert.deepEqual(await logoutRes.json(), { ok: true });

  const postLogoutRefresh = await fetch(`${srv.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: r1.refreshToken }),
  });
  assert.equal(postLogoutRefresh.status, 200);
  assert.deepEqual(await postLogoutRefresh.json(), { shouldLogout: true });
});

test("Mode B OIDC/JWKS ES256 verification, /oauth2/token Bearer casing & 60s grace, and expired-Bearer relay refresh", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-auth-mode-b-"));
  let fakeNowMs = 1_767_225_600_000;

  const issuer = "https://bot.internal.example";
  const config: OpenGrokBotConfig = loadOpenGrokBotConfig({
    DATA_DIR: tmpDir,
    PUBLIC_BASE_URL: issuer,
    ADMIN_LOGIN_PASSWORD: "mode-b-password",
    OIDC_JWKS_MODE: "true",
    OIDC_TOKEN_RELAY: "true",
  });

  const controller = new PkceAuthController(config, {
    now: () => fakeNowMs,
    accessTokenTtlSeconds: 3600,
  });
  const srv = await startTestAuthServer(controller);

  t.after(async () => {
    await srv.close();
    controller.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. GET /auth/use-mc-auth-sot in Mode B
  const sotRes = await fetch(`${srv.baseUrl}/auth/use-mc-auth-sot`);
  assert.equal(sotRes.status, 200);
  assert.deepEqual(await sotRes.json(), {
    enabled: true,
    xaiClientId: "opengrokbot",
    xaiIssuer: issuer,
    xaiTokenRelay: true,
  });

  // 2. GET /.well-known/jwks.json & /.well-known/openid-configuration
  const jwksRes = await fetch(`${srv.baseUrl}/.well-known/jwks.json`);
  assert.equal(jwksRes.status, 200);
  const jwks = (await jwksRes.json()) as {
    keys: Array<{ kty: string; crv: string; x: string; y: string; use: string; alg: string; kid: string }>;
  };
  assert.equal(jwks.keys.length, 1);
  const jwk = jwks.keys[0]!;
  assert.equal(jwk.kty, "EC");
  assert.equal(jwk.crv, "P-256");
  assert.equal(jwk.use, "sig");
  assert.equal(jwk.alg, "ES256");
  assert.ok(jwk.kid.startsWith("ogbs-es256-"));

  const oidcCfgRes = await fetch(`${srv.baseUrl}/.well-known/openid-configuration`);
  assert.equal(oidcCfgRes.status, 200);
  const oidcCfg = (await oidcCfgRes.json()) as Record<string, unknown>;
  assert.equal(oidcCfg.issuer, issuer);
  assert.equal(oidcCfg.jwks_uri, `${issuer}/.well-known/jwks.json`);

  // 3. Complete PKCE login via programmatic approveChallenge()
  const pkce = makePkcePair();
  await fetch(
    `${srv.baseUrl}/loginDeepControl?challenge=${encodeURIComponent(pkce.challenge)}&uuid=${encodeURIComponent(pkce.uuid)}`,
  );
  assert.throws(() => controller.approveChallenge(pkce.uuid, "wrong-pass"), /Invalid admin login password/);
  const approval = controller.approveChallenge(pkce.uuid, "mode-b-password");
  assert.equal(approval.status, "approved");

  const pollRes = await fetch(
    `${srv.baseUrl}/auth/poll?uuid=${encodeURIComponent(pkce.uuid)}&verifier=${encodeURIComponent(pkce.verifier)}`,
  );
  assert.equal(pollRes.status, 200);
  const pollBody = (await pollRes.json()) as {
    xaiAccessToken: string;
    xaiRefreshToken: string;
    xaiAccessTokenExpiresAt: number;
    xaiIssuer: string;
  };
  assert.equal(pollBody.xaiIssuer, issuer);
  assert.equal(pollBody.xaiAccessTokenExpiresAt, (Math.floor(fakeNowMs / 1000) + 3600) * 1000);

  // 4. Cryptographically verify xaiAccessToken against /.well-known/jwks.json P-256 JWK via node:crypto
  const jwtParts = pollBody.xaiAccessToken.split(".");
  assert.equal(jwtParts.length, 3);
  const header = JSON.parse(Buffer.from(jwtParts[0]!, "base64url").toString("utf8")) as {
    alg: string;
    kid: string;
  };
  const payload = JSON.parse(Buffer.from(jwtParts[1]!, "base64url").toString("utf8")) as {
    iss: string;
    aud: string;
    sub: string;
    auth_id: string;
    email: string;
    exp: number;
  };
  assert.equal(header.alg, "ES256");
  assert.equal(header.kid, jwk.kid);
  assert.equal(payload.iss, issuer);
  assert.equal(payload.aud, "opengrokbot");
  assert.equal(payload.sub, "1");
  assert.equal(payload.auth_id, DEFAULT_OWNER_AUTH_ID);
  assert.equal(payload.email, DEFAULT_OWNER_EMAIL);

  const importedPubKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const sigVerified = crypto.verify(
    "sha256",
    Buffer.from(`${jwtParts[0]}.${jwtParts[1]}`, "utf8"),
    { key: importedPubKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(jwtParts[2]!, "base64url"),
  );
  assert.equal(sigVerified, true, "ES256 signature must verify against public JWK in IEEE P1363 format");

  assert.deepEqual(controller.verifyAccessToken(pollBody.xaiAccessToken), {
    userId: 1,
    authId: DEFAULT_OWNER_AUTH_ID,
    email: DEFAULT_OWNER_EMAIL,
    sub: "1",
  });

  // 5. Concurrent POST /oauth2/token -> HTTP 200 OK with exact capital-B "Bearer" + 60s grace window
  const makeOauth2Req = () =>
    fetch(`${srv.baseUrl}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: pollBody.xaiRefreshToken,
        client_id: "opengrokbot",
      }).toString(),
      redirect: "manual",
    });

  const [oauth2ResA, oauth2ResB] = await Promise.all([makeOauth2Req(), makeOauth2Req()]);
  assert.equal(oauth2ResA.status, 200);
  assert.equal(oauth2ResB.status, 200);
  const oauth2Body = (await oauth2ResA.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  };
  const oauth2BodyDup = await oauth2ResB.json();
  assert.equal(oauth2Body.token_type, "Bearer");
  assert.equal(oauth2Body.expires_in, 3600);
  assert.notEqual(oauth2Body.access_token, pollBody.xaiAccessToken);
  assert.notEqual(oauth2Body.refresh_token, pollBody.xaiRefreshToken);
  assert.deepEqual(oauth2BodyDup, oauth2Body);

  // 6. Expire oauth2Body.access_token, confirm authenticateRequest rejects it, then send it in
  // Authorization: Bearer <expired_jwt> to POST /auth/xai-browser-session/oauth2/token
  fakeNowMs += 7200 * 1000;
  assert.equal(
    controller.verifyAccessToken(oauth2Body.access_token),
    null,
    "oauth2Body.access_token must be expired before testing relay endpoint",
  );

  const relayRes = await fetch(`${srv.baseUrl}/auth/xai-browser-session/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${oauth2Body.access_token}`,
    },
    body: JSON.stringify({
      form: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: oauth2Body.refresh_token,
        client_id: "opengrokbot",
      }).toString(),
    }),
  });
  assert.equal(relayRes.status, 200);
  const relayBody = (await relayRes.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  };
  assert.equal(relayBody.token_type, "Bearer");
  assert.equal(relayBody.expires_in, 3600);
  assert.notEqual(controller.verifyAccessToken(relayBody.access_token), null);

  // 7. Reopening controller preserves persisted ES256 keypair & kid
  const reopened = new PkceAuthController(config, { now: () => fakeNowMs });
  try {
    assert.deepEqual(reopened.getPublicJwks(), jwks);
    assert.notEqual(reopened.verifyAccessToken(relayBody.access_token), null);
  } finally {
    reopened.close();
  }
});

test("Auto-update neutralization routes return HTTP 204 No Content and leave non-auth routes unhandled", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-auth-updates-"));
  const config = loadOpenGrokBotConfig({ DATA_DIR: tmpDir });
  const controller = new PkceAuthController(config);
  const srv = await startTestAuthServer(controller);

  t.after(async () => {
    await srv.close();
    controller.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const [method, route] of [
    ["GET", "/updates/latest"],
    ["POST", "/api/update"],
    ["GET", "/api/update/check?platform=linux"],
    ["GET", "/update/linux-x64/1.17.0"],
    ["GET", "/update/darwin-arm64/1.17.0/RELEASES"],
    ["POST", "/update/win32-x64/1.17.0"],
  ] as const) {
    const res = await fetch(`${srv.baseUrl}${route}`, { method });
    assert.equal(res.status, 204, `Expected 204 for ${method} ${route}`);
    assert.equal(await res.text(), "");
  }

  // Non-auth ConnectRPC route falls through cleanly (handled === false)
  const rpcFallthrough = await fetch(`${srv.baseUrl}/aiserver.v1.GrokBotService/GetMe`, {
    method: "POST",
  });
  assert.equal(rpcFallthrough.status, 404);
  assert.deepEqual(await rpcFallthrough.json(), { handled: false });
});
