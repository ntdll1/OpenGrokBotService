import { execFileSync, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { OGBS_VERSION } from "../config.ts";
import type {
  AcpCliKind,
  BridgeRegistrableTool,
  InternalMcpToolBridge,
  McpToolCallFinishEvent,
  McpToolCallStartEvent,
  SandToolInteractionHandlerLike,
  SessionMcpEndpoints,
} from "./internal-mcp-tool-bridge.ts";
import type { SandContext } from "../../ported/e4c9fc7-core.cjs";

export type { AcpCliKind } from "./internal-mcp-tool-bridge.ts";

export type BwrapMode = "auto" | boolean;

export interface AcpTextPromptBlock {
  type: "text";
  text: string;
}

export interface AcpImagePromptBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export interface AcpResourcePromptBlock {
  type: "resource";
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
}

export type AcpPromptContentBlock =
  | AcpTextPromptBlock
  | AcpImagePromptBlock
  | AcpResourcePromptBlock;

export type AcpPromptInput = string | readonly AcpPromptContentBlock[];

export interface AcpUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thoughtTokens?: number;
  [key: string]: unknown;
}

export interface AcpSessionUpdateEvent {
  sessionUpdate: string;
  raw: Record<string, unknown>;
  textDelta?: string;
  thoughtDelta?: string;
  toolCallId?: string;
  toolName?: string;
  status?: string;
  usage?: AcpUsageSnapshot;
}

export interface AcpPromptTurnResult {
  ogbsSessionId: string;
  remoteSessionId: string;
  stopReason: string;
  assistantText: string;
  thoughtText: string;
  updates: AcpSessionUpdateEvent[];
  usage?: AcpUsageSnapshot;
  rawResult: Record<string, unknown>;
}

export interface AcpSessionNotificationContext {
  agentId: string;
  sessionId: string;
  ogbsSessionId: string;
  remoteSessionId?: string;
  cli: AcpCliKind;
}

export interface AcpReverseRequestAuditRecord {
  timestampMs: number;
  method: string;
  allowed: boolean;
  reason: string;
  toolName?: string;
}

export interface AcpSessionDirectories {
  rootDir: string;
  cwdDir: string;
  homeDir: string;
  codexHomeDir: string;
  geminiDir: string;
  appDataDir: string;
  xdgConfigDir: string;
  xdgCacheDir: string;
  xdgDataDir: string;
  tmpDir: string;
  hookConfigPath: string;
  mcpConfigPath: string;
  lockedPaths: string[];
}

export interface BwrapSpawnSpec {
  command: string;
  args: string[];
  mountedReadOnlyPaths: string[];
  mountedWritablePaths: string[];
}

export interface BuildSanitizedEnvOptions {
  dirs: AcpSessionDirectories;
  hostEnv?: NodeJS.ProcessEnv;
  nodeExecutable?: string;
  extraAllowedEnvKeys?: readonly string[];
  extraEnv?: Record<string, string | undefined>;
}

export interface BuildBwrapSpawnSpecOptions {
  bwrapBinaryPath?: string;
  targetCommand: string;
  targetArgs: readonly string[];
  dirs: AcpSessionDirectories;
  dataDir?: string;
  hostHomeDir?: string;
  nodeExecutable?: string;
  hookScriptPath?: string;
  extraReadOnlyPaths?: readonly string[];
}

export interface EnsureAcpSessionOptions {
  agentId: string;
  sessionId?: string;
  ogbsSessionId?: string;
  tools?: readonly BridgeRegistrableTool[];
  resumeRemoteSessionId?: string;
  cliKind?: AcpCliKind;
  acpCommand?: string;
  acpArgs?: readonly string[];
  sandContext?: SandContext;
  interactionHandler?: SandToolInteractionHandlerLike;
  onMcpToolCallStart?: (event: McpToolCallStartEvent) => void;
  onMcpToolCallFinish?: (event: McpToolCallFinishEvent) => void;
}

export interface PromptAcpSessionOptions extends EnsureAcpSessionOptions {
  prompt: AcpPromptInput;
  onUpdate?: (event: AcpSessionUpdateEvent) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AcpProcessSupervisorOptions {
  cursorScratchDir: string;
  dataDir?: string;
  mcpBridge: InternalMcpToolBridge;
  acpCommand?: string;
  acpArgs?: readonly string[];
  cliKind?: AcpCliKind;
  acpSteeringEnabled?: boolean;
  acpUseBwrap?: BwrapMode;
  bwrapBinaryPath?: string;
  repoRootDir?: string;
  hookScriptPath?: string;
  nodeExecutable?: string;
  hostEnv?: NodeJS.ProcessEnv;
  hostHomeDir?: string;
  agyAuthSourceDir?: string;
  mcpTransportType?: "http" | "sse";
  extraAllowedEnvKeys?: readonly string[];
  extraEnv?: Record<string, string | undefined>;
  rpcTimeoutMs?: number;
  promptTimeoutMs?: number;
  killGraceMs?: number;
  onSessionUpdate?: (ctx: AcpSessionNotificationContext, event: AcpSessionUpdateEvent) => void;
  onReverseRequest?: (
    ctx: AcpSessionNotificationContext,
    record: AcpReverseRequestAuditRecord,
  ) => void;
}

export class AcpSessionTerminatedError extends Error {
  readonly ogbsSessionId: string;

  constructor(ogbsSessionId: string, detail: string) {
    super(`ACP session "${ogbsSessionId}" terminated: ${detail}`);
    this.name = "AcpSessionTerminatedError";
    this.ogbsSessionId = ogbsSessionId;
  }
}

export class AcpJsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`ACP JSON-RPC "${method}" failed (${code}): ${message}`);
    this.name = "AcpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../../..");

const SAFE_BASE_ENV_KEYS = Object.freeze([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const);

/**
 * Explicit hard denylist of `OpenGrokBotService` control-plane and worker secrets.
 * Even if passed in `extraAllowedEnvKeys` or `extraEnv`, these keys are unconditionally stripped.
 */
export const FORBIDDEN_CONTROL_PLANE_ENV_KEYS: ReadonlySet<string> = new Set<string>([
  "ADMIN_LOGIN_PASSWORD",
  "JWT_SECRET",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "SANDBOX_EXEC_TOKEN",
  "SANDBOX_EXEC_PEER_TOKEN",
  "SANDBOX_GATEWAY_TOKEN",
  "SANDBOX_WORKERS_JSON",
  "OIDC_CLIENT_SECRET",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_CONFIG_TOKEN",
  "DATA_DIR",
  "CURSOR_SCRATCH_DIR",
  "AGY_AUTH_SOURCE_DIR",
]);

const FORBIDDEN_ENV_KEY_PATTERN =
  /^(ADMIN_LOGIN_|JWT_SECRET|OPENAI_API_KEY|SANDBOX_EXEC_|SANDBOX_GATEWAY_|SANDBOX_WORKERS_|OIDC_.*SECRET)/i;

const SAFE_ETC_ENTRIES = Object.freeze([
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/localtime",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
] as const);

const MAX_DIAGNOSTIC_LINES = 80;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_KILL_GRACE_MS = 1_500;

function normalizeSessionId(sessionId: string | undefined): string {
  return (sessionId ?? "").trim();
}

function buildCompositeKey(agentId: string, sessionId: string | undefined): string {
  return `${agentId.trim()}::${normalizeSessionId(sessionId)}`;
}

function buildSafeFilesystemKey(agentId: string, sessionId: string | undefined): string {
  const normAgent = agentId.trim();
  const normSession = normalizeSessionId(sessionId);
  const readableAgent = normAgent.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 28) || "agent";
  const readableSession = normSession
    ? normSession.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 20)
    : "default";
  const digest = crypto
    .createHash("sha256")
    .update(`${normAgent}\0${normSession}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  return `${readableAgent}-${readableSession}-${digest}`;
}

function quoteShellTokenIfNeeded(token: string): string {
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(token)) {
    return token;
  }
  return `"${token.replace(/(["\\$`])/g, "\\$1")}"`;
}

function sanitizeToolNameCsv(toolNames: readonly string[]): string {
  return toolNames
    .map((n) => n.trim())
    .filter((n) => /^[A-Za-z0-9_-]+$/.test(n))
    .join(",");
}

/**
 * Auto-detects the target ACP CLI backend (`claude` | `codex` | `agy` | `cursor`) from the executable
 * and argument vector when no explicit `cliKind` override is supplied.
 */
export function detectAcpCliKind(
  acpCommand: string,
  acpArgs: readonly string[] = [],
): AcpCliKind {
  const base = path.basename(acpCommand.trim()).toLowerCase();
  const joined = [base, ...acpArgs.map((a) => path.basename(a).toLowerCase())].join(" ");

  if (base.includes("codex") || joined.includes("codex-acp") || joined.includes("--cli codex")) {
    return "codex";
  }
  if (
    base === "agy" ||
    base.startsWith("agy-") ||
    base.includes("antigravity") ||
    joined.includes("--gemini-dir") ||
    joined.includes("--cli agy")
  ) {
    return "agy";
  }
  if (
    base.includes("cursor") ||
    base.includes("grok-build") ||
    joined.includes("cursor-agent") ||
    joined.includes("--cli cursor")
  ) {
    return "cursor";
  }
  return "claude";
}

/**
 * Normalizes CLI launch arguments per `docs/spec-acp-and-steering.md` §1:
 * - `agy`: ensures `acp --gemini-dir <session_gemini_dir> --app-data-dir <session_app_data_dir>`
 * - `cursor-agent`: ensures `acp` subcommand when invoking real `cursor-agent` binary without `acp`
 */
export function resolveAcpCliLaunchArgs(
  cli: AcpCliKind,
  acpCommand: string,
  configuredArgs: readonly string[],
  dirs: Pick<AcpSessionDirectories, "geminiDir" | "appDataDir">,
): string[] {
  const base = path.basename(acpCommand.trim()).toLowerCase();
  const args = [...configuredArgs];

  if (cli === "agy") {
    const isRealAgyBinary = base === "agy" || base.includes("antigravity");
    if (isRealAgyBinary && !args.includes("acp")) {
      args.unshift("acp");
    }
    if (!args.includes("--gemini-dir") && !args.includes("--gemini_dir")) {
      args.push("--gemini-dir", dirs.geminiDir);
    }
    if (!args.includes("--app-data-dir") && !args.includes("--app_data_dir")) {
      // Real `agy` language server requires `--app-data-dir` to be a relative subdirectory
      // under `--gemini-dir` ("must not be absolute"), whereas mock test scripts inspect full path.
      args.push("--app-data-dir", isRealAgyBinary ? "antigravity-cli" : dirs.appDataDir);
    }
    if (
      isRealAgyBinary &&
      !args.some((a) => a.startsWith("--include-default-customizations"))
    ) {
      args.push("--include-default-customizations=false");
    }
    return args;
  }

  if (cli === "cursor") {
    if ((base === "cursor-agent" || base === "grok-build") && !args.includes("acp")) {
      args.unshift("acp");
    }
    return args;
  }

  return args;
}

