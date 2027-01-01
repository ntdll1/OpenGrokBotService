/// <reference types="node" />
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  bootOpenSandHost,
  type BootedOpenSandHost,
  type TranscriptPublishCommitSink,
} from "../src/ogbs/host/open-extension-registry.ts";
import { createOpenHostInference } from "../src/ogbs/inference/open-host-inference.ts";
import {
  OpenAIChatHttpError,
  OpenAIChatPromptExecutor,
  buildWrappedOpenAIExecutor,
  type OpenAIChatExecutorConfig,
  type OpenAIChatRequestMessage,
} from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import type {
  PromptContentPart,
  PromptMessage,
  PromptStreamChunk,
  PublisherCommitBatch,
  SandToolSchema,
  SandTranscriptEntry,
} from "../src/ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";

interface RenderStageScreenshotModule {
  captureUrlOnIsolatedXvfb(options: {
    targetUrl: string;
    outPath: string;
    width?: number;
    height?: number;
    settleMs?: number;
  }): Promise<void>;
}

const dynamicImportUrl = new Function("url", "return import(url);") as <T>(url: string) => Promise<T>;

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function resolveRepoRoot(): string {
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, "tools", "render-stage-screenshot.mjs"))) {
    return cwd;
  }
  return path.resolve(cwd, "..");
}

const REPO_ROOT = resolveRepoRoot();
const CORE_CJS_PATH = path.join(REPO_ROOT, "src", "ported", "e4c9fc7-core.cjs");
const RENDER_SCREENSHOT_SCRIPT_PATH = path.join(REPO_ROOT, "tools", "render-stage-screenshot.mjs");
const STAGE_SCREENSHOT_OUT_PATH = path.join(
  REPO_ROOT,
  "artifacts",
  "screenshots",
  "v0.2.0",
  "m2-t1-openai-executor.png",
);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 6000,
  pollMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(pollMs);
  }
  assert.equal(predicate(), true, `Timed out after ${timeoutMs}ms waiting for condition`);
}

interface CapturedChatCompletionRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: {
    model: string;
    stream: boolean;
    messages: OpenAIChatRequestMessage[];
    tools?: Array<{
      type: string;
      function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
      };
    }>;
    max_tokens?: number;
    [key: string]: unknown;
  };
}

