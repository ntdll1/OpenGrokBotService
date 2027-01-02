import crypto from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { OGBS_VERSION } from "../config.ts";
import type {
  ExecutorResourceAccessor,
  SandContext,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const {
  createContext,
  computerUseExecutorResource,
  grepExecutorResource,
  lsExecutorResource,
  readExecutorResource,
  shellExecutorResource,
  writeExecutorResource,
} = portedCore;

/** Host ports reserved by ForeverBox workers, VNC proxies, and OpenClaw gateways. */
export const RESERVED_LOOPBACK_PORTS: ReadonlySet<number> = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

export type AcpCliKind = "claude" | "codex" | "agy" | "cursor";

/**
 * Callback-decoupled Steer Drain request payload posted by `bin/ogbs-steer-hook.mjs` (`M4-T1`)
 * and consumed by `AcpSteerCoordinator` (`M4-T1` / `M4-T3`).
 */
export interface SteerDrainRequest {
  ogbsSessionId: string;
  token?: string;
  cli: "claude" | "codex" | "agy" | "cursor";
  event: string;
  toolName?: string;
  rawToolName?: string;
  invocationNum?: number;
}

export type SteerDrainHandler = (
  req: SteerDrainRequest,
  authHeaderToken?: string,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface McpTextContentBlock {
  type: "text";
  text: string;
}

export interface McpImageContentBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export interface McpResourceContentBlock {
  type: "resource";
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
}

export type McpContentBlock =
  | McpTextContentBlock
  | McpImageContentBlock
  | McpResourceContentBlock;

export interface McpCallToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface McpToolSchemaWire {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface SandToolInteractionHandlerLike {
  executeToolCall<T = unknown>(
    ctx: SandContext,
    toolCallProto: unknown,
    toolCallId: string,
    executeFn: (innerCtx: SandContext) => Promise<T> | T,
  ): Promise<T>;
  [key: string]: unknown;
}

export interface BridgeToolExecutionContext {
  readonly ogbsSessionId: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly signal: AbortSignal;
  readonly sandContext: SandContext;
}

/**
 * Accepts either:
 * 1. An unmodified `e4c9fc7-core.cjs` `SandToolDefinition` (`parameters` as Zod / AI-SDK `jsonSchema` / plain object,
 *    `execute(ctx, interactionHandler, args, meta)`), OR
 * 2. A standard 1/2-arg tool definition (`{ name, description, parameters | inputSchema, execute(args, bridgeCtx) }`).
 */
export interface BridgeRegistrableTool {
  name: string;
  description?: string;
  parameters?: unknown;
  inputSchema?: Record<string, unknown>;
  execute: (...args: any[]) => unknown | Promise<unknown>;
}

export interface McpToolCallStartEvent {
  ogbsSessionId: string;
  agentId?: string;
  sessionId?: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface McpToolCallFinishEvent extends McpToolCallStartEvent {
  result: McpCallToolResult;
  isError: boolean;
  durationMs: number;
}

export interface RegisterMcpSessionOptions {
  ogbsSessionId: string;
  agentId?: string;
  sessionId?: string;
  sessionToken?: string;
  hookToken?: string;
  tools?: readonly BridgeRegistrableTool[];
  sandContext?: SandContext;
  interactionHandler?: SandToolInteractionHandlerLike;
  executionMode?: "auto" | "sand-4arg" | "simple-2arg";
  onToolCallStart?: (event: McpToolCallStartEvent) => void;
  onToolCallFinish?: (event: McpToolCallFinishEvent) => void;
}

export interface SessionMcpEndpoints {
  ogbsSessionId: string;
  sessionToken: string;
  hookToken?: string;
  streamableHttpUrl: string;
  internalStreamableHttpUrl: string;
  sseUrl: string;
  messagesUrl: string;
  authHeaders: Record<string, string>;
}

export interface InternalMcpToolBridgeOptions {
  listenHost?: string;
  listenPort?: number;
  serverName?: string;
  serverVersion?: string;
  maxRequestBodyBytes?: number;
  steerDrainHandler?: SteerDrainHandler;
}

interface JsonRpcRequestMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface ActiveSseConnection {
  readonly connectionId: string;
  readonly ogbsSessionId: string;
  readonly res: http.ServerResponse;
  readonly keepAliveTimer: NodeJS.Timeout;
}

interface RegisteredBridgeSession {
  readonly ogbsSessionId: string;
  agentId?: string;
  sessionId?: string;
  readonly sessionToken: string;
  hookToken?: string;
  mcpSessionId: string;
  toolsByName: Map<string, BridgeRegistrableTool>;
  toolOrder: string[];
  sandContext?: SandContext;
  interactionHandler?: SandToolInteractionHandlerLike;
  executionMode: "auto" | "sand-4arg" | "simple-2arg";
  onToolCallStart?: (event: McpToolCallStartEvent) => void;
  onToolCallFinish?: (event: McpToolCallFinishEvent) => void;
  readonly sseConnections: Map<string, ActiveSseConnection>;
  readonly streamableEventStreams: Set<http.ServerResponse>;
}

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set<string>([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/**
 * Constant-time token comparison using SHA-256 digests + length equality so neither token content
 * nor token length leaks via timing side channels.
 */
export function timingSafeTokenEquals(
  candidate: string | undefined,
  expected: string | undefined,
): boolean {
  if (
    typeof candidate !== "string" ||
    typeof expected !== "string" ||
    candidate.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }
  const digestA = crypto.createHash("sha256").update(candidate, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(expected, "utf8").digest();
  const equalDigests = crypto.timingSafeEqual(digestA, digestB);
  return equalDigests && candidate.length === expected.length;
}

function parseBearerToken(authHeader: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const token = match[1]!.trim();
  return token.length > 0 ? token : undefined;
}

// ============================================================================
// Zero-Dep Zod / AI-SDK `jsonSchema` / Plain JSON Schema Extractor
// ============================================================================

function unwrapOptionalZodNode(node: any): { inner: any; isOptional: boolean; defaultValue?: unknown } {
  let current = node;
  let isOptional = false;
  let defaultValue: unknown;

  for (let depth = 0; depth < 12 && current && typeof current === "object" && current._def; depth++) {
    const typeName: string | undefined = current._def.typeName;
    if (typeName === "ZodOptional") {
      isOptional = true;
      current = current._def.innerType;
      continue;
    }
    if (typeName === "ZodDefault") {
      isOptional = true;
      try {
        defaultValue =
          typeof current._def.defaultValue === "function"
            ? current._def.defaultValue()
            : current._def.defaultValue;
      } catch {
        defaultValue = undefined;
      }
      current = current._def.innerType;
      continue;
    }
    if (typeName === "ZodEffects") {
      current = current._def.schema;
      continue;
    }
    if (typeName === "ZodBranded" || typeName === "ZodReadonly" || typeName === "ZodCatch") {
      current = current._def.innerType ?? current._def.type;
      continue;
    }
    if (typeName === "ZodPipeline") {
      current = current._def.in;
      continue;
    }
    break;
  }

  return { inner: current, isOptional, defaultValue };
}

function convertZodNodeToJsonSchema(rawNode: any, seen = new Set<any>()): Record<string, unknown> {
  if (!rawNode || typeof rawNode !== "object" || !rawNode._def || seen.has(rawNode)) {
    return {};
  }
  seen.add(rawNode);

  const description: string | undefined =
    typeof rawNode.description === "string"
      ? rawNode.description
      : typeof rawNode._def.description === "string"
        ? rawNode._def.description
        : undefined;

  const attachMeta = (schema: Record<string, unknown>, defaultVal?: unknown): Record<string, unknown> => {
    const out = { ...schema };
    if (description && typeof out.description !== "string") {
      out.description = description;
    }
    if (defaultVal !== undefined && out.default === undefined) {
      out.default = defaultVal;
    }
    return out;
  };

  const unwrapped = unwrapOptionalZodNode(rawNode);
  const node = unwrapped.inner;
  if (!node || typeof node !== "object" || !node._def) {
    return attachMeta({}, unwrapped.defaultValue);
  }

  const def = node._def;
  const typeName: string | undefined = def.typeName;

  switch (typeName) {
    case "ZodString":
      return attachMeta({ type: "string" }, unwrapped.defaultValue);
    case "ZodNumber": {
      const checks: any[] = Array.isArray(def.checks) ? def.checks : [];
      const isInt = checks.some((c) => c && c.kind === "int");
      return attachMeta({ type: isInt ? "integer" : "number" }, unwrapped.defaultValue);
    }
    case "ZodBoolean":
      return attachMeta({ type: "boolean" }, unwrapped.defaultValue);
    case "ZodNull":
      return attachMeta({ type: "null" }, unwrapped.defaultValue);
    case "ZodLiteral": {
      const val = def.value;
      const primType =
        typeof val === "string"
          ? "string"
          : typeof val === "number"
            ? "number"
            : typeof val === "boolean"
              ? "boolean"
              : undefined;
      return attachMeta(
        primType ? { type: primType, enum: [val] } : { enum: [val] },
        unwrapped.defaultValue,
      );
    }
    case "ZodEnum": {
      const values = Array.isArray(def.values) ? def.values : [];
      return attachMeta({ type: "string", enum: [...values] }, unwrapped.defaultValue);
    }
    case "ZodNativeEnum": {
      const rawValues = def.values && typeof def.values === "object" ? Object.values(def.values) : [];
      const hasString = rawValues.some((v) => typeof v === "string");
      const filtered = hasString ? rawValues.filter((v) => typeof v === "string") : rawValues;
      return attachMeta({ enum: filtered }, unwrapped.defaultValue);
    }
    case "ZodArray": {
      const itemSchema = convertZodNodeToJsonSchema(def.type, new Set(seen));
      return attachMeta({ type: "array", items: itemSchema }, unwrapped.defaultValue);
    }
    case "ZodTuple": {
      const items = Array.isArray(def.items)
        ? def.items.map((it: any) => convertZodNodeToJsonSchema(it, new Set(seen)))
        : [];
      return attachMeta({ type: "array", prefixItems: items }, unwrapped.defaultValue);
    }
    case "ZodNullable": {
      const inner = convertZodNodeToJsonSchema(def.innerType, new Set(seen));
      if (typeof inner.type === "string") {
        return attachMeta({ ...inner, type: [inner.type, "null"] }, unwrapped.defaultValue);
      }
      return attachMeta({ anyOf: [inner, { type: "null" }] }, unwrapped.defaultValue);
    }
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const rawOpts: any[] = Array.isArray(def.options)
        ? def.options
        : def.optionsMap instanceof Map
          ? [...def.optionsMap.values()]
          : [];
      const anyOf = rawOpts.map((opt) => convertZodNodeToJsonSchema(opt, new Set(seen)));
      return attachMeta(anyOf.length > 0 ? { anyOf } : {}, unwrapped.defaultValue);
    }
    case "ZodIntersection": {
      const left = convertZodNodeToJsonSchema(def.left, new Set(seen));
      const right = convertZodNodeToJsonSchema(def.right, new Set(seen));
      if (left.type === "object" && right.type === "object") {
        const mergedProps = {
          ...((left.properties as Record<string, unknown>) ?? {}),
          ...((right.properties as Record<string, unknown>) ?? {}),
        };
        const mergedReq = [
          ...new Set([
            ...(Array.isArray(left.required) ? (left.required as string[]) : []),
            ...(Array.isArray(right.required) ? (right.required as string[]) : []),
          ]),
        ];
        return attachMeta(
          {
            type: "object",
            properties: mergedProps,
            ...(mergedReq.length > 0 ? { required: mergedReq } : {}),
          },
          unwrapped.defaultValue,
        );
      }
      return attachMeta({ allOf: [left, right] }, unwrapped.defaultValue);
    }
    case "ZodRecord": {
      const valueType = def.valueType ? convertZodNodeToJsonSchema(def.valueType, new Set(seen)) : {};
      return attachMeta(
        {
          type: "object",
          additionalProperties: Object.keys(valueType).length > 0 ? valueType : true,
        },
        unwrapped.defaultValue,
      );
    }
    case "ZodObject": {
      const shapeObj = typeof def.shape === "function" ? def.shape() : def.shape ?? {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, propNode] of Object.entries(shapeObj)) {
        const propUnwrap = unwrapOptionalZodNode(propNode);
        properties[key] = convertZodNodeToJsonSchema(propNode, new Set(seen));
        if (!propUnwrap.isOptional) {
          required.push(key);
        }
      }
      const out: Record<string, unknown> = {
        type: "object",
        properties,
      };
      if (required.length > 0) {
        out.required = required;
      }
      if (def.unknownKeys === "strict") {
        out.additionalProperties = false;
      }
      return attachMeta(out, unwrapped.defaultValue);
    }
    default:
      return attachMeta({}, unwrapped.defaultValue);
  }
}

function ensureMcpObjectInputSchema(raw: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...raw };
  delete clone.$schema;
  if (clone.type === "object") {
    if (typeof clone.properties !== "object" || clone.properties === null) {
      clone.properties = {};
    }
    return clone;
  }
  if (Array.isArray(clone.anyOf) || Array.isArray(clone.oneOf) || Array.isArray(clone.allOf)) {
    return {
      type: "object",
      properties: typeof clone.properties === "object" && clone.properties !== null ? clone.properties : {},
      ...clone,
    };
  }
  return {
    type: "object",
    properties: typeof clone.properties === "object" && clone.properties !== null ? clone.properties : {},
    ...clone,
  };
}

/**
 * Extracts a clean MCP `inputSchema` (`{ type: "object", properties: ... }`) from:
 * - explicit `inputSchema`
 * - AI-SDK `jsonSchema(...)` wrapper (`{ jsonSchema: ... }`)
 * - Zod schema (`_def` + `safeParse`)
 * - plain JSON Schema object
 */
export function extractToolJsonSchema(
  tool: Pick<BridgeRegistrableTool, "parameters" | "inputSchema">,
): Record<string, unknown> {
  if (tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)) {
    return ensureMcpObjectInputSchema(tool.inputSchema);
  }

  const params = tool.parameters;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { type: "object", properties: {} };
  }

  const record = params as Record<string, any>;
  if (
    "jsonSchema" in record &&
    record.jsonSchema &&
    typeof record.jsonSchema === "object" &&
    !Array.isArray(record.jsonSchema)
  ) {
    return ensureMcpObjectInputSchema(record.jsonSchema as Record<string, unknown>);
  }

  if ("_def" in record && typeof record.safeParse === "function") {
    const converted = convertZodNodeToJsonSchema(record);
    return ensureMcpObjectInputSchema(converted);
  }

  return ensureMcpObjectInputSchema(record);
}

// ============================================================================
// Multimodal Tool Output -> MCP `CallToolResult` Normalizer
// ============================================================================

function detectImageMimeFromBytes(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(PNG_MAGIC)) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && Buffer.from(bytes.subarray(0, 3)).equals(JPEG_MAGIC)) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function parseDataUrlImage(raw: string): { data: string; mimeType: string } | undefined {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  return {
    mimeType: match[1]!.toLowerCase(),
    data: match[2]!.replace(/\s+/g, ""),
  };
}

function coerceImageBlock(
  candidate: unknown,
  hintedMimeType?: unknown,
): McpImageContentBlock | undefined {
  const fallbackMime =
    typeof hintedMimeType === "string" && hintedMimeType.startsWith("image/")
      ? hintedMimeType
      : "image/png";

  if (candidate instanceof Uint8Array) {
    if (candidate.byteLength === 0) return undefined;
    const detected = detectImageMimeFromBytes(candidate) ?? fallbackMime;
    return {
      type: "image",
      data: Buffer.from(candidate).toString("base64"),
      mimeType: detected,
    };
  }

  if (typeof candidate === "string" && candidate.trim().length > 0) {
    const parsedDataUrl = parseDataUrlImage(candidate);
    if (parsedDataUrl) {
      return {
        type: "image",
        data: parsedDataUrl.data,
        mimeType: parsedDataUrl.mimeType,
      };
    }
    return {
      type: "image",
      data: candidate.trim(),
      mimeType: fallbackMime,
    };
  }

  return undefined;
}

function normalizeContentItem(item: unknown): McpContentBlock | undefined {
  if (typeof item === "string") {
    return { type: "text", text: item };
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  const obj = item as Record<string, unknown>;
  if (obj.type === "text" && typeof obj.text === "string") {
    return { type: "text", text: obj.text };
  }
  if (obj.type === "image") {
    const img = coerceImageBlock(obj.data ?? obj.image ?? obj.base64, obj.mimeType ?? obj.mediaType);
    if (img) {
      return img;
    }
  }
  if (obj.type === "image_url" && obj.image_url && typeof obj.image_url === "object") {
    const url = (obj.image_url as Record<string, unknown>).url;
    if (typeof url === "string") {
      const parsed = parseDataUrlImage(url);
      if (parsed) {
        return { type: "image", data: parsed.data, mimeType: parsed.mimeType };
      }
    }
  }
  if (obj.type === "resource" && obj.resource && typeof obj.resource === "object") {
    const res = obj.resource as Record<string, unknown>;
    if (typeof res.uri === "string") {
      return {
        type: "resource",
        resource: {
          uri: res.uri,
          ...(typeof res.mimeType === "string" ? { mimeType: res.mimeType } : {}),
          ...(typeof res.text === "string" ? { text: res.text } : {}),
          ...(typeof res.blob === "string" ? { blob: res.blob } : {}),
        },
      };
    }
  }
  return undefined;
}

export function normalizeToolOutputToMcpResult(rawOutput: unknown): McpCallToolResult {
  if (rawOutput === undefined || rawOutput === null) {
    return {
      content: [{ type: "text", text: "ok" }],
    };
  }

  if (typeof rawOutput === "string") {
    return {
      content: [{ type: "text", text: rawOutput }],
    };
  }

  if (typeof rawOutput === "number" || typeof rawOutput === "boolean" || typeof rawOutput === "bigint") {
    return {
      content: [{ type: "text", text: String(rawOutput) }],
    };
  }

  if (rawOutput instanceof Uint8Array) {
    const detectedMime = detectImageMimeFromBytes(rawOutput);
    if (detectedMime) {
      return {
        content: [
          {
            type: "image",
            data: Buffer.from(rawOutput).toString("base64"),
            mimeType: detectedMime,
          },
        ],
      };
    }
    return {
      content: [{ type: "text", text: Buffer.from(rawOutput).toString("utf8") }],
    };
  }

  if (typeof rawOutput === "object") {
    // Support `@bufbuild/protobuf` `Message` results returned directly by `e4c9fc7-core.cjs` tools
    const maybeProto = rawOutput as {
      toJson?: () => unknown;
      result?: { case?: string; value?: unknown };
    };
    let isProtoError = false;
    if (
      maybeProto.result &&
      typeof maybeProto.result === "object" &&
      typeof maybeProto.result.case === "string" &&
      maybeProto.result.case !== "success"
    ) {
      isProtoError = true;
    }
    let unwrapped: unknown;
    if (
      maybeProto.result &&
      typeof maybeProto.result === "object" &&
      maybeProto.result.case === "success" &&
      maybeProto.result.value &&
      typeof maybeProto.result.value === "object" &&
      ("stdout" in (maybeProto.result.value as Record<string, unknown>) ||
        "stderr" in (maybeProto.result.value as Record<string, unknown>) ||
        "exitCode" in (maybeProto.result.value as Record<string, unknown>))
    ) {
      const val = maybeProto.result.value as Record<string, unknown>;
      unwrapped = {
        ...(typeof val.exitCode === "number" ? { exitCode: val.exitCode } : {}),
        ...(typeof val.stdout === "string" ? { stdout: val.stdout } : {}),
        ...(typeof val.stderr === "string" ? { stderr: val.stderr } : {}),
      };
    } else {
      unwrapped = typeof maybeProto.toJson === "function" ? maybeProto.toJson() : rawOutput;
    }

    if (typeof unwrapped !== "object" || unwrapped === null) {
      return {
        content: [{ type: "text", text: String(unwrapped) }],
        ...(isProtoError ? { isError: true } : {}),
      };
    }

    if (Array.isArray(unwrapped)) {
      const blocks = unwrapped
        .map((entry) => normalizeContentItem(entry))
        .filter((b): b is McpContentBlock => b !== undefined);
      if (blocks.length > 0) {
        return { content: blocks };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(unwrapped) }],
      };
    }

    const obj = unwrapped as Record<string, unknown>;
    const explicitError =
      obj.isError === true ||
      isProtoError ||
      (typeof obj.error === "string" && obj.error.length > 0 && obj.ok === false);

    // 1. Standard MCP `{ content: [...] }` or Vercel AI-SDK `{ experimental_content: [...] }`
    const rawContentArr = Array.isArray(obj.content)
      ? obj.content
      : Array.isArray(obj.experimental_content)
        ? obj.experimental_content
        : undefined;

    if (rawContentArr) {
      const blocks: McpContentBlock[] = [];
      for (const item of rawContentArr) {
        const block = normalizeContentItem(item);
        if (block) {
          blocks.push(block);
        }
      }
      if (blocks.length > 0) {
        return {
          content: blocks,
          ...(explicitError ? { isError: true } : {}),
          ...(obj.structuredContent && typeof obj.structuredContent === "object"
            ? { structuredContent: obj.structuredContent as Record<string, unknown> }
            : {}),
        };
      }
    }

    // 2. Multimodal screenshot/image object (`Computer` / `Browser` / `ForeverBox.captureScreenshot`)
    const blocks: McpContentBlock[] = [];
    const imageField =
      obj.screenshotBase64 ??
      obj.imageBase64 ??
      obj.base64Png ??
      obj.screenshot ??
      obj.image ??
      obj.pngBytes;
    if (imageField !== undefined && imageField !== null) {
      const imgBlock = coerceImageBlock(imageField, obj.mimeType ?? obj.mediaType);
      if (imgBlock) {
        blocks.push(imgBlock);
      }
    }

    if (typeof obj.text === "string" && obj.text.length > 0) {
      blocks.unshift({ type: "text", text: obj.text });
    } else if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
      const restSummary: Record<string, unknown> = {};
      if (typeof obj.exitCode === "number") restSummary.exitCode = obj.exitCode;
      if (typeof obj.stdout === "string") restSummary.stdout = obj.stdout;
      if (typeof obj.stderr === "string" && obj.stderr.length > 0) restSummary.stderr = obj.stderr;
      blocks.unshift({ type: "text", text: JSON.stringify(restSummary) });
    } else if (blocks.length === 0) {
      blocks.push({ type: "text", text: JSON.stringify(obj) });
    }

    return {
      content: blocks,
      ...(explicitError ? { isError: true } : {}),
    };
  }

  return {
    content: [{ type: "text", text: String(rawOutput) }],
  };
}

