import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  BUILTIN_MANAGED_SKILLS,
  ensureBuiltinManagedSkillsMaterialized,
  getManagedSkillFilePath,
  getManagedSkillsDir,
  parseManagedSkillMarkdown,
  readHostManagedSkillResult,
  readManagedSkillsCache,
  serializeManagedSkillMarkdown,
} from "../src/ogbs/host/managed-builtin-skills.ts";
import { bootOpenSandHost, type BootedOpenSandHost } from "../src/ogbs/host/open-extension-registry.ts";
import {
  DEFAULT_PROMPT_OVERRIDES_CONFIG,
  OpenAIChatPromptExecutor,
  type OpenAIChatFunctionToolWire,
  type OpenAIChatRequestMessage,
} from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../src/ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_MANAGED_SKILLS_DIR = path.join(REPO_ROOT, "config", "managed-skills");
const REPO_PROMPT_OVERRIDES_FILE = path.join(REPO_ROOT, "config", "prompt-overrides.json");

interface CapturedChatCompletionRequest {
  model: string;
  messages: OpenAIChatRequestMessage[];
  tools?: OpenAIChatFunctionToolWire[];
}

async function startCapturingOpenAIServer(): Promise<{
  baseUrl: string;
  captured: CapturedChatCompletionRequest[];
  close: () => Promise<void>;
}> {
  const captured: CapturedChatCompletionRequest[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatCompletionRequest;
        captured.push(parsed);

        const hasAgentTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        const sendToolName = parsed.tools?.find(
          (t) => t.function.name === "SendMessage" || t.function.name === "SendToUser",
        )?.function.name;
        const sawSendMessageToolResult = parsed.messages.some(
          (m) => m.role === "tool" && m.tool_call_id === "call_v052_send_1",
        );

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        if (hasAgentTools && sendToolName && !sawSendMessageToolResult) {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-v052-${captured.length}`,
              object: "chat.completion.chunk",
              created: 1735689600,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_v052_send_1",
                        type: "function",
                        function: {
                          name: sendToolName,
                          arguments: JSON.stringify({
                            type: "text",
                            content: "Parity check ok.",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-v052-${captured.length}`,
            object: "chat.completion.chunk",
            created: 1735689600,
            model: parsed.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Ack." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    captured,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

function setTreePermissions(rootDir: string, dirMode: number, fileMode: number): void {
  if (!fs.existsSync(rootDir)) {
    return;
  }
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  if (dirMode >= 0o700) {
    fs.chmodSync(rootDir, dirMode);
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      setTreePermissions(full, dirMode, fileMode);
    } else if (entry.isFile()) {
      fs.chmodSync(full, fileMode);
    }
  }
  if (dirMode < 0o700) {
    fs.chmodSync(rootDir, dirMode);
  }
}

test("v0.5.2 (1): default mounted config/managed-skills (19 skills) & config/prompt-overrides.json are 100% byte-for-byte identical to BUILTIN_MANAGED_SKILLS", async () => {
  assert.equal(BUILTIN_MANAGED_SKILLS.length, 19, "Expected exactly 19 BUILTIN_MANAGED_SKILLS");

  const exportedDirs = fs
    .readdirSync(REPO_MANAGED_SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(
    exportedDirs,
    BUILTIN_MANAGED_SKILLS.map((s) => s.id).sort(),
    "config/managed-skills must contain the exact 19 builtin skill directories",
  );

  for (const skill of BUILTIN_MANAGED_SKILLS) {
    const filePath = path.join(REPO_MANAGED_SKILLS_DIR, skill.id, "SKILL.md");
    assert.equal(fs.existsSync(filePath), true, `Missing ${filePath}`);
    const actualBytes = fs.readFileSync(filePath);
    const expectedText = serializeManagedSkillMarkdown(skill);
    const expectedBytes = Buffer.from(expectedText, "utf8");
    assert.equal(
      Buffer.compare(actualBytes, expectedBytes),
      0,
      `config/managed-skills/${skill.id}/SKILL.md must be 100% byte-for-byte identical to serializeManagedSkillMarkdown`,
    );

    const reparsed = parseManagedSkillMarkdown(skill.id, actualBytes.toString("utf8"));
    assert.deepEqual(reparsed, skill);
  }

  const repoOverrides = JSON.parse(fs.readFileSync(REPO_PROMPT_OVERRIDES_FILE, "utf8"));
  assert.deepEqual(repoOverrides, DEFAULT_PROMPT_OVERRIDES_CONFIG);

  const mockOpenAI = await startCapturingOpenAIServer();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v052-parity-"));
  let baselineHost: BootedOpenSandHost | undefined;
  let mountedHost: BootedOpenSandHost | undefined;

  try {
    // 1. Materialize pure unmounted baseline cache vs mounted config/managed-skills cache
    const pureScratch = path.join(tmpRoot, "pure-scratch");
    const pureCache = ensureBuiltinManagedSkillsMaterialized(pureScratch);

    const sharedDataDir = path.join(tmpRoot, "parity-data");

    const baselineCfg = loadOpenGrokBotConfig({
      DATA_DIR: sharedDataDir,
      PROMPT_OVERRIDES_FILE: "",
      OPENAI_BASE_URL: mockOpenAI.baseUrl,
      OPENAI_API_KEY: "test-key-parity",
      OPENAI_MODEL: "gpt-4.1",
    });
    const mountedCfg = loadOpenGrokBotConfig({
      DATA_DIR: sharedDataDir,
      MANAGED_SKILLS_DIR: REPO_MANAGED_SKILLS_DIR,
      PROMPT_OVERRIDES_FILE: REPO_PROMPT_OVERRIDES_FILE,
      OPENAI_BASE_URL: mockOpenAI.baseUrl,
      OPENAI_API_KEY: "test-key-parity",
      OPENAI_MODEL: "gpt-4.1",
    });

    assert.equal(mountedCfg.managedSkillsDir, REPO_MANAGED_SKILLS_DIR);
    assert.equal(mountedCfg.managedSkillsDirExplicit, true);
    assert.equal(mountedCfg.promptOverridesFile, REPO_PROMPT_OVERRIDES_FILE);
    assert.equal(mountedCfg.promptOverridesFileExplicit, true);

    // Boot & run baseline host first (SandHost uses process-level SAND_DATA_ROOT)
    baselineHost = await bootOpenSandHost(baselineCfg);
    const baseAgent = await baselineHost.sandHost.transcript.createAgent(
      { name: "ParityBot", description: "Byte-level parity verification agent" },
      "user",
      { harness: "temporal", isIntroductionSuppressed: true, isKickstartRequested: false },
    );
    await baselineHost.sandHost.transcript.sendPrompt("Verify parity turn.", {
      agentId: baseAgent.agent.id,
      clientNonce: "v052-parity-nonce",
      awaitTurn: true,
    });
    const baselineRequests = mockOpenAI.captured.splice(0, mockOpenAI.captured.length);
    await baselineHost.shutdown();
    baselineHost = undefined;

    // Reset sharedDataDir cleanly so mountedHost starts from an identical clean directory path
    fs.rmSync(sharedDataDir, { recursive: true, force: true });

    // Boot & run default-mounted host second
    mountedHost = await bootOpenSandHost(mountedCfg);

    const mountedManagedDir = getManagedSkillsDir(mountedCfg.cursorScratchDir);
    const mountedCache = readManagedSkillsCache(mountedManagedDir);
    assert.ok(mountedCache);
    assert.deepEqual(
      mountedCache.skills,
      BUILTIN_MANAGED_SKILLS,
      "Mounted cache.json skills must be 100% identical in order and fields to BUILTIN_MANAGED_SKILLS",
    );
    assert.deepEqual(mountedCache.skills, pureCache.skills);

    // Verify Read returns 100% byte-for-byte identical markdown for every one of the 19 skills
    for (const skill of BUILTIN_MANAGED_SKILLS) {
      const virtualPath = `/home/box/agent-data/managed-skills/skills/${skill.id}/SKILL.md`;
      const readRes = await readHostManagedSkillResult(
        { path: virtualPath },
        mountedCfg.cursorScratchDir,
      );
      assert.ok(readRes, `Read result missing for ${skill.id}`);
      assert.equal(readRes.result.case, "success");
      assert.equal(
        readRes.result.value.output.value,
        serializeManagedSkillMarkdown(skill),
        `Read content for ${skill.id} must be 100% byte-for-byte identical to original`,
      );
    }

    const mountAgent = await mountedHost.sandHost.transcript.createAgent(
      { name: "ParityBot", description: "Byte-level parity verification agent" },
      "user",
      { harness: "temporal", isIntroductionSuppressed: true, isKickstartRequested: false },
    );
    await mountedHost.sandHost.transcript.sendPrompt("Verify parity turn.", {
      agentId: mountAgent.agent.id,
      clientNonce: "v052-parity-nonce",
      awaitTurn: true,
    });
    const mountedRequests = mockOpenAI.captured.splice(0, mockOpenAI.captured.length);

    const baselineTurnReqs = baselineRequests.filter((r) =>
      r.tools?.some((t) => t.function.name === "SendMessage" || t.function.name === "SendToUser"),
    );
    const mountedTurnReqs = mountedRequests.filter((r) =>
      r.tools?.some((t) => t.function.name === "SendMessage" || t.function.name === "SendToUser"),
    );

    assert.equal(baselineTurnReqs.length, 2);
    assert.equal(mountedTurnReqs.length, 2);
    const baselineWire = baselineTurnReqs[0]!;
    const mountedWire = mountedTurnReqs[0]!;

    assert.equal(
      JSON.stringify(mountedWire.tools),
      JSON.stringify(baselineWire.tools),
      "Tools sent to /v1/chat/completions in default mounted state must be 100% byte-for-byte identical",
    );
    const normalizedBaselineMessages = JSON.stringify(baselineWire.messages)
      .split(baseAgent.agent.id)
      .join("<AGENT_ID>");
    const normalizedMountedMessages = JSON.stringify(mountedWire.messages)
      .split(mountAgent.agent.id)
      .join("<AGENT_ID>");
    assert.equal(
      normalizedMountedMessages,
      normalizedBaselineMessages,
      "Messages sent to /v1/chat/completions in default mounted state must be 100% byte-for-byte identical",
    );
  } finally {
    await mountedHost?.shutdown();
    await baselineHost?.shutdown();
    await mockOpenAI.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("v0.5.2 (2): live Read & cache.json sync on read-only (:ro) mounted managed-skills without restart or EBUSY, plus single-volume /data auto-seeding", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v052-ro-skills-"));
  const roMountDir = path.join(tmpRoot, "ro-managed-skills");
  const scratchDir = path.join(tmpRoot, "cursor-scratch");

  try {
    fs.cpSync(REPO_MANAGED_SKILLS_DIR, roMountDir, { recursive: true });
    // Lock roMountDir read-only (0555 dirs / 0444 files) to enforce zero writes to `:ro` mount
    setTreePermissions(roMountDir, 0o555, 0o444);

    const initialSnap = ensureBuiltinManagedSkillsMaterialized(scratchDir, roMountDir);
    assert.deepEqual(initialSnap.skills, BUILTIN_MANAGED_SKILLS);

    // Simulate host editing `./config/managed-skills/sign-in/SKILL.md` & adding custom skill while container has it `:ro`
    setTreePermissions(roMountDir, 0o755, 0o644);
    const updatedSignInMarkdown = [
      "---",
      "name: sign-in",
      'description: "Custom SSO & Okta sign-in workflow for V052 live mount test"',
      "---",
      "# Sign-In (Custom Live Override)",
      "",
      "Always guide the user through the corporate Okta SSO portal first.",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(roMountDir, "sign-in", "SKILL.md"), updatedSignInMarkdown, "utf8");

    const customSkillDir = path.join(roMountDir, "corp-runbook");
    fs.mkdirSync(customSkillDir, { recursive: true });
    const customSkillMarkdown = [
      "---",
      'name: "corp-runbook"',
      "description: Internal incident response runbook",
      "---",
      "# Corporate Runbook",
      "",
      "Page on-call SRE via Slack channel #incidents.",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(customSkillDir, "SKILL.md"), customSkillMarkdown, "utf8");
    setTreePermissions(roMountDir, 0o555, 0o444);

    // WITHOUT calling ensureBuiltinManagedSkillsMaterialized or restarting, Read must immediately return the new file!
    const signInVirtualPath = "/home/box/agent-data/managed-skills/skills/sign-in/SKILL.md";
    const liveReadRes = await readHostManagedSkillResult({ path: signInVirtualPath }, scratchDir);
    assert.ok(liveReadRes);
    assert.equal(liveReadRes.result.case, "success");
    assert.equal(liveReadRes.result.value.output.value, updatedSignInMarkdown);

    const customReadRes = await readHostManagedSkillResult(
      { path: "/home/box/agent-data/managed-skills/skills/corp-runbook/SKILL.md" },
      scratchDir,
    );
    assert.ok(customReadRes);
    assert.equal(customReadRes.result.case, "success");
    assert.equal(customReadRes.result.value.output.value, customSkillMarkdown);

    // Re-calling ensureBuiltinManagedSkillsMaterialized against read-only roMountDir must update cache.json & scratch files with 0 EBUSY/EACCES
    const updatedSnap = ensureBuiltinManagedSkillsMaterialized(scratchDir, roMountDir);
    assert.equal(updatedSnap.skills.length, 20);
    const cachedSignIn = updatedSnap.skills.find((s) => s.id === "sign-in");
    assert.ok(cachedSignIn);
    assert.equal(
      cachedSignIn.description,
      "Custom SSO & Okta sign-in workflow for V052 live mount test",
    );
    assert.equal(
      cachedSignIn.body,
      "# Sign-In (Custom Live Override)\n\nAlways guide the user through the corporate Okta SSO portal first.",
    );

    const onDiskCache = readManagedSkillsCache(getManagedSkillsDir(scratchDir));
    assert.ok(onDiskCache);
    assert.deepEqual(onDiskCache.skills, updatedSnap.skills);
    assert.equal(
      fs.readFileSync(getManagedSkillFilePath(getManagedSkillsDir(scratchDir), "sign-in"), "utf8"),
      updatedSignInMarkdown,
    );

    // Verify single-volume Fly.io mode (no MANAGED_SKILLS_DIR / PROMPT_OVERRIDES_FILE env):
    // seeds /data/managed-skills and /data/prompt-overrides.json once and NEVER overwrites user edits!
    const flyDataDir = path.join(tmpRoot, "fly-single-volume-data");
    const flyCfg = loadOpenGrokBotConfig({ DATA_DIR: flyDataDir });
    assert.equal(flyCfg.managedSkillsDirExplicit, false);
    assert.equal(flyCfg.managedSkillsDir, path.join(flyDataDir, "managed-skills"));
    assert.equal(flyCfg.promptOverridesFileExplicit, false);
    assert.equal(flyCfg.promptOverridesFile, path.join(flyDataDir, "prompt-overrides.json"));

    const flyHost1 = await bootOpenSandHost(flyCfg);
    await flyHost1.shutdown();

    for (const skill of BUILTIN_MANAGED_SKILLS) {
      const seededPath = path.join(flyCfg.managedSkillsDir, skill.id, "SKILL.md");
      assert.equal(fs.existsSync(seededPath), true);
      assert.equal(fs.readFileSync(seededPath, "utf8"), serializeManagedSkillMarkdown(skill));
    }
    assert.deepEqual(
      JSON.parse(fs.readFileSync(flyCfg.promptOverridesFile, "utf8")),
      DEFAULT_PROMPT_OVERRIDES_CONFIG,
    );

    // User customizes sign-in/SKILL.md and prompt-overrides.json on /data, and deletes routines/SKILL.md
    fs.writeFileSync(
      path.join(flyCfg.managedSkillsDir, "sign-in", "SKILL.md"),
      updatedSignInMarkdown,
      "utf8",
    );
    const customFlyOverrides = {
      baseSystemPromptFile: null,
      appendSystemPrompt: "Fly live custom note",
      replacements: [],
    };
    fs.writeFileSync(
      flyCfg.promptOverridesFile,
      JSON.stringify(customFlyOverrides, null, 2),
      "utf8",
    );
    fs.rmSync(path.join(flyCfg.managedSkillsDir, "routines", "SKILL.md"));

    const flyHost2 = await bootOpenSandHost(flyCfg);
    await flyHost2.shutdown();

    assert.equal(
      fs.readFileSync(path.join(flyCfg.managedSkillsDir, "sign-in", "SKILL.md"), "utf8"),
      updatedSignInMarkdown,
      "Existing customized /data/managed-skills/sign-in/SKILL.md must NEVER be overwritten on reboot",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(flyCfg.promptOverridesFile, "utf8")),
      customFlyOverrides,
      "Existing customized /data/prompt-overrides.json must NEVER be overwritten on reboot",
    );
    assert.equal(
      fs.existsSync(path.join(flyCfg.managedSkillsDir, "routines", "SKILL.md")),
      true,
      "Missing builtin skill must be re-seeded automatically into /data/managed-skills",
    );
  } finally {
    setTreePermissions(roMountDir, 0o755, 0o644);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("v0.5.2 (3): modifying prompt-overrides.json live updates /v1/chat/completions without restart and restoring default returns 100% to original", async () => {
  const mockOpenAI = await startCapturingOpenAIServer();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v052-overrides-"));
  const overridesFile = path.join(tmpRoot, "prompt-overrides.json");
  const customBasePromptFile = path.join(tmpRoot, "custom-base-system.md");

  try {
    fs.copyFileSync(REPO_PROMPT_OVERRIDES_FILE, overridesFile);

    const initialMessages = [
      { role: "system", content: "You are Grok Bot, an autonomous engineering assistant." },
      { role: "user", content: "Run diagnostics." },
    ] as any[];
    const sampleTools = [
      {
        name: "Shell",
        description: "Execute a shell command inside the Grok Bot Linux sandbox.",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    ] as any[];

    // Single executor instance kept alive across all 4 requests (zero restart / re-instantiation!)
    const executor = new OpenAIChatPromptExecutor(
      new portedCore.ProtoPromptBuilder(initialMessages),
      {
        openaiBaseUrl: mockOpenAI.baseUrl,
        openaiApiKey: "test-key-live-overrides",
        openaiModel: "gpt-4.1",
        promptOverridesFile: overridesFile,
      },
    );
    const ctx = portedCore.createContext();

    // 1. Default empty prompt-overrides.json -> 100% original
    await executor.stream(ctx, "inv-1", sampleTools).response;
    assert.equal(mockOpenAI.captured.length, 1);
    const req1 = mockOpenAI.captured[0]!;
    assert.equal(
      req1.messages[0]?.content,
      "You are Grok Bot, an autonomous engineering assistant.",
    );
    assert.equal(
      req1.tools?.[0]?.function.description,
      "Execute a shell command inside the Grok Bot Linux sandbox.",
    );

    // 2. Edit prompt-overrides.json with replacements (system + tool description) & appendSystemPrompt
    fs.writeFileSync(
      overridesFile,
      JSON.stringify(
        {
          baseSystemPromptFile: null,
          appendSystemPrompt: "## Policy\nAlways respond in concise bullet points.",
          replacements: [
            { target: "Grok Bot", replacement: "Acme Enterprise Agent" },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    await executor.stream(ctx, "inv-2", sampleTools).response;
    assert.equal(mockOpenAI.captured.length, 2);
    const req2 = mockOpenAI.captured[1]!;
    assert.equal(
      req2.messages[0]?.content,
      "You are Acme Enterprise Agent, an autonomous engineering assistant.\n## Policy\nAlways respond in concise bullet points.",
    );
    assert.equal(
      req2.tools?.[0]?.function.description,
      "Execute a shell command inside the Acme Enterprise Agent Linux sandbox.",
    );

    // 3. Edit prompt-overrides.json to also apply baseSystemPromptFile (relative path)
    fs.writeFileSync(customBasePromptFile, "Custom base prompt for Grok Bot v0.5.2.", "utf8");
    fs.writeFileSync(
      overridesFile,
      JSON.stringify(
        {
          baseSystemPromptFile: "./custom-base-system.md",
          appendSystemPrompt: "\n[FOOTER_TAG]",
          replacements: [{ target: "Grok Bot", replacement: "CustomBot" }],
        },
        null,
        2,
      ),
      "utf8",
    );

    await executor.stream(ctx, "inv-3", sampleTools).response;
    assert.equal(mockOpenAI.captured.length, 3);
    const req3 = mockOpenAI.captured[2]!;
    assert.equal(
      req3.messages[0]?.content,
      "Custom base prompt for CustomBot v0.5.2.\n[FOOTER_TAG]",
    );
    assert.equal(
      req3.tools?.[0]?.function.description,
      "Execute a shell command inside the CustomBot Linux sandbox.",
    );

    // 4. Restore default empty prompt-overrides.json -> immediately returns 100% byte-for-byte to original!
    fs.copyFileSync(REPO_PROMPT_OVERRIDES_FILE, overridesFile);
    await executor.stream(ctx, "inv-4", sampleTools).response;
    assert.equal(mockOpenAI.captured.length, 4);
    const req4 = mockOpenAI.captured[3]!;
    assert.equal(
      JSON.stringify(req4.messages),
      JSON.stringify(req1.messages),
      "Restoring default prompt-overrides.json must immediately restore 100% byte-for-byte original messages",
    );
    assert.equal(
      JSON.stringify(req4.tools),
      JSON.stringify(req1.tools),
      "Restoring default prompt-overrides.json must immediately restore 100% byte-for-byte original tools",
    );
  } finally {
    await mockOpenAI.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