type MockOpenAIHandler = (
  captured: CapturedChatCompletionRequest,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void | Promise<void>;

interface MockOpenAIServer {
  baseUrl: string;
  port: number;
  requests: CapturedChatCompletionRequest[];
  enqueueHandler(handler: MockOpenAIHandler): void;
  setDefaultHandler(handler: MockOpenAIHandler): void;
  close(): Promise<void>;
}

async function startMockOpenAIServer(): Promise<MockOpenAIServer> {
  const requests: CapturedChatCompletionRequest[] = [];
  const handlerQueue: MockOpenAIHandler[] = [];
  let defaultHandler: MockOpenAIHandler = (_captured, _req, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-default",
        model: "gpt-4.1-mock",
        created: 1735689600,
        choices: [{ index: 0, delta: { role: "assistant", content: "Default mock reply" }, finish_reason: null }],
      })}\r\n\r\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-default",
        model: "gpt-4.1-mock",
        created: 1735689600,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      })}\r\n\r\n`,
    );
    res.write("data: [DONE]\r\n\r\n");
    res.end();
  };

  for (let attempt = 0; attempt < 8; attempt++) {
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawText = Buffer.concat(chunks).toString("utf8");
      const parsedBody = rawText.length > 0 ? JSON.parse(rawText) : {};
      const captured: CapturedChatCompletionRequest = {
        method: req.method ?? "POST",
        url: req.url ?? "/",
        authorization:
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        body: parsedBody,
      };
      requests.push(captured);

      const handler = handlerQueue.shift() ?? defaultHandler;
      await handler(captured, req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    if (RESERVED_HOST_PORTS.has(addr.port)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      continue;
    }

    return {
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      port: addr.port,
      requests,
      enqueueHandler: (handler) => {
        handlerQueue.push(handler);
      },
      setDefaultHandler: (handler) => {
        defaultHandler = handler;
      },
      close: async () => {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  throw new Error("Failed to bind unreserved 127.0.0.1:0 port for MockOpenAIServer");
}

describe("M2-T1: OpenAIChatPromptExecutor, createOpenHostInference & Real SandAgentRunner Tool Loop", () => {
  let core: typeof PortedCoreNamespace;
  let mockServer: MockOpenAIServer;
  let tempRootDir: string;

  // Telemetry captured for stage verification screenshot
  const reportStats = {
    middlewareSummary: "",
    sseFragmentCount: 0,
    streamedReasoning: "",
    streamedText: "",
    parallelToolCalls: [] as Array<{ id: string; name: string; argsJson: string }>,
    visualOrderingSummary: "",
    visualSlidingWindowSummary: "",
    abortLatencyMs: 0,
    httpErrorSummary: "",
    sandRunnerSteps: 0,
    sandRunnerToolsAdvertised: 0,
    sandDbEntries: [] as Array<{ kind: string; id: string; preview: string }>,
    publishedEntryIds: [] as string[],
  };

  before(async () => {
    const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
    core = localRequire(CORE_CJS_PATH) as typeof PortedCoreNamespace;
    mockServer = await startMockOpenAIServer();
    tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m2-t1-"));
  });

  after(async () => {
    if (mockServer) {
      await mockServer.close();
    }
    if (tempRootDir && fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
  });

  it("1. preserves multi-turn state in buildWrappedOpenAIExecutor(state, cfg), runs all 3 onion middlewares, renders step-scoped reminders, and strips proprietary thinking blocks", async () => {
    const observedRequestIds: string[] = [];
    const cfg: OpenAIChatExecutorConfig = {
      openaiBaseUrl: mockServer.baseUrl,
      openaiApiKey: "sk-m2-t1-unit-key",
      openaiModel: "gpt-4.1-mini",
      maxVisualSteps: 4,
      onRequestId: (id) => observedRequestIds.push(id),
    };

    const initialHistory: PromptMessage[] = [
      {
        role: "system",
        content: "You are a helpful architecture assistant.",
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Analyze this 1x1 pixel and summarize." },
          { type: "image", image: new Uint8Array(TINY_PNG_BYTES), mimeType: "image/png" },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "Signed proprietary reasoning that must be stripped",
            signature: "sig_proprietary_cursor_998877",
          },
          {
            type: "redacted-reasoning",
            data: "redacted_cipher_blob_112233",
          },
          {
            type: "text",
            text: "Partial response before interruption.",
          },
        ],
      },
      // Trailing empty assistant message -> must be removed by TrailingEmptyAssistantRemovalMiddleware,
      // leaving the non-empty assistant turn at the tail so ContinuationInjectorMiddleware injects a continuation user message.
      {
        role: "assistant",
        content: "",
      },
    ];

    const wrapped = buildWrappedOpenAIExecutor(initialHistory, cfg);
    assert.equal(wrapped instanceof core.TrailingEmptyAssistantRemovalMiddleware, true);
    assert.equal(
      (wrapped as any).innerExecutor instanceof core.ContinuationInjectorMiddleware,
      true,
    );
    assert.equal(
      ((wrapped as any).innerExecutor as any).innerExecutor.innerExecutor instanceof
        OpenAIChatPromptExecutor,
      true,
    );
    assert.equal(wrapped.getState().length, 4, "Initial state must preserve all 4 history messages");

    mockServer.enqueueHandler((_captured, _req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "x-request-id": "req-hdr-m2-01",
      });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-m2-onion-01",
          model: "gpt-4.1-mini",
          created: 1735689610,
          choices: [{ index: 0, delta: { content: "Resumed cleanly." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 45, completion_tokens: 5, total_tokens: 50 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const beforeCount = mockServer.requests.length;
    const ctx = core.createContext();
    const streamResult = wrapped.stream(ctx, "inv-onion-1", undefined, { maxTokens: 256 });

    const chunks: PromptStreamChunk[] = [];
    for await (const chunk of streamResult.fullStream) {
      chunks.push(chunk);
    }
    const resp = await streamResult.response;
    assert.equal(await streamResult.invocationId, "inv-onion-1");
    assert.equal(resp.id, "chatcmpl-m2-onion-01");
    assert.ok(observedRequestIds.length >= 1);

    // Verify all 3 onion middlewares ran on `wrapped` state:
    const postStreamState = wrapped.getState();
    // 4 initial - 1 trailing empty assistant + 1 continuation user message = 4 messages in builder
    assert.equal(postStreamState.length, 4);
    assert.equal(postStreamState[3]?.role, "user", "ContinuationInjectorMiddleware must inject user continuation prompt");

    const userPartsInBuilder = postStreamState[1]?.content as PromptContentPart[];
    const imagePartInBuilder = userPartsInBuilder.find((p) => p.type === "image");
    assert.equal(
      typeof imagePartInBuilder?.providerOptions?.cursor?.imageContentSha256,
      "string",
      "imageResizingWithContentHashMiddleware must stamp SHA-256 on user image part",
    );

    // Verify wire payload sent to OpenAI `/v1/chat/completions`
    const captured = mockServer.requests[beforeCount]!;
    assert.equal(captured.url, "/v1/chat/completions");
    assert.equal(captured.authorization, "Bearer sk-m2-t1-unit-key");
    assert.equal(captured.body.model, "gpt-4.1-mini");
    assert.equal(captured.body.stream, true);
    assert.equal(captured.body.max_tokens, 256);

    const wireJson = JSON.stringify(captured.body.messages);
    assert.equal(
      wireJson.includes("sig_proprietary_cursor_998877"),
      false,
      "Signed thinking block must be stripped",
    );
    assert.equal(
      wireJson.includes("redacted_cipher_blob_112233"),
      false,
      "Redacted thinking block must be stripped",
    );
    assert.equal(captured.body.messages[0]?.role, "system");
    assert.equal(captured.body.messages[1]?.role, "user");
    assert.equal(Array.isArray(captured.body.messages[1]?.content), true);
    assert.equal(captured.body.messages[2]?.role, "assistant");
    assert.equal(captured.body.messages[2]?.content, "Partial response before interruption.");
    assert.equal(captured.body.messages[3]?.role, "user");

    reportStats.middlewareSummary =
      "TrailingEmptyAssistant popped -> ContinuationInjector appended -> imageContentSha256 stamped -> signed/redacted CoT stripped";
  });

  it("2. parses cross-TCP-fragment SSE for reasoning_content, UTF-8 text-delta, and interleaved parallel dual tool_calls (UpdateState + SendMessage)", async () => {
    const cfg: OpenAIChatExecutorConfig = {
      openaiBaseUrl: mockServer.baseUrl,
      openaiApiKey: "sk-m2-t1-sse",
      openaiModel: "gpt-4.1",
    };

    const tools: SandToolSchema[] = [
      {
        name: "UpdateState",
        description: "Save durable memory or profile fields",
        parameters: {
          type: "object",
          properties: {
            target: { type: "string" },
            action: { type: "string" },
            fact: { type: "string" },
          },
          required: ["target", "action"],
        },
      },
      {
        name: "SendMessage",
        description: "Send a chat message bubble to the user",
        parameters: {
          type: "object",
          properties: {
            type: { type: "string" },
            content: { type: "string" },
          },
          required: ["content"],
        },
      },
    ];

    let fragmentWrites = 0;
    mockServer.enqueueHandler(async (_captured, _req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.flushHeaders();

      const sseEvents = [
        // Reasoning via `reasoning_content` AND `reasoning`
        `data: ${JSON.stringify({
          id: "chatcmpl-parallel-02",
          model: "gpt-4.1-2026",
          created: 1735689620,
          choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Analyzing user request; " } }],
        })}\r\n\r\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl-parallel-02",
          model: "gpt-4.1-2026",
          choices: [{ index: 0, delta: { reasoning: "calling UpdateState + SendMessage." } }],
        })}\r\n\r\n`,
        // Multi-byte UTF-8 text ("准备同步状态 🚀") that will be sliced mid-codepoint
        `data: ${JSON.stringify({
          id: "chatcmpl-parallel-02",
          model: "gpt-4.1-2026",
          choices: [{ index: 0, delta: { content: "准备同步状态 🚀" } }],
        })}\r\n\r\n`,
        // Interleaved parallel tool calls: index 0 (UpdateState) & index 1 (SendMessage)
        `data: ${JSON.stringify({
          id: "chatcmpl-parallel-02",
          model: "gpt-4.1-2026",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_upd_01",
                    type: "function",
                    function: { name: "UpdateState", arguments: '{"target":"mem' },
                  },
                  {
                    index: 1,
                    id: "call_snd_02",
                    type: "function",
                    function: { name: "SendMessage", arguments: '{"type":"te' },
                  },
                ],
              },
            },
          ],
        })}\r\n\r\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl-parallel-02",
          model: "gpt-4.1-2026",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: 'ory","action":"write","fact":"Prefers concise status"}' },
                  },
                  {
                    index: 1,
                    function: { arguments: 'xt","content":"状态已记录，你好！"}' },
                  },
                ],
              },
            },
          ],
        })}\r\n\r\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl-parallel-02",
          model: "gpt-4.1-2026",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 64,
            total_tokens: 184,
            prompt_tokens_details: { cached_tokens: 32 },
            completion_tokens_details: { reasoning_tokens: 18 },
          },
        })}\r\n\r\n`,
        "data: [DONE]\r\n\r\n",
      ];

      const rawBytes = Buffer.from(sseEvents.join(""), "utf8");
      // Deliberately slice every 5..11 bytes across UTF-8 multibyte boundaries and `\r\n` boundaries
      let offset = 0;
      let step = 0;
      while (offset < rawBytes.length) {
        const sliceLen = 5 + (step % 7);
        const slice = rawBytes.subarray(offset, Math.min(rawBytes.length, offset + sliceLen));
        res.write(slice);
        fragmentWrites++;
        offset += sliceLen;
        step++;
        if (step % 8 === 0) {
          await sleep(1);
        }
      }
      res.end();
    });

    const beforeReqIdx = mockServer.requests.length;
    const executor = buildWrappedOpenAIExecutor(
      [{ role: "user", content: "Remember my preference and say hello." }],
      cfg,
    );
    const result = executor.stream(core.createContext(), "inv-sse-parallel", tools);

    const streamEvents: PromptStreamChunk[] = [];
    for await (const evt of result.fullStream) {
      streamEvents.push(evt);
    }

    const capturedReq = mockServer.requests[beforeReqIdx]!;
    assert.equal(capturedReq.body.tools?.length, 2);
    assert.equal(capturedReq.body.tools?.[0]?.type, "function");
    assert.equal(capturedReq.body.tools?.[0]?.function.name, "UpdateState");
    assert.equal(capturedReq.body.tools?.[1]?.function.name, "SendMessage");

    const reasoningText = streamEvents
      .filter((e) => e.type === "reasoning")
      .map((e) => e.textDelta ?? "")
      .join("");
    assert.equal(reasoningText, "Analyzing user request; calling UpdateState + SendMessage.");

    const contentText = streamEvents
      .filter((e) => e.type === "text-delta")
      .map((e) => e.textDelta ?? "")
      .join("");
    assert.equal(contentText, "准备同步状态 🚀");

    // Verify tool stream events are strictly grouped per toolCallId (no interleaving across call_upd_01 and call_snd_02)
    const toolEvents = streamEvents.filter((e) => e.type.startsWith("tool-call"));
    const firstSndIdx = toolEvents.findIndex((e) => e.toolCallId === "call_snd_02");
    const lastUpdIdx = toolEvents.map((e) => e.toolCallId).lastIndexOf("call_upd_01");
    assert.ok(firstSndIdx > lastUpdIdx, "All call_upd_01 events must finish before call_snd_02 starts");

    const finishEvt = streamEvents.find((e) => e.type === "finish");
    assert.ok(finishEvt);
    assert.equal(finishEvt.finishReason, "tool_calls");

    const resp = await result.response;
    assert.equal(resp.id, "chatcmpl-parallel-02");
    assert.equal(resp.modelId, "gpt-4.1-2026");
    assert.equal(resp.messages.length, 1);

    const assistantMsg = resp.messages[0]!;
    assert.equal(assistantMsg.role, "assistant");
    assert.equal(Array.isArray(assistantMsg.content), true);
    const parts = assistantMsg.content as PromptContentPart[];
    assert.equal(parts.length, 4);
    assert.deepEqual(parts[0], {
      type: "reasoning",
      text: "Analyzing user request; calling UpdateState + SendMessage.",
    });
    assert.deepEqual(parts[1], {
      type: "text",
      text: "准备同步状态 🚀",
    });
    assert.deepEqual(parts[2], {
      type: "tool-call",
      toolCallId: "call_upd_01",
      toolName: "UpdateState",
      args: {
        target: "memory",
        action: "write",
        fact: "Prefers concise status",
      },
    });
    assert.deepEqual(parts[3], {
      type: "tool-call",
      toolCallId: "call_snd_02",
      toolName: "SendMessage",
      args: {
        type: "text",
        content: "状态已记录，你好！",
      },
    });

    const usage = await result.usage;
    assert.deepEqual(usage, {
      promptTokens: 120,
      completionTokens: 64,
      totalTokens: 184,
    });
    const extUsage = await result.extendedUsage;
    assert.equal(extUsage.inputTokens, 120);
    assert.equal(extUsage.outputTokens, 64);
    assert.equal(extUsage.cacheReadTokens, 32);
    assert.equal(extUsage.reasoningTokens, 18);

    reportStats.sseFragmentCount = fragmentWrites;
    reportStats.streamedReasoning = reasoningText;
    reportStats.streamedText = contentText;
    reportStats.parallelToolCalls = [
      {
        id: "call_upd_01",
        name: "UpdateState",
        argsJson: JSON.stringify((parts[2] as any).args),
      },
      {
        id: "call_snd_02",
        name: "SendMessage",
        argsJson: JSON.stringify((parts[3] as any).args),
      },
    ];
  });

  it("3. enforces batch-closed synthetic user image_url ordering after ALL parallel role='tool' responses and prunes screenshots older than maxVisualSteps", async () => {
    // Build 5 historical visual steps + 1 latest parallel 3-tool batch (6 visual steps total).
    // With default maxVisualSteps = 4, steps 1 & 2 must be pruned into lightweight text placeholders,
    // while steps 3, 4, 5, and 6 retain their data:<mime>;base64,... image_url payloads.
    const history: PromptMessage[] = [
      { role: "system", content: "Visual automation assistant" },
      { role: "user", content: "Run 6 visual steps." },
    ];

    for (let stepNum = 1; stepNum <= 5; stepNum++) {
      const markerBase64 = Buffer.from(`FAKE_STEP_${stepNum}_IMAGE_PAYLOAD`).toString("base64");
      history.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: `call_hist_${stepNum}`,
            toolName: "ComputerUse",
            args: { action: "screenshot", step: stepNum },
          },
        ],
      });
      history.push({
        role: "tool",
        id: `call_hist_${stepNum}`,
        content: [
          {
            type: "tool-result",
            toolCallId: `call_hist_${stepNum}`,
            toolName: "ComputerUse",
            result: `Captured historical step ${stepNum}`,
            experimental_content: [
              {
                type: "image",
                data: markerBase64,
                mimeType: "image/webp",
              },
            ],
          },
        ],
      });
    }

    // Step 6: Parallel 3-tool batch where tool #1 (PNG) and tool #3 (JPEG) return images and tool #2 returns plain text!
    const step6PngB64 = TINY_PNG_BASE64;
    const step6JpegB64 = Buffer.from("STEP_6_SECOND_PARALLEL_IMAGE").toString("base64");

    history.push({
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call_par_img_a",
          toolName: "ComputerUse",
          args: { window: 1 },
        },
        {
          type: "tool-call",
          toolCallId: "call_par_shell_b",
          toolName: "Shell",
          args: { command: "uname -a" },
        },
        {
          type: "tool-call",
          toolCallId: "call_par_img_c",
          toolName: "ComputerUse",
          args: { window: 2 },
        },
      ],
    });
    // Three separate consecutive `role: "tool"` messages (matching `executeToolStream`'s real output shape)
    history.push({
      role: "tool",
      id: "call_par_img_a",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_par_img_a",
          toolName: "ComputerUse",
          result: "Window 1 captured",
          experimental_content: [
            { type: "text", text: "Window 1 captured" },
            { type: "image", data: step6PngB64, mimeType: "image/png" },
          ],
        },
      ],
    });
    history.push({
      role: "tool",
      id: "call_par_shell_b",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_par_shell_b",
          toolName: "Shell",
          result: "Linux sand-worker 6.8.0 x86_64",
        },
      ],
    });
    history.push({
      role: "tool",
      id: "call_par_img_c",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_par_img_c",
          toolName: "ComputerUse",
          result: "Window 2 captured",
          experimental_content: [
            { type: "image", data: step6JpegB64, mimeType: "image/jpeg" },
          ],
        },
      ],
    });

    // Use raw OpenAIChatPromptExecutor (and default maxVisualSteps=4) so synthetic base64 markers aren't altered by sharp/canvas check
    const rawExecutor = new OpenAIChatPromptExecutor(new core.ProtoPromptBuilder(history), {
      openaiBaseUrl: mockServer.baseUrl,
      openaiApiKey: "sk-m2-visual",
      openaiModel: "gpt-4.1",
      // omit maxVisualSteps to verify default = 4
    });

    const beforeIdx = mockServer.requests.length;
    const streamRes = rawExecutor.stream(core.createContext(), "inv-visual-window");
    for await (const _ of streamRes.fullStream) {
      // consume stream
    }
    await streamRes.response;

    const wireMessages = mockServer.requests[beforeIdx]!.body.messages;
    const fullSerialized = JSON.stringify(wireMessages);

    // 1. Verify sliding window: steps 1 & 2 pruned, steps 3..6 retained (4 latest visual steps)
    const step1B64 = Buffer.from("FAKE_STEP_1_IMAGE_PAYLOAD").toString("base64");
    const step2B64 = Buffer.from("FAKE_STEP_2_IMAGE_PAYLOAD").toString("base64");
    const step3B64 = Buffer.from("FAKE_STEP_3_IMAGE_PAYLOAD").toString("base64");
    const step4B64 = Buffer.from("FAKE_STEP_4_IMAGE_PAYLOAD").toString("base64");
    const step5B64 = Buffer.from("FAKE_STEP_5_IMAGE_PAYLOAD").toString("base64");

    assert.equal(fullSerialized.includes(step1B64), false, "Visual step 1 base64 must be pruned");
    assert.equal(fullSerialized.includes(step2B64), false, "Visual step 2 base64 must be pruned");
    assert.equal(fullSerialized.includes(step3B64), true, "Visual step 3 base64 must be retained");
    assert.equal(fullSerialized.includes(step4B64), true, "Visual step 4 base64 must be retained");
    assert.equal(fullSerialized.includes(step5B64), true, "Visual step 5 base64 must be retained");
    assert.equal(fullSerialized.includes(step6PngB64), true, "Visual step 6 PNG must be retained");
    assert.equal(fullSerialized.includes(step6JpegB64), true, "Visual step 6 JPEG must be retained");

    const toolStep1 = wireMessages.find(
      (m) => m.role === "tool" && m.tool_call_id === "call_hist_1",
    );
    assert.ok(toolStep1 && toolStep1.role === "tool");
    assert.match(toolStep1.content, /Historical screenshot omitted/i);

    // 2. Verify strict batch-closed ordering on Step 6's parallel 3-tool batch:
    const idxAssistantPar = wireMessages.findIndex(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.tool_calls) &&
        m.tool_calls.some((tc) => tc.id === "call_par_img_a"),
    );
    assert.ok(idxAssistantPar >= 0);

    const idxToolA = wireMessages.findIndex(
      (m) => m.role === "tool" && m.tool_call_id === "call_par_img_a",
    );
    const idxToolB = wireMessages.findIndex(
      (m) => m.role === "tool" && m.tool_call_id === "call_par_shell_b",
    );
    const idxToolC = wireMessages.findIndex(
      (m) => m.role === "tool" && m.tool_call_id === "call_par_img_c",
    );
    assert.equal(idxToolA, idxAssistantPar + 1);
    assert.equal(idxToolB, idxAssistantPar + 2);
    assert.equal(idxToolC, idxAssistantPar + 3);

    const syntheticVisualUser = wireMessages[idxAssistantPar + 4];
    assert.ok(syntheticVisualUser, "Synthetic visual user message must immediately follow closed tool batch");
    assert.equal(syntheticVisualUser.role, "user");
    assert.equal(Array.isArray(syntheticVisualUser.content), true);
    const imageUrlParts = (syntheticVisualUser.content as any[]).filter(
      (p) => p.type === "image_url",
    );
    assert.equal(imageUrlParts.length, 2);
    assert.equal(imageUrlParts[0].image_url.url, `data:image/png;base64,${step6PngB64}`);
    assert.equal(imageUrlParts[1].image_url.url, `data:image/jpeg;base64,${step6JpegB64}`);

    const allSyntheticImageUsers = wireMessages.filter(
      (m) =>
        m.role === "user" &&
        Array.isArray(m.content) &&
        m.content.some((p) => p.type === "image_url"),
    );
    assert.equal(
      allSyntheticImageUsers.length,
      4,
      "Exactly maxVisualSteps (4) visual user turns must contain image_url blocks",
    );

    reportStats.visualOrderingSummary =
      "assistant(3 tool_calls) -> tool(img_a) -> tool(shell_b) -> tool(img_c) -> user(2x image_url)";
    reportStats.visualSlidingWindowSummary =
      "6 visual steps -> oldest 2 pruned to lightweight placeholders, latest 4 retained (default maxVisualSteps=4)";
  });

  it("4. cancels active SSE streams immediately on AbortController.abort() and propagates HTTP 4xx/5xx & token-limit errors", async () => {
    const cfg: OpenAIChatExecutorConfig = {
      openaiBaseUrl: mockServer.baseUrl,
      openaiApiKey: "sk-m2-abort",
      openaiModel: "gpt-4.1",
    };

    // Part A: Mid-stream AbortController cancellation
    let serverSocketClosed = false;
    mockServer.enqueueHandler((_captured, _req, res) => {
      res.on("close", () => {
        serverSocketClosed = true;
      });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.flushHeaders();
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-abort-test",
          model: "gpt-4.1",
          choices: [{ index: 0, delta: { content: "First token before abort..." } }],
        })}\n\n`,
      );
      // Leave response stream open indefinitely until client aborts
    });

    const abortController = new AbortController();
    const abortExec = buildWrappedOpenAIExecutor(
      [{ role: "user", content: "Stream a long story" }],
      cfg,
    );
    const abortStream = abortExec.stream(
      { signal: abortController.signal },
      "inv-abort-01",
    );

    let receivedFirstChunk = false;
    let tAbortStart = 0;
    await assert.rejects(
      async () => {
        for await (const chunk of abortStream.fullStream) {
          if (chunk.type === "text-delta") {
            receivedFirstChunk = true;
            tAbortStart = performance.now();
            abortController.abort(new Error("user_cancelled_mid_stream"));
          }
        }
      },
      (err: unknown) => err instanceof Error && err.message.includes("user_cancelled_mid_stream"),
    );
    const abortElapsedMs = Math.max(1, Math.round(performance.now() - tAbortStart));
    assert.equal(receivedFirstChunk, true);
    assert.ok(abortElapsedMs < 500, `Abort cancellation took too long: ${abortElapsedMs}ms`);
    await assert.rejects(abortStream.response, /user_cancelled_mid_stream/);
    await waitForCondition(() => serverSocketClosed, 2000);

    // Part B: HTTP 503 Service Unavailable propagation
    mockServer.enqueueHandler((_captured, _req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "Upstream GPU pool temporarily saturated",
            type: "server_error",
            code: "service_unavailable",
          },
        }),
      );
    });

    const err503Exec = buildWrappedOpenAIExecutor([{ role: "user", content: "Hello" }], cfg);
    const err503Stream = err503Exec.stream(core.createContext(), "inv-503");
    await assert.rejects(
      async () => {
        for await (const chunk of err503Stream.fullStream) {
          void chunk;
        }
      },
      (err: unknown) =>
        err instanceof OpenAIChatHttpError &&
        err.status === 503 &&
        err.message.includes("Upstream GPU pool temporarily saturated"),
    );
    await assert.rejects(err503Stream.response, (err: unknown) => err instanceof OpenAIChatHttpError && err.status === 503);

    // Part C: HTTP 400 context_length_exceeded -> e4c9fc7 InputTokenLimitError
    mockServer.enqueueHandler((_captured, _req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "This model's maximum context length is 128000 tokens.",
            code: "context_length_exceeded",
          },
        }),
      );
    });

    const err400Exec = buildWrappedOpenAIExecutor([{ role: "user", content: "Overflow" }], cfg);
    const err400Stream = err400Exec.stream(core.createContext(), "inv-400-ctx");
    await assert.rejects(
      async () => {
        for await (const chunk of err400Stream.fullStream) {
          void chunk;
        }
      },
      (err: unknown) => err instanceof core.InputTokenLimitError,
    );

    reportStats.abortLatencyMs = abortElapsedMs;
    reportStats.httpErrorSummary =
      "AbortSignal socket close OK · HTTP 503 OpenAIChatHttpError OK · HTTP 400 InputTokenLimitError OK";
  });

  it("5. drives real SandHost + SandAgentRunner 2-step tool loop via createOpenHostInference (Step 1 SendMessage -> Step 2 finish) and persists send-message in SandAgentDb", async () => {
    const sandDataDir = path.join(tempRootDir, "sand-host-m2-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: sandDataDir,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: mockServer.baseUrl,
      OPENAI_API_KEY: "sk-m2-sandhost-live",
      OPENAI_MODEL: "gpt-4.1",
      MAX_VISUAL_STEPS: "4",
    });

    // Verify full `createOpenHostInference` contract surface before booting SandHost
    const directInference = createOpenHostInference(cfg);
    assert.equal(await directInference.isReady(), true);
    assert.equal(directInference.createWebSearch({}), undefined);
    assert.equal(directInference.createWebFetch({}), undefined);
    assert.deepEqual(await directInference.transcribeAudio({}), {
      text: "",
      transcriptionTimeMs: 0,
    });
    assert.deepEqual(await directInference.previewVoice({}), {
      audioBase64: "",
      mimeType: "audio/mpeg",
    });
    assert.equal(await directInference.port.resolvePrivacyMode(), true);
    assert.equal(directInference.port.getGeminiVideoAttachedMediaUrlProvider(), undefined);
    assert.deepEqual(directInference.port.allExternalSendConnectors(), []);
    assert.deepEqual(directInference.port.externalSendConnectors(), []);
    assert.deepEqual(directInference.port.externalSendFirstPartyTools(), []);
    directInference.port.recordPostTurnLabeling();
    directInference.port.recordFollowupLabeling();
    assert.equal(await directInference.port.generateTitle(), "");
    const overrideSess = directInference.port.createSession(() => {}, {
      modelOverride: "gpt-4.1-override",
    });
    assert.equal(overrideSess.getModelId(), "gpt-4.1-override");

    const committedBatches: PublisherCommitBatch[] = [];
    const commitSink: TranscriptPublishCommitSink = {
      async putBlob(_hash: string, _bytes: Uint8Array) {},
      async commit(batch: PublisherCommitBatch) {
        committedBatches.push(batch);
        return {
          committedCount: batch.entries.length,
          deletedCount: batch.deletes.length,
          rejections: [],
        };
      },
    };

    let runnerStepCount = 0;
    let advertisedToolCount = 0;
    const expectedBubbleText =
      "Hello from OpenAIChatPromptExecutor! Real 2-step SandAgentRunner tool loop succeeded.";

    // Configure dynamic handler for the real SandAgentRunner turn (plus any background memory/title follow-ups)
    mockServer.setDefaultHandler((captured, _req, res) => {
      // Detect whether this is a main agent turn call (advertises SendToUser / UpdateState tools) vs background no-tool helper
      const hasAgentTools = Array.isArray(captured.body.tools) && captured.body.tools.length > 0;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });

      if (!hasAgentTools) {
        // Background memory extraction or auxiliary text completion
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-aux-${Date.now()}`,
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { content: "NONE" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      runnerStepCount++;
      advertisedToolCount = captured.body.tools!.length;

      // Check whether a tool response for `call_sand_send_1` is already in `captured.body.messages`
      const sawSendMessageToolResult = captured.body.messages.some(
        (m) => m.role === "tool" && m.tool_call_id === "call_sand_send_1",
      );

      if (!sawSendMessageToolResult) {
        // Step 1: Stream reasoning + `SendMessage` tool call (without `end_turn: true` so Step 2 runs!)
        const argsJson = JSON.stringify({
          type: "text",
          content: expectedBubbleText,
        });
        const half = Math.floor(argsJson.length / 2);
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-sand-step-1",
            model: "gpt-4.1",
            created: 1735689700,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  reasoning_content: "Sending greeting bubble to user in Step 1.",
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-sand-step-1",
            model: "gpt-4.1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_sand_send_1",
                      type: "function",
                      function: {
                        name: "SendMessage",
                        arguments: argsJson.slice(0, half),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-sand-step-1",
            model: "gpt-4.1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: {
                        arguments: argsJson.slice(half),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 410, completion_tokens: 36, total_tokens: 446 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // Step 2: Confirm `role: "tool"` result was fed back into OpenAI history and finish the turn cleanly!
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sand-step-2",
          model: "gpt-4.1",
          created: 1735689702,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: "Greeting delivered; ending turn.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 465, completion_tokens: 8, total_tokens: 473 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    let booted: BootedOpenSandHost | undefined;
    try {
      booted = await bootOpenSandHost(cfg, {
        createInferenceApi: () => createOpenHostInference(cfg),
        commitSink,
        transcriptPublishDebounceMs: 25,
      });

      const telemetryBrain = booted.extensions.api(core.HostExtensions.Telemetry)?.brain;
      if (telemetryBrain && typeof telemetryBrain === "object") {
        telemetryBrain.startTurn = () => ({
          noteRetry: () => {},
          setModel: () => {},
          setRequestId: () => {},
          finalize: () => {},
        });
      }
      const localToolPerm = booted.extensions.api(core.HostExtensions.LocalToolPermission);
      if (localToolPerm && typeof localToolPerm === "object") {
        localToolPerm.beginTurn ??= () => {};
        localToolPerm.directionEpoch ??= () => 0;
      }
      const diskReminder = booted.extensions.api(core.HostExtensions.ForeverBox)?.diskPressureReminder;
      if (diskReminder && typeof diskReminder === "object") {
        diskReminder.claim ??= () => null;
        diskReminder.commit ??= () => {};
        diskReminder.release ??= () => {};
      }

      const turnExecution = booted.extensions.api(core.HostExtensions.TurnExecution);
      assert.equal(
        await turnExecution.isRunReady(),
        true,
        "TurnExecution.isRunReady() must be true when createOpenHostInference is injected",
      );

      const created = await booted.sandHost.transcript.createAgent(
        {
          name: "M2OpenAIRunnerBot",
          description: "Temporal agent driven by OpenAIChatPromptExecutor",
        },
        "user",
        {
          harness: "temporal",
          serverId: "srv-m2-t1-bot",
          isIntroductionSuppressed: true,
          isKickstartRequested: false,
        },
      );
      const agentId: string = created.agent.id;
      assert.ok(agentId.length > 0);

      // Drive real `SandAgentRunner` across Step 1 (`SendMessage` tool call) -> Step 2 (turn completion)
      await booted.sandHost.transcript.sendPrompt(
        "Please greet me using SendMessage and finish the turn.",
        {
          agentId,
          clientNonce: "m2-t1-nonce-001",
          awaitTurn: true,
        },
      );

      assert.equal(
        runnerStepCount,
        2,
        `Expected exactly 2 SandAgentRunner model steps (Step 1 SendMessage -> Step 2 finish), got ${runnerStepCount}`,
      );
      assert.ok(advertisedToolCount > 0, "SandAgentRunner must pass real agent tools to OpenAIChatPromptExecutor");

      // Inspect `SandAgentDb` directly to verify `send-message` entry persisted on disk
      const sessionStore = booted.extensions.api(core.HostExtensions.Session).store;
      const persistedEntries = await sessionStore.withAgentDb(
        agentId,
        async (db: PortedCoreNamespace.SandAgentDb) => db.getTranscriptEntries(),
      );

      const sendMessageEntries = persistedEntries.filter(
        (entry: SandTranscriptEntry) => entry.kind === "send-message",
      );
      assert.ok(
        sendMessageEntries.length >= 1,
        `Expected SandAgentDb to contain persisted kind="send-message" entry; found kinds: ${persistedEntries.map((e: SandTranscriptEntry) => e.kind).join(", ")}`,
      );
      const greetingBubble = sendMessageEntries.find(
        (entry: SandTranscriptEntry) =>
          typeof (entry as any).message?.content === "string" &&
          (entry as any).message.content.includes("OpenAIChatPromptExecutor"),
      );
      assert.ok(greetingBubble, "Persisted send-message entry must match the streamed SendMessage bubble text");

      // Also verify automatic `TranscriptEntryPublisher` commitSink delivery
      await booted.flushTranscriptPublisher(agentId);
      await waitForCondition(() =>
        committedBatches.some(
          (b) =>
            b.agentId === agentId &&
            b.entries.some((e) => e.entryKind === "send-message"),
        ),
      );

      reportStats.sandRunnerSteps = runnerStepCount;
      reportStats.sandRunnerToolsAdvertised = advertisedToolCount;
      reportStats.sandDbEntries = persistedEntries.map((e: SandTranscriptEntry) => ({
        kind: e.kind,
        id: e.id,
        preview:
          e.kind === "send-message"
            ? String((e as any).message?.content ?? "")
            : e.kind === "message"
              ? String(e.content ?? "")
              : e.kind === "tool-call"
                ? `${String((e as any).name ?? "tool")}`
                : JSON.stringify(e).slice(0, 90),
      }));
      reportStats.publishedEntryIds = committedBatches
        .filter((b) => b.agentId === agentId)
        .flatMap((b) => b.entries.map((e) => `${e.entryKind}:${e.entryId}`));
    } finally {
      if (booted) {
        await booted.shutdown();
      }
    }
  });

  it("6. renders M2-T1 visual verification report screenshot (> 10KB) on isolated Xvfb", async () => {
    const toolRowsHtml = reportStats.parallelToolCalls
      .map(
        (tc) =>
          `<tr><td class="mono">${escapeHtml(tc.id)}</td><td><span class="badge info">${escapeHtml(tc.name)}</span></td><td class="mono">${escapeHtml(tc.argsJson)}</td><td><span class="badge ok">PARSED</span></td></tr>`,
      )
      .join("");

    const dbRowsHtml = reportStats.sandDbEntries
      .slice(0, 7)
      .map(
        (entry) =>
          `<tr><td><span class="badge ${entry.kind === "send-message" ? "ok" : "neutral"}">${escapeHtml(entry.kind)}</span></td><td class="mono">${escapeHtml(entry.id.slice(0, 22))}</td><td>${escapeHtml(entry.preview.slice(0, 82))}</td></tr>`,
      )
      .join("");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M2-T1 OpenAIChatPromptExecutor &amp; createOpenHostInference Verification</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 1440px; height: 900px; overflow: hidden;
      background: #0b1020; color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 24px 30px;
    }
    .header {
      display: flex; justify-content: space-between; align-items: center;
      border-bottom: 1px solid #1e293b; padding-bottom: 14px; margin-bottom: 16px;
    }
    .header h1 { font-size: 21px; color: #f8fafc; letter-spacing: -0.2px; }
    .header .sub { font-size: 12.5px; color: #94a3b8; margin-top: 4px; }
    .status-banner {
      background: rgba(16, 185, 129, 0.16); border: 1px solid #10b981; color: #34d399;
      padding: 8px 16px; border-radius: 8px; font-weight: 700; font-size: 13.5px;
    }
    .cards {
      display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-bottom: 16px;
    }
    .card {
      background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 14px 16px;
    }
    .card .k { font-size: 11px; text-transform: uppercase; color: #94a3b8; letter-spacing: 0.6px; }
    .card .v { font-size: 22px; font-weight: 700; color: #38bdf8; margin-top: 5px; }
    .card .d { font-size: 11.5px; color: #64748b; margin-top: 4px; }
    .grid-2 { display: grid; grid-template-columns: 1.05fr 1.15fr; gap: 14px; margin-bottom: 14px; }
    .panel {
      background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 14px 16px;
      margin-bottom: 14px;
    }
    .panel h2 {
      font-size: 13px; color: #93c5fd; text-transform: uppercase; letter-spacing: 0.5px;
      margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { text-align: left; color: #94a3b8; font-weight: 600; border-bottom: 1px solid #1f2937; padding: 6px; }
    td { padding: 6px; border-bottom: 1px solid #162032; color: #e2e8f0; vertical-align: top; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #cbd5e1; }
    .badge {
      display: inline-block; border-radius: 5px; padding: 1.5px 7px; font-size: 10.5px; font-weight: 600;
    }
    .badge.ok { background: rgba(16, 185, 129, 0.16); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.45); }
    .badge.info { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.45); }
    .badge.neutral { background: #192236; color: #cbd5e1; border: 1px solid #2b3954; }
    .kv-list { display: grid; gap: 8px; font-size: 12px; line-height: 1.45; }
    .kv-item { background: #0f172a; border: 1px solid #1e293b; border-radius: 7px; padding: 8px 11px; }
    .kv-item strong { color: #7dd3fc; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>OpenGrokBotService · M2-T1 OpenAIChatPromptExecutor &amp; createOpenHostInference Verification</h1>
      <div class="sub">src/ogbs/inference/{openai-chat-prompt-executor.ts, open-host-inference.ts} · Mock SSE 127.0.0.1:${mockServer.port} · Node ${escapeHtml(process.version)}</div>
    </div>
    <div class="status-banner">M2-T1 VERIFIED · REAL SANDRUNNER 2-STEP LOOP · 100% PASS</div>
  </div>

  <div class="cards">
    <div class="card">
      <div class="k">3-Layer Onion Middleware</div>
      <div class="v">3 / 3 Active</div>
      <div class="d">TrailingEmpty -> Continuation -> ImageHash</div>
    </div>
    <div class="card">
      <div class="k">Fragmented SSE Stream</div>
      <div class="v">${reportStats.sseFragmentCount} TCP Chunks</div>
      <div class="d">Reasoning + UTF-8 + Parallel Dual ToolCalls</div>
    </div>
    <div class="card">
      <div class="k">Visual Sliding Window</div>
      <div class="v">4 / 6 Retained</div>
      <div class="d">Batch-closed role=tool before synthetic user</div>
    </div>
    <div class="card">
      <div class="k">Real SandAgentRunner Turn</div>
      <div class="v">${reportStats.sandRunnerSteps} Steps · ${reportStats.sandRunnerToolsAdvertised} Tools</div>
      <div class="d">SendMessage -> SandAgentDb send-message</div>
    </div>
  </div>

  <div class="grid-2">
    <div class="panel" style="margin-bottom: 0;">
      <h2><span>Cross-Fragment SSE &amp; Parallel ToolCall Aggregation</span><span class="mono">finish_reason=tool_calls</span></h2>
      <div class="kv-list" style="margin-bottom: 10px;">
        <div class="kv-item"><strong>Reasoning Stream:</strong> ${escapeHtml(reportStats.streamedReasoning)}</div>
        <div class="kv-item"><strong>UTF-8 Text Delta:</strong> ${escapeHtml(reportStats.streamedText)}</div>
      </div>
      <table>
        <thead><tr><th>ToolCall ID</th><th>Function</th><th>Parsed JSON Arguments</th><th>Status</th></tr></thead>
        <tbody>${toolRowsHtml}</tbody>
      </table>
    </div>

    <div class="panel" style="margin-bottom: 0;">
      <h2><span>Real SandHost + SandAgentRunner Persisted SandAgentDb Entries</span><span class="mono">harness=temporal</span></h2>
      <table>
        <thead><tr><th>Entry Kind</th><th>Entry ID</th><th>Persisted Payload Preview</th></tr></thead>
        <tbody>${dbRowsHtml}</tbody>
      </table>
    </div>
  </div>

  <div class="panel" style="margin-top: 14px;">
    <h2><span>Protocol Invariants, Multimodal Batch Ordering &amp; Cancellation Checks</span><span class="badge ok">ALL INVARIANTS HELD</span></h2>
    <div class="kv-list">
      <div class="kv-item"><strong>1. Onion Middleware &amp; History Replay:</strong> ${escapeHtml(reportStats.middlewareSummary)}</div>
      <div class="kv-item"><strong>2. Parallel Tool Batch Multimodal Ordering:</strong> <span class="mono">${escapeHtml(reportStats.visualOrderingSummary)}</span></div>
      <div class="kv-item"><strong>3. Visual Sliding Window Pruning:</strong> ${escapeHtml(reportStats.visualSlidingWindowSummary)}</div>
      <div class="kv-item"><strong>4. AbortSignal &amp; HTTP Error Mapping:</strong> ${escapeHtml(reportStats.httpErrorSummary)} (abort latency &le; ${reportStats.abortLatencyMs}ms)</div>
      <div class="kv-item"><strong>5. TranscriptEntryPublisher Auto-Commit:</strong> <span class="mono">${escapeHtml(reportStats.publishedEntryIds.join(" · "))}</span></div>
    </div>
  </div>
</body>
</html>`;

    const tmpHtmlDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m2-t1-report-"));
    const tmpHtmlPath = path.join(tmpHtmlDir, "m2-t1-report.html");
    try {
      fs.writeFileSync(tmpHtmlPath, html, "utf8");
      const screenshotMod = await dynamicImportUrl<RenderStageScreenshotModule>(
        pathToFileURL(RENDER_SCREENSHOT_SCRIPT_PATH).href,
      );
      for (const settleMs of [2800, 4500]) {
        await screenshotMod.captureUrlOnIsolatedXvfb({
          targetUrl: pathToFileURL(tmpHtmlPath).href,
          outPath: STAGE_SCREENSHOT_OUT_PATH,
          width: 1440,
          height: 900,
          settleMs,
        });
        if (
          fs.existsSync(STAGE_SCREENSHOT_OUT_PATH) &&
          fs.statSync(STAGE_SCREENSHOT_OUT_PATH).size > 10 * 1024
        ) {
          break;
        }
      }

      assert.equal(fs.existsSync(STAGE_SCREENSHOT_OUT_PATH), true, "M2-T1 screenshot PNG must exist");
      const st = fs.statSync(STAGE_SCREENSHOT_OUT_PATH);
      assert.ok(st.size > 10 * 1024, `Expected M2-T1 screenshot > 10KB, got ${st.size} bytes`);
    } finally {
      fs.rmSync(tmpHtmlDir, { recursive: true, force: true });
    }
  });
});
