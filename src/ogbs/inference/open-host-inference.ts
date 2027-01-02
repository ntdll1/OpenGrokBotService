import crypto from "node:crypto";
import dns from "node:dns";
import { createRequire } from "node:module";
import net from "node:net";

import type { OpenGrokBotConfig } from "../config.ts";
import type {
  BasePromptExecutor,
  PromptMessage,
  SandContext,
  SandToolSchema,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";
import { buildWrappedOpenAIExecutor } from "./openai-chat-prompt-executor.ts";

const localRequire = createRequire(import.meta.url);
const { MockPromptExecutor } = localRequire(
  "../../ported/e4c9fc7-core.cjs",
) as typeof PortedCoreNamespace;

/**
 * Cursor internal virtual / tier model identifiers used by `e4c9fc7-core.cjs`
 * (`SAND_COMPUTER_USE_SUBAGENT_MODEL_ID = "sand-cua"`, `SAND_SUMMARIZATION_MODEL_ID = "gemini-2.5-flash"`,
 * `SAND_DEFAULT_MODEL_ID = "grok-4.5"`, `ROUTED_MODEL_IDS`, and composer internal tiers).
 * When an external OpenAI-compatible provider (such as OpenRouter) is configured with a single
 * `OPENAI_MODEL`, these internal aliases must resolve to the user's configured model rather than
 * leaking virtual names like `"sand-cua"` over `/v1/chat/completions`.
 */
export const CURSOR_VIRTUAL_MODEL_IDS: ReadonlySet<string> = new Set<string>([
  "sand-cua",
  "default",
  "auto",
  "auto-low",
  "auto-medium",
  "auto-high",
  "auto-smart",
  "premium",
  "standard",
  "grok-4.5",
  "gemini-2.5-flash",
  "composer-1",
  "composer-1.5",
  "composer-2",
]);

export function isCursorVirtualModelId(modelId: string | undefined): boolean {
  if (typeof modelId !== "string") {
    return false;
  }
  const trimmed = modelId.trim();
  return trimmed.length > 0 && CURSOR_VIRTUAL_MODEL_IDS.has(trimmed);
}

export interface OpenHostInferenceSessionOptions {
  modelOverride?: string;
  modelId?: string;
  isSummarizationSession?: boolean;
  isComputerUseSubagent?: boolean;
  isSubagent?: boolean;
  [key: string]: unknown;
}

export interface OpenHostInferenceSession {
  getExecutor(state?: PromptMessage[]): BasePromptExecutor;
  getModelId(): string;
}

export type WebFetchServiceResult =
  | { content: string }
  | { error: string; isTimeout?: boolean };

export type WebFetchServiceFn = (
  ctx: SandContext | undefined,
  url: string,
) => Promise<WebFetchServiceResult>;

export interface BuiltinWebFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  skipDnsLookup?: boolean;
  onRequestId?: (id: string) => void;
}

export interface OpenHostInferenceOptions {
  fetchImpl?: typeof fetch;
  extraHeaders?: Record<string, string>;
  modelAliases?: Record<string, string>;
  enableBuiltinWebFetch?: boolean;
  webFetchFetchImpl?: typeof fetch;
  webFetchTimeoutMs?: number;
  webFetchMaxBytes?: number;
  createWebSearch?: (opts?: unknown) => SandToolSchema | undefined;
  createWebFetch?: (opts?: unknown) => WebFetchServiceFn | SandToolSchema | undefined;
  transcribeAudio?: (request?: unknown) => Promise<{
    text: string;
    transcriptionTimeMs: number;
  }>;
  previewVoice?: (request?: unknown) => Promise<{
    audioBase64: string;
    mimeType: string;
  }>;
  resolvePrivacyMode?: () => Promise<any>;
  generateTitle?: (args?: unknown) => Promise<string>;
}

