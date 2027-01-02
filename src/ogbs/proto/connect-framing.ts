import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { Message, MethodKind } from "@bufbuild/protobuf";
import type {
  AnyMessage,
  BinaryReadOptions,
  BinaryWriteOptions,
  IMessageTypeRegistry,
  JsonReadOptions,
  JsonValue,
  JsonWriteOptions,
  MessageType,
  PartialMessage,
} from "@bufbuild/protobuf";
import {
  AISERVER_V1_TYPE_REGISTRY,
  isPrunedReadOnlyRpc,
  lookupMessageType,
  lookupRpcMethod,
  parseConnectRpcPath,
} from "./aiserver-v1-descriptors.ts";
import type { RpcMethodDescriptor } from "./aiserver-v1-descriptors.ts";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export const CONNECT_PROTOCOL_VERSION = "1";
export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_END_STREAM = 0x02;

export const DEFAULT_READ_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_WRITE_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_COMPRESS_MIN_BYTES = 1024; // 1 KiB

export const ConnectCode = {
  Canceled: "canceled",
  Unknown: "unknown",
  InvalidArgument: "invalid_argument",
  DeadlineExceeded: "deadline_exceeded",
  NotFound: "not_found",
  AlreadyExists: "already_exists",
  PermissionDenied: "permission_denied",
  ResourceExhausted: "resource_exhausted",
  FailedPrecondition: "failed_precondition",
  Aborted: "aborted",
  OutOfRange: "out_of_range",
  Unimplemented: "unimplemented",
  Internal: "internal",
  Unavailable: "unavailable",
  DataLoss: "data_loss",
  Unauthenticated: "unauthenticated",
} as const;

export type ConnectErrorCode = (typeof ConnectCode)[keyof typeof ConnectCode];

const VALID_CONNECT_CODES = new Set<string>(Object.values(ConnectCode));

export function isConnectErrorCode(code: unknown): code is ConnectErrorCode {
  return typeof code === "string" && VALID_CONNECT_CODES.has(code);
}

export function connectCodeToHttpStatus(code: ConnectErrorCode): number {
  switch (code) {
    case ConnectCode.Canceled:
      return 408;
    case ConnectCode.Unknown:
      return 500;
    case ConnectCode.InvalidArgument:
      return 400;
    case ConnectCode.DeadlineExceeded:
      return 408;
    case ConnectCode.NotFound:
      return 404;
    case ConnectCode.AlreadyExists:
      return 409;
    case ConnectCode.PermissionDenied:
      return 403;
    case ConnectCode.ResourceExhausted:
      return 429;
    case ConnectCode.FailedPrecondition:
      return 400;
    case ConnectCode.Aborted:
      return 409;
    case ConnectCode.OutOfRange:
      return 400;
    case ConnectCode.Unimplemented:
      return 501;
    case ConnectCode.Internal:
      return 500;
    case ConnectCode.Unavailable:
      return 503;
    case ConnectCode.DataLoss:
      return 500;
    case ConnectCode.Unauthenticated:
      return 401;
    default:
      return 500;
  }
}

export interface ConnectErrorDetailWire {
  readonly type: string;
  readonly value: string; // Unpadded base64
  readonly debug?: JsonValue;
}

export type ConnectErrorDetailInput =
  | AnyMessage
  | {
      readonly type: string;
      readonly value: Uint8Array;
      readonly debug?: JsonValue;
    };

export interface ConnectErrorJsonBody {
  readonly code: ConnectErrorCode;
  readonly message?: string;
  readonly details?: ConnectErrorDetailWire[];
}

export interface ConnectEndStreamJson {
  readonly error?: ConnectErrorJsonBody;
  readonly metadata?: Record<string, string[]>;
}

function encodeUnpaddedBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64").replace(/=+$/, "");
}

function decodeBase64(raw: string, urlSafe = false): Uint8Array {
  const normalized = urlSafe ? raw.replace(/-/g, "+").replace(/_/g, "/") : raw;
  return new Uint8Array(Buffer.from(normalized, "base64"));
}

export class ConnectRpcError extends Error {
  readonly code: ConnectErrorCode;
  readonly rawMessage: string;
  readonly httpStatus: number;
  readonly metadata: Record<string, string | string[]>;
  readonly details: readonly ConnectErrorDetailInput[];

  constructor(
    message: string,
    code: ConnectErrorCode = ConnectCode.Unknown,
    options?: {
      metadata?: Record<string, string | string[]>;
      details?: readonly ConnectErrorDetailInput[];
      cause?: unknown;
    },
  ) {
    super(message.length > 0 ? `[${code}] ${message}` : `[${code}]`, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ConnectRpcError";
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = code;
    this.rawMessage = message;
    this.httpStatus = connectCodeToHttpStatus(code);
    this.metadata = options?.metadata ? { ...options.metadata } : {};
    this.details = options?.details ? [...options.details] : [];
  }

  static from(err: unknown, fallbackCode: ConnectErrorCode = ConnectCode.Internal): ConnectRpcError {
    if (err instanceof ConnectRpcError) {
      return err;
    }
    if (err instanceof Error) {
      if (err.name === "AbortError" || (err as { code?: unknown }).code === "ABORT_ERR") {
        return new ConnectRpcError(err.message || "operation canceled", ConnectCode.Canceled, { cause: err });
      }
      const maybeConnectCode = (err as { connectCode?: unknown }).connectCode;
      if (isConnectErrorCode(maybeConnectCode)) {
        return new ConnectRpcError(err.message, maybeConnectCode, { cause: err });
      }
      return new ConnectRpcError(err.message, fallbackCode, { cause: err });
    }
    return new ConnectRpcError(String(err), fallbackCode, { cause: err });
  }

  static invalidArgument(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.InvalidArgument);
  }

