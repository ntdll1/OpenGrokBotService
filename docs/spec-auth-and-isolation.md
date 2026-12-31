# Client Isolation and Authentication Specification

This document specifies the exact network isolation and interactive sign-in wire contracts verified from the official Grok Bot `1.17.0` desktop bundles (`main-core.cjs`, `node-agent-coordinator/main.cjs`, `account-cold.cjs`, and `xai-identity-auth.cjs`).

---

## 1. Isolated Deployment Mode (`SAND_ISOLATED_DEPLOYMENT=1`)

### 1.1 Required Environment Variables
When launching an unmodified desktop client against `OpenGrokBotService`, set:

```bash
SAND_ISOLATED_DEPLOYMENT=1
SAND_DEV_AUTH_FLOW=0
SAND_BACKEND_URL=http://127.0.0.1:8443          # or https://bot.internal.example
SAND_CURSOR_WEBSITE_URL=http://127.0.0.1:8443   # or https://bot.internal.example
SAND_DISABLE_TELEMETRY=1
SAND_DISABLE_ANALYTICS=1
```

> **Why `SAND_DEV_AUTH_FLOW=0` is Mandatory:** In `main-core.cjs` (`Xn()` / `im()` / `hF()`), whenever `SAND_BACKEND_URL` points to `localhost`, `127.0.0.1`, or `::1`, `backend.devAuthFlow` defaults to `true`. When `devAuthFlow` is `true`, `shouldRefreshAccessToken` ignores JWT `exp` and returns `true` on **every single ConnectRPC call**, triggering a `POST /oauth/token` storm and repeated OS Keychain writes across `electron-main`, `node-agent-coordinator`, and `local-exec-daemon`. Setting `SAND_DEV_AUTH_FLOW=0` disables this debug override so normal JWT expiry caching applies.

### 1.2 Verified Client Fetch Guard Behavior
In both `electron-main` (`main-core.cjs`) and `node-agent-coordinator`:
1. Both `http:` and `https:` URLs (including `localhost` and private IPv4/IPv6 literals) are accepted by `SAND_BACKEND_URL` and `SAND_CURSOR_WEBSITE_URL`.
2. Because `SAND_BACKEND_URL` differs from `https://api2.cursor.sh`, `CURSOR_ORIGIN_BACKEND_URL` automatically defaults to `SAND_BACKEND_URL`.
3. `isolatedDeploymentFetchGuard` (Node `fetch`) and Electron `webRequest.onBeforeRequest` enforce a **12-vendor-domain blocklist** (`cursor.sh`, `cursor.com`, `cursorapi.com`, `cursor-cdn.com`, `x.ai`, `grok.com`, `statsig.com`, `statsigapi.net`, `featureassets.org`, `prodregistryv2.org`, `sentry.io`, `braze.com`), rejecting all HTTP/HTTPS/WS/WSS traffic to those domains unless the origin matches the configured isolated deployment URLs. Note that this is a vendor blocklist rather than a global offline allowlist: third-party public URLs pasted in chat can still be fetched by `attachments-and-link-preview.cjs` unless blocked by a host firewall/proxy, and `OpenGrokBotService` always issues same-origin `PUBLIC_BASE_URL` URLs for attachment uploads/reads.
4. Website path rewriting (`LU` in `main-core.cjs`) automatically rewrites deep-control paths such as `/loginDeepControl`, `/agents`, `/automations`, and `/bot` onto `SAND_CURSOR_WEBSITE_URL`.

---

## 2. Interactive Browser Sign-In Flow (`/loginDeepControl` + `/auth/poll`)

When `SAND_ISOLATED_DEPLOYMENT=1` is active, `1.17.0` constructs its login manager via `createXaiIdentityLoginManager` (`account-cold.cjs`), which uses a PKCE polling handshake rather than requiring custom OS URL-scheme callbacks.

### 2.1 Step-by-Step Handshake

1. **Client Generates PKCE Parameters:**
   - `verifier`: 32 random bytes encoded as `base64url`.
   - `challenge`: `base64url(SHA256(verifier))`.
   - `uuid`: random UUIDv4 session identifier.
2. **Client Opens System Browser:**
   ```text
   GET ${SAND_CURSOR_WEBSITE_URL}/loginDeepControl
     ?challenge=<challenge>
     &uuid=<uuid>
     &mode=login
     &redirectTarget=sand
     &supportsSelectedTeamLogin=true
   ```
   `OpenGrokBotService` renders a self-hosted HTML sign-in page verifying `ADMIN_LOGIN_PASSWORD` (or completing upstream SSO) and records the approved `{ uuid, challenge, userId }` in memory (TTL: 5 minutes).
3. **Client Polls for Completion:**
   ```text
   GET ${SAND_BACKEND_URL}/auth/poll?uuid=<uuid>&verifier=<verifier>
   ```
   - **While pending:** `OpenGrokBotService` returns **`HTTP 404 Not Found`** (interpreted by `pollLoginResult` as `kind: "pending"`, retrying with 1.2x backoff up to 150 attempts).
   - **On denial:** Return `HTTP 403` with `{"error": "..."}`.
   - **On approval:** `OpenGrokBotService` verifies `base64url(SHA256(verifier)) === challenge`, consumes the one-time login record, and returns **`HTTP 200 OK`**.

---

## 3. Token Modes Accepted by the Client