export interface OpenHostInferenceExtensionApi {
  isReady(): Promise<boolean>;
  createWebSearch(opts?: unknown): SandToolSchema | undefined;
  createWebFetch(opts?: unknown): WebFetchServiceFn | SandToolSchema | undefined;
  transcribeAudio(request?: unknown): Promise<{
    text: string;
    transcriptionTimeMs: number;
  }>;
  previewVoice(request?: unknown): Promise<{
    audioBase64: string;
    mimeType: string;
  }>;
  port: {
    createSession(
      onRequestId?: (id: string) => void,
      sessionOpts?: OpenHostInferenceSessionOptions,
    ): OpenHostInferenceSession;
    resolvePrivacyMode(): Promise<any>;
    getGeminiVideoAttachedMediaUrlProvider(): undefined;
    allExternalSendConnectors(): never[];
    externalSendConnectors(): never[];
    externalSendFirstPartyTools(): never[];
    recordPostTurnLabeling(args?: unknown): void;
    recordFollowupLabeling(args?: unknown): void;
    generateTitle(args?: unknown): Promise<string>;
  };
}

const DEFAULT_OPENAI_CLOUD_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_WEB_FETCH_MAX_REDIRECTS = 5;

export function resolveOpenHostSessionModelId(
  configuredModelId: string,
  sessionOpts?: OpenHostInferenceSessionOptions,
  modelAliases?: Readonly<Record<string, string>>,
): string {
  const normalizedConfigured = configuredModelId.trim();
  const fallbackModelId = normalizedConfigured || "gpt-4.1";

  const lookupAlias = (candidate: string | undefined): string | undefined => {
    if (!candidate || !modelAliases) {
      return undefined;
    }
    const mapped = modelAliases[candidate];
    return typeof mapped === "string" && mapped.trim().length > 0 ? mapped.trim() : undefined;
  };

  const override =
    typeof sessionOpts?.modelOverride === "string" && sessionOpts.modelOverride.trim().length > 0
      ? sessionOpts.modelOverride.trim()
      : undefined;

  if (override !== undefined) {
    const aliased = lookupAlias(override);
    if (aliased !== undefined) {
      return aliased;
    }
    if (override === normalizedConfigured || !isCursorVirtualModelId(override)) {
      return override;
    }
    return fallbackModelId;
  }

  const sessionModel =
    typeof sessionOpts?.modelId === "string" && sessionOpts.modelId.trim().length > 0
      ? sessionOpts.modelId.trim()
      : undefined;

  if (sessionModel !== undefined) {
    const aliased = lookupAlias(sessionModel);
    if (aliased !== undefined) {
      return aliased;
    }
  }

  if (normalizedConfigured.length > 0) {
    return normalizedConfigured;
  }

  if (sessionModel !== undefined && !isCursorVirtualModelId(sessionModel)) {
    return sessionModel;
  }

  return "gpt-4.1";
}

// ============================================================================
// Safe HTTP/HTTPS `WebFetch` Service (SSRF Guard + Bounded Stream + HTML Reader)
// ============================================================================

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return undefined;
    }
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) {
      return undefined;
    }
    nums.push(val);
  }
  return nums as [number, number, number, number];
}

function isBlockedIpv4Octets([a, b, c, _d]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved 224.0.0.0/4+
  return false;
}

function expandIpv6Words(rawIpv6: string): number[] | undefined {
  const withoutZone = rawIpv6.split("%")[0]!.toLowerCase();
  let working = withoutZone;

  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4) {
      return undefined;
    }
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = working.split("::");
  if (dblParts.length > 2) {
    return undefined;
  }

  const parseSide = (side: string): number[] | undefined => {
    if (side.length === 0) {
      return [];
    }
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) {
        return undefined;
      }
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const words = parseSide(dblParts[0]!);
    return words && words.length === 8 ? words : undefined;
  }

  const left = parseSide(dblParts[0]!);
  const right = parseSide(dblParts[1]!);
  if (!left || !right || left.length + right.length >= 8) {
    return undefined;
  }
  const fill = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

