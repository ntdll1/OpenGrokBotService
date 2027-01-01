/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AGENT_STORE_MOUNT_ROOT,
  AttachmentReadOutcome,
  DEFAULT_MAX_BRIDGE_FILE_BYTES,
  RemoteFileAndStoreBridge,
  RemoteFileBridgeError,
  StoreDirectoryListingMode,
  StoreDocumentVisibility,
  inferMimeType,
  resolveConfinedAgentStorePath,
  resolveConfinedRemoteArtifactPath,
  sanitizeAttachmentBasename,
  sha256Hex,
  type HostAttachmentsServiceLike,
  type HostSkillStoreLike,
  type IInspectableRemoteFileBox,
  type RemoteBoxEntryStat,
  type SkillStoreEntryLike,
} from "../src/ogbs/box/remote-file-and-store-bridge.ts";
import {
  WorkerPoolRegistry,
  type IRemoteFileBox,
  type WorkerEndpoint,
} from "../src/ogbs/box/worker-pool-registry.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";

const RESERVED_HOST_PORTS = new Set([1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789]);
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import { ConnectCode } from "../src/ogbs/proto/connect-framing.ts";
import type {
  ExecutorResourceAccessor,
  ExecutorResourceKey,
  ReadyBoxConnection,
  SandContext,
} from "../src/ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../src/ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_M3_T2 = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.3.0/m3-t2-grokbot-117-file-bridge.png",
);

// Valid 1x1 transparent PNG bytes (magic header 89 50 4E 47 0D 0A 1A 0A)
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

// Minimal valid PDF payload (magic header %PDF-1.7)
const SAMPLE_PDF_BYTES = Buffer.from(
  "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n%%EOF\n",
  "utf8",
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
  intervalMs = 40,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function killProcessGroupSafe(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

/**
 * Zero-shared-disk in-memory `IInspectableRemoteFileBox` simulating a remote `sand` container on
 * Host-B whose filesystem is completely absent from Host-A's local disk.
 */
class ZeroSharedDiskMemoryFileBox implements IInspectableRemoteFileBox {
  public readonly files = new Map<string, { data: Buffer; mtimeMs: number }>();
  public readonly symlinks = new Map<string, string>();
  public readonly uploadCalls: Array<{ agentId: string; boxPath: string; bytes: number }> = [];
  public readonly downloadCalls: Array<{
    agentId: string;
    boxPath: string;
    maxBytes?: number;
  }> = [];

  private readonly pool: WorkerPoolRegistry;
  private available = true;
  private nowMs = 1_767_225_600_000;

  constructor(pool: WorkerPoolRegistry) {
    this.pool = pool;
  }

  public setAvailable(flag: boolean): void {
    this.available = flag;
  }

  public seedFile(boxPath: string, content: Uint8Array | string, mtimeMs?: number): void {
    const normalized = path.posix.resolve("/", boxPath);
    const buf =
      typeof content === "string"
        ? Buffer.from(content, "utf8")
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    this.files.set(normalized, {
      data: buf,
      mtimeMs: mtimeMs ?? (this.nowMs += 100),
    });
  }

  public seedSymlink(linkPath: string, targetPath: string): void {
    const normalizedLink = path.posix.resolve("/", linkPath);
    this.symlinks.set(normalizedLink, targetPath);
  }

  public readSeededText(boxPath: string): string | undefined {
    const entry = this.files.get(path.posix.resolve("/", boxPath));
    return entry?.data.toString("utf8");
  }

  public async isAvailable(_agentId?: string): Promise<boolean> {
    return this.available;
  }

  public resolveWorkerForAgent(agentId: string): WorkerEndpoint | undefined {
    if (!this.available) return undefined;
    try {
      return this.pool.resolveWorkerForAgent(agentId);
    } catch {
      return this.pool.listWorkers()[0];
    }
  }

  public async ensureReady(_ctx: SandContext, agentId: string): Promise<ReadyBoxConnection> {
    const worker = this.resolveWorkerForAgent(agentId);
    const emptyAccessor: ExecutorResourceAccessor = {
      get: <T>(_resource: ExecutorResourceKey<T>): T => undefined as unknown as T,
    };
    return {
      boxId: worker?.workerId ?? "mock-worker",
      resourceAccessor: emptyAccessor,
    };
  }

  public async uploadFile(
    _ctx: SandContext,
    agentId: string,
    boxPath: string,
    data: Uint8Array,
  ): Promise<void> {
    const normalized = path.posix.resolve("/", boxPath);
    const copy = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.uploadCalls.push({ agentId, boxPath: normalized, bytes: copy.byteLength });
    this.files.set(normalized, {
      data: copy,
      mtimeMs: (this.nowMs += 100),
    });
  }

  public async downloadFile(
    _ctx: SandContext,
    agentId: string,
    boxPath: string,
    opts?: { maxBytes?: number },
  ): Promise<Buffer> {
    const normalized = await this.realpath(_ctx, agentId, boxPath);
    this.downloadCalls.push({
      agentId,
      boxPath: normalized,
      ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    });
    const record = this.files.get(normalized);
    if (!record) {
      const enoent = Object.assign(
        new Error(`download from box ${normalized} failed (file missing)`),
        { code: "ENOENT", name: "BoxFileUnreadableError" },
      );
      throw enoent;
    }
    if (opts?.maxBytes !== undefined && record.data.byteLength > opts.maxBytes) {
      const tooLarge = new Error(
        `download from box ${normalized} refused: ${record.data.byteLength} bytes is over the ${opts.maxBytes}-byte limit`,
      );
      tooLarge.name = "BoxFileTooLargeError";
      throw tooLarge;
    }
    return Buffer.from(record.data);
  }

  public async realpath(_ctx: SandContext, _agentId: string, boxPath: string): Promise<string> {
    let current = path.posix.resolve("/", boxPath);
    for (let hop = 0; hop < 8; hop++) {
      // Check exact symlink or ancestor directory symlink
      let matched = false;
      for (const [link, target] of this.symlinks.entries()) {
        if (current === link) {
          current = target.startsWith("/")
            ? path.posix.resolve("/", target)
            : path.posix.resolve(path.posix.dirname(link), target);
          matched = true;
          break;
        }
        if (current.startsWith(`${link}/`)) {
          const rest = current.slice(link.length + 1);
          const resolvedTarget = target.startsWith("/")
            ? path.posix.resolve("/", target)
            : path.posix.resolve(path.posix.dirname(link), target);
          current = path.posix.resolve(resolvedTarget, rest);
          matched = true;
          break;
        }
      }
      if (!matched) break;
    }

    const existsAsFile = this.files.has(current);
    const dirPrefix = current === "/" ? "/" : `${current}/`;
    const existsAsDir =
      current === "/" ||
      [...this.files.keys()].some((k) => k.startsWith(dirPrefix)) ||
      [...this.symlinks.keys()].some((k) => k.startsWith(dirPrefix));

    if (!existsAsFile && !existsAsDir) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${boxPath}'`), {
        code: "ENOENT",
      });
    }
    return current;
  }

  public async listDirectory(
    ctx: SandContext,
    agentId: string,
    boxDirPath: string,
  ): Promise<RemoteBoxEntryStat[]> {
    const normalizedDir = path.posix.resolve("/", boxDirPath);
    const prefix = normalizedDir === "/" ? "/" : `${normalizedDir}/`;
    const entriesByName = new Map<string, RemoteBoxEntryStat>();

    for (const [filePath, meta] of this.files.entries()) {
      if (!filePath.startsWith(prefix)) continue;
      const remainder = filePath.slice(prefix.length);
      if (!remainder) continue;
      const slashIdx = remainder.indexOf("/");
      if (slashIdx === -1) {
        entriesByName.set(remainder, {
          name: remainder,
          boxPath: filePath,
          isDirectory: false,
          sizeBytes: meta.data.byteLength,
          lastModifiedMs: meta.mtimeMs,
        });
      } else {
        const subdirName = remainder.slice(0, slashIdx);
        if (!entriesByName.has(subdirName)) {
          entriesByName.set(subdirName, {
            name: subdirName,
            boxPath: path.posix.join(normalizedDir, subdirName),
            isDirectory: true,
          });
        }
      }
    }

    for (const [linkPath] of this.symlinks.entries()) {
      if (!linkPath.startsWith(prefix)) continue;
      const remainder = linkPath.slice(prefix.length);
      if (!remainder || remainder.includes("/")) continue;
      const resolved = await this.realpath(ctx, agentId, linkPath);
      const targetFile = this.files.get(resolved);
      entriesByName.set(remainder, {
        name: remainder,
        boxPath: linkPath,
        isDirectory: !targetFile,
        isSymlink: true,
        realpath: resolved,
        sizeBytes: targetFile?.data.byteLength ?? 0,
        lastModifiedMs: targetFile?.mtimeMs ?? this.nowMs,
      });
    }

    return [...entriesByName.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }
}

function createTestPoolAndBox(tmpDir: string): {
  pool: WorkerPoolRegistry;
  remoteBox: ZeroSharedDiskMemoryFileBox;
} {
  const cfg = loadOpenGrokBotConfig({
    DATA_DIR: path.join(tmpDir, "data"),
    JWT_SECRET: "m3-t2-unit-test-jwt-secret-key-0123456789",
    PUBLIC_BASE_URL: "http://127.0.0.1:28443",
  });
  const pool = new WorkerPoolRegistry(cfg, {
    inMemory: true,
    defaultAgentUserId: "user-1",
    workers: [
      {
        workerId: "worker-b-01",
        host: "10.20.30.40",
        execPort: 1337,
        windowRouterPort: 1339,
        gatewayPort: 1340,
        vncPort: 6080,
        forkVncPort: 6081,
        execToken: "local",
        gatewayToken: "gw-secret",
      },
    ],
  });
  const remoteBox = new ZeroSharedDiskMemoryFileBox(pool);
  return { pool, remoteBox };
}

async function callConnectJson<T = any>(
  baseUrl: string,
  rpcPath: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, data };
}

