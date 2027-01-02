import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type {
  BoxEnvironmentUpdate,
  BoxTransportEndpoint,
  EnsureWindowOptions,
  ExecutorResourceAccessor,
  HostExtensionDeclaration,
  LoopbackSandBoxOptions,
  ReadyBoxConnection,
  SandBoxWindow,
  SandContext,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";
import {
  WorkerAccessError,
  type IRemoteFileBox,
  type IRoutingWorkerSandBox,
  type SandBoxRunStateLabel,
  type WorkerEndpoint,
  type WorkerPoolRegistry,
} from "./worker-pool-registry.ts";
import {
  readHostManagedOrUserSkillResult,
  resolveHostManagedSkillFilePath,
  resolveHostUserSkillFilePath,
} from "../host/managed-builtin-skills.ts";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const {
  ForeverBoxService,
  HostBox,
  HostExtensions,
  LoopbackSandBox,
  SharedDesktopSandBox,
  computerUseExecutorResource,
  createBoxRemoteResourceAccessor,
  createBoxTransport,
  defineHostExtension,
  lsExecutorResource,
  readExecutorResource,
  shellExecutorResource,
} = portedCore;

/** `520daed+` `box-exec-peer-auth.sh` header enforced on both `:1337` and `:1339` when `SAND_EXEC_PEER_TOKEN` is set. */
export const EXEC_PEER_TOKEN_HEADER = "x-exec-daemon-peer-token";

/** `520daed+` `sand-window-router.mjs` secondary X11/Chromium display header (`display >= 2`). */
export const SAND_BOX_DISPLAY_HEADER = "x-sand-display";

/** `520daed+` `sand-window-router.mjs` window owner token header matching `/tmp/sand-window-tokens.d/<display>`. */
export const SAND_BOX_WINDOW_OWNER_HEADER = "x-sand-window-owner";

/** Container-side directory holding bound fork-window owner tokens (`/tmp/sand-window-tokens.d/<display>`). */
export const DEFAULT_WINDOW_TOKEN_DIR = "/tmp/sand-window-tokens.d";

/** Virtual seat-table box path used internally by `e4c9fc7`'s `SharedDesktopSandBox`. */
export const SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH = "/home/box/.sand-window-assignments.json";

/** Container-side browser driver runtime directory. */
export const SAND_BROWSER_DRIVER_BOX_DIR = "/tmp/.sand-browser";

/** Placeholder literal emitted by `tools/extract-e4c9fc7.mjs` Patch 3 when stripping embedded driver code. */
export const STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER =
  "/* [OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER] */";

/**
 * Exact box path computed by `e4c9fc7-core.cjs` (`sandBrowserDriverBoxPath(SAND_BROWSER_DRIVER_SOURCE)`):
 * `/tmp/.sand-browser/driver-b1118e2e1abee72e.mjs`.
 */
export const E4C9FC7_BROWSER_DRIVER_BOX_PATH = `${SAND_BROWSER_DRIVER_BOX_DIR}/driver-${crypto
  .createHash("sha256")
  .update(STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER, "utf8")
  .digest("hex")
  .slice(0, 16)}.mjs`;

/** Official `520daed+` container module exporting `SAND_BROWSER_DRIVER_SOURCE` & `SAND_BROWSER_DRIVER_BOX_PATH`. */
export const CONTAINER_BROWSER_DRIVER_SOURCE_MODULE =
  "/opt/sand/sand-host/sand-browser-driver-source.cjs";

const DEFAULT_PRIMARY_WINDOW_INDEX = 1;
const FIRST_FORK_WINDOW_INDEX = 2;
const DEFAULT_MAX_WINDOWS = 100;
const FORK_ENV_PUSH_CONCURRENCY = 8;
const DEFAULT_PRIMARY_READY_TIMEOUT_MS = 15_000;
const DEFAULT_FORK_READY_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

const WINDOW_LOCK_DIR = "/tmp/sand-window-locks.d";
const WINDOW_OWNER_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;
const POSIX_SAFE_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
const WINDOW_LOCK_WAIT_SECONDS = 70;
const WINDOW_LOCK_BUSY_EXIT_CODE = 77;
const WINDOW_SCRIPT_TIMEOUT_MS = 150_000;
const FORK_EXEC_DAEMON_PORT_BASE = 14000;

const MODEL_READABLE_STORE_TREES = new Set<string>([
  "skills",
  "rules",
  "commands",
  "agents",
  "workflows",
  "plugins",
  "managed-skills",
]);
const PRIVATE_DB_FILE_PATTERN = /\.db($|[.-])/;

// ============================================================================
// Native `e4c9fc7-core.cjs` Error Constructor Extraction (preserves `instanceof`)
// ============================================================================

type ErrorConstructor = new (message: string, options?: ErrorOptions) => Error;

class FallbackBoxFileUnreadableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BoxFileUnreadableError";
  }
}

class FallbackBoxFileTooLargeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BoxFileTooLargeError";
  }
}

class FallbackSandProtectedPathError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SandProtectedPathError";
  }
}

class FallbackSandBoxNoMonitorAvailableError extends Error {
  constructor(
    message = "No private desktop monitor is available on the shared box.",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SandBoxNoMonitorAvailableError";
  }
}

interface NativeBoxErrorClasses {
  BoxFileUnreadableError: ErrorConstructor;
  BoxFileTooLargeError: ErrorConstructor;
  SandProtectedPathError: ErrorConstructor;
  SandBoxNoMonitorAvailableError: ErrorConstructor;
}

let cachedNativeErrorClassesPromise: Promise<NativeBoxErrorClasses> | undefined;

/**
 * Extracts the exact `BoxFileUnreadableError`, `BoxFileTooLargeError`, and `SandProtectedPathError`
 * constructors from `e4c9fc7-core.cjs`'s closure so internal `instanceof` checks inside
 * `SharedDesktopSandBox` (`L641132`, `L641436`) and `readBoxFile` (`L723541`) match 1:1.
 */
async function resolveNativeBoxErrorClasses(): Promise<NativeBoxErrorClasses> {
  if (cachedNativeErrorClassesPromise !== undefined) {
    return await cachedNativeErrorClassesPromise;
  }
  cachedNativeErrorClassesPromise = (async (): Promise<NativeBoxErrorClasses> => {
    let UnreadableCls: ErrorConstructor = FallbackBoxFileUnreadableError;
    let TooLargeCls: ErrorConstructor = FallbackBoxFileTooLargeError;
    let ProtectedCls: ErrorConstructor = FallbackSandProtectedPathError;
    let NoMonitorCls: ErrorConstructor = FallbackSandBoxNoMonitorAvailableError;

    try {
      const probe = new LoopbackSandBox({
        protectedBoxPaths: ["/__ogbs_protected_probe_root__"],
      });
      try {
        await LoopbackSandBox.prototype.downloadFile.call(
          probe,
          null as unknown as SandContext,
          "",
          "/__ogbs_nonexistent_error_probe_file_0f9e8d7c__",
        );
      } catch (err) {
        if (err instanceof Error && typeof err.constructor === "function") {
          UnreadableCls = err.constructor as ErrorConstructor;
        }
      }

      try {
        await LoopbackSandBox.prototype.downloadFile.call(
          probe,
          null as unknown as SandContext,
          "",
          process.execPath,
          { maxBytes: 0 },
        );
      } catch (err) {
        if (err instanceof Error && typeof err.constructor === "function") {
          TooLargeCls = err.constructor as ErrorConstructor;
        }
      }

      try {
        await LoopbackSandBox.prototype.assertFileReadAllowed.call(
          probe,
          "/__ogbs_protected_probe_root__/secret.db",
        );
      } catch (err) {
        if (err instanceof Error && typeof err.constructor === "function") {
          ProtectedCls = err.constructor as ErrorConstructor;
        }
      }

      try {
        const probeShared = new SharedDesktopSandBox(
          {
            maxWindows: () => 1,
            ensureReady: async () => ({
              remoteAccessor: { get: () => undefined },
              vncUrl: "",
              terminalsFolder: "",
            }),
          } as any,
          { persistAssignments: false },
        );
        const gated = await probeShared.ensureReady(
          createDetachedSandContext("probeNoMonitorError"),
          "probe-agent",
        );
        await (gated.remoteAccessor as any).get(computerUseExecutorResource).execute();
      } catch (err) {
        if (err instanceof Error && typeof err.constructor === "function") {
          NoMonitorCls = err.constructor as ErrorConstructor;
        }
      }
    } catch {
      // Retain clean fallback constructors if probe environment restricts local stat.
    }

    return {
      BoxFileUnreadableError: UnreadableCls,
      BoxFileTooLargeError: TooLargeCls,
      SandProtectedPathError: ProtectedCls,
      SandBoxNoMonitorAvailableError: NoMonitorCls,
    };
  })();

  return await cachedNativeErrorClassesPromise;
}

// Kick off error constructor extraction eagerly so errors are immediately available.
void resolveNativeBoxErrorClasses();

export async function createBoxFileUnreadableError(
  message: string,
  options?: ErrorOptions,
): Promise<Error> {
  const { BoxFileUnreadableError } = await resolveNativeBoxErrorClasses();
  return new BoxFileUnreadableError(message, options);
}

export async function createBoxFileTooLargeError(
  message: string,
  options?: ErrorOptions,
): Promise<Error> {
  const { BoxFileTooLargeError } = await resolveNativeBoxErrorClasses();
  return new BoxFileTooLargeError(message, options);
}

export async function createSandProtectedPathError(
  message: string,
  options?: ErrorOptions,
): Promise<Error> {
  const { SandProtectedPathError } = await resolveNativeBoxErrorClasses();
  return new SandProtectedPathError(message, options);
}

export async function createSandBoxNoMonitorAvailableError(
  message?: string,
  options?: ErrorOptions,
): Promise<Error> {
  const { SandBoxNoMonitorAvailableError } = await resolveNativeBoxErrorClasses();
  return new SandBoxNoMonitorAvailableError(
    message ?? "No private desktop monitor is available on the shared box.",
    options,
  );
}

function sanitizeWorkerIdForFilename(workerId: string): string {
  const cleaned = String(workerId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "default";
}

function isOwnerTokenMismatchError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object" && (current as { code?: unknown }).code === 7) {
      return true;
    }
    const msg =
      current instanceof Error
        ? `${current.name}: ${current.message}`
        : typeof current === "string"
          ? current
          : String((current as { message?: unknown })?.message ?? "");
    if (
      /owner-token mismatch|sand-window-router:\s*forbidden|\[permission_denied\]\s*HTTP\s*403\b/i.test(
        msg,
      )
    ) {
      return true;
    }
    current = (current as { cause?: unknown })?.cause;
  }
  return false;
}

// ============================================================================
// POSIX Sandbox Path & `SandContext` Helpers
// ============================================================================

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Resolves and normalizes a container-side POSIX path relative to `/workspace`
 * while rejecting empty strings and NUL bytes. Never touches Host-A filesystem.
 */
export function resolveRemoteBoxPath(boxPath: string): string {
  if (typeof boxPath !== "string" || boxPath.trim().length === 0) {
    throw new Error("Sandbox file path must be a non-empty string");
  }
  if (boxPath.includes("\0")) {
    throw new Error("Sandbox file path must not contain NUL bytes");
  }
  return path.posix.isAbsolute(boxPath)
    ? path.posix.normalize(boxPath)
    : path.posix.resolve("/workspace", boxPath);
}

function isPosixPathWithin(rootPath: string, candidatePath: string): boolean {
  const normalizedRoot = path.posix.resolve("/", rootPath);
  const normalizedCandidate = path.posix.resolve("/", candidatePath);
  if (normalizedRoot === "/") {
    return true;
  }
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

function isModelReadablePosixStorePath(rootPath: string, candidatePath: string): boolean {
  const normalizedRoot = path.posix.resolve("/", rootPath);
  const normalizedCandidate = path.posix.resolve("/", candidatePath);
  const rel = path.posix.relative(normalizedRoot, normalizedCandidate);
  if (!rel || rel.startsWith("..") || path.posix.isAbsolute(rel)) {
    return false;
  }
  const segments = rel.split("/").filter(Boolean);
  const first = segments[0];
  if (first === undefined || !MODEL_READABLE_STORE_TREES.has(first)) {
    return false;
  }
  return segments.every((segment) => !PRIVATE_DB_FILE_PATTERN.test(segment));
}

function isStrippedBrowserDriverPlaceholder(data: Uint8Array): boolean {
  if (data.byteLength > 256) {
    return false;
  }
  const text = Buffer.from(data).toString("utf8").trim();
  return text === STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER;
}

/**
 * Creates a lightweight `SandContext`-compatible object when internal background operations
 * (such as `listBoundForkWindows()`) run outside an explicit request context.
 */
export function createDetachedSandContext(name = "remoteWorkerSandBox"): SandContext {
  const buildCtx = (
    signal: AbortSignal,
    values: ReadonlyMap<symbol, unknown>,
    ctxName: string,
  ): SandContext => {
    const withCancelFn = (): [SandContext, (reason?: unknown) => void] => {
      const child = new AbortController();
      if (signal.aborted) {
        child.abort((signal as AbortSignal & { reason?: unknown }).reason);
      } else {
        signal.addEventListener(
          "abort",
          () => child.abort((signal as AbortSignal & { reason?: unknown }).reason),
          { once: true },
        );
      }
      return [buildCtx(child.signal, values, ctxName), (reason?: unknown) => child.abort(reason)];
    };

    const withTimeoutFn = (ms: number): SandContext => {
      const [childCtx, cancel] = withCancelFn();
      const timer = setTimeout(() => cancel(new Error("context deadline exceeded")), ms);
      timer.unref?.();
      childCtx.signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
      return childCtx;
    };

    const ctxObj: SandContext = {
      signal,
      get canceled() {
        return signal.aborted;
      },
      get reason() {
        return (signal as AbortSignal & { reason?: unknown }).reason;
      },
      get<T = unknown>(key: unknown): T {
        const k = key as { symbol?: symbol; defaultValue?: T } | undefined;
        if (k && typeof k.symbol === "symbol" && values.has(k.symbol)) {
          return values.get(k.symbol) as T;
        }
        return k?.defaultValue as T;
      },
      with(key: unknown, value: unknown) {
        const k = key as { symbol?: symbol } | undefined;
        const next = new Map(values);
        if (k && typeof k.symbol === "symbol") {
          next.set(k.symbol, value);
        }
        return buildCtx(signal, next, ctxName);
      },
      withName(nextName: string) {
        return buildCtx(signal, values, nextName);
      },
      withCancel: withCancelFn,
      withTimeout: withTimeoutFn,
      withTimeoutAndCancel(ms: number) {
        const [cancelCtx, cancel] = withCancelFn();
        const timeoutCtx = (cancelCtx.withTimeout as (timeoutMs: number) => SandContext)(ms);
        return [timeoutCtx, cancel];
      },
      withDetached() {
        return buildCtx(new AbortController().signal, values, ctxName);
      },
    };
    return ctxObj;
  };

  return buildCtx(new AbortController().signal, new Map(), name);
}

function ensureSandContext(ctx: SandContext | undefined | null, fallbackName?: string): SandContext {
  if (ctx && typeof ctx === "object" && "signal" in ctx && typeof (ctx as any).get === "function") {
    return ctx;
  }
  return createDetachedSandContext(fallbackName);
}

const PLAYWRIGHT_BOX_MCP_SERVER_PATTERN = /^playwright(?:-proxy)?-w(0|[1-9]\d*)$/;
const CDP_READY_RECHECK_TTL_MS = 5_000;

export function parsePlaywrightBoxWindowIndex(
  serverIdentifier: string | undefined,
): number | undefined {
  if (typeof serverIdentifier !== "string") {
    return undefined;
  }
  const digits = PLAYWRIGHT_BOX_MCP_SERVER_PATTERN.exec(serverIdentifier)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

export const OGBS_MCP_AGENT_ID_CONTEXT_KEY = Object.freeze({
  symbol: Symbol.for("ogbs.mcp.agentId"),
  defaultValue: undefined as string | undefined,
});

export function withMcpAgentIdContext(
  ctx: SandContext | undefined | null,
  agentId: string | undefined,
): SandContext {
  const effective = ensureSandContext(ctx, "ogbsMcpAgent");
  const trimmed = typeof agentId === "string" ? agentId.trim() : "";
  if (trimmed.length === 0) {
    return effective;
  }
  const withFn = (effective as { with?: (k: unknown, v: unknown) => SandContext }).with;
  return typeof withFn === "function"
    ? withFn.call(effective, OGBS_MCP_AGENT_ID_CONTEXT_KEY, trimmed)
    : effective;
}

export function readMcpAgentIdFromContext(
  ctx: SandContext | undefined | null,
): string | undefined {
  if (!ctx || typeof (ctx as any).get !== "function") {
    return undefined;
  }
  const val = (ctx as any).get(OGBS_MCP_AGENT_ID_CONTEXT_KEY);
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function buildShellExecArgs(input: {
  command: string;
  name: string;
  workingDirectory?: string;
  toolCallId: string;
  timeoutMs?: number;
}) {
  return {
    command: input.command,
    workingDirectory: input.workingDirectory ?? "/workspace",
    toolCallId: input.toolCallId,
    timeout: input.timeoutMs ?? 30_000,
    skipApproval: true,
    parsingResult: {
      parsingFailed: false,
      executableCommands: [
        {
          name: input.name,
          args: [] as string[],
          fullText: input.command,
        },
      ],
      hasRedirects: false,
      hasCommandSubstitution: false,
    },
  };
}

async function runConcurrentWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  workerFn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const concurrency = Math.max(1, Math.min(limit, items.length || 1));

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const current = nextIdx++;
        if (current >= items.length) {
          return;
        }
        results[current] = await workerFn(items[current]!);
      }
    }),
  );

  return results;
}