export function isBlockedWebFetchIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  const ipVersion = net.isIP(cleaned.split("%")[0]!);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(cleaned);
    return octets === undefined ? true : isBlockedIpv4Octets(octets);
  }
  if (ipVersion === 6) {
    if (cleaned.includes("%")) {
      return true;
    }
    const words = expandIpv6Words(cleaned);
    if (!words) {
      return true;
    }
    const isAllZero = words.every((w) => w === 0);
    if (isAllZero) return true; // ::
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped (::ffff:w6:w7) or IPv4-compatible (::w6:w7)
    const isV4Mapped =
      words.slice(0, 5).every((w) => w === 0) && (words[5] === 0xffff || words[5] === 0);
    if (isV4Mapped) {
      const octets: [number, number, number, number] = [
        (words[6]! >> 8) & 0xff,
        words[6]! & 0xff,
        (words[7]! >> 8) & 0xff,
        words[7]! & 0xff,
      ];
      return isBlockedIpv4Octets(octets);
    }

    const first = words[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (first === 0x2001 && words[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
    return false;
  }
  return true;
}

function isBlockedWebFetchHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (host.length === 0) {
    return true;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata.google.internal" ||
    host === "metadata" ||
    host === "instance-data"
  ) {
    return true;
  }
  if (net.isIP(host) !== 0) {
    return isBlockedWebFetchIpAddress(host);
  }
  // Reject bare single-label intranet hostnames (e.g. "http://redis:6379" or "http://intranet/")
  if (!host.includes(".")) {
    return true;
  }
  // Reject hex/octal IPv4 encodings such as 0x7f000001 or 2130706433
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  return false;
}

export async function validateWebFetchTargetUrl(
  rawUrl: string,
  opts?: { skipDnsLookup?: boolean },
): Promise<{ ok: true; parsedUrl: URL } | { ok: false; error: string }> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid URL: must include http:// or https://" };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      ok: false,
      error: `Invalid URL protocol "${parsedUrl.protocol}" (only http:// and https:// are allowed)`,
    };
  }

  const cleanHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedWebFetchHostname(cleanHost)) {
    return {
      ok: false,
      error: `Refused to fetch local, private, or internal network host "${parsedUrl.hostname}"`,
    };
  }

  if (net.isIP(cleanHost) === 0 && opts?.skipDnsLookup !== true) {
    try {
      const resolved = await dns.promises.lookup(cleanHost, { all: true, verbatim: true });
      if (!Array.isArray(resolved) || resolved.length === 0) {
        return { ok: false, error: `Could not resolve hostname "${cleanHost}"` };
      }
      for (const addr of resolved) {
        if (isBlockedWebFetchIpAddress(addr.address)) {
          return {
            ok: false,
            error: `Refused to fetch "${cleanHost}": resolved to private or loopback IP address`,
          };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `DNS lookup failed for "${cleanHost}": ${msg}` };
    }
  }

  return { ok: true, parsedUrl };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d{1,7});/g, (_m, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function htmlToReadableMarkdown(html: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const titleText = titleMatch
    ? decodeHtmlEntities(titleMatch[1]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim()
    : "";

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");

  cleaned = cleaned.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, levelStr: string, inner: string) => {
      const hashes = "#".repeat(Number(levelStr));
      const text = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      return text.length > 0 ? `\n\n${hashes} ${text}\n\n` : "\n";
    },
  );

  cleaned = cleaned.replace(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, dq: string | undefined, sq: string | undefined, uq: string | undefined, inner: string) => {
      const href = (dq ?? sq ?? uq ?? "").trim();
      const label = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (!label) return "";
      if (!href || href.startsWith("javascript:") || href.startsWith("#")) return label;
      return `[${label}](${href})`;
    },
  );

  cleaned = cleaned
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
      const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
      return code.length > 0 ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "\n";
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const code = inner.replace(/<[^>]+>/g, "").trim();
      return code.length > 0 ? `\`${code}\`` : "";
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|main|header|footer|tr|ul|ol|blockquote|table)>/gi, "\n\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  const decoded = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (titleText.length > 0 && !decoded.startsWith(`# ${titleText}`)) {
    return decoded.length > 0 ? `# ${titleText}\n\n${decoded}` : `# ${titleText}`;
  }
  return decoded;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const raw = await response.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength <= maxBytes) {
      return { text: raw, truncated: false };
    }
    return {
      text: buf.subarray(0, maxBytes).toString("utf8"),
      truncated: true,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already-released reader lock.
    }
  }

  return {
    text: Buffer.concat(chunks, total).toString("utf8"),
    truncated,
  };
}