  static unauthenticated(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.Unauthenticated);
  }

  static permissionDenied(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.PermissionDenied);
  }

  static notFound(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.NotFound);
  }

  static resourceExhausted(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.ResourceExhausted);
  }

  static unimplemented(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.Unimplemented);
  }

  static internal(message: string, cause?: unknown): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.Internal, { cause });
  }

  static unavailable(message: string): ConnectRpcError {
    return new ConnectRpcError(message, ConnectCode.Unavailable);
  }

  toConnectJson(jsonOptions?: Partial<JsonWriteOptions>): ConnectErrorJsonBody {
    const out: { code: ConnectErrorCode; message?: string; details?: ConnectErrorDetailWire[] } = {
      code: this.code,
    };
    if (this.rawMessage.length > 0) {
      out.message = this.rawMessage;
    }
    if (this.details.length > 0) {
      out.details = this.details.map((item) => {
        if (item instanceof Message) {
          const typeName = item.getType().typeName;
          const wire: { type: string; value: string; debug?: JsonValue } = {
            type: typeName,
            value: encodeUnpaddedBase64(item.toBinary()),
          };
          try {
            wire.debug = item.toJson({ typeRegistry: AISERVER_V1_TYPE_REGISTRY, ...jsonOptions });
          } catch {
            // Ignore optional debug JSON conversion failure
          }
          return wire;
        }
        return {
          type: item.type,
          value: encodeUnpaddedBase64(item.value),
          ...(item.debug !== undefined ? { debug: item.debug } : {}),
        };
      });
    }
    return out;
  }
}

export type ConnectWireContentType =
  | "application/proto"
  | "application/json"
  | "application/connect+proto"
  | "application/connect+json";

export interface ParsedConnectMediaType {
  readonly enveloped: boolean;
  readonly binary: boolean;
  readonly contentType: ConnectWireContentType;
}

const CONNECT_CONTENT_TYPE_RE = /^application\/(connect\+)?(?:(json)(?:;\s*charset=utf-?8)?|(proto))$/i;

export function parseConnectContentType(rawHeader: string | undefined): ParsedConnectMediaType | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  const match = CONNECT_CONTENT_TYPE_RE.exec(trimmed);
  if (!match) return undefined;
  const enveloped = Boolean(match[1]);
  const binary = Boolean(match[3]);
  const contentType: ConnectWireContentType = enveloped
    ? binary
      ? "application/connect+proto"
      : "application/connect+json"
    : binary
      ? "application/proto"
      : "application/json";
  return { enveloped, binary, contentType };
}

function headerFirstValue(raw: string | string[] | undefined): string | undefined {
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function headerTokens(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const joined = Array.isArray(raw) ? raw.join(",") : raw;
  return joined
    .split(",")
    .map((part) => part.trim().split(";")[0]?.trim().toLowerCase() ?? "")
    .filter(Boolean);
}

export function acceptsGzipEncoding(rawAcceptHeader: string | string[] | undefined): boolean {
  return headerTokens(rawAcceptHeader).includes("gzip");
}

export async function gzipCompressBytes(data: Uint8Array): Promise<Uint8Array> {
  const buf = await gzipAsync(data);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function gzipDecompressBytes(data: Uint8Array, maxOutputBytes: number = DEFAULT_READ_MAX_BYTES): Promise<Uint8Array> {
  try {
    const buf = await gunzipAsync(data, { maxOutputLength: maxOutputBytes });
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw ConnectRpcError.resourceExhausted(
        `decompressed gzip payload exceeds configured readMaxBytes (${maxOutputBytes})`,
      );
    }
    throw new ConnectRpcError(
      `failed to decompress gzip payload: ${err instanceof Error ? err.message : String(err)}`,
      ConnectCode.InvalidArgument,
      { cause: err },
    );
  }
}

export interface ConnectRawEnvelope {
  readonly flags: number;
  readonly data: Uint8Array;
}

export interface ConnectDecodedEnvelope {
  readonly flags: number;
  readonly compressed: boolean;
  readonly endStream: boolean;
  readonly data: Uint8Array;
  readonly end?: ConnectEndStreamJson;
}

export function encodeConnectEnvelopeFrame(flags: number, payload: Uint8Array, writeMaxBytes = DEFAULT_WRITE_MAX_BYTES): Uint8Array {
  if (payload.byteLength > writeMaxBytes) {
    throw ConnectRpcError.resourceExhausted(
      `envelope payload size ${payload.byteLength} exceeds configured writeMaxBytes (${writeMaxBytes})`,
    );
  }
  const frame = new Uint8Array(5 + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint8(0, flags & 0xff);
  view.setUint32(1, payload.byteLength, false);
  frame.set(payload, 5);
  return frame;
}

export async function packConnectEnvelope(
  payload: Uint8Array,
  options?: {
    endStream?: boolean;
    compressGzip?: boolean;
    writeMaxBytes?: number;
  },
): Promise<Uint8Array> {
  const writeMaxBytes = options?.writeMaxBytes ?? DEFAULT_WRITE_MAX_BYTES;
  if (payload.byteLength > writeMaxBytes) {
    throw ConnectRpcError.resourceExhausted(
      `message size ${payload.byteLength} exceeds configured writeMaxBytes (${writeMaxBytes})`,
    );
  }
  let flags = options?.endStream ? CONNECT_FLAG_END_STREAM : 0;
  let wirePayload = payload;
  if (options?.compressGzip) {
    wirePayload = await gzipCompressBytes(payload);
    flags |= CONNECT_FLAG_COMPRESSED;
  }
  return encodeConnectEnvelopeFrame(flags, wirePayload, writeMaxBytes);
}

export function serializeEndStreamJson(
  error?: ConnectRpcError,
  metadata?: Record<string, string | string[]>,
  jsonOptions?: Partial<JsonWriteOptions>,
): Uint8Array {
  const mergedMeta: Record<string, string[]> = {};
  let hasMeta = false;
  const addMeta = (src: Record<string, string | string[]> | undefined) => {
    if (!src) return;
    for (const [k, v] of Object.entries(src)) {
      const lower = k.toLowerCase();
      const arr = Array.isArray(v) ? v.map(String) : [String(v)];
      if (arr.length === 0) continue;
      hasMeta = true;
      mergedMeta[lower] = mergedMeta[lower] ? [...mergedMeta[lower], ...arr] : arr;
    }
  };
  addMeta(metadata);
  if (error) addMeta(error.metadata);

  const body: { error?: ConnectErrorJsonBody; metadata?: Record<string, string[]> } = {};
  if (error) {
    body.error = error.toConnectJson(jsonOptions);
  }
  if (hasMeta) {
    body.metadata = mergedMeta;
  }
  return textEncoder.encode(JSON.stringify(body));
}

export function parseEndStreamJson(bytes: Uint8Array): ConnectEndStreamJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch (err) {
    throw new ConnectRpcError("invalid end stream JSON", ConnectCode.InvalidArgument, { cause: err });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw ConnectRpcError.invalidArgument("invalid end stream JSON object");
  }
  const rec = parsed as Record<string, unknown>;
  let errorObj: ConnectErrorJsonBody | undefined;
  if (rec.error !== undefined && rec.error !== null) {
    if (typeof rec.error !== "object" || Array.isArray(rec.error)) {
      throw ConnectRpcError.invalidArgument("invalid end stream error object");
    }
    const errRec = rec.error as Record<string, unknown>;
    const code = isConnectErrorCode(errRec.code) ? errRec.code : ConnectCode.Unknown;
    const message = typeof errRec.message === "string" ? errRec.message : undefined;
    const details = Array.isArray(errRec.details) ? (errRec.details as ConnectErrorDetailWire[]) : undefined;
    errorObj = {
      code,
      ...(message !== undefined ? { message } : {}),
      ...(details !== undefined ? { details } : {}),
    };
  }
  let metadataObj: Record<string, string[]> | undefined;
  if (rec.metadata !== undefined && rec.metadata !== null) {
    if (typeof rec.metadata !== "object" || Array.isArray(rec.metadata)) {
      throw ConnectRpcError.invalidArgument("invalid end stream metadata");
    }
    metadataObj = {};
    for (const [k, v] of Object.entries(rec.metadata as Record<string, unknown>)) {
      if (!Array.isArray(v) || v.some((item) => typeof item !== "string")) {
        throw ConnectRpcError.invalidArgument("invalid end stream metadata values");
      }
      metadataObj[k] = v as string[];
    }
  }
  return {
    ...(errorObj ? { error: errorObj } : {}),
    ...(metadataObj ? { metadata: metadataObj } : {}),
  };
}

/**
 * Incremental 5-byte Connect envelope stream framer (`1B flags + 4B BE uint32 length`).
 * Handles arbitrary TCP chunk boundaries and enforces `readMaxBytes` before allocating frame buffers.
 */
export class ConnectEnvelopeDecoder {
  readonly readMaxBytes: number;
  private readonly chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private pendingHeader: { flags: number; length: number } | undefined;

  constructor(readMaxBytes: number = DEFAULT_READ_MAX_BYTES) {
    this.readMaxBytes = readMaxBytes;
  }

  get pendingByteLength(): number {
    return this.bufferedBytes + (this.pendingHeader ? 5 : 0);
  }

  push(chunk: Uint8Array): ConnectRawEnvelope[] {
    if (chunk.byteLength > 0) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.byteLength;
    }
    const frames: ConnectRawEnvelope[] = [];
    for (;;) {
      if (!this.pendingHeader) {
        if (this.bufferedBytes < 5) break;
        const headerBytes = this.consumeBytes(5);
        const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, 5);
        const flags = view.getUint8(0);
        const length = view.getUint32(1, false);
        if (length > this.readMaxBytes) {
          throw ConnectRpcError.resourceExhausted(
            `envelope frame length ${length} exceeds configured readMaxBytes (${this.readMaxBytes})`,
          );
        }
        this.pendingHeader = { flags, length };
      }
      if (this.bufferedBytes < this.pendingHeader.length) {
        break;
      }
      const data = this.consumeBytes(this.pendingHeader.length);
      frames.push({ flags: this.pendingHeader.flags, data });
      this.pendingHeader = undefined;
    }
    return frames;
  }

  assertComplete(): void {
    if (this.pendingHeader || this.bufferedBytes > 0) {
      throw ConnectRpcError.invalidArgument("protocol error: incomplete 5-byte Connect envelope");
    }
  }

  private consumeBytes(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0);
    const out = new Uint8Array(count);
    let offset = 0;
    while (offset < count) {
      const head = this.chunks[0];
      if (!head) {
        throw ConnectRpcError.internal("internal ConnectEnvelopeDecoder buffer underflow");
      }
      const needed = count - offset;
      if (head.byteLength <= needed) {
        out.set(head, offset);
        offset += head.byteLength;
        this.chunks.shift();
      } else {
        out.set(head.subarray(0, needed), offset);
        this.chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    this.bufferedBytes -= count;
    return out;
  }
}