/**
 * Builds the container-side Node one-liner that idempotently materializes `520daed`'s
 * `/opt/sand/sand-host/sand-browser-driver-source.cjs` into both:
 *   1. `520daed`'s native `SAND_BROWSER_DRIVER_BOX_PATH` (`/tmp/.sand-browser/driver-<520daed>.mjs`,
 *      satisfying `SAND_BROWSER_VERIFIED_DRIVER_COMMAND` & `SAND_BROWSER_VERIFIED_DRIVER_SESSION_COMMAND`), and
 *   2. `e4c9fc7`'s placeholder-hashed `E4C9FC7_BROWSER_DRIVER_BOX_PATH`
 *      (`/tmp/.sand-browser/driver-b1118e2e1abee72e.mjs`, invoked by `SandBrowserDriver`).
 */
function buildBrowserDriverBootstrapShellCommand(options: {
  sourceModulePath: string;
  targetDriverPath: string;
}): string {
  const playwrightMcpBootstrapScript = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const cp = require("node:child_process");',
    "const candidates = [];",
    'const tryPush = (p) => { if (p && fs.existsSync(p)) candidates.push(p); };',
    'tryPush("/usr/local/lib/sand-playwright-mcp/current/node_modules/@playwright/mcp/cli.js");',
    'for (const root of ["/usr/local/lib/pnpm", "/usr/local/lib/sand-playwright-mcp"]) {',
    "  if (!fs.existsSync(root)) continue;",
    "  const walk = (dir, depth) => {",
    "    if (depth > 5) return;",
    "    let entries = [];",
    "    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }",
    "    for (const ent of entries) {",
    "      const full = path.join(dir, ent.name);",
    '      if (ent.name === "cli.js" && dir.endsWith(path.join("@playwright", "mcp"))) { candidates.push(full); return; }',
    "      if (ent.isDirectory() || ent.isSymbolicLink()) walk(full, depth + 1);",
    "    }",
    "  };",
    "  walk(root, 0);",
    "}",
    'tryPush("/usr/local/lib/node_modules/@playwright/mcp/cli.js");',
    'tryPush("/usr/lib/node_modules/@playwright/mcp/cli.js");',
    'if (candidates.length === 0 && fs.existsSync("/opt/sand/sand-host/playwright-mcp")) {',
    '  const tarDir = "/opt/sand/sand-host/playwright-mcp";',
    "  const files = fs.readdirSync(tarDir);",
    '  const mcpTgz = files.find((f) => /^playwright-mcp-.*\\.tgz$/.test(f));',
    '  const coreTgz = files.find((f) => /^playwright-core-.*\\.tgz$/.test(f));',
    "  if (mcpTgz && coreTgz) {",
    '    const destRoot = "/usr/local/lib/ogbs-playwright-mcp/node_modules";',
    "    try {",
    '      fs.mkdirSync(path.join(destRoot, "@playwright/mcp"), { recursive: true });',
    '      fs.mkdirSync(path.join(destRoot, "playwright-core"), { recursive: true });',
    '      cp.execFileSync("tar", ["-xzf", path.join(tarDir, mcpTgz), "-C", path.join(destRoot, "@playwright/mcp"), "--strip-components=1", "--no-same-owner"]);',
    '      cp.execFileSync("tar", ["-xzf", path.join(tarDir, coreTgz), "-C", path.join(destRoot, "playwright-core"), "--strip-components=1", "--no-same-owner"]);',
    '      tryPush(path.join(destRoot, "@playwright/mcp/cli.js"));',
    "    } catch {}",
    "  }",
    "}",
    "const cliPath = candidates[0];",
    "if (cliPath) {",
    "  const pkgDir = path.dirname(cliPath);",
    "  const nodeModulesDir = path.resolve(pkgDir, '..', '..');",
    "  const pnpmSharedDir = path.resolve(nodeModulesDir, '..', '..', 'node_modules');",
    "  const nodePathVal = [path.join(pkgDir, 'node_modules'), nodeModulesDir, pnpmSharedDir].filter((p) => fs.existsSync(p)).join(':');",
    '  const wrapper = `#!/bin/sh\\n# ogbs-cwd-safe-v2\\ncd /workspace 2>/dev/null || cd /tmp 2>/dev/null || cd /\\nexport NODE_PATH="${nodePathVal}\\${NODE_PATH:+:\\$NODE_PATH}"\\nexec node "${cliPath}" "$@"\\n`;',
    '  const binDest = "/usr/local/bin/playwright-mcp";',
    '  const stageTmp = `/tmp/ogbs-playwright-mcp-${process.pid}-${Date.now()}.tmp`;',
    "  try {",
    '    fs.writeFileSync(stageTmp, wrapper, { encoding: "utf8", mode: 0o755 });',
    "    let installed = false;",
    "    try {",
    '      fs.mkdirSync("/usr/local/bin", { recursive: true });',
    '      const directTmp = `${binDest}.ogbs-${process.pid}-${Date.now()}.tmp`;',
    '      fs.writeFileSync(directTmp, wrapper, { encoding: "utf8", mode: 0o755 });',
    "      fs.renameSync(directTmp, binDest);",
    "      installed = true;",
    "    } catch {}",
    "    if (!installed) {",
    "      try {",
    '        cp.execFileSync("sudo", ["-n", "install", "-m", "0755", stageTmp, binDest], { stdio: "ignore" });',
    "        installed = true;",
    "      } catch {}",
    "    }",
    "    if (!installed) {",
    "      try {",
    '        const localBinDir = "/home/box/.local/bin";',
    "        fs.mkdirSync(localBinDir, { recursive: true });",
    '        const localDest = path.join(localBinDir, "playwright-mcp");',
    '        fs.copyFileSync(stageTmp, localDest);',
    "        fs.chmodSync(localDest, 0o755);",
    "      } catch {}",
    "    }",
    "  } finally {",
    "    try { fs.unlinkSync(stageTmp); } catch {}",
    "  }",
    "}",
  ].join(" ");

  const nodeBootstrapScript = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const [srcModPath, targetPath] = process.argv.slice(1);",
    "const dir = path.dirname(targetPath);",
    "fs.mkdirSync(dir, { recursive: true, mode: 0o700 });",
    'const writeAtomic = (dest, content) => {',
    '  const tmp = `${dest}.ogbs-${process.pid}-${Date.now()}.tmp`;',
    '  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });',
    "  fs.renameSync(tmp, dest);",
    "};",
    "if (fs.existsSync(srcModPath)) {",
    "  const mod = require(srcModPath);",
    '  const source = typeof mod.SAND_BROWSER_DRIVER_SOURCE === "string" ? mod.SAND_BROWSER_DRIVER_SOURCE : "";',
    "  if (!source) { throw new Error(`Empty SAND_BROWSER_DRIVER_SOURCE in ${srcModPath}`); }",
    '  if (typeof mod.SAND_BROWSER_DRIVER_BOX_PATH === "string" && mod.SAND_BROWSER_DRIVER_BOX_PATH.length > 0) {',
    "    if (!fs.existsSync(mod.SAND_BROWSER_DRIVER_BOX_PATH)) {",
    "      writeAtomic(mod.SAND_BROWSER_DRIVER_BOX_PATH, source);",
    "    }",
    "  }",
    "  writeAtomic(targetPath, source);",
    "} else {",
    '  const fallbackStub = `const RESULT_MARKER = "__SAND_BROWSER_RESULT__";\\nprocess.stdout.write(RESULT_MARKER + JSON.stringify({ ok: false, infra: true, error: "520daed sand-browser-driver-source.cjs not present on worker" }) + "\\\\n");\\n`;',
    "  writeAtomic(targetPath, fallbackStub);",
    "}",
  ].join(" ");

  const quotedTarget = shellSingleQuote(options.targetDriverPath);
  const quotedSrcMod = shellSingleQuote(options.sourceModulePath);
  const quotedNodeCode = shellSingleQuote(nodeBootstrapScript);
  const quotedPlaywrightCode = shellSingleQuote(playwrightMcpBootstrapScript);

  return [
    'if [ ! -d /workspace ]; then mkdir -p /workspace 2>/dev/null || sudo -n mkdir -p /workspace 2>/dev/null || true; if id box >/dev/null 2>&1; then chown box:box /workspace 2>/dev/null || sudo -n chown box:box /workspace 2>/dev/null || true; fi; fi',
    `if ! command -v playwright-mcp >/dev/null 2>&1 || ! playwright-mcp --version 2>/dev/null | grep -q '^Version ' || ! grep -q 'ogbs-cwd-safe-v2' "$(command -v playwright-mcp 2>/dev/null)" 2>/dev/null; then node -e ${quotedPlaywrightCode} 2>/dev/null || true; fi`,
    `if [ -s ${quotedTarget} ] && ! grep -qF 'OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER' ${quotedTarget} 2>/dev/null; then`,
    "  exit 0",
    "fi",
    `node -e ${quotedNodeCode} ${quotedSrcMod} ${quotedTarget}`,
  ].join("\n");
}

// ============================================================================
// `RemoteWorkerSandBox` (`:1337` `exec-daemon` + `:1339` `sand-window-router`)
// ============================================================================

export interface RemoteWorkerSandBoxOptions extends LoopbackSandBoxOptions {
  /** Readiness timeout (ms) when waiting for `:1339` fork window router. Defaults to `5000`. */
  forkReadyTimeoutMs?: number;
  /** Container-side directory storing window owner tokens; defaults to `/tmp/sand-window-tokens.d`. */
  windowTokenDir?: string;
  /** Whether to idempotently bootstrap `520daed` browser driver scripts on `ensureReady` (default `true`). */
  bootstrapBrowserDriver?: boolean;
  /** Container-side path to `sand-browser-driver-source.cjs`. */
  browserDriverSourceModulePath?: string;
  /** Maximum virtual desktop windows per worker (default `100`). */
  maxWindows?: number;
  /**
   * Host-A directory storing isolated per-worker seat assignments
   * (`window-assignments-<workerId>.json`), never touching `/home/box/.sand-window-assignments.json`.
   * Defaults to `cursorDataDir` when configured.
   */
  seatAssignmentsDir?: string;
}

/**
 * Decoupled cross-host `SandBox` adapter extending `e4c9fc7`'s `LoopbackSandBox` to drive
 * remote `520daed+` `sand` worker containers strictly over `:1337` (`exec-daemon`) and
 * `:1339` (`sand-window-router`) with zero shared filesystem dependencies on Host A.
 */
export class RemoteWorkerSandBox extends LoopbackSandBox {
  public worker: WorkerEndpoint;

  private readonly forkWindowOwnerTokens = new Map<number, string>();
  private readonly activeForkEndpoints = new Map<number, Set<BoxTransportEndpoint>>();
  private readonly forkReconcileInFlight = new Map<number, Promise<string | undefined>>();
  private readonly forkReadyTimeoutMs: number;
  private readonly remoteWindowTokenDir: string;
  private readonly bootstrapBrowserDriver: boolean;
  private readonly browserDriverSourceModulePath: string;
  private readonly configuredMaxWindows: number | undefined;
  private readonly hasCustomRunStartWindow: boolean;
  private readonly hasCustomRunStopWindow: boolean;
  private readonly hostCursorDataDir: string | undefined;
  private readonly localSeatAssignmentsPath: string | undefined;
  private inMemorySeatAssignmentsBytes: Buffer | undefined;
  private seatAssignmentsLockChain: Promise<void> = Promise.resolve();
  private browserDriverBootstrapped = false;
  private browserDriverBootstrapInFlight: Promise<void> | undefined;
  private readonly verifiedCdpReadyAtMs = new Map<number, number>();

  constructor(worker: WorkerEndpoint, options?: RemoteWorkerSandBoxOptions) {
    const readyTimeoutMs =
      typeof options?.readyTimeoutMs === "number"
        ? options.readyTimeoutMs
        : DEFAULT_PRIMARY_READY_TIMEOUT_MS;
    const pollIntervalMs =
      typeof options?.pollIntervalMs === "number"
        ? options.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS;

    super({
      ...options,
      host: worker.host,
      port: worker.execPort,
      authToken: worker.execToken,
      readyTimeoutMs,
      pollIntervalMs,
      windowTokenDir: options?.windowTokenDir ?? DEFAULT_WINDOW_TOKEN_DIR,
    });

    this.worker = { ...worker };
    this.forkReadyTimeoutMs = options?.forkReadyTimeoutMs ?? Math.min(readyTimeoutMs, DEFAULT_FORK_READY_TIMEOUT_MS);
    this.remoteWindowTokenDir = options?.windowTokenDir ?? DEFAULT_WINDOW_TOKEN_DIR;
    this.bootstrapBrowserDriver = options?.bootstrapBrowserDriver ?? true;
    this.browserDriverSourceModulePath =
      options?.browserDriverSourceModulePath ?? CONTAINER_BROWSER_DRIVER_SOURCE_MODULE;
    this.configuredMaxWindows = options?.maxWindows;
    this.hasCustomRunStartWindow = typeof (options as any)?.runStartWindow === "function";
    this.hasCustomRunStopWindow = typeof (options as any)?.runStopWindow === "function";
    this.hostCursorDataDir =
      typeof options?.cursorDataDir === "string" && options.cursorDataDir.trim().length > 0
        ? path.resolve(options.cursorDataDir.trim())
        : undefined;

    const rawSeatDir =
      options?.seatAssignmentsDir !== undefined
        ? options.seatAssignmentsDir.trim()
        : options?.cursorDataDir?.trim();
    this.localSeatAssignmentsPath =
      rawSeatDir && rawSeatDir.length > 0
        ? path.join(
            path.resolve(rawSeatDir),
            `window-assignments-${sanitizeWorkerIdForFilename(worker.workerId)}.json`,
          )
        : undefined;
  }

  /** Updates live worker metadata (tokens, ports, enabled/healthy flags) in place. */
  public updateWorker(next: WorkerEndpoint): void {
    this.worker = { ...next };
    this.host = next.host;
    this.authToken = next.execToken;
    const peerHeaders = this.peerAuthHeaders();
    for (const [display, endpoints] of this.activeForkEndpoints) {
      const ownerToken = this.forkWindowOwnerTokens.get(display);
      for (const ep of endpoints) {
        ep.host = next.host;
        ep.port = next.windowRouterPort;
        ep.authToken = next.execToken;
        const headers = (ep.headers ??= {});
        delete headers[EXEC_PEER_TOKEN_HEADER];
        Object.assign(headers, peerHeaders);
        headers[SAND_BOX_DISPLAY_HEADER] = String(display);
        if (ownerToken !== undefined) {
          headers[SAND_BOX_WINDOW_OWNER_HEADER] = ownerToken;
        }
      }
    }
  }

  /** Returns the Host-A local seat-assignment file path for this worker, when configured. */
  public getLocalSeatAssignmentsPath(): string | undefined {
    return this.localSeatAssignmentsPath;
  }

  /** Returns `true` when per-`cursorDataDir` Host-A seat persistence is configured. */
  public hasLocalSeatAssignmentsStore(): boolean {
    return this.localSeatAssignmentsPath !== undefined;
  }

  private setForkWindowOwnerToken(display: number, token: string | undefined): void {
    const normalized =
      typeof token === "string" && token.trim().length > 0 ? token.trim() : undefined;
    if (normalized !== undefined) {
      this.forkWindowOwnerTokens.set(display, normalized);
    } else {
      this.forkWindowOwnerTokens.delete(display);
    }

    const endpoints = this.activeForkEndpoints.get(display);
    if (endpoints !== undefined) {
      for (const ep of endpoints) {
        const headers = (ep.headers ??= {});
        if (normalized !== undefined) {
          headers[SAND_BOX_WINDOW_OWNER_HEADER] = normalized;
        } else {
          delete headers[SAND_BOX_WINDOW_OWNER_HEADER];
        }
      }
    }

    const windowConnections: Map<string, any> | undefined = (this as any).windowConnections;
    if (windowConnections instanceof Map) {
      const suffix = `#${display}`;
      for (const [key, entry] of windowConnections.entries()) {
        if (key.endsWith(suffix) && entry && typeof entry === "object") {
          if (normalized !== undefined) {
            entry.ownerToken = normalized;
          } else {
            windowConnections.delete(key);
          }
        }
      }
    }
  }