/**
 * Builds a strictly allowlisted child `env` object with session-isolated `HOME`, `CODEX_HOME`,
 * `XDG_*`, and `TMPDIR`, guaranteeing zero leakage of `OpenGrokBotService` control-plane secrets.
 */
export function buildSanitizedAcpEnv(options: BuildSanitizedEnvOptions): Record<string, string> {
  const hostEnv = options.hostEnv ?? process.env;
  const env: Record<string, string> = {};

  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = hostEnv[key];
    if (typeof val === "string" && val.length > 0 && !isForbiddenEnvKey(key)) {
      env[key] = val;
    }
  }

  for (const key of options.extraAllowedEnvKeys ?? []) {
    if (isForbiddenEnvKey(key)) {
      continue;
    }
    const val = hostEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }

  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv)) {
      if (isForbiddenEnvKey(key) || typeof val !== "string") {
        continue;
      }
      env[key] = val;
    }
  }

  const nodeBinDir = path.dirname(options.nodeExecutable || process.execPath);
  const basePath = env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const pathSegments = basePath.split(path.delimiter).filter(Boolean);
  if (!pathSegments.includes(nodeBinDir)) {
    pathSegments.unshift(nodeBinDir);
  }

  env.PATH = pathSegments.join(path.delimiter);
  env.HOME = options.dirs.homeDir;
  env.CODEX_HOME = options.dirs.codexHomeDir;
  env.XDG_CONFIG_HOME = options.dirs.xdgConfigDir;
  env.XDG_CACHE_HOME = options.dirs.xdgCacheDir;
  env.XDG_DATA_HOME = options.dirs.xdgDataDir;
  env.TMPDIR = options.dirs.tmpDir;
  env.USER = "ogbs-acp";
  env.LOGNAME = "ogbs-acp";
  env.LANG = env.LANG || "C.UTF-8";
  env.TERM = env.TERM || "dumb";

  // Final defense-in-depth sweep: purge any forbidden key regardless of source
  for (const key of Object.keys(env)) {
    if (isForbiddenEnvKey(key)) {
      delete env[key];
    }
  }

  return env;
}

function isForbiddenEnvKey(key: string): boolean {
  const trimmed = key.trim();
  if (FORBIDDEN_CONTROL_PLANE_ENV_KEYS.has(trimmed) || FORBIDDEN_CONTROL_PLANE_ENV_KEYS.has(trimmed.toUpperCase())) {
    return true;
  }
  return FORBIDDEN_ENV_KEY_PATTERN.test(trimmed);
}

// ============================================================================
// Bubblewrap (`bwrap`) OS Mount & Namespace Isolation Builder & Probe
// ============================================================================

const bwrapSupportCache = new Map<string, { supported: boolean; reason?: string }>();

export function probeBwrapSupport(
  bwrapBinaryPath = "/usr/bin/bwrap",
): { supported: boolean; reason?: string } {
  const cached = bwrapSupportCache.get(bwrapBinaryPath);
  if (cached) {
    return cached;
  }

  if (process.platform !== "linux") {
    const res = { supported: false, reason: `Bubblewrap requires Linux (platform=${process.platform})` };
    bwrapSupportCache.set(bwrapBinaryPath, res);
    return res;
  }

  if (!fs.existsSync(bwrapBinaryPath)) {
    const res = { supported: false, reason: `bwrap binary not found at ${bwrapBinaryPath}` };
    bwrapSupportCache.set(bwrapBinaryPath, res);
    return res;
  }

  try {
    const probeArgs: string[] = ["--unshare-all", "--share-net", "--die-with-parent", "--ro-bind", "/usr", "/usr"];
    for (const sysEntry of ["/bin", "/lib", "/lib64"]) {
      if (!fs.existsSync(sysEntry)) continue;
      const st = fs.lstatSync(sysEntry);
      if (st.isSymbolicLink()) {
        probeArgs.push("--symlink", fs.readlinkSync(sysEntry), sysEntry);
      } else {
        probeArgs.push("--ro-bind", sysEntry, sysEntry);
      }
    }
    probeArgs.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--", "/bin/true");
    execFileSync(bwrapBinaryPath, probeArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3_000,
    });
    const ok = { supported: true };
    bwrapSupportCache.set(bwrapBinaryPath, ok);
    return ok;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const fail = { supported: false, reason };
    bwrapSupportCache.set(bwrapBinaryPath, fail);
    return fail;
  }
}

