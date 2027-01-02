import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type {
  BasePromptExecutor as BasePromptExecutorType,
  PromptContentPart,
  PromptMessage,
  PromptStreamChunk,
  PromptStreamOptions,
  ProtoPromptBuilder as ProtoPromptBuilderType,
  SandContext,
  SandPromptStreamResponse,
  SandPromptStreamReturn,
  SandToolSchema,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const {
  BasePromptExecutor,
  ContinuationInjectorMiddleware,
  InputTokenLimitError,
  ProtoPromptBuilder,
  TrailingEmptyAssistantRemovalMiddleware,
  imageResizingWithContentHashMiddleware,
} = portedCore;

export interface OpenAIChatExecutorConfig {
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  maxVisualSteps?: number;
  promptOverridesFile?: string;
  onRequestId?: (requestId: string) => void;
  fetchImpl?: typeof fetch;
  extraHeaders?: Record<string, string>;
}

export interface PromptOverrideReplacement {
  target: string;
  replacement: string;
}

export interface PromptOverridesConfig {
  baseSystemPromptFile: string | null;
  appendSystemPrompt: string;
  replacements: PromptOverrideReplacement[];
}

export const DEFAULT_CONTAINER_PROMPT_OVERRIDES_FILE = "/app/config/prompt-overrides.json";

export const DEFAULT_PROMPT_OVERRIDES_CONFIG: Readonly<PromptOverridesConfig> = Object.freeze({
  baseSystemPromptFile: null,
  appendSystemPrompt: "",
  replacements: [],
});

export function ensureDefaultPromptOverridesSeeded(targetFilePath: string): void {
  const resolvedTarget = path.resolve(targetFilePath);
  if (fs.existsSync(resolvedTarget)) {
    return;
  }
  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpPath = `${resolvedTarget}.tmp.${process.pid}.${Date.now()}.${crypto
    .randomBytes(4)
    .toString("hex")}`;
  const serialized = `${JSON.stringify(DEFAULT_PROMPT_OVERRIDES_CONFIG, null, 2)}\n`;
  fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o644 });
  fs.renameSync(tmpPath, resolvedTarget);
}

export function resolveActivePromptOverridesFile(configuredFile?: string): string | undefined {
  if (configuredFile === "") {
    return undefined;
  }
  const primaryCandidate =
    typeof configuredFile === "string" && configuredFile.trim().length > 0
      ? path.resolve(configuredFile.trim())
      : typeof process.env.PROMPT_OVERRIDES_FILE === "string" &&
          process.env.PROMPT_OVERRIDES_FILE.trim().length > 0
        ? path.resolve(process.env.PROMPT_OVERRIDES_FILE.trim())
        : typeof process.env.DATA_DIR === "string" && process.env.DATA_DIR.trim().length > 0
          ? path.join(path.resolve(process.env.DATA_DIR.trim()), "prompt-overrides.json")
          : undefined;

  if (primaryCandidate !== undefined && fs.existsSync(primaryCandidate)) {
    return primaryCandidate;
  }
  if (fs.existsSync(DEFAULT_CONTAINER_PROMPT_OVERRIDES_FILE)) {
    return DEFAULT_CONTAINER_PROMPT_OVERRIDES_FILE;
  }
  return undefined;
}

export function applyPromptOverridesToOpenAIRequest(
  messages: OpenAIChatRequestMessage[],
  tools: OpenAIChatFunctionToolWire[],
  configuredOverridesFile?: string,
): void {
  const resolvedFile = resolveActivePromptOverridesFile(configuredOverridesFile);
  if (!resolvedFile) {
    return;
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(resolvedFile, "utf8");
    const json = JSON.parse(raw);
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return;
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return;
  }

  const rawBaseFile =
    typeof parsed.baseSystemPromptFile === "string" &&
    parsed.baseSystemPromptFile.trim().length > 0
      ? parsed.baseSystemPromptFile.trim()
      : null;
  const appendText =
    typeof parsed.appendSystemPrompt === "string" ? parsed.appendSystemPrompt : "";
  const validReplacements: PromptOverrideReplacement[] = Array.isArray(parsed.replacements)
    ? parsed.replacements.filter(
        (item): item is PromptOverrideReplacement =>
          Boolean(
            item &&
              typeof item === "object" &&
              typeof (item as PromptOverrideReplacement).target === "string" &&
              (item as PromptOverrideReplacement).target.length > 0 &&
              typeof (item as PromptOverrideReplacement).replacement === "string" &&
              (item as PromptOverrideReplacement).target !==
                (item as PromptOverrideReplacement).replacement,
          ),
      )
    : [];

  // Fast-path no-op: default empty config leaves messages & tools 100% byte-for-byte untouched.
  if (rawBaseFile === null && appendText.length === 0 && validReplacements.length === 0) {
    return;
  }

  if (rawBaseFile !== null) {
    const baseFilePath = path.isAbsolute(rawBaseFile)
      ? rawBaseFile
      : path.resolve(path.dirname(resolvedFile), rawBaseFile);
    try {
      const baseContent = fs.readFileSync(baseFilePath, "utf8").replace(/\r\n/g, "\n");
      const firstSysIdx = messages.findIndex((m) => m.role === "system");
      if (firstSysIdx >= 0) {
        messages[firstSysIdx] = { role: "system", content: baseContent };
      } else {
        messages.unshift({ role: "system", content: baseContent });
      }
    } catch {
      // Ignore missing/unreadable baseSystemPromptFile so live turns remain resilient.
    }
  }

  if (validReplacements.length > 0) {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      if (msg.role !== "system") {
        continue;
      }
      let nextContent = msg.content;
      for (const rule of validReplacements) {
        if (nextContent.includes(rule.target)) {
          nextContent = nextContent.split(rule.target).join(rule.replacement);
        }
      }
      if (nextContent !== msg.content) {
        messages[i] = { role: "system", content: nextContent };
      }
    }

    for (let j = 0; j < tools.length; j++) {
      const tool = tools[j]!;
      let nextDesc = tool.function.description;
      for (const rule of validReplacements) {
        if (nextDesc.includes(rule.target)) {
          nextDesc = nextDesc.split(rule.target).join(rule.replacement);
        }
      }
      if (nextDesc !== tool.function.description) {
        tools[j] = {
          ...tool,
          function: {
            ...tool.function,
            description: nextDesc,
          },
        };
      }
    }
  }

  if (appendText.length > 0) {
    const firstSysIdx = messages.findIndex((m) => m.role === "system");
    if (firstSysIdx >= 0) {
      const current = (messages[firstSysIdx] as { role: "system"; content: string }).content;
      const sep =
        current.length > 0 && !current.endsWith("\n") && !/^\s/.test(appendText) ? "\n" : "";
      messages[firstSysIdx] = { role: "system", content: `${current}${sep}${appendText}` };
    } else {
      messages.unshift({ role: "system", content: appendText });
    }
  }
}