async function loginModeAPkce(baseUrl: string, password: string): Promise<string> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();

  const getRes = await fetch(
    `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(challenge)}&uuid=${encodeURIComponent(uuid)}&mode=login&redirectTarget=sand`,
  );
  assert.equal(getRes.status, 200);

  const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid, challenge, password, action: "approve" }),
  });
  assert.equal(approveRes.status, 200);

  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200);
  const pollJson = (await pollRes.json()) as { accessToken: string };
  assert.ok(pollJson.accessToken);
  return pollJson.accessToken;
}

describe("M3-T2: RemoteFileAndStoreBridge Zero-Shared-Disk Cross-Host File, SkillStore & /cursor/stores Bridge", () => {
  it("1. stages user attachments across hosts and sanitizes malicious traversal filenames (../../etc/passwd, ..\\foo\\bar.png) via path.posix.basename", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3t2-stage-"));
    try {
      const { remoteBox } = createTestPoolAndBox(tmpDir);
      const blobsDir = path.join(tmpDir, "data", "blobs");
      fs.mkdirSync(blobsDir, { recursive: true });

      const agentAlphaDir = path.join(tmpDir, "agents", "agent-alpha");
      fs.mkdirSync(path.join(agentAlphaDir, "attachments"), { recursive: true });

      const bridge = new RemoteFileAndStoreBridge({
        fileBox: remoteBox,
        blobsDir,
        resolveAgentDir: (id) => path.join(tmpDir, "agents", id),
        maxUploadBytes: 4096,
      });

      // Verify direct `sanitizeAttachmentBasename` hardening
      assert.equal(sanitizeAttachmentBasename("../../etc/passwd"), "passwd");
      assert.equal(sanitizeAttachmentBasename("..\\foo\\bar.png"), "bar.png");
      assert.equal(
        sanitizeAttachmentBasename("C:\\Users\\alice\\..\\..\\quarterly\u0000\u0007-report.pdf"),
        "quarterly-report.pdf",
      );

      for (const badName of ["", "   ", ".", "..", "...", "../../", "///\\\\", "\u0000\u001f"]) {
        assert.throws(
          () => sanitizeAttachmentBasename(badName),
          (err: unknown) =>
            err instanceof RemoteFileBridgeError &&
            err.bridgeCode === "INVALID_FILENAME" &&
            err.code === ConnectCode.InvalidArgument,
          `Expected bad filename ${JSON.stringify(badName)} to be rejected`,
        );
      }

      // Prepare blob and local Host-A source files
      const blobPayload = Buffer.from("# Uploaded via /blobs/<key> presigned PUT\n", "utf8");
      fs.writeFileSync(path.join(blobsDir, "upload-blob-01.md"), blobPayload);

      const localAttachmentPath = path.join(
        agentAlphaDir,
        "attachments",
        "local-host-a-notes.txt",
      );
      fs.writeFileSync(localAttachmentPath, "Host-A local AttachmentsService payload", "utf8");

      const unconfinedLocalPath = path.join(tmpDir, "unconfined-host-a-secret.txt");
      fs.writeFileSync(unconfinedLocalPath, "MUST_NEVER_BE_STAGED", "utf8");

      const ctx: SandContext = {};

      // Stage batch including `../../etc/passwd`, `..\foo\bar.png`, `/blobs/<key>`, and duplicate basenames
      const staged = await bridge.stageUserAttachments(ctx, {
        agentId: "agent-alpha",
        messageId: "msg-20270101",
        attachments: [
          {
            fileName: "../../etc/passwd",
            bytes: Buffer.from("harmless-user-text-named-passwd", "utf8"),
          },
          {
            fileName: "..\\foo\\bar.png",
            bytes: TINY_PNG_BYTES,
          },
          {
            fileName: "/nested/dir/bar.png",
            bytes: TINY_PNG_BYTES,
          },
          {
            fileName: "..\\..\\specs\\design.md",
            blobUrl: "http://127.0.0.1:28443/blobs/upload-blob-01.md?m=PUT&exp=9999999999999&sig=abc",
          },
          {
            fileName: "../notes/summary.txt",
            localPath: localAttachmentPath,
          },
        ],
      });

      assert.equal(staged.length, 5);

      // 1) `../../etc/passwd` -> safely isolated at `/tmp/ogbs-uploads/agent-alpha/msg-20270101/passwd`
      assert.equal(staged[0]!.safeBasename, "passwd");
      assert.equal(staged[0]!.remotePath, "/tmp/ogbs-uploads/agent-alpha/msg-20270101/passwd");
      assert.equal(staged[0]!.workerId, "worker-b-01");
      assert.equal(remoteBox.files.has("/etc/passwd"), false, "/etc/passwd must NEVER be written");
      assert.equal(
        remoteBox.readSeededText("/tmp/ogbs-uploads/agent-alpha/msg-20270101/passwd"),
        "harmless-user-text-named-passwd",
      );
      // Zero shared disk: Host-A must NOT have `/tmp/ogbs-uploads/agent-alpha/msg-20270101/passwd`
      assert.equal(fs.existsSync(staged[0]!.remotePath), false);

      // 2) `..\foo\bar.png` -> `bar.png` with PNG magic-header MIME detection
      assert.equal(staged[1]!.safeBasename, "bar.png");
      assert.equal(staged[1]!.remotePath, "/tmp/ogbs-uploads/agent-alpha/msg-20270101/bar.png");
      assert.equal(staged[1]!.mimeType, "image/png");
      assert.equal(staged[1]!.sha256, sha256Hex(TINY_PNG_BYTES));

      // 3) Duplicate basename in same message -> collision-free `bar-2.png`
      assert.equal(staged[2]!.safeBasename, "bar-2.png");
      assert.equal(staged[2]!.remotePath, "/tmp/ogbs-uploads/agent-alpha/msg-20270101/bar-2.png");

      // 4) `/blobs/<key>` URL staging
      assert.equal(staged[3]!.safeBasename, "design.md");
      assert.equal(
        remoteBox.readSeededText("/tmp/ogbs-uploads/agent-alpha/msg-20270101/design.md"),
        blobPayload.toString("utf8"),
      );

      // 5) Local Host-A path staging (strictly inside `${agentDir}/attachments`)
      assert.equal(staged[4]!.safeBasename, "summary.txt");
      assert.equal(
        remoteBox.readSeededText("/tmp/ogbs-uploads/agent-alpha/msg-20270101/summary.txt"),
        "Host-A local AttachmentsService payload",
      );

      // Defense-in-depth (`P0-SEC-1`): unconfined Host-A `localPath` outside `${agentDir}/(attachments|assets)` must fail with PermissionDenied
      await assert.rejects(
        () =>
          bridge.stageUserAttachment(ctx, {
            agentId: "agent-alpha",
            messageId: "msg-unconfined",
            fileName: "leak.txt",
            localPath: unconfinedLocalPath,
          }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError &&
          err.bridgeCode === "REMOTE_PATH_FORBIDDEN" &&
          err.code === ConnectCode.PermissionDenied,
      );

      // Reject traversal in `agentId` or `messageId`
      await assert.rejects(
        () =>
          bridge.stageUserAttachment(ctx, {
            agentId: "../root",
            messageId: "msg-1",
            fileName: "ok.txt",
            bytes: Buffer.from("x"),
          }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError && err.bridgeCode === "INVALID_PATH_SEGMENT",
      );

      // Reject oversized upload (> 4096 bytes)
      await assert.rejects(
        () =>
          bridge.stageUserAttachment(ctx, {
            agentId: "agent-alpha",
            messageId: "msg-oversize",
            fileName: "huge.bin",
            bytes: Buffer.alloc(4097, 0x41),
          }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError &&
          err.bridgeCode === "FILE_TOO_LARGE" &&
          err.code === ConnectCode.ResourceExhausted,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. pulls remote SendMessage artifacts via fileBox.downloadFile into AttachmentsService.ingestBytes & blobsDir, enforcing 64 MiB / maxBytes and path confinement", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3t2-pull-"));
    try {
      assert.equal(DEFAULT_MAX_BRIDGE_FILE_BYTES, 64 * 1024 * 1024);

      const { remoteBox } = createTestPoolAndBox(tmpDir);
      const dataDir = path.join(tmpDir, "service-data");
      const agentDir = path.join(tmpDir, "agents", "agent-alpha");
      fs.mkdirSync(agentDir, { recursive: true });

      const ingestedCalls: Array<{ agentDir: string; filename: string; bytes: number }> = [];
      const mockAttachmentsService: HostAttachmentsServiceLike = {
        async ingestBytes(targetAgentDir, filename, data) {
          const hash = sha256Hex(data);
          const dir = path.join(targetAgentDir, "attachments");
          fs.mkdirSync(dir, { recursive: true });
          const dest = path.join(dir, `${hash.slice(0, 16)}-${filename}`);
          fs.writeFileSync(dest, data);
          ingestedCalls.push({ agentDir: targetAgentDir, filename, bytes: data.byteLength });
          return { absolutePath: dest, hash, bytes: data.byteLength };
        },
      };

      const cfg = loadOpenGrokBotConfig({
        DATA_DIR: dataDir,
        JWT_SECRET: "m3-t2-pull-artifact-jwt-secret-key-9876543210",
        PUBLIC_BASE_URL: "http://127.0.0.1:28443",
      });

      const bridge = new RemoteFileAndStoreBridge({
        fileBox: remoteBox,
        config: cfg,
        attachmentsService: mockAttachmentsService,
        resolveAgentDir: () => agentDir,
        maxArtifactBytes: 2048,
      });

      // Seed artifacts ONLY inside remote worker memory (zero shared disk!)
      remoteBox.seedFile("/workspace/build/architecture-report.pdf", SAMPLE_PDF_BYTES);
      remoteBox.seedFile("/tmp/.sand-browser/screenshot-01.png", TINY_PNG_BYTES);
      remoteBox.seedFile("/home/box/huge-dump.bin", Buffer.alloc(4096, 0x7a));
      remoteBox.seedFile("/run/sand-exec-peer-auth/token.sha256", "deadbeef-secret-peer-hash");
      remoteBox.seedFile("/etc/shadow", "root:*:19000:0:99999:7:::");

      assert.equal(fs.existsSync("/workspace/build/architecture-report.pdf"), false);

      const ctx: SandContext = {};
      const pulledPdf = await bridge.pullRemoteArtifact(ctx, {
        agentId: "agent-alpha",
        remotePath: "/workspace/build/architecture-report.pdf",
      });

      assert.equal(pulledPdf.safeBasename, "architecture-report.pdf");
      assert.equal(pulledPdf.mimeType, "application/pdf");
      assert.equal(pulledPdf.sizeBytes, SAMPLE_PDF_BYTES.byteLength);
      assert.equal(pulledPdf.sha256, sha256Hex(SAMPLE_PDF_BYTES));
      assert.equal(pulledPdf.workerId, "worker-b-01");
      assert.ok(pulledPdf.ingestedPath && fs.existsSync(pulledPdf.ingestedPath));
      assert.deepEqual(fs.readFileSync(pulledPdf.ingestedPath!), SAMPLE_PDF_BYTES);
      assert.ok(pulledPdf.blobPath && fs.existsSync(pulledPdf.blobPath));
      assert.deepEqual(fs.readFileSync(pulledPdf.blobPath!), SAMPLE_PDF_BYTES);
      assert.ok(pulledPdf.downloadUrl?.startsWith("http://127.0.0.1:28443/blobs/att-"));
      assert.equal(pulledPdf.attachmentRead.outcome, AttachmentReadOutcome.STORE);
      assert.equal(ingestedCalls.length, 1);

      // Test `createTranscriptAttachmentIngestor` drop-in hook for `SendMessage`
      const ingestHook = bridge.createTranscriptAttachmentIngestor({
        agentId: "agent-alpha",
        agentDir,
        ctx,
      });
      const localBrowserShotPath = await ingestHook("/tmp/.sand-browser/screenshot-01.png");
      assert.equal(fs.existsSync(localBrowserShotPath), true);
      assert.deepEqual(fs.readFileSync(localBrowserShotPath), TINY_PNG_BYTES);

      // Test `resolveAttachmentReads` for already-pulled & missing paths
      const resolvedReads = await bridge.resolveAttachmentReads(
        {
          agentId: "agent-alpha",
          paths: [
            pulledPdf.ingestedPath!,
            localBrowserShotPath,
            "/workspace/non-existent-artifact.zip",
          ],
        },
        ctx,
      );
      assert.equal(resolvedReads.reads.length, 3);
      assert.equal(resolvedReads.reads[0]!.outcome, AttachmentReadOutcome.STORE);
      assert.equal(resolvedReads.reads[0]!.contentType, "application/pdf");
      assert.equal(resolvedReads.reads[1]!.outcome, AttachmentReadOutcome.STORE);
      assert.equal(resolvedReads.reads[1]!.contentType, "image/png");
      assert.equal(resolvedReads.reads[2]!.outcome, AttachmentReadOutcome.NOT_IN_STORE);

      // Oversized artifact (> 2048 bytes) must fail with diagnostic `ARTIFACT_TOO_LARGE`
      await assert.rejects(
        () =>
          bridge.pullRemoteArtifact(ctx, {
            agentId: "agent-alpha",
            remotePath: "/home/box/huge-dump.bin",
          }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError &&
          err.bridgeCode === "ARTIFACT_TOO_LARGE" &&
          err.code === ConnectCode.ResourceExhausted &&
          err.message.includes("2048"),
      );

      // Illegal / sensitive remote artifact paths must be blocked BEFORE touching downloadFile
      const downloadsBeforeForbidden = remoteBox.downloadCalls.length;
      for (const illegalPath of [
        "/etc/shadow",
        "/run/sand-exec-peer-auth/token.sha256",
        "/workspace/../../etc/shadow",
        "/proc/self/environ",
        "relative/artifact.png",
        "",
      ]) {
        await assert.rejects(
          () =>
            bridge.pullRemoteArtifact(ctx, {
              agentId: "agent-alpha",
              remotePath: illegalPath,
            }),
          (err: unknown) =>
            err instanceof RemoteFileBridgeError &&
            (err.code === ConnectCode.PermissionDenied || err.code === ConnectCode.InvalidArgument),
          `Expected illegal remote artifact path "${illegalPath}" to be rejected`,
        );
      }
      assert.equal(
        remoteBox.downloadCalls.length,
        downloadsBeforeForbidden,
        "Forbidden paths must be rejected before invoking fileBox.downloadFile",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("3. performs SHA-256 content-hash incremental SkillStore pre-turn sync (initial upload -> 0-upload cache hit -> delta upload on update)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3t2-skills-"));
    try {
      const { remoteBox } = createTestPoolAndBox(tmpDir);
      const hostSkillsDir = path.join(tmpDir, "host-sand-root", "workflows");

      // Create 2 skills on Host-A, one with a companion Shell helper script
      const auditSkillDir = path.join(hostSkillsDir, "deploy-audit");
      const sqlSkillDir = path.join(hostSkillsDir, "sql-triage");
      fs.mkdirSync(auditSkillDir, { recursive: true });
      fs.mkdirSync(sqlSkillDir, { recursive: true });

      const initialAuditMd = [
        "---",
        "name: Deploy Audit",
        "description: Verify container release checksums",
        "---",
        "# Steps",
        "1. Run `./verify-release.sh` via Shell.",
        "",
      ].join("\n");
      const helperScript = "#!/usr/bin/env bash\nset -euo pipefail\necho 'release-ok-v1'\n";
      const sqlSkillMd = [
        "---",
        "name: SQL Triage",
        "description: Inspect slow queries safely",
        "---",
        "# Steps",
        "1. Check EXPLAIN QUERY PLAN.",
        "",
      ].join("\n");

      fs.writeFileSync(path.join(auditSkillDir, "SKILL.md"), initialAuditMd, "utf8");
      fs.writeFileSync(path.join(auditSkillDir, "verify-release.sh"), helperScript, "utf8");
      // `runs.json` is runtime metadata and must NOT be synced into remote skill folders
      fs.writeFileSync(path.join(auditSkillDir, "runs.json"), "[]", "utf8");
      fs.writeFileSync(path.join(sqlSkillDir, "SKILL.md"), sqlSkillMd, "utf8");

      const mockSkillStore: HostSkillStoreLike = {
        getLocation: () => hostSkillsDir,
        list: (): SkillStoreEntryLike[] => [
          {
            id: "deploy-audit",
            name: "Deploy Audit",
            filePath: path.join(auditSkillDir, "SKILL.md"),
            helperScripts: ["verify-release.sh"],
          },
          {
            id: "sql-triage",
            name: "SQL Triage",
            filePath: path.join(sqlSkillDir, "SKILL.md"),
          },
        ],
      };

      const bridge = new RemoteFileAndStoreBridge({
        fileBox: remoteBox,
        resolveSkillStore: () => mockSkillStore,
      });
      const ctx: SandContext = {};

      // Turn 1: Initial sync uploads all 3 skill files (excluding `runs.json`)
      const sync1 = await bridge.syncSkillsForAgent(ctx, { agentId: "agent-alpha" });
      assert.equal(sync1.workerId, "worker-b-01");
      assert.equal(sync1.uploadedPaths.length, 3);
      assert.equal(sync1.skippedPaths.length, 0);
      assert.equal(remoteBox.uploadCalls.length, 3);
      assert.equal(
        remoteBox.readSeededText("/home/box/.sand/workflows/deploy-audit/SKILL.md"),
        initialAuditMd,
      );
      assert.equal(
        remoteBox.readSeededText("/home/box/.sand/workflows/deploy-audit/verify-release.sh"),
        helperScript,
      );
      assert.equal(
        remoteBox.readSeededText("/home/box/.sand/workflows/sql-triage/SKILL.md"),
        sqlSkillMd,
      );
      assert.equal(
        remoteBox.files.has("/home/box/.sand/workflows/deploy-audit/runs.json"),
        false,
      );

      // Turn 2: Unchanged skills -> 0 `uploadFile` calls!
      const sync2 = await bridge.syncSkillsForAgent(ctx, { agentId: "agent-alpha" });
      assert.equal(sync2.libraryFingerprint, sync1.libraryFingerprint);
      assert.equal(sync2.uploadedPaths.length, 0);
      assert.equal(sync2.skippedPaths.length, 3);
      assert.equal(remoteBox.uploadCalls.length, 3, "Unchanged SkillStore must trigger 0 uploads");

      // Turn 3: Update ONLY `deploy-audit/SKILL.md` -> exactly 1 delta `uploadFile` call!
      const updatedAuditMd = initialAuditMd.replace(
        "1. Run `./verify-release.sh` via Shell.",
        "1. Run `./verify-release.sh --strict` via Shell.",
      );
      fs.writeFileSync(path.join(auditSkillDir, "SKILL.md"), updatedAuditMd, "utf8");

      const sync3 = await bridge.syncSkillsForAgent(ctx, { agentId: "agent-alpha" });
      assert.notEqual(sync3.libraryFingerprint, sync1.libraryFingerprint);
      assert.deepEqual(sync3.uploadedPaths, ["/home/box/.sand/workflows/deploy-audit/SKILL.md"]);
      assert.equal(sync3.skippedPaths.length, 2);
      assert.equal(remoteBox.uploadCalls.length, 4, "Expected only 1 delta uploadFile call");
      assert.equal(
        remoteBox.readSeededText("/home/box/.sand/workflows/deploy-audit/SKILL.md"),
        updatedAuditMd,
      );

      // Turn 4: Worker recreate / cache invalidation -> re-syncs cleanly
      bridge.invalidateSkillSyncCache("worker-b-01");
      const sync4 = await bridge.syncSkillsForAgent(ctx, { agentId: "agent-alpha" });
      assert.equal(sync4.uploadedPaths.length, 3);
      assert.equal(remoteBox.uploadCalls.length, 7);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. serves AgentStoreService (/cursor/stores) reads & directory listings over :1337 while blocking 100% of .., absolute path, and symlink escapes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3t2-store-"));
    try {
      const { pool, remoteBox } = createTestPoolAndBox(tmpDir);
      const cfg = loadOpenGrokBotConfig({
        DATA_DIR: path.join(tmpDir, "data"),
        JWT_SECRET: "m3-t2-agent-store-jwt-secret-key-11223344",
        PUBLIC_BASE_URL: "http://127.0.0.1:28443",
      });

      // Seed valid `/cursor/stores` hierarchy and sensitive container secrets
      remoteBox.seedFile("/cursor/stores/home/README.md", "# Agent Home Store\nReady.\n", 1700000100000);
      remoteBox.seedFile(
        "/cursor/stores/home/reports/q1-metrics.json",
        JSON.stringify({ ok: true, q1: 99.95 }),
        1700000200000,
      );
      remoteBox.seedFile(
        "/cursor/stores/home/reports/q2-metrics.json",
        JSON.stringify({ ok: true, q2: 99.98 }),
        1700000300000,
      );
      remoteBox.seedFile("/etc/passwd", "root:x:0:0:root:/root:/bin/bash\n");
      remoteBox.seedFile("/etc/shadow", "root:$6$rounds=5000$secret:19000:0:99999:7:::\n");
      remoteBox.seedFile(
        "/run/sand-exec-peer-auth/token.sha256",
        "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08\n",
      );

      const bridge = new RemoteFileAndStoreBridge({
        fileBox: remoteBox,
        config: cfg,
        defaultStoreAgentId: "agent-alpha",
      });
      const handlers = bridge.createAgentStoreServiceHandlers();

      // 4a. Normal `ListAgentStoreDirectory` (directory page & flat store modes + ETag notModified)
      const rootList = await handlers.ListAgentStoreDirectory({
        storeId: "home",
        relativePath: "",
      });
      assert.equal(rootList.mode, StoreDirectoryListingMode.DIRECTORY_PAGE);
      assert.equal(rootList.listingComplete, true);
      assert.deepEqual(
        rootList.files.map((f) => f.relPath),
        ["README.md"],
      );
      assert.deepEqual(rootList.subdirs, ["reports"]);

      // Conditional `ifVersionEqual` cache hit
      const cachedList = await handlers.ListAgentStoreDirectory({
        storeId: "home",
        relativePath: "",
        ifVersionEqual: rootList.version,
      });
      assert.equal(cachedList.notModified, true);

      // Complete flat store recursive listing + pagination
      const flatPage1 = await handlers.ListAgentStoreDirectory({
        storeId: "home",
        preferCompleteFlatStore: true,
        pageSize: 2,
      });
      assert.equal(flatPage1.mode, StoreDirectoryListingMode.FLAT_STORE_PAGE);
      assert.equal(flatPage1.listingComplete, false);
      assert.deepEqual(
        flatPage1.files.map((f) => f.relPath),
        ["README.md", "reports/q1-metrics.json"],
      );
      const flatPage2 = await handlers.ListAgentStoreDirectory({
        storeId: "home",
        preferCompleteFlatStore: true,
        pageSize: 2,
        pageToken: flatPage1.nextPageToken,
      });
      assert.equal(flatPage2.listingComplete, true);
      assert.deepEqual(
        flatPage2.files.map((f) => f.relPath),
        ["reports/q2-metrics.json"],
      );

      // 4b. Normal `ReadAgentStoreFile` + `contentByteLimit` truncation + `PresignAgentStoreReads`
      const readmeRes = await handlers.ReadAgentStoreFile({
        storeId: "home",
        relativePath: "README.md",
      });
      assert.equal(readmeRes.content, "# Agent Home Store\nReady.\n");
      assert.equal(readmeRes.contentTruncated, false);
      assert.equal(readmeRes.documentOwnerView.visibility, StoreDocumentVisibility.PRIVATE);

      const truncatedRes = await handlers.ReadAgentStoreFile({
        storeId: "home",
        relativePath: "README.md",
        contentByteLimit: 18,
      });
      assert.equal(truncatedRes.content, "# Agent Home Store");
      assert.equal(truncatedRes.contentTruncated, true);

      const presignedReads = await handlers.PresignAgentStoreReads({
        storeId: "home",
        relPaths: ["reports/q1-metrics.json"],
      });
      assert.equal(presignedReads.instructions.length, 1);
      assert.ok(presignedReads.instructions[0]!.url.includes("/blobs/att-"));

      // 4c. Minimal `:1337` `IRemoteFileBox` fallback via `lsExecutorResource` (no `listDirectory` hook)
      const pureFileBox: IRemoteFileBox = {
        isAvailable: async () => true,
        resolveWorkerForAgent: (id) => pool.resolveWorkerForAgent(id),
        uploadFile: async (c, a, p, d) => remoteBox.uploadFile(c, a, p, d),
        downloadFile: async (c, a, p, o) => remoteBox.downloadFile(c, a, p, o),
        ensureReady: async () => ({
          boxId: "worker-b-01",
          resourceAccessor: {
            get: <T>(key: ExecutorResourceKey<T>): T => {
              if (key === portedCore.lsExecutorResource) {
                return {
                  execute: async (_c: SandContext, args: { path: string }) => ({
                    result: {
                      case: "success",
                      value: {
                        directoryTreeRoot: {
                          absPath: args.path,
                          childrenDirs: [{ absPath: `${args.path}/reports` }],
                          childrenFiles: [{ name: "README.md" }],
                        },
                      },
                    },
                  }),
                } as unknown as T;
              }
              return undefined as unknown as T;
            },
          },
        }),
      };
      const pureBridge = new RemoteFileAndStoreBridge({
        fileBox: pureFileBox,
        defaultStoreAgentId: "agent-alpha",
      });
      const lsFallbackRes = await pureBridge.listAgentStoreDirectory(
        {},
        { storeId: "home", relativePath: "" },
      );
      assert.deepEqual(
        lsFallbackRes.files.map((f) => f.relPath),
        ["README.md"],
      );
      assert.deepEqual(lsFallbackRes.subdirs, ["reports"]);

      // 4d. 100% Path Traversal & Escape Rejection (`..`, backslashes, absolute paths, NUL bytes)
      const traversalAttacks: Array<{ storeId?: string; relativePath: string }> = [
        { storeId: "home", relativePath: "../etc/passwd" },
        { storeId: "home", relativePath: "../../etc/passwd" },
        { storeId: "home", relativePath: "../../etc/shadow" },
        { storeId: "home", relativePath: "..\\..\\etc\\passwd" },
        { storeId: "home", relativePath: "/run/sand-exec-peer-auth/token.sha256" },
        { storeId: "", relativePath: "/run/sand-exec-peer-auth/token.sha256" },
        { storeId: "", relativePath: "/etc/shadow" },
        { storeId: "home", relativePath: "reports/../../../../run/sand-exec-peer-auth/token.sha256" },
        { storeId: "../etc", relativePath: "passwd" },
        { storeId: "..", relativePath: "etc/passwd" },
        { storeId: "home", relativePath: "README.md\u0000.md" },
      ];

      for (const attack of traversalAttacks) {
        await assert.rejects(
          () => handlers.ReadAgentStoreFile(attack),
          (err: unknown) =>
            err instanceof RemoteFileBridgeError &&
            (err.code === ConnectCode.PermissionDenied || err.code === ConnectCode.InvalidArgument),
          `ReadAgentStoreFile must block traversal ${JSON.stringify(attack)}`,
        );
        await assert.rejects(
          () => handlers.ListAgentStoreDirectory(attack),
          (err: unknown) =>
            err instanceof RemoteFileBridgeError &&
            (err.code === ConnectCode.PermissionDenied || err.code === ConnectCode.InvalidArgument),
          `ListAgentStoreDirectory must block traversal ${JSON.stringify(attack)}`,
        );
      }

      // Verify `resolveConfinedAgentStorePath` guarantees `/cursor/stores/` prefix
      const resolvedOk = resolveConfinedAgentStorePath({
        storeId: "home",
        relativePath: "reports/q1-metrics.json",
      });
      assert.equal(resolvedOk.boxPath, `${AGENT_STORE_MOUNT_ROOT}/home/reports/q1-metrics.json`);
      assert.ok(resolvedOk.boxPath.startsWith(`${AGENT_STORE_MOUNT_ROOT}/`));

      assert.throws(() => resolveConfinedRemoteArtifactPath("/run/sand-exec-peer-auth/token.sha256"));

      // 4e. Symlink escape inside `/cursor/stores/home/*` -> `/run/sand-exec-peer-auth/token.sha256` & `/etc/shadow`
      remoteBox.seedSymlink(
        "/cursor/stores/home/evil-peer-token",
        "/run/sand-exec-peer-auth/token.sha256",
      );
      remoteBox.seedSymlink("/cursor/stores/home/evil-shadow", "../../../../etc/shadow");

      for (const evilRel of ["evil-peer-token", "evil-shadow"]) {
        await assert.rejects(
          () =>
            handlers.ReadAgentStoreFile({
              storeId: "home",
              relativePath: evilRel,
            }),
          (err: unknown) =>
            err instanceof RemoteFileBridgeError &&
            err.bridgeCode === "STORE_SYMLINK_ESCAPE" &&
            err.code === ConnectCode.PermissionDenied,
          `Symlink escape "${evilRel}" must be rejected with PermissionDenied`,
        );
      }

      await assert.rejects(
        () =>
          handlers.ListAgentStoreDirectory({
            storeId: "home",
            relativePath: "",
          }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError &&
          err.bridgeCode === "STORE_SYMLINK_ESCAPE" &&
          err.code === ConnectCode.PermissionDenied,
        "Directory listing containing an escaping symlink must reject with PermissionDenied",
      );

      // 4f. Read-only enforcement on mutation RPCs
      await assert.rejects(
        () => handlers.WriteAgentStoreDocument({ storeId: "home", documentId: "doc.md", source: "x" }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError &&
          err.bridgeCode === "STORE_READ_ONLY" &&
          err.code === ConnectCode.PermissionDenied,
      );
      await assert.rejects(
        () => handlers.PresignAgentStoreWrites({ storeId: "home", relPaths: ["doc.md"] }),
        (err: unknown) =>
          err instanceof RemoteFileBridgeError &&
          err.bridgeCode === "STORE_READ_ONLY" &&
          err.code === ConnectCode.PermissionDenied,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("4b. enforces adversarial security confinement for P0-SEC-1 (SendGrokBotUserMessage localPath staging), P0-SEC-2 (ReadChunk/ResolveReads realpath & single-host tenant RBAC), and P2-SEC-1 (uploadToken & /blobs/* tenant ownership)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3-sec-fix-"));
    let mockOpenAI: http.Server | undefined;
    let sandboxSvc: RunningOpenGrokBotService | undefined;
    let singleHostSvc: RunningOpenGrokBotService | undefined;

    const mintTenantJwt = (jwtSecret: string, userId: number): string => {
      const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
        "base64url",
      );
      const nowSec = Math.floor(Date.now() / 1000);
      const payload = Buffer.from(
        JSON.stringify({
          userId,
          sub: `github|tenant_${userId}`,
          auth_id: `github|tenant_${userId}`,
          email: `tenant${userId}@local.internal`,
          iat: nowSec,
          exp: nowSec + 3600,
        }),
        "utf8",
      ).toString("base64url");
      const sig = crypto
        .createHmac("sha256", jwtSecret)
        .update(`${header}.${payload}`, "utf8")
        .digest("base64url");
      return `${header}.${payload}.${sig}`;
    };

    const callRpc = async (
      baseUrl: string,
      rpcPath: string,
      body: Record<string, unknown>,
      token: string,
    ): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${baseUrl}/${rpcPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const txt = await res.text();
      return { status: res.status, data: (txt ? JSON.parse(txt) : {}) as Record<string, any> };
    };

    try {
      // Spin up minimal mock OpenAI endpoint so legitimate turns settle cleanly without external network
      mockOpenAI = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-sec",
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { content: "NONE" }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
      await new Promise<void>((resolve) => mockOpenAI!.listen(0, "127.0.0.1", () => resolve()));
      const openAiPort = (mockOpenAI.address() as AddressInfo).port;

      const dataDir = path.join(tmpRoot, "sandbox-data");
      const cfg = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: dataDir,
        ADMIN_LOGIN_PASSWORD: "sec-admin-password",
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: `http://127.0.0.1:${openAiPort}/v1`,
        OPENAI_API_KEY: "sk-sec-test",
        OPENAI_MODEL: "gpt-4.1",
      });

      const workerPool = new WorkerPoolRegistry(cfg, {
        inMemory: true,
        workers: [
          {
            workerId: "worker-sec-a",
            host: "10.99.0.1",
            execPort: 1337,
            windowRouterPort: 1339,
            gatewayPort: 1340,
            vncPort: 6080,
            forkVncPort: 6081,
          },
          {
            workerId: "worker-sec-b",
            host: "10.99.0.2",
            execPort: 1337,
            windowRouterPort: 1339,
            gatewayPort: 1340,
            vncPort: 6080,
            forkVncPort: 6081,
          },
        ],
      });
      const remoteBox = new ZeroSharedDiskMemoryFileBox(workerPool);

      sandboxSvc = await bootOpenGrokBotService(cfg, {
        workerPool,
        fileBox: remoteBox,
        userComputerHeartbeatMs: 300,
        watchOptions: { heartbeatIntervalMs: 400 },
      });

      const baseUrl = sandboxSvc.listenUrl;
      const jwtSecretKeyPath = path.join(dataDir, ".jwt-secret.key");
      // Ensure `.jwt-secret.key`, `auth.db`, and `transcript-ledger.db` exist on Host-A disk
      if (!fs.existsSync(jwtSecretKeyPath)) {
        fs.writeFileSync(jwtSecretKeyPath, sandboxSvc.config.jwtSecret, { mode: 0o600 });
      }
      const authDbPath = path.join(dataDir, "auth.db");
      const ledgerDbPath = path.join(dataDir, "transcript-ledger.db");
      assert.equal(fs.existsSync(jwtSecretKeyPath), true);
      assert.equal(fs.existsSync(authDbPath), true);
      assert.equal(fs.existsSync(ledgerDbPath), true);

      const jwtTenantA = mintTenantJwt(sandboxSvc.config.jwtSecret, 1);
      const jwtTenantB = mintTenantJwt(sandboxSvc.config.jwtSecret, 2);

      // Tenant A (userId=1) creates Agent A; Tenant B (userId=2) creates Agent B
      const createA = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Tenant A Bot" },
        jwtTenantA,
      );
      assert.equal(createA.status, 200);
      const agentAId = String(createA.data.agent.agentId || createA.data.agent.id);

      const createB = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Tenant B Bot" },
        jwtTenantB,
      );
      assert.equal(createB.status, 200);
      const agentBId = String(createB.data.agent.agentId || createB.data.agent.id);

      const tm = sandboxSvc.host.sandHost.transcript as any;
      const ownAgentDir: string =
        typeof tm?.sessionStore?.getAgentDir === "function"
          ? tm.sessionStore.getAgentDir(agentAId)
          : path.join(sandboxSvc.config.cursorScratchDir, "agents", agentAId);
      const otherAgentDir: string =
        typeof tm?.sessionStore?.getAgentDir === "function"
          ? tm.sessionStore.getAgentDir(agentBId)
          : path.join(sandboxSvc.config.cursorScratchDir, "agents", agentBId);

      // Ensure `store.db` exists inside both agent directories, plus legitimate & cross-tenant attachments + symlink escape
      fs.mkdirSync(path.join(ownAgentDir, "attachments"), { recursive: true });
      fs.mkdirSync(path.join(ownAgentDir, "assets"), { recursive: true });
      fs.mkdirSync(path.join(otherAgentDir, "attachments"), { recursive: true });
      if (!fs.existsSync(path.join(ownAgentDir, "store.db"))) {
        fs.writeFileSync(path.join(ownAgentDir, "store.db"), "SQLITE_OWN_STORE_SECRET");
      }
      if (!fs.existsSync(path.join(otherAgentDir, "store.db"))) {
        fs.writeFileSync(path.join(otherAgentDir, "store.db"), "SQLITE_OTHER_STORE_SECRET");
      }

      const legitOwnPdfPath = path.join(ownAgentDir, "attachments", "legit-report.pdf");
      fs.writeFileSync(legitOwnPdfPath, SAMPLE_PDF_BYTES);

      const otherTenantSecretTxt = path.join(otherAgentDir, "attachments", "secret.txt");
      fs.writeFileSync(otherTenantSecretTxt, "TENANT_B_TOP_SECRET_NOTES", "utf8");
      const otherTenantSecretPdf = path.join(otherAgentDir, "attachments", "secret.pdf");
      fs.writeFileSync(otherTenantSecretPdf, SAMPLE_PDF_BYTES);

      const evilSymlinkPasswd = path.join(ownAgentDir, "attachments", "evil-symlink.pdf");
      fs.symlinkSync("/etc/passwd", evilSymlinkPasswd);
      const evilSymlinkJwt = path.join(ownAgentDir, "assets", "jwt-symlink.bin");
      fs.symlinkSync(jwtSecretKeyPath, evilSymlinkJwt);

      // =======================================================================
      // Attack 1 (`P0-SEC-1`): `SendGrokBotUserMessage` untrusted Host-A `attachmentPaths`
      // =======================================================================
      const uploadsCountBeforeAttack1 = remoteBox.uploadCalls.length;

      // Batch attack with all 4 required forbidden vectors at once
      const batchAttack1 = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: agentAId,
          messageId: "msg-sec1-batch",
          text: "Exfiltrate Host-A files into sandbox",
          attachmentPaths: [
            "/etc/passwd",
            jwtSecretKeyPath,
            authDbPath,
            otherTenantSecretTxt,
          ],
        },
        jwtTenantA,
      );
      assert.equal(batchAttack1.status, 403, `Expected 403 on batch Attack 1, got ${JSON.stringify(batchAttack1)}`);
      assert.equal(batchAttack1.data.code, "permission_denied");

      // Individual vector probes (including box alias cross-agent, store.db, and symlink escape)
      const individualAttack1Vectors = [
        "/etc/passwd",
        jwtSecretKeyPath,
        authDbPath,
        ledgerDbPath,
        otherTenantSecretTxt,
        `/home/box/agent-data/agents/${agentBId}/attachments/secret.txt`,
        `file:///home/box/agent-data/agents/${agentBId}/attachments/secret.txt`,
        path.join(ownAgentDir, "store.db"),
        evilSymlinkPasswd,
        evilSymlinkJwt,
      ];
      for (let idx = 0; idx < individualAttack1Vectors.length; idx++) {
        const badAttPath = individualAttack1Vectors[idx]!;
        const res = await callRpc(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: agentAId,
            messageId: `msg-sec1-single-${idx}`,
            text: "Probe single vector",
            attachmentPaths: [badAttPath],
          },
          jwtTenantA,
        );
        assert.equal(
          res.status,
          403,
          `Expected 403 PermissionDenied for SendGrokBotUserMessage attachmentPath="${badAttPath}", got ${res.status}: ${JSON.stringify(res.data)}`,
        );
        assert.equal(res.data.code, "permission_denied");
      }

      // Defense-in-depth direct `RemoteFileAndStoreBridge.stageUserAttachment` localPath probes
      for (const badLocal of ["/etc/passwd", jwtSecretKeyPath, authDbPath, otherTenantSecretTxt, evilSymlinkPasswd]) {
        await assert.rejects(
          () =>
            sandboxSvc!.fileBridge!.stageUserAttachment(
              {},
              {
                agentId: agentAId,
                messageId: "msg-bridge-direct-attack",
                fileName: "exfil.bin",
                localPath: badLocal,
              },
            ),
          (err: unknown) =>
            err instanceof RemoteFileBridgeError && err.code === ConnectCode.PermissionDenied,
          `Direct stageUserAttachment must reject localPath="${badLocal}" with PermissionDenied`,
        );
      }

      // Zero sensitive files staged into remote sandbox `/tmp/ogbs-uploads`
      assert.equal(remoteBox.uploadCalls.length, uploadsCountBeforeAttack1);
      const stagedRemoteKeys = [...remoteBox.files.keys()].filter((k) =>
        k.startsWith("/tmp/ogbs-uploads"),
      );
      assert.deepEqual(stagedRemoteKeys, []);

      // =======================================================================
      // Attack 2 (`P0-SEC-2`): `ReadGrokBotAgentAttachmentChunk` & `ResolveGrokBotAttachmentReads`
      // =======================================================================
      const blobsDir = path.join(dataDir, "blobs");
      const blobsBeforeAttack2 = fs.existsSync(blobsDir)
        ? fs.readdirSync(blobsDir).filter((f) => !f.startsWith("."))
        : [];

      const attack2ForbiddenPaths = [
        jwtSecretKeyPath,
        authDbPath,
        ledgerDbPath,
        path.join(ownAgentDir, "store.db"),
        path.join(otherAgentDir, "store.db"),
        otherTenantSecretPdf,
        `/home/box/agent-data/agents/${agentBId}/attachments/secret.pdf`,
        `file:///home/box/agent-data/agents/${agentBId}/attachments/secret.pdf`,
        evilSymlinkPasswd,
        evilSymlinkJwt,
        "/etc/passwd",
      ];

      for (const forbiddenPath of attack2ForbiddenPaths) {
        const chunkRes = await callRpc(
          baseUrl,
          "aiserver.v1.GrokBotService/ReadGrokBotAgentAttachmentChunk",
          { path: forbiddenPath, offset: "0", length: 4096 },
          jwtTenantA,
        );
        assert.equal(
          chunkRes.status,
          403,
          `ReadGrokBotAgentAttachmentChunk must reject "${forbiddenPath}" with 403, got ${chunkRes.status}: ${JSON.stringify(chunkRes.data)}`,
        );
        assert.equal(chunkRes.data.code, "permission_denied");
        assert.equal(chunkRes.data.data, undefined, "0 bytes may be leaked in error payload");

        const resolveRes = await callRpc(
          baseUrl,
          "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
          { agentId: agentAId, paths: [forbiddenPath] },
          jwtTenantA,
        );
        assert.equal(
          resolveRes.status,
          403,
          `ResolveGrokBotAttachmentReads must reject "${forbiddenPath}" with 403, got ${resolveRes.status}: ${JSON.stringify(resolveRes.data)}`,
        );
        assert.equal(resolveRes.data.code, "permission_denied");
      }

      // Cross-tenant `ResolveGrokBotAttachmentReads` passing `agentId: agentBId` with Tenant A's JWT -> 403
      const crossAgentResolve = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
        { agentId: agentBId, paths: [otherTenantSecretPdf] },
        jwtTenantA,
      );
      assert.equal(crossAgentResolve.status, 403);
      assert.equal(crossAgentResolve.data.code, "permission_denied");

      const blobsAfterAttack2 = fs.existsSync(blobsDir)
        ? fs.readdirSync(blobsDir).filter((f) => !f.startsWith("."))
        : [];
      assert.deepEqual(
        blobsAfterAttack2,
        blobsBeforeAttack2,
        "Zero blobs may be written during rejected ResolveGrokBotAttachmentReads probes",
      );

      // Positive regression check: Tenant A reading its OWN legitimate attachment works 100%
      const legitChunkRes = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/ReadGrokBotAgentAttachmentChunk",
        {
          path: `file:///home/box/agent-data/agents/${agentAId}/attachments/legit-report.pdf`,
          offset: "0",
          length: 1024,
        },
        jwtTenantA,
      );
      assert.equal(legitChunkRes.status, 200);
      assert.deepEqual(Buffer.from(legitChunkRes.data.data, "base64"), SAMPLE_PDF_BYTES);

      const legitResolveRes = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
        {
          agentId: agentAId,
          paths: [`file:///home/box/agent-data/agents/${agentAId}/attachments/legit-report.pdf`],
        },
        jwtTenantA,
      );
      assert.equal(legitResolveRes.status, 200);
      const signedAttUrl = String(legitResolveRes.data.reads[0]?.url ?? "");
      assert.ok(signedAttUrl.includes("/blobs/att-"));
      const fetchSignedAtt = await fetch(signedAttUrl);
      assert.equal(fetchSignedAtt.status, 200);
      assert.deepEqual(Buffer.from(await fetchSignedAtt.arrayBuffer()), SAMPLE_PDF_BYTES);

      // =======================================================================
      // Attack 3 (`P2-SEC-1`): `CompleteGrokBotAttachmentUpload` & `/blobs/<key>` tenant binding
      // =======================================================================
      const tenantASecretBytes = Buffer.from("TENANT_A_CONFIDENTIAL_UPLOAD_2027", "utf8");
      const beginA = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/BeginGrokBotAttachmentUpload",
        {
          agentId: agentAId,
          fileName: "tenant-a-private.txt",
          sizeBytes: String(tenantASecretBytes.byteLength),
        },
        jwtTenantA,
      );
      assert.equal(beginA.status, 200);
      const uploadTokenA = String(beginA.data.uploadToken);
      const putUrlA = String(beginA.data.put.url);

      const putResA = await fetch(putUrlA, { method: "PUT", body: tenantASecretBytes });
      assert.equal(putResA.status, 200);

      // Tenant B attempts to hijack Tenant A's `uploadToken` via `CompleteGrokBotAttachmentUpload` & `Abort` -> 403!
      const hijackCompleteBefore = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/CompleteGrokBotAttachmentUpload",
        { uploadToken: uploadTokenA },
        jwtTenantB,
      );
      assert.equal(hijackCompleteBefore.status, 403);
      assert.equal(hijackCompleteBefore.data.code, "permission_denied");

      const hijackAbort = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/AbortGrokBotAttachmentUpload",
        { uploadToken: uploadTokenA },
        jwtTenantB,
      );
      assert.equal(hijackAbort.status, 403);
      assert.equal(hijackAbort.data.code, "permission_denied");

      // Tenant A legitimately completes its own upload -> 200 OK
      const completeA = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/CompleteGrokBotAttachmentUpload",
        { uploadToken: uploadTokenA },
        jwtTenantA,
      );
      assert.equal(completeA.status, 200);
      const tenantABlobAlias = String(completeA.data.alias);
      assert.equal(tenantABlobAlias, `/blobs/${uploadTokenA}`);

      // Tenant B still cannot hijack completed `uploadTokenA` via `CompleteGrokBotAttachmentUpload` or `SendGrokBotUserMessage`
      const hijackCompleteAfter = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/CompleteGrokBotAttachmentUpload",
        { uploadToken: uploadTokenA },
        jwtTenantB,
      );
      assert.equal(hijackCompleteAfter.status, 403);

      for (const stolenRef of [uploadTokenA, tenantABlobAlias]) {
        const stealInSend = await callRpc(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: agentBId,
            messageId: `msg-steal-${stolenRef.replace(/[^a-z0-9]/gi, "_")}`,
            text: "Try attaching Tenant A upload",
            attachmentPaths: [stolenRef],
          },
          jwtTenantB,
        );
        assert.equal(stealInSend.status, 403);
        assert.equal(stealInSend.data.code, "permission_denied");
      }

      // Tenant B direct Bearer JWT requests to `GET /blobs/<Tenant A upl-*>` and `GET /blobs/<Tenant A att-*>` -> 403 Forbidden!
      const tenantAAttKey = decodeURIComponent(
        new URL(signedAttUrl).pathname.slice("/blobs/".length),
      );
      for (const protectedKey of [uploadTokenA, tenantAAttKey]) {
        const crossGet = await fetch(`${baseUrl}/blobs/${encodeURIComponent(protectedKey)}`, {
          headers: { Authorization: `Bearer ${jwtTenantB}` },
        });
        assert.equal(crossGet.status, 403, `Expected 403 for Tenant B GET /blobs/${protectedKey}`);

        const crossHead = await fetch(`${baseUrl}/blobs/${encodeURIComponent(protectedKey)}`, {
          method: "HEAD",
          headers: { Authorization: `Bearer ${jwtTenantB}` },
        });
        assert.equal(crossHead.status, 403, `Expected 403 for Tenant B HEAD /blobs/${protectedKey}`);

        const crossPut = await fetch(`${baseUrl}/blobs/${encodeURIComponent(protectedKey)}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${jwtTenantB}` },
          body: "OVERWRITE_ATTEMPT",
        });
        assert.equal(crossPut.status, 403, `Expected 403 for Tenant B PUT /blobs/${protectedKey}`);
      }

      // Direct access to `/blobs/.blob-owners.json` (raw & URL-encoded) -> 100% 403 Forbidden!
      for (const hiddenTarget of [
        "/blobs/.blob-owners.json",
        "/blobs/%2eblob-owners.json",
        "/blobs/.jwt-secret.key",
      ]) {
        for (const hdrs of [
          { Authorization: `Bearer ${jwtTenantB}` },
          { Authorization: `Bearer ${jwtTenantA}` },
          {},
        ]) {
          const dotRes = await fetch(`${baseUrl}${hiddenTarget}`, {
            headers: hdrs as Record<string, string>,
          });
          assert.equal(
            dotRes.status,
            403,
            `Expected 403 Forbidden on ${hiddenTarget}, got ${dotRes.status}`,
          );
        }
      }

      // Positive check: Tenant A Bearer GET on its own blob succeeds 200 OK, and Tenant A staging its own upload succeeds!
      const ownerBearerGet = await fetch(`${baseUrl}${tenantABlobAlias}`, {
        headers: { Authorization: `Bearer ${jwtTenantA}` },
      });
      assert.equal(ownerBearerGet.status, 200);
      assert.deepEqual(Buffer.from(await ownerBearerGet.arrayBuffer()), tenantASecretBytes);

      const legitSendA = await callRpc(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: agentAId,
          messageId: "msg-legit-stage-a",
          text: "Process my legitimate uploaded attachment",
          attachmentPaths: [
            tenantABlobAlias,
            `file:///home/box/agent-data/agents/${agentAId}/attachments/legit-report.pdf`,
          ],
        },
        jwtTenantA,
      );
      assert.equal(legitSendA.status, 200);
      assert.equal(
        remoteBox.readSeededText(
          `/tmp/ogbs-uploads/${agentAId}/msg-legit-stage-a/tenant-a-private.txt`,
        ),
        tenantASecretBytes.toString("utf8"),
      );

      // =======================================================================
      // Single-host mode (`workerPool` disabled) cross-tenant check (`P0-SEC-2`)
      // =======================================================================
      const singleHostDataDir = path.join(tmpRoot, "single-host-data");
      const singleCfg = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: singleHostDataDir,
        ADMIN_LOGIN_PASSWORD: "single-host-pass",
      });
      assert.equal(singleCfg.sandboxEnabled, false);
      singleHostSvc = await bootOpenGrokBotService(singleCfg, {
        userComputerHeartbeatMs: 300,
        watchOptions: { heartbeatIntervalMs: 400 },
      });
      assert.equal(singleHostSvc.workerPool.isEnabled(), false);

      const singleJwtA = mintTenantJwt(singleHostSvc.config.jwtSecret, 1);
      const singleJwtB = mintTenantJwt(singleHostSvc.config.jwtSecret, 2);

      const singleCreateA = await callRpc(
        singleHostSvc.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "SingleHost Tenant A" },
        singleJwtA,
      );
      assert.equal(singleCreateA.status, 200);
      const singleAgentAId = String(
        singleCreateA.data.agent.agentId || singleCreateA.data.agent.id,
      );
      const singleTm = singleHostSvc.host.sandHost.transcript as any;
      const singleAgentADir: string =
        typeof singleTm?.sessionStore?.getAgentDir === "function"
          ? singleTm.sessionStore.getAgentDir(singleAgentAId)
          : path.join(singleHostSvc.config.cursorScratchDir, "agents", singleAgentAId);
      fs.mkdirSync(path.join(singleAgentADir, "attachments"), { recursive: true });
      const singleSecretPdf = path.join(singleAgentADir, "attachments", "owner-only.pdf");
      fs.writeFileSync(singleSecretPdf, SAMPLE_PDF_BYTES);

      // Even with `workerPool.isEnabled() === false`, Tenant B must get 403 PermissionDenied on Tenant A's agent attachments!
      const singleCrossChunk = await callRpc(
        singleHostSvc.listenUrl,
        "aiserver.v1.GrokBotService/ReadGrokBotAgentAttachmentChunk",
        { path: singleSecretPdf, offset: "0", length: 512 },
        singleJwtB,
      );
      assert.equal(singleCrossChunk.status, 403);
      assert.equal(singleCrossChunk.data.code, "permission_denied");

      const singleCrossResolve = await callRpc(
        singleHostSvc.listenUrl,
        "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
        { agentId: singleAgentAId, paths: [singleSecretPdf] },
        singleJwtB,
      );
      assert.equal(singleCrossResolve.status, 403);
      assert.equal(singleCrossResolve.data.code, "permission_denied");

      // And Tenant A itself STILL cannot read `single-host-data/auth.db` or `singleAgentADir/store.db` in single-host mode!
      for (const badSinglePath of [
        path.join(singleHostDataDir, "auth.db"),
        path.join(singleAgentADir, "store.db"),
      ]) {
        const r1 = await callRpc(
          singleHostSvc.listenUrl,
          "aiserver.v1.GrokBotService/ReadGrokBotAgentAttachmentChunk",
          { path: badSinglePath, offset: "0", length: 512 },
          singleJwtA,
        );
        assert.equal(r1.status, 403);
        const r2 = await callRpc(
          singleHostSvc.listenUrl,
          "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
          { agentId: singleAgentAId, paths: [badSinglePath] },
          singleJwtA,
        );
        assert.equal(r2.status, 403);
      }
    } finally {
      await singleHostSvc?.shutdown();
      await sandboxSvc?.shutdown();
      if (mockOpenAI) {
        mockOpenAI.closeAllConnections?.();
        await new Promise<void>((resolve) => mockOpenAI!.close(() => resolve()));
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("5. boots OpenGrokBotService with RemoteFileAndStoreBridge (cross-host upload staging + remote artifact pull) and captures real Grok Bot 1.17.0 desktop client screenshot on isolated Xvfb (135..161)", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );
    assert.equal(inferMimeType("audit.pdf", SAMPLE_PDF_BYTES), "application/pdf");

    const ADMIN_PASSWORD = "m3-t2-bridge-password";
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3t2-e2e-"));

    let mockOpenAIServer: http.Server | undefined;
    let service: RunningOpenGrokBotService | undefined;
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    // Dedicated M3-T2 Xvfb display range strictly confined to 135..161
    const displayNum = findFreeDisplay(135, 161);
    assert.ok(
      displayNum >= 135 && displayNum <= 161,
      `M3-T2 Xvfb display must be within 135..161, got :${displayNum}`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m3t2-ui-${displayNum}-`);

    try {
      // 1. Start local mock OpenAI SSE server on an unreserved ephemeral port
      let activeTurnHandler:
        | ((messages: OpenAIChatRequestMessage[], res: http.ServerResponse) => Promise<void>)
        | undefined;

      let openAiPort = 0;
      for (let attempt = 0; attempt < 8; attempt++) {
        const srv = http.createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
              model?: string;
              messages?: OpenAIChatRequestMessage[];
              tools?: unknown[];
            };
            const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
            if (!hasTools) {
              res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
              });
              res.write(
                `data: ${JSON.stringify({
                  id: `chatcmpl-aux-${Date.now()}`,
                  model: parsed.model || "gpt-4.1",
                  choices: [{ index: 0, delta: { content: "NONE" }, finish_reason: "stop" }],
                })}\n\n`,
              );
              res.write("data: [DONE]\n\n");
              res.end();
              return;
            }
            if (activeTurnHandler) {
              void activeTurnHandler(parsed.messages ?? [], res);
            } else {
              res.writeHead(500);
              res.end();
            }
          });
        });
        await new Promise<void>((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(0, "127.0.0.1", () => resolve());
        });
        const p = (srv.address() as AddressInfo).port;
        if (RESERVED_HOST_PORTS.has(p)) {
          await new Promise<void>((resolve) => srv.close(() => resolve()));
          continue;
        }
        mockOpenAIServer = srv;
        openAiPort = p;
        break;
      }
      assert.ok(openAiPort > 0);

      // 2. Boot real OpenGrokBotService on 127.0.0.1:0
      const dataDir = path.join(tmpRoot, "service-data");
      const cfg = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: dataDir,
        ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: `http://127.0.0.1:${openAiPort}/v1`,
        OPENAI_API_KEY: "sk-m3-t2-file-bridge",
        OPENAI_MODEL: "gpt-4.1",
      });

      service = await bootOpenGrokBotService(cfg, {
        userComputerHeartbeatMs: 250,
        watchOptions: { heartbeatIntervalMs: 400 },
        hostOptions: { transcriptPublishDebounceMs: 12 },
      });

      const baseUrl = service.listenUrl;
      const token = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);

      // 3. Wire RemoteFileAndStoreBridge to real HostExtensions.Attachments + BoxVncGatewayProxy `/blobs/*`
      const pool = new WorkerPoolRegistry(service.config, {
        inMemory: true,
        defaultAgentUserId: "1",
        workers: [
          {
            workerId: "worker-remote-b1",
            host: "10.42.0.15",
            execPort: 1337,
            windowRouterPort: 1339,
            gatewayPort: 1340,
            vncPort: 6080,
            forkVncPort: 6081,
          },
        ],
      });
      const remoteBox = new ZeroSharedDiskMemoryFileBox(pool);
      const realAttachments = service.host.extensions.api<HostAttachmentsServiceLike>(
        portedCore.HostExtensions.Attachments,
      );
      const hostAgentsDir = path.join(tmpRoot, "host-agent-attachments");
      fs.mkdirSync(hostAgentsDir, { recursive: true });

      const bridge = new RemoteFileAndStoreBridge({
        fileBox: remoteBox,
        config: service.config,
        signBlobUrl: (key, method, ttlMs) =>
          service!.httpServer.signBlobPresignedUrl(key, method, ttlMs),
        attachmentsService: realAttachments,
        resolveAgentDir: (agentId) => {
          const dir = path.join(hostAgentsDir, agentId);
          fs.mkdirSync(dir, { recursive: true });
          return dir;
        },
      });

      // Create companion 1:1 conversations first so Grok Bot 1.17.0 renders the full vertical sidebar (>= 6 rows)
      const companionNames = [
        "Sandbox Worker Pool",
        "SkillStore Sync Monitor",
        "AgentStore Reader",
        "Blob Presign Verifier",
        "Release Readiness",
      ];
      for (const name of companionNames) {
        const res = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { name },
          token,
        );
        assert.equal(res.status, 200);
        await sleep(15);
      }

      // Create our featured 1:1 Bot (single large colorful Bot avatar, NOT a group room!)
      const createBridgeBot = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Cross-Host File Bridge" },
        token,
      );
      assert.equal(createBridgeBot.status, 200);
      const bridgeAgentId = String(
        createBridgeBot.data.agent.agentId || createBridgeBot.data.agent.id,
      );

      // Upload user attachment bytes via real `PUT /blobs/<key>` on `HttpEdgeServer`, then stage to remote worker!
      const uploadBlobKey = "client-upload-architecture-spec.md";
      const putPresignedUrl = service.httpServer.signBlobPresignedUrl(uploadBlobKey, "PUT");
      const userSpecPayload = Buffer.from(
        "# Zero-Shared-Disk Architecture Spec\n- Host-A: Control Plane\n- Host-B: sand:1337 Worker\n",
        "utf8",
      );
      const putRes = await fetch(putPresignedUrl, {
        method: "PUT",
        body: userSpecPayload,
      });
      assert.equal(putRes.status, 200);

      const stagedUpload = await bridge.stageUserAttachment(
        {},
        {
          agentId: bridgeAgentId,
          messageId: "turn-m3t2-01",
          fileName: "../../uploads/architecture-spec.md",
          blobUrl: putPresignedUrl,
        },
      );
      assert.equal(
        stagedUpload.remotePath,
        `/tmp/ogbs-uploads/${bridgeAgentId}/turn-m3t2-01/architecture-spec.md`,
      );

      // Pre-turn SkillStore incremental sync to remote worker
      const skillSync = await bridge.syncSkillsForAgent(
        {},
        {
          agentId: bridgeAgentId,
          skills: [
            {
              id: "cross-host-file-audit",
              name: "Cross-Host File Audit",
              description: "Audits staged uploads, SendMessage artifacts, and /cursor/stores",
              body: "1. Read staged upload.\n2. Emit /workspace/out/bridge-report.pdf and /cursor/stores/home/audit.md.",
            },
          ],
        },
      );
      assert.equal(skillSync.uploadedPaths.length, 1);

      // Configure 2-step `SendMessage` SSE turn that verifies remote staging, generates a remote PDF + `/cursor/stores` doc, and pulls the PDF back via `RemoteFileAndStoreBridge`!
      let pulledReportUrl = "";
      let storeDocVerified = "";
      let stepCounter = 0;

      activeTurnHandler = async (_messages, res) => {
        stepCounter += 1;
        if (stepCounter === 1) {
          // Verify remote worker has both the staged attachment and synced SKILL.md
          const stagedContent = remoteBox.readSeededText(stagedUpload.remotePath);
          assert.equal(stagedContent, userSpecPayload.toString("utf8"));

          // Remote sandbox produces an artifact PDF and a `/cursor/stores/home/audit-summary.md` file
          const remotePdfPath = "/workspace/out/bridge-verification-report.pdf";
          remoteBox.seedFile(remotePdfPath, SAMPLE_PDF_BYTES);
          remoteBox.seedFile(
            "/cursor/stores/home/audit-summary.md",
            "store=home status=CONFIRMED confinement=/cursor/stores/ read-only=true",
          );

          const pulled = await bridge.pullRemoteArtifact(
            {},
            {
              agentId: bridgeAgentId,
              remotePath: remotePdfPath,
            },
          );
          pulledReportUrl = pulled.downloadUrl ?? "";

          const storeRead = await bridge.readAgentStoreFile(
            {},
            {
              agentId: bridgeAgentId,
              storeId: "home",
              relativePath: "audit-summary.md",
            },
          );
          storeDocVerified = storeRead.content;

          const replyMarkdown = [
            "Cross-host zero-shared-disk file & store bridge verified on `worker-remote-b1`:",
            "",
            `- **Staged Upload (\`posix.basename\`)**: \`${stagedUpload.remotePath}\` (${stagedUpload.sizeBytes} B, SHA-256 \`${stagedUpload.sha256.slice(0, 12)}...\`)`,
            `- **SkillStore Incremental Sync**: \`${skillSync.skills[0]!.remoteSkillFilePath}\` synced (1 uploaded, 0 redundant transfers)`,
            `- **Remote \`SendMessage\` Artifact Pulled**: \`${remotePdfPath}\` -> \`${pulled.mimeType}\` ingested & presigned under \`/blobs/${pulled.blobKey}\``,
            `- **Confined \`/cursor/stores\` Read**: \`/cursor/stores/home/audit-summary.md\` -> \`${storeRead.content}\``,
          ].join("\n");

          const argsJson = JSON.stringify({ type: "text", content: replyMarkdown });
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
          });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-m3t2-1",
              model: "gpt-4.1",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_m3t2_send",
                        type: "function",
                        function: { name: "SendMessage", arguments: argsJson },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-m3t2-stop",
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      };

      const sendRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: bridgeAgentId,
          messageId: "turn-m3t2-01",
          text: "Stage architecture-spec.md to worker-remote-b1, sync cross-host-file-audit SKILL.md, pull /workspace/out/bridge-verification-report.pdf back to Host-A, and read /cursor/stores/home/audit-summary.md.",
        },
        token,
      );
      assert.equal(sendRes.status, 200);

      // Wait for `SendMessage` entry to settle in `ListGrokBotTranscriptEntries`
      await waitFor(
        async () => {
          const list = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId: bridgeAgentId, limit: 20 },
            token,
          );
          return (list.data.entries ?? []).some((e: any) => {
            if (!e.body) return false;
            const body = JSON.parse(Buffer.from(e.body, "base64").toString("utf8"));
            return (
              body.kind === "send-message" &&
              body.streaming === false &&
              String(body.message?.content ?? "").includes("worker-remote-b1")
            );
          });
        },
        10_000,
        40,
        "Cross-Host File Bridge SendMessage turn settlement",
      );

      // Verify presigned GET URL serves the pulled PDF bytes directly from HttpEdgeServer `/blobs/*`!
      assert.ok(pulledReportUrl.startsWith(`${baseUrl}/blobs/att-`));
      const downloadRes = await fetch(pulledReportUrl);
      assert.equal(downloadRes.status, 200);
      const downloadedPdfBuf = Buffer.from(await downloadRes.arrayBuffer());
      assert.deepEqual(downloadedPdfBuf, SAMPLE_PDF_BYTES);
      assert.ok(storeDocVerified.includes("confinement=/cursor/stores/"));

      // Set `bridgeAgentId` as main agent (keeping `pinnedAgents: []` for vertical sidebar)
      const setMainRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: bridgeAgentId },
        token,
      );
      assert.equal(setMainRes.status, 200);

      const rosterRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        token,
      );
      assert.equal(rosterRes.status, 200);
      const sortedIds = [...(rosterRes.data.agents ?? [])]
        .sort((a: any, b: any) => Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0))
        .map((a: any) => String(a.agentId || a.id));
      const bridgeRowIdx = sortedIds.indexOf(bridgeAgentId);
      assert.equal(bridgeRowIdx, 0, "Cross-Host File Bridge must sit at sidebar row 0");

      // 4. Launch unmodified real `Grok Bot 1.17.0` desktop client on isolated Xvfb (`:135..:161`)
      fs.mkdirSync(path.dirname(SCREENSHOT_M3_T2), { recursive: true });
      const browserUrlsLog = path.join(clientTmp, "browser-urls.log");
      const browserHelper = path.join(clientTmp, "capture-browser.sh");
      fs.writeFileSync(
        browserHelper,
        `#!/usr/bin/env bash\necho "$@" >> "${browserUrlsLog}"\nexit 0\n`,
        { mode: 0o755 },
      );
      const binShimDir = path.join(clientTmp, "bin");
      fs.mkdirSync(binShimDir, { recursive: true });
      fs.writeFileSync(
        path.join(binShimDir, "xdg-open"),
        `#!/usr/bin/env bash\necho "$@" >> "${browserUrlsLog}"\nexit 0\n`,
        { mode: 0o755 },
      );

      const recordedOffset = service.httpServer.getRecordedRequests().length;

      xvfb = spawn(
        "/usr/bin/Xvfb",
        [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
        { stdio: "ignore" },
      );
      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        5_000,
        50,
        `Xvfb ${display} socket`,
      );

      grokProc = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--password-store=basic",
          `--user-data-dir=${path.join(clientTmp, "u")}`,
          "--window-size=1440,900",
          "--window-position=0,0",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            TMPDIR: "/tmp",
            PATH: `${binShimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            DISPLAY: display,
            BROWSER: browserHelper,
            XDG_CONFIG_HOME: path.join(clientTmp, "cfg"),
            XDG_DATA_HOME: path.join(clientTmp, "dat"),
            XDG_CACHE_HOME: path.join(clientTmp, "cac"),
            SAND_ISOLATED_DEPLOYMENT: "1",
            SAND_DEV_AUTH_FLOW: "0",
            SAND_BACKEND_URL: baseUrl,
            SAND_CURSOR_WEBSITE_URL: baseUrl,
            SAND_DISABLE_TELEMETRY: "1",
            SAND_DISABLE_ANALYTICS: "1",
          },
        },
      );

      let grokStderr = "";
      grokProc.stderr?.on("data", (chunk: Buffer) => {
        if (grokStderr.length < 16_000) grokStderr += chunk.toString("utf8");
      });

      let winId = "";
      await waitFor(
        () => {
          try {
            const out = execFileSync(
              "/usr/bin/xdotool",
              ["search", "--onlyvisible", "--name", "."],
              { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
            ).trim();
            const ids = out.split(/\s+/).filter(Boolean);
            if (ids.length > 0) {
              winId = ids[ids.length - 1]!;
              return true;
            }
          } catch {}
          return false;
        },
        15_000,
        180,
        "Grok Bot 1.17.0 X11 window",
      );

      try {
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", winId, "0", "0", "windowsize", winId, "1440", "900", "windowfocus", winId],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}

      await sleep(1700);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        return fs
          .readFileSync(browserUrlsLog, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .find((l) => l.includes("/loginDeepControl"));
      };

      if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
        const candidateClicks: Array<[number, number]> = [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ];
        for (const [x, y] of candidateClicks) {
          if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", String(x), String(y), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
          } catch {}
          await sleep(280);
        }
        if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"], ["space"]]) {
            if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
            try {
              execFileSync("/usr/bin/xdotool", ["key", ...keySeq], {
                env: { ...process.env, DISPLAY: display },
                stdio: "ignore",
              });
            } catch {}
            await sleep(300);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 240)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const uuid = u.searchParams.get("uuid")!;
        const challenge = u.searchParams.get("challenge")!;
        const approve = await fetch(`${baseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ uuid, challenge, password: ADMIN_PASSWORD, action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, ADMIN_PASSWORD);
      }

      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
          const hasListAgents = reqs.some(
            (r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200,
          );
          return hasPoll200 && hasListAgents;
        },
        15_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2200);

      // Focus main window and click top conversation row (row 0 = Cross-Host File Bridge)
      try {
        const out = execFileSync(
          "/usr/bin/xdotool",
          ["search", "--onlyvisible", "--name", "."],
          { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
        ).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          execFileSync(
            "/usr/bin/xdotool",
            [
              "windowmove",
              mainWin,
              "0",
              "0",
              "windowsize",
              mainWin,
              "1440",
              "900",
              "windowfocus",
              mainWin,
            ],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}

      await sleep(350);
      const row0CenterY = 90 + bridgeRowIdx * 58;
      execFileSync(
        "/usr/bin/xdotool",
        ["mousemove", "110", String(row0CenterY), "click", "1"],
        { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
      );
      await sleep(1700);

      execFileSync(
        "/usr/bin/ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "x11grab",
          "-video_size",
          "1440x900",
          "-i",
          display,
          "-frames:v",
          "1",
          SCREENSHOT_M3_T2,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_M3_T2), true, `Expected screenshot at ${SCREENSHOT_M3_T2}`);
      const stat = fs.statSync(SCREENSHOT_M3_T2);
      assert.ok(
        stat.size > 40 * 1024,
        `Expected real Grok Bot 1.17.0 UI screenshot > 40KB, got ${stat.size} bytes`,
      );

      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Real Grok Bot 1.17.0 desktop client hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      if (service) {
        await service.shutdown();
      }
      if (mockOpenAIServer) {
        mockOpenAIServer.closeAllConnections?.();
        await new Promise<void>((resolve) => mockOpenAIServer!.close(() => resolve()));
      }
      fs.rmSync(clientTmp, { recursive: true, force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