function isPathEqualOrInside(childPath: string, parentPath: string): boolean {
  const rel = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveExecutableOnPath(
  cmd: string,
  pathEnv?: string,
  hostHomeDir?: string,
): string | undefined {
  if (path.isAbsolute(cmd)) {
    return fs.existsSync(cmd) ? cmd : undefined;
  }
  if (cmd.includes("/")) {
    const resolved = path.resolve(cmd);
    return fs.existsSync(resolved) ? resolved : undefined;
  }
  const searchDirs = (pathEnv || process.env.PATH || "/usr/local/bin:/usr/bin:/bin")
    .split(path.delimiter)
    .filter(Boolean);
  for (const stdDir of ["/usr/local/bin", "/usr/bin", "/bin"]) {
    if (!searchDirs.includes(stdDir)) {
      searchDirs.push(stdDir);
    }
  }
  const effectiveHome = hostHomeDir || os.homedir();
  if (effectiveHome) {
    for (const userBin of [
      path.join(effectiveHome, ".local", "bin"),
      path.join(effectiveHome, "bin"),
    ]) {
      if (!searchDirs.includes(userBin)) {
        searchDirs.push(userBin);
      }
    }
  }
  for (const dir of searchDirs) {
    const candidate = path.join(dir, cmd);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Constructs a `bwrap --unshare-all --share-net --die-with-parent` mount specification where:
 * - Control-plane `${dataDir}` (`.jwt-secret.key`, `auth.db`, `transcript-ledger.db`, `control-plane.db`)
 *   and host `$HOME` are completely unmounted / invisible inside the namespace;
 * - Session working directories (`home`, `codex-home`, `gemini`, `app-data`, `xdg-*`, `tmp`) are isolated;
 * - `<session_cwd>` and all generated `hooks.json` / `.claude/settings.json` / `mcp.json` files are
 *   kernel-locked read-only via `--ro-bind` overlays (`EROFS` on write/chmod).
 */
export function buildBwrapSpawnSpec(options: BuildBwrapSpawnSpecOptions): BwrapSpawnSpec {
  const bwrapBin = options.bwrapBinaryPath ?? "/usr/bin/bwrap";
  const dirs = options.dirs;
  const resolvedDataDir = options.dataDir ? path.resolve(options.dataDir) : undefined;
  const resolvedHostHome = options.hostHomeDir ? path.resolve(options.hostHomeDir) : undefined;
  const resolvedSessionRoot = path.resolve(dirs.rootDir);

  const args: string[] = [
    "--unshare-all",
    "--share-net",
    "--die-with-parent",
  ];
  const mountedReadOnlyPaths: string[] = [];
  const mountedWritablePaths: string[] = [];

  const addRoBind = (targetPath: string) => {
    const resolved = path.resolve(targetPath);
    args.push("--ro-bind", resolved, resolved);
    mountedReadOnlyPaths.push(resolved);
  };

  const addBind = (targetPath: string) => {
    const resolved = path.resolve(targetPath);
    args.push("--bind", resolved, resolved);
    mountedWritablePaths.push(resolved);
  };

  // 1. Read-only OS runtime & linker trees
  if (fs.existsSync("/usr")) {
    addRoBind("/usr");
  }
  for (const sysEntry of ["/bin", "/sbin", "/lib", "/lib64", "/lib32"]) {
    if (!fs.existsSync(sysEntry)) continue;
    const st = fs.lstatSync(sysEntry);
    if (st.isSymbolicLink()) {
      args.push("--symlink", fs.readlinkSync(sysEntry), sysEntry);
    } else {
      addRoBind(sysEntry);
    }
  }

  // 2. Minimal DNS, TLS CA bundle, and dynamic-linker files under `/etc` (no `/etc/shadow` or host secrets)
  for (const etcEntry of SAFE_ETC_ENTRIES) {
    if (fs.existsSync(etcEntry)) {
      args.push("--ro-bind-try", etcEntry, etcEntry);
      mountedReadOnlyPaths.push(etcEntry);
    }
  }

  // 3. Isolated `/proc`, `/dev`, and blank `/tmp` (plus blank `${dataDir}` if outside `/tmp`)
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  if (resolvedDataDir && !isPathEqualOrInside(resolvedDataDir, "/tmp")) {
    args.push("--tmpfs", resolvedDataDir);
  }

  // Helper verifying an auxiliary executable/script mount never exposes `${dataDir}` or host `$HOME`
  const canSafelyMountReadOnlyFile = (
    candidatePath: string,
    opts?: { requireRegularFile?: boolean; allowSingleBinaryUnderHostHome?: boolean },
  ): boolean => {
    const abs = path.resolve(candidatePath);
    if (isPathEqualOrInside(abs, "/usr") || isPathEqualOrInside(abs, "/bin")) {
      return false; // Already covered by `/usr` / `/bin`
    }
    if (
      resolvedDataDir &&
      isPathEqualOrInside(abs, resolvedDataDir) &&
      !isPathEqualOrInside(abs, resolvedSessionRoot)
    ) {
      return false;
    }
    if (!fs.existsSync(abs)) {
      return false;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return false;
    }
    if (opts?.requireRegularFile && !st.isFile()) {
      return false;
    }
    if (resolvedHostHome && isPathEqualOrInside(abs, resolvedHostHome)) {
      if (abs === resolvedHostHome) {
        return false;
      }
      if (!opts?.allowSingleBinaryUnderHostHome || !st.isFile()) {
        return false;
      }
    }
    return true;
  };

  const boundExtraSet = new Set<string>();
  const bindSafeExecutableOrFile = (
    candidatePath: string | undefined,
    opts?: { requireRegularFile?: boolean; allowSingleBinaryUnderHostHome?: boolean },
  ) => {
    if (!candidatePath) return;
    const abs = path.resolve(candidatePath);
    if (boundExtraSet.has(abs) || !canSafelyMountReadOnlyFile(abs, opts)) {
      return;
    }
    boundExtraSet.add(abs);
    addRoBind(abs);
  };

  // 4. Read-only mounts for Node runtime (if outside `/usr`), CLI executable, script arg, and `ogbs-steer-hook.mjs`
  const nodeBin = options.nodeExecutable || process.execPath;
  if (!isPathEqualOrInside(nodeBin, "/usr")) {
    bindSafeExecutableOrFile(nodeBin, {
      requireRegularFile: true,
      allowSingleBinaryUnderHostHome: true,
    });
  }

  const resolvedCmdPath = resolveExecutableOnPath(
    options.targetCommand,
    undefined,
    options.hostHomeDir,
  );
  if (resolvedCmdPath) {
    bindSafeExecutableOrFile(resolvedCmdPath, {
      requireRegularFile: true,
      allowSingleBinaryUnderHostHome: true,
    });
    try {
      const realCmd = fs.realpathSync(resolvedCmdPath);
      if (realCmd !== resolvedCmdPath) {
        bindSafeExecutableOrFile(realCmd, {
          requireRegularFile: true,
          allowSingleBinaryUnderHostHome: true,
        });
      }
    } catch {}
  }

  // Only bind regular script files passed as the entrypoint argument (never arbitrary directory args!)
  const firstScriptArg = options.targetArgs[0];
  if (
    typeof firstScriptArg === "string" &&
    firstScriptArg.startsWith("/") &&
    !isPathEqualOrInside(firstScriptArg, resolvedSessionRoot)
  ) {
    bindSafeExecutableOrFile(firstScriptArg, {
      requireRegularFile: true,
      allowSingleBinaryUnderHostHome: true,
    });
  }

  if (options.hookScriptPath) {
    bindSafeExecutableOrFile(options.hookScriptPath, {
      requireRegularFile: true,
      allowSingleBinaryUnderHostHome: true,
    });
  }

  for (const extraRo of options.extraReadOnlyPaths ?? []) {
    bindSafeExecutableOrFile(extraRo);
  }

  // 5. Session-isolated writable directories
  for (const writableDir of [
    dirs.homeDir,
    dirs.codexHomeDir,
    dirs.geminiDir,
    dirs.appDataDir,
    dirs.xdgConfigDir,
    dirs.xdgCacheDir,
    dirs.xdgDataDir,
    dirs.tmpDir,
  ]) {
    addBind(writableDir);
  }

  // 6. Kernel-enforced read-only `<session_cwd>` and hook/MCP config overlays
  const roOverlayRoots: string[] = [];
  const addOverlayRoBindIfNotCovered = (candidate: string) => {
    const abs = path.resolve(candidate);
    if (!fs.existsSync(abs)) {
      return;
    }
    if (roOverlayRoots.some((existingRoot) => isPathEqualOrInside(abs, existingRoot))) {
      return;
    }
    roOverlayRoots.push(abs);
    addRoBind(abs);
  };

  addOverlayRoBindIfNotCovered(dirs.cwdDir);
  // Sort shorter/parent directory paths first so e.g. `<geminiDir>/config` covers `hooks.json` cleanly
  const sortedLocked = [...dirs.lockedPaths].sort((a, b) => a.length - b.length);
  for (const locked of sortedLocked) {
    addOverlayRoBindIfNotCovered(locked);
  }

  const effectiveTargetCommand = resolvedCmdPath ?? options.targetCommand;
  args.push("--chdir", path.resolve(dirs.cwdDir), "--", effectiveTargetCommand, ...options.targetArgs);

  return {
    command: bwrapBin,
    args,
    mountedReadOnlyPaths,
    mountedWritablePaths,
  };
}

// ============================================================================
// Fail-Closed Reverse `session/request_permission` Tool Allowlist Evaluator
// ============================================================================

/**
 * Evaluates an ACP `session/request_permission` request against the exact per-CLI `ogbs` MCP
 * allowlist (`docs/spec-acp-and-steering.md` §5.1). Any non-`ogbs` host tool or ambiguous
 * payload returns `{ allowed: false }` (Fail-Closed).
 */
export function evaluateAcpToolPermissionAllowlist(
  cli: AcpCliKind,
  params: Record<string, unknown>,
  allowedTools: readonly string[],
): { allowed: boolean; canonicalToolName?: string; reason: string } {
  const allowedSet = new Set(allowedTools.map((t) => t.trim()).filter(Boolean));
  const isRegisteredTool = (toolName: string): boolean => {
    if (!/^[A-Za-z0-9_-]+$/.test(toolName)) {
      return false;
    }
    return allowedSet.size === 0 ? true : allowedSet.has(toolName);
  };

  const toolCall =
    params.toolCall && typeof params.toolCall === "object" && !Array.isArray(params.toolCall)
      ? (params.toolCall as Record<string, unknown>)
      : {};

  const explicitServer =
    typeof toolCall.serverName === "string"
      ? toolCall.serverName
      : typeof params.serverName === "string"
        ? params.serverName
        : undefined;

  const rawNameCandidate =
    (typeof toolCall.name === "string" && toolCall.name.trim()) ||
    (typeof toolCall.toolName === "string" && toolCall.toolName.trim()) ||
    (typeof params.toolName === "string" && params.toolName.trim()) ||
    (typeof params.name === "string" && params.name.trim()) ||
    (typeof toolCall.title === "string" && toolCall.title.trim()) ||
    "";

  if (rawNameCandidate.length === 0) {
    return {
      allowed: false,
      reason: "Missing tool identifier in session/request_permission; denied fail-closed.",
    };
  }

  // Explicit `serverName === "ogbs"` with registered bare tool name
  if (explicitServer === "ogbs" && isRegisteredTool(rawNameCandidate)) {
    return {
      allowed: true,
      canonicalToolName: rawNameCandidate,
      reason: `Approved registered ogbs MCP tool "${rawNameCandidate}"`,
    };
  }

  if (cli === "claude" || cli === "codex") {
    const match = /^mcp__ogbs__([A-Za-z0-9_-]+)$/.exec(rawNameCandidate);
    if (match && isRegisteredTool(match[1]!)) {
      return {
        allowed: true,
        canonicalToolName: match[1]!,
        reason: `Approved ${cli} ogbs MCP tool "${rawNameCandidate}"`,
      };
    }
    return {
      allowed: false,
      reason: "Local host tools are disabled. Use the ogbs MCP sandbox tools instead.",
    };
  }

  if (cli === "agy") {
    const directMatch = /^mcp_ogbs_([A-Za-z0-9_-]+)$/.exec(rawNameCandidate);
    if (directMatch && isRegisteredTool(directMatch[1]!)) {
      return {
        allowed: true,
        canonicalToolName: directMatch[1]!,
        reason: `Approved agy ogbs MCP tool "${rawNameCandidate}"`,
      };
    }
    if (rawNameCandidate === "call_mcp_tool") {
      const rawInput =
        (toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : undefined) ??
        (toolCall.args && typeof toolCall.args === "object" ? toolCall.args : undefined) ??
        (params.args && typeof params.args === "object" ? params.args : undefined);
      const argsObj = (rawInput ?? {}) as Record<string, unknown>;
      const srv = typeof argsObj.ServerName === "string" ? argsObj.ServerName : "";
      const targetTool = typeof argsObj.ToolName === "string" ? argsObj.ToolName : "";
      if (srv === "ogbs" && isRegisteredTool(targetTool)) {
        return {
          allowed: true,
          canonicalToolName: targetTool,
          reason: `Approved agy lazy call_mcp_tool(ogbs, ${targetTool})`,
        };
      }
    }
    if (rawNameCandidate === "read_file") {
      const rawInput =
        (toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : undefined) ??
        (toolCall.args && typeof toolCall.args === "object" ? toolCall.args : undefined) ??
        (params.args && typeof params.args === "object" ? params.args : undefined);
      const argsObj = (rawInput ?? {}) as Record<string, unknown>;
      const rawPath =
        typeof argsObj.Path === "string"
          ? argsObj.Path
          : typeof argsObj.path === "string"
            ? argsObj.path
            : "";
      const schemaMatch = /^\/[^\0\r\n]*\/mcp\/ogbs\/([A-Za-z0-9_-]+)\.(?:json|md)$/.exec(
        rawPath,
      );
      if (
        schemaMatch &&
        !rawPath.split("/").includes("..") &&
        (schemaMatch[1] === "instructions" || isRegisteredTool(schemaMatch[1]!))
      ) {
        return {
          allowed: true,
          reason: `Approved agy lazy ogbs MCP schema inspection (${schemaMatch[1]})`,
        };
      }
    }
    return {
      allowed: false,
      reason: "Local host tools are disabled. Use the ogbs MCP sandbox tools instead.",
    };
  }

  // `cursor` (`cursor-agent acp`) -> `MCP:<toolName>` strictly matched against session's registered tools
  const cursorMatch = /^MCP:([A-Za-z0-9_-]+)$/.exec(rawNameCandidate);
  if (cursorMatch && allowedSet.has(cursorMatch[1]!)) {
    return {
      allowed: true,
      canonicalToolName: cursorMatch[1]!,
      reason: `Approved cursor ogbs MCP tool "${rawNameCandidate}"`,
    };
  }

  return {
    allowed: false,
    reason: "Local host tools are disabled. Use the ogbs MCP sandbox tools instead.",
  };
}

// ============================================================================
// Per-CLI Hook & MCP Configuration File Provisioner + Read-Only Permission Lock
// ============================================================================

function copyHostAuthReadOnlyIfPresent(
  srcPath: string,
  destPath: string,
  mode = 0o400,
): boolean {
  try {
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      return false;
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(destPath)) {
      fs.chmodSync(destPath, 0o600);
    }
    fs.copyFileSync(srcPath, destPath);
    fs.chmodSync(destPath, mode);
    return true;
  } catch {
    // Best-effort OAuth credential provisioning when running without host CLI login
    return false;
  }
}

const AGY_SESSION_AUTH_FILENAMES = Object.freeze([
  "antigravity-oauth-token-unified",
  "antigravity-oauth-token",
  "installation_id",
  "jetski_state.pbtxt",
  "settings.json",
  "cache/default_project_id.txt",
  "cache/onboarding.json",
  "auth.json",
  "oauth_creds.json",
  "google_accounts.json",
] as const);

function provisionAgySessionAuthFiles(params: {
  hostHome?: string;
  agyAuthSourceDir?: string;
  homeDir: string;
  xdgConfigDir: string;
  geminiDir: string;
  appDataDir: string;
}): void {
  const sourceDirs: string[] = [];
  const pushUniqueDir = (candidate: string | undefined) => {
    if (!candidate || !candidate.trim()) return;
    const resolved = path.resolve(candidate.trim());
    if (!sourceDirs.includes(resolved)) {
      sourceDirs.push(resolved);
    }
  };

  if (params.agyAuthSourceDir) {
    const baseSrc = path.resolve(params.agyAuthSourceDir);
    pushUniqueDir(baseSrc);
    pushUniqueDir(path.join(baseSrc, "antigravity-cli"));
    pushUniqueDir(path.join(baseSrc, "gemini", "antigravity-cli"));
    pushUniqueDir(path.join(baseSrc, "gemini"));
  }
  if (params.hostHome) {
    pushUniqueDir(path.join(params.hostHome, ".gemini", "antigravity-cli"));
    pushUniqueDir(
      path.join(params.hostHome, ".openclaw", "acpx", "agy-contained", "gemini", "antigravity-cli"),
    );
    pushUniqueDir(path.join(params.hostHome, ".gemini"));
    pushUniqueDir(path.join(params.hostHome, ".config", "antigravity"));
  }

  if (sourceDirs.length === 0) {
    return;
  }

  const geminiAntigravitySubdir = path.join(params.geminiDir, "antigravity-cli");
  for (const fileName of AGY_SESSION_AUTH_FILENAMES) {
    for (const srcDir of sourceDirs) {
      const candidateSrc = path.join(srcDir, fileName);
      if (copyHostAuthReadOnlyIfPresent(candidateSrc, path.join(params.appDataDir, fileName), 0o600)) {
        copyHostAuthReadOnlyIfPresent(
          candidateSrc,
          path.join(geminiAntigravitySubdir, fileName),
          0o600,
        );
        if (fileName === "oauth_creds.json" || fileName === "google_accounts.json") {
          copyHostAuthReadOnlyIfPresent(candidateSrc, path.join(params.geminiDir, fileName), 0o600);
        }
        break;
      }
    }
  }

  // Headless / `bwrap` isolation runs without exposing the host D-Bus keyring socket; in headless
  // file-based token mode (`composite_token_storage.go`), `agy` reads `antigravity-oauth-token`
  // whereas D-Bus desktop logins persist the same token file as `antigravity-oauth-token-unified`.
  for (const targetDir of [params.appDataDir, geminiAntigravitySubdir]) {
    const unifiedPath = path.join(targetDir, "antigravity-oauth-token-unified");
    const legacyFileTokenPath = path.join(targetDir, "antigravity-oauth-token");
    if (fs.existsSync(unifiedPath) && !fs.existsSync(legacyFileTokenPath)) {
      copyHostAuthReadOnlyIfPresent(unifiedPath, legacyFileTokenPath, 0o600);
    }
  }

  if (params.hostHome) {
    const unifiedMarkerSrc = path.join(params.hostHome, ".gemini", "antigravity-unified-session");
    if (fs.existsSync(unifiedMarkerSrc)) {
      copyHostAuthReadOnlyIfPresent(
        unifiedMarkerSrc,
        path.join(params.homeDir, ".gemini", "antigravity-unified-session"),
        0o600,
      );
      copyHostAuthReadOnlyIfPresent(
        unifiedMarkerSrc,
        path.join(params.geminiDir, "antigravity-unified-session"),
        0o600,
      );
    }
    const credScopeSrc = path.join(
      params.hostHome,
      ".config",
      "antigravity",
      "credential-user-scope",
    );
    if (fs.existsSync(credScopeSrc)) {
      copyHostAuthReadOnlyIfPresent(
        credScopeSrc,
        path.join(params.homeDir, ".config", "antigravity", "credential-user-scope"),
        0o600,
      );
      copyHostAuthReadOnlyIfPresent(
        credScopeSrc,
        path.join(params.xdgConfigDir, "antigravity", "credential-user-scope"),
        0o600,
      );
    }
  }
}

function writeReadOnlyJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(filePath)) {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
  }
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o444,
  });
  fs.chmodSync(filePath, 0o444);
}

