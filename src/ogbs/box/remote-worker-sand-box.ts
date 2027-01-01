import crypto from "node:crypto";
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

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const {
  ForeverBoxService,
  HostBox,
  HostExtensions,
  LoopbackSandBox,
  SharedDesktopSandBox,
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

interface NativeBoxErrorClasses {
  BoxFileUnreadableError: ErrorConstructor;
  BoxFileTooLargeError: ErrorConstructor;
  SandProtectedPathError: ErrorConstructor;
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
    } catch {
      // Retain clean fallback constructors if probe environment restricts local stat.
    }

    return {
      BoxFileUnreadableError: UnreadableCls,
      BoxFileTooLargeError: TooLargeCls,
      SandProtectedPathError: ProtectedCls,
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

  return [
    `if [ -s ${quotedTarget} ] && ! grep -qF 'OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER' ${quotedTarget} 2>/dev/null; then`,
    "  exit 0;",
    "fi;",
    `node -e ${quotedNodeCode} ${quotedSrcMod} ${quotedTarget}`,
  ].join(" ");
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
}

/**
 * Decoupled cross-host `SandBox` adapter extending `e4c9fc7`'s `LoopbackSandBox` to drive
 * remote `520daed+` `sand` worker containers strictly over `:1337` (`exec-daemon`) and
 * `:1339` (`sand-window-router`) with zero shared filesystem dependencies on Host A.
 */
export class RemoteWorkerSandBox extends LoopbackSandBox {
  public worker: WorkerEndpoint;

  private readonly forkWindowOwnerTokens = new Map<number, string>();
  private readonly forkReadyTimeoutMs: number;
  private readonly remoteWindowTokenDir: string;
  private readonly bootstrapBrowserDriver: boolean;
  private readonly browserDriverSourceModulePath: string;
  private readonly configuredMaxWindows: number | undefined;
  private browserDriverBootstrapped = false;
  private browserDriverBootstrapInFlight: Promise<void> | undefined;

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
  }

  /** Updates live worker metadata (tokens, ports, enabled/healthy flags) in place. */
  public updateWorker(next: WorkerEndpoint): void {
    this.worker = { ...next };
    this.host = next.host;
    this.authToken = next.execToken;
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

    return {
      host: this.worker.host,
      port: this.worker.windowRouterPort,
      authToken: this.worker.execToken,
      headers,
    };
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

    return {
      ...baseConnection,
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
        this.forkWindowOwnerTokens.set(display, token);
        return token;
      }
      return undefined;
    } catch {
      return undefined;
    }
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
      return (this as any).reportWindowShells(effectiveCtx, cached.window);
    }

    windowConnections.delete(cacheKey);
    if (typeof (options as any)?.beforeStart === "function") {
      await (options as any).beforeStart();
    }

    const primary = await this.ensureReady(effectiveCtx, agentId);
    const primaryAccessor = primary.remoteAccessor as ExecutorResourceAccessor;
    await (this as any).runStartWindow(
      effectiveCtx,
      primaryAccessor,
      windowIndex,
      requestedOwnerToken,
      {
        newSeat: (options as any)?.newSeat === true,
        seatTablePath: (options as any)?.seatTablePath,
      },
    );

    const remoteOwnerToken = await this.readRemoteWindowOwnerToken(
      effectiveCtx,
      primaryAccessor,
      windowIndex,
    );
    const resolvedOwnerToken =
      remoteOwnerToken ??
      requestedOwnerToken ??
      this.forkWindowOwnerTokens.get(windowIndex);

    if (resolvedOwnerToken !== undefined) {
      this.forkWindowOwnerTokens.set(windowIndex, resolvedOwnerToken);
    }

    const routerEndpoint = this.forkRouterEndpoint(windowIndex, resolvedOwnerToken);
    await (this as any).waitUntilReady(effectiveCtx, routerEndpoint, this.forkReadyTimeoutMs);
    await this.ensureForkWindowBrowserCdpReadyBestEffort(
      effectiveCtx,
      primaryAccessor,
      windowIndex,
    );

    const createAccessor = (ep: BoxTransportEndpoint): ExecutorResourceAccessor =>
      (((this as any).createRemoteAccessor?.(ep) ??
        createBoxRemoteResourceAccessor(ep)) as ExecutorResourceAccessor);

    const rawRouterAccessor = createAccessor(routerEndpoint);
    const protectedRouterAccessor = ((this as any).protectRemoteAccessor?.(rawRouterAccessor) ??
      rawRouterAccessor) as ExecutorResourceAccessor;

    const wsQuery = `websockify?token=${encodeURIComponent(String(windowIndex))}`;
    const forkWindow: SandBoxWindow = {
      windowIndex,
      computerUse: protectedRouterAccessor,
      vncUrl: `${this.worker.forkVncBaseUrl}/vnc.html?path=${encodeURIComponent(wsQuery)}`,
      mcp: this.buildWindowMcpHost(routerEndpoint),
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
  ): Promise<void> {
    const cdpPort = 9222 + windowIndex;
    try {
      const shell = primaryAccessor.get(shellExecutorResource);
      if (!shell || typeof shell.execute !== "function") {
        return;
      }
      const script = [
        "if [ -x /usr/local/bin/box-chrome ] || [ -x /opt/google/chrome/chrome ]; then",
        `  if ! curl -fsS --max-time 1 http://127.0.0.1:${cdpPort}/json/version >/dev/null 2>&1; then`,
        "    for w in $(seq 1 30); do [ -x /usr/local/bin/box-chrome ] && break; sleep 0.1; done;",
        "    if [ -x /usr/local/bin/box-chrome ]; then",
        `      DISPLAY=:${windowIndex} setsid nohup /usr/local/bin/box-chrome --bwsi --no-first-run --no-default-browser-check about:blank >/tmp/ogbs-box-chrome-${windowIndex}.log 2>&1 </dev/null &`,
        "    fi;",
        `    for i in $(seq 1 70); do curl -fsS --max-time 1 http://127.0.0.1:${cdpPort}/json/version >/dev/null 2>&1 && break; sleep 0.1; done;`,
        "  fi;",
        "fi",
      ].join(" ");
      await shell.execute(
        ctx,
        buildShellExecArgs({
          command: `bash -lc ${shellSingleQuote(script)}`,
          name: "bash",
          workingDirectory: "/",
          toolCallId: `ogbs-ensure-fork-cdp-${windowIndex}`,
          timeoutMs: 12_000,
        }),
      );
    } catch {
      // Non-fatal best-effort warmup; mock workers without box-chrome proceed immediately.
    }
  }

  private buildWindowMcpHost(endpoint: BoxTransportEndpoint): Record<string, unknown> {
    const createAccessor = (ep: BoxTransportEndpoint): ExecutorResourceAccessor =>
      (((this as any).createRemoteAccessor?.(ep) ??
        createBoxRemoteResourceAccessor(ep)) as ExecutorResourceAccessor);

    return {
      loadMcpServers: async (loadCtx: SandContext, configJson: string) => {
        const effectiveCtx = ensureSandContext(loadCtx, "windowLoadMcpServers");
        // Use primary `LoopbackSandBox` helper protocol via transport bound to `endpoint`
        const tempBox = Object.create(this) as RemoteWorkerSandBox;
        tempBox.primaryEndpoint = () => endpoint;
        (tempBox as any).waitUntilReady = async () => {};
        return await LoopbackSandBox.prototype.loadMcpServers.call(
          tempBox,
          effectiveCtx,
          configJson,
        );
      },
      mcpResourceAccessor: async () => createAccessor(endpoint),
    };
  }

  override async releaseWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex?: number,
    options?: Record<string, unknown>,
  ): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "releaseWindow");
    await (super.releaseWindow as any)(effectiveCtx, agentId, windowIndex, options);
    if (typeof windowIndex === "number" && windowIndex >= FIRST_FORK_WINDOW_INDEX) {
      this.forkWindowOwnerTokens.delete(windowIndex);
    }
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
        let ownerToken = this.forkWindowOwnerTokens.get(display);
        if (ownerToken === undefined) {
          const primaryAccessor = (((this as any).createRemoteAccessor?.(this.primaryEndpoint()) ??
            createBoxRemoteResourceAccessor(this.primaryEndpoint())) as ExecutorResourceAccessor);
          ownerToken = await this.readRemoteWindowOwnerToken(
            effectiveCtx,
            primaryAccessor,
            display,
          );
        }

        const endpoint = this.forkRouterEndpoint(display, ownerToken);
        const pingResult = await (this as any).pingBoxClassified(effectiveCtx, endpoint);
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