In `account-cold.cjs`, `createXaiIdentityLoginManager` validates the `/auth/poll` JSON response with `la(body) = ca(body) ?? da(body)`, supporting two distinct session modes:

### Mode A — Standard Session Token Pair (Default; Works on HTTP, LAN IPs, and HTTPS)

`xai-identity-auth.cjs` enforces a strict URL parser (`X(url)`) on `xaiIssuer` that rejects `http:` and raw IP literals (`net.isIP(host) !== 0`). Therefore, **Mode A is the default mode in `OpenGrokBotService`** because it works identically on `http://127.0.0.1`, private LAN IPs (`http://10.0.0.x`), and `https://` domains:

1. **`GET /auth/use-mc-auth-sot`** -> Returns `HTTP 200`:
   ```json
   { "enabled": false }
   ```
   This keeps `SandXaiIdentityAuthService` disabled and uses standard bearer token storage in Electron `safeStorage` (OS Keychain / DPAPI / Secret Service).
2. **`GET /auth/poll` Approval Payload (`da`)**:
   ```json
   {
     "accessToken": "<jwt>",
     "refreshToken": "<opaque_refresh_token>",
     "authId": "github|user_01LOCALOWNER00000000000000"
   }
   ```
   Required JWT payload structure (`Zee()` in `main-core.cjs` parses base64url claims without pinned vendor public keys):
   ```json
   {
     "sub": "github|user_01LOCALOWNER00000000000000",
     "email": "owner@local.internal",
     "iat": 1767139200,
     "exp": 1769731200
   }
   ```
   `OpenGrokBotService` signs this JWT with its own persisted HS256/ES256 server key and verifies the signature on every incoming ConnectRPC `Authorization: Bearer <accessToken>` header.
3. **Token Refresh (`POST /oauth/token`)**:
   With `SAND_DEV_AUTH_FLOW=0`, the client refreshes when `exp * 1000 - Date.now() < 300_000`. To handle concurrent refresh calls from `electron-main` and utility child processes without race logouts, `OpenGrokBotService` retains a **60-second rotation grace window** on the immediately superseded `refresh_token` (returning the newly minted token pair idempotently within that window) and responds with:
   ```json
   {
     "access_token": "<new_jwt>",
     "refresh_token": "<new_refresh_token>",
     "accessToken": "<new_jwt>",
     "refreshToken": "<new_refresh_token>",
     "shouldLogout": false
   }
   ```
4. **Account Identity Alignment (`GetMe` & `GetTeams`)**:
   `DashboardService/GetMe` returns `user_id >= 1`, `auth_id` equal to the JWT `sub`, and `email` equal to the JWT `email`; `DashboardService/GetTeams` returns `{ "teams": [] }`.
5. **Logout (`POST /auth/logout`)**:
   Revokes the active refresh token family and returns `HTTP 200 OK`.

### Mode B — Optional OIDC / JWKS Mode (HTTPS FQDNs Only)

When `PUBLIC_BASE_URL` is an `https://` FQDN (non-IP hostname with ≥3 labels not matching any of the 12 built-in vendor domains) and `OIDC_JWKS_MODE=true`:

1. `GET /auth/use-mc-auth-sot` returns `{"enabled": true, "xaiClientId": "opengrokbot", "xaiIssuer": "<PUBLIC_BASE_URL>", "xaiTokenRelay": false}` (or `"xaiTokenRelay": true`).
2. `GET /.well-known/jwks.json` serves the server's ES256 (`P-256`) public key (`use: "sig"`, `alg: "ES256"`, `kid`).
3. `GET /auth/poll` returns `{ xaiAccessToken, xaiRefreshToken, xaiAccessTokenExpiresAt, xaiIssuer }` where the JWT carries `iss: PUBLIC_BASE_URL`, `aud: "opengrokbot"`, `sub: "<userId>"`, and `exp`.
4. **Refresh Endpoint Behavior (`xai-identity-auth.cjs` `Kn()` / `Ir()`):**
   - When `xaiTokenRelay: false` (recommended for Mode B), refresh requests use standard `application/x-www-form-urlencoded` at `POST /oauth2/token` (`grant_type=refresh_token&refresh_token=...&client_id=opengrokbot`). Verified against `xai-identity-auth.cjs` (`Nt()`), the response MUST be `HTTP 200 OK` (no `3xx` redirects) and MUST include `"token_type": "Bearer"`:
     ```json
     {
       "access_token": "<new_jwt>",
       "refresh_token": "<new_refresh_token>",
       "token_type": "Bearer",
       "expires_in": 3600
     }
     ```
   - When `xaiTokenRelay: true`, refresh requests hit `POST /auth/xai-browser-session/oauth2/token` with JSON body `{"form": "grant_type=refresh_token&refresh_token=...&client_id=opengrokbot"}` **and** attach the old (potentially expired) `Authorization: Bearer <old_jwt>` header; the server MUST exempt that route from `exp` rejection on the Bearer header and authenticate using `refresh_token` (with the same 60-second rotation grace window).

---

## 4. Auto-Update Neutralization

To prevent the desktop client from checking or staging binary updates, `OpenGrokBotService` responds with **`HTTP 204 No Content`** on:
- `GET|POST /api/update*`
- `GET|POST /updates/*`
- Any path matching `/update/(darwin|win32|linux)-*`