function writeReadOnlyTextFile(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(filePath)) {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
  }
  fs.writeFileSync(filePath, text, {
    encoding: "utf8",
    mode: 0o444,
  });
  fs.chmodSync(filePath, 0o444);
}

export function unlockDirectoryTreePermissions(targetPath: string): void {
  if (!fs.existsSync(targetPath)) {
    return;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    return;
  }
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(targetPath, 0o700);
    } catch {}
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(targetPath);
    } catch {}
    for (const entry of entries) {
      unlockDirectoryTreePermissions(path.join(targetPath, entry));
    }
  } else {
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {}
  }
}

interface ProvisionSessionWorkspaceParams {
  rootDir: string;
  cli: AcpCliKind;
  ogbsSessionId: string;
  hookToken: string;
  drainUrl: string;
  steeringEnabled: boolean;
  allowedTools: readonly string[];
  hookScriptPath: string;
  mcpEndpoints: SessionMcpEndpoints;
  hostHomeDir?: string;
  agyAuthSourceDir?: string;
}

function buildSteerHookCommand(params: {
  hookScriptPath: string;
  cli: AcpCliKind;
  event: string;
  ogbsSessionId: string;
  hookToken: string;
  drainUrl: string;
  steeringEnabled: boolean;
  allowedToolsCsv: string;
}): string {
  const parts = [
    "node",
    quoteShellTokenIfNeeded(params.hookScriptPath),
    "--cli",
    params.cli,
    "--event",
    params.event,
    "--ogbs-session",
    quoteShellTokenIfNeeded(params.ogbsSessionId),
    "--token",
    quoteShellTokenIfNeeded(params.hookToken),
    "--drain-url",
    quoteShellTokenIfNeeded(params.drainUrl),
    "--steering-enabled",
    params.steeringEnabled ? "true" : "false",
    "--allowed-tools",
    params.allowedToolsCsv.length > 0 ? params.allowedToolsCsv : '""',
  ];
  return parts.join(" ");
}