// ============================================================================
// Standard Grok Bot & `:1337` Remote Sandbox Turn-Toolset Adapter Factory
// ============================================================================

export interface OgbsSendMessageImageRef {
  url: string;
  alt?: string;
  width?: number;
  height?: number;
}

export interface OgbsSendMessageEvent {
  type: "text" | "attachment" | "card" | string;
  content: string;
  url?: string;
  attachments?: string[];
  images?: OgbsSendMessageImageRef[];
  alt?: string;
  width?: number;
  height?: number;
  replyTo?: string;
  channel?: string;
  to?: string;
  endTurn?: boolean;
  timestampMs: number;
}

export interface OgbsUpdateStateEvent {
  status: string;
  detail?: string;
  timestampMs: number;
}

export interface OgbsRequestUserFormField {
  id: string;
  label: string;
  type?: string;
  required?: boolean;
  placeholder?: string;
  options?: string[];
}

export interface OgbsRequestUserFormEvent {
  title: string;
  description?: string;
  fields: OgbsRequestUserFormField[];
  timestampMs: number;
}

export interface SandboxAdapterTarget {
  /** Agent ID used when calling `RoutingWorkerSandBox` / `RemoteWorkerSandBox` / `HostBox`. */
  agentId?: string;
  /** Direct `:1337` `ExecutorResourceAccessor` (optional; resolved lazily via `box.ensureReady` if omitted). */
  resourceAccessor?: ExecutorResourceAccessor;
  /** `RoutingWorkerSandBox`, `RemoteWorkerSandBox`, or `HostBox` instance. */
  box?: {
    ensureReady(
      ctx: SandContext,
      agentId: string,
    ): Promise<{
      resourceAccessor?: ExecutorResourceAccessor;
      remoteAccessor?: ExecutorResourceAccessor;
    }>;
    uploadFile?(ctx: SandContext, agentId: string, boxPath: string, data: Uint8Array): Promise<void>;
    downloadFile?(
      ctx: SandContext,
      agentId: string,
      boxPath: string,
      opts?: { maxBytes?: number },
    ): Promise<Buffer>;
  };
  /** Optional ForeverBox screenshot provider (`captureScreenshot(agentId)`). */
  captureScreenshot?: (agentId?: string) => Promise<Uint8Array | null>;
  /** Optional custom overrides for fine-grained testing or browser driver integration. */
  execShell?: (
    args: { command: string; workingDirectory?: string; timeoutMs?: number; background?: boolean },
    ctx: BridgeToolExecutionContext,
  ) => Promise<unknown>;
  awaitShell?: (
    args: { shellId: string; timeoutMs?: number },
    ctx: BridgeToolExecutionContext,
  ) => Promise<unknown>;
  computerAction?: (
    args: { action: string; coordinate?: [number, number]; text?: string; key?: string },
    ctx: BridgeToolExecutionContext,
  ) => Promise<unknown>;
  browserAction?: (
    args: { action: string; url?: string; selector?: string; text?: string; screenshot?: boolean },
    ctx: BridgeToolExecutionContext,
  ) => Promise<unknown>;
}