export function createBuiltinWebFetchService(
  options?: BuiltinWebFetchOptions,
): WebFetchServiceFn {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(250, options?.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS);
  const maxBytes = Math.max(1024, options?.maxResponseBytes ?? DEFAULT_WEB_FETCH_MAX_BYTES);
  const maxRedirects = Math.max(0, options?.maxRedirects ?? DEFAULT_WEB_FETCH_MAX_REDIRECTS);
  const skipDnsLookup = options?.skipDnsLookup === true;

  return async (ctx: SandContext | undefined, rawUrl: string): Promise<WebFetchServiceResult> => {
    options?.onRequestId?.(`webfetch-${crypto.randomUUID()}`);

    if (typeof fetchFn !== "function") {
      return { error: "WebFetch HTTP client is unavailable in this runtime." };
    }

    let currentUrl = String(rawUrl ?? "").trim();
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`WebFetch timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onParentAbort = () => {
      controller.abort((ctx?.signal as AbortSignal & { reason?: unknown })?.reason);
    };
    if (ctx?.signal) {
      if (ctx.signal.aborted) {
        clearTimeout(timer);
        return { error: "WebFetch aborted before request started." };
      }
      ctx.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    try {
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const validation = await validateWebFetchTargetUrl(currentUrl, { skipDnsLookup });
        if (!validation.ok) {
          return { error: validation.error };
        }
        const safeUrl = validation.parsedUrl;
        if (safeUrl.username !== "" || safeUrl.password !== "") {
          safeUrl.username = "";
          safeUrl.password = "";
        }

        const response = await fetchFn(safeUrl.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            accept:
              "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, text/plain;q=0.8, application/json;q=0.8, */*;q=0.5",
            "user-agent": "OpenGrokBotService-WebFetch/0.5.1",
          },
        });

        if (
          response.status === 301 ||
          response.status === 302 ||
          response.status === 303 ||
          response.status === 307 ||
          response.status === 308
        ) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location) {
            return { error: `HTTP ${response.status} redirect without Location header.` };
          }
          if (hop === maxRedirects) {
            return { error: `Too many redirects (exceeded ${maxRedirects} hops).` };
          }
          try {
            currentUrl = new URL(location, safeUrl).toString();
          } catch {
            return { error: `Invalid redirect Location URL: "${location}"` };
          }
          continue;
        }

        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (
          /^(image|audio|video|font)\//.test(contentType) ||
          contentType.includes("application/octet-stream") ||
          contentType.includes("application/pdf") ||
          contentType.includes("application/zip")
        ) {
          await response.body?.cancel().catch(() => {});
          return {
            error: `Unsupported binary content-type "${contentType.split(";")[0] ?? contentType}" for WebFetch.`,
          };
        }

        if (!response.ok) {
          const errSnippet = await readBoundedResponseText(response, 4096).catch(() => ({
            text: "",
            truncated: false,
          }));
          const detail = errSnippet.text.replace(/\s+/g, " ").trim().slice(0, 240);
          return {
            error:
              detail.length > 0
                ? `HTTP ${response.status} ${response.statusText}: ${detail}`
                : `HTTP ${response.status} ${response.statusText}`.trim(),
          };
        }

        const { text, truncated } = await readBoundedResponseText(response, maxBytes);
        const isHtml =
          contentType.includes("text/html") ||
          contentType.includes("application/xhtml+xml") ||
          (contentType.length === 0 && /^\s*<!doctype\s+html|^\s*<html\b/i.test(text));
        const formatted = isHtml ? htmlToReadableMarkdown(text) : text;
        const content = truncated
          ? `${formatted}\n\n[Truncated after ${maxBytes} bytes]`
          : formatted;
        return { content };
      }

      return { error: `Too many redirects (exceeded ${maxRedirects} hops).` };
    } catch (err) {
      if (timedOut) {
        return {
          error: `WebFetch timed out after ${timeoutMs}ms`,
          isTimeout: true,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `WebFetch failed: ${msg}` };
    } finally {
      clearTimeout(timer);
      if (ctx?.signal) {
        ctx.signal.removeEventListener("abort", onParentAbort);
      }
    }
  };
}

export function isOpenAIInferenceConfigured(
  config: Pick<OpenGrokBotConfig, "openaiApiKey" | "openaiBaseUrl">,
  options?: Pick<OpenHostInferenceOptions, "fetchImpl">,
): boolean {
  if (config.openaiApiKey.trim().length > 0) {
    return true;
  }
  if (options?.fetchImpl !== undefined) {
    return true;
  }
  const normalizedBaseUrl = config.openaiBaseUrl.trim().replace(/\/+$/, "").toLowerCase();
  return normalizedBaseUrl.length > 0 && normalizedBaseUrl !== DEFAULT_OPENAI_CLOUD_BASE_URL;
}

/**
 * Seam 2A (`M2-T1`): OpenAI `/v1/chat/completions` `inference` HostExtension API & `.port` adapter.
 * Satisfies the full `open-extension-registry.ts` `inference` extension surface and `SandAgentRunner` contract.
 */
export function createOpenHostInference(
  config: OpenGrokBotConfig,
  options?: OpenHostInferenceOptions,
): OpenHostInferenceExtensionApi {
  const configuredModelId = config.openaiModel.trim();

  return {
    isReady: async () => isOpenAIInferenceConfigured(config, options),
    createWebSearch: (opts?: unknown) =>
      options?.createWebSearch ? options.createWebSearch(opts) : undefined,
    createWebFetch: (opts?: unknown) => {
      if (options?.createWebFetch) {
        return options.createWebFetch(opts);
      }
      if (options?.enableBuiltinWebFetch === false) {
        return undefined;
      }
      const hasRunnerWebFetchContext =
        opts !== null &&
        typeof opts === "object" &&
        ("onRequestId" in (opts as Record<string, unknown>) ||
          (opts as Record<string, unknown>).enabled === true);
      if (
        options?.enableBuiltinWebFetch === true ||
        options?.webFetchFetchImpl !== undefined ||
        hasRunnerWebFetchContext
      ) {
        const onRequestId =
          opts !== null &&
          typeof opts === "object" &&
          typeof (opts as { onRequestId?: unknown }).onRequestId === "function"
            ? ((opts as { onRequestId: (id: string) => void }).onRequestId)
            : undefined;
        return createBuiltinWebFetchService({
          fetchImpl: options?.webFetchFetchImpl,
          timeoutMs: options?.webFetchTimeoutMs,
          maxResponseBytes: options?.webFetchMaxBytes,
          skipDnsLookup: options?.webFetchFetchImpl !== undefined,
          onRequestId,
        });
      }
      return undefined;
    },
    transcribeAudio: async (request?: unknown) =>
      options?.transcribeAudio
        ? await options.transcribeAudio(request)
        : {
            text: "",
            transcriptionTimeMs: 0,
          },
    previewVoice: async (request?: unknown) =>
      options?.previewVoice
        ? await options.previewVoice(request)
        : {
            audioBase64: "",
            mimeType: "audio/mpeg",
          },
    port: {
      createSession(
        onRequestId?: (id: string) => void,
        sessionOpts?: OpenHostInferenceSessionOptions,
      ): OpenHostInferenceSession {
        const modelId = resolveOpenHostSessionModelId(
          configuredModelId,
          sessionOpts,
          options?.modelAliases,
        );

        return {
          getExecutor(state?: PromptMessage[]): BasePromptExecutor {
            if (!isOpenAIInferenceConfigured(config, options)) {
              return new MockPromptExecutor(() => ({ response: "" }), state);
            }
            return buildWrappedOpenAIExecutor(state, {
              openaiBaseUrl: config.openaiBaseUrl,
              openaiApiKey: config.openaiApiKey,
              openaiModel: modelId,
              maxVisualSteps: config.maxVisualSteps,
              promptOverridesFile: config.promptOverridesFile,
              onRequestId,
              fetchImpl: options?.fetchImpl,
              extraHeaders: options?.extraHeaders,
            });
          },
          getModelId: () => modelId,
        };
      },
      resolvePrivacyMode: async () =>
        options?.resolvePrivacyMode
          ? await options.resolvePrivacyMode()
          : isOpenAIInferenceConfigured(config, options),
      getGeminiVideoAttachedMediaUrlProvider: () => undefined,
      allExternalSendConnectors: () => [] as never[],
      externalSendConnectors: () => [] as never[],
      externalSendFirstPartyTools: () => [] as never[],
      recordPostTurnLabeling: (_args?: unknown) => {},
      recordFollowupLabeling: (_args?: unknown) => {},
      generateTitle: async (args?: unknown) =>
        options?.generateTitle ? await options.generateTitle(args) : "",
    },
  };
}