  /**
   * Returns `{ "x-exec-daemon-peer-token": worker.execPeerToken }` whenever `execPeerToken`
   * is configured and non-empty (`520daed+` `SAND_EXEC_PEER_TOKEN` peer authentication).
   */
  public peerAuthHeaders(): Record<string, string> {
    const raw = this.worker.execPeerToken;
    if (typeof raw !== "string") {
      return {};
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? { [EXEC_PEER_TOKEN_HEADER]: trimmed } : {};
  }

  /** Returns the cached owner token for a secondary fork display (`display >= 2`), if known. */
  public getCachedForkWindowOwnerToken(display: number): string | undefined {
    return this.forkWindowOwnerTokens.get(display);
  }

  /** Resets in-memory browser-driver bootstrap state (e.g. after a worker container recreate). */
  public resetBrowserDriverBootstrap(): void {
    this.browserDriverBootstrapped = false;
    this.browserDriverBootstrapInFlight = undefined;
    this.verifiedCdpReadyAtMs.clear();
  }

  public isBrowserDriverBootstrapped(): boolean {
    return this.browserDriverBootstrapped;
  }

  override describe(): string {
    return {
      backend: "remote-worker",
      workerId: this.worker.workerId,
      host: this.worker.host,
      execPort: this.worker.execPort,
      windowRouterPort: this.worker.windowRouterPort,
    } as unknown as string;
  }

  override maxWindows(): number {
    if (
      typeof this.configuredMaxWindows === "number" &&
      Number.isInteger(this.configuredMaxWindows) &&
      this.configuredMaxWindows >= 1
    ) {
      return this.configuredMaxWindows;
    }
    return super.maxWindows();
  }

  override async isAvailable(): Promise<boolean> {
    return Boolean(this.worker.enabled);
  }

  override async runState(
    _ctx: SandContext,
    _agentId?: string,
  ): Promise<SandBoxRunStateLabel> {
    if (!this.worker.enabled) {
      return "absent";
    }
    return "running";
  }

  /**
   * Overrides `LoopbackSandBox.primaryEndpoint` so every `:1337` RPC (`ensureReady`, `uploadFile`,
   * `loadMcpServers`, `mcpResourceAccessor`, and `daemonWatchdog` health pings) dials
   * `worker.host:worker.execPort` with `Authorization: Bearer <execToken>` and `x-exec-daemon-peer-token`.
   */
  override primaryEndpoint(): BoxTransportEndpoint {
    return {
      host: this.worker.host,
      port: this.worker.execPort,
      authToken: this.worker.execToken,
      headers: this.peerAuthHeaders(),
    };
  }

  /**
   * Builds the `:1339` (`sand-window-router`) `BoxTransportEndpoint` for `display >= 2`,
   * attaching `x-sand-display`, `x-sand-window-owner`, and `x-exec-daemon-peer-token`.
   */
  public forkRouterEndpoint(display: number, ownerToken?: string): BoxTransportEndpoint {
    const token =
      (typeof ownerToken === "string" && ownerToken.trim().length > 0
        ? ownerToken.trim()
        : undefined) ?? this.forkWindowOwnerTokens.get(display);

    const headers: Record<string, string> = {
      ...this.peerAuthHeaders(),
      [SAND_BOX_DISPLAY_HEADER]: String(display),
      ...(token !== undefined ? { [SAND_BOX_WINDOW_OWNER_HEADER]: token } : {}),
    };

    const endpoint: BoxTransportEndpoint = {
      host: this.worker.host,
      port: this.worker.windowRouterPort,
      authToken: this.worker.execToken,
      headers,
    };

    if (display >= FIRST_FORK_WINDOW_INDEX) {
      let set = this.activeForkEndpoints.get(display);
      if (set === undefined) {
        set = new Set<BoxTransportEndpoint>();
        this.activeForkEndpoints.set(display, set);
      }
      set.add(endpoint);
    }

    return endpoint;
  }

  private withSeatAssignmentsLock<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.seatAssignmentsLockChain.then(() => work());
    this.seatAssignmentsLockChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private readLocalSeatAssignmentsRaw(): Buffer | undefined {
    if (this.localSeatAssignmentsPath !== undefined) {
      try {
        if (!fs.existsSync(this.localSeatAssignmentsPath)) {
          return undefined;
        }
        const bytes = fs.readFileSync(this.localSeatAssignmentsPath);
        if (bytes.byteLength === 0) {
          return undefined;
        }
        const parsed = JSON.parse(bytes.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return undefined;
        }
        return bytes;
      } catch {
        return undefined;
      }
    }
    return this.inMemorySeatAssignmentsBytes
      ? Buffer.from(this.inMemorySeatAssignmentsBytes)
      : undefined;
  }

  private writeLocalSeatAssignmentsRaw(data: Uint8Array): void {
    const buf = Buffer.from(data);
    if (this.localSeatAssignmentsPath !== undefined) {
      const dir = path.dirname(this.localSeatAssignmentsPath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.localSeatAssignmentsPath}.tmp.${process.pid}.${Date.now()}.${crypto
        .randomBytes(4)
        .toString("hex")}`;
      fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
      fs.renameSync(tmpPath, this.localSeatAssignmentsPath);
      return;
    }
    this.inMemorySeatAssignmentsBytes = buf;
  }

  private readParsedLocalSeatAssignments():
    | {
        assignments: Record<string, number>;
        tokens: Record<string, string>;
        unstarted: Record<string, number>;
      }
    | undefined {
    const raw = this.readLocalSeatAssignmentsRaw();
    if (raw === undefined) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const assignments =
        parsed && typeof parsed.assignments === "object" && parsed.assignments !== null
          ? (parsed.assignments as Record<string, number>)
          : {};
      const tokens =
        parsed && typeof parsed.tokens === "object" && parsed.tokens !== null
          ? (parsed.tokens as Record<string, string>)
          : {};
      const unstarted =
        parsed && typeof parsed.unstarted === "object" && parsed.unstarted !== null
          ? (parsed.unstarted as Record<string, number>)
          : {};
      return { assignments, tokens, unstarted };
    } catch {
      return undefined;
    }
  }

  private wrapRemoteAccessorWithHostSkills(
    accessor: ExecutorResourceAccessor | undefined,
  ): ExecutorResourceAccessor | undefined {
    if (!accessor || typeof accessor.get !== "function") {
      return accessor;
    }
    if ((accessor as any).__ogbsHostSkillsWrapped === true) {
      return accessor;
    }
    const hostDataDir = this.hostCursorDataDir;
    const wrapped: ExecutorResourceAccessor & {
      __ogbsHostSkillsWrapped?: boolean;
      remoteExecManager?: unknown;
    } = {
      __ogbsHostSkillsWrapped: true,
      ...((accessor as any).remoteExecManager !== undefined
        ? { remoteExecManager: (accessor as any).remoteExecManager }
        : {}),
      get<T = any>(resource: any): T {
        const impl = accessor.get(resource);
        const isReadResource =
          resource === readExecutorResource || resource?.name === "read-executor";
        if (!isReadResource || !impl || typeof (impl as any).execute !== "function") {
          return impl;
        }
        return {
          ...(impl as Record<string, unknown>),
          async execute(execCtx: SandContext, args: any, execOpts?: unknown) {
            const hostSkillResult = await readHostManagedOrUserSkillResult(
              args,
              hostDataDir,
              execCtx,
            );
            if (hostSkillResult !== undefined) {
              return hostSkillResult;
            }
            return await (impl as any).execute(execCtx, args, execOpts);
          },
        } as unknown as T;
      },
    };
    return wrapped;
  }

  /**
   * Ensures `:1337` `exec-daemon` is reachable, starts `daemonWatchdog` with `peerAuthHeaders()`
   * even on non-1337 custom ports, and idempotently bootstraps `520daed` browser driver scripts.
   */
  override async ensureReady(ctx: SandContext, agentId?: string): Promise<ReadyBoxConnection> {
    const effectiveCtx = ensureSandContext(ctx, "ensureReady");
    const baseConnection = await super.ensureReady(effectiveCtx, agentId);
    const endpoint = this.primaryEndpoint();

    // `LoopbackSandBox.waitUntilReadyUncoordinated` only auto-arms `startDaemonWatchdog` when
    // `endpoint.port === 1337`; arm it explicitly here so custom/ephemeral `worker.execPort`
    // endpoints also run watchdog probes with `peerAuthHeaders()`.
    (this as any).startDaemonWatchdog?.(endpoint);

    if (this.bootstrapBrowserDriver) {
      await this.ensureBrowserDriverBootstrapped(
        effectiveCtx,
        baseConnection.remoteAccessor as ExecutorResourceAccessor | undefined,
      );
    }

    const wrappedRemoteAccessor =
      this.wrapRemoteAccessorWithHostSkills(
        baseConnection.remoteAccessor as ExecutorResourceAccessor | undefined,
      ) ?? baseConnection.remoteAccessor;

    return {
      ...baseConnection,
      remoteAccessor: wrappedRemoteAccessor as any,
      ...(baseConnection.resourceAccessor !== undefined
        ? {
            resourceAccessor: (this.wrapRemoteAccessorWithHostSkills(
              baseConnection.resourceAccessor as ExecutorResourceAccessor | undefined,
            ) ?? baseConnection.resourceAccessor) as any,
          }
        : {}),
      vncUrl: `${this.worker.vncBaseUrl}/vnc.html`,
    };
  }

  /**
   * Idempotently checks and materializes `520daed`'s browser driver scripts inside the remote
   * worker container over `:1337` `shellExecutorResource`. Concurrent callers share one promise.
   */
  public async ensureBrowserDriverBootstrapped(
    ctx?: SandContext,
    accessor?: ExecutorResourceAccessor,
  ): Promise<void> {
    if (this.browserDriverBootstrapped) {
      return;
    }
    if (this.browserDriverBootstrapInFlight !== undefined) {
      return await this.browserDriverBootstrapInFlight;
    }

    const effectiveCtx = ensureSandContext(ctx, "bootstrapBrowserDriver");
    const targetAccessor =
      accessor ??
      (((this as any).createRemoteAccessor?.(this.primaryEndpoint()) ??
        createBoxRemoteResourceAccessor(this.primaryEndpoint())) as ExecutorResourceAccessor);

    const bootstrapTask = (async () => {
      const command = buildBrowserDriverBootstrapShellCommand({
        sourceModulePath: this.browserDriverSourceModulePath,
        targetDriverPath: E4C9FC7_BROWSER_DRIVER_BOX_PATH,
      });

      const shell = targetAccessor.get(shellExecutorResource);
      const result = await shell.execute(
        effectiveCtx,
        buildShellExecArgs({
          command,
          name: "bash",
          workingDirectory: "/",
          toolCallId: "ogbs-bootstrap-browser-driver",
          timeoutMs: 20_000,
        }),
      );

      if (result?.result?.case !== "success" || result.result.value?.exitCode !== 0) {
        const exitDetail =
          result?.result?.case === "success"
            ? `exit ${String(result.result.value?.exitCode)}: ${String(result.result.value?.stderr ?? "").trim()}`
            : String(result?.result?.case ?? "unknown");
        throw new Error(`520daed browser driver bootstrap failed on worker "${this.worker.workerId}" (${exitDetail})`);
      }

      this.browserDriverBootstrapped = true;
    })();

    this.browserDriverBootstrapInFlight = bootstrapTask;
    try {
      await bootstrapTask;
    } finally {
      if (this.browserDriverBootstrapInFlight === bootstrapTask) {
        this.browserDriverBootstrapInFlight = undefined;
      }
    }
  }

  /**
   * Uploads file bytes over `:1337` while intercepting `e4c9fc7`'s stripped browser-driver
   * placeholder upload so `SandBrowserDriver.ensureUploaded()` triggers idempotent `520daed`
   * driver bootstrap instead of overwriting the materialized driver with an empty comment.
   */
  override async uploadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    data: Uint8Array,
  ): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "uploadFile");
    const resolvedPath = resolveRemoteBoxPath(boxPath);

    if (resolvedPath === SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH) {
      await this.withSeatAssignmentsLock(() => {
        this.writeLocalSeatAssignmentsRaw(data);
      });
      return;
    }

    if (
      resolvedPath === E4C9FC7_BROWSER_DRIVER_BOX_PATH &&
      isStrippedBrowserDriverPlaceholder(data)
    ) {
      const connection = await this.ensureReady(effectiveCtx, agentId);
      await this.ensureBrowserDriverBootstrapped(
        effectiveCtx,
        connection.remoteAccessor as ExecutorResourceAccessor | undefined,
      );
      return;
    }

    await super.uploadFile(effectiveCtx, agentId, resolvedPath, data);
  }

  /**
   * Intercepts `SharedDesktopSandBox` seat-table CAS writes on `/home/box/.sand-window-assignments.json`
   * so seat assignments persist atomically inside Host-A's isolated `cursorDataDir`
   * (`window-assignments-<workerId>.json`), never polluting `/home/box/.sand-window-assignments.json`
   * on Host A or colliding with container-internal desktop viewer state.
   */
  public async compareAndSetFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    expected: { kind: "absent" } | { kind: "sha256"; sha256: string },
    data: Uint8Array,
  ): Promise<boolean> {
    const effectiveCtx = ensureSandContext(ctx, "compareAndSetFile");
    const resolvedPath = resolveRemoteBoxPath(boxPath);

    if (resolvedPath === SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH) {
      return await this.withSeatAssignmentsLock(() => {
        const current = this.readLocalSeatAssignmentsRaw();
        const currentSha =
          current === undefined
            ? undefined
            : crypto.createHash("sha256").update(current).digest("hex");

        if (expected?.kind === "absent") {
          if (currentSha !== undefined) {
            return false;
          }
        } else if (expected?.kind === "sha256") {
          if (currentSha === undefined || currentSha !== expected.sha256) {
            return false;
          }
        } else {
          return false;
        }

        this.writeLocalSeatAssignmentsRaw(data);
        return true;
      });
    }

    return await (LoopbackSandBox.prototype as any).compareAndSetFile.call(
      this,
      effectiveCtx,
      agentId,
      resolvedPath,
      expected,
      data,
    );
  }

  /**
   * Lexical POSIX protected-path guard for decoupled remote containers (zero Host-A `realpath`
   * or local disk inspection).
   */
  override async assertFileReadAllowed(boxPath: string): Promise<void> {
    const resolvedPath = resolveRemoteBoxPath(boxPath);
    const protectedRoots: readonly string[] = Array.isArray((this as any).protectedBoxPaths)
      ? ((this as any).protectedBoxPaths as string[])
      : [];

    for (const root of protectedRoots) {
      if (typeof root !== "string" || root.trim().length === 0) {
        continue;
      }
      if (
        isPosixPathWithin(root, resolvedPath) &&
        !isModelReadablePosixStorePath(root, resolvedPath)
      ) {
        throw await createSandProtectedPathError(
          `Access to protected sandbox path "${resolvedPath}" is not permitted`,
        );
      }
    }
  }

  /**
   * Streams remote container file bytes strictly over `:1337` `readExecutorResource` (falling back
   * to `:1337` `shellExecutorResource` base64 transfer for arbitrary binary or >50KB truncated files)
   * without ever reading Host-A's local filesystem. Enforces `opts?.maxBytes` and `assertFileReadAllowed`.
   */
  override async downloadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    options?: { maxBytes?: number },
  ): Promise<Buffer> {
    const effectiveCtx = ensureSandContext(ctx, "downloadFile");
    const resolvedPath = resolveRemoteBoxPath(boxPath);
    await this.assertFileReadAllowed(resolvedPath);

    const maxBytes = options?.maxBytes;
    if (maxBytes !== undefined) {
      if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes < 0) {
        throw new Error(`Invalid downloadFile maxBytes option: ${String(maxBytes)}`);
      }
    }

    if (resolvedPath === SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH) {
      const bytes = await this.withSeatAssignmentsLock(() => this.readLocalSeatAssignmentsRaw());
      if (bytes === undefined) {
        throw await createBoxFileUnreadableError(
          `download from box ${resolvedPath} failed (file missing)`,
        );
      }
      if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
        throw await createBoxFileTooLargeError(
          `download from box ${resolvedPath} refused: ${bytes.byteLength} bytes is over the ${maxBytes}-byte limit`,
        );
      }
      return bytes;
    }

    const hostSkill =
      resolveHostManagedSkillFilePath(resolvedPath, this.hostCursorDataDir) ??
      resolveHostUserSkillFilePath(resolvedPath, this.hostCursorDataDir);
    if (hostSkill !== undefined) {
      const bytes = fs.readFileSync(hostSkill.hostFilePath);
      if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
        throw await createBoxFileTooLargeError(
          `download from box ${resolvedPath} refused: ${bytes.byteLength} bytes is over the ${maxBytes}-byte limit`,
        );
      }
      return bytes;
    }

    const connection = await this.ensureReady(effectiveCtx, agentId);
    const remoteAccessor = connection.remoteAccessor as ExecutorResourceAccessor;
    const ext = path.posix.extname(resolvedPath).toLowerCase();
    const bypassTextReadExecutor = new Set<string>([
      ".pdf",
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".webp",
      ".bmp",
      ".ico",
      ".tiff",
      ".mp4",
      ".webm",
      ".mov",
      ".avi",
      ".mp3",
      ".wav",
      ".ogg",
      ".flac",
      ".zip",
      ".gz",
      ".tgz",
      ".tar",
      ".bz2",
      ".xz",
      ".7z",
      ".rar",
      ".docx",
      ".xlsx",
      ".pptx",
      ".odt",
      ".ipynb",
      ".wasm",
      ".woff",
      ".woff2",
      ".ttf",
      ".otf",
      ".eot",
      ".parquet",
      ".arrow",
      ".onnx",
      ".pt",
      ".pth",
      ".safetensors",
      ".sqlite",
    ]).has(ext);

    if (!bypassTextReadExecutor) {
      const readExecutor = remoteAccessor.get(readExecutorResource);
      const readResult = await readExecutor.execute(effectiveCtx, {
        path: resolvedPath,
        toolCallId: `ogbs-download-${Date.now()}`,
      });

      const resultCase: string | undefined = readResult?.result?.case;

      if (resultCase === "fileNotFound") {
        throw await createBoxFileUnreadableError(
          `download from box ${resolvedPath} failed (file missing)`,
        );
      }

      if (resultCase === "permissionDenied" || resultCase === "rejected") {
        const detail =
          readResult?.result?.value?.reason ??
          readResult?.result?.value?.error ??
          resultCase;
        throw await createBoxFileUnreadableError(
          `download from box ${resolvedPath} refused (${String(detail)})`,
        );
      }

      if (resultCase === "success") {
        const val = readResult.result.value;
        const reportedSize = Number(val?.sizeBytes ?? val?.fileSize ?? 0);
        if (maxBytes !== undefined && Number.isFinite(reportedSize) && reportedSize > maxBytes) {
          throw await createBoxFileTooLargeError(
            `download from box ${resolvedPath} refused: ${reportedSize} bytes is over the ${maxBytes}-byte limit`,
          );
        }

        if (val?.truncated !== true) {
          if (val?.output?.case === "data") {
            const bytes = Buffer.from(val.output.value as Uint8Array);
            if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
              throw await createBoxFileTooLargeError(
                `download from box ${resolvedPath} refused: ${bytes.byteLength} bytes is over the ${maxBytes}-byte limit`,
              );
            }
            if (!Number.isFinite(reportedSize) || reportedSize <= 0 || bytes.byteLength === reportedSize) {
              return bytes;
            }
          }

          if (val?.output?.case === "content") {
            const bytes = Buffer.from(String(val.output.value ?? ""), "utf8");
            if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
              throw await createBoxFileTooLargeError(
                `download from box ${resolvedPath} refused: ${bytes.byteLength} bytes is over the ${maxBytes}-byte limit`,
              );
            }
            if (!Number.isFinite(reportedSize) || reportedSize <= 0 || bytes.byteLength === reportedSize) {
              return bytes;
            }
          }

          if (val?.output?.case === undefined && reportedSize === 0) {
            return Buffer.alloc(0);
          }
        }
      }
    }

    // Fallback for binary/document extensions (e.g. `.pdf`), `invalidFile`/`error`, or `truncated === true`:
    // transfer exact raw bytes over `:1337` shellExecutorResource with pre-transfer byte-size check.
    return await this.downloadRawBytesViaShellFallback(
      effectiveCtx,
      remoteAccessor,
      resolvedPath,
      maxBytes,
    );
  }

  private async downloadRawBytesViaShellFallback(
    ctx: SandContext,
    accessor: ExecutorResourceAccessor,
    resolvedPath: string,
    maxBytes?: number,
  ): Promise<Buffer> {
    const quoted = shellSingleQuote(resolvedPath);
    const maxCheck =
      maxBytes !== undefined
        ? `sz="$(wc -c < ${quoted})" || exit 44; if [ "$sz" -gt ${Math.floor(maxBytes)} ]; then printf '%s' "$sz" >&2; exit 45; fi; `
        : "";
    const script = `if [ ! -f ${quoted} ]; then exit 44; fi; ${maxCheck}base64 < ${quoted}`;

    const shell = accessor.get(shellExecutorResource);
    const res = await shell.execute(
      ctx,
      buildShellExecArgs({
        command: `bash -lc ${shellSingleQuote(script)}`,
        name: "bash",
        workingDirectory: "/",
        toolCallId: "ogbs-download-binary-fallback",
        timeoutMs: 30_000,
      }),
    );

    if (res?.result?.case !== "success") {
      throw await createBoxFileUnreadableError(
        `download from box ${resolvedPath} failed (${String(res?.result?.case ?? "unknown")})`,
      );
    }

    const { exitCode, stdout, stderr } = res.result.value as {
      exitCode: number;
      stdout: string;
      stderr: string;
    };

    if (exitCode === 44) {
      throw await createBoxFileUnreadableError(
        `download from box ${resolvedPath} failed (file missing)`,
      );
    }
    if (exitCode === 45) {
      const actualBytes = Number.parseInt(String(stderr ?? "").trim(), 10);
      const sizeLabel = Number.isFinite(actualBytes) ? String(actualBytes) : "file";
      throw await createBoxFileTooLargeError(
        `download from box ${resolvedPath} refused: ${sizeLabel} bytes is over the ${String(maxBytes)}-byte limit`,
      );
    }
    if (exitCode !== 0) {
      throw await createBoxFileUnreadableError(
        `download from box ${resolvedPath} failed (exit ${exitCode}: ${String(stderr ?? "").trim()})`,
      );
    }

    const cleanedB64 = String(stdout ?? "").replace(/\s+/g, "");
    const decoded = cleanedB64.length === 0 ? Buffer.alloc(0) : Buffer.from(cleanedB64, "base64");
    if (maxBytes !== undefined && decoded.byteLength > maxBytes) {
      throw await createBoxFileTooLargeError(
        `download from box ${resolvedPath} refused: ${decoded.byteLength} bytes is over the ${maxBytes}-byte limit`,
      );
    }
    return decoded;
  }

  /**
   * Reads `/tmp/sand-window-tokens.d/<display>` over `:1337` `readExecutorResource` and updates
   * the in-memory `display -> windowOwnerToken` cache.
   */
  private async readRemoteWindowOwnerToken(
    ctx: SandContext,
    accessor: ExecutorResourceAccessor,
    display: number,
  ): Promise<string | undefined> {
    const tokenPath = path.posix.join(this.remoteWindowTokenDir, String(display));
    try {
      const readRes = await accessor.get(readExecutorResource).execute(ctx, {
        path: tokenPath,
        toolCallId: `ogbs-read-window-token-${display}`,
      });
      if (readRes?.result?.case !== "success") {
        return undefined;
      }
      const output = readRes.result.value?.output;
      const rawText =
        output?.case === "content"
          ? String(output.value ?? "")
          : output?.case === "data"
            ? Buffer.from(output.value as Uint8Array).toString("utf8")
            : "";
      const token = rawText.trim();
      if (token.length > 0) {
        this.setForkWindowOwnerToken(display, token);
        return token;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private assertValidForkWindowScriptInputs(windowIndex: number, ownerToken?: string): void {
    if (!Number.isInteger(windowIndex) || windowIndex < FIRST_FORK_WINDOW_INDEX) {
      throw new Error(`Invalid fork windowIndex: ${String(windowIndex)}`);
    }
    if (!POSIX_SAFE_PATH_PATTERN.test(this.remoteWindowTokenDir)) {
      throw new Error(`Unsafe remoteWindowTokenDir: ${this.remoteWindowTokenDir}`);
    }
    if (ownerToken !== undefined && !WINDOW_OWNER_TOKEN_PATTERN.test(ownerToken)) {
      throw new Error(`Malformed fork window owner token for display :${windowIndex}`);
    }
  }

  private buildAtomicTokenBindSnippet(windowIndex: number, ownerToken: string): string {
    const tokenDir = this.remoteWindowTokenDir;
    const tmpTokenFile = `${tokenDir}/.${windowIndex}.ogbs.$$`;
    const destTokenFile = `${tokenDir}/${windowIndex}`;
    const boundFile = `${WINDOW_LOCK_DIR}/${windowIndex}.bound`;
    return (
      `mkdir -p ${tokenDir} && ` +
      `printf '%s' '${ownerToken}' > ${tmpTokenFile} && ` +
      `mv -f ${tmpTokenFile} ${destTokenFile} && ` +
      `{ { read -r up _ </proc/uptime && printf '%s' "\${up%.*}" > ${boundFile}; } 2>/dev/null || rm -f ${boundFile}; }`
    );
  }

  private buildReconciledStartWindowCommand(
    windowIndex: number,
    ownerToken: string,
    opts?: { forceReap?: boolean },
  ): string {
    this.assertValidForkWindowScriptInputs(windowIndex, ownerToken);
    const lockFile = `${WINDOW_LOCK_DIR}/${windowIndex}`;
    const reapFile = `${WINDOW_LOCK_DIR}/${windowIndex}.reap`;
    const execPort = FORK_EXEC_DAEMON_PORT_BASE + windowIndex;
    const atomicBind = this.buildAtomicTokenBindSnippet(windowIndex, ownerToken);
    const stopAndWait =
      `xp="$(tr -dc 0-9 2>/dev/null < /tmp/.X${windowIndex}-lock)"; ` +
      `setpriv --pdeathsig KILL -- /usr/local/bin/stop-window ${windowIndex} 9>&-; ` +
      `if [ -n "$xp" ]; then for _ in $(seq 1 50); do kill -0 "$xp" 2>/dev/null || break; sleep 0.1; done; fi`;
    const lockHeader =
      `mkdir -p ${WINDOW_LOCK_DIR} && exec 9>>${lockFile} && ` +
      `flock -w ${WINDOW_LOCK_WAIT_SECONDS} 9 || exit ${WINDOW_LOCK_BUSY_EXIT_CODE}; `;

    if (opts?.forceReap === true) {
      return (
        lockHeader +
        `: > ${reapFile}; { ${stopAndWait}; } >/dev/null 2>&1; ` +
        `${atomicBind} && rm -f ${reapFile} && ` +
        `setpriv --pdeathsig KILL -- /usr/local/bin/start-window ${windowIndex} ${ownerToken} 9>&-`
      );
    }

    const killOrphanDaemonIfXDead =
      `if ! xdpyinfo -display :${windowIndex} >/dev/null 2>&1; then ` +
      `for p in $(ss -lptnH "sport = :${execPort}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u); do kill -9 "$p" 2>/dev/null || true; done; ` +
      `fi`;

    return (
      lockHeader +
      `if [ -e ${reapFile} ]; then { ${stopAndWait}; } >/dev/null 2>&1; rm -f ${reapFile}; fi; ` +
      `${killOrphanDaemonIfXDead}; ` +
      `${atomicBind} && ` +
      `setpriv --pdeathsig KILL -- /usr/local/bin/start-window ${windowIndex} ${ownerToken} 9>&-`
    );
  }

  private buildReconciledStopWindowCommand(windowIndex: number): string {
    this.assertValidForkWindowScriptInputs(windowIndex);
    const lockFile = `${WINDOW_LOCK_DIR}/${windowIndex}`;
    const boundFile = `${WINDOW_LOCK_DIR}/${windowIndex}.bound`;
    const reapFile = `${WINDOW_LOCK_DIR}/${windowIndex}.reap`;
    return (
      `mkdir -p ${WINDOW_LOCK_DIR} && exec 9>>${lockFile} && ` +
      `flock -w ${WINDOW_LOCK_WAIT_SECONDS} 9 || exit ${WINDOW_LOCK_BUSY_EXIT_CODE}; ` +
      `xp="$(tr -dc 0-9 2>/dev/null < /tmp/.X${windowIndex}-lock)"; ` +
      `setpriv --pdeathsig KILL -- /usr/local/bin/stop-window ${windowIndex} 9>&-; sx=$?; ` +
      `if [ -n "$xp" ]; then for _ in $(seq 1 50); do kill -0 "$xp" 2>/dev/null || break; sleep 0.1; done; fi; ` +
      `rm -f ${boundFile} ${reapFile}; exit "$sx"`
    );
  }

  private async bindRemoteWindowOwnerToken(
    ctx: SandContext,
    accessor: ExecutorResourceAccessor,
    windowIndex: number,
    ownerToken: string,
  ): Promise<void> {
    this.assertValidForkWindowScriptInputs(windowIndex, ownerToken);
    const lockFile = `${WINDOW_LOCK_DIR}/${windowIndex}`;
    const command =
      `mkdir -p ${WINDOW_LOCK_DIR} && exec 9>>${lockFile} && ` +
      `flock -w ${WINDOW_LOCK_WAIT_SECONDS} 9 || exit ${WINDOW_LOCK_BUSY_EXIT_CODE}; ` +
      this.buildAtomicTokenBindSnippet(windowIndex, ownerToken);
    const shell = accessor.get(shellExecutorResource);
    const res = await shell.execute(
      ctx,
      buildShellExecArgs({
        command,
        name: "bind-window-token",
        workingDirectory: "/workspace",
        toolCallId: `ogbs-bind-window-token-${windowIndex}`,
        timeoutMs: 15_000,
      }),
    );
    if (res?.result?.case === "success" && res.result.value?.exitCode === 0) {
      this.setForkWindowOwnerToken(windowIndex, ownerToken);
    }
  }

  private async startOrReconcileForkWindow(
    ctx: SandContext,
    primaryAccessor: ExecutorResourceAccessor,
    windowIndex: number,
    ownerToken: string,
    opts?: {
      forceReap?: boolean;
      newSeat?: boolean;
      seatTablePath?: string;
    },
  ): Promise<void> {
    if (this.hasCustomRunStartWindow) {
      await (this as any).runStartWindow(ctx, primaryAccessor, windowIndex, ownerToken, {
        newSeat: opts?.newSeat === true,
        seatTablePath:
          opts?.seatTablePath === SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH
            ? undefined
            : opts?.seatTablePath,
      });
      return;
    }

    const command = this.buildReconciledStartWindowCommand(windowIndex, ownerToken, {
      forceReap: opts?.forceReap === true,
    });
    const shell = primaryAccessor.get(shellExecutorResource);
    const result = await shell.execute(
      ctx,
      buildShellExecArgs({
        command,
        name: "start-window",
        workingDirectory: "/workspace",
        toolCallId: "sand-start-window",
        timeoutMs: WINDOW_SCRIPT_TIMEOUT_MS,
      }),
    );
    if (result?.result?.case !== "success") {
      throw new Error(`start-window failed (${String(result?.result?.case ?? "unknown")})`);
    }
    const { exitCode, stderr } = result.result.value as { exitCode: number; stderr?: string };
    if (exitCode !== 0) {
      throw new Error(
        `start-window exited ${exitCode} on display :${windowIndex}: ${String(stderr ?? "").trim()}`,
      );
    }
  }

  private async reconcileForkWindowOwnerTokenOnMismatch(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    expectedOwnerToken: string | undefined,
  ): Promise<string | undefined> {
    const existingTask = this.forkReconcileInFlight.get(windowIndex);
    if (existingTask !== undefined) {
      return await existingTask;
    }

    const task = (async (): Promise<string | undefined> => {
      const primary = await this.ensureReady(ctx, agentId);
      const primaryAccessor = primary.remoteAccessor as ExecutorResourceAccessor;
      const remoteToken = await this.readRemoteWindowOwnerToken(ctx, primaryAccessor, windowIndex);
      const targetToken =
        expectedOwnerToken ??
        remoteToken ??
        this.forkWindowOwnerTokens.get(windowIndex) ??
        crypto.randomUUID();

      try {
        await this.startOrReconcileForkWindow(ctx, primaryAccessor, windowIndex, targetToken, {
          forceReap: false,
        });
        const verifiedToken =
          (await this.readRemoteWindowOwnerToken(ctx, primaryAccessor, windowIndex)) ??
          targetToken;
        const alignedToken = expectedOwnerToken ?? verifiedToken;
        if (verifiedToken !== alignedToken) {
          await this.bindRemoteWindowOwnerToken(ctx, primaryAccessor, windowIndex, alignedToken);
        }
        this.setForkWindowOwnerToken(windowIndex, alignedToken);
        const probeEp = this.forkRouterEndpoint(windowIndex, alignedToken);
        await (this as any).waitUntilReady(ctx, probeEp, this.forkReadyTimeoutMs);
        await this.ensureForkWindowBrowserCdpReadyBestEffort(ctx, primaryAccessor, windowIndex, {
          force: true,
        });
        return alignedToken;
      } catch {
        await this.startOrReconcileForkWindow(ctx, primaryAccessor, windowIndex, targetToken, {
          forceReap: true,
        });
        const verifiedRetry =
          (await this.readRemoteWindowOwnerToken(ctx, primaryAccessor, windowIndex)) ??
          targetToken;
        const alignedRetry = expectedOwnerToken ?? verifiedRetry;
        if (verifiedRetry !== alignedRetry) {
          await this.bindRemoteWindowOwnerToken(ctx, primaryAccessor, windowIndex, alignedRetry);
        }
        this.setForkWindowOwnerToken(windowIndex, alignedRetry);
        const probeEp = this.forkRouterEndpoint(windowIndex, alignedRetry);
        await (this as any).waitUntilReady(
          ctx,
          probeEp,
          Math.max(this.forkReadyTimeoutMs, DEFAULT_PRIMARY_READY_TIMEOUT_MS),
        );
        await this.ensureForkWindowBrowserCdpReadyBestEffort(ctx, primaryAccessor, windowIndex, {
          force: true,
        });
        return alignedRetry;
      }
    })();

    this.forkReconcileInFlight.set(windowIndex, task);
    try {
      return await task;
    } finally {
      if (this.forkReconcileInFlight.get(windowIndex) === task) {
        this.forkReconcileInFlight.delete(windowIndex);
      }
    }
  }

  private attachSelfHealingExecManager(
    accessor: ExecutorResourceAccessor,
    agentId: string,
    windowIndex: number,
    expectedOwnerToken: string | undefined,
  ): ExecutorResourceAccessor {
    const baseManager = (accessor as any)?.remoteExecManager;
    if (!baseManager || typeof baseManager.createExecInstance !== "function") {
      return accessor;
    }
    if ((baseManager as any).__ogbsSelfHealingWrapped === true) {
      return accessor;
    }

    const self = this;
    const wrappedManager = {
      __ogbsSelfHealingWrapped: true,
      async *createExecInstance(
        execCtx: SandContext,
        argsSerializer: (id: number) => unknown,
      ): AsyncGenerator<unknown> {
        let yieldedAny = false;
        try {
          for await (const msg of baseManager.createExecInstance(execCtx, argsSerializer)) {
            yieldedAny = true;
            yield msg;
          }
          return;
        } catch (err) {
          if (yieldedAny || !isOwnerTokenMismatchError(err)) {
            throw err;
          }
        }

        await self.reconcileForkWindowOwnerTokenOnMismatch(
          ensureSandContext(execCtx, "forkExecSelfHeal"),
          agentId,
          windowIndex,
          expectedOwnerToken,
        );
        for await (const msg of baseManager.createExecInstance(execCtx, argsSerializer)) {
          yield msg;
        }
      },
    };

    (accessor as any).remoteExecManager = wrappedManager;
    return accessor;
  }

  /**
   * Lists `/tmp/sand-window-tokens.d/*` remotely over `:1337` `lsExecutorResource`, reads and caches
   * each valid secondary display's `windowOwnerToken` (`display >= 2`), and never touches Host-A `/tmp`.
   */
  override async listBoundForkWindows(): Promise<number[]> {
    const ctx = createDetachedSandContext("listBoundForkWindows");
    const endpoint = this.primaryEndpoint();
    const accessor = (((this as any).createRemoteAccessor?.(endpoint) ??
      createBoxRemoteResourceAccessor(endpoint)) as ExecutorResourceAccessor);

    let lsResult: any;
    try {
      lsResult = await accessor.get(lsExecutorResource).execute(ctx, {
        path: this.remoteWindowTokenDir,
        toolCallId: "ogbs-list-window-tokens",
        timeoutMs: 5_000,
      });
    } catch {
      return [];
    }

    if (lsResult?.result?.case !== "success") {
      return [];
    }

    const root = lsResult.result.value?.directoryTreeRoot;
    const files: Array<{ name?: string }> = Array.isArray(root?.childrenFiles)
      ? root.childrenFiles
      : [];

    const maxWin = this.maxWindows();
    const candidateDisplays = files
      .map((f) => (typeof f?.name === "string" ? f.name.trim() : ""))
      .filter((name) => /^\d+$/.test(name))
      .map((name) => Number.parseInt(name, 10))
      .filter((num) => num >= FIRST_FORK_WINDOW_INDEX && num <= maxWin)
      .sort((a, b) => a - b);

    const activeDisplays: number[] = [];
    await runConcurrentWithLimit(
      candidateDisplays,
      FORK_ENV_PUSH_CONCURRENCY,
      async (display) => {
        const token = await this.readRemoteWindowOwnerToken(ctx, accessor, display);
        if (token !== undefined) {
          activeDisplays.push(display);
        } else {
          this.forkWindowOwnerTokens.delete(display);
        }
      },
    );

    const activeSet = new Set(activeDisplays);
    for (const cachedDisplay of [...this.forkWindowOwnerTokens.keys()]) {
      if (!activeSet.has(cachedDisplay)) {
        this.forkWindowOwnerTokens.delete(cachedDisplay);
      }
    }

    return activeDisplays.sort((a, b) => a - b);
  }

  /**
   * Ensures desktop window `windowIndex`:
   * - `windowIndex < 2` (primary `:1`): routes over `:1337` (`primaryEndpoint()`).
   * - `windowIndex >= 2` (forked display): ensures remote window & `/tmp/sand-window-tokens.d/<display>`
   *   owner token are ready over `:1337`, then connects to `worker.windowRouterPort` (`:1339`) carrying
   *   `x-sand-display`, `x-sand-window-owner`, AND `x-exec-daemon-peer-token`.
   */
  override async ensureWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    options?: EnsureWindowOptions,
  ): Promise<SandBoxWindow> {
    const effectiveCtx = ensureSandContext(ctx, "ensureWindow");

    if (windowIndex < FIRST_FORK_WINDOW_INDEX) {
      const primary = await this.ensureReady(effectiveCtx, agentId);
      await this.ensureForkWindowBrowserCdpReadyBestEffort(
        effectiveCtx,
        primary.remoteAccessor as ExecutorResourceAccessor,
        DEFAULT_PRIMARY_WINDOW_INDEX,
      );
      return {
        windowIndex: DEFAULT_PRIMARY_WINDOW_INDEX,
        computerUse: primary.remoteAccessor,
        vncUrl: primary.vncUrl,
        mcp: this.buildWindowMcpHost(this.primaryEndpoint()),
      };
    }

    const windowConnections: Map<string, any> = (this as any).windowConnections;
    const cacheKey = `${agentId}#${windowIndex}`;
    const requestedOwnerToken =
      typeof options?.ownerToken === "string" && options.ownerToken.trim().length > 0
        ? options.ownerToken.trim()
        : undefined;
    const cached = windowConnections.get(cacheKey);
    const expectedCachedOwner =
      requestedOwnerToken ?? this.forkWindowOwnerTokens.get(windowIndex);

    if (
      cached !== undefined &&
      expectedCachedOwner !== undefined &&
      cached.ownerToken === expectedCachedOwner &&
      (await (this as any).pingBox(effectiveCtx, cached.endpoint))
    ) {
      const lastVerified = this.verifiedCdpReadyAtMs.get(windowIndex) ?? 0;
      if (Date.now() - lastVerified >= CDP_READY_RECHECK_TTL_MS) {
        const primaryAccessor = (((this as any).createRemoteAccessor?.(this.primaryEndpoint()) ??
          createBoxRemoteResourceAccessor(this.primaryEndpoint())) as ExecutorResourceAccessor);
        await this.ensureForkWindowBrowserCdpReadyBestEffort(
          effectiveCtx,
          primaryAccessor,
          windowIndex,
        );
      }
      return (this as any).reportWindowShells(effectiveCtx, cached.window);
    }

    windowConnections.delete(cacheKey);
    if (typeof (options as any)?.beforeStart === "function") {
      await (options as any).beforeStart();
    }

    const primary = await this.ensureReady(effectiveCtx, agentId);
    const primaryAccessor = primary.remoteAccessor as ExecutorResourceAccessor;

    // Pre-read remote `/tmp/sand-window-tokens.d/<windowIndex>` over `:1337` so an already-bound
    // display's token is adopted when `options.ownerToken` is omitted, or aligned cleanly when
    // `SharedDesktopSandBox` supplies its authoritative `requestedOwnerToken`.
    const preExistingRemoteToken = await this.readRemoteWindowOwnerToken(
      effectiveCtx,
      primaryAccessor,
      windowIndex,
    );
    const targetOwnerToken =
      requestedOwnerToken ??
      preExistingRemoteToken ??
      this.forkWindowOwnerTokens.get(windowIndex) ??
      crypto.randomUUID();

    let resolvedOwnerToken: string | undefined;
    let routerEndpoint: BoxTransportEndpoint;

    try {
      await this.startOrReconcileForkWindow(
        effectiveCtx,
        primaryAccessor,
        windowIndex,
        targetOwnerToken,
        {
          forceReap: false,
          newSeat: (options as any)?.newSeat === true,
          seatTablePath: (options as any)?.seatTablePath,
        },
      );

      const remoteOwnerToken = await this.readRemoteWindowOwnerToken(
        effectiveCtx,
        primaryAccessor,
        windowIndex,
      );
      if (
        requestedOwnerToken !== undefined &&
        remoteOwnerToken !== undefined &&
        remoteOwnerToken !== requestedOwnerToken
      ) {
        await this.bindRemoteWindowOwnerToken(
          effectiveCtx,
          primaryAccessor,
          windowIndex,
          requestedOwnerToken,
        );
        resolvedOwnerToken = requestedOwnerToken;
      } else {
        resolvedOwnerToken =
          (requestedOwnerToken ?? remoteOwnerToken) ??
          this.forkWindowOwnerTokens.get(windowIndex) ??
          targetOwnerToken;
      }

      this.setForkWindowOwnerToken(windowIndex, resolvedOwnerToken);
      routerEndpoint = this.forkRouterEndpoint(windowIndex, resolvedOwnerToken);
      await (this as any).waitUntilReady(effectiveCtx, routerEndpoint, this.forkReadyTimeoutMs);
    } catch {
      // Self-heal fallback: clean reap + fresh start of orphaned/wedged fork display and retry once.
      await this.startOrReconcileForkWindow(
        effectiveCtx,
        primaryAccessor,
        windowIndex,
        targetOwnerToken,
        {
          forceReap: true,
          newSeat: true,
          seatTablePath: (options as any)?.seatTablePath,
        },
      );

      const remoteRetryToken = await this.readRemoteWindowOwnerToken(
        effectiveCtx,
        primaryAccessor,
        windowIndex,
      );
      if (
        requestedOwnerToken !== undefined &&
        remoteRetryToken !== undefined &&
        remoteRetryToken !== requestedOwnerToken
      ) {
        await this.bindRemoteWindowOwnerToken(
          effectiveCtx,
          primaryAccessor,
          windowIndex,
          requestedOwnerToken,
        );
        resolvedOwnerToken = requestedOwnerToken;
      } else {
        resolvedOwnerToken = requestedOwnerToken ?? remoteRetryToken ?? targetOwnerToken;
      }

      this.setForkWindowOwnerToken(windowIndex, resolvedOwnerToken);
      routerEndpoint = this.forkRouterEndpoint(windowIndex, resolvedOwnerToken);
      await (this as any).waitUntilReady(
        effectiveCtx,
        routerEndpoint,
        Math.max(this.forkReadyTimeoutMs, DEFAULT_PRIMARY_READY_TIMEOUT_MS),
      );
    }

    await this.ensureForkWindowBrowserCdpReadyBestEffort(
      effectiveCtx,
      primaryAccessor,
      windowIndex,
      { force: true },
    );

    const createAccessor = (ep: BoxTransportEndpoint): ExecutorResourceAccessor =>
      (((this as any).createRemoteAccessor?.(ep) ??
        createBoxRemoteResourceAccessor(ep)) as ExecutorResourceAccessor);

    const rawRouterAccessor = this.attachSelfHealingExecManager(
      createAccessor(routerEndpoint),
      agentId,
      windowIndex,
      requestedOwnerToken,
    );
    const protectedRouterAccessor = (this.wrapRemoteAccessorWithHostSkills(
      ((this as any).protectRemoteAccessor?.(rawRouterAccessor) ??
        rawRouterAccessor) as ExecutorResourceAccessor,
    ) ?? rawRouterAccessor) as ExecutorResourceAccessor;

    const wsQuery = `websockify?token=${encodeURIComponent(String(windowIndex))}`;
    const forkWindow: SandBoxWindow = {
      windowIndex,
      computerUse: protectedRouterAccessor,
      vncUrl: `${this.worker.forkVncBaseUrl}/vnc.html?path=${encodeURIComponent(wsQuery)}`,
      mcp: this.buildWindowMcpHost(routerEndpoint, {
        agentId,
        windowIndex,
        expectedOwnerToken: requestedOwnerToken,
      }),
    };

    windowConnections.set(cacheKey, {
      window: forkWindow,
      endpoint: routerEndpoint,
      ownerToken: resolvedOwnerToken,
    });

    return (this as any).reportWindowShells
      ? (this as any).reportWindowShells(effectiveCtx, forkWindow)
      : forkWindow;
  }

  private async ensureForkWindowBrowserCdpReadyBestEffort(
    ctx: SandContext,
    primaryAccessor: ExecutorResourceAccessor,
    windowIndex: number,
    options?: { force?: boolean },
  ): Promise<void> {
    if (options?.force !== true) {
      const lastVerified = this.verifiedCdpReadyAtMs.get(windowIndex) ?? 0;
      if (Date.now() - lastVerified < CDP_READY_RECHECK_TTL_MS) {
        return;
      }
    }
    const cdpPort = 9222 + windowIndex;
    const profileDir =
      windowIndex >= FIRST_FORK_WINDOW_INDEX
        ? `/home/box/chrome-profile/Fork-${windowIndex}`
        : "/home/box/chrome-profile";
    const xdgDir =
      windowIndex >= FIRST_FORK_WINDOW_INDEX
        ? `/tmp/xdg-runtime-box-${windowIndex}`
        : "/tmp/xdg-runtime-box";
    try {
      const shell = primaryAccessor.get(shellExecutorResource);
      if (!shell || typeof shell.execute !== "function") {
        return;
      }
      const script = [
        'if [ ! -d /workspace ]; then mkdir -p /workspace 2>/dev/null || sudo -n mkdir -p /workspace 2>/dev/null || true; if id box >/dev/null 2>&1; then chown box:box /workspace 2>/dev/null || sudo -n chown box:box /workspace 2>/dev/null || true; fi; fi',
        "cdp_ok() {",
        "  if command -v curl >/dev/null 2>&1; then",
        `    curl -fsS --max-time 1 http://127.0.0.1:${cdpPort}/json/version >/dev/null 2>&1`,
        "  elif command -v node >/dev/null 2>&1; then",
        `    node -e 'fetch("http://127.0.0.1:${cdpPort}/json/version").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1`,
        "  else",
        "    return 1",
        "  fi",
        "}",
        "if cdp_ok; then exit 0; fi",
        `if [ ! -e /tmp/.X11-unix/X${windowIndex} ] && ! xdpyinfo -display :${windowIndex} >/dev/null 2>&1; then exit 0; fi`,
        "if [ ! -x /usr/local/bin/box-chrome ] && { [ -x /opt/google/chrome/chrome ] || [ -x /usr/local/bin/start-desktop.sh ]; }; then",
        "  for w in $(seq 1 50); do [ -x /usr/local/bin/box-chrome ] || cdp_ok && break; sleep 0.1; done",
        "fi",
        "if ! cdp_ok && [ -x /usr/local/bin/box-chrome ]; then",
        `  SAND_BOX_CDP_PORT_BASE=9222 SAND_CHROME_REMOTE_DEBUG_PORT=${cdpPort} DISPLAY=:${windowIndex} /usr/local/bin/box-chrome --sand-prepare >/tmp/ogbs-box-chrome-prepare-${windowIndex}.log 2>&1 || true`,
        "fi",
        "if ! cdp_ok; then",
        '  CHROME_BIN=""',
        "  for cand in /opt/google/chrome/chrome /usr/bin/google-chrome-stable /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser; do",
        '    if [ -x "$cand" ]; then CHROME_BIN="$cand"; break; fi',
        "  done",
        '  if [ -n "$CHROME_BIN" ]; then',
        `    mkdir -p ${profileDir} ${xdgDir} 2>/dev/null || true`,
        `    if [ "$(id -u)" = "0" ] && id box >/dev/null 2>&1; then chown -R box:box ${profileDir} ${xdgDir} 2>/dev/null || true; chmod 700 ${profileDir} ${xdgDir} 2>/dev/null || true; fi`,
        '    if [ "$(id -u)" = "0" ] && id box >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1; then',
        `      setsid nohup runuser -u box -- env -u TZ DISPLAY=:${windowIndex} HOME=/home/box XDG_RUNTIME_DIR=${xdgDir} "$CHROME_BIN" --no-sandbox --disable-dev-shm-usage --password-store=basic --no-first-run --no-default-browser-check --hide-crash-restore-bubble --enable-unsafe-swiftshader --user-data-dir=${profileDir} --remote-debugging-port=${cdpPort} --remote-debugging-address=127.0.0.1 about:blank >/tmp/ogbs-box-chrome-${windowIndex}.log 2>&1 </dev/null &`,
        "    else",
        `      DISPLAY=:${windowIndex} HOME=/home/box XDG_RUNTIME_DIR=${xdgDir} setsid nohup "$CHROME_BIN" --no-sandbox --disable-dev-shm-usage --password-store=basic --no-first-run --no-default-browser-check --hide-crash-restore-bubble --enable-unsafe-swiftshader --user-data-dir=${profileDir} --remote-debugging-port=${cdpPort} --remote-debugging-address=127.0.0.1 about:blank >/tmp/ogbs-box-chrome-${windowIndex}.log 2>&1 </dev/null &`,
        "    fi",
        "  fi",
        "fi",
        "for i in $(seq 1 150); do cdp_ok && exit 0; sleep 0.1; done",
        "cdp_ok && exit 0 || exit 1",
      ].join("\n");
      const res = await shell.execute(
        ctx,
        buildShellExecArgs({
          command: `bash -lc ${shellSingleQuote(script)}`,
          name: "bash",
          workingDirectory: "/",
          toolCallId: `ogbs-ensure-fork-cdp-${windowIndex}`,
          timeoutMs: 25_000,
        }),
      );
      if (res?.result?.case === "success" && res.result.value?.exitCode === 0) {
        this.verifiedCdpReadyAtMs.set(windowIndex, Date.now());
      }
    } catch {
      // Non-fatal best-effort warmup; mock workers without box-chrome proceed immediately.
    }
  }

  private buildWindowMcpHost(
    endpoint: BoxTransportEndpoint,
    forkHealInfo?: {
      agentId: string;
      windowIndex: number;
      expectedOwnerToken: string | undefined;
    },
  ): Record<string, unknown> {
    const createAccessor = (ep: BoxTransportEndpoint): ExecutorResourceAccessor => {
      const acc = (((this as any).createRemoteAccessor?.(ep) ??
        createBoxRemoteResourceAccessor(ep)) as ExecutorResourceAccessor);
      if (forkHealInfo !== undefined) {
        return this.attachSelfHealingExecManager(
          acc,
          forkHealInfo.agentId,
          forkHealInfo.windowIndex,
          forkHealInfo.expectedOwnerToken,
        );
      }
      return acc;
    };

    return {
      loadMcpServers: async (loadCtx: SandContext, configJson: string) => {
        const effectiveCtx = ensureSandContext(loadCtx, "windowLoadMcpServers");
        const runLoad = async () => {
          const tempBox = Object.create(this) as RemoteWorkerSandBox;
          tempBox.primaryEndpoint = () => endpoint;
          (tempBox as any).waitUntilReady = async () => {};
          return await LoopbackSandBox.prototype.loadMcpServers.call(
            tempBox,
            effectiveCtx,
            configJson,
          );
        };
        try {
          return await runLoad();
        } catch (err) {
          if (forkHealInfo === undefined || !isOwnerTokenMismatchError(err)) {
            throw err;
          }
          await this.reconcileForkWindowOwnerTokenOnMismatch(
            effectiveCtx,
            forkHealInfo.agentId,
            forkHealInfo.windowIndex,
            forkHealInfo.expectedOwnerToken,
          );
          return await runLoad();
        }
      },
      mcpResourceAccessor: async () => createAccessor(endpoint),
    };
  }

  public async windowOwnedBy(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    ownerToken: string,
  ): Promise<boolean> {
    const effectiveCtx = ensureSandContext(ctx, "windowOwnedBy");
    const baseWindowOwnedBy = (LoopbackSandBox.prototype as any).windowOwnedBy as (
      ctxArg: SandContext,
      agentIdArg: string,
      winIdxArg: number,
      tokArg: string,
    ) => Promise<boolean>;
    const owned = await baseWindowOwnedBy.call(
      this,
      effectiveCtx,
      agentId,
      windowIndex,
      ownerToken,
    );
    if (owned) {
      return true;
    }
    if (
      windowIndex >= FIRST_FORK_WINDOW_INDEX &&
      this.forkWindowOwnerTokens.get(windowIndex) === ownerToken
    ) {
      try {
        const primary = await this.ensureReady(effectiveCtx, agentId);
        const primaryAccessor = primary.remoteAccessor as ExecutorResourceAccessor;
        await this.bindRemoteWindowOwnerToken(
          effectiveCtx,
          primaryAccessor,
          windowIndex,
          ownerToken,
        );
        return await baseWindowOwnedBy.call(this, effectiveCtx, agentId, windowIndex, ownerToken);
      } catch {
        return false;
      }
    }
    return false;
  }

  override async releaseWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex?: number,
    options?: Record<string, unknown>,
  ): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "releaseWindow");
    if (typeof windowIndex !== "number" || windowIndex < FIRST_FORK_WINDOW_INDEX) {
      return;
    }