export async function unpackConnectEnvelope(
  raw: ConnectRawEnvelope,
  readMaxBytes: number = DEFAULT_READ_MAX_BYTES,
): Promise<ConnectDecodedEnvelope> {
  if ((raw.flags & ~(CONNECT_FLAG_COMPRESSED | CONNECT_FLAG_END_STREAM)) !== 0) {
    throw ConnectRpcError.invalidArgument(`unsupported Connect envelope flags: 0x${raw.flags.toString(16)}`);
  }
  const compressed = (raw.flags & CONNECT_FLAG_COMPRESSED) !== 0;
  const endStream = (raw.flags & CONNECT_FLAG_END_STREAM) !== 0;
  const data = compressed ? await gzipDecompressBytes(raw.data, readMaxBytes) : raw.data;
  if (data.byteLength > readMaxBytes) {
    throw ConnectRpcError.resourceExhausted(
      `message size ${data.byteLength} exceeds configured readMaxBytes (${readMaxBytes})`,
    );
  }
  const end = endStream ? parseEndStreamJson(data) : undefined;
  return {
    flags: raw.flags,
    compressed,
    endStream,
    data,
    ...(end ? { end } : {}),
  };
}

export async function decodeConnectEnvelopes(
  buffer: Uint8Array,
  readMaxBytes: number = DEFAULT_READ_MAX_BYTES,
): Promise<ConnectDecodedEnvelope[]> {
  const decoder = new ConnectEnvelopeDecoder(readMaxBytes);
  const rawFrames = decoder.push(buffer);
  decoder.assertComplete();
  const out: ConnectDecodedEnvelope[] = [];
  for (const frame of rawFrames) {
    out.push(await unpackConnectEnvelope(frame, readMaxBytes));
  }
  return out;
}

export interface ProtoSerializeOptions {
  readonly binary: boolean;
  readonly typeRegistry?: IMessageTypeRegistry;
  readonly binaryWriteOptions?: Partial<BinaryWriteOptions>;
  readonly jsonWriteOptions?: Partial<JsonWriteOptions>;
  readonly writeMaxBytes?: number;
}

export interface ProtoDeserializeOptions {
  readonly binary: boolean;
  readonly typeRegistry?: IMessageTypeRegistry;
  readonly binaryReadOptions?: Partial<BinaryReadOptions>;
  readonly jsonReadOptions?: Partial<JsonReadOptions>;
  readonly readMaxBytes?: number;
}