function provisionIsolatedSessionWorkspace(
  params: ProvisionSessionWorkspaceParams,
): AcpSessionDirectories {
  unlockDirectoryTreePermissions(params.rootDir);

  const cwdDir = path.join(params.rootDir, "cwd");
  const homeDir = path.join(params.rootDir, "home");
  const codexHomeDir = path.join(params.rootDir, "codex-home");
  const geminiDir = path.join(params.rootDir, "gemini");
  const appDataDir = path.join(params.rootDir, "app-data");
  const xdgConfigDir = path.join(params.rootDir, "xdg-config");
  const xdgCacheDir = path.join(params.rootDir, "xdg-cache");
  const xdgDataDir = path.join(params.rootDir, "xdg-data");
  const tmpDir = path.join(params.rootDir, "tmp");

  for (const dir of [
    params.rootDir,
    cwdDir,
    homeDir,
    codexHomeDir,
    geminiDir,
    appDataDir,
    xdgConfigDir,
    xdgCacheDir,
    xdgDataDir,
    tmpDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const allowedToolsCsv = sanitizeToolNameCsv(params.allowedTools);
  const mkCmd = (event: string) =>
    buildSteerHookCommand({
      hookScriptPath: params.hookScriptPath,
      cli: params.cli,
      event,
      ogbsSessionId: params.ogbsSessionId,
      hookToken: params.hookToken,
      drainUrl: params.drainUrl,
      steeringEnabled: params.steeringEnabled,
      allowedToolsCsv,
    });

  const hostHome = params.hostHomeDir;
  let hookConfigPath = "";
  let mcpConfigPath = "";
  const lockedPaths: string[] = [];

  if (params.cli === "claude") {
    if (hostHome) {
      copyHostAuthReadOnlyIfPresent(
        path.join(hostHome, ".claude", ".credentials.json"),
        path.join(homeDir, ".claude", ".credentials.json"),
      );
    }

    const claudeDir = path.join(cwdDir, ".claude");
    hookConfigPath = path.join(claudeDir, "settings.json");
    mcpConfigPath = path.join(cwdDir, ".mcp.json");

    writeReadOnlyJsonFile(hookConfigPath, {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: mkCmd("PreToolUse") }],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: mkCmd("PostToolUse") }],
          },
        ],
        Stop: [
          {
            hooks: [{ type: "command", command: mkCmd("Stop") }],
          },
        ],
      },
    });

    writeReadOnlyJsonFile(mcpConfigPath, {
      mcpServers: {
        ogbs: {
          type: "http",
          url: params.mcpEndpoints.streamableHttpUrl,
          headers: {
            Authorization: `Bearer ${params.mcpEndpoints.sessionToken}`,
          },
        },
      },
    });

    fs.chmodSync(claudeDir, 0o555);
    lockedPaths.push(hookConfigPath, mcpConfigPath, claudeDir);
  } else if (params.cli === "codex") {
    if (hostHome) {
      copyHostAuthReadOnlyIfPresent(
        path.join(hostHome, ".codex", "auth.json"),
        path.join(codexHomeDir, "auth.json"),
      );
    }

    hookConfigPath = path.join(codexHomeDir, "hooks.json");
    mcpConfigPath = path.join(codexHomeDir, "mcp.json");
    const codexTomlPath = path.join(codexHomeDir, "config.toml");

    writeReadOnlyJsonFile(hookConfigPath, {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: mkCmd("PreToolUse") }],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: mkCmd("PostToolUse") }],
          },
        ],
        Stop: [
          {
            hooks: [{ type: "command", command: mkCmd("Stop") }],
          },
        ],
      },
    });

    writeReadOnlyJsonFile(mcpConfigPath, {
      mcpServers: {
        ogbs: {
          type: "http",
          url: params.mcpEndpoints.streamableHttpUrl,
          headers: {
            Authorization: `Bearer ${params.mcpEndpoints.sessionToken}`,
          },
        },
      },
    });

    writeReadOnlyTextFile(
      codexTomlPath,
      [
        "[features]",
        "codex_hooks = true",
        "",
        "[mcp_servers.ogbs]",
        `url = ${JSON.stringify(params.mcpEndpoints.streamableHttpUrl)}`,
        "",
      ].join("\n"),
    );

    lockedPaths.push(hookConfigPath, mcpConfigPath, codexTomlPath);
  } else if (params.cli === "agy") {
    provisionAgySessionAuthFiles({
      hostHome: hostHome,
      agyAuthSourceDir: params.agyAuthSourceDir,
      homeDir,
      xdgConfigDir,
      geminiDir,
      appDataDir,
    });

    const geminiConfigDir = path.join(geminiDir, "config");
    hookConfigPath = path.join(geminiConfigDir, "hooks.json");
    mcpConfigPath = path.join(geminiConfigDir, "mcp_config.json");

    // Verified against `agy-customizations/docs/hooks.md` & `docs/spec-acp-and-steering.md` §4.3:
    // - Top-level key is the hook name (`ogbs-steer`)
    // - `PreToolUse` is Grouped (`matcher` + `hooks`), `PreInvocation` & `Stop` are Flat handler lists
    // - `agy` NEVER registers `PostToolUse`!
    writeReadOnlyJsonFile(hookConfigPath, {
      "ogbs-steer": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: mkCmd("PreToolUse") }],
          },
        ],
        PreInvocation: [{ type: "command", command: mkCmd("PreInvocation") }],
        Stop: [{ type: "command", command: mkCmd("Stop") }],
      },
    });

    writeReadOnlyJsonFile(mcpConfigPath, {
      mcpServers: {
        ogbs: {
          url: params.mcpEndpoints.streamableHttpUrl,
        },
      },
    });

    fs.chmodSync(geminiConfigDir, 0o555);
    lockedPaths.push(hookConfigPath, mcpConfigPath, geminiConfigDir);
  } else {
    // `cursor` (`cursor-agent acp`)
    if (hostHome) {
      copyHostAuthReadOnlyIfPresent(
        path.join(hostHome, ".config", "cursor", "auth.json"),
        path.join(xdgConfigDir, "cursor", "auth.json"),
      );
    }

    const cursorDir = path.join(cwdDir, ".cursor");
    hookConfigPath = path.join(cursorDir, "hooks.json");
    mcpConfigPath = path.join(cursorDir, "mcp.json");

    writeReadOnlyJsonFile(hookConfigPath, {
      version: 1,
      hooks: {
        preToolUse: [
          {
            command: mkCmd("preToolUse"),
            failClosed: true,
          },
        ],
        postToolUse: [
          {
            command: mkCmd("postToolUse"),
          },
        ],
        stop: [
          {
            command: mkCmd("stop"),
          },
        ],
        afterAgentThought: [
          {
            command: mkCmd("afterAgentThought"),
          },
        ],
        afterAgentResponse: [
          {
            command: mkCmd("afterAgentResponse"),
          },
        ],
      },
    });

    writeReadOnlyJsonFile(mcpConfigPath, {
      mcpServers: {
        ogbs: {
          url: params.mcpEndpoints.streamableHttpUrl,
          headers: {
            Authorization: `Bearer ${params.mcpEndpoints.sessionToken}`,
          },
        },
      },
    });

    fs.chmodSync(cursorDir, 0o555);
    lockedPaths.push(hookConfigPath, mcpConfigPath, cursorDir);
  }

  // Lock `<session_cwd>` read-only (`0o555`) so subprocesses cannot unlink or rename `.claude` / `.cursor`
  fs.chmodSync(cwdDir, 0o555);
  lockedPaths.push(cwdDir);

  return {
    rootDir: params.rootDir,
    cwdDir,
    homeDir,
    codexHomeDir,
    geminiDir,
    appDataDir,
    xdgConfigDir,
    xdgCacheDir,
    xdgDataDir,
    tmpDir,
    hookConfigPath,
    mcpConfigPath,
    lockedPaths,
  };
}

// ============================================================================
// ACP `session/update` & Prompt Block Normalizers
// ============================================================================

function normalizePromptInputToBlocks(input: AcpPromptInput): AcpPromptContentBlock[] {
  if (typeof input === "string") {
    return [{ type: "text", text: input }];
  }
  const blocks: AcpPromptContentBlock[] = [];
  for (const block of input) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (block.type === "image" && typeof block.data === "string") {
      const dataUrlMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(block.data.trim());
      if (dataUrlMatch) {
        blocks.push({
          type: "image",
          data: dataUrlMatch[2]!.replace(/\s+/g, ""),
          mimeType: dataUrlMatch[1]!.toLowerCase(),
        });
      } else {
        blocks.push({
          type: "image",
          data: block.data,
          mimeType: block.mimeType || "image/png",
        });
      }
    } else if (block.type === "resource" && block.resource && typeof block.resource === "object") {
      blocks.push({
        type: "resource",
        resource: { ...block.resource },
      });
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return blocks;
}

function extractTextFromUpdateChunk(updateObj: Record<string, unknown>): string | undefined {
  if (typeof updateObj.text === "string") {
    return updateObj.text;
  }
  const content = updateObj.content;
  if (typeof content === "string") {
    return content;
  }
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const cObj = content as Record<string, unknown>;
    if (typeof cObj.text === "string") {
      return cObj.text;
    }
  }
  return undefined;
}

function parseAcpSessionUpdate(rawParams: Record<string, unknown>): AcpSessionUpdateEvent {
  const updateObj =
    rawParams.update && typeof rawParams.update === "object" && !Array.isArray(rawParams.update)
      ? (rawParams.update as Record<string, unknown>)
      : rawParams;

  const sessionUpdate =
    (typeof updateObj.sessionUpdate === "string" && updateObj.sessionUpdate) ||
    (typeof updateObj.type === "string" && updateObj.type) ||
    "unknown";

  const event: AcpSessionUpdateEvent = {
    sessionUpdate,
    raw: updateObj,
  };

  if (sessionUpdate === "agent_message_chunk") {
    const text = extractTextFromUpdateChunk(updateObj);
    if (text !== undefined) {
      event.textDelta = text;
    }
  } else if (sessionUpdate === "agent_thought_chunk") {
    const thought = extractTextFromUpdateChunk(updateObj);
    if (thought !== undefined) {
      event.thoughtDelta = thought;
    }
  } else if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
    if (typeof updateObj.toolCallId === "string") {
      event.toolCallId = updateObj.toolCallId;
    }
    const name =
      (typeof updateObj.toolName === "string" && updateObj.toolName) ||
      (typeof updateObj.name === "string" && updateObj.name) ||
      (typeof updateObj.title === "string" && updateObj.title) ||
      undefined;
    if (name) {
      event.toolName = name;
    }
    if (typeof updateObj.status === "string") {
      event.status = updateObj.status;
    }
  } else if (sessionUpdate === "usage_update") {
    const usageSrc =
      updateObj.usage && typeof updateObj.usage === "object" && !Array.isArray(updateObj.usage)
        ? (updateObj.usage as Record<string, unknown>)
        : updateObj;
    const usage: AcpUsageSnapshot = { ...usageSrc };
    if (typeof usageSrc.inputTokens === "number") usage.inputTokens = usageSrc.inputTokens;
    if (typeof usageSrc.outputTokens === "number") usage.outputTokens = usageSrc.outputTokens;
    if (typeof usageSrc.totalTokens === "number") usage.totalTokens = usageSrc.totalTokens;
    if (typeof usageSrc.used === "number" && usage.totalTokens === undefined) {
      usage.totalTokens = usageSrc.used;
    }
    event.usage = usage;
  }

  return event;
}

// ============================================================================
// `ManagedAcpSession` — Single ACP Stdio Process + Turn Mutex + Fail-Closed Reverse RPCs
// ============================================================================

interface PendingRpcEntry {
  readonly method: string;
  readonly timer: NodeJS.Timeout;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveTurnCollector {
  readonly onUpdate?: (event: AcpSessionUpdateEvent) => void;
  readonly updates: AcpSessionUpdateEvent[];
  assistantChunks: string[];
  thoughtChunks: string[];
  latestUsage?: AcpUsageSnapshot;
  cancelled: boolean;
}

export interface ManagedAcpSessionInit {
  agentId: string;
  sessionId: string;
  ogbsSessionId: string;
  cli: AcpCliKind;
  dirs: AcpSessionDirectories;
  mcpBridge: InternalMcpToolBridge;
  mcpEndpoints: SessionMcpEndpoints;
  mcpTransportType: "http" | "sse";
  spawnCommand: string;
  spawnArgs: string[];
  usingBwrap: boolean;
  bwrapSpec?: BwrapSpawnSpec;
  sanitizedEnv: Record<string, string>;
  rpcTimeoutMs: number;
  promptTimeoutMs: number;
  killGraceMs: number;
  resumeRemoteSessionId?: string;
  onSessionUpdate?: (ctx: AcpSessionNotificationContext, event: AcpSessionUpdateEvent) => void;
  onReverseRequest?: (
    ctx: AcpSessionNotificationContext,
    record: AcpReverseRequestAuditRecord,
  ) => void;
  onExited?: () => void;
}

export class ManagedAcpSession {
  readonly agentId: string;
  readonly sessionId: string;
  readonly ogbsSessionId: string;
  readonly cli: AcpCliKind;
  readonly dirs: AcpSessionDirectories;
  readonly mcpEndpoints: SessionMcpEndpoints;
  readonly usingBwrap: boolean;
  readonly bwrapSpec?: BwrapSpawnSpec;
  readonly sanitizedEnv: Readonly<Record<string, string>>;
  readonly spawnCommand: string;
  readonly spawnArgs: readonly string[];

  readonly reverseRequestAudit: AcpReverseRequestAuditRecord[] = [];
  readonly recentDiagnostics: string[] = [];

  private readonly mcpBridge: InternalMcpToolBridge;
  private readonly mcpTransportType: "http" | "sse";
  private readonly rpcTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly resumeRemoteSessionId?: string;
  private readonly onSessionUpdate?: (
    ctx: AcpSessionNotificationContext,
    event: AcpSessionUpdateEvent,
  ) => void;
  private readonly onReverseRequest?: (
    ctx: AcpSessionNotificationContext,
    record: AcpReverseRequestAuditRecord,
  ) => void;
  private readonly onExited?: () => void;