    const reqOwnerToken =
      typeof options?.ownerToken === "string" && options.ownerToken.trim().length > 0
        ? options.ownerToken.trim()
        : undefined;
    const onlyIfUnstarted = options?.onlyIfUnstarted === true;

    // Validate ownership against Host-A's authoritative local seat table rather than
    // container-internal `/home/box/.sand-window-assignments.json` or tampered `/tmp/sand-window-tokens.d/*`.
    const localTable = this.readParsedLocalSeatAssignments();
    if (localTable !== undefined && reqOwnerToken !== undefined) {
      if (
        onlyIfUnstarted &&
        !Object.prototype.hasOwnProperty.call(localTable.unstarted, reqOwnerToken)
      ) {
        throw await createSandBoxNoMonitorAvailableError(
          `stop-window skipped display :${windowIndex}: token is already started`,
        );
      }
      for (const [otherAgent, assignedWin] of Object.entries(localTable.assignments)) {
        const otherToken = localTable.tokens[otherAgent];
        if (
          assignedWin === windowIndex &&
          typeof otherToken === "string" &&
          otherToken.length > 0 &&
          otherToken !== reqOwnerToken
        ) {
          throw await createSandBoxNoMonitorAvailableError(
            `stop-window refused display :${windowIndex}: owned by another active seat`,
          );
        }
      }
    }