/**
 * Multi-tenant `SandBox` router implementing `IRoutingWorkerSandBox` and `IRemoteFileBox`.
 * Resolves `agentId -> WorkerEndpoint` via `WorkerPoolRegistry.resolveWorkerForAgent(agentId)`
 * and lazily caches an isolated `SharedDesktopSandBox<RemoteWorkerSandBox>` per `workerId`.
 */
export class RoutingWorkerSandBox implements IRoutingWorkerSandBox, IRemoteFileBox {
  public readonly pool: WorkerPoolRegistry;
  private readonly options: RoutingWorkerSandBoxOptions;
  private readonly workerBoxes = new Map<string, CachedWorkerBoxEntry>();
  private closed = false;

  constructor(pool: WorkerPoolRegistry, options?: RoutingWorkerSandBoxOptions) {
    this.pool = pool;
    this.options = options ?? {};
  }

  public resolveWorkerForAgent(agentId: string): WorkerEndpoint | undefined {
    if (this.closed || !this.pool.isEnabled()) {
      return undefined;
    }
    return this.pool.resolveWorkerForAgent(agentId, this.options.fallbackUserId);
  }

  private getOrCreateWorkerEntry(worker: WorkerEndpoint): CachedWorkerBoxEntry {
    const existing = this.workerBoxes.get(worker.workerId);
    if (existing !== undefined) {
      existing.remoteBox.updateWorker(worker);
      return existing;
    }

    const remoteBox = new RemoteWorkerSandBox(worker, this.options.remoteBoxOptions);
    const sharedBox = new SharedDesktopSandBox(remoteBox, {
      sharedBoxId: worker.workerId,
      persistAssignments: this.options.sharedDesktopOptions?.persistAssignments ?? false,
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
    return await this.forAgent(agentId).ensureReady(effectiveCtx, agentId);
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
    const entry = this.lookupExistingEntryForAgent(agentId);
    if (entry === undefined) {
      return;
    }
    await entry.sharedBox.releaseWindow(ensureSandContext(ctx, "routingReleaseWindow"), agentId);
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

  public async applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void> {
    const effectiveCtx = ensureSandContext(ctx, "routingApplyEnvironment");
    const entries = this.getActiveEntriesForBroadcast();
    await Promise.all(entries.map((entry) => entry.sharedBox.applyEnvironment(effectiveCtx, update)));
  }

  public async loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown> {
    const effectiveCtx = ensureSandContext(ctx, "routingLoadMcpServers");
    const entries = this.getActiveEntriesForBroadcast();
    if (entries.length === 0) {
      return [];
    }
    const results = await Promise.all(
      entries.map((entry) => entry.sharedBox.loadMcpServers(effectiveCtx, configJson)),
    );
    return results[0];
  }

  public async mcpResourceAccessor(ctx: SandContext): Promise<ExecutorResourceAccessor> {
    const effectiveCtx = ensureSandContext(ctx, "routingMcpResourceAccessor");
    const entries = this.getActiveEntriesForBroadcast();
    const primary = entries[0];
    if (!primary) {
      throw new WorkerAccessError({
        message: "No enabled sandbox worker is available for MCP resource access",
        statusCode: 503,
        code: "NO_WORKER_AVAILABLE",
      });
    }
    return await primary.sharedBox.mcpResourceAccessor(effectiveCtx);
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
    const cursorDataDir = this.options.remoteBoxOptions?.cursorDataDir?.trim();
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

  let disposed = false;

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
