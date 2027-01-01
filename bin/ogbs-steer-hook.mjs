#!/usr/bin/env node
/**
 * OpenGrokBotService Fail-Closed ACP CLI Lifecycle Hook (`ogbs-steer-hook`)
 *
 * Implements the two-phase public CLI hook contract specified in `docs/spec-acp-and-steering.md`:
 *   - Phase 1 (Zero-Network Local Allowlist on `PreToolUse` / `preToolUse`):
 *     Strictly permits only `ogbs` MCP sandbox/session tools per CLI wire format (`claude`, `codex`,
 *     `agy` including `call_mcp_tool` lazy MCP dispatch, and `cursor` `MCP:<tool>`), denying all host
 *     tools, malformed stdin JSON, unknown CLIs, or unexpected runtime errors in-process.
 *   - Phase 2 (Optional Step-Epoch Lease Drain via `POST /internal/acp-steer/drain`):
 *     When steering is enabled and a drain URL is configured, forwards the hook boundary event with
 *     the session HMAC token under a bounded short timeout, falling back safely to `{}` if unreachable.
 *
 * CRITICAL INVARIANT:
 *   NEVER exits with a non-zero status code (`exit 2`, uncaught throw, etc.). Always writes valid JSON
 *   synchronously to `stdout` and terminates via `process.exit(0)` so CLIs such as `agy` never treat
 *   the hook as crashed and fail open.
 */

import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const LOCAL_HOST_TOOLS_DISABLED_REASON =
  "Local host tools are disabled. Use the ogbs MCP sandbox tools instead.";

const VALID_CLIS = new Set(["claude", "codex", "agy", "cursor"]);

const PRE_TOOL_EVENTS = new Set(["PreToolUse", "preToolUse"]);

const NON_PRE_TOOL_EVENTS = new Set([
  "PostToolUse",
  "postToolUse",
  "PreInvocation",
  "Stop",
  "stop",
  "afterAgentThought",
  "afterAgentResponse",
]);

/**
 * Default `OpenGrokBotService` `turn-toolset` + `InternalMcpToolBridge` tool allowlist used for
 * Cursor Agent (`MCP:<toolName>`, which omits the MCP server name in `preToolUse` payloads) whenever
 * `--allowed-tools` / `OGBS_ALLOWED_MCP_TOOLS` is not explicitly provided.
 */
export const DEFAULT_OGBS_TURN_TOOLSET_ALLOWLIST = new Set([
  // Grok Bot interaction, messaging & state tools
  "SendMessage",
  "SendToUser",
  "UpdateState",
  "RequestUserForm",
  "RemapUserFormTargets",
  "ReactToMessage",
  "UpdateMemory",
  "RecallMemory",
  "SortMemories",
  "UpdateRoutine",
  "UpdateSkill",
  "ProposeSkills",
  "ProposeCarryOver",
  "UpdateProfile",
  "UpdateAvatar",
  "UpdateAppHome",
  "CreateBotShareJson",
  "SendFeedback",
  "ReadTranscript",
  "ReadAgentActivity",
  "SendToAgent",
  "CreateAgent",
  "UpdateAgent",
  "SetPrimaryBot",
  "ListSections",
  "CreateChannel",
  "UpdateChannel",
  "DisconnectChannel",
  "CreateTask",
  "UpdateTask",
  "ReadTask",
  "WriteDocument",
  "ReadDocument",
  "ListDocuments",
  "WriteDocumentAsset",
  "WriteCanvas",
  "ReadCanvas",
  "Subagent",
  "Task",
  "GetDynamicTools",
  "WakeParent",
  "CheckSubagent",
  "MessageSubagent",
  "StopSubagent",
  "RequestVirtualCard",
  "CheckSubscriptionUsage",
  // Remote sand:1337 / :1339 sandbox execution & filesystem tools
  "Shell",
  "AwaitShell",
  "Read",
  "Write",
  "StrReplace",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "Ls",
  "Delete",
  "CopyToBox",
  "CopyFromBox",
  "DownloadFile",
  "UploadFile",
  "ListMachines",
  "Computer",
  "Screenshot",
  "WebSearch",
  "WebFetch",
  // AgentStore tools
  "ListAgentStores",
  "ListAgentStoreEntries",
  "ListAgentStoreFiles",
  "ReadAgentStoreFile",
  "WriteAgentStoreDocument",
  "SetAgentStoreDocumentVisibility",
  "MintAgentStoreToken",
  // SandBrowserDriver / Playwright MCP tools
  "browser_navigate",
  "browser_navigate_back",
  "browser_click",
  "browser_hover",
  "browser_type",
  "browser_press_key",
  "browser_fill_form",
  "browser_select_option",
  "browser_drag",
  "browser_drop",
  "browser_file_upload",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_evaluate",
  "browser_run_code",
  "browser_console_messages",
  "browser_handle_dialog",
  "browser_network_requests",
  "browser_network_request",
  "browser_resize",
  "browser_tabs",
  "browser_wait_for",
  "browser_find",
  "browser_close",
  "BrowserNavigate",
  "BrowserNavigateBack",
  "BrowserClick",
  "BrowserHover",
  "BrowserType",
  "BrowserPressKey",
  "BrowserFillForm",
  "BrowserSelectOption",
  "BrowserDrag",
  "BrowserDrop",
  "BrowserFileUpload",
  "BrowserSnapshot",
  "BrowserScreenshot",
  "BrowserTakeScreenshot",
  "BrowserEvaluate",
  "BrowserRunCode",
  "BrowserConsoleMessages",
  "BrowserHandleDialog",
  "BrowserNetworkRequests",
  "BrowserResize",
  "BrowserTabs",
  "BrowserWaitFor",
  "BrowserFind",
  "BrowserClose",
]);