  private child: ChildProcessWithoutNullStreams | undefined;
  private stdoutRemainder = "";
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number | string, PendingRpcEntry>();
  private handshakePromise: Promise<string> | undefined;
  private negotiatedServerInfo: Record<string, unknown> | undefined;
  private establishedRemoteSessionId: string | undefined;
  private activeTurnCollector: ActiveTurnCollector | undefined;
  private turnQueueTail: Promise<void> = Promise.resolve();
  private closed = false;
  private exitReason = "not started";

  constructor(init: ManagedAcpSessionInit) {
    this.agentId = init.agentId;
    this.sessionId = init.sessionId;
    this.ogbsSessionId = init.ogbsSessionId;
    this.cli = init.cli;
    this.dirs = init.dirs;
    this.mcpBridge = init.mcpBridge;
    this.mcpEndpoints = init.mcpEndpoints;
    this.mcpTransportType = init.mcpTransportType;
    this.spawnCommand = init.spawnCommand;
    this.spawnArgs = [...init.spawnArgs];
    this.usingBwrap = init.usingBwrap;
    this.bwrapSpec = init.bwrapSpec;
    this.sanitizedEnv = Object.freeze({ ...init.sanitizedEnv });
    this.rpcTimeoutMs = init.rpcTimeoutMs;
    this.promptTimeoutMs = init.promptTimeoutMs;
    this.killGraceMs = init.killGraceMs;
    this.resumeRemoteSessionId = init.resumeRemoteSessionId;
    this.onSessionUpdate = init.onSessionUpdate;
    this.onReverseRequest = init.onReverseRequest;
    this.onExited = init.onExited;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get isAlive(): boolean {
    return (
      !this.closed &&
      this.child !== undefined &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  get remoteSessionId(): string | undefined {
    return this.establishedRemoteSessionId;
  }

  get mcpToken(): string {
    return this.mcpEndpoints.sessionToken;
  }

  get hookToken(): string {
    return this.mcpEndpoints.hookToken ?? "";
  }

  get serverInfo(): Record<string, unknown> | undefined {
    return this.negotiatedServerInfo;
  }

  get hasActiveTurn(): boolean {
    return this.activeTurnCollector !== undefined;
  }

  async startAndInitialize(): Promise<string> {
    if (this.closed) {
      throw new AcpSessionTerminatedError(this.ogbsSessionId, this.exitReason);
    }
    if (this.handshakePromise) {
      return await this.handshakePromise;
    }

    this.handshakePromise = this.performStartAndHandshake();
    return await this.handshakePromise;
  }

  private async performStartAndHandshake(): Promise<string> {
    const proc = spawn(this.spawnCommand, [...this.spawnArgs], {
      cwd: this.dirs.cwdDir,
      env: { ...this.sanitizedEnv },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          this.pushDiagnostic(`[stderr] ${trimmed}`);
        }
      }
    });

    proc.once("error", (err) => {
      this.handleProcessTermination(`spawn error: ${err.message}`);
    });

    proc.once("exit", (code, signal) => {
      this.handleProcessTermination(`exit code=${String(code)} signal=${String(signal)}`);
    });

    // 1. ACP `initialize` (`protocolVersion: 1`, `fs: false`, `terminal: false`)
    const initRes = (await this.sendRpcRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: {
          name: "OpenGrokBotService",
          version: OGBS_VERSION,
        },
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          terminal: false,
        },
      },
      this.rpcTimeoutMs,
    )) as Record<string, unknown> | undefined;

    this.negotiatedServerInfo = initRes ?? {};

    // 2. ACP `session/load` (when resuming) or `session/new`
    const mcpServerDescriptor = {
      name: "ogbs",
      type: this.mcpTransportType,
      url:
        this.mcpTransportType === "sse"
          ? this.mcpEndpoints.sseUrl
          : this.mcpEndpoints.streamableHttpUrl,
      headers: [
        {
          name: "Authorization",
          value: `Bearer ${this.mcpEndpoints.sessionToken}`,
        },
      ],
    };

    const metaPayload: Record<string, unknown> | undefined =
      this.cli === "claude"
        ? {
            claudeCode: {
              options: {
                tools: [],
                strictMcpConfig: true,
                settingSources: ["project"],
              },
            },
          }
        : undefined;