export function instantiateMessage<T extends Message<T>>(
  messageType: MessageType<T>,
  input: T | PartialMessage<T>,
): T {
  return input instanceof Message ? (input as T) : new messageType(input);
}

export function serializeProtoMessage<T extends Message<T>>(
  messageType: MessageType<T>,
  input: T | PartialMessage<T>,
  options: ProtoSerializeOptions,
): Uint8Array {
  const inst = instantiateMessage(messageType, input);
  const writeMaxBytes = options.writeMaxBytes ?? DEFAULT_WRITE_MAX_BYTES;
  let bytes: Uint8Array;
  try {
    if (options.binary) {
      bytes = inst.toBinary(options.binaryWriteOptions);
    } else {
      const jsonStr = inst.toJsonString({
        typeRegistry: options.typeRegistry ?? AISERVER_V1_TYPE_REGISTRY,
        ...options.jsonWriteOptions,
      });
      bytes = textEncoder.encode(jsonStr);
    }
  } catch (err) {
    throw ConnectRpcError.internal(
      `failed to serialize ${messageType.typeName}: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  if (bytes.byteLength > writeMaxBytes) {
    throw ConnectRpcError.resourceExhausted(
      `serialized ${messageType.typeName} (${bytes.byteLength} bytes) exceeds writeMaxBytes (${writeMaxBytes})`,
    );
  }
  return bytes;
}

export function deserializeProtoMessage<T extends Message<T>>(
  messageType: MessageType<T>,
  bytes: Uint8Array,
  options: ProtoDeserializeOptions,
): T {
  const readMaxBytes = options.readMaxBytes ?? DEFAULT_READ_MAX_BYTES;
  if (bytes.byteLength > readMaxBytes) {
    throw ConnectRpcError.resourceExhausted(
      `incoming ${messageType.typeName} (${bytes.byteLength} bytes) exceeds readMaxBytes (${readMaxBytes})`,
    );
  }
  try {
    if (options.binary) {
      return messageType.fromBinary(bytes, options.binaryReadOptions);
    }
    const rawJson = textDecoder.decode(bytes).trim();
    if (rawJson.length === 0) {
      return new messageType();
    }
    return messageType.fromJsonString(rawJson, {
      ignoreUnknownFields: true,
      typeRegistry: options.typeRegistry ?? AISERVER_V1_TYPE_REGISTRY,
      ...options.jsonReadOptions,
    });
  } catch (err) {
    throw new ConnectRpcError(
      `failed to parse ${messageType.typeName}: ${err instanceof Error ? err.message : String(err)}`,
      ConnectCode.InvalidArgument,
      { cause: err },
    );
  }
}

async function readHttpRequestBytes(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const declaredLenHeader = headerFirstValue(req.headers["content-length"]);
  if (declaredLenHeader !== undefined) {
    const declared = Number.parseInt(declaredLenHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw ConnectRpcError.resourceExhausted(
        `request Content-Length ${declared} exceeds configured readMaxBytes (${maxBytes})`,
      );
    }
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req) {
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(Buffer.from(String(chunk)));
    total += u8.byteLength;
    if (total > maxBytes) {
      throw ConnectRpcError.resourceExhausted(
        `request body size ${total} exceeds configured readMaxBytes (${maxBytes})`,
      );
    }
    chunks.push(u8);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

export interface ConnectStreamWriterOptions {
  readonly binary?: boolean;
  readonly compressGzip?: boolean;
  readonly compressMinBytes?: number;
  readonly writeMaxBytes?: number;
  readonly typeRegistry?: IMessageTypeRegistry;
  readonly jsonWriteOptions?: Partial<JsonWriteOptions>;
  readonly binaryWriteOptions?: Partial<BinaryWriteOptions>;
  readonly extraHeaders?: Record<string, string>;
  readonly parentSignal?: AbortSignal;
}

/**
 * ConnectRPC Server-Streaming writer over Node `http.ServerResponse`.
 * Immediately flushes HTTP 200 headers (`res.flushHeaders()`), tracks client disconnect via `signal`,
 * frames messages into 5-byte Connect envelopes, and terminates cleanly with `flags=0x02` EndStream JSON.
 */
export class ConnectStreamWriter<T extends Message<T> = AnyMessage> {
  readonly messageType: MessageType<T>;
  readonly binary: boolean;
  readonly contentType: "application/connect+proto" | "application/connect+json";
  readonly signal: AbortSignal;

  private readonly req: IncomingMessage;
  private readonly res: ServerResponse;
  private readonly abortController: AbortController;
  private readonly gzipEnabledOnStream: boolean;
  private readonly compressMinBytes: number;
  private readonly writeMaxBytes: number;
  private readonly typeRegistry: IMessageTypeRegistry;
  private readonly jsonWriteOptions: Partial<JsonWriteOptions> | undefined;
  private readonly binaryWriteOptions: Partial<BinaryWriteOptions> | undefined;
  private readonly cleanupListeners: () => void;
  private closed = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    req: IncomingMessage,
    res: ServerResponse,
    messageType: MessageType<T>,
    options?: ConnectStreamWriterOptions,
  ) {
    this.req = req;
    this.res = res;
    this.messageType = messageType;

    const reqMedia = parseConnectContentType(headerFirstValue(req.headers["content-type"]));
    this.binary = options?.binary ?? reqMedia?.binary ?? true;
    this.contentType = this.binary ? "application/connect+proto" : "application/connect+json";

    const clientAcceptsGzip =
      acceptsGzipEncoding(req.headers["connect-accept-encoding"]) ||
      acceptsGzipEncoding(req.headers["accept-encoding"]);
    this.gzipEnabledOnStream = Boolean(options?.compressGzip) || clientAcceptsGzip;
    this.compressMinBytes = options?.compressMinBytes ?? (options?.compressGzip ? 0 : DEFAULT_COMPRESS_MIN_BYTES);
    this.writeMaxBytes = options?.writeMaxBytes ?? DEFAULT_WRITE_MAX_BYTES;
    this.typeRegistry = options?.typeRegistry ?? AISERVER_V1_TYPE_REGISTRY;
    this.jsonWriteOptions = options?.jsonWriteOptions;
    this.binaryWriteOptions = options?.binaryWriteOptions;

    this.abortController = new AbortController();
    this.signal = this.abortController.signal;

    const onDisconnect = () => {
      if (!this.closed && !this.abortController.signal.aborted) {
        const err = new Error("Client disconnected from ConnectRPC server stream");
        err.name = "AbortError";
        this.abortController.abort(err);
      }
    };
    const onResClose = () => {
      if (!this.closed) onDisconnect();
    };
    const onSocketError = () => {
      onDisconnect();
    };
    const onParentAbort = () => {
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(options?.parentSignal?.reason);
      }
    };

    req.on("aborted", onDisconnect);
    res.on("close", onResClose);
    res.on("error", onSocketError);
    req.socket?.on("close", onResClose);
    req.socket?.on("error", onSocketError);
    if (options?.parentSignal) {
      if (options.parentSignal.aborted) {
        onParentAbort();
      } else {
        options.parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    this.cleanupListeners = () => {
      req.off("aborted", onDisconnect);
      res.off("close", onResClose);
      res.off("error", onSocketError);
      req.socket?.off("close", onResClose);
      req.socket?.off("error", onSocketError);
      options?.parentSignal?.removeEventListener("abort", onParentAbort);
    };

    if (!res.headersSent) {
      const headers: Record<string, string> = {
        "Content-Type": this.contentType,
        "Connect-Protocol-Version": CONNECT_PROTOCOL_VERSION,
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        ...(options?.extraHeaders ?? {}),
      };
      if (this.gzipEnabledOnStream) {
        headers["Connect-Content-Encoding"] = "gzip";
      }
      res.writeHead(200, headers);
      res.flushHeaders();
    }
  }

  get isClosed(): boolean {
    return this.closed || this.signal.aborted || this.res.writableEnded || this.res.destroyed;
  }

  private canWriteSocket(): boolean {
    return !this.res.writableEnded && !this.res.destroyed && !(this.req.socket?.destroyed ?? false);
  }

  private enqueueRawWrite(frame: Uint8Array, endAfter: boolean): Promise<boolean> {
    const op = this.writeChain.then(async () => {
      if (!this.canWriteSocket()) {
        return false;
      }
      await new Promise<void>((resolve) => {
        try {
          if (endAfter) {
            this.res.end(frame, () => resolve());
            return;
          }
          const ok = this.res.write(frame, (err) => {
            if (err && !this.abortController.signal.aborted) {
              this.abortController.abort(err);
            }
          });
          if (ok) {
            resolve();
          } else {
            const onDrain = () => {
              this.res.off("close", onClose);
              resolve();
            };
            const onClose = () => {
              this.res.off("drain", onDrain);
              resolve();
            };
            this.res.once("drain", onDrain);
            this.res.once("close", onClose);
          }
        } catch {
          resolve();
        }
      });
      return true;
    });
    this.writeChain = op.then(
      () => undefined,
      () => undefined,
    );
    return op;
  }

  async write(message: T | PartialMessage<T>, writeOptions?: { compress?: boolean }): Promise<boolean> {
    if (this.isClosed) {
      return false;
    }
    const payload = serializeProtoMessage(this.messageType, message, {
      binary: this.binary,
      typeRegistry: this.typeRegistry,
      jsonWriteOptions: this.jsonWriteOptions,
      binaryWriteOptions: this.binaryWriteOptions,
      writeMaxBytes: this.writeMaxBytes,
    });
    const shouldCompress =
      writeOptions?.compress !== undefined
        ? writeOptions.compress && this.gzipEnabledOnStream
        : this.gzipEnabledOnStream && payload.byteLength >= this.compressMinBytes;
    const frame = await packConnectEnvelope(payload, {
      endStream: false,
      compressGzip: shouldCompress,
      writeMaxBytes: this.writeMaxBytes,
    });
    if (this.isClosed) {
      return false;
    }
    return await this.enqueueRawWrite(frame, false);
  }

  async close(metadata?: Record<string, string | string[]>): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.canWriteSocket()) {
        const endJson = serializeEndStreamJson(undefined, metadata, this.jsonWriteOptions);
        const endFrame = encodeConnectEnvelopeFrame(CONNECT_FLAG_END_STREAM, endJson, this.writeMaxBytes);
        await this.enqueueRawWrite(endFrame, true);
      }
    } finally {
      this.cleanupListeners();
    }
  }

  async fail(err: unknown, metadata?: Record<string, string | string[]>): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const connectErr = ConnectRpcError.from(err, ConnectCode.Internal);
    try {
      if (this.canWriteSocket()) {
        const endJson = serializeEndStreamJson(connectErr, metadata, this.jsonWriteOptions);
        const endFrame = encodeConnectEnvelopeFrame(CONNECT_FLAG_END_STREAM, endJson, this.writeMaxBytes);
        await this.enqueueRawWrite(endFrame, true);
      }
    } finally {
      this.cleanupListeners();
    }
  }
}

export interface DecodedConnectRequest<I extends Message<I> = AnyMessage> {
  readonly message: I;
  readonly media: ParsedConnectMediaType;
  readonly clientAcceptsGzip: boolean;
  readonly timeoutMs?: number;
}

export interface ConnectCodecOptions {
  readonly readMaxBytes?: number;
  readonly writeMaxBytes?: number;
  readonly compressMinBytes?: number;
  readonly typeRegistry?: IMessageTypeRegistry;
  readonly jsonReadOptions?: Partial<JsonReadOptions>;
  readonly jsonWriteOptions?: Partial<JsonWriteOptions>;
  readonly binaryReadOptions?: Partial<BinaryReadOptions>;
  readonly binaryWriteOptions?: Partial<BinaryWriteOptions>;
}

export interface ConnectHandlerContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly serviceFullName: string;
  readonly methodName: string;
  readonly method: RpcMethodDescriptor;
  readonly media: ParsedConnectMediaType;
  readonly signal: AbortSignal;
}

export type ConnectUnaryHandler<I extends Message<I> = AnyMessage, O extends Message<O> = AnyMessage> = (
  request: I,
  ctx: ConnectHandlerContext,
) => Promise<O | PartialMessage<O>> | O | PartialMessage<O>;

export type ConnectServerStreamHandler<I extends Message<I> = AnyMessage, O extends Message<O> = AnyMessage> = (
  request: I,
  writer: ConnectStreamWriter<O>,
  ctx: ConnectHandlerContext,
) => Promise<void> | void;

export interface ConnectRpcDispatcher {
  readonly unary?: Readonly<Record<string, ConnectUnaryHandler>>;
  readonly serverStream?: Readonly<Record<string, ConnectServerStreamHandler>>;
  readonly enablePrunedReadOnlyFallback?: boolean;
  readonly implementedReadMethods?: ReadonlySet<string>;
  readonly authorizeFallback?: (req: IncomingMessage) => void | Promise<void>;
}

function parseTimeoutMs(rawHeader: string | string[] | undefined): number | undefined {
  const val = headerFirstValue(rawHeader);
  if (!val) return undefined;
  const parsed = Number.parseInt(val, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw ConnectRpcError.invalidArgument(`invalid Connect-Timeout-Ms header: ${val}`);
  }
  return parsed;
}

export class ConnectCodec {
  readonly readMaxBytes: number;
  readonly writeMaxBytes: number;
  readonly compressMinBytes: number;
  readonly typeRegistry: IMessageTypeRegistry;
  readonly jsonReadOptions: Partial<JsonReadOptions> | undefined;
  readonly jsonWriteOptions: Partial<JsonWriteOptions> | undefined;
  readonly binaryReadOptions: Partial<BinaryReadOptions> | undefined;
  readonly binaryWriteOptions: Partial<BinaryWriteOptions> | undefined;

  constructor(options?: ConnectCodecOptions) {
    this.readMaxBytes = options?.readMaxBytes ?? DEFAULT_READ_MAX_BYTES;
    this.writeMaxBytes = options?.writeMaxBytes ?? DEFAULT_WRITE_MAX_BYTES;
    this.compressMinBytes = options?.compressMinBytes ?? DEFAULT_COMPRESS_MIN_BYTES;
    this.typeRegistry = options?.typeRegistry ?? AISERVER_V1_TYPE_REGISTRY;
    this.jsonReadOptions = options?.jsonReadOptions;
    this.jsonWriteOptions = options?.jsonWriteOptions;
    this.binaryReadOptions = options?.binaryReadOptions;
    this.binaryWriteOptions = options?.binaryWriteOptions;
  }

  async readUnaryRequest<I extends Message<I>>(
    req: IncomingMessage,
    inputType: MessageType<I>,
  ): Promise<DecodedConnectRequest<I>> {
    const methodUpper = (req.method ?? "POST").toUpperCase();
    const timeoutMs = parseTimeoutMs(req.headers["connect-timeout-ms"]);

    if (methodUpper === "GET") {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const encoding = (parsedUrl.searchParams.get("encoding") ?? "json").toLowerCase();
      if (encoding !== "proto" && encoding !== "json") {
        throw ConnectRpcError.unimplemented(`unsupported Connect GET encoding: ${encoding}`);
      }
      const binary = encoding === "proto";
      const media: ParsedConnectMediaType = {
        enveloped: false,
        binary,
        contentType: binary ? "application/proto" : "application/json",
      };
      const rawMsg = parsedUrl.searchParams.get("message") ?? "";
      const isBase64 = parsedUrl.searchParams.get("base64") === "1";
      let payload = isBase64 ? decodeBase64(rawMsg, true) : textEncoder.encode(rawMsg);
      const compression = (parsedUrl.searchParams.get("compression") ?? "identity").toLowerCase();
      if (compression === "gzip") {
        payload = await gzipDecompressBytes(payload, this.readMaxBytes);
      } else if (compression !== "identity" && compression !== "") {
        throw ConnectRpcError.unimplemented(`unsupported Connect GET compression: ${compression}`);
      }
      const message = deserializeProtoMessage(inputType, payload, {
        binary,
        typeRegistry: this.typeRegistry,
        jsonReadOptions: this.jsonReadOptions,
        binaryReadOptions: this.binaryReadOptions,
        readMaxBytes: this.readMaxBytes,
      });
      return {
        message,
        media,
        clientAcceptsGzip: acceptsGzipEncoding(req.headers["accept-encoding"]),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }

    if (methodUpper !== "POST") {
      throw ConnectRpcError.unimplemented(`unsupported HTTP method for ConnectRPC: ${methodUpper}`);
    }

    const media = parseConnectContentType(headerFirstValue(req.headers["content-type"]));
    if (!media) {
      throw ConnectRpcError.unimplemented(
        `unsupported Content-Type: ${String(headerFirstValue(req.headers["content-type"]) ?? "<missing>")}`,
      );
    }

    const rawBytes = await readHttpRequestBytes(req, this.readMaxBytes);
    let messageBytes: Uint8Array;

    if (media.enveloped) {
      const connectEnc = (headerFirstValue(req.headers["connect-content-encoding"]) ?? "identity").trim().toLowerCase();
      if (connectEnc !== "identity" && connectEnc !== "gzip" && connectEnc !== "") {
        throw ConnectRpcError.unimplemented(`unsupported Connect-Content-Encoding: ${connectEnc}`);
      }
      const contentEnc = (headerFirstValue(req.headers["content-encoding"]) ?? "identity").trim().toLowerCase();
      const unframedBuf = contentEnc === "gzip" ? await gzipDecompressBytes(rawBytes, this.readMaxBytes) : rawBytes;
      const frames = await decodeConnectEnvelopes(unframedBuf, this.readMaxBytes);
      const dataFrames = frames.filter((f) => !f.endStream);
      if (dataFrames.length === 0) {
        messageBytes = new Uint8Array(0);
      } else if (dataFrames.length === 1) {
        messageBytes = dataFrames[0]!.data;
      } else {
        throw ConnectRpcError.invalidArgument("unary Connect envelope request must contain at most 1 data frame");
      }
    } else {
      const encoding = (
        headerFirstValue(req.headers["content-encoding"]) ??
        headerFirstValue(req.headers["connect-content-encoding"]) ??
        "identity"
      )
        .trim()
        .toLowerCase();
      if (encoding === "gzip") {
        messageBytes = await gzipDecompressBytes(rawBytes, this.readMaxBytes);
      } else if (encoding === "identity" || encoding === "") {
        messageBytes = rawBytes;
      } else {
        throw ConnectRpcError.unimplemented(`unsupported Content-Encoding: ${encoding}`);
      }
    }

    const message = deserializeProtoMessage(inputType, messageBytes, {
      binary: media.binary,
      typeRegistry: this.typeRegistry,
      jsonReadOptions: this.jsonReadOptions,
      binaryReadOptions: this.binaryReadOptions,
      readMaxBytes: this.readMaxBytes,
    });

    const clientAcceptsGzip = media.enveloped
      ? acceptsGzipEncoding(req.headers["connect-accept-encoding"]) || acceptsGzipEncoding(req.headers["accept-encoding"])
      : acceptsGzipEncoding(req.headers["accept-encoding"]) || acceptsGzipEncoding(req.headers["connect-accept-encoding"]);

    return {
      message,
      media,
      clientAcceptsGzip,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }

  async readStreamRequest<I extends Message<I>>(
    req: IncomingMessage,
    inputType: MessageType<I>,
  ): Promise<DecodedConnectRequest<I>> {
    const media = parseConnectContentType(headerFirstValue(req.headers["content-type"]));
    if (!media || !media.enveloped) {
      throw ConnectRpcError.unimplemented(
        `server-streaming ConnectRPC requires application/connect+proto or application/connect+json, got ${String(
          headerFirstValue(req.headers["content-type"]) ?? "<missing>",
        )}`,
      );
    }
    return await this.readUnaryRequest(req, inputType);
  }

  async writeUnaryResponse<O extends Message<O>>(
    req: IncomingMessage,
    res: ServerResponse,
    outputType: MessageType<O>,
    message: O | PartialMessage<O>,
    options?: {
      media?: ParsedConnectMediaType;
      compressGzip?: boolean;
      extraHeaders?: Record<string, string>;
    },
  ): Promise<void> {
    const media =
      options?.media ??
      parseConnectContentType(headerFirstValue(req.headers["content-type"])) ?? {
        enveloped: false,
        binary: false,
        contentType: "application/json",
      };

    const payload = serializeProtoMessage(outputType, message, {
      binary: media.binary,
      typeRegistry: this.typeRegistry,
      jsonWriteOptions: this.jsonWriteOptions,
      binaryWriteOptions: this.binaryWriteOptions,
      writeMaxBytes: this.writeMaxBytes,
    });

    if (media.enveloped) {
      const clientAcceptsGzip =
        acceptsGzipEncoding(req.headers["connect-accept-encoding"]) ||
        acceptsGzipEncoding(req.headers["accept-encoding"]);
      const shouldCompress =
        options?.compressGzip !== undefined
          ? options.compressGzip
          : clientAcceptsGzip && payload.byteLength >= this.compressMinBytes;
      const dataFrame = await packConnectEnvelope(payload, {
        endStream: false,
        compressGzip: shouldCompress,
        writeMaxBytes: this.writeMaxBytes,
      });
      const endFrame = encodeConnectEnvelopeFrame(
        CONNECT_FLAG_END_STREAM,
        serializeEndStreamJson(undefined, undefined, this.jsonWriteOptions),
        this.writeMaxBytes,
      );
      const combined = new Uint8Array(dataFrame.byteLength + endFrame.byteLength);
      combined.set(dataFrame, 0);
      combined.set(endFrame, dataFrame.byteLength);

      const headers: Record<string, string | number> = {
        "Content-Type": media.contentType,
        "Connect-Protocol-Version": CONNECT_PROTOCOL_VERSION,
        "Content-Length": combined.byteLength,
        ...(options?.extraHeaders ?? {}),
      };
      if (shouldCompress || clientAcceptsGzip) {
        headers["Connect-Content-Encoding"] = "gzip";
      }
      res.writeHead(200, headers);
      res.end(combined);
      return;
    }

    const clientAcceptsGzip = acceptsGzipEncoding(req.headers["accept-encoding"]);
    const shouldCompress =
      options?.compressGzip !== undefined
        ? options.compressGzip
        : clientAcceptsGzip && payload.byteLength >= this.compressMinBytes;
    const wireBody = shouldCompress ? await gzipCompressBytes(payload) : payload;

    const headers: Record<string, string | number> = {
      "Content-Type": media.contentType,
      "Connect-Protocol-Version": CONNECT_PROTOCOL_VERSION,
      "Content-Length": wireBody.byteLength,
      ...(options?.extraHeaders ?? {}),
    };
    if (shouldCompress) {
      headers["Content-Encoding"] = "gzip";
    }
    res.writeHead(200, headers);
    res.end(wireBody);
  }

  async writeUnaryError(
    req: IncomingMessage,
    res: ServerResponse,
    err: unknown,
    mediaOverride?: ParsedConnectMediaType,
  ): Promise<void> {
    if (res.writableEnded || res.destroyed) return;
    const connectErr = ConnectRpcError.from(err, ConnectCode.Internal);
    const media = mediaOverride ?? parseConnectContentType(headerFirstValue(req.headers["content-type"]));

    if (media?.enveloped) {
      const endBytes = serializeEndStreamJson(connectErr, undefined, this.jsonWriteOptions);
      const endFrame = encodeConnectEnvelopeFrame(CONNECT_FLAG_END_STREAM, endBytes, this.writeMaxBytes);
      if (!res.headersSent) {
        res.writeHead(200, {
          "Content-Type": media.contentType,
          "Connect-Protocol-Version": CONNECT_PROTOCOL_VERSION,
          "Content-Length": endFrame.byteLength,
        });
      }
      res.end(endFrame);
      return;
    }

    const jsonBytes = textEncoder.encode(JSON.stringify(connectErr.toConnectJson(this.jsonWriteOptions)));
    const headers: Record<string, string | string[] | number> = {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": CONNECT_PROTOCOL_VERSION,
      "Content-Length": jsonBytes.byteLength,
    };
    for (const [k, v] of Object.entries(connectErr.metadata)) {
      headers[k] = v;
    }
    if (!res.headersSent) {
      res.writeHead(connectErr.httpStatus, headers);
    }
    res.end(jsonBytes);
  }

  openServerStream<O extends Message<O>>(
    req: IncomingMessage,
    res: ServerResponse,
    outputType: MessageType<O>,
    options?: ConnectStreamWriterOptions,
  ): ConnectStreamWriter<O> {
    return new ConnectStreamWriter<O>(req, res, outputType, {
      compressMinBytes: this.compressMinBytes,
      writeMaxBytes: this.writeMaxBytes,
      typeRegistry: this.typeRegistry,
      jsonWriteOptions: this.jsonWriteOptions,
      binaryWriteOptions: this.binaryWriteOptions,
      ...options,
    });
  }

  /**
   * Dispatches an incoming Node `http.IncomingMessage` across registered ConnectRPC unary & server-streaming handlers,
   * automatically applying empty `{}` / `Uint8Array(0)` proto3 fallback for pruned read-only `GetGrokBot*` / `ListGrokBot*` RPCs.
   * Returns `false` only if `req.url` does not match a `/<package.Service>/<Method>` path.
   */
  async handleNodeRequest(
    req: IncomingMessage,
    res: ServerResponse,
    dispatcher: ConnectRpcDispatcher,
  ): Promise<boolean> {
    const parsedPath = parseConnectRpcPath(req.url ?? "");
    if (!parsedPath) {
      return false;
    }
    const { serviceFullName, methodName } = parsedPath;
    const fullKey = `${serviceFullName}/${methodName}`;
    const shortSvc = serviceFullName.slice(serviceFullName.lastIndexOf(".") + 1);
    const shortKey = `${shortSvc}/${methodName}`;

    const methodDesc = lookupRpcMethod(serviceFullName, methodName);
    const unaryHandler = dispatcher.unary?.[fullKey] ?? dispatcher.unary?.[shortKey];
    const streamHandler = dispatcher.serverStream?.[fullKey] ?? dispatcher.serverStream?.[shortKey];

    // Pruned read-only fallback works even for future unknown GetGrokBot* / ListGrokBot* methods!
    const prunedFallbackAllowed = dispatcher.enablePrunedReadOnlyFallback !== false;
    const emptyMessageType = lookupMessageType("google.protobuf.Empty")!;

    if (!methodDesc) {
      if (
        prunedFallbackAllowed &&
        isPrunedReadOnlyRpc(serviceFullName, methodName, dispatcher.implementedReadMethods)
      ) {
        try {
          await dispatcher.authorizeFallback?.(req);
          const decoded = await this.readUnaryRequest(req, emptyMessageType);
          await this.writeUnaryResponse(req, res, emptyMessageType, {}, { media: decoded.media });
        } catch (err) {
          await this.writeUnaryError(req, res, err);
        }
        return true;
      }
      await this.writeUnaryError(
        req,
        res,
        ConnectRpcError.unimplemented(`unknown RPC method: ${serviceFullName}/${methodName}`),
      );
      return true;
    }

    if (methodDesc.kind === MethodKind.ServerStreaming) {
      if (!streamHandler) {
        await this.writeUnaryError(
          req,
          res,
          ConnectRpcError.unimplemented(`server-streaming RPC not implemented: ${fullKey}`),
        );
        return true;
      }
      let decoded: DecodedConnectRequest<AnyMessage>;
      try {
        decoded = await this.readStreamRequest(req, methodDesc.I);
      } catch (err) {
        await this.writeUnaryError(req, res, err);
        return true;
      }

      const timeoutCtrl = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      if (decoded.timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          timeoutCtrl.abort(
            new ConnectRpcError(`stream timed out after ${decoded.timeoutMs}ms`, ConnectCode.DeadlineExceeded),
          );
        }, decoded.timeoutMs);
      }

      const writer = this.openServerStream(req, res, methodDesc.O, {
        binary: decoded.media.binary,
        parentSignal: timeoutCtrl.signal,
      });
      const ctx: ConnectHandlerContext = {
        req,
        res,
        serviceFullName: methodDesc.serviceTypeName,
        methodName: methodDesc.name,
        method: methodDesc,
        media: decoded.media,
        signal: writer.signal,
      };

      try {
        await streamHandler(decoded.message, writer, ctx);
        if (!writer.isClosed) {
          await writer.close();
        }
      } catch (err) {
        if (!writer.isClosed) {
          await writer.fail(err);
        }
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
      return true;
    }

    if (methodDesc.kind === MethodKind.BiDiStreaming || methodDesc.kind === MethodKind.ClientStreaming) {
      req.resume();
      const kindLabel = methodDesc.kind === MethodKind.BiDiStreaming ? "BiDiStreaming" : "ClientStreaming";
      await this.writeUnaryError(
        req,
        res,
        ConnectRpcError.unimplemented(`${kindLabel} RPC ${fullKey} is not supported over HTTP/1.1`),
      );
      return true;
    }

    // Unary RPC dispatch (explicit handler or pruned read-only GetGrokBot*/ListGrokBot* empty {} fallback)
    const effectiveUnary: ConnectUnaryHandler | undefined =
      unaryHandler ??
      (prunedFallbackAllowed &&
      isPrunedReadOnlyRpc(methodDesc.serviceTypeName, methodDesc.name, dispatcher.implementedReadMethods)
        ? async (_req, ctx) => {
            await dispatcher.authorizeFallback?.(ctx.req);
            return new methodDesc.O();
          }
        : undefined);

    if (!effectiveUnary) {
      await this.writeUnaryError(req, res, ConnectRpcError.unimplemented(`unary RPC not implemented: ${fullKey}`));
      return true;
    }

    let decoded: DecodedConnectRequest<AnyMessage>;
    try {
      decoded = await this.readUnaryRequest(req, methodDesc.I);
    } catch (err) {
      await this.writeUnaryError(req, res, err);
      return true;
    }

    const abortCtrl = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const onAborted = () => {
      if (!abortCtrl.signal.aborted) {
        const err = new Error("Client aborted unary ConnectRPC request");
        err.name = "AbortError";
        abortCtrl.abort(err);
      }
    };
    req.on("aborted", onAborted);
    if (decoded.timeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        abortCtrl.abort(
          new ConnectRpcError(`request timed out after ${decoded.timeoutMs}ms`, ConnectCode.DeadlineExceeded),
        );
      }, decoded.timeoutMs);
    }

    try {
      const ctx: ConnectHandlerContext = {
        req,
        res,
        serviceFullName: methodDesc.serviceTypeName,
        methodName: methodDesc.name,
        method: methodDesc,
        media: decoded.media,
        signal: abortCtrl.signal,
      };
      const outMsg = await effectiveUnary(decoded.message, ctx);
      await this.writeUnaryResponse(req, res, methodDesc.O, outMsg, { media: decoded.media });
    } catch (err) {
      await this.writeUnaryError(req, res, err, decoded.media);
    } finally {
      req.off("aborted", onAborted);
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
    return true;
  }
}