let outputWritten = false;
let resolvedCli = "";
let resolvedEvent = "";
let capturedRawStdin = "";

function writeJsonAndExitZero(payload) {
  if (outputWritten) {
    process.exit(0);
  }
  outputWritten = true;
  let serialized = "{}";
  try {
    serialized = JSON.stringify(payload ?? {});
  } catch {
    serialized = JSON.stringify({
      decision: "deny",
      reason: LOCAL_HOST_TOOLS_DISABLED_REASON,
    });
  }
  try {
    fs.writeSync(1, `${serialized}\n`);
  } catch {
    // Ignore EPIPE on closed stdout; still exit 0
  }
  process.exit(0);
}

function buildCliLocalDenyPayload(cli, rawInput = "", reason = LOCAL_HOST_TOOLS_DISABLED_REASON) {
  if (cli === "claude" || cli === "codex") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  }
  if (cli === "agy") {
    return {
      decision: "deny",
      reason,
    };
  }
  if (cli === "cursor") {
    return {
      permission: "deny",
      agent_message: reason,
    };
  }

  // Unknown or missing --cli: inspect stdin hints if available, otherwise emit combined fail-closed deny
  try {
    const parsed = rawInput ? JSON.parse(rawInput) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.toolCall && typeof parsed.toolCall === "object") {
        return { decision: "deny", reason };
      }
      if (parsed.hook_event_name === "preToolUse") {
        return { permission: "deny", agent_message: reason };
      }
      if (parsed.hook_event_name === "PreToolUse") {
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        };
      }
    }
  } catch {
    // Fall through to universal fail-closed deny object
  }

  return {
    decision: "deny",
    reason,
    permission: "deny",
    agent_message: reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function failClosedExit() {
  if (VALID_CLIS.has(resolvedCli) && NON_PRE_TOOL_EVENTS.has(resolvedEvent)) {
    writeJsonAndExitZero({});
    return;
  }
  writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
}

process.on("uncaughtException", () => {
  failClosedExit();
});

process.on("unhandledRejection", () => {
  failClosedExit();
});

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== "string" || !arg.startsWith("--")) {
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      out[key] = val;
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (typeof next === "string" && !next.startsWith("--")) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

function parseBooleanFlag(rawVal, fallbackValue) {
  if (typeof rawVal !== "string") {
    return fallbackValue;
  }
  const normalized = rawVal.trim().toLowerCase();
  if (normalized === "") {
    return fallbackValue;
  }
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return false;
}

function parseExplicitAllowedTools(rawCsv) {
  if (typeof rawCsv !== "string") {
    return null;
  }
  const items = rawCsv
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (items.length === 0) {
    return null;
  }
  return new Set(items);
}

function readStdinBounded(maxWaitMs = 2500, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve({ ok: true, text: "" });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (ok, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      resolve({ ok, text });
    };

    const timer = setTimeout(() => {
      finish(false, Buffer.concat(chunks).toString("utf8"));
    }, maxWaitMs);

    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        finish(false, "");
        return;
      }
      chunks.push(buf);
    });

    process.stdin.on("end", () => {
      finish(true, Buffer.concat(chunks).toString("utf8"));
    });

    process.stdin.on("error", () => {
      finish(false, "");
    });

    process.stdin.resume();
  });
}