export interface OpenAIChatTextContentPart {
  type: "text";
  text: string;
}

export interface OpenAIChatImageUrlContentPart {
  type: "image_url";
  image_url: {
    url: string;
  };
}

export type OpenAIChatUserContentPart = OpenAIChatTextContentPart | OpenAIChatImageUrlContentPart;

export interface OpenAIChatToolCallWire {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type OpenAIChatRequestMessage =
  | {
      role: "system";
      content: string;
    }
  | {
      role: "user";
      content: string | OpenAIChatUserContentPart[];
    }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: OpenAIChatToolCallWire[];
    }
  | {
      role: "tool";
      tool_call_id: string;
      content: string;
    };

export interface OpenAIChatFunctionToolWire {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export class OpenAIChatHttpError extends Error {
  readonly status: number;
  readonly responseBody: string;

  constructor(status: number, detail: string, responseBody: string) {
    super(`OpenAI chat/completions HTTP ${status}: ${detail}`);
    this.name = "OpenAIChatHttpError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

const DEFAULT_MAX_VISUAL_STEPS = 4;
const DEFAULT_IMAGE_MIME_TYPE = "image/png";

const PROPRIETARY_THINKING_PART_TYPES = new Set<string>([
  "reasoning",
  "redacted-reasoning",
  "reasoning-signature",
  "thinking",
  "redacted_thinking",
]);

function preventUnhandledRejection(promise: Promise<unknown>): void {
  void promise.catch(() => {});
}

function guardStreamReturnPromises(ret: SandPromptStreamReturn): SandPromptStreamReturn {
  preventUnhandledRejection(ret.response);
  preventUnhandledRejection(ret.usage);
  preventUnhandledRejection(ret.extendedUsage);
  preventUnhandledRejection(ret.providerMetadata);
  preventUnhandledRejection(ret.invocationId);
  return ret;
}

function isProprietaryThinkingPart(part: PromptContentPart | Record<string, unknown>): boolean {
  const partType = typeof part.type === "string" ? part.type : "";
  if (PROPRIETARY_THINKING_PART_TYPES.has(partType)) {
    return true;
  }
  if ("signature" in part && typeof part.signature === "string") {
    return true;
  }
  if ("redactedData" in part || part.isRedacted === true) {
    return true;
  }
  return false;
}

function normalizeImageDataUrl(rawImage: unknown, rawMimeType?: unknown): string | undefined {
  const mimeType =
    typeof rawMimeType === "string" && rawMimeType.trim().length > 0
      ? rawMimeType.trim()
      : DEFAULT_IMAGE_MIME_TYPE;

  if (rawImage instanceof Uint8Array) {
    if (rawImage.byteLength === 0) return undefined;
    return `data:${mimeType};base64,${Buffer.from(rawImage).toString("base64")}`;
  }
  if (rawImage instanceof ArrayBuffer) {
    if (rawImage.byteLength === 0) return undefined;
    return `data:${mimeType};base64,${Buffer.from(new Uint8Array(rawImage)).toString("base64")}`;
  }
  if (rawImage instanceof URL) {
    return rawImage.toString();
  }
  if (typeof rawImage === "string") {
    const trimmed = rawImage.trim();
    if (trimmed.length === 0) return undefined;
    if (
      trimmed.startsWith("data:") ||
      trimmed.startsWith("http://") ||
      trimmed.startsWith("https://")
    ) {
      return trimmed;
    }
    return `data:${mimeType};base64,${trimmed}`;
  }
  return undefined;
}

function extractImageUrlFromPart(part: Record<string, unknown>): string | undefined {
  if (part.type === "image_url") {
    const imageUrlObj = part.image_url as { url?: unknown } | string | undefined;
    if (typeof imageUrlObj === "string") {
      return normalizeImageDataUrl(imageUrlObj, part.mimeType ?? part.mediaType);
    }
    if (typeof imageUrlObj === "object" && imageUrlObj !== null && typeof imageUrlObj.url === "string") {
      return normalizeImageDataUrl(imageUrlObj.url, part.mimeType ?? part.mediaType);
    }
  }
  if (part.type === "image") {
    const payload = part.data ?? part.image ?? part.base64 ?? part.url;
    return normalizeImageDataUrl(payload, part.mimeType ?? part.mediaType);
  }
  return undefined;
}

function serializeArbitraryResultText(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

interface ExtractedToolCallResultItem {
  toolCallId: string;
  toolName?: string;
  text: string;
  imageUrls: string[];
}

function extractFromNestedToolContentParts(
  parts: readonly unknown[],
): { texts: string[]; imageUrls: string[] } {
  const texts: string[] = [];
  const imageUrls: string[] = [];
  for (const raw of parts) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (isProprietaryThinkingPart(item)) continue;
    if (item.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
      continue;
    }
    const imgUrl = extractImageUrlFromPart(item);
    if (imgUrl !== undefined) {
      imageUrls.push(imgUrl);
    }
  }
  return { texts, imageUrls };
}

function extractToolCallResultsFromPromptMessage(
  message: PromptMessage,
  fallbackIndex: number,
): ExtractedToolCallResultItem[] {
  const msgRecord = message as Record<string, unknown>;
  const msgToolCallId =
    typeof msgRecord.toolCallId === "string"
      ? msgRecord.toolCallId
      : typeof msgRecord.tool_call_id === "string"
        ? msgRecord.tool_call_id
        : typeof message.id === "string"
          ? message.id
          : "";

  if (typeof message.content === "string") {
    return [
      {
        toolCallId: msgToolCallId || `tool_call_${fallbackIndex}`,
        toolName: typeof msgRecord.toolName === "string" ? msgRecord.toolName : undefined,
        text: message.content,
        imageUrls: [],
      },
    ];
  }

  if (!Array.isArray(message.content)) {
    return [
      {
        toolCallId: msgToolCallId || `tool_call_${fallbackIndex}`,
        text: serializeArbitraryResultText(message.content),
        imageUrls: [],
      },
    ];
  }

  const toolResultParts = message.content.filter(
    (part): part is PromptContentPart =>
      typeof part === "object" && part !== null && part.type === "tool-result",
  );

  if (toolResultParts.length > 0) {
    return toolResultParts.map((part, idx) => {
      const partRecord = part as Record<string, unknown>;
      const toolCallId =
        typeof part.toolCallId === "string" && part.toolCallId.length > 0
          ? part.toolCallId
          : typeof partRecord.tool_call_id === "string" && partRecord.tool_call_id.length > 0
            ? partRecord.tool_call_id
            : msgToolCallId || `tool_call_${fallbackIndex}_${idx}`;

      const imageUrls: string[] = [];
      const fallbackTexts: string[] = [];

      if (Array.isArray(part.experimental_content)) {
        const extracted = extractFromNestedToolContentParts(part.experimental_content);
        imageUrls.push(...extracted.imageUrls);
        fallbackTexts.push(...extracted.texts);
      }

      if (Array.isArray(partRecord.content)) {
        const extracted = extractFromNestedToolContentParts(partRecord.content);
        imageUrls.push(...extracted.imageUrls);
        fallbackTexts.push(...extracted.texts);
      }

      let primaryText = "";
      if (part.result !== undefined && part.result !== null) {
        if (
          typeof part.result === "object" &&
          !Array.isArray(part.result) &&
          Array.isArray((part.result as Record<string, unknown>).content)
        ) {
          const resultObj = part.result as Record<string, unknown>;
          const extracted = extractFromNestedToolContentParts(resultObj.content as unknown[]);
          imageUrls.push(...extracted.imageUrls);
          const rest = { ...resultObj };
          delete rest.content;
          if (extracted.texts.length > 0) {
            primaryText = extracted.texts.join("\n");
          } else if (Object.keys(rest).length > 0) {
            primaryText = serializeArbitraryResultText(rest);
          }
        } else if (
          typeof part.result === "object" &&
          !Array.isArray(part.result) &&
          ((part.result as Record<string, unknown>).type === "image" ||
            (part.result as Record<string, unknown>).type === "image_url")
        ) {
          const img = extractImageUrlFromPart(part.result as Record<string, unknown>);
          if (img !== undefined) {
            imageUrls.push(img);
          }
        } else {
          primaryText = serializeArbitraryResultText(part.result);
        }
      }

      if (primaryText.length === 0 && fallbackTexts.length > 0) {
        primaryText = fallbackTexts.join("\n");
      }

      return {
        toolCallId,
        toolName: typeof part.toolName === "string" ? part.toolName : undefined,
        text: primaryText,
        imageUrls,
      };
    });
  }

  // Direct content array on a `role: "tool"` message (e.g. [{ type: "text", ... }, { type: "image", ... }])
  const extracted = extractFromNestedToolContentParts(message.content);
  return [
    {
      toolCallId: msgToolCallId || `tool_call_${fallbackIndex}`,
      toolName: typeof msgRecord.toolName === "string" ? msgRecord.toolName : undefined,
      text: extracted.texts.join("\n"),
      imageUrls: extracted.imageUrls,
    },
  ];
}

type GroupedPromptTurnSegment =
  | { kind: "single"; message: PromptMessage }
  | {
      kind: "tool-batch";
      items: ExtractedToolCallResultItem[];
      hasImages: boolean;
      visualStepIndex?: number;
    };

/**
 * Converts `e4c9fc7` `PromptMessage[]` (already rendered through `requestMessages`)
 * into OpenAI `/v1/chat/completions` wire messages:
 * 1. Strips proprietary signed/redacted thinking/reasoning blocks.
 * 2. Closes every parallel `role: "tool"` batch BEFORE appending a synthetic
 *    multimodal `role: "user"` (`image_url`) message so no `user` message ever
 *    interleaves between sibling `tool_call_id` responses.
 * 3. Applies a sliding window retaining only the latest `maxVisualSteps` (default 4)
 *    visual steps, replacing older historical screenshots with lightweight text placeholders.
 */
export function convertPromptMessagesToOpenAI(
  messages: readonly PromptMessage[],
  maxVisualStepsInput?: number,
): OpenAIChatRequestMessage[] {
  const maxVisualSteps = Math.max(
    0,
    Math.floor(maxVisualStepsInput ?? DEFAULT_MAX_VISUAL_STEPS),
  );

  const segments: GroupedPromptTurnSegment[] = [];
  let visualStepCounter = 0;

  for (let i = 0; i < messages.length; ) {
    const msg = messages[i]!;
    if (msg.role === "tool") {
      const batchItems: ExtractedToolCallResultItem[] = [];
      while (i < messages.length && messages[i]!.role === "tool") {
        batchItems.push(...extractToolCallResultsFromPromptMessage(messages[i]!, i));
        i++;
      }
      const hasImages = batchItems.some((item) => item.imageUrls.length > 0);
      const seg: GroupedPromptTurnSegment = {
        kind: "tool-batch",
        items: batchItems,
        hasImages,
      };
      if (hasImages) {
        seg.visualStepIndex = visualStepCounter++;
      }
      segments.push(seg);
    } else {
      segments.push({ kind: "single", message: msg });
      i++;
    }
  }

  const retainVisualFromIndex = Math.max(0, visualStepCounter - maxVisualSteps);
  const out: OpenAIChatRequestMessage[] = [];

  for (const seg of segments) {
    if (seg.kind === "tool-batch") {
      const keepVisualImages =
        seg.hasImages &&
        seg.visualStepIndex !== undefined &&
        seg.visualStepIndex >= retainVisualFromIndex;

      const batchDeferredImages: Array<{ toolCallId: string; toolName?: string; url: string }> = [];

      // 1. Emit ALL `role: "tool"` text result messages for this parallel batch FIRST.
      for (const item of seg.items) {
        let contentText = item.text;
        if (item.imageUrls.length > 0) {
          if (keepVisualImages) {
            for (const url of item.imageUrls) {
              batchDeferredImages.push({
                toolCallId: item.toolCallId,
                toolName: item.toolName,
                url,
              });
            }
            if (contentText.length === 0) {
              contentText = `[Screenshot captured for tool_call_id=${item.toolCallId}; attached in following visual message]`;
            }
          } else {
            const placeholder = `[Historical screenshot omitted for tool_call_id=${item.toolCallId}: sliding window retains latest ${maxVisualSteps} visual step(s)]`;
            contentText =
              contentText.length > 0 ? `${contentText}\n${placeholder}` : placeholder;
          }
        }
        out.push({
          role: "tool",
          tool_call_id: item.toolCallId,
          content: contentText,
        });
      }

      // 2. ONLY AFTER every `role: "tool"` response in the batch is emitted, append synthetic `role: "user"` with `image_url` parts.
      if (batchDeferredImages.length > 0) {
        const refIds = [...new Set(batchDeferredImages.map((img) => img.toolCallId))].join(", ");
        const userParts: OpenAIChatUserContentPart[] = [
          {
            type: "text",
            text: `[Attached screenshot(s) from completed tool call(s): ${refIds}]`,
          },
          ...batchDeferredImages.map(
            (img): OpenAIChatImageUrlContentPart => ({
              type: "image_url",
              image_url: { url: img.url },
            }),
          ),
        ];
        out.push({
          role: "user",
          content: userParts,
        });
      }
      continue;
    }

    const msg = seg.message;

    if (msg.role === "system") {
      if (typeof msg.content === "string") {
        out.push({ role: "system", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((p) => !isProprietaryThinkingPart(p) && p.type === "text" && typeof p.text === "string")
          .map((p) => p.text!)
          .join("\n");
        out.push({ role: "system", content: text });
      }
      continue;
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const userParts: OpenAIChatUserContentPart[] = [];
        let hasImagePart = false;
        for (const part of msg.content) {
          if (typeof part !== "object" || part === null) continue;
          if (isProprietaryThinkingPart(part)) continue;
          if (part.type === "text" && typeof part.text === "string") {
            userParts.push({ type: "text", text: part.text });
            continue;
          }
          if (part.type === "file") {
            const name = typeof part.name === "string" ? part.name : "unnamed";
            userParts.push({ type: "text", text: `[File: ${name}]` });
            continue;
          }
          const imgUrl = extractImageUrlFromPart(part as Record<string, unknown>);
          if (imgUrl !== undefined) {
            hasImagePart = true;
            userParts.push({
              type: "image_url",
              image_url: { url: imgUrl },
            });
          }
        }
        if (!hasImagePart) {
          out.push({
            role: "user",
            content: userParts
              .filter((p): p is OpenAIChatTextContentPart => p.type === "text")
              .map((p) => p.text)
              .join(""),
          });
        } else {
          out.push({
            role: "user",
            content: userParts,
          });
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        out.push({
          role: "assistant",
          content: msg.content,
        });
        continue;
      }
      if (Array.isArray(msg.content)) {
        const textChunks: string[] = [];
        const toolCalls: OpenAIChatToolCallWire[] = [];
        let strippedThinkingCount = 0;

        for (const part of msg.content) {
          if (typeof part !== "object" || part === null) continue;
          if (isProprietaryThinkingPart(part)) {
            strippedThinkingCount++;
            continue;
          }
          if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
            textChunks.push(part.text);
            continue;
          }
          if (part.type === "tool-call" && typeof part.toolName === "string") {
            const tcId =
              typeof part.toolCallId === "string" && part.toolCallId.length > 0
                ? part.toolCallId
                : `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
            const argsStr =
              typeof part.args === "string"
                ? part.args
                : JSON.stringify(part.args ?? {});
            toolCalls.push({
              id: tcId,
              type: "function",
              function: {
                name: part.toolName,
                arguments: argsStr,
              },
            });
          }
        }

        // If an assistant message consisted solely of stripped thinking/redacted blocks, omit empty shell.
        if (textChunks.length === 0 && toolCalls.length === 0 && strippedThinkingCount > 0) {
          continue;
        }

        const joinedText = textChunks.join("");
        if (toolCalls.length > 0) {
          out.push({
            role: "assistant",
            content: joinedText.length > 0 ? joinedText : null,
            tool_calls: toolCalls,
          });
        } else {
          out.push({
            role: "assistant",
            content: joinedText,
          });
        }
      }
    }
  }

  return out;
}

function normalizeJsonSchemaParameters(rawSchema: unknown): Record<string, unknown> {
  if (typeof rawSchema === "object" && rawSchema !== null && !Array.isArray(rawSchema)) {
    const record = rawSchema as Record<string, unknown>;
    if (typeof record.type === "string") {
      return record;
    }
    return {
      type: "object",
      properties: {},
      ...record,
    };
  }
  return {
    type: "object",
    properties: {},
  };
}

export function convertToolsToOpenAI(
  tools: readonly SandToolSchema[] | undefined,
): OpenAIChatFunctionToolWire[] {
  if (!tools || tools.length === 0) {
    return [];
  }
  const result: OpenAIChatFunctionToolWire[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || tool.name.length === 0) {
      continue;
    }
    if ("type" in tool && tool.type === "provider-defined" && !tool.parameters && !tool.inputSchema) {
      continue;
    }
    result.push({
      type: "function",
      function: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters: normalizeJsonSchemaParameters(tool.parameters ?? tool.inputSchema),
      },
    });
  }
  return result;
}

function isCompleteJsonObjectText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function parseToolCallArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return {};
  }
}

function classifyHttpError(status: number, bodyText: string): Error {
  let detail = bodyText.trim();
  let errorCode = "";
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: unknown; code?: unknown; type?: unknown };
      message?: unknown;
    };
    if (typeof parsed?.error?.message === "string" && parsed.error.message.length > 0) {
      detail = parsed.error.message;
    } else if (typeof parsed?.message === "string" && parsed.message.length > 0) {
      detail = parsed.message;
    }
    if (typeof parsed?.error?.code === "string") {
      errorCode = parsed.error.code;
    }
  } catch {
    // Non-JSON error body
  }

  if (!detail) {
    detail = `HTTP status ${status}`;
  }

  const lower = `${errorCode} ${detail}`.toLowerCase();
  if (
    status === 400 &&
    (lower.includes("context_length_exceeded") ||
      lower.includes("maximum context length") ||
      lower.includes("prompt is too long") ||
      lower.includes("input token limit"))
  ) {
    return new InputTokenLimitError(`OpenAI chat/completions HTTP ${status}: ${detail}`);
  }

  return new OpenAIChatHttpError(status, detail, bodyText);
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason.length > 0 ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

interface StreamingToolSlot {
  index: number;
  toolCallId: string;
  toolName: string;
  rawArgs: string;
  bufferedDeltas: string[];
  startedEmitted: boolean;
  completedEmitted: boolean;
  parsedArgs?: Record<string, unknown>;
}

interface OpenAISseChunkPayload {
  id?: string;
  model?: string;
  created?: number;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  } | null;
  error?: {
    message?: string;
    code?: string;
  };
}

export class OpenAIChatPromptExecutor extends BasePromptExecutor {
  private readonly cfg: OpenAIChatExecutorConfig;

  constructor(builder: ProtoPromptBuilderType, cfg: OpenAIChatExecutorConfig) {
    super(builder);
    this.cfg = cfg;
  }

  override stream(
    ctx: SandContext,
    invocationId?: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ): SandPromptStreamReturn {
    const resolvedInvocationId = invocationId ?? crypto.randomUUID();
    const renderedMessages = this.requestMessages({ nativeStepScopedSystemMessages: false });
    const openaiMessages = convertPromptMessagesToOpenAI(
      renderedMessages,
      this.cfg.maxVisualSteps,
    );
    const openaiTools = convertToolsToOpenAI(tools);
    applyPromptOverridesToOpenAIRequest(
      openaiMessages,
      openaiTools,
      this.cfg.promptOverridesFile,
    );

    let resolveResponse!: (value: SandPromptStreamResponse) => void;
    let rejectResponse!: (reason?: unknown) => void;
    const responsePromise = new Promise<SandPromptStreamResponse>((res, rej) => {
      resolveResponse = res;
      rejectResponse = rej;
    });
    preventUnhandledRejection(responsePromise);

    let resolveUsage!: (value: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    }) => void;
    let rejectUsage!: (reason?: unknown) => void;
    const usagePromise = new Promise<{
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    }>((res, rej) => {
      resolveUsage = res;
      rejectUsage = rej;
    });
    preventUnhandledRejection(usagePromise);

    let resolveExtendedUsage!: (value: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      reasoningTokens?: number;
      maxTokens?: number;
    }) => void;
    let rejectExtendedUsage!: (reason?: unknown) => void;
    const extendedUsagePromise = new Promise<{
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      reasoningTokens?: number;
      maxTokens?: number;
    }>((res, rej) => {
      resolveExtendedUsage = res;
      rejectExtendedUsage = rej;
    });
    preventUnhandledRejection(extendedUsagePromise);

    let resolveProviderMetadata!: (value: Record<string, unknown> | undefined) => void;
    let rejectProviderMetadata!: (reason?: unknown) => void;
    const providerMetadataPromise = new Promise<Record<string, unknown> | undefined>((res, rej) => {
      resolveProviderMetadata = res;
      rejectProviderMetadata = rej;
    });
    preventUnhandledRejection(providerMetadataPromise);

    const invocationIdPromise = Promise.resolve(resolvedInvocationId);

    const cfg = this.cfg;
    const fetchFn = cfg.fetchImpl ?? globalThis.fetch;
    const endpoint = `${cfg.openaiBaseUrl.replace(/\/+$/, "")}/chat/completions`;

    // Bridge `ctx?.signal` into a native `AbortController` for guaranteed sub-millisecond abort cancellation.
    const abortController = new AbortController();
    const upstreamSignal = ctx?.signal;
    let cleanupAbortListener: (() => void) | undefined;
    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        abortController.abort(upstreamSignal.reason);
      } else {
        const onUpstreamAbort = () => abortController.abort(upstreamSignal.reason);
        upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
        cleanupAbortListener = () => upstreamSignal.removeEventListener("abort", onUpstreamAbort);
      }
    }

    const requestBody: Record<string, unknown> = {
      model: cfg.openaiModel,
      messages: openaiMessages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (openaiTools.length > 0) {
      requestBody.tools = openaiTools;
    }
    if (typeof options?.maxTokens === "number" && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
      requestBody.max_tokens = Math.floor(options.maxTokens);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(cfg.extraHeaders ?? {}),
    };
    if (cfg.openaiApiKey.length > 0) {
      headers.Authorization = `Bearer ${cfg.openaiApiKey}`;
    }

    // Shared push queue so `fullStream` and `response`/`usage` work whether `fullStream` is iterated first or `response` is awaited directly.
    type QueueItem =
      | { kind: "chunk"; chunk: PromptStreamChunk }
      | { kind: "done" }
      | { kind: "error"; error: Error };

    const queue: QueueItem[] = [];
    let wakeWaiter: (() => void) | undefined;
    let pumpStarted = false;

    const pushItem = (item: QueueItem) => {
      queue.push(item);
      if (wakeWaiter) {
        const w = wakeWaiter;
        wakeWaiter = undefined;
        w();
      }
    };

    const startPump = () => {
      if (pumpStarted) return;
      pumpStarted = true;

      void (async () => {
        let responseId = `chatcmpl-${crypto.randomUUID()}`;
        let notifiedRequestId = false;
        let resolvedModelId = cfg.openaiModel;
        let responseTimestamp = new Date();
        let finishReason = "stop";

        let reasoningText = "";
        let assistantText = "";

        let promptTokens = 0;
        let completionTokens = 0;
        let totalTokens = 0;
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        let reasoningTokens: number | undefined;

        const toolSlots = new Map<number, StreamingToolSlot>();
        let activeToolSlotIndex: number | null = null;

        const noteRequestId = (candidateId: string | null | undefined) => {
          if (!candidateId || candidateId.length === 0) return;
          responseId = candidateId;
          if (!notifiedRequestId) {
            notifiedRequestId = true;
            cfg.onRequestId?.(candidateId);
          }
        };

        const flushSlotToCompletion = (slot: StreamingToolSlot) => {
          if (slot.completedEmitted) return;
          if (!slot.toolCallId) {
            slot.toolCallId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
          }
          if (!slot.startedEmitted) {
            slot.startedEmitted = true;
            pushItem({
              kind: "chunk",
              chunk: {
                type: "tool-call-streaming-start",
                toolCallId: slot.toolCallId,
                toolName: slot.toolName,
              },
            });
          }
          while (slot.bufferedDeltas.length > 0) {
            const deltaText = slot.bufferedDeltas.shift()!;
            pushItem({
              kind: "chunk",
              chunk: {
                type: "tool-call-delta",
                toolCallId: slot.toolCallId,
                toolName: slot.toolName,
                argsTextDelta: deltaText,
              },
            });
          }
          const parsedArgs = parseToolCallArguments(slot.rawArgs);
          slot.parsedArgs = parsedArgs;
          slot.completedEmitted = true;
          pushItem({
            kind: "chunk",
            chunk: {
              type: "tool-call",
              toolCallId: slot.toolCallId,
              toolName: slot.toolName,
              args: parsedArgs,
            },
          });
        };

        const processParsedSsePayload = (parsed: OpenAISseChunkPayload) => {
          if (parsed.error && typeof parsed.error.message === "string") {
            throw new Error(parsed.error.message);
          }
          if (typeof parsed.id === "string" && parsed.id.length > 0) {
            noteRequestId(parsed.id);
          }
          if (typeof parsed.model === "string" && parsed.model.length > 0) {
            resolvedModelId = parsed.model;
          }
          if (typeof parsed.created === "number" && Number.isFinite(parsed.created)) {
            responseTimestamp = new Date(parsed.created * 1000);
          }
          if (parsed.usage && typeof parsed.usage === "object") {
            promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
            completionTokens = parsed.usage.completion_tokens ?? completionTokens;
            totalTokens =
              parsed.usage.total_tokens ?? promptTokens + completionTokens;
            cacheReadTokens =
              parsed.usage.prompt_tokens_details?.cached_tokens ??
              parsed.usage.cache_read_input_tokens ??
              cacheReadTokens;
            cacheWriteTokens =
              parsed.usage.cache_creation_input_tokens ?? cacheWriteTokens;
            if (typeof parsed.usage.completion_tokens_details?.reasoning_tokens === "number") {
              reasoningTokens = parsed.usage.completion_tokens_details.reasoning_tokens;
            }
          }

          const choice = parsed.choices?.[0];
          if (!choice) {
            return;
          }

          if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
            finishReason = choice.finish_reason;
          }

          const delta = choice.delta;
          if (!delta) {
            return;
          }

          const reasoningDelta =
            typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
              ? delta.reasoning_content
              : typeof delta.reasoning === "string" && delta.reasoning.length > 0
                ? delta.reasoning
                : "";
          if (reasoningDelta.length > 0) {
            reasoningText += reasoningDelta;
            pushItem({
              kind: "chunk",
              chunk: {
                type: "reasoning",
                textDelta: reasoningDelta,
              },
            });
          }

          if (typeof delta.content === "string" && delta.content.length > 0) {
            assistantText += delta.content;
            pushItem({
              kind: "chunk",
              chunk: {
                type: "text-delta",
                textDelta: delta.content,
              },
            });
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tcDelta of delta.tool_calls) {
              const slotIdx = typeof tcDelta.index === "number" ? tcDelta.index : 0;
              let slot = toolSlots.get(slotIdx);
              if (!slot) {
                slot = {
                  index: slotIdx,
                  toolCallId: "",
                  toolName: "",
                  rawArgs: "",
                  bufferedDeltas: [],
                  startedEmitted: false,
                  completedEmitted: false,
                };
                toolSlots.set(slotIdx, slot);
              }

              if (typeof tcDelta.id === "string" && tcDelta.id.length > 0 && !slot.toolCallId) {
                slot.toolCallId = tcDelta.id;
              }
              if (
                typeof tcDelta.function?.name === "string" &&
                tcDelta.function.name.length > 0 &&
                !slot.toolName
              ) {
                slot.toolName = tcDelta.function.name;
              }
              if (
                typeof tcDelta.function?.arguments === "string" &&
                tcDelta.function.arguments.length > 0
              ) {
                slot.rawArgs += tcDelta.function.arguments;
                slot.bufferedDeltas.push(tcDelta.function.arguments);
              }

              // Do not interleave two incomplete tool call streams (e4c9fc7's `tool-stream-executor` closes the active stream when `toolCallId` changes).
              if (activeToolSlotIndex !== null && activeToolSlotIndex !== slotIdx) {
                const activeSlot = toolSlots.get(activeToolSlotIndex);
                if (
                  activeSlot &&
                  activeSlot.toolCallId.length > 0 &&
                  activeSlot.toolName.length > 0 &&
                  isCompleteJsonObjectText(activeSlot.rawArgs)
                ) {
                  flushSlotToCompletion(activeSlot);
                  activeToolSlotIndex = null;
                }
              }

              if (
                activeToolSlotIndex === null &&
                !slot.completedEmitted &&
                slot.toolCallId.length > 0 &&
                slot.toolName.length > 0
              ) {
                activeToolSlotIndex = slotIdx;
              }

              if (activeToolSlotIndex === slotIdx && !slot.completedEmitted) {
                if (!slot.startedEmitted && slot.toolCallId.length > 0 && slot.toolName.length > 0) {
                  slot.startedEmitted = true;
                  pushItem({
                    kind: "chunk",
                    chunk: {
                      type: "tool-call-streaming-start",
                      toolCallId: slot.toolCallId,
                      toolName: slot.toolName,
                    },
                  });
                }
                if (slot.startedEmitted) {
                  while (slot.bufferedDeltas.length > 0) {
                    const deltaText = slot.bufferedDeltas.shift()!;
                    pushItem({
                      kind: "chunk",
                      chunk: {
                        type: "tool-call-delta",
                        toolCallId: slot.toolCallId,
                        toolName: slot.toolName,
                        argsTextDelta: deltaText,
                      },
                    });
                  }
                }
              }
            }
          }
        };

        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let cancelReaderOnAbort: (() => void) | undefined;

        try {
          if (abortController.signal.aborted) {
            throw createAbortError(abortController.signal);
          }

          const res = await fetchFn(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(requestBody),
            signal: abortController.signal,
          });

          const headerRequestId =
            res.headers.get("x-request-id") ?? res.headers.get("openai-processing-ms")
              ? res.headers.get("x-request-id")
              : null;
          if (headerRequestId) {
            noteRequestId(headerRequestId);
          }

          if (!res.ok) {
            const errBody = await res.text();
            throw classifyHttpError(res.status, errBody);
          }

          if (!res.body) {
            throw new Error("OpenAI chat/completions response returned empty body stream");
          }

          reader = res.body.getReader();
          cancelReaderOnAbort = () => {
            void reader?.cancel(abortController.signal.reason).catch(() => {});
          };
          abortController.signal.addEventListener("abort", cancelReaderOnAbort, { once: true });

          const decoder = new TextDecoder("utf-8");
          let lineBuffer = "";
          let multiLineDataParts: string[] = [];
          let sawDone = false;

          const handleSingleLine = (rawLine: string): boolean => {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (line.length === 0) {
              if (multiLineDataParts.length > 0) {
                const joined = multiLineDataParts.join("\n");
                multiLineDataParts = [];
                if (joined === "[DONE]") {
                  return true;
                }
                processParsedSsePayload(JSON.parse(joined) as OpenAISseChunkPayload);
              }
              return false;
            }
            if (line.startsWith(":")) {
              return false;
            }
            if (!line.startsWith("data:")) {
              return false;
            }
            const payload = line.slice(5).trimStart();
            if (payload.length === 0) {
              return false;
            }
            if (payload === "[DONE]") {
              multiLineDataParts = [];
              return true;
            }
            if (multiLineDataParts.length === 0) {
              let parsedSingle: OpenAISseChunkPayload;
              try {
                parsedSingle = JSON.parse(payload) as OpenAISseChunkPayload;
              } catch {
                multiLineDataParts.push(payload);
                return false;
              }
              processParsedSsePayload(parsedSingle);
              return false;
            }
            multiLineDataParts.push(payload);
            let parsedMulti: OpenAISseChunkPayload;
            try {
              const joined = multiLineDataParts.join("\n");
              parsedMulti = JSON.parse(joined) as OpenAISseChunkPayload;
            } catch {
              // Wait for remaining data lines before blank line
              return false;
            }
            multiLineDataParts = [];
            processParsedSsePayload(parsedMulti);
            return false;
          };

          while (!sawDone) {
            if (abortController.signal.aborted) {
              throw createAbortError(abortController.signal);
            }
            const { done, value } = await reader.read();
            if (abortController.signal.aborted) {
              throw createAbortError(abortController.signal);
            }
            if (done) {
              lineBuffer += decoder.decode();
              if (lineBuffer.length > 0) {
                for (const trailingLine of lineBuffer.split("\n")) {
                  if (handleSingleLine(trailingLine)) {
                    sawDone = true;
                    break;
                  }
                }
                lineBuffer = "";
              }
              if (!sawDone && multiLineDataParts.length > 0) {
                handleSingleLine("");
              }
              break;
            }

            lineBuffer += decoder.decode(value, { stream: true });
            let newlineIdx = lineBuffer.indexOf("\n");
            while (newlineIdx !== -1) {
              const completeLine = lineBuffer.slice(0, newlineIdx);
              lineBuffer = lineBuffer.slice(newlineIdx + 1);
              if (handleSingleLine(completeLine)) {
                sawDone = true;
                break;
              }
              newlineIdx = lineBuffer.indexOf("\n");
            }
          }

          if (sawDone && reader) {
            void reader.cancel().catch(() => {});
          }

          // Flush all pending parallel tool calls in deterministic index order before emitting `finish`.
          const orderedSlots = [...toolSlots.values()].sort((a, b) => a.index - b.index);
          for (const slot of orderedSlots) {
            flushSlotToCompletion(slot);
          }

          const finalUsage = {
            promptTokens,
            completionTokens,
            totalTokens: totalTokens || promptTokens + completionTokens,
          };
          const finalExtendedUsage = {
            inputTokens: promptTokens,
            outputTokens: completionTokens,
            cacheReadTokens,
            cacheWriteTokens,
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            maxTokens: options?.maxTokens ?? 0,
          };

          const assistantContent: PromptContentPart[] = [];
          if (reasoningText.length > 0) {
            assistantContent.push({
              type: "reasoning",
              text: reasoningText,
            });
          }
          if (assistantText.length > 0) {
            assistantContent.push({
              type: "text",
              text: assistantText,
            });
          }
          for (const slot of orderedSlots) {
            assistantContent.push({
              type: "tool-call",
              toolCallId: slot.toolCallId,
              toolName: slot.toolName,
              args: slot.parsedArgs ?? parseToolCallArguments(slot.rawArgs),
            });
          }

          const assistantMessage: PromptMessage = {
            id: responseId,
            role: "assistant",
            content: assistantContent.length > 0 ? assistantContent : "",
          };

          const finalResponse: SandPromptStreamResponse = {
            id: responseId,
            timestamp: responseTimestamp,
            modelId: resolvedModelId,
            messages: [assistantMessage],
          };

          pushItem({
            kind: "chunk",
            chunk: {
              type: "finish",
              finishReason,
              usage: finalUsage,
              response: {
                id: responseId,
                timestamp: responseTimestamp,
                modelId: resolvedModelId,
              },
            },
          });

          resolveUsage(finalUsage);
          resolveExtendedUsage(finalExtendedUsage);
          resolveProviderMetadata(undefined);
          resolveResponse(finalResponse);
          pushItem({ kind: "done" });
        } catch (err) {
          const streamError =
            abortController.signal.aborted && !(err instanceof OpenAIChatHttpError)
              ? createAbortError(abortController.signal)
              : err instanceof Error
                ? err
                : new Error(String(err));

          rejectUsage(streamError);
          rejectExtendedUsage(streamError);
          rejectProviderMetadata(streamError);
          rejectResponse(streamError);
          pushItem({
            kind: "chunk",
            chunk: {
              type: "error",
              error: streamError,
            },
          });
          pushItem({ kind: "error", error: streamError });
        } finally {
          if (cancelReaderOnAbort) {
            abortController.signal.removeEventListener("abort", cancelReaderOnAbort);
          }
          cleanupAbortListener?.();
        }
      })();
    };

    // Start streaming immediately (matching `ProtoPromptExecutor.stream` eager RPC launch).
    startPump();

    const fullStream: AsyncIterable<PromptStreamChunk> = {
      async *[Symbol.asyncIterator]() {
        let cursor = 0;
        while (true) {
          while (cursor < queue.length) {
            const item = queue[cursor++]!;
            if (item.kind === "chunk") {
              yield item.chunk;
            } else if (item.kind === "done") {
              return;
            } else {
              throw item.error;
            }
          }
          await new Promise<void>((resolve) => {
            wakeWaiter = resolve;
          });
        }
      },
    };

    return guardStreamReturnPromises({
      fullStream,
      response: responsePromise,
      usage: usagePromise,
      extendedUsage: extendedUsagePromise,
      providerMetadata: providerMetadataPromise,
      invocationId: invocationIdPromise,
    });
  }
}

export function buildWrappedOpenAIExecutor(
  state: PromptMessage[] | undefined,
  cfg: OpenAIChatExecutorConfig,
): BasePromptExecutorType {
  const raw = new OpenAIChatPromptExecutor(new ProtoPromptBuilder(state), cfg);
  const resized = imageResizingWithContentHashMiddleware(raw);
  // `ImageResizingPromptExecutor.stream` creates outer async IIFE promises around `response`, `usage`,
  // `extendedUsage`, and `providerMetadata`; attach noop `.catch()` handlers so `fullStream`-only consumers
  // never trigger unhandled rejections on abort/HTTP error while preserving full rejection semantics on `await`.
  const origResizedStream = resized.stream.bind(resized);
  resized.stream = (
    ctx: SandContext,
    invocationId: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ) => guardStreamReturnPromises(origResizedStream(ctx, invocationId, tools, options));

  return new TrailingEmptyAssistantRemovalMiddleware(
    new ContinuationInjectorMiddleware(resized),
  );
}