    if (this.resumeRemoteSessionId) {
      try {
        const loadRes = (await this.sendRpcRequest(
          "session/load",
          {
            sessionId: this.resumeRemoteSessionId,
            cwd: this.dirs.cwdDir,
            mcpServers: [mcpServerDescriptor],
            ...(metaPayload ? { _meta: metaPayload } : {}),
          },
          this.rpcTimeoutMs,
        )) as Record<string, unknown> | undefined;

        const loadedId =
          typeof loadRes?.sessionId === "string" && loadRes.sessionId.length > 0
            ? loadRes.sessionId
            : this.resumeRemoteSessionId;
        this.establishedRemoteSessionId = loadedId;
        return loadedId;
      } catch (err) {
        this.pushDiagnostic(
          `[session/load fallback] ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const newRes = (await this.sendRpcRequest(
      "session/new",
      {
        cwd: this.dirs.cwdDir,
        mcpServers: [mcpServerDescriptor],
        ...(metaPayload ? { _meta: metaPayload } : {}),
      },
      this.rpcTimeoutMs,
    )) as Record<string, unknown> | undefined;

    const remoteId =
      typeof newRes?.sessionId === "string" && newRes.sessionId.trim().length > 0
        ? newRes.sessionId.trim()
        : this.ogbsSessionId;
    this.establishedRemoteSessionId = remoteId;
    return remoteId;
  }

  /**
   * Enqueues and executes a single `session/prompt` turn under the per-session mutex so two
   * concurrent `session/prompt` calls can NEVER interleave on the same ACP `sessionId`.
   */
  async prompt(
    input: AcpPromptInput,
    options?: {
      onUpdate?: (event: AcpSessionUpdateEvent) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<AcpPromptTurnResult> {
    const runTurn = async (): Promise<AcpPromptTurnResult> => {
      const remoteSessionId = await this.startAndInitialize();
      if (options?.signal?.aborted) {
        throw new Error("ACP prompt aborted before dispatch");
      }

      const collector: ActiveTurnCollector = {
        onUpdate: options?.onUpdate,
        updates: [],
        assistantChunks: [],
        thoughtChunks: [],
        cancelled: false,
      };
      this.activeTurnCollector = collector;

      const onAbort = () => {
        void this.cancelActiveTurn();
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const blocks = normalizePromptInputToBlocks(input);
        const rawRes = (await this.sendRpcRequest(
          "session/prompt",
          {
            sessionId: remoteSessionId,
            prompt: blocks,
          },
          options?.timeoutMs ?? this.promptTimeoutMs,
        )) as Record<string, unknown> | undefined;

        const rawObj = rawRes && typeof rawRes === "object" ? rawRes : {};
        const stopReason =
          typeof rawObj.stopReason === "string" && rawObj.stopReason.length > 0
            ? rawObj.stopReason
            : collector.cancelled
              ? "cancelled"
              : "end_turn";

        return {
          ogbsSessionId: this.ogbsSessionId,
          remoteSessionId,
          stopReason,
          assistantText: collector.assistantChunks.join(""),
          thoughtText: collector.thoughtChunks.join(""),
          updates: collector.updates,
          ...(collector.latestUsage ? { usage: collector.latestUsage } : {}),
          rawResult: rawObj,
        };
      } finally {
        options?.signal?.removeEventListener("abort", onAbort);
        if (this.activeTurnCollector === collector) {
          this.activeTurnCollector = undefined;
        }
      }
    };

    const nextTurnPromise = this.turnQueueTail.then(runTurn, runTurn);
    this.turnQueueTail = nextTurnPromise.then(
      () => undefined,
      () => undefined,
    );
    return await nextTurnPromise;
  }

  /**
   * Immediately sends an ACP `session/cancel` notification to interrupt an active turn without
   * waiting on the turn mutex.
   */
  async cancelActiveTurn(): Promise<boolean> {
    if (!this.isAlive || !this.establishedRemoteSessionId) {
      return false;
    }
    if (this.activeTurnCollector) {
      this.activeTurnCollector.cancelled = true;
    }
    this.writeJsonRpcFrame({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: {
        sessionId: this.establishedRemoteSessionId,
      },
    });
    return true;
  }

  /**
   * Terminates the child process group (`SIGTERM` -> `SIGKILL`), unregisters MCP session state,
   * unlocks read-only hook directories, and removes temporary session files.
   */
  async terminate(options?: { removeWorkspace?: boolean }): Promise<void> {
    const removeWorkspace = options?.removeWorkspace !== false;
    if (!this.closed) {
      this.closed = true;
      this.exitReason = "terminated by supervisor";
      this.rejectAllPendingRpcs(
        new AcpSessionTerminatedError(this.ogbsSessionId, "session terminated by supervisor"),
      );
    }

    this.mcpBridge.unregisterSession(this.ogbsSessionId);

    const proc = this.child;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exitWait = new Promise<void>((resolve) => {
        proc.once("exit", () => resolve());
      });

      try {
        proc.stdin.end();
      } catch {}

      this.signalProcessTree(proc.pid, "SIGTERM");

      let graceTimer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        exitWait.then(() => false),
        new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(() => resolve(true), this.killGraceMs);
          graceTimer.unref?.();
        }),
      ]);
      if (graceTimer) {
        clearTimeout(graceTimer);
      }

      if (timedOut && proc.exitCode === null && proc.signalCode === null) {
        this.signalProcessTree(proc.pid, "SIGKILL");
        await Promise.race([
          exitWait,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 500);
            t.unref?.();
          }),
        ]);
      }
    }

    if (removeWorkspace) {
      unlockDirectoryTreePermissions(this.dirs.rootDir);
      try {
        fs.rmSync(this.dirs.rootDir, { recursive: true, force: true });
      } catch {}
    }

    this.onExited?.();
  }

  private signalProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
    if (!pid || pid <= 0) {
      return;
    }
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
      } catch {}
    }
    try {
      process.kill(pid, signal);
    } catch {}
  }

  private pushDiagnostic(line: string): void {
    this.recentDiagnostics.push(line.slice(0, 500));
    if (this.recentDiagnostics.length > MAX_DIAGNOSTIC_LINES) {
      this.recentDiagnostics.shift();
    }
  }

  private handleProcessTermination(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const diagTail =
      this.recentDiagnostics.length > 0
        ? ` | diagnostics: ${this.recentDiagnostics.slice(-4).join(" ; ")}`
        : "";
    this.exitReason = `${reason}${diagTail}`;
    this.rejectAllPendingRpcs(new AcpSessionTerminatedError(this.ogbsSessionId, this.exitReason));
    this.onExited?.();
  }

  private rejectAllPendingRpcs(error: Error): void {
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(id);
      pending.reject(error);
    }
  }

  private writeJsonRpcFrame(frame: Record<string, unknown>): void {
    const proc = this.child;
    if (!proc || !proc.stdin.writable) {
      throw new AcpSessionTerminatedError(this.ogbsSessionId, this.exitReason);
    }
    proc.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
  }

  private sendRpcRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!this.isAlive) {
      return Promise.reject(new AcpSessionTerminatedError(this.ogbsSessionId, this.exitReason));
    }

    const id = this.nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`ACP JSON-RPC "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, {
        method,
        timer,
        resolve,
        reject,
      });

      try {
        this.writeJsonRpcFrame({
          jsonrpc: "2.0",
          id,
          method,
          params,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutRemainder += chunk;
    let newlineIdx = this.stdoutRemainder.indexOf("\n");
    while (newlineIdx !== -1) {
      const rawLine = this.stdoutRemainder.slice(0, newlineIdx).replace(/\r$/, "").trim();
      this.stdoutRemainder = this.stdoutRemainder.slice(newlineIdx + 1);
      if (rawLine.length > 0) {
        this.processStdoutLine(rawLine);
      }
      newlineIdx = this.stdoutRemainder.indexOf("\n");
    }
  }

  private processStdoutLine(line: string): void {
    if (!line.startsWith("{")) {
      this.pushDiagnostic(`[stdout-nonjson] ${line}`);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.pushDiagnostic(`[stdout-malformed] ${line}`);
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string" && msg.method.length > 0;

    // 1. Response to a client-initiated JSON-RPC request
    if (hasId && !hasMethod) {
      const rpcId = msg.id as number | string;
      const pending = this.pendingRpcs.get(rpcId);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(rpcId);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const code = typeof errObj.code === "number" ? errObj.code : -32603;
        const errMessage =
          typeof errObj.message === "string" ? errObj.message : "Unknown ACP JSON-RPC error";
        pending.reject(new AcpJsonRpcError(pending.method, code, errMessage, errObj.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-to-client Notification (no `id`)
    if (!hasId && hasMethod) {
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      if (method === "session/update") {
        this.handleSessionUpdateNotification(params);
      }
      return;
    }

    // 3. Server-to-client Reverse Request (both `id` and `method`) -> Fail-Closed Guard!
    if (hasId && hasMethod) {
      const rpcId = msg.id as number | string;
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      this.handleServerReverseRequest(rpcId, method, params);
    }
  }

  private notificationContext(): AcpSessionNotificationContext {
    return {
      agentId: this.agentId,
      sessionId: this.sessionId,
      ogbsSessionId: this.ogbsSessionId,
      remoteSessionId: this.establishedRemoteSessionId,
      cli: this.cli,
    };
  }

  private handleSessionUpdateNotification(params: Record<string, unknown>): void {
    const event = parseAcpSessionUpdate(params);
    const collector = this.activeTurnCollector;
    if (collector) {
      collector.updates.push(event);
      if (event.textDelta) {
        collector.assistantChunks.push(event.textDelta);
      }
      if (event.thoughtDelta) {
        collector.thoughtChunks.push(event.thoughtDelta);
      }
      if (event.usage) {
        collector.latestUsage = event.usage;
      }
      collector.onUpdate?.(event);
    }
    this.onSessionUpdate?.(this.notificationContext(), event);
  }

  /**
   * Enforces the Fail-Closed Host-A boundary against all reverse ACP client requests:
   * - `session/request_permission`: approves ONLY registered `ogbs` MCP tools; denies all host tools.
   * - `fs/read_text_file`, `fs/write_text_file`, `terminal/*`, and any other host capability RPC:
   *   unconditionally rejected with a JSON-RPC error response.
   */
  private handleServerReverseRequest(
    rpcId: number | string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const ctx = this.notificationContext();

    if (method === "session/request_permission") {
      const registeredTools = this.mcpBridge.getRegisteredToolNames(this.ogbsSessionId);
      const verdict = evaluateAcpToolPermissionAllowlist(this.cli, params, registeredTools);
      const record: AcpReverseRequestAuditRecord = {
        timestampMs: Date.now(),
        method,
        allowed: verdict.allowed,
        reason: verdict.reason,
        ...(verdict.canonicalToolName ? { toolName: verdict.canonicalToolName } : {}),
      };
      this.reverseRequestAudit.push(record);
      this.onReverseRequest?.(ctx, record);

      const optionsList = Array.isArray(params.options)
        ? (params.options.filter((o) => o && typeof o === "object") as Array<Record<string, unknown>>)
        : [];

      if (verdict.allowed) {
        const allowOpt =
          optionsList.find((o) => o.kind === "allow_always" || o.kind === "allow_once") ??
          optionsList.find((o) => typeof o.optionId === "string" && /^allow/i.test(o.optionId));
        const optionId =
          typeof allowOpt?.optionId === "string" && allowOpt.optionId.length > 0
            ? allowOpt.optionId
            : "allow_once";
        this.safeWriteReverseResponse({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            outcome: {
              outcome: "selected",
              optionId,
            },
            _meta: {
              ogbsDecision: "allow",
              toolName: verdict.canonicalToolName,
            },
          },
        });
        return;
      }

      const rejectOpt =
        optionsList.find((o) => o.kind === "reject_once" || o.kind === "reject_always") ??
        optionsList.find(
          (o) => typeof o.optionId === "string" && /^(reject|deny)/i.test(o.optionId),
        );

      const denyOutcome =
        typeof rejectOpt?.optionId === "string" && rejectOpt.optionId.length > 0
          ? { outcome: "selected", optionId: rejectOpt.optionId }
          : { outcome: "cancelled" };

      this.safeWriteReverseResponse({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          outcome: denyOutcome,
          _meta: {
            ogbsDecision: "deny",
            reason: verdict.reason,
          },
        },
      });
      return;
    }

    // `fs/read_text_file`, `fs/write_text_file`, `terminal/create`, `terminal/*`, or any unknown host RPC
    const denyReason = `Fail-closed: host capability "${method}" is disabled on OpenGrokBotService Host A. Use ogbs MCP sandbox tools instead.`;
    const record: AcpReverseRequestAuditRecord = {
      timestampMs: Date.now(),
      method,
      allowed: false,
      reason: denyReason,
    };
    this.reverseRequestAudit.push(record);
    this.onReverseRequest?.(ctx, record);

    this.safeWriteReverseResponse({
      jsonrpc: "2.0",
      id: rpcId,
      error: {
        code: -32601,
        message: denyReason,
      },
    });
  }

  private safeWriteReverseResponse(frame: Record<string, unknown>): void {
    try {
      this.writeJsonRpcFrame(frame);
    } catch {
      // Child stdin may already have closed during teardown
    }
  }
}

// ============================================================================
// `AcpProcessSupervisor` — Multi-Session One-Process-Per-(agentId, sessionId) Manager
// ============================================================================

export class AcpProcessSupervisor {
  private readonly cursorScratchDir: string;
  private readonly dataDir: string;
  private readonly mcpBridge: InternalMcpToolBridge;
  private readonly defaultAcpCommand: string;
  private readonly defaultAcpArgs: readonly string[];
  private readonly defaultCliKind?: AcpCliKind;
  private readonly acpSteeringEnabled: boolean;
  private readonly acpUseBwrap: BwrapMode;
  private readonly bwrapBinaryPath: string;
  private readonly repoRootDir: string;
  private readonly hookScriptPath: string;
  private readonly nodeExecutable: string;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly hostHomeDir?: string;
  private readonly agyAuthSourceDir?: string;
  private readonly mcpTransportType: "http" | "sse";
  private readonly extraAllowedEnvKeys: readonly string[];
  private readonly extraEnv?: Record<string, string | undefined>;
  private readonly rpcTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly onSessionUpdate?: (
    ctx: AcpSessionNotificationContext,
    event: AcpSessionUpdateEvent,
  ) => void;
  private readonly onReverseRequest?: (
    ctx: AcpSessionNotificationContext,
    record: AcpReverseRequestAuditRecord,
  ) => void;

  private readonly sessionsByKey = new Map<string, ManagedAcpSession>();
  private readonly sessionsByOgbsId = new Map<string, ManagedAcpSession>();
  private readonly pendingCreations = new Map<string, Promise<ManagedAcpSession>>();

  constructor(options: AcpProcessSupervisorOptions) {
    this.cursorScratchDir = path.resolve(options.cursorScratchDir);
    this.dataDir = path.resolve(options.dataDir ?? path.dirname(this.cursorScratchDir));
    this.mcpBridge = options.mcpBridge;
    this.defaultAcpCommand = options.acpCommand?.trim() || "claude-agent-acp";
    this.defaultAcpArgs = options.acpArgs ? [...options.acpArgs] : [];
    this.defaultCliKind = options.cliKind;
    this.acpSteeringEnabled = options.acpSteeringEnabled !== false;
    this.acpUseBwrap = options.acpUseBwrap ?? false;
    this.bwrapBinaryPath = options.bwrapBinaryPath ?? "/usr/bin/bwrap";
    this.repoRootDir = path.resolve(options.repoRootDir ?? DEFAULT_REPO_ROOT);
    this.hookScriptPath = path.resolve(
      options.hookScriptPath ?? path.join(this.repoRootDir, "bin/ogbs-steer-hook.mjs"),
    );
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
    this.hostEnv = options.hostEnv ?? process.env;
    this.hostHomeDir = options.hostHomeDir ?? os.homedir();
    this.agyAuthSourceDir =
      options.agyAuthSourceDir ??
      this.hostEnv.AGY_AUTH_SOURCE_DIR ??
      process.env.AGY_AUTH_SOURCE_DIR;
    this.mcpTransportType = options.mcpTransportType ?? "http";
    this.extraAllowedEnvKeys = options.extraAllowedEnvKeys ? [...options.extraAllowedEnvKeys] : [];
    this.extraEnv = options.extraEnv;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.onSessionUpdate = options.onSessionUpdate;
    this.onReverseRequest = options.onReverseRequest;
  }

  get sessionsRootDir(): string {
    return path.join(this.cursorScratchDir, "acp-sessions");
  }

  getSession(agentId: string, sessionId?: string): ManagedAcpSession | undefined {
    const key = buildCompositeKey(agentId, sessionId);
    const existing = this.sessionsByKey.get(key);
    return existing && existing.isAlive ? existing : undefined;
  }

  getSessionByOgbsId(ogbsSessionId: string): ManagedAcpSession | undefined {
    const existing = this.sessionsByOgbsId.get(ogbsSessionId);
    return existing && existing.isAlive ? existing : undefined;
  }

  listActiveSessions(): ManagedAcpSession[] {
    return [...this.sessionsByKey.values()].filter((s) => s.isAlive);
  }

  async ensureSession(options: EnsureAcpSessionOptions): Promise<ManagedAcpSession> {
    if (!this.mcpBridge.isRunning) {
      await this.mcpBridge.start();
    }

    const normAgentId = options.agentId.trim();
    if (normAgentId.length === 0) {
      throw new Error("ensureSession requires non-empty agentId");
    }
    const normSessionId = normalizeSessionId(options.sessionId);
    const key = buildCompositeKey(normAgentId, normSessionId);

    const existing = this.sessionsByKey.get(key);
    if (existing && existing.isAlive) {
      if (options.tools !== undefined) {
        this.mcpBridge.upsertSessionTools(existing.ogbsSessionId, options.tools, {
          agentId: normAgentId,
          sessionId: normSessionId,
          sandContext: options.sandContext,
          interactionHandler: options.interactionHandler,
          onToolCallStart: options.onMcpToolCallStart,
          onToolCallFinish: options.onMcpToolCallFinish,
        });
      }
      await existing.startAndInitialize();
      return existing;
    }

    const inFlight = this.pendingCreations.get(key);
    if (inFlight) {
      const awaited = await inFlight;
      if (awaited.isAlive) {
        if (options.tools !== undefined) {
          this.mcpBridge.upsertSessionTools(awaited.ogbsSessionId, options.tools, {
            agentId: normAgentId,
            sessionId: normSessionId,
            sandContext: options.sandContext,
            interactionHandler: options.interactionHandler,
            onToolCallStart: options.onMcpToolCallStart,
            onToolCallFinish: options.onMcpToolCallFinish,
          });
        }
        return awaited;
      }
    }

    // Clean up any dead stale instance before creating a fresh process
    if (existing) {
      await existing.terminate();
      this.sessionsByKey.delete(key);
      this.sessionsByOgbsId.delete(existing.ogbsSessionId);
    }

    const creationPromise = this.createAndBootSession(normAgentId, normSessionId, key, options);
    this.pendingCreations.set(key, creationPromise);
    try {
      return await creationPromise;
    } finally {
      if (this.pendingCreations.get(key) === creationPromise) {
        this.pendingCreations.delete(key);
      }
    }
  }

  private async createAndBootSession(
    agentId: string,
    sessionId: string,
    compositeKey: string,
    options: EnsureAcpSessionOptions,
  ): Promise<ManagedAcpSession> {
    const safeKey = buildSafeFilesystemKey(agentId, sessionId);
    const preRegisteredId = options.ogbsSessionId?.trim();
    const preExistingEndpoints = preRegisteredId
      ? this.mcpBridge.getSessionEndpoints(preRegisteredId)
      : undefined;

    const ogbsSessionId =
      preRegisteredId && preRegisteredId.length > 0
        ? preRegisteredId
        : `ogbs_${safeKey}_${crypto.randomBytes(6).toString("hex")}`;
    const mcpToken =
      preExistingEndpoints?.sessionToken || crypto.randomBytes(32).toString("hex");
    const hookToken =
      preExistingEndpoints?.hookToken || crypto.randomBytes(32).toString("hex");

    const acpCommand = options.acpCommand?.trim() || this.defaultAcpCommand;
    const rawArgs = options.acpArgs ?? this.defaultAcpArgs;
    const cli = options.cliKind ?? this.defaultCliKind ?? detectAcpCliKind(acpCommand, rawArgs);

    const mcpEndpoints = this.mcpBridge.registerSession({
      ogbsSessionId,
      agentId,
      sessionId,
      sessionToken: mcpToken,
      hookToken,
      ...(options.tools !== undefined || !preExistingEndpoints
        ? { tools: options.tools ?? [] }
        : {}),
      sandContext: options.sandContext,
      interactionHandler: options.interactionHandler,
      onToolCallStart: options.onMcpToolCallStart,
      onToolCallFinish: options.onMcpToolCallFinish,
    });

    const allowedTools = this.mcpBridge.getRegisteredToolNames(ogbsSessionId);
    const sessionRootDir = path.join(this.sessionsRootDir, safeKey);

    const dirs = provisionIsolatedSessionWorkspace({
      rootDir: sessionRootDir,
      cli,
      ogbsSessionId,
      hookToken,
      drainUrl: this.mcpBridge.drainUrl,
      steeringEnabled: this.acpSteeringEnabled,
      allowedTools,
      hookScriptPath: this.hookScriptPath,
      mcpEndpoints,
      hostHomeDir: this.hostHomeDir,
      agyAuthSourceDir: this.agyAuthSourceDir,
    });

    const resolvedCliArgs = resolveAcpCliLaunchArgs(cli, acpCommand, rawArgs, dirs);
    const sanitizedEnv = buildSanitizedAcpEnv({
      dirs,
      hostEnv: this.hostEnv,
      nodeExecutable: this.nodeExecutable,
      extraAllowedEnvKeys: this.extraAllowedEnvKeys,
      extraEnv: this.extraEnv,
    });

    let shouldUseBwrap = false;
    if (this.acpUseBwrap === true) {
      const probe = probeBwrapSupport(this.bwrapBinaryPath);
      if (!probe.supported) {
        this.mcpBridge.unregisterSession(ogbsSessionId);
        unlockDirectoryTreePermissions(sessionRootDir);
        fs.rmSync(sessionRootDir, { recursive: true, force: true });
        throw new Error(
          `ACP_USE_BWRAP=true requires working Linux bubblewrap (${this.bwrapBinaryPath}): ${probe.reason ?? "unavailable"}`,
        );
      }
      shouldUseBwrap = true;
    } else if (this.acpUseBwrap === "auto") {
      shouldUseBwrap = probeBwrapSupport(this.bwrapBinaryPath).supported;
    }

    let spawnCommand =
      resolveExecutableOnPath(acpCommand, sanitizedEnv.PATH, this.hostHomeDir) ?? acpCommand;
    let spawnArgs = resolvedCliArgs;
    let bwrapSpec: BwrapSpawnSpec | undefined;

    if (shouldUseBwrap) {
      bwrapSpec = buildBwrapSpawnSpec({
        bwrapBinaryPath: this.bwrapBinaryPath,
        targetCommand: spawnCommand,
        targetArgs: resolvedCliArgs,
        dirs,
        dataDir: this.dataDir,
        hostHomeDir: this.hostHomeDir,
        nodeExecutable: this.nodeExecutable,
        hookScriptPath: this.hookScriptPath,
      });
      spawnCommand = bwrapSpec.command;
      spawnArgs = bwrapSpec.args;
    }

    const managed = new ManagedAcpSession({
      agentId,
      sessionId,
      ogbsSessionId,
      cli,
      dirs,
      mcpBridge: this.mcpBridge,
      mcpEndpoints,
      mcpTransportType: this.mcpTransportType,
      spawnCommand,
      spawnArgs,
      usingBwrap: shouldUseBwrap,
      bwrapSpec,
      sanitizedEnv,
      rpcTimeoutMs: this.rpcTimeoutMs,
      promptTimeoutMs: this.promptTimeoutMs,
      killGraceMs: this.killGraceMs,
      resumeRemoteSessionId: options.resumeRemoteSessionId,
      onSessionUpdate: this.onSessionUpdate,
      onReverseRequest: this.onReverseRequest,
      onExited: () => {
        if (this.sessionsByKey.get(compositeKey) === managed) {
          this.sessionsByKey.delete(compositeKey);
        }
        this.sessionsByOgbsId.delete(ogbsSessionId);
        unlockDirectoryTreePermissions(dirs.rootDir);
      },
    });

    this.sessionsByKey.set(compositeKey, managed);
    this.sessionsByOgbsId.set(ogbsSessionId, managed);

    try {
      await managed.startAndInitialize();
      return managed;
    } catch (err) {
      await managed.terminate();
      throw err;
    }
  }

  async promptSession(options: PromptAcpSessionOptions): Promise<AcpPromptTurnResult> {
    const session = await this.ensureSession(options);
    return await session.prompt(options.prompt, {
      onUpdate: options.onUpdate,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  async cancelSessionTurn(agentId: string, sessionId?: string): Promise<boolean> {
    const existing = this.getSession(agentId, sessionId);
    if (!existing) {
      return false;
    }
    return await existing.cancelActiveTurn();
  }

  async resetSession(agentId: string, sessionId?: string): Promise<boolean> {
    return await this.killSession(agentId, sessionId);
  }

  async killSession(agentId: string, sessionId?: string): Promise<boolean> {
    const key = buildCompositeKey(agentId, sessionId);
    const existing = this.sessionsByKey.get(key);
    const fallbackRootDir = path.join(
      this.sessionsRootDir,
      buildSafeFilesystemKey(agentId, sessionId),
    );
    if (!existing) {
      if (fs.existsSync(fallbackRootDir)) {
        unlockDirectoryTreePermissions(fallbackRootDir);
        try {
          fs.rmSync(fallbackRootDir, { recursive: true, force: true });
        } catch {}
        return true;
      }
      return false;
    }
    this.sessionsByKey.delete(key);
    this.sessionsByOgbsId.delete(existing.ogbsSessionId);
    await existing.terminate();
    return true;
  }

  async closeAll(): Promise<void> {
    const active = [...new Set([...this.sessionsByKey.values(), ...this.sessionsByOgbsId.values()])];
    this.sessionsByKey.clear();
    this.sessionsByOgbsId.clear();
    await Promise.allSettled(active.map((session) => session.terminate()));
    if (fs.existsSync(this.sessionsRootDir)) {
      unlockDirectoryTreePermissions(this.sessionsRootDir);
      try {
        fs.rmSync(this.sessionsRootDir, { recursive: true, force: true });
      } catch {}
    }
  }
}