function validateAndExtractToolCall(cli, inputObj, explicitAllowedTools) {
  if (!inputObj || typeof inputObj !== "object" || Array.isArray(inputObj)) {
    return { allowed: false, bareToolName: undefined, rawToolName: undefined };
  }

  if (cli === "claude" || cli === "codex") {
    const rawToolName =
      typeof inputObj.tool_name === "string"
        ? inputObj.tool_name
        : typeof inputObj.toolName === "string"
          ? inputObj.toolName
          : "";
    const match = /^mcp__ogbs__([A-Za-z0-9_]+)$/.exec(rawToolName);
    if (!match) {
      return { allowed: false, bareToolName: undefined, rawToolName };
    }
    const bareToolName = match[1];
    if (explicitAllowedTools && !explicitAllowedTools.has(bareToolName)) {
      return { allowed: false, bareToolName, rawToolName };
    }
    return { allowed: true, bareToolName, rawToolName };
  }

  if (cli === "agy") {
    const toolCall =
      inputObj.toolCall && typeof inputObj.toolCall === "object" && !Array.isArray(inputObj.toolCall)
        ? inputObj.toolCall
        : null;
    const rawToolName =
      typeof toolCall?.name === "string"
        ? toolCall.name
        : typeof inputObj.tool_name === "string"
          ? inputObj.tool_name
          : typeof inputObj.toolName === "string"
            ? inputObj.toolName
            : "";

    const directMatch = /^mcp_ogbs_([A-Za-z0-9_]+)$/.exec(rawToolName);
    if (directMatch) {
      const bareToolName = directMatch[1];
      if (explicitAllowedTools && !explicitAllowedTools.has(bareToolName)) {
        return { allowed: false, bareToolName, rawToolName };
      }
      return { allowed: true, bareToolName, rawToolName };
    }

    if (rawToolName === "call_mcp_tool") {
      const callArgs =
        toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
          ? toolCall.args
          : inputObj.tool_input &&
              typeof inputObj.tool_input === "object" &&
              !Array.isArray(inputObj.tool_input)
            ? inputObj.tool_input
            : null;
      const serverName = callArgs?.ServerName;
      const innerToolName = callArgs?.ToolName;
      if (
        serverName === "ogbs" &&
        typeof innerToolName === "string" &&
        /^[A-Za-z0-9_]+$/.test(innerToolName)
      ) {
        if (explicitAllowedTools && !explicitAllowedTools.has(innerToolName)) {
          return { allowed: false, bareToolName: innerToolName, rawToolName };
        }
        return { allowed: true, bareToolName: innerToolName, rawToolName };
      }
    }

    // Permit `agy` lazy MCP tool schema introspection strictly inside `<appDataDir>/mcp/ogbs/<ToolName>.json`
    if (rawToolName === "read_file") {
      const readArgs =
        toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
          ? toolCall.args
          : inputObj.tool_input &&
              typeof inputObj.tool_input === "object" &&
              !Array.isArray(inputObj.tool_input)
            ? inputObj.tool_input
            : null;
      const candidatePath =
        typeof readArgs?.Path === "string"
          ? readArgs.Path
          : typeof readArgs?.path === "string"
            ? readArgs.path
            : "";
      const schemaMatch = /^\/[^\0\r\n]*\/mcp\/ogbs\/([A-Za-z0-9_-]+)\.(?:json|md)$/.exec(
        candidatePath,
      );
      if (schemaMatch && !candidatePath.split("/").includes("..")) {
        const schemaName = schemaMatch[1];
        if (
          schemaName === "instructions" ||
          !explicitAllowedTools ||
          explicitAllowedTools.has(schemaName)
        ) {
          return { allowed: true, bareToolName: undefined, rawToolName };
        }
      }
    }

    return { allowed: false, bareToolName: undefined, rawToolName };
  }

  if (cli === "cursor") {
    const rawToolName =
      typeof inputObj.tool_name === "string"
        ? inputObj.tool_name
        : typeof inputObj.toolName === "string"
          ? inputObj.toolName
          : "";
    const match = /^MCP:([A-Za-z0-9_]+)$/.exec(rawToolName);
    if (!match) {
      return { allowed: false, bareToolName: undefined, rawToolName };
    }
    const bareToolName = match[1];
    const allowedSet = explicitAllowedTools ?? DEFAULT_OGBS_TURN_TOOLSET_ALLOWLIST;
    if (!allowedSet.has(bareToolName)) {
      return { allowed: false, bareToolName, rawToolName };
    }
    return { allowed: true, bareToolName, rawToolName };
  }

  return { allowed: false, bareToolName: undefined, rawToolName: undefined };
}