export interface StandardOgbsTurnToolsDeps {
  onSendMessage?: (event: OgbsSendMessageEvent) => Promise<unknown> | unknown;
  onUpdateState?: (event: OgbsUpdateStateEvent) => Promise<unknown> | unknown;
  onRequestUserForm?: (event: OgbsRequestUserFormEvent) => Promise<unknown> | unknown;
  includeLegacySendToUserAlias?: boolean;
  sandbox?: SandboxAdapterTarget;
  extraTools?: readonly BridgeRegistrableTool[];
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Builds `OpenGrokBotService`'s canonical `turn-toolset` MCP tool definitions:
 * - Interaction & state tools: `SendMessage` (+ optional `SendToUser`), `UpdateState`, `RequestUserForm`
 * - Remote `:1337` sandbox tools (when `deps.sandbox` is configured):
 *   `Shell`, `AwaitShell`, `Read`, `Write`, `StrReplace`, `Glob`, `Grep`, `Computer`, `Browser`
 */
export function createStandardOgbsTurnTools(
  deps: StandardOgbsTurnToolsDeps = {},
): BridgeRegistrableTool[] {
  const tools: BridgeRegistrableTool[] = [];

  const sendMessageSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      type: {
        type: "string",
        enum: ["text", "attachment", "card"],
        description: "Deliverable message kind (defaults to text).",
      },
      content: {
        type: "string",
        description: "Markdown message body delivered to the user or room.",
      },
      message: {
        type: "string",
        description: "Alias for content.",
      },
      url: {
        type: "string",
        description: "Attachment file:/// URI or remote sandbox path when type is attachment.",
      },
      attachments: {
        type: "array",
        items: { type: "string" },
        description: "Optional sandbox file paths or file:/// URIs to attach.",
      },
      images: {
        type: "array",
        items: {
          type: "object",
          properties: {
            url: { type: "string" },
            alt: { type: "string" },
            width: { type: "integer" },
            height: { type: "integer" },
          },
          required: ["url"],
        },
        description: "Optional inline images (e.g. desktop CUA .webp/.png screenshots) with dimensions.",
      },
      alt: {
        type: "string",
        description: "Optional accessibility description for media/attachments.",
      },
      width: {
        type: "integer",
        description: "Optional image width in pixels.",
      },
      height: {
        type: "integer",
        description: "Optional image height in pixels.",
      },
      reply_to: {
        type: "string",
        description: "Optional transcript entry id to reply to.",
      },
      channel: {
        type: "string",
        description: "Optional channel identifier.",
      },
      to: {
        type: "string",
        description: "Optional target recipient or channel identifier.",
      },
      endTurn: {
        type: "boolean",
        description: "Whether sending this message completes the current turn.",
      },
    },
  };

  const executeSendMessage = async (rawArgs: Record<string, unknown>) => {
    const content =
      typeof rawArgs.content === "string"
        ? rawArgs.content
        : typeof rawArgs.message === "string"
          ? rawArgs.message
          : "";
    const msgType = typeof rawArgs.type === "string" && rawArgs.type.length > 0 ? rawArgs.type : "text";
    const collectedAttachments: string[] = [];
    for (const singleCandidate of [rawArgs.url, rawArgs.filePath, rawArgs.path]) {
      if (typeof singleCandidate === "string" && singleCandidate.trim().length > 0) {
        const trimmed = singleCandidate.trim();
        if (!collectedAttachments.includes(trimmed)) {
          collectedAttachments.push(trimmed);
        }
      }
    }
    if (Array.isArray(rawArgs.attachments)) {
      for (const item of rawArgs.attachments) {
        if (typeof item === "string" && item.trim().length > 0) {
          const trimmed = item.trim();
          if (!collectedAttachments.includes(trimmed)) {
            collectedAttachments.push(trimmed);
          }
        }
      }
    }
    const attachments = collectedAttachments.length > 0 ? collectedAttachments : undefined;
    const collectedImages: OgbsSendMessageImageRef[] = [];
    if (Array.isArray(rawArgs.images)) {
      for (const item of rawArgs.images) {
        if (typeof item === "string" && item.trim().length > 0) {
          collectedImages.push({ url: item.trim() });
        } else if (item && typeof item === "object" && typeof (item as any).url === "string" && (item as any).url.trim().length > 0) {
          const rec = item as Record<string, unknown>;
          collectedImages.push({
            url: String(rec.url).trim(),
            ...(typeof rec.alt === "string" && rec.alt.trim().length > 0 ? { alt: rec.alt.trim() } : {}),
            ...(typeof rec.width === "number" && Number.isFinite(rec.width) && rec.width > 0
              ? { width: Math.trunc(rec.width) }
              : {}),
            ...(typeof rec.height === "number" && Number.isFinite(rec.height) && rec.height > 0
              ? { height: Math.trunc(rec.height) }
              : {}),
          });
        }
      }
    }
    const images = collectedImages.length > 0 ? collectedImages : undefined;
    const explicitWidth =
      typeof rawArgs.width === "number" && Number.isFinite(rawArgs.width) && rawArgs.width > 0
        ? Math.trunc(rawArgs.width)
        : undefined;
    const explicitHeight =
      typeof rawArgs.height === "number" && Number.isFinite(rawArgs.height) && rawArgs.height > 0
        ? Math.trunc(rawArgs.height)
        : undefined;
    const replyTo =
      typeof rawArgs.reply_to === "string" && rawArgs.reply_to.trim().length > 0
        ? rawArgs.reply_to.trim()
        : typeof rawArgs.replyTo === "string" && rawArgs.replyTo.trim().length > 0
          ? rawArgs.replyTo.trim()
          : undefined;
    const event: OgbsSendMessageEvent = {
      type: msgType,
      content,
      ...(typeof rawArgs.url === "string" && rawArgs.url.trim().length > 0
        ? { url: rawArgs.url.trim() }
        : {}),
      ...(attachments ? { attachments } : {}),
      ...(images ? { images } : {}),
      ...(typeof rawArgs.alt === "string" && rawArgs.alt.trim().length > 0
        ? { alt: rawArgs.alt.trim() }
        : {}),
      ...(explicitWidth !== undefined ? { width: explicitWidth } : {}),
      ...(explicitHeight !== undefined ? { height: explicitHeight } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(typeof rawArgs.channel === "string" && rawArgs.channel.trim().length > 0
        ? { channel: rawArgs.channel.trim() }
        : {}),
      ...(typeof rawArgs.to === "string" ? { to: rawArgs.to } : {}),
      ...(typeof rawArgs.endTurn === "boolean" ? { endTurn: rawArgs.endTurn } : {}),
      timestampMs: Date.now(),
    };
    const customResult = await deps.onSendMessage?.(event);
    if (customResult !== undefined) {
      return customResult;
    }
    return { ok: true, delivered: true, timestampMs: event.timestampMs };
  };

  tools.push({
    name: "SendMessage",
    description: "Deliver a visible chat message, attachment, or card to the Grok Bot conversation.",
    inputSchema: sendMessageSchema,
    execute: executeSendMessage,
  });

  if (deps.includeLegacySendToUserAlias) {
    tools.push({
      name: "SendToUser",
      description: "Legacy alias for SendMessage.",
      inputSchema: sendMessageSchema,
      execute: executeSendMessage,
    });
  }

  tools.push({
    name: "UpdateState",
    description: "Update the agent's transient status pill shown in Grok Bot.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Short present-participle activity label." },
        detail: { type: "string", description: "Optional status detail." },
      },
      required: ["status"],
    },
    execute: async (rawArgs: Record<string, unknown>) => {
      const event: OgbsUpdateStateEvent = {
        status: typeof rawArgs.status === "string" ? rawArgs.status : "",
        ...(typeof rawArgs.detail === "string" ? { detail: rawArgs.detail } : {}),
        timestampMs: Date.now(),
      };
      const customResult = await deps.onUpdateState?.(event);
      return customResult ?? { ok: true, status: event.status };
    },
  });

  tools.push({
    name: "RequestUserForm",
    description: "Present a structured input form card to the user.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        fields: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              type: { type: "string" },
              required: { type: "boolean" },
              options: { type: "array", items: { type: "string" } },
            },
            required: ["id", "label"],
          },
        },
      },
      required: ["title", "fields"],
    },
    execute: async (rawArgs: Record<string, unknown>) => {
      const fields = Array.isArray(rawArgs.fields)
        ? (rawArgs.fields as OgbsRequestUserFormField[])
        : [];
      const event: OgbsRequestUserFormEvent = {
        title: typeof rawArgs.title === "string" ? rawArgs.title : "Form",
        ...(typeof rawArgs.description === "string" ? { description: rawArgs.description } : {}),
        fields,
        timestampMs: Date.now(),
      };
      const customResult = await deps.onRequestUserForm?.(event);
      return customResult ?? { ok: true, shown: true, fieldCount: fields.length };
    },
  });

  if (deps.sandbox) {
    const sandbox = deps.sandbox;
    const backgroundShellResults = new Map<string, Promise<unknown>>();

    const resolveAccessor = async (ctx: BridgeToolExecutionContext): Promise<ExecutorResourceAccessor> => {
      if (sandbox.resourceAccessor) {
        return sandbox.resourceAccessor;
      }
      if (sandbox.box) {
        const targetAgentId = sandbox.agentId ?? ctx.agentId ?? "default";
        const ready = await sandbox.box.ensureReady(ctx.sandContext, targetAgentId);
        const accessor = ready?.resourceAccessor ?? ready?.remoteAccessor;
        if (accessor) {
          return accessor;
        }
      }
      throw new Error("No sandbox resourceAccessor or box configured for remote :1337 execution");
    };

    const runBoxShell = async (
      args: { command: string; workingDirectory?: string; timeoutMs?: number; background?: boolean },
      ctx: BridgeToolExecutionContext,
    ): Promise<unknown> => {
      if (sandbox.execShell) {
        return await sandbox.execShell(args, ctx);
      }
      const accessor = await resolveAccessor(ctx);
      const shellExec = accessor.get(shellExecutorResource);
      return await shellExec.execute(ctx.sandContext, {
        command: args.command,
        workingDirectory: args.workingDirectory ?? "/workspace",
        toolCallId: ctx.toolCallId || `ogbs-shell-${Date.now()}`,
        timeout: typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000,
        skipApproval: true,
        parsingResult: {
          parsingFailed: false,
          executableCommands: [
            {
              name: "bash",
              args: [] as string[],
              fullText: args.command,
            },
          ],
          hasRedirects: false,
          hasCommandSubstitution: false,
        },
      });
    };

    const readBoxBytes = async (boxPath: string, ctx: BridgeToolExecutionContext): Promise<Buffer> => {
      const targetAgentId = sandbox.agentId ?? ctx.agentId ?? "default";
      if (sandbox.box?.downloadFile) {
        return await sandbox.box.downloadFile(ctx.sandContext, targetAgentId, boxPath);
      }
      const accessor = await resolveAccessor(ctx);
      const readRes = await accessor.get(readExecutorResource).execute(ctx.sandContext, {
        path: boxPath,
        toolCallId: ctx.toolCallId || `ogbs-read-${Date.now()}`,
      });
      const val = readRes?.result?.value;
      if (val?.output?.case === "data" && val.output.value instanceof Uint8Array) {
        return Buffer.from(val.output.value);
      }
      if (val?.output?.case === "content") {
        return Buffer.from(String(val.output.value ?? ""), "utf8");
      }
      const json = typeof readRes?.toJson === "function" ? readRes.toJson() : readRes;
      const content =
        json?.success?.content ??
        json?.result?.value?.content ??
        json?.content ??
        "";
      return Buffer.from(String(content), "utf8");
    };

    const writeBoxBytes = async (
      boxPath: string,
      data: Uint8Array,
      ctx: BridgeToolExecutionContext,
    ): Promise<void> => {
      const targetAgentId = sandbox.agentId ?? ctx.agentId ?? "default";
      if (sandbox.box?.uploadFile) {
        try {
          await sandbox.box.uploadFile(ctx.sandContext, targetAgentId, boxPath, data);
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/permissionDenied/i.test(msg)) {
            throw err;
          }
          // Real `:1337` `writeExecutorResource` confines direct `WriteArgs` to `/workspace` & `/tmp`;
          // fall back symmetrically to `:1337` `shellExecutorResource` (`box` user) for `/home/box/*`.
          const quotedPath = shellSingleQuote(boxPath);
          const parentDir = path.posix.dirname(boxPath);
          const b64 = Buffer.from(data).toString("base64");
          const script = `mkdir -p -- ${shellSingleQuote(parentDir)} && printf '%s' '${b64}' | base64 -d > ${quotedPath}`;
          const fallbackRes = (await runBoxShell(
            {
              command: `bash -lc ${shellSingleQuote(script)}`,
              workingDirectory: "/workspace",
            },
            ctx,
          )) as any;
          if (fallbackRes?.result && typeof fallbackRes.result === "object") {
            if (fallbackRes.result.case !== "success" || fallbackRes.result.value?.exitCode !== 0) {
              const detail = JSON.stringify(
                typeof fallbackRes.toJson === "function" ? fallbackRes.toJson() : fallbackRes.result,
              );
              throw new Error(`Fallback shell write to ${boxPath} failed: ${detail}`);
            }
          } else if (typeof fallbackRes?.exitCode === "number" && fallbackRes.exitCode !== 0) {
            throw err;
          }
          return;
        }
      }
      const accessor = await resolveAccessor(ctx);
      await accessor.get(writeExecutorResource).execute(ctx.sandContext, {
        path: boxPath,
        fileText: Buffer.from(data).toString("utf8"),
        toolCallId: ctx.toolCallId || `ogbs-write-${Date.now()}`,
      });
    };

    tools.push({
      name: "Shell",
      description: "Execute a shell command inside the remote :1337 sandbox container.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Bash command line to run on the remote box." },
          workingDirectory: { type: "string", description: "Optional working directory on the box." },
          timeoutMs: { type: "integer", description: "Optional command timeout in milliseconds." },
          background: { type: "boolean", description: "Run asynchronously and return a shellId." },
        },
        required: ["command"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const command = String(rawArgs.command ?? "");
        const workingDirectory =
          typeof rawArgs.workingDirectory === "string" ? rawArgs.workingDirectory : undefined;
        const timeoutMs = typeof rawArgs.timeoutMs === "number" ? rawArgs.timeoutMs : undefined;
        if (rawArgs.background === true) {
          const shellId = `bg_${crypto.randomUUID().slice(0, 12)}`;
          const pending = runBoxShell({ command, workingDirectory, timeoutMs }, ctx);
          pending.catch(() => {});
          backgroundShellResults.set(shellId, pending);
          return { shellId, status: "running" };
        }
        return await runBoxShell({ command, workingDirectory, timeoutMs }, ctx);
      },
    });

    tools.push({
      name: "AwaitShell",
      description: "Wait for a background sandbox Shell job to finish and return its output.",
      inputSchema: {
        type: "object",
        properties: {
          shellId: { type: "string" },
          timeoutMs: { type: "integer" },
        },
        required: ["shellId"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const shellId = String(rawArgs.shellId ?? "");
        const timeoutMs = typeof rawArgs.timeoutMs === "number" ? rawArgs.timeoutMs : undefined;
        if (sandbox.awaitShell) {
          return await sandbox.awaitShell({ shellId, timeoutMs }, ctx);
        }
        const job = backgroundShellResults.get(shellId);
        if (!job) {
          return {
            content: [{ type: "text", text: `Unknown background shellId: ${shellId}` }],
            isError: true,
          };
        }
        const out = await job;
        backgroundShellResults.delete(shellId);
        return out;
      },
    });

    tools.push({
      name: "Read",
      description: "Read a file from the remote :1337 sandbox filesystem.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
        required: ["path"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const boxPath = String(rawArgs.path ?? "");
        const buf = await readBoxBytes(boxPath, ctx);
        const detectedMime = detectImageMimeFromBytes(buf);
        if (detectedMime) {
          return {
            content: [
              { type: "text", text: `Read binary image ${boxPath} (${buf.byteLength} bytes)` },
              { type: "image", data: buf.toString("base64"), mimeType: detectedMime },
            ],
          };
        }
        const fullText = buf.toString("utf8");
        const offset = typeof rawArgs.offset === "number" && rawArgs.offset > 1 ? Math.floor(rawArgs.offset) : 1;
        const limit = typeof rawArgs.limit === "number" && rawArgs.limit > 0 ? Math.floor(rawArgs.limit) : undefined;
        if (offset === 1 && limit === undefined) {
          return fullText;
        }
        const lines = fullText.split(/\r?\n/);
        const sliced = lines.slice(offset - 1, limit !== undefined ? offset - 1 + limit : undefined);
        return sliced.join("\n");
      },
    });

    tools.push({
      name: "Write",
      description: "Write a file on the remote :1337 sandbox filesystem.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          encoding: {
            type: "string",
            enum: ["utf8", "base64"],
            description: "Optional encoding of content (defaults to utf8).",
          },
        },
        required: ["path", "content"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const boxPath = String(rawArgs.path ?? "");
        const content = String(rawArgs.content ?? "");
        const bytes =
          rawArgs.encoding === "base64"
            ? Buffer.from(content, "base64")
            : Buffer.from(content, "utf8");
        await writeBoxBytes(boxPath, bytes, ctx);
        return { ok: true, path: boxPath, bytesWritten: bytes.byteLength };
      },
    });

    tools.push({
      name: "StrReplace",
      description: "Perform exact string replacement inside a file on the remote :1337 sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldStr: { type: "string" },
          newStr: { type: "string" },
          replaceAll: { type: "boolean" },
        },
        required: ["path", "oldStr", "newStr"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const boxPath = String(rawArgs.path ?? "");
        const oldStr = String(rawArgs.oldStr ?? "");
        const newStr = String(rawArgs.newStr ?? "");
        const replaceAll = rawArgs.replaceAll === true;
        if (oldStr.length === 0) {
          throw new Error("StrReplace requires non-empty oldStr");
        }
        const existing = (await readBoxBytes(boxPath, ctx)).toString("utf8");
        const occurrences = existing.split(oldStr).length - 1;
        if (occurrences === 0) {
          throw new Error(`oldStr not found in ${boxPath}`);
        }
        if (occurrences > 1 && !replaceAll) {
          throw new Error(`oldStr matched ${occurrences} times in ${boxPath}; set replaceAll=true or add context`);
        }
        const updated = replaceAll ? existing.split(oldStr).join(newStr) : existing.replace(oldStr, () => newStr);
        await writeBoxBytes(boxPath, Buffer.from(updated, "utf8"), ctx);
        return { ok: true, path: boxPath, replacements: replaceAll ? occurrences : 1 };
      },
    });

    tools.push({
      name: "Glob",
      description: "List or glob files on the remote :1337 sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
        },
        required: ["pattern"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const pattern = String(rawArgs.pattern ?? "*");
        const dirPath = typeof rawArgs.path === "string" && rawArgs.path.length > 0 ? rawArgs.path : ".";
        if (!sandbox.execShell && (sandbox.resourceAccessor || sandbox.box)) {
          try {
            const accessor = await resolveAccessor(ctx);
            if (pattern === "*" && accessor.get(lsExecutorResource)) {
              return await accessor.get(lsExecutorResource).execute(ctx.sandContext, { path: dirPath });
            }
          } catch {
            // Fall back to remote shell find when lsExecutorResource does not support globs
          }
        }
        return await runBoxShell(
          {
            command: `find ${shellSingleQuote(dirPath)} -maxdepth 6 -name ${shellSingleQuote(pattern)} | sort | head -n 500`,
          },
          ctx,
        );
      },
    });

    tools.push({
      name: "Grep",
      description: "Search file contents on the remote :1337 sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          include: { type: "string" },
        },
        required: ["pattern"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const pattern = String(rawArgs.pattern ?? "");
        const targetPath = typeof rawArgs.path === "string" && rawArgs.path.length > 0 ? rawArgs.path : ".";
        if (!sandbox.execShell && (sandbox.resourceAccessor || sandbox.box)) {
          try {
            const accessor = await resolveAccessor(ctx);
            return await accessor.get(grepExecutorResource).execute(ctx.sandContext, {
              pattern,
              path: targetPath,
              ...(typeof rawArgs.include === "string" ? { glob: rawArgs.include } : {}),
            });
          } catch {
            // Fall back to remote rg/grep over :1337 shell
          }
        }
        return await runBoxShell(
          {
            command: `grep -rn -- ${shellSingleQuote(pattern)} ${shellSingleQuote(targetPath)} | head -n 200`,
          },
          ctx,
        );
      },
    });

    tools.push({
      name: "Computer",
      description: "Interact with the remote ForeverBox desktop GUI and capture multimodal PNG screenshots.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["screenshot", "left_click", "right_click", "double_click", "mouse_move", "type", "key"],
          },
          coordinate: {
            type: "array",
            items: { type: "integer" },
            description: "[x, y] pixel coordinates on the remote desktop.",
          },
          text: { type: "string" },
          key: { type: "string" },
        },
        required: ["action"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const action = String(rawArgs.action ?? "screenshot");
        const coord =
          Array.isArray(rawArgs.coordinate) && rawArgs.coordinate.length >= 2
            ? ([Number(rawArgs.coordinate[0]), Number(rawArgs.coordinate[1])] as [number, number])
            : undefined;
        if (sandbox.computerAction) {
          return await sandbox.computerAction(
            {
              action,
              ...(coord ? { coordinate: coord } : {}),
              ...(typeof rawArgs.text === "string" ? { text: rawArgs.text } : {}),
              ...(typeof rawArgs.key === "string" ? { key: rawArgs.key } : {}),
            },
            ctx,
          );
        }
        if (action === "screenshot" && sandbox.captureScreenshot) {
          const png = await sandbox.captureScreenshot(sandbox.agentId ?? ctx.agentId);
          if (png && png.byteLength > 0) {
            return {
              content: [
                { type: "text", text: `Captured remote desktop screenshot (${png.byteLength} bytes)` },
                { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
              ],
            };
          }
        }
        const accessor = await resolveAccessor(ctx);
        return await accessor.get(computerUseExecutorResource).execute(ctx.sandContext, {
          action,
          ...(coord ? { coordinate: coord } : {}),
          ...(typeof rawArgs.text === "string" ? { text: rawArgs.text } : {}),
          ...(typeof rawArgs.key === "string" ? { key: rawArgs.key } : {}),
        });
      },
    });

    tools.push({
      name: "Browser",
      description: "Drive the remote sandbox browser and optionally return a multimodal page screenshot.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["navigate", "click", "fill", "press", "snapshot", "screenshot"],
          },
          url: { type: "string" },
          selector: { type: "string" },
          text: { type: "string" },
          screenshot: { type: "boolean" },
        },
        required: ["action"],
      },
      execute: async (rawArgs: Record<string, unknown>, ctx: BridgeToolExecutionContext) => {
        const action = String(rawArgs.action ?? "snapshot");
        if (sandbox.browserAction) {
          return await sandbox.browserAction(
            {
              action,
              ...(typeof rawArgs.url === "string" ? { url: rawArgs.url } : {}),
              ...(typeof rawArgs.selector === "string" ? { selector: rawArgs.selector } : {}),
              ...(typeof rawArgs.text === "string" ? { text: rawArgs.text } : {}),
              ...(typeof rawArgs.screenshot === "boolean" ? { screenshot: rawArgs.screenshot } : {}),
            },
            ctx,
          );
        }
        if (sandbox.captureScreenshot && (action === "screenshot" || rawArgs.screenshot === true)) {
          const png = await sandbox.captureScreenshot(sandbox.agentId ?? ctx.agentId);
          if (png && png.byteLength > 0) {
            return {
              content: [
                { type: "text", text: `Browser ${action} completed` },
                { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
              ],
            };
          }
        }
        return { ok: true, action };
      },
    });
  }

  if (deps.extraTools) {
    for (const extra of deps.extraTools) {
      tools.push(extra);
    }
  }

  return tools;
}