    const windowConnections: Map<string, any> | undefined = (this as any).windowConnections;
    if (windowConnections instanceof Map) {
      windowConnections.delete(`${agentId}#${windowIndex}`);
    }

    if (this.hasCustomRunStopWindow) {
      await (super.releaseWindow as any)(effectiveCtx, agentId, windowIndex, {
        ...(reqOwnerToken !== undefined ? { ownerToken: reqOwnerToken } : {}),
        ...(onlyIfUnstarted ? { onlyIfUnstarted: true } : {}),
      });
    } else {
      try {
        const primary = await this.ensureReady(effectiveCtx, agentId);
        const primaryAccessor = primary.remoteAccessor as ExecutorResourceAccessor;
        const shell = primaryAccessor.get(shellExecutorResource);
        const res = await shell.execute(
          effectiveCtx,
          buildShellExecArgs({
            command: this.buildReconciledStopWindowCommand(windowIndex),
            name: "stop-window",
            workingDirectory: "/workspace",
            toolCallId: "sand-stop-window",
            timeoutMs: WINDOW_SCRIPT_TIMEOUT_MS,
          }),
        );
        if (res?.result?.case !== "success" || res.result.value?.exitCode !== 0) {
          if (reqOwnerToken !== undefined) {
            const detail =
              res?.result?.case === "success"
                ? `exit ${String(res.result.value?.exitCode)}: ${String(res.result.value?.stderr ?? "").trim()}`
                : String(res?.result?.case ?? "unknown");
            throw new Error(`stop-window failed on display :${windowIndex} (${detail})`);
          }
        }
      } catch (err) {
        if (reqOwnerToken !== undefined) {
          throw err;
        }
      }
    }