function postDrainLoopback(drainUrlStr, token, payloadObj, timeoutMs) {
  return new Promise((resolve) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(drainUrlStr);
    } catch {
      resolve(null);
      return;
    }

    const transport = parsedUrl.protocol === "https:" ? https : http;
    const bodyText = JSON.stringify(payloadObj);
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyText, "utf8"),
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = transport.request(
      parsedUrl,
      {
        method: "POST",
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
          total += buf.byteLength;
          if (total > 1024 * 1024) {
            req.destroy();
            finish(null);
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const rawResp = Buffer.concat(chunks).toString("utf8").trim();
            if (!rawResp) {
              finish({});
              return;
            }
            const parsed = JSON.parse(rawResp);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              finish(null);
              return;
            }
            if (
              parsed.hookOutput &&
              typeof parsed.hookOutput === "object" &&
              !Array.isArray(parsed.hookOutput)
            ) {
              finish(parsed.hookOutput);
              return;
            }
            finish(parsed);
          } catch {
            finish(null);
          }
        });
        res.on("error", () => finish(null));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);

    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });

    req.on("error", () => {
      finish(null);
    });

    req.write(bodyText);
    req.end();
  });
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  resolvedCli = String(args.cli ?? process.env.OGBS_HOOK_CLI ?? "").trim();
  resolvedEvent = String(args.event ?? process.env.OGBS_HOOK_EVENT ?? "").trim();

  const ogbsSessionId = String(
    args["ogbs-session"] ?? process.env.OGBS_ACP_SESSION_ID ?? process.env.OGBS_SESSION_ID ?? "",
  ).trim();
  const token = String(
    args.token ?? process.env.OGBS_STEER_HOOK_TOKEN ?? process.env.OGBS_HOOK_TOKEN ?? "",
  ).trim();
  const drainUrl = String(args["drain-url"] ?? process.env.OGBS_STEER_DRAIN_URL ?? "").trim();
  const rawSteeringFlag =
    args["steering-enabled"] ??
    process.env.OGBS_STEERING_ENABLED ??
    process.env.ACP_STEERING_ENABLED;
  const steeringEnabled = parseBooleanFlag(rawSteeringFlag, Boolean(drainUrl));
  const explicitAllowedTools = parseExplicitAllowedTools(
    args["allowed-tools"] ?? process.env.OGBS_ALLOWED_MCP_TOOLS,
  );
  const rawTimeout = Number(
    args["timeout-ms"] ?? process.env.OGBS_STEER_DRAIN_TIMEOUT_MS ?? "1500",
  );
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 10_000) : 1500;

  const stdinResult = await readStdinBounded();
  capturedRawStdin = stdinResult.text;

  // Unknown CLI or unknown/missing event -> strict fail-closed local deny + exit 0
  if (!VALID_CLIS.has(resolvedCli)) {
    writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
    return;
  }

  const isPreTool = PRE_TOOL_EVENTS.has(resolvedEvent);
  const isKnownNonPreTool = NON_PRE_TOOL_EVENTS.has(resolvedEvent);
  if (!isPreTool && !isKnownNonPreTool) {
    writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
    return;
  }

  if (!stdinResult.ok) {
    if (isPreTool) {
      writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
    } else {
      writeJsonAndExitZero({});
    }
    return;
  }

  let inputObj = {};
  const trimmedStdin = capturedRawStdin.trim();
  if (isPreTool) {
    if (!trimmedStdin) {
      writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
      return;
    }
    try {
      const parsed = JSON.parse(trimmedStdin);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
        return;
      }
      inputObj = parsed;
    } catch {
      writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
      return;
    }
  } else if (trimmedStdin.length > 0) {
    try {
      const parsed = JSON.parse(trimmedStdin);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        writeJsonAndExitZero({});
        return;
      }
      inputObj = parsed;
    } catch {
      writeJsonAndExitZero({});
      return;
    }
  }

  // Phase 1: Zero-network local Fail-Closed MCP tool allowlist on PreToolUse / preToolUse
  let toolInfo = { allowed: false, bareToolName: undefined, rawToolName: undefined };
  if (isPreTool) {
    toolInfo = validateAndExtractToolCall(resolvedCli, inputObj, explicitAllowedTools);
    if (!toolInfo.allowed) {
      writeJsonAndExitZero(buildCliLocalDenyPayload(resolvedCli, capturedRawStdin));
      return;
    }
  } else if (resolvedEvent === "PostToolUse" || resolvedEvent === "postToolUse") {
    toolInfo = validateAndExtractToolCall(resolvedCli, inputObj, explicitAllowedTools);
  }

  // Phase 2: Optional mid-turn steering drain over loopback HTTP
  if (!steeringEnabled || !drainUrl) {
    writeJsonAndExitZero({});
    return;
  }

  const drainReqBody = {
    ogbsSessionId,
    token,
    cli: resolvedCli,
    event: resolvedEvent,
    ...(toolInfo.bareToolName ? { toolName: toolInfo.bareToolName } : {}),
    ...(toolInfo.rawToolName ? { rawToolName: toolInfo.rawToolName } : {}),
    ...(typeof inputObj.invocationNum === "number"
      ? { invocationNum: inputObj.invocationNum }
      : {}),
  };

  const drainOutput = await postDrainLoopback(drainUrl, token, drainReqBody, timeoutMs);
  writeJsonAndExitZero(drainOutput ?? {});
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("ogbs-steer-hook.mjs")) {
  void main().catch(() => {
    failClosedExit();
  });
}