// ============================================================================
// `InternalMcpToolBridge` Loopback Server (Streamable HTTP + HTTP/SSE + Steer Drain)
// ============================================================================

const DEFAULT_INTERACTION_HANDLER: SandToolInteractionHandlerLike = {
  async executeToolCall<T>(
    ctx: SandContext,
    _toolCallProto: unknown,
    _toolCallId: string,
    executeFn: (innerCtx: SandContext) => Promise<T> | T,
  ): Promise<T> {
    return await executeFn(ctx);
  },
};

export class InternalMcpToolBridge {
  private readonly listenHost: string;
  private readonly requestedPort: number;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly maxRequestBodyBytes: number;

  private server: http.Server | undefined;
  private boundPort = 0;
  private steerDrainHandler: SteerDrainHandler | undefined;

  private readonly sessionsById = new Map<string, RegisteredBridgeSession>();

  constructor(options: InternalMcpToolBridgeOptions = {}) {
    this.listenHost = options.listenHost?.trim() || "127.0.0.1";
    this.requestedPort = options.listenPort ?? 0;
    this.serverName = options.serverName?.trim() || "ogbs";
    this.serverVersion = options.serverVersion?.trim() || OGBS_VERSION;
    this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.steerDrainHandler = options.steerDrainHandler;
  }