    this.setForkWindowOwnerToken(windowIndex, undefined);
    this.activeForkEndpoints.delete(windowIndex);
    this.verifiedCdpReadyAtMs.delete(windowIndex);
  }

  /**
   * Pushes environment variable updates to all live forked secondary windows via
   * `worker.windowRouterPort` (`:1339`), attaching `x-sand-display`, `x-sand-window-owner`,
   * and `x-exec-daemon-peer-token` (never dialing container-internal `14000 + display` ports).
   */
  override async applyEnvironmentToLiveForkWindows(
    ctx: SandContext,
    update: BoxEnvironmentUpdate,
  ): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "applyEnvironmentToLiveForkWindows");
    const boundDisplays = await this.listBoundForkWindows();
    if (boundDisplays.length === 0) {
      return;
    }

    await runConcurrentWithLimit(
      boundDisplays,
      FORK_ENV_PUSH_CONCURRENCY,
      async (display) => {
        const getPrimaryAccessor = (): ExecutorResourceAccessor =>
          (((this as any).createRemoteAccessor?.(this.primaryEndpoint()) ??
            createBoxRemoteResourceAccessor(this.primaryEndpoint())) as ExecutorResourceAccessor);

        let ownerToken = this.forkWindowOwnerTokens.get(display);
        if (ownerToken === undefined) {
          ownerToken = await this.readRemoteWindowOwnerToken(
            effectiveCtx,
            getPrimaryAccessor(),
            display,
          );
        }

        let endpoint = this.forkRouterEndpoint(display, ownerToken);
        let pingResult = await (this as any).pingBoxClassified(effectiveCtx, endpoint);
        if (pingResult?.outcome !== "ok") {
          const refreshedToken = await this.readRemoteWindowOwnerToken(
            effectiveCtx,
            getPrimaryAccessor(),
            display,
          );
          if (refreshedToken !== undefined && refreshedToken !== ownerToken) {
            endpoint = this.forkRouterEndpoint(display, refreshedToken);
            pingResult = await (this as any).pingBoxClassified(effectiveCtx, endpoint);
          }
        }
        if (pingResult?.outcome !== "ok") {
          return;
        }
        try {
          await (this as any).applyEnvironmentAt(effectiveCtx, endpoint, update);
        } catch {
          // Non-fatal best-effort push matching `LoopbackSandBox` semantics when a fork exits mid-push.
        }
      },
    );
  }
}

// ============================================================================
// Multi-Worker `RoutingWorkerSandBox` (`agentId -> workerId -> SharedDesktopSandBox`)
// ============================================================================

export interface RoutingWorkerSandBoxOptions {
  /** Optional `cursorDataDir` propagated to per-worker `RemoteWorkerSandBox` and seat-assignment persistence. */
  cursorDataDir?: string;
  /** Options forwarded to each per-worker `RemoteWorkerSandBox`. */
  remoteBoxOptions?: RemoteWorkerSandBoxOptions;
  /** Options forwarded to each per-worker `SharedDesktopSandBox<RemoteWorkerSandBox>`. */
  sharedDesktopOptions?: {
    persistAssignments?: boolean;
    findDeletedAgents?: (agentIds: string[]) => Promise<Set<string>>;
    unstartedSeatReapAfterMs?: number;
    mayReapUnstartedSeats?: () => Promise<boolean>;
    now?: () => number;
  };
  /**
   * Optional fallback `userId` passed to `pool.resolveWorkerForAgent(agentId, fallbackUserId)`
   * when an `agentId` has not yet been explicitly bound via `pool.bindAgentToUser(...)`.
   */
  fallbackUserId?: number | string;
}

interface CachedWorkerBoxEntry {
  workerId: string;
  remoteBox: RemoteWorkerSandBox;
  sharedBox: InstanceType<typeof SharedDesktopSandBox<RemoteWorkerSandBox>>;
}

export type RoutingAgentWindowLifecycleEvent =
  | {
      readonly kind: "ready";
      readonly agentId: string;
      readonly windowIndex: number;
      readonly connection: ReadyBoxConnection;
    }
  | {
      readonly kind: "released";
      readonly agentId: string;
    };

/**
 * Multi-tenant `SandBox` router implementing `IRoutingWorkerSandBox` and `IRemoteFileBox`.
 * Resolves `agentId -> WorkerEndpoint` via `WorkerPoolRegistry.resolveWorkerForAgent(agentId)`
 * and lazily caches an isolated `SharedDesktopSandBox<RemoteWorkerSandBox>` per `workerId`.
 */
export class RoutingWorkerSandBox implements IRoutingWorkerSandBox, IRemoteFileBox {
  public readonly pool: WorkerPoolRegistry;
  private readonly options: RoutingWorkerSandBoxOptions;
  private readonly workerBoxes = new Map<string, CachedWorkerBoxEntry>();
  private readonly windowLifecycleListeners = new Set<
    (event: RoutingAgentWindowLifecycleEvent) => void
  >();
  private lastLoadedMcpConfigJson: string | undefined;
  private readonly workerLoadedMcpConfigJson = new Map<string, string>();
  private activeMcpTurnAgentId: string | undefined;
  private closed = false;

  constructor(pool: WorkerPoolRegistry, options?: RoutingWorkerSandBoxOptions) {
    this.pool = pool;
    this.options = options ?? {};
  }

  public subscribeWindowLifecycle(
    listener: (event: RoutingAgentWindowLifecycleEvent) => void,
  ): () => void {
    this.windowLifecycleListeners.add(listener);
    return () => {
      this.windowLifecycleListeners.delete(listener);
    };
  }

  public resolveWorkerForAgent(agentId: string): WorkerEndpoint | undefined {
    if (this.closed || !this.pool.isEnabled()) {
      return undefined;
    }
    return this.pool.resolveWorkerForAgent(agentId, this.options.fallbackUserId);
  }

  private resolveEffectiveSeatAssignmentsDir(): string | undefined {
    const explicitSeatDir = this.options.remoteBoxOptions?.seatAssignmentsDir;
    if (explicitSeatDir !== undefined) {
      const trimmed = explicitSeatDir.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    const explicitCursorDir =
      this.options.cursorDataDir !== undefined
        ? this.options.cursorDataDir
        : this.options.remoteBoxOptions?.cursorDataDir;
    if (explicitCursorDir !== undefined) {
      const trimmed = explicitCursorDir.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    const poolDbPath = (this.pool as unknown as { dbPath?: string }).dbPath;
    if (typeof poolDbPath === "string" && poolDbPath.length > 0 && poolDbPath !== ":memory:") {
      return path.join(path.dirname(poolDbPath), "cursor-seat-assignments");
    }
    return undefined;
  }

  private getOrCreateWorkerEntry(worker: WorkerEndpoint): CachedWorkerBoxEntry {
    const existing = this.workerBoxes.get(worker.workerId);
    if (existing !== undefined) {
      existing.remoteBox.updateWorker(worker);
      return existing;
    }

    const effectiveCursorDir =
      this.options.cursorDataDir ?? this.options.remoteBoxOptions?.cursorDataDir;
    const seatAssignmentsDir = this.resolveEffectiveSeatAssignmentsDir();
    const remoteBox = new RemoteWorkerSandBox(worker, {
      ...this.options.remoteBoxOptions,
      ...(effectiveCursorDir !== undefined ? { cursorDataDir: effectiveCursorDir } : {}),
      ...(seatAssignmentsDir !== undefined ? { seatAssignmentsDir } : {}),
    });

    const persistAssignments =
      this.options.sharedDesktopOptions?.persistAssignments ??
      remoteBox.hasLocalSeatAssignmentsStore();

    const sharedBox = new SharedDesktopSandBox(remoteBox, {
      sharedBoxId: worker.workerId,
      persistAssignments,
      ...(this.options.sharedDesktopOptions?.findDeletedAgents !== undefined
        ? { findDeletedAgents: this.options.sharedDesktopOptions.findDeletedAgents }
        : {}),
      ...(this.options.sharedDesktopOptions?.unstartedSeatReapAfterMs !== undefined
        ? { unstartedSeatReapAfterMs: this.options.sharedDesktopOptions.unstartedSeatReapAfterMs }
        : {}),
      ...(this.options.sharedDesktopOptions?.mayReapUnstartedSeats !== undefined
        ? { mayReapUnstartedSeats: this.options.sharedDesktopOptions.mayReapUnstartedSeats }
        : {}),
      ...(this.options.sharedDesktopOptions?.now !== undefined
        ? { now: this.options.sharedDesktopOptions.now }
        : {}),
    });

    const localSeatPath = remoteBox.getLocalSeatAssignmentsPath();
    if (persistAssignments && localSeatPath && fs.existsSync(localSeatPath)) {
      void (sharedBox as any)
        .ensureAssignmentsLoaded?.(createDetachedSandContext("preloadSeatAssignments"))
        ?.catch?.(() => {});
    }

    const entry: CachedWorkerBoxEntry = {
      workerId: worker.workerId,
      remoteBox,
      sharedBox,
    };
    this.workerBoxes.set(worker.workerId, entry);
    return entry;
  }

  private lookupExistingEntryForAgent(agentId: string): CachedWorkerBoxEntry | undefined {
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      return undefined;
    }
    const boundUser = this.pool.getBoundUserForAgent(agentId);
    if (boundUser !== undefined) {
      const leases = this.pool.listLeases({ userId: boundUser });
      const exact = leases.find((l) => l.agentId === agentId.trim()) ?? leases[0];
      if (exact !== undefined) {
        const entry = this.workerBoxes.get(exact.workerId);
        if (entry !== undefined) {
          const fresh = this.pool.getWorker(exact.workerId);
          if (fresh) {
            entry.remoteBox.updateWorker(fresh);
          }
          return entry;
        }
      }
    }
    for (const entry of this.workerBoxes.values()) {
      if (entry.sharedBox.getAgentWindowIndex(agentId) !== undefined) {
        return entry;
      }
    }
    return undefined;
  }

  private requireEntryForAgent(agentId: string): CachedWorkerBoxEntry {
    const worker = this.resolveWorkerForAgent(agentId);
    if (worker === undefined) {
      throw new WorkerAccessError({
        message: `No healthy enabled sandbox worker is available for agent "${String(agentId)}"`,
        statusCode: 503,
        code: "NO_WORKER_AVAILABLE",
      });
    }
    return this.getOrCreateWorkerEntry(worker);
  }

  /** Returns (and lazily initializes) the `SharedDesktopSandBox` bound to `agentId`'s leased worker. */
  public forAgent(agentId: string): InstanceType<typeof SharedDesktopSandBox<RemoteWorkerSandBox>> {
    return this.requireEntryForAgent(agentId).sharedBox;
  }

  /** Returns (and lazily initializes) the inner `RemoteWorkerSandBox` bound to `agentId`'s leased worker. */
  public remoteBoxForAgent(agentId: string): RemoteWorkerSandBox {
    return this.requireEntryForAgent(agentId).remoteBox;
  }

  /** Inspects a cached `RemoteWorkerSandBox` by `workerId` without allocating a new lease. */
  public getCachedRemoteBox(workerId: string): RemoteWorkerSandBox | undefined {
    return this.workerBoxes.get(workerId)?.remoteBox;
  }

  public async isAvailable(agentId?: string): Promise<boolean> {
    if (this.closed || !this.pool.isEnabled()) {
      return false;
    }
    if (typeof agentId === "string" && agentId.trim().length > 0) {
      const worker = this.resolveWorkerForAgent(agentId);
      return Boolean(worker && worker.enabled);
    }
    return this.pool.listWorkers().some((w) => w.enabled);
  }

  public async ensureReady(ctx: SandContext, agentId: string): Promise<ReadyBoxConnection> {
    const effectiveCtx = ensureSandContext(ctx, "routingEnsureReady");
    const prevWin = this.getAgentWindowIndex(agentId);
    const connection = await this.forAgent(agentId).ensureReady(effectiveCtx, agentId);
    const nextWin = this.getAgentWindowIndex(agentId);
    if (typeof nextWin === "number" && nextWin >= FIRST_FORK_WINDOW_INDEX && nextWin !== prevWin) {
      for (const listener of this.windowLifecycleListeners) {
        try {
          listener({
            kind: "ready",
            agentId,
            windowIndex: nextWin,
            connection,
          });
        } catch {
          // Ignore subscriber exception
        }
      }
    }
    return connection;
  }

  public async runState(ctx: SandContext, agentId: string): Promise<SandBoxRunStateLabel> {
    if (this.closed || !this.pool.isEnabled()) {
      return "absent";
    }
    const existing = this.lookupExistingEntryForAgent(agentId);
    if (existing !== undefined) {
      const liveWorker = this.pool.getWorker(existing.workerId);
      if (!liveWorker || !liveWorker.enabled) {
        return "absent";
      }
      return await existing.sharedBox.runState(ensureSandContext(ctx, "routingRunState"), agentId);
    }
    const worker =
      typeof agentId === "string" && agentId.trim().length > 0
        ? this.resolveWorkerForAgent(agentId)
        : this.pool.listWorkers().find((w) => w.enabled && w.healthy);
    if (!worker || !worker.enabled) {
      return "absent";
    }
    return "running";
  }

  public async ensureWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    opts?: EnsureWindowOptions,
  ): Promise<SandBoxWindow> {
    const effectiveCtx = ensureSandContext(ctx, "routingEnsureWindow");
    const entry = this.requireEntryForAgent(agentId);
    return await entry.remoteBox.ensureWindow(effectiveCtx, agentId, windowIndex, opts);
  }

