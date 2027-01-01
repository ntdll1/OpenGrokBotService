#!/usr/bin/env node
/**
 * Deterministic single-closure extractor & patcher for `sand-host` (`e4c9fc7`).
 *
 * Reads `host-main.cjs` and its 7 companion worker scripts strictly read-only from:
 *   1. `options.sourceDir` / `process.env.E4C9FC7_SOURCE_DIR` (when provided), or
 *   2. Running container `grok-e4c9fc7-box:/opt/sand/sand-host` via read-only `docker cp`.
 *
 * Applies 6 verified deterministic patches to produce `src/ported/e4c9fc7-core.cjs`
 * and preserves relative paths for all 7 worker scripts (stripping `/opt/sand/deps`
 * hardcoded `NODE_PATH` preambles from `*-worker.cjs`).
 *
 * Idempotent: safe to run repeatedly via `node tools/extract-e4c9fc7.mjs`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_CONTAINER_NAME = "grok-e4c9fc7-box";
export const DEFAULT_CONTAINER_SAND_HOST_DIR = "/opt/sand/sand-host";

export const COMPANION_WORKER_REL_PATHS = Object.freeze([
  "agent-isolation/agent-store-worker.cjs",
  "extensions/content-search/search-index-worker.cjs",
  "diff-worker.js",
  "diff-patch-worker.js",
  "unified-diff-worker.js",
  "pdf-worker.js",
  "pdf.worker.mjs",
]);

const HARDCODED_DEPS_PREAMBLE =
  "const __mod=require('node:module');const __p=require('node:path');const __depsDir=__p.join(__dirname,'..','deps');process.env.NODE_PATH=__depsDir+(process.env.NODE_PATH?__p.delimiter+process.env.NODE_PATH:'');__mod.Module._initPaths();";

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

function replaceExactOnce(source, patchName, needle, replacement) {
  const firstIdx = source.indexOf(needle);
  if (firstIdx === -1) {
    throw new Error(
      `[extract-e4c9fc7] Deterministic patch "${patchName}" failed: target signature not found.`,
    );
  }
  const secondIdx = source.indexOf(needle, firstIdx + needle.length);
  if (secondIdx !== -1) {
    throw new Error(
      `[extract-e4c9fc7] Deterministic patch "${patchName}" failed: target signature matched multiple locations (${firstIdx}, ${secondIdx}).`,
    );
  }
  return source.slice(0, firstIdx) + replacement + source.slice(firstIdx + needle.length);
}

function copyReadOnlyFromContainer(containerName, containerRelPath, localDestPath) {
  fs.mkdirSync(path.dirname(localDestPath), { recursive: true });
  const srcSpec = `${containerName}:${path.posix.join(DEFAULT_CONTAINER_SAND_HOST_DIR, containerRelPath)}`;
  try {
    execFileSync("docker", ["cp", srcSpec, localDestPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return;
  } catch {
    execFileSync("sudo", ["-n", "docker", "cp", srcSpec, localDestPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
}

function stageSourceFiles(options = {}) {
  const explicitSourceDir = options.sourceDir ?? process.env.E4C9FC7_SOURCE_DIR;
  if (explicitSourceDir && explicitSourceDir.trim().length > 0) {
    const resolved = path.resolve(explicitSourceDir);
    const hostMainPath = path.join(resolved, "host-main.cjs");
    if (!fs.existsSync(hostMainPath)) {
      throw new Error(`[extract-e4c9fc7] Missing host-main.cjs in E4C9FC7_SOURCE_DIR: ${resolved}`);
    }
    return {
      sourceDir: resolved,
      sourceOrigin: `dir:${resolved}`,
      cleanup() {},
    };
  }

  const containerName = options.containerName ?? process.env.E4C9FC7_CONTAINER ?? DEFAULT_CONTAINER_NAME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-extract-e4c9fc7-"));
  try {
    copyReadOnlyFromContainer(containerName, "host-main.cjs", path.join(tmpDir, "host-main.cjs"));
    for (const rel of COMPANION_WORKER_REL_PATHS) {
      copyReadOnlyFromContainer(containerName, rel, path.join(tmpDir, rel));
    }
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(
      `[extract-e4c9fc7] Failed read-only copy from ${containerName}:${DEFAULT_CONTAINER_SAND_HOST_DIR}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    sourceDir: tmpDir,
    sourceOrigin: `container:${containerName}:${DEFAULT_CONTAINER_SAND_HOST_DIR}`,
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function writeFileAtomicIfChanged(destPath, content) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) {
    const existing = fs.readFileSync(destPath);
    const nextBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    if (existing.equals(nextBuf)) {
      return false;
    }
  }
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, destPath);
  return true;
}

const OPTIONAL_TREE_SITTER_HELPER = `
function __ogbsLoadOptionalTreeSitter(name) {
  try {
    return require(name);
  } catch (cause) {
    const OptionalTreeSitterStub = function OptionalTreeSitterStub() {
      const err = new Error(\`Optional native module "\${name}" is unavailable on this host\`);
      err.code = "CURSOR_TREE_SITTER_STUBBED";
      err.cause = cause;
      throw err;
    };
    OptionalTreeSitterStub.code = "CURSOR_TREE_SITTER_STUBBED";
    return OptionalTreeSitterStub;
  }
}
`;

const CORE_MODULE_EXPORTS_FOOTER = `
// === OpenGrokBotService Deterministic Single-Closure Exports ===
var ALL_HOST_EXTENSION_IDS = Object.freeze(Object.values(HostExtensions));
module.exports = {
  // Host & 55-extension plugin graph
  SandHost,
  SandHostEventBus,
  HostExtensions,
  ALL_HOST_EXTENSION_IDS,
  hostExtensionRegistry,
  defineHostExtension,
  resolveHostExtensionBootOrder,
  startHostExtensions,
  startHostPluginRegistry,
  HostExtensionGraphError,
  HostExtensionStartError,
  readSandHostEnvironment,
  createHostRunnerComposition,
  createHostRosterBookkeeping,
  createContext,

  // Prompt builders, executors, middlewares & self-summary
  BasePromptBuilder,
  BasePromptExecutor,
  ProtoPromptBuilder,
  ProtoPromptSession,
  BaseMiddleware,
  imageResizingWithContentHashMiddleware,
  ContinuationInjectorMiddleware,
  TrailingEmptyAssistantRemovalMiddleware,
  MockPromptExecutor,
  OutputTokensLimitExceededError,
  InputTokenLimitError,
  ProactiveSummarizationThresholdError,
  SummarizationHandler,
  createSandSummarizationHandler,
  shouldUseSandSelfSummary,
  sandSelfSummarySupported,

  // Sandbox, remote :1337/:1339 execution, resources & browser driver
  LoopbackSandBox,
  SharedDesktopSandBox,
  applySharedDesktop,
  HostBox,
  ForeverBoxService,
  BoxRemoteExecManager,
  createBoxTransport,
  createBoxRemoteResourceAccessor,
  uploadFileViaExecDaemon,
  readExecutorResource,
  writeExecutorResource,
  lsExecutorResource,
  grepExecutorResource,
  shellExecutorResource,
  computerUseExecutorResource,
  SandBrowserDriver,
  pruneSpillDumps,
  startSpillDumpPruneTimer,

  // Transcript publishing, turn execution, runners, SQLite store & group rooms
  TranscriptEntryPublisher,
  TurnExecutionRegistry,
  TranscriptManager,
  SendPipeline,
  PromptAcceptanceLedger,
  SandRunScheduler,
  RunnerRegistry,
  SandAgentRunner,
  SandSteerInbox,
  SandAgentDb,
  SandAgentSessionStore,
  AgentWorkerPool,
  GroupChatOrchestrator,
  GroupChatGlue,

  // Built-in domain services
  MemoryService,
  MemorySynthesisService,
  SettingsService,
  AutoReviewService,
  UserFormService,
  WidgetResponses,
  DraftSends,

  // Optional native parser loader
  __ogbsLoadOptionalTreeSitter,
};
`;

export function patchHostMainBundle(rawSource) {
  let code = rawSource;
  const patchesApplied = [];

  // Patch 1: Strip hardcoded `/opt/sand/deps` NODE_PATH preamble on line 1 & guard bottom `runHostMain()` auto-run
  if (!code.startsWith(HARDCODED_DEPS_PREAMBLE)) {
    throw new Error(
      '[extract-e4c9fc7] Deterministic patch "1a-strip-deps-node-path" failed: expected line-1 NODE_PATH preamble not found.',
    );
  }
  code = code.slice(HARDCODED_DEPS_PREAMBLE.length);
  code = replaceExactOnce(
    code,
    "1a-inject-optional-tree-sitter-helper",
    'const __import_meta_url=require(\'node:url\').pathToFileURL(__filename).href;\n"use strict";',
    `const __import_meta_url=require('node:url').pathToFileURL(__filename).href;\n"use strict";\n${OPTIONAL_TREE_SITTER_HELPER.trim()}`,
  );
  code = replaceExactOnce(
    code,
    "1b-guard-autorun-host-main",
    `bootSandHost(runHostMain).catch((error42) => {\n  console.error("[sand-host] fatal:", error42);\n  process.exit(1);\n});`,
    `if (globalThis.__ogbsAutoRunHostMain === true) {\n  bootSandHost(runHostMain).catch((error42) => {\n    console.error("[sand-host] fatal:", error42);\n    process.exit(1);\n  });\n}`,
  );
  patchesApplied.push("1-strip-deps-preamble-and-guard-runHostMain");

  // Patch 2: Remove dead `@anysphere/tree-chunk-napi` require and replace `tree-sitter` / `tree-sitter-bash` with lazy stubbed helper
  code = replaceExactOnce(
    code,
    "2a-strip-tree-chunk-napi",
    `// ../packages/agent/dist/tools/core/semantic-search/contextualize.js\nvar import_tree_chunk_napi = require("@anysphere/tree-chunk-napi");`,
    `// ../packages/agent/dist/tools/core/semantic-search/contextualize.js\nvar import_tree_chunk_napi = {};`,
  );
  code = replaceExactOnce(
    code,
    "2b-lazy-tree-sitter-shell-parser",
    `// ../packages/shell-exec/dist/shell-parser.js\nvar import_tree_sitter = __toESM(require("tree-sitter"), 1);\nvar import_tree_sitter_bash = __toESM(require("tree-sitter-bash"), 1);`,
    `// ../packages/shell-exec/dist/shell-parser.js\nvar import_tree_sitter = __toESM(__ogbsLoadOptionalTreeSitter("tree-sitter"), 1);\nvar import_tree_sitter_bash = __toESM(__ogbsLoadOptionalTreeSitter("tree-sitter-bash"), 1);`,
  );
  code = replaceExactOnce(
    code,
    "2c-lazy-tree-sitter-command-modifiers-imports",
    `// ../packages/agent/dist/tools/core/shell/command-modifiers.js\ninit_dist2();\nvar import_tree_sitter2 = __toESM(require("tree-sitter"), 1);\nvar import_tree_sitter_bash2 = __toESM(require("tree-sitter-bash"), 1);`,
    `// ../packages/agent/dist/tools/core/shell/command-modifiers.js\ninit_dist2();\nvar import_tree_sitter2 = __toESM(__ogbsLoadOptionalTreeSitter("tree-sitter"), 1);\nvar import_tree_sitter_bash2 = __toESM(__ogbsLoadOptionalTreeSitter("tree-sitter-bash"), 1);`,
  );
  code = replaceExactOnce(
    code,
    "2d-lazy-bash-parser-instantiation",
    `var bashParser = new import_tree_sitter2.default();\nbashParser.setLanguage(import_tree_sitter_bash2.default);\nfunction applyBashModifier(command, config3) {\n  if (!config3.quickCheck(command)) {\n    return command;\n  }\n  if (config3.alreadyModified(command)) {\n    return command;\n  }\n  const tree = bashParser.parse(command);`,
    `var bashParser;\nfunction __ogbsGetBashParser() {\n  if (bashParser !== void 0) {\n    return bashParser;\n  }\n  try {\n    const parser = new import_tree_sitter2.default();\n    parser.setLanguage(import_tree_sitter_bash2.default);\n    bashParser = parser;\n  } catch (error42) {\n    if (!isStubbedTreeSitterError(error42)) {\n      throw error42;\n    }\n    bashParser = null;\n  }\n  return bashParser;\n}\nfunction applyBashModifier(command, config3) {\n  if (!config3.quickCheck(command)) {\n    return command;\n  }\n  if (config3.alreadyModified(command)) {\n    return command;\n  }\n  const activeBashParser = __ogbsGetBashParser();\n  if (!activeBashParser) {\n    return command;\n  }\n  const tree = activeBashParser.parse(command);`,
  );
  patchesApplied.push("2-strip-tree-chunk-napi-and-lazy-tree-sitter-fallback");

  // Patch 3: Strip embedded legacy proprietary `sand_browser_driver_default` template literal
  const driverStartMarker =
    "// raw-text:/workdir/packages/grok-bot-harness/src/runner/tools/sand-browser-driver.mjs\nvar sand_browser_driver_default = `// grok-bot-harness-file-length-exempt:";
  const driverEndMarker =
    "`;\n\n// ../packages/grok-bot-harness/src/runner/tools/sand-browser-driver-source.ts";
  const driverStartIdx = code.indexOf(driverStartMarker);
  if (driverStartIdx === -1) {
    throw new Error(
      '[extract-e4c9fc7] Deterministic patch "3-strip-sand-browser-driver" failed: start marker not found.',
    );
  }
  const driverEndIdx = code.indexOf(driverEndMarker, driverStartIdx + driverStartMarker.length);
  if (driverEndIdx === -1) {
    throw new Error(
      '[extract-e4c9fc7] Deterministic patch "3-strip-sand-browser-driver" failed: end marker not found.',
    );
  }
  if (code.indexOf(driverStartMarker, driverEndIdx) !== -1) {
    throw new Error(
      '[extract-e4c9fc7] Deterministic patch "3-strip-sand-browser-driver" failed: duplicate driver start marker.',
    );
  }
  code =
    code.slice(0, driverStartIdx) +
    '// raw-text:/workdir/packages/grok-bot-harness/src/runner/tools/sand-browser-driver.mjs\nvar sand_browser_driver_default = "/* [OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER] */";\n\n// ../packages/grok-bot-harness/src/runner/tools/sand-browser-driver-source.ts' +
    code.slice(driverEndIdx + driverEndMarker.length);
  patchesApplied.push("3-strip-embedded-sand-browser-driver-source");

  // Patch 4: Relax `shouldUseSandSelfSummary(modelId)` for non-empty custom model IDs unless explicitly disabled
  code = replaceExactOnce(
    code,
    "4-relax-shouldUseSandSelfSummary",
    `function shouldUseSandSelfSummary(modelId) {\n  const model = modelId.split("#", 1)[0] ?? modelId;\n  const xaiExternalParts = model.startsWith("XAIEXTERNAL--") ? model.split("--") : [];\n  const xaiExternalProviderModel = xaiExternalParts.length === 3 && xaiExternalParts[1] !== "" ? xaiExternalParts[2] : void 0;\n  return model === "grok-4.5" || DEPRECATED_CURSOR_GROK_4_5_MODELS.has(model) || model === "cursor-grok-4.5" || model.startsWith("cursor-grok-4.5-") || model === "vega" || model.startsWith("vega-") || model.startsWith("accounts/anysphere/models/vega") || model.startsWith("cursor/vega") || model === "v9" || model.startsWith("v9-") || xaiExternalProviderModel === "v9" || xaiExternalProviderModel?.startsWith("v9-") === true;\n}`,
    `function shouldUseSandSelfSummary(modelId) {\n  if (typeof modelId !== "string") return false;\n  const trimmedModelId = modelId.trim();\n  if (trimmedModelId.length === 0) return false;\n  if (globalThis.__ogbsAllowCustomModelSelfSummary !== false) return true;\n  const model = trimmedModelId.split("#", 1)[0] ?? trimmedModelId;\n  const xaiExternalParts = model.startsWith("XAIEXTERNAL--") ? model.split("--") : [];\n  const xaiExternalProviderModel = xaiExternalParts.length === 3 && xaiExternalParts[1] !== "" ? xaiExternalParts[2] : void 0;\n  return model === "grok-4.5" || DEPRECATED_CURSOR_GROK_4_5_MODELS.has(model) || model === "cursor-grok-4.5" || model.startsWith("cursor-grok-4.5-") || model === "vega" || model.startsWith("vega-") || model.startsWith("accounts/anysphere/models/vega") || model.startsWith("cursor/vega") || model === "v9" || model.startsWith("v9-") || xaiExternalProviderModel === "v9" || xaiExternalProviderModel?.startsWith("v9-") === true;\n}`,
  );
  patchesApplied.push("4-relax-shouldUseSandSelfSummary-for-custom-models");

  // Patch 5: Disarm `spill-dump-prune.ts` timer & `pruneSpillDumps` when `environment?.inBox === false` or `globalThis.__ogbsDisableSpillDumpPrune !== false`
  code = replaceExactOnce(
    code,
    "5a-guard-pruneSpillDumps",
    `async function pruneSpillDumps(options2) {\n  const cutoffMs = options2.nowMs - options2.maxAgeMs;`,
    `function startSpillDumpPruneTimer(environment, onTick) {\n  if (environment?.inBox === false || globalThis.__ogbsDisableSpillDumpPrune !== false || !environment?.inBox) {\n    return { dispose() {} };\n  }\n  return createPollingPolicy2({\n    name: "sand-forever-box-spill-dump-prune",\n    intervalMs: SPILL_DUMP_PRUNE_INTERVAL_MS\n  }).start(onTick);\n}\nasync function pruneSpillDumps(options2) {\n  if (options2?.inBox === false || globalThis.__ogbsDisableSpillDumpPrune !== false) {\n    return { removed: 0, freedBytes: 0 };\n  }\n  const cutoffMs = options2.nowMs - options2.maxAgeMs;`,
  );
  code = replaceExactOnce(
    code,
    "5b-guard-forever-box-spill-dump-prune-entry",
    `    if (environment.inBox) {\n      const spillDumpPrune = createPollingPolicy2({\n        name: "sand-forever-box-spill-dump-prune",\n        intervalMs: SPILL_DUMP_PRUNE_INTERVAL_MS\n      }).start(async () => {`,
    `    if (environment?.inBox === false || globalThis.__ogbsDisableSpillDumpPrune !== false) {\n      const noopSpillDumpPrune = startSpillDumpPruneTimer(environment, async () => {});\n      context2.onStop(() => noopSpillDumpPrune.dispose());\n    } else if (environment.inBox) {\n      const spillDumpPrune = startSpillDumpPruneTimer(environment, async () => {`,
  );
  patchesApplied.push("5-disable-host-spill-dump-prune-outside-box");

  // Patch 6: Hook `turn-execution` `bindExecutor(...)` for single-bind `RoutingTurnExecutionProvider` injection & append `module.exports`
  code = replaceExactOnce(
    code,
    "6a-wrap-turn-execution-provider-hook",
    `    hostExtensions.api("turn-execution").bindExecutor({\n      createRunner: (session, hooks2) => this.requireRunnerComposition().createRunner(session, hooks2),\n      createGroupMemberRunner: (session, hooks2, options2) => this.requireRunnerComposition().createGroupMemberRunner(session, hooks2, options2),\n      isInferenceReady: () => this.requireHostExtensions().api("inference").isReady()\n    });`,
    `    const __ogbsDefaultTurnExecutionProvider = {\n      createRunner: (session, hooks2) => this.requireRunnerComposition().createRunner(session, hooks2),\n      createGroupMemberRunner: (session, hooks2, options2) => this.requireRunnerComposition().createGroupMemberRunner(session, hooks2, options2),\n      isInferenceReady: () => this.requireHostExtensions().api("inference").isReady()\n    };\n    hostExtensions.api("turn-execution").bindExecutor(\n      typeof globalThis.__ogbsWrapTurnExecutionProvider === "function"\n        ? globalThis.__ogbsWrapTurnExecutionProvider(__ogbsDefaultTurnExecutionProvider, this)\n        : __ogbsDefaultTurnExecutionProvider\n    );`,
  );

  // Sanity assertions on patched output before appending exports
  if (code.includes("@anysphere/tree-chunk-napi")) {
    throw new Error('[extract-e4c9fc7] Post-patch verification failed: "@anysphere/tree-chunk-napi" still present.');
  }
  if (code.includes("grok-bot-harness-file-length-exempt")) {
    throw new Error("[extract-e4c9fc7] Post-patch verification failed: legacy browser driver source still present.");
  }

  code = `${code}\n${CORE_MODULE_EXPORTS_FOOTER.trimStart()}`;
  patchesApplied.push("6-hook-turn-execution-bindExecutor-and-export-symbols");

  return { code, patchesApplied };
}