  get isRunning(): boolean {
    return this.server !== undefined && this.boundPort > 0;
  }

  get port(): number {
    if (!this.isRunning) {
      throw new Error("InternalMcpToolBridge has not been started");
    }
    return this.boundPort;
  }

  get baseUrl(): string {
    return `http://${this.listenHost}:${this.port}`;
  }

  get drainUrl(): string {
    return `${this.baseUrl}/internal/acp-steer/drain`;
  }

  setSteerDrainHandler(fn: SteerDrainHandler | undefined): void {
    this.steerDrainHandler = fn;
  }

  getSteerDrainHandler(): SteerDrainHandler | undefined {
    return this.steerDrainHandler;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string; drainUrl: string }> {
    if (this.isRunning) {
      return {
        host: this.listenHost,
        port: this.boundPort,
        baseUrl: this.baseUrl,
        drainUrl: this.drainUrl,
      };
    }

    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        candidate.once("error", reject);
        candidate.listen(this.requestedPort, this.listenHost, () => {
          candidate.off("error", reject);
          resolve();
        });
      });

      const addr = candidate.address() as AddressInfo;
      if (this.requestedPort === 0 && RESERVED_LOOPBACK_PORTS.has(addr.port)) {
        await new Promise<void>((resolve) => candidate.close(() => resolve()));
        continue;
      }

      this.server = candidate;
      this.boundPort = addr.port;
      return {
        host: this.listenHost,
        port: this.boundPort,
        baseUrl: this.baseUrl,
        drainUrl: this.drainUrl,
      };
    }

    throw new Error("InternalMcpToolBridge failed to bind an unreserved loopback port");
  }

  async close(): Promise<void> {
    for (const session of this.sessionsById.values()) {
      this.closeSessionStreams(session);
    }
    this.sessionsById.clear();

    const srv = this.server;
    this.server = undefined;
    this.boundPort = 0;
    if (!srv) {
      return;
    }
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  registerSession(options: RegisterMcpSessionOptions): SessionMcpEndpoints {
    const ogbsSessionId = options.ogbsSessionId.trim();
    if (ogbsSessionId.length === 0) {
      throw new Error("registerSession requires non-empty ogbsSessionId");
    }

    const existing = this.sessionsById.get(ogbsSessionId);
    const sessionToken =
      options.sessionToken?.trim() ||
      existing?.sessionToken ||
      crypto.randomBytes(32).toString("hex");
    const hookToken =
      options.hookToken?.trim() ||
      existing?.hookToken ||
      crypto.randomBytes(32).toString("hex");

    const toolsByName = new Map<string, BridgeRegistrableTool>();
    const toolOrder: string[] = [];
    for (const tool of options.tools ?? []) {
      if (!tool || typeof tool.name !== "string" || tool.name.trim().length === 0) {
        continue;
      }
      const name = tool.name.trim();
      if (!toolsByName.has(name)) {
        toolOrder.push(name);
      }
      toolsByName.set(name, tool);
    }

    if (existing) {
      existing.agentId = options.agentId ?? existing.agentId;
      existing.sessionId = options.sessionId ?? existing.sessionId;
      existing.hookToken = hookToken;
      if (options.tools !== undefined) {
        existing.toolsByName = toolsByName;
        existing.toolOrder = toolOrder;
      }
      if (options.sandContext !== undefined) existing.sandContext = options.sandContext;
      if (options.interactionHandler !== undefined) existing.interactionHandler = options.interactionHandler;
      if (options.executionMode !== undefined) existing.executionMode = options.executionMode;
      if (options.onToolCallStart !== undefined) existing.onToolCallStart = options.onToolCallStart;
      if (options.onToolCallFinish !== undefined) existing.onToolCallFinish = options.onToolCallFinish;
      this.broadcastToolsListChanged(existing);
      return this.buildEndpoints(existing);
    }

    const created: RegisteredBridgeSession = {
      ogbsSessionId,
      agentId: options.agentId,
      sessionId: options.sessionId,
      sessionToken,
      hookToken,
      mcpSessionId: `mcp_${crypto.randomUUID().replace(/-/g, "")}`,
      toolsByName,
      toolOrder,
      sandContext: options.sandContext,
      interactionHandler: options.interactionHandler,
      executionMode: options.executionMode ?? "auto",
      onToolCallStart: options.onToolCallStart,
      onToolCallFinish: options.onToolCallFinish,
      sseConnections: new Map(),
      streamableEventStreams: new Set(),
    };
    this.sessionsById.set(ogbsSessionId, created);
    return this.buildEndpoints(created);
  }

  upsertSessionTools(
    ogbsSessionId: string,
    tools: readonly BridgeRegistrableTool[],
    options?: Omit<Partial<RegisterMcpSessionOptions>, "ogbsSessionId" | "tools">,
  ): SessionMcpEndpoints {
    return this.registerSession({
      ...options,
      ogbsSessionId,
      tools,
    });
  }

  unregisterSession(ogbsSessionId: string): boolean {
    const existing = this.sessionsById.get(ogbsSessionId);
    if (!existing) {
      return false;
    }
    this.closeSessionStreams(existing);
    this.sessionsById.delete(ogbsSessionId);
    return true;
  }

  hasSession(ogbsSessionId: string): boolean {
    return this.sessionsById.has(ogbsSessionId);
  }

  getSessionEndpoints(ogbsSessionId: string): SessionMcpEndpoints | undefined {
    const existing = this.sessionsById.get(ogbsSessionId);
    return existing ? this.buildEndpoints(existing) : undefined;
  }

  getRegisteredToolNames(ogbsSessionId: string): string[] {
    const existing = this.sessionsById.get(ogbsSessionId);
    return existing ? [...existing.toolOrder] : [];
  }

  verifySessionHookToken(ogbsSessionId: string, candidateToken: string | undefined): boolean {
    const existing = this.sessionsById.get(ogbsSessionId);
    if (!existing || !existing.hookToken) {
      return false;
    }
    return timingSafeTokenEquals(candidateToken, existing.hookToken);
  }

  private buildEndpoints(session: RegisteredBridgeSession): SessionMcpEndpoints {
    const base = this.isRunning ? this.baseUrl : `http://${this.listenHost}:0`;
    const enc = encodeURIComponent(session.sessionToken);
    return {
      ogbsSessionId: session.ogbsSessionId,
      sessionToken: session.sessionToken,
      hookToken: session.hookToken,
      streamableHttpUrl: `${base}/mcp/${enc}`,
      internalStreamableHttpUrl: `${base}/internal/mcp/${enc}`,
      sseUrl: `${base}/mcp/${enc}/sse`,
      messagesUrl: `${base}/mcp/${enc}/messages`,
      authHeaders: {
        Authorization: `Bearer ${session.sessionToken}`,
      },
    };
  }

  private closeSessionStreams(session: RegisteredBridgeSession): void {
    for (const conn of session.sseConnections.values()) {
      clearInterval(conn.keepAliveTimer);
      try {
        conn.res.end();
      } catch {}
    }
    session.sseConnections.clear();

    for (const res of session.streamableEventStreams) {
      try {
        res.end();
      } catch {}
    }
    session.streamableEventStreams.clear();
  }

  private broadcastToolsListChanged(session: RegisteredBridgeSession): void {
    const notification = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });
    const frame = `event: message\ndata: ${notification}\n\n`;
    for (const conn of session.sseConnections.values()) {
      if (!conn.res.writableEnded) {
        conn.res.write(frame);
      }
    }
    for (const streamRes of session.streamableEventStreams) {
      if (!streamRes.writableEnded) {
        streamRes.write(frame);
      }
    }
  }

  /**
   * Resolves and authenticates a registered session in constant time across all registered tokens.
   */
  private authenticateMcpSession(
    urlToken: string | undefined,
    req: http.IncomingMessage,
  ): { ok: true; session: RegisteredBridgeSession } | { ok: false; statusCode: 401 | 403; message: string } {
    const rawAuthHeader = req.headers.authorization;
    const bearerToken = parseBearerToken(rawAuthHeader);

    // Reject malformed non-Bearer Authorization headers immediately
    if (typeof rawAuthHeader === "string" && rawAuthHeader.trim().length > 0 && bearerToken === undefined) {
      return {
        ok: false,
        statusCode: 401,
        message: "Malformed Authorization header; expected Bearer <sessionToken>",
      };
    }

    const hasUrlToken = typeof urlToken === "string" && urlToken.length > 0;
    const hasBearerToken = typeof bearerToken === "string" && bearerToken.length > 0;

    if (!hasUrlToken && !hasBearerToken) {
      return {
        ok: false,
        statusCode: 401,
        message: "Missing MCP session authentication token",
      };
    }

    // If both URL token and Authorization Bearer token are supplied, they MUST match in constant time
    if (hasUrlToken && hasBearerToken && !timingSafeTokenEquals(urlToken, bearerToken)) {
      return {
        ok: false,
        statusCode: 403,
        message: "Authorization Bearer token does not match URL sessionToken",
      };
    }

    const effectiveToken = hasUrlToken ? urlToken! : bearerToken!;
    let matchedSession: RegisteredBridgeSession | undefined;

    // Scan all sessions without early-return so verification time does not reveal session index
    for (const session of this.sessionsById.values()) {
      if (timingSafeTokenEquals(effectiveToken, session.sessionToken)) {
        matchedSession = session;
      }
    }

    if (!matchedSession) {
      return {
        ok: false,
        statusCode: 403,
        message: "Invalid or expired MCP sessionToken",
      };
    }

    return { ok: true, session: matchedSession };
  }

  private async readJsonBody(
    req: http.IncomingMessage,
  ): Promise<{ ok: true; value: unknown } | { ok: false; statusCode: number; message: string }> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > this.maxRequestBodyBytes) {
          return {
            ok: false,
            statusCode: 413,
            message: `Request body exceeds ${this.maxRequestBodyBytes} bytes`,
          };
        }
        chunks.push(buf);
      }
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        message: `Failed reading request stream: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const rawText = Buffer.concat(chunks).toString("utf8").trim();
    if (rawText.length === 0) {
      return { ok: true, value: {} };
    }
    try {
      return { ok: true, value: JSON.parse(rawText) };
    } catch {
      return { ok: false, statusCode: 400, message: "Malformed JSON body" };
    }
  }

  private writeJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.writableEnded) {
      return;
    }
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  private parseMcpRoute(pathname: string):
    | {
        prefix: "/mcp" | "/internal/mcp";
        urlToken?: string;
        subroute: "root" | "sse" | "messages";
      }
    | undefined {
    for (const prefix of ["/internal/mcp", "/mcp"] as const) {
      if (pathname === prefix || pathname === `${prefix}/`) {
        return { prefix, urlToken: undefined, subroute: "root" };
      }
      if (!pathname.startsWith(`${prefix}/`)) {
        continue;
      }
      const rest = pathname.slice(prefix.length + 1).replace(/\/+$/, "");
      const parts = rest.split("/");
      if (parts.length === 1 && parts[0]) {
        const token = decodeURIComponent(parts[0]);
        if (token === "sse" || token === "messages") {
          return { prefix, urlToken: undefined, subroute: token };
        }
        return { prefix, urlToken: token, subroute: "root" };
      }
      if (parts.length === 2 && parts[0] && (parts[1] === "sse" || parts[1] === "messages")) {
        return {
          prefix,
          urlToken: decodeURIComponent(parts[0]),
          subroute: parts[1],
        };
      }
    }
    return undefined;
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const parsedUrl = new URL(req.url ?? "/", `http://${this.listenHost}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (pathname === "/healthz" && method === "GET") {
        this.writeJson(res, 200, { ok: true, sessions: this.sessionsById.size });
        return;
      }

      if (pathname === "/internal/acp-steer/drain") {
        await this.handleSteerDrainRequest(method, req, res);
        return;
      }

      const mcpRoute = this.parseMcpRoute(pathname);
      if (!mcpRoute) {
        this.writeJson(res, 404, { error: "Not found" });
        return;
      }

      const auth = this.authenticateMcpSession(mcpRoute.urlToken, req);
      if (!auth.ok) {
        this.writeJson(res, auth.statusCode, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message: auth.message,
          },
        });
        return;
      }

      const session = auth.session;

      // Legacy HTTP+SSE endpoint discovery (`GET /mcp/<token>/sse` or `?transport=sse`)
      if (
        (mcpRoute.subroute === "sse" && method === "GET") ||
        (mcpRoute.subroute === "root" && method === "GET" && parsedUrl.searchParams.get("transport") === "sse")
      ) {
        this.handleLegacySseConnect(mcpRoute.prefix, session, req, res);
        return;
      }

      // Legacy HTTP+SSE client-to-server POST (`POST /mcp/<token>/messages?connectionId=...`)
      if (mcpRoute.subroute === "messages") {
        if (method !== "POST") {
          this.writeJson(res, 405, { error: "Method not allowed" });
          return;
        }
        const connectionId = parsedUrl.searchParams.get("connectionId") ?? undefined;
        await this.handleLegacySseMessagePost(session, connectionId, req, res);
        return;
      }

      // Streamable HTTP (`POST | GET | DELETE /mcp/<token>`)
      if (mcpRoute.subroute === "root") {
        if (method === "POST") {
          await this.handleStreamableHttpPost(session, req, res);
          return;
        }
        if (method === "GET") {
          this.handleStreamableHttpGet(session, req, res);
          return;
        }
        if (method === "DELETE") {
          this.writeJson(res, 200, { ok: true }, { "mcp-session-id": session.mcpSessionId });
          return;
        }
        this.writeJson(res, 405, { error: "Method not allowed" });
        return;
      }

      this.writeJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      this.writeJson(res, 500, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private async handleSteerDrainRequest(
    method: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (method !== "POST") {
      this.writeJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const bodyRes = await this.readJsonBody(req);
    if (!bodyRes.ok) {
      this.writeJson(res, bodyRes.statusCode, { error: bodyRes.message });
      return;
    }

    if (!bodyRes.value || typeof bodyRes.value !== "object" || Array.isArray(bodyRes.value)) {
      this.writeJson(res, 400, { error: "Expected JSON object body" });
      return;
    }

    const raw = bodyRes.value as Record<string, unknown>;
    const ogbsSessionId = typeof raw.ogbsSessionId === "string" ? raw.ogbsSessionId.trim() : "";
    const cli = raw.cli;
    const event = typeof raw.event === "string" ? raw.event.trim() : "";

    if (
      ogbsSessionId.length === 0 ||
      (cli !== "claude" && cli !== "codex" && cli !== "agy" && cli !== "cursor") ||
      event.length === 0
    ) {
      this.writeJson(res, 400, {
        error: "SteerDrainRequest requires ogbsSessionId, cli (claude|codex|agy|cursor), and event",
      });
      return;
    }

    const drainReq: SteerDrainRequest = {
      ogbsSessionId,
      cli,
      event,
      ...(typeof raw.token === "string" ? { token: raw.token } : {}),
      ...(typeof raw.toolName === "string" ? { toolName: raw.toolName } : {}),
      ...(typeof raw.rawToolName === "string" ? { rawToolName: raw.rawToolName } : {}),
      ...(typeof raw.invocationNum === "number" ? { invocationNum: raw.invocationNum } : {}),
    };

    const authHeaderToken = parseBearerToken(req.headers.authorization);
    const handler = this.steerDrainHandler;
    if (!handler) {
      this.writeJson(res, 200, {});
      return;
    }

    const responsePayload = await handler(drainReq, authHeaderToken);
    this.writeJson(
      res,
      200,
      responsePayload && typeof responsePayload === "object" ? responsePayload : {},
    );
  }

  private handleLegacySseConnect(
    prefix: "/mcp" | "/internal/mcp",
    session: RegisteredBridgeSession,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const connectionId = crypto.randomUUID();
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    const endpointPath = `${prefix}/${encodeURIComponent(session.sessionToken)}/messages?connectionId=${encodeURIComponent(connectionId)}`;
    res.write(`event: endpoint\ndata: ${endpointPath}\n\n`);

    const keepAliveTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    keepAliveTimer.unref?.();

    const conn: ActiveSseConnection = {
      connectionId,
      ogbsSessionId: session.ogbsSessionId,
      res,
      keepAliveTimer,
    };
    session.sseConnections.set(connectionId, conn);

    const cleanup = () => {
      clearInterval(keepAliveTimer);
      session.sseConnections.delete(connectionId);
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
  }

  private async handleLegacySseMessagePost(
    session: RegisteredBridgeSession,
    connectionId: string | undefined,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const bodyRes = await this.readJsonBody(req);
    if (!bodyRes.ok) {
      this.writeJson(res, bodyRes.statusCode, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: bodyRes.message },
      });
      return;
    }

    let targetConn: ActiveSseConnection | undefined;
    if (connectionId) {
      targetConn = session.sseConnections.get(connectionId);
      if (!targetConn) {
        this.writeJson(res, 404, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32002, message: `Unknown SSE connectionId: ${connectionId}` },
        });
        return;
      }
    } else {
      const iter = [...session.sseConnections.values()];
      targetConn = iter[iter.length - 1];
    }

    const responses = await this.dispatchJsonRpcPayload(session, bodyRes.value);

    if (targetConn && !targetConn.res.writableEnded) {
      for (const rpcResp of responses) {
        targetConn.res.write(`event: message\ndata: ${JSON.stringify(rpcResp)}\n\n`);
      }
      res.writeHead(202, { "content-type": "text/plain; charset=utf-8" });
      res.end("Accepted");
      return;
    }

    if (responses.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }

    this.writeJson(res, 200, Array.isArray(bodyRes.value) ? responses : responses[0]);
  }

  private handleStreamableHttpGet(
    session: RegisteredBridgeSession,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const accept = String(req.headers.accept ?? "");
    if (!accept.includes("text/event-stream") && accept !== "*/*" && accept.length > 0) {
      this.writeJson(res, 406, { error: "GET /mcp/<token> requires Accept: text/event-stream" });
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "mcp-session-id": session.mcpSessionId,
    });
    res.write(": streamable-http-ready\n\n");

    const keepAlive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    keepAlive.unref?.();

    session.streamableEventStreams.add(res);
    const cleanup = () => {
      clearInterval(keepAlive);
      session.streamableEventStreams.delete(res);
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
  }

  private async handleStreamableHttpPost(
    session: RegisteredBridgeSession,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const bodyRes = await this.readJsonBody(req);
    if (!bodyRes.ok) {
      this.writeJson(res, bodyRes.statusCode, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: bodyRes.message },
      });
      return;
    }

    const responses = await this.dispatchJsonRpcPayload(session, bodyRes.value);
    const sessionHeaders = { "mcp-session-id": session.mcpSessionId };

    // Notifications/responses without reply IDs -> HTTP 202 Accepted per MCP Streamable HTTP spec
    if (responses.length === 0) {
      res.writeHead(202, sessionHeaders);
      res.end();
      return;
    }

    const accept = String(req.headers.accept ?? "");
    const prefersSseOnly =
      accept.includes("text/event-stream") && !accept.includes("application/json") && !accept.includes("*/*");

    if (prefersSseOnly) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        ...sessionHeaders,
      });
      for (const rpcResp of responses) {
        res.write(`event: message\ndata: ${JSON.stringify(rpcResp)}\n\n`);
      }
      res.end();
      return;
    }

    this.writeJson(
      res,
      200,
      Array.isArray(bodyRes.value) ? responses : responses[0],
      sessionHeaders,
    );
  }

  private async dispatchJsonRpcPayload(
    session: RegisteredBridgeSession,
    payload: unknown,
  ): Promise<Array<Record<string, unknown>>> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return [
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Empty JSON-RPC batch" },
          },
        ];
      }
      const batchOut: Array<Record<string, unknown>> = [];
      for (const item of payload) {
        const single = await this.handleSingleJsonRpcMessage(session, item);
        if (single !== undefined) {
          batchOut.push(single);
        }
      }
      return batchOut;
    }

    const single = await this.handleSingleJsonRpcMessage(session, payload);
    return single !== undefined ? [single] : [];
  }

  private async handleSingleJsonRpcMessage(
    session: RegisteredBridgeSession,
    rawMsg: unknown,
  ): Promise<Record<string, unknown> | undefined> {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC message object" },
      };
    }

    const msg = rawMsg as JsonRpcRequestMessage;
    const hasId = "id" in msg && msg.id !== undefined;
    const id = msg.id ?? null;

    // JSON-RPC notifications or client responses without `method` require no response frame
    if (typeof msg.method !== "string") {
      if (!hasId) {
        return undefined;
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Missing JSON-RPC method" },
      };
    }

    if (!hasId) {
      // `notifications/initialized`, `notifications/cancelled`, etc.
      return undefined;
    }

    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    switch (msg.method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: {
                listChanged: true,
              },
            },
            serverInfo: {
              name: this.serverName,
              version: this.serverVersion,
            },
          },
        };
      }

      case "ping": {
        return {
          jsonrpc: "2.0",
          id,
          result: {},
        };
      }

      case "tools/list": {
        const tools: McpToolSchemaWire[] = session.toolOrder
          .map((name) => session.toolsByName.get(name))
          .filter((t): t is BridgeRegistrableTool => t !== undefined)
          .map((tool) => ({
            name: tool.name,
            description: typeof tool.description === "string" ? tool.description : "",
            inputSchema: extractToolJsonSchema(tool),
          }));
        return {
          jsonrpc: "2.0",
          id,
          result: { tools },
        };
      }

      case "tools/call": {
        const toolName = typeof params.name === "string" ? params.name.trim() : "";
        if (toolName.length === 0) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "tools/call requires a non-empty string params.name",
            },
          };
        }
        const toolArgs =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const callResult = await this.invokeRegisteredTool(session, toolName, toolArgs, String(id));
        return {
          jsonrpc: "2.0",
          id,
          result: callResult,
        };
      }

      case "resources/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: { resources: [] },
        };
      }

      case "resources/templates/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: { resourceTemplates: [] },
        };
      }

      case "prompts/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: { prompts: [] },
        };
      }

      default: {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${msg.method}`,
          },
        };
      }
    }
  }

  private async invokeRegisteredTool(
    session: RegisteredBridgeSession,
    toolName: string,
    toolArgs: Record<string, unknown>,
    rpcIdText: string,
  ): Promise<McpCallToolResult> {
    const tool = session.toolsByName.get(toolName);
    if (!tool) {
      return {
        content: [
          {
            type: "text",
            text: `Unknown tool "${toolName}". Available tools: ${session.toolOrder.join(", ") || "(none)"}`,
          },
        ],
        isError: true,
      };
    }

    const toolCallId = `mcp_tc_${rpcIdText}_${crypto.randomUUID().slice(0, 8)}`;
    const abortController = new AbortController();
    const sandCtx = session.sandContext ?? createContext();
    const bridgeCtx: BridgeToolExecutionContext = {
      ogbsSessionId: session.ogbsSessionId,
      agentId: session.agentId,
      sessionId: session.sessionId,
      toolCallId,
      toolName,
      signal: abortController.signal,
      sandContext: sandCtx,
    };

    const startMs = Date.now();
    session.onToolCallStart?.({
      ogbsSessionId: session.ogbsSessionId,
      agentId: session.agentId,
      sessionId: session.sessionId,
      toolCallId,
      toolName,
      args: toolArgs,
    });

    let callResult: McpCallToolResult;
    try {
      const use4ArgSandConvention =
        session.executionMode === "sand-4arg" ||
        (session.executionMode === "auto" &&
          (session.interactionHandler !== undefined || tool.execute.length >= 3));

      let rawOutput: unknown;
      if (use4ArgSandConvention) {
        const handler = session.interactionHandler ?? DEFAULT_INTERACTION_HANDLER;
        rawOutput = await tool.execute(sandCtx, handler, toolArgs, {
          toolCallId,
          toolName,
          abortSignal: abortController.signal,
        });
      } else {
        rawOutput = await tool.execute(toolArgs, bridgeCtx);
      }

      callResult = normalizeToolOutputToMcpResult(rawOutput);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      callResult = {
        content: [{ type: "text", text: `Tool "${toolName}" execution error: ${message}` }],
        isError: true,
      };
    }

    session.onToolCallFinish?.({
      ogbsSessionId: session.ogbsSessionId,
      agentId: session.agentId,
      sessionId: session.sessionId,
      toolCallId,
      toolName,
      args: toolArgs,
      result: callResult,
      isError: callResult.isError === true,
      durationMs: Math.max(0, Date.now() - startMs),
    });

    return callResult;
  }
}