  public async releaseWindow(ctx: SandContext, agentId: string): Promise<void> {
    let entry = this.lookupExistingEntryForAgent(agentId);
    if (entry === undefined && typeof agentId === "string" && agentId.trim().length > 0) {
      const boundUser = this.pool.getBoundUserForAgent(agentId);
      if (boundUser !== undefined) {
        const leases = this.pool.listLeases({ userId: boundUser });
        const exact = leases.find((l) => l.agentId === agentId.trim()) ?? leases[0];
        if (exact !== undefined) {
          const worker = this.pool.getWorker(exact.workerId);
          if (worker && worker.enabled) {
            entry = this.getOrCreateWorkerEntry(worker);
          }
        }
      }
    }
    if (entry === undefined) {
      return;
    }
    await entry.sharedBox.releaseWindow(ensureSandContext(ctx, "routingReleaseWindow"), agentId);
    await (entry.sharedBox as any).awaitPersistedAssignments?.();
    if (this.getAgentWindowIndex(agentId) === undefined) {
      for (const listener of this.windowLifecycleListeners) {
        try {
          listener({ kind: "released", agentId });
        } catch {
          // Ignore subscriber exception
        }
      }
    }
  }

  public async uploadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    data: Uint8Array,
  ): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "routingUploadFile");
    await this.forAgent(agentId).uploadFile(effectiveCtx, agentId, boxPath, data);
  }

  public async downloadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    opts?: { maxBytes?: number },
  ): Promise<Buffer> {
    const effectiveCtx = ensureSandContext(ctx, "routingDownloadFile");
    return await this.forAgent(agentId).downloadFile(effectiveCtx, agentId, boxPath, opts);
  }

  public async agentMcpHost(ctx: SandContext, agentId: string): Promise<unknown> {
    const effectiveCtx = ensureSandContext(ctx, "routingAgentMcpHost");
    return await this.forAgent(agentId).agentMcpHost(effectiveCtx, agentId);
  }

  private getActiveEntriesForBroadcast(): CachedWorkerBoxEntry[] {
    const enabledWorkers = this.pool.listWorkers().filter((w) => w.enabled && w.healthy);
    if (this.workerBoxes.size > 0) {
      const active: CachedWorkerBoxEntry[] = [];
      for (const entry of this.workerBoxes.values()) {
        const fresh = this.pool.getWorker(entry.workerId);
        if (fresh && fresh.enabled) {
          entry.remoteBox.updateWorker(fresh);
          active.push(entry);
        }
      }
      if (active.length > 0) {
        return active;
      }
    }
    const first = enabledWorkers[0];
    return first ? [this.getOrCreateWorkerEntry(first)] : [];
  }

  public setActiveMcpAgentId(agentId: string | undefined): void {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    this.activeMcpTurnAgentId = trimmed.length > 0 ? trimmed : undefined;
  }

  public getActiveMcpAgentId(): string | undefined {
    return this.activeMcpTurnAgentId;
  }

  public listAssignedAgentIds(): string[] {
    const ids = new Set<string>();
    for (const entry of this.workerBoxes.values()) {
      const agentWindows: Map<string, number> | undefined = (entry.sharedBox as any).agentWindows;
      if (agentWindows instanceof Map) {
        for (const [agentId, winIdx] of agentWindows.entries()) {
          if (typeof agentId === "string" && agentId.trim().length > 0 && typeof winIdx === "number") {
            ids.add(agentId.trim());
          }
        }
      }
    }
    return [...ids];
  }

  private getAssignedWindowSetForEntry(entry: CachedWorkerBoxEntry): Set<number> {
    const indexes = new Set<number>();
    const assigned = entry.sharedBox.getAssignedWindowIndexes();
    if (Array.isArray(assigned)) {
      for (const idx of assigned) {
        if (typeof idx === "number") {
          indexes.add(idx);
        }
      }
    } else if (assigned instanceof Map) {
      for (const idx of assigned.values()) {
        if (typeof idx === "number") {
          indexes.add(idx);
        }
      }
    }
    return indexes;
  }

  private filterMcpConfigForWorkerEntry(
    entry: CachedWorkerBoxEntry,
    configJson: string,
    allEntries: readonly CachedWorkerBoxEntry[],
  ): string {
    try {
      const parsed = JSON.parse(configJson) as {
        mcpServers?: Record<string, unknown>;
        [key: string]: unknown;
      };
      if (!parsed || typeof parsed !== "object" || !parsed.mcpServers || typeof parsed.mcpServers !== "object") {
        return configJson;
      }
      const ownWindows = this.getAssignedWindowSetForEntry(entry);
      const filteredServers: Record<string, unknown> = {};
      for (const [serverName, serverCfg] of Object.entries(parsed.mcpServers)) {
        const winIdx = parsePlaywrightBoxWindowIndex(serverName);
        if (winIdx === undefined) {
          filteredServers[serverName] = serverCfg;
          continue;
        }
        const ownedHere =
          ownWindows.has(winIdx) ||
          (winIdx === DEFAULT_PRIMARY_WINDOW_INDEX && entry.remoteBox.maxWindows() === 1);
        if (ownedHere) {
          filteredServers[serverName] = serverCfg;
          continue;
        }
        const ownedElsewhere = allEntries.some(
          (other) => other !== entry && this.getAssignedWindowSetForEntry(other).has(winIdx),
        );
        if (!ownedElsewhere && allEntries.length === 1) {
          filteredServers[serverName] = serverCfg;
        }
      }
      return JSON.stringify({
        ...parsed,
        mcpServers: filteredServers,
      });
    } catch {
      return configJson;
    }
  }

  private async ensureWorkerEntryMcpConfigLoaded(
    ctx: SandContext,
    entry: CachedWorkerBoxEntry,
    allEntries: readonly CachedWorkerBoxEntry[],
  ): Promise<void> {
    if (this.lastLoadedMcpConfigJson === undefined) {
      return;
    }
    const targetConfigJson = this.filterMcpConfigForWorkerEntry(
      entry,
      this.lastLoadedMcpConfigJson,
      allEntries,
    );
    if (this.workerLoadedMcpConfigJson.get(entry.workerId) === targetConfigJson) {
      return;
    }
    await entry.sharedBox.loadMcpServers(ctx, targetConfigJson);
    this.workerLoadedMcpConfigJson.set(entry.workerId, targetConfigJson);
  }

  private resolveTargetEntriesForMcpLoad(ctx: SandContext): CachedWorkerBoxEntry[] {
    const entries = [...this.getActiveEntriesForBroadcast()];
    const seen = new Set(entries.map((e) => e.workerId));
    const ctxAgentId = readMcpAgentIdFromContext(ctx) ?? this.activeMcpTurnAgentId;
    if (ctxAgentId) {
      try {
        const agentEntry =
          this.lookupExistingEntryForAgent(ctxAgentId) ?? this.requireEntryForAgent(ctxAgentId);
        if (!seen.has(agentEntry.workerId)) {
          entries.unshift(agentEntry);
          seen.add(agentEntry.workerId);
        }
      } catch {
        // Fallback to active broadcast entries
      }
    }
    return entries;
  }

  private resolveWorkerEntryForMcpCall(
    ctx: SandContext | undefined,
    serverIdentifier?: string,
  ): CachedWorkerBoxEntry {
    const targetWinIdx = parsePlaywrightBoxWindowIndex(serverIdentifier);
    const agentId = readMcpAgentIdFromContext(ctx) ?? this.activeMcpTurnAgentId;
    let agentEntry: CachedWorkerBoxEntry | undefined;

    if (agentId) {
      agentEntry = this.lookupExistingEntryForAgent(agentId);
      if (agentEntry === undefined) {
        const worker = this.resolveWorkerForAgent(agentId);
        if (worker && worker.enabled) {
          agentEntry = this.getOrCreateWorkerEntry(worker);
        }
      }
      if (agentEntry !== undefined) {
        if (targetWinIdx === undefined) {
          return agentEntry;
        }
        const agentWin = agentEntry.sharedBox.getAgentWindowIndex(agentId);
        if (
          agentWin === targetWinIdx ||
          this.getAssignedWindowSetForEntry(agentEntry).has(targetWinIdx)
        ) {
          return agentEntry;
        }
      }
    }

    const activeEntries = this.getActiveEntriesForBroadcast();
    if (targetWinIdx !== undefined) {
      for (const candidate of activeEntries) {
        if (this.getAssignedWindowSetForEntry(candidate).has(targetWinIdx)) {
          return candidate;
        }
      }
    }

    if (agentEntry !== undefined) {
      return agentEntry;
    }

    const primary = activeEntries[0];
    if (!primary) {
      throw new WorkerAccessError({
        message: "No enabled sandbox worker is available for MCP resource access",
        statusCode: 503,
        code: "NO_WORKER_AVAILABLE",
      });
    }
    return primary;
  }

  public async applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "routingApplyEnvironment");
    const entries = this.getActiveEntriesForBroadcast();
    await Promise.all(entries.map((entry) => entry.sharedBox.applyEnvironment(effectiveCtx, update)));
  }

  public async loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown> {
    const effectiveCtx = ensureSandContext(ctx, "routingLoadMcpServers");
    this.lastLoadedMcpConfigJson = configJson;
    const entries = this.resolveTargetEntriesForMcpLoad(effectiveCtx);
    if (entries.length === 0) {
      return [];
    }
    const results = await Promise.all(
      entries.map(async (entry) => {
        const workerConfig = this.filterMcpConfigForWorkerEntry(entry, configJson, entries);
        const res = await entry.sharedBox.loadMcpServers(effectiveCtx, workerConfig);
        this.workerLoadedMcpConfigJson.set(entry.workerId, workerConfig);
        return res;
      }),
    );
    return results[0];
  }

  public async mcpResourceAccessor(ctx: SandContext): Promise<ExecutorResourceAccessor> {
    const effectiveCtx = ensureSandContext(ctx, "routingMcpResourceAccessor");
    const primaryEntry = this.resolveWorkerEntryForMcpCall(effectiveCtx);
    const primaryAccessor = await primaryEntry.sharedBox.mcpResourceAccessor(effectiveCtx);
    const self = this;

    return {
      get<T = any>(resource: any): T {
        const resourceName = typeof resource?.name === "string" ? resource.name : "";

        if (resourceName === "mcp-executor") {
          return {
            isBackendRouted: () => false,
            async execute(execCtx: SandContext, args: any, options?: unknown) {
              const runCtx = ensureSandContext(execCtx, "routingMcpExecute");
              const providerId =
                typeof args?.providerIdentifier === "string" && args.providerIdentifier.length > 0
                  ? args.providerIdentifier
                  : typeof args?.serverIdentifier === "string"
                    ? args.serverIdentifier
                    : undefined;
              const targetEntry = self.resolveWorkerEntryForMcpCall(runCtx, providerId);
              const allEntries = self.resolveTargetEntriesForMcpLoad(runCtx);
              await self.ensureWorkerEntryMcpConfigLoaded(runCtx, targetEntry, allEntries);
              const targetAccessor = await targetEntry.sharedBox.mcpResourceAccessor(runCtx);
              return await (targetAccessor.get(resource) as any).execute(runCtx, args, options);
            },
          } as unknown as T;
        }

        if (resourceName === "mcp-state-executor") {
          return {
            async execute(stateCtx: SandContext, args: any, options?: unknown) {
              const runCtx = ensureSandContext(stateCtx, "routingMcpState");
              const preferred = self.resolveWorkerEntryForMcpCall(runCtx);
              const others = self
                .resolveTargetEntriesForMcpLoad(runCtx)
                .filter((e) => e.workerId !== preferred.workerId);
              const orderedEntries = [preferred, ...others];

              await Promise.all(
                orderedEntries.map((entry) =>
                  self.ensureWorkerEntryMcpConfigLoaded(runCtx, entry, orderedEntries),
                ),
              );

              if (orderedEntries.length === 1) {
                const acc = await orderedEntries[0]!.sharedBox.mcpResourceAccessor(runCtx);
                return await (acc.get(resource) as any).execute(runCtx, args, options);
              }

              const settled = await Promise.allSettled(
                orderedEntries.map(async (entry) => {
                  const acc = await entry.sharedBox.mcpResourceAccessor(runCtx);
                  return await (acc.get(resource) as any).execute(runCtx, args, options);
                }),
              );

              let containerResult: any;
              const mergedById = new Map<string, any>();
              const rankStatus = (srv: any): number => {
                const st = String(srv?.status ?? "");
                const toolsLen = Array.isArray(srv?.tools) ? srv.tools.length : 0;
                if (st === "connected" && toolsLen > 0) return 4;
                if (st === "connected") return 3;
                if (st === "loading") return 2;
                if (st === "error") return 1;
                return 0;
              };

              for (const outcome of settled) {
                if (outcome.status !== "fulfilled") {
                  continue;
                }
                const res = outcome.value;
                if (res?.result?.case !== "success") {
                  containerResult ??= res;
                  continue;
                }
                containerResult ??= res;
                const servers: any[] = Array.isArray(res.result.value?.servers)
                  ? res.result.value.servers
                  : [];
                for (const srv of servers) {
                  const id = String(srv?.serverIdentifier ?? "");
                  if (!id) continue;
                  const existing = mergedById.get(id);
                  if (existing === undefined || rankStatus(srv) > rankStatus(existing)) {
                    mergedById.set(id, srv);
                  }
                }
              }

              if (containerResult === undefined) {
                const firstRejected = settled.find((o) => o.status === "rejected") as
                  | PromiseRejectedResult
                  | undefined;
                if (firstRejected) {
                  throw firstRejected.reason;
                }
                const acc = await preferred.sharedBox.mcpResourceAccessor(runCtx);
                return await (acc.get(resource) as any).execute(runCtx, args, options);
              }

              if (containerResult?.result?.case === "success" && containerResult.result.value) {
                containerResult.result.value.servers = [...mergedById.values()];
              }
              return containerResult;
            },
          } as unknown as T;
        }

        if (resourceName === "read-mcp-resource-executor") {
          return {
            async execute(readCtx: SandContext, args: any, options?: unknown) {
              const runCtx = ensureSandContext(readCtx, "routingReadMcpResource");
              const targetEntry = self.resolveWorkerEntryForMcpCall(runCtx, args?.server);
              const allEntries = self.resolveTargetEntriesForMcpLoad(runCtx);
              await self.ensureWorkerEntryMcpConfigLoaded(runCtx, targetEntry, allEntries);
              const targetAccessor = await targetEntry.sharedBox.mcpResourceAccessor(runCtx);
              return await (targetAccessor.get(resource) as any).execute(runCtx, args, options);
            },
          } as unknown as T;
        }

        return primaryAccessor.get(resource);
      },
    };
  }

  public listBoxes(): WorkerEndpoint[] {
    return this.pool.listWorkers();
  }

  public maxWindows(): number {
    return this.options.remoteBoxOptions?.maxWindows ?? DEFAULT_MAX_WINDOWS;
  }

  public describe(): string {
    return {
      backend: "routing-worker-pool",
      workers: this.pool.listWorkers().length,
    } as unknown as string;
  }

  public isPreparing(agentId: string): boolean {
    const entry = this.lookupExistingEntryForAgent(agentId);
    return entry ? entry.sharedBox.isPreparing(agentId) : false;
  }

  public getAgentWindowIndex(agentId: string): number | undefined {
    const entry = this.lookupExistingEntryForAgent(agentId);
    return entry?.sharedBox.getAgentWindowIndex(agentId);
  }

  /**
   * Returns a deduplicated sorted `number[]` of assigned window indexes (compatible at runtime
   * with `e4c9fc7` `playwrightBoxMcpServers(windowIndexes)` `.map()` iteration while satisfying
   * `IRoutingWorkerSandBox`).
   */
  public getAssignedWindowIndexes(): Map<string, number> | Record<string, number> {
    const indexes = new Set<number>();
    for (const entry of this.workerBoxes.values()) {
      const assigned = entry.sharedBox.getAssignedWindowIndexes();
      if (Array.isArray(assigned)) {
        for (const idx of assigned) {
          if (typeof idx === "number") {
            indexes.add(idx);
          }
        }
      } else if (assigned instanceof Map) {
        for (const idx of assigned.values()) {
          if (typeof idx === "number") {
            indexes.add(idx);
          }
        }
      }
    }
    return [...indexes].sort((a, b) => a - b) as unknown as Record<string, number>;
  }

  public async refreshAssignedWindows(ctx: SandContext): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "routingRefreshAssignedWindows");
    const seatDir = this.resolveEffectiveSeatAssignmentsDir();
    if (seatDir !== undefined) {
      for (const worker of this.pool.listWorkers()) {
        if (!worker.enabled || this.workerBoxes.has(worker.workerId)) {
          continue;
        }
        const candidatePath = path.join(
          path.resolve(seatDir),
          `window-assignments-${sanitizeWorkerIdForFilename(worker.workerId)}.json`,
        );
        if (fs.existsSync(candidatePath)) {
          this.getOrCreateWorkerEntry(worker);
        }
      }
    }
    await Promise.all(
      [...this.workerBoxes.values()].map((entry) =>
        (entry.sharedBox as any).refreshAssignedWindows?.(effectiveCtx),
      ),
    );
  }

  public getTerminalsFolder(): string {
    const firstCached = this.workerBoxes.values().next().value as CachedWorkerBoxEntry | undefined;
    if (firstCached !== undefined) {
      return firstCached.remoteBox.getTerminalsFolder();
    }
    const cursorDataDir = (
      this.options.cursorDataDir ?? this.options.remoteBoxOptions?.cursorDataDir
    )?.trim();
    if (cursorDataDir) {
      return path.join(cursorDataDir, "projects", "workspace", "terminals");
    }
    return "/root/.cursor/projects/workspace/terminals";
  }

  public getShellKeepAwakeCapMs(): number | undefined {
    return this.options.remoteBoxOptions?.shellKeepAwakeCapMs;
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const entries = [...this.workerBoxes.values()];
    this.workerBoxes.clear();
    await Promise.all(
      entries.map(async (entry) => {
        await entry.remoteBox.dispose();
      }),
    );
  }

  public async dispose(): Promise<void> {
    await this.close();
  }
}