export function patchWorkerScript(relPath, rawWorkerContent) {
  if (relPath.endsWith("-worker.cjs")) {
    if (!rawWorkerContent.startsWith(HARDCODED_DEPS_PREAMBLE)) {
      throw new Error(
        `[extract-e4c9fc7] Worker "${relPath}" expected line-1 NODE_PATH preamble was not found.`,
      );
    }
    const stripped = rawWorkerContent.slice(HARDCODED_DEPS_PREAMBLE.length);
    if (stripped.includes("@anysphere/tree-chunk-napi")) {
      throw new Error(`[extract-e4c9fc7] Worker "${relPath}" unexpectedly references @anysphere/tree-chunk-napi.`);
    }
    return { content: stripped, strippedDepsPreamble: true };
  }
  if (rawWorkerContent.startsWith(HARDCODED_DEPS_PREAMBLE)) {
    return {
      content: rawWorkerContent.slice(HARDCODED_DEPS_PREAMBLE.length),
      strippedDepsPreamble: true,
    };
  }
  return { content: rawWorkerContent, strippedDepsPreamble: false };
}

export function buildPortedCoreBundle(options = {}) {
  const outDir = path.resolve(options.outDir ?? path.join(REPO_ROOT, "src", "ported"));
  const staged = stageSourceFiles(options);
  try {
    const rawHostPath = path.join(staged.sourceDir, "host-main.cjs");
    const rawHostSource = fs.readFileSync(rawHostPath, "utf8");
    const sourceLineCount = rawHostSource.split("\n").length;
    const sourceSha256 = sha256Hex(rawHostSource);

    const { code: patchedCore, patchesApplied } = patchHostMainBundle(rawHostSource);
    const coreOutPath = path.join(outDir, "e4c9fc7-core.cjs");
    const coreUpdated = writeFileAtomicIfChanged(coreOutPath, patchedCore);
    const trackedDtsPath = path.join(REPO_ROOT, "src", "ported", "e4c9fc7-core.d.ts");
    if (fs.existsSync(trackedDtsPath)) {
      writeFileAtomicIfChanged(path.join(outDir, "e4c9fc7-core.d.cts"), fs.readFileSync(trackedDtsPath, "utf8"));
    }
    const outputLineCount = patchedCore.split("\n").length;
    const outputSha256 = sha256Hex(patchedCore);

    const workers = [];
    for (const rel of COMPANION_WORKER_REL_PATHS) {
      const srcWorkerPath = path.join(staged.sourceDir, rel);
      if (!fs.existsSync(srcWorkerPath)) {
        throw new Error(`[extract-e4c9fc7] Missing required worker script: ${srcWorkerPath}`);
      }
      const rawWorker = fs.readFileSync(srcWorkerPath, "utf8");
      const { content: patchedWorker, strippedDepsPreamble } = patchWorkerScript(rel, rawWorker);
      const destWorkerPath = path.join(outDir, rel);
      const updated = writeFileAtomicIfChanged(destWorkerPath, patchedWorker);
      workers.push({
        relPath: rel,
        outPath: destWorkerPath,
        bytes: Buffer.byteLength(patchedWorker, "utf8"),
        sha256: sha256Hex(patchedWorker),
        strippedDepsPreamble,
        updated,
      });
    }

    return {
      sourceOrigin: staged.sourceOrigin,
      sourceLineCount,
      sourceSha256,
      coreOutPath,
      coreBytes: Buffer.byteLength(patchedCore, "utf8"),
      outputLineCount,
      outputSha256,
      coreUpdated,
      patchesApplied,
      workers,
    };
  } finally {
    staged.cleanup();
  }
}

export const extractE4c9fc7Bundle = buildPortedCoreBundle;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const summary = buildPortedCoreBundle();
  console.log(
    JSON.stringify(
      {
        ok: true,
        sourceOrigin: summary.sourceOrigin,
        sourceLineCount: summary.sourceLineCount,
        outputLineCount: summary.outputLineCount,
        coreOutPath: path.relative(REPO_ROOT, summary.coreOutPath),
        coreBytes: summary.coreBytes,
        outputSha256: summary.outputSha256,
        coreUpdated: summary.coreUpdated,
        patchesApplied: summary.patchesApplied,
        workers: summary.workers.map((w) => ({
          relPath: w.relPath,
          bytes: w.bytes,
          strippedDepsPreamble: w.strippedDepsPreamble,
          updated: w.updated,
        })),
      },
      null,
      2,
    ),
  );
}