// ============================================================================
// Native `HostBox` + `ForeverBoxService` Factories for `HostExtensions.ForeverBox`
// ============================================================================

export interface DiskPressureReminderCompat {
  claim(input?: { agentId?: string; claimId?: string }): string | null;
  commit(input?: { agentId?: string; claimId?: string }): boolean;
  release(input?: { agentId?: string; claimId?: string }): void;
  enroll(agentIds?: Iterable<string>): void;
  forgetAgent(agentId?: string): void;
  shouldRemind(agentId?: string): boolean;
  observePressure(level?: unknown, complete?: boolean): void;
}

export interface OpenForeverBoxServiceApi {
  readonly pool: WorkerPoolRegistry;
  readonly routingSandBox: RoutingWorkerSandBox;
  readonly box: InstanceType<typeof HostBox>;
  readonly service: InstanceType<typeof ForeverBoxService>;
  readonly isAutoUpdateEnabled: boolean;
  readonly diskPressureLevel: string | null;
  readonly diskPressureReminder: DiskPressureReminderCompat;
  subscribeToDiskPressure(listener: (level: string | null) => void): () => void;
  getStatus(input?: { id?: string; agentId?: string } | string): Promise<any>;
  ensure(input?: { id?: string; agentId?: string } | string, maybeAgentId?: string): Promise<any>;
  recreate(input?: { id?: string; agentId?: string } | string, reason?: string): Promise<any>;
  update(input?: { id?: string; agentId?: string } | string): Promise<any>;
  autoUpdateNow(): Promise<{ started: boolean; reason: string }>;
  setMigrating(input?: { migrating?: boolean } | boolean): void;
  subscribe(listener: (status: any) => void): () => void;
  releaseAgent(agentId: string): Promise<void>;
  captureScreenshot(agentId?: string): Promise<Uint8Array | null>;
  setBusy(isBusy: boolean): void;
  dispose(): Promise<void>;
}

export interface OpenForeverBoxOptions extends RoutingWorkerSandBoxOptions {
  /** Optional pre-constructed `RoutingWorkerSandBox`. */
  routingSandBox?: RoutingWorkerSandBox;
  /** Optional `cursorDataDir` propagated to per-worker `RemoteWorkerSandBox` instances. */
  cursorDataDir?: string;
  /** Optional shell keep-awake cap (ms) propagated to per-worker `RemoteWorkerSandBox` instances. */
  shellKeepAwakeCapMs?: number;
  /** Optional protected box roots enforced by `RemoteWorkerSandBox.assertFileReadAllowed`. */
  protectedBoxPaths?: string[];
  /** Optional `telemetry.brain` handle attached to per-worker `RemoteWorkerSandBox`. */
  telemetryBrain?: unknown;
  /** Optional `telemetry.logs` handle passed to `ForeverBoxService`. */
  telemetryLogs?: {
    reportBoxImageCheck?: (report: unknown) => void;
    reportBoxRecreateDecided?: (report: unknown) => void;
  };
  /** Optional `box-lifecycle` client passed to `ForeverBoxService`. */
  lifecycleClient?: {
    fetchImageUpdateAvailable?: (signal?: AbortSignal) => Promise<boolean | undefined>;
    recreateInBox?: (opts?: { preserveData?: boolean }) => Promise<{ started: boolean; reason: string }>;
  };
  /** Optional `codebase-telemetry.flushPendingUploads` callback passed to `ForeverBoxService`. */
  flushPendingUploads?: () => Promise<void>;
  /** Optional logger callback. */
  log?: (message: string) => void;
}

function normalizeAgentIdInput(
  input?: { id?: string; agentId?: string } | string,
  fallbackAgentId?: string,
): { id: string } {
  if (typeof input === "string") {
    return { id: input };
  }
  if (input && typeof input === "object") {
    const id = input.id ?? input.agentId ?? fallbackAgentId ?? "";
    return { id: String(id) };
  }
  return { id: fallbackAgentId ?? "" };
}

/**
 * Wraps `RoutingWorkerSandBox` in `e4c9fc7`'s unmodified `HostBox` and `ForeverBoxService`
 * (including `diskPressureReminder` compatibility stubs) so all `forever-box` consumers in
 * `SandHost`, `SandAgentRunner`, and `GrokBotServiceAdapter` work out of the box.
 */
export function createOpenForeverBoxService(
  pool: WorkerPoolRegistry,
  options?: OpenForeverBoxOptions,
): OpenForeverBoxServiceApi {
  const mergedRemoteBoxOptions: RemoteWorkerSandBoxOptions = {
    ...(options?.cursorDataDir !== undefined ? { cursorDataDir: options.cursorDataDir } : {}),
    ...(options?.shellKeepAwakeCapMs !== undefined
      ? { shellKeepAwakeCapMs: options.shellKeepAwakeCapMs }
      : {}),
    ...(options?.protectedBoxPaths !== undefined
      ? { protectedBoxPaths: options.protectedBoxPaths }
      : {}),
    ...(options?.telemetryBrain !== undefined ? { telemetry: options.telemetryBrain } : {}),
    ...options?.remoteBoxOptions,
  };

  const routingSandBox =
    options?.routingSandBox ??
    new RoutingWorkerSandBox(pool, {
      ...options,
      remoteBoxOptions: mergedRemoteBoxOptions,
    });

  const hostBox = new HostBox(routingSandBox);
  let disposed = false;

  const unsubscribeWindowLifecycle = routingSandBox.subscribeWindowLifecycle((ev) => {
    queueMicrotask(() => {
      if (disposed) {
        return;
      }
      const hb = hostBox as any;
      if (ev.kind === "ready") {
        if (!hb.vncUrls?.has?.(ev.agentId)) {
          hb.recordConnection?.(ev.agentId, ev.connection);
          const running = hb.runningStatus?.(ev.agentId, ev.connection.vncUrl);
          if (running) {
            hb.notify?.(running);
          }
        }
      } else if (ev.kind === "released") {
        if (hb.vncUrls?.has?.(ev.agentId)) {
          hb.vncUrls?.delete?.(ev.agentId);
          hb.forkVncUrls?.delete?.(ev.agentId);
          hb.connectionEpochs?.delete?.(ev.agentId);
          hb.notify?.({ agentId: ev.agentId, state: "absent", vncUrl: null });
          hb.lastReported?.delete?.(ev.agentId);
        }
      }
    });
  });

  const lifecycleClient = {
    fetchImageUpdateAvailable: async (signal?: AbortSignal) =>
      (await options?.lifecycleClient?.fetchImageUpdateAvailable?.(signal)) ?? false,
    recreateInBox: async (opts?: { preserveData?: boolean }) =>
      (await options?.lifecycleClient?.recreateInBox?.(opts)) ?? {
        started: false,
        reason: "remote-worker-pool",
      },
  };

  const telemetryLogs = {
    reportBoxImageCheck: (report: unknown) => {
      options?.telemetryLogs?.reportBoxImageCheck?.(report);
    },
    reportBoxRecreateDecided: (report: unknown) => {
      options?.telemetryLogs?.reportBoxRecreateDecided?.(report);
    },
  };

  const runWithDeadline = async <T>(
    fn: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const activeSignal = signal ?? new AbortController().signal;
    activeSignal.throwIfAborted?.();
    return await fn(activeSignal);
  };

  const service = new ForeverBoxService({
    box: hostBox,
    lifecycleClient,
    telemetry: telemetryLogs,
    imagePolling: {
      start: (_onTick: () => Promise<void>, _signal?: AbortSignal) => ({
        dispose() {},
      }),
    },
    imagePollingStartDelay: {
      schedule: (_attempt: number, signal?: AbortSignal) => {
        let rejectFn: ((reason?: unknown) => void) | undefined;
        const elapsed = new Promise<void>((_resolve, reject) => {
          rejectFn = reject;
        });
        void elapsed.catch(() => {});
        const onAbort = () => rejectFn?.(new Error("aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });
        return {
          elapsed,
          dispose() {
            signal?.removeEventListener("abort", onAbort);
            rejectFn?.(new Error("disposed"));
          },
        };
      },
    },
    imageSeedRetry: {
      runWithRetry: async <T>(fn: () => Promise<T>) => await fn(),
    },
    imageCheckDeadline: {
      run: runWithDeadline,
    },
    migrationExpiry: {
      arm: (_name: string, onExpire: () => void) => {
        const timer = setTimeout(onExpire, 5 * 60_000);
        timer.unref?.();
        return {
          dispose() {
            clearTimeout(timer);
          },
        };
      },
    },
    screenshotDeadline: {
      run: runWithDeadline,
    },
    recreateFlushWaitDeadline: {
      run: runWithDeadline,
    },
    flushPendingUploads: options?.flushPendingUploads ?? (async () => {}),
    autoUpdateEnabled: false,
    isInBox: () => false,
    log: options?.log ?? (() => {}),
  });

  const diskPressureReminder: DiskPressureReminderCompat = {
    claim: () => null,
    commit: () => false,
    release() {},
    enroll() {},
    forgetAgent() {},
    shouldRemind: () => false,
    observePressure() {},
  };

  return {
    pool,
    routingSandBox,
    box: hostBox,
    service,
    isAutoUpdateEnabled: false,
    get diskPressureLevel() {
      return null;
    },
    diskPressureReminder,
    subscribeToDiskPressure: (_listener: (level: string | null) => void) => () => {},
    getStatus: async (input?: { id?: string; agentId?: string } | string) =>
      await (service as any).getStatus(normalizeAgentIdInput(input)),
    ensure: async (
      input?: { id?: string; agentId?: string } | string,
      maybeAgentId?: string,
    ) => await (service as any).ensure(normalizeAgentIdInput(input, maybeAgentId)),
    recreate: async (
      input?: { id?: string; agentId?: string } | string,
      _reason?: string,
    ) => await (service as any).recreate(normalizeAgentIdInput(input).id),
    update: async (input?: { id?: string; agentId?: string } | string) =>
      await (service as any).update(normalizeAgentIdInput(input)),
    autoUpdateNow: async () => await (service as any).autoUpdateNow(),
    setMigrating: (input?: { migrating?: boolean } | boolean) => {
      const migrating =
        typeof input === "boolean" ? input : Boolean(input?.migrating);
      (service as any).setMigrating({ migrating });
    },
    subscribe: (listener: (status: any) => void) => service.subscribe(listener),
    releaseAgent: async (agentId: string) => await service.releaseAgent(agentId),
    captureScreenshot: async (agentId?: string) => await service.captureScreenshot(agentId),
    setBusy: (isBusy: boolean) => service.setBusy(isBusy),
    dispose: async () => {
      if (disposed) {
        return;
      }
      disposed = true;
      unsubscribeWindowLifecycle();
      service.dispose();
      await routingSandBox.close();
    },
  };
}

/**
 * Drop-in `HostExtensions.ForeverBox` declaration wrapping `createOpenForeverBoxService(pool)`
 * so `M3-T4` (`open-extension-registry.ts`) or `bootOpenGrokBotService` `hostOptions.foreverBoxExtension`
 * can activate multi-worker remote `:1337`/`:1339` execution in a single line.
 */
export function createOpenForeverBoxExtension(
  pool: WorkerPoolRegistry,
  options?: OpenForeverBoxOptions,
): HostExtensionDeclaration<"forever-box", OpenForeverBoxServiceApi> {
  return defineHostExtension({
    id: HostExtensions.ForeverBox,
    dependencies: [
      HostExtensions.Auth,
      HostExtensions.BoxLifecycle,
      HostExtensions.CodebaseTelemetry,
      HostExtensions.Telemetry,
    ],
    start: (context): OpenForeverBoxServiceApi => {
      const env = context.host?.environment;
      const api = createOpenForeverBoxService(pool, {
        ...options,
        cursorDataDir: options?.cursorDataDir ?? env?.cursorDataDir,
        shellKeepAwakeCapMs:
          options?.shellKeepAwakeCapMs ?? (env as any)?.boxShellKeepAwakeCapMs,
        telemetryBrain: options?.telemetryBrain ?? context.deps?.telemetry?.brain,
        telemetryLogs: options?.telemetryLogs ?? context.deps?.telemetry?.logs,
        lifecycleClient: options?.lifecycleClient ?? context.deps?.["box-lifecycle"],
        flushPendingUploads:
          options?.flushPendingUploads ??
          context.deps?.["codebase-telemetry"]?.flushPendingUploads,
        log: options?.log ?? ((message: string) => context.host?.log?.(message)),
      });

      api.service.start();
      context.onStop(() => api.dispose());
      return api;
    },
  });
}

// Re-export `createBoxTransport` for diagnostics/test convenience if needed.
export { createBoxTransport };
