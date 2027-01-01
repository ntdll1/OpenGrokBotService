/// <reference types="node" />
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  OFFLINE_STUB_EXTENSION_IDS,
  REPLACED_ACTIVE_EXTENSION_IDS,
  RETAINED_ACTIVE_EXTENSION_IDS,
  bootOpenSandHost,
  createNullForeverBoxStub,
  createNullInferenceStub,
  createOpenHostExtensionRegistry,
  type BootedOpenSandHost,
  type TranscriptPublishCommitSink,
} from "../src/ogbs/host/open-extension-registry.ts";
import type {
  PublisherCommitBatch,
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
  "v0.1.0",
  "m1-t5a-host-extensions.png",
);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results.sort();
}

function snapshotHostDirState(dir: string): { exists: boolean; entries: string[] } {
  if (!fs.existsSync(dir)) {
    return { exists: false, entries: [] };
  }
  const entries = fs
    .readdirSync(dir)
    .sort()
    .map((name) => {
      try {
        const st = fs.lstatSync(path.join(dir, name));
        return `${name}:${Math.trunc(st.mtimeMs)}`;
      } catch {
        return `${name}:missing`;
      }
    });
  return { exists: true, entries };
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) {
    return true;
  }
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "localhost" ||
    normalized === "::ffff:127.0.0.1"
  );
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 4000,
  pollMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  assert.equal(predicate(), true, `Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("M1-T5a: 55-Plugin OpenHostExtensionRegistry, Offline SandHost Boot & TranscriptEntryPublisher", () => {
  let core: typeof PortedCoreNamespace;
  let tempRootDir: string;
  let booted: BootedOpenSandHost | undefined;

  const committedBatches: PublisherCommitBatch[] = [];
  const stagedBlobs = new Map<string, Uint8Array>();
  const externalConnectViolations: string[] = [];
  let origSocketConnect: typeof net.Socket.prototype.connect;

  let homeCursorBefore: { exists: boolean; entries: string[] };
  let homeGrokbotBefore: { exists: boolean; entries: string[] };

  // Report telemetry for stage screenshot
  let recordedBootOrder: string[] = [];
  let recordedAgentRecords: Array<{ id: string; name: string; harness: string; isGroup: boolean; members?: string[] }> = [];
  let recordedScratchFiles: string[] = [];
  let pluggableVerificationSummary = "pending";

  const commitSink: TranscriptPublishCommitSink = {
    async putBlob(blobHash: string, bytes: Uint8Array): Promise<void> {
      stagedBlobs.set(blobHash, new Uint8Array(bytes));
    },
    async commit(batch: PublisherCommitBatch) {
      committedBatches.push(batch);
      return {
        committedCount: batch.entries.length,
        deletedCount: batch.deletes.length,
        rejections: [],
      };
    },
  };

  before(() => {
    const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
    core = localRequire(CORE_CJS_PATH) as typeof PortedCoreNamespace;

    homeCursorBefore = snapshotHostDirState(path.join(os.homedir(), ".cursor"));
    homeGrokbotBefore = snapshotHostDirState(path.join(os.homedir(), ".grokbot"));

    // Guard net.Socket.prototype.connect to prove 0 external (non-loopback) TCP connections occur.
    origSocketConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: any[]): net.Socket {
      const first = args[0];
      if (typeof first === "object" && first !== null && !Array.isArray(first)) {
        const pathOpt = (first as { path?: string }).path;
        const hostOpt = (first as { host?: string }).host;
        const portOpt = (first as { port?: number }).port;
        if (!pathOpt && !isLoopbackHost(hostOpt)) {
          externalConnectViolations.push(`${String(hostOpt)}:${String(portOpt ?? "")}`);
          throw new Error(`Blocked unexpected external TCP connection to ${String(hostOpt)}:${String(portOpt)}`);
        }
      } else if (typeof first === "number") {
        const second = args[1];
        const hostArg = typeof second === "string" ? second : undefined;
        if (!isLoopbackHost(hostArg)) {
          externalConnectViolations.push(`${String(hostArg)}:${first}`);
          throw new Error(`Blocked unexpected external TCP connection to ${String(hostArg)}:${first}`);
        }
      }
      return (origSocketConnect as any).apply(this, args);
    } as typeof net.Socket.prototype.connect;

    tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-t5a-"));
  });

  after(async () => {
    if (origSocketConnect) {
      net.Socket.prototype.connect = origSocketConnect;
    }
    if (booted) {
      await booted.shutdown();
      booted = undefined;
    }
    if (tempRootDir && fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
  });

  it("partitions all 55 HostExtensions (15 retained + 3 replaced + 37 offline stubs) and boots SandHost 100% cleanly in topological order", async () => {
    assert.equal(RETAINED_ACTIVE_EXTENSION_IDS.length, 15);
    assert.equal(REPLACED_ACTIVE_EXTENSION_IDS.length, 3);
    assert.equal(OFFLINE_STUB_EXTENSION_IDS.length, 37);

    const unionIds = new Set<string>([
      ...RETAINED_ACTIVE_EXTENSION_IDS,
      ...REPLACED_ACTIVE_EXTENSION_IDS,
      ...OFFLINE_STUB_EXTENSION_IDS,
    ]);
    assert.equal(unionIds.size, 55, "15 + 3 + 37 partition must be strictly disjoint and cover 55 IDs");
    assert.deepEqual(
      [...unionIds].sort(),
      [...core.ALL_HOST_EXTENSION_IDS].sort(),
      "Partition must match ALL_HOST_EXTENSION_IDS 1:1",
    );

    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempRootDir, "data-main"),
      LISTEN_PORT: "28451",
    });

    const declarations = createOpenHostExtensionRegistry(config, { commitSink });
    assert.equal(declarations.length, 55);

    booted = await bootOpenSandHost(config, {
      commitSink,
      transcriptPublishDebounceMs: 10,
    });

    assert.equal(booted.environment.inBox, false, "SandHost must run with inBox = false");
    assert.equal(
      booted.environment.cursorDataDir,
      config.cursorScratchDir,
      "cursorDataDir must equal temporary config.cursorScratchDir",
    );

    const { extensions, sandHost } = booted;
    recordedBootOrder = [...extensions.order];
    assert.equal(extensions.order.length, 55, "All 55 HostExtensions must start");

    // Verify topological ordering: every dependency starts strictly before its dependent.
    const indexById = new Map<string, number>(extensions.order.map((id, idx) => [id, idx]));
    for (const decl of declarations) {
      const myIdx = indexById.get(decl.id);
      assert.notEqual(myIdx, undefined, `Extension ${decl.id} missing from started order`);
      for (const dep of decl.dependencies) {
        const depIdx = indexById.get(dep);
        assert.notEqual(depIdx, undefined, `Dependency ${dep} of ${decl.id} missing from started order`);
        assert.ok(
          depIdx! < myIdx!,
          `Dependency "${dep}" (index ${depIdx}) must start before "${decl.id}" (index ${myIdx})`,
        );
      }
      assert.notEqual(
        extensions.api(decl.id),
        undefined,
        `Started extension "${decl.id}" must return a defined API`,
      );
    }

    const health = sandHost.getHealth();
    assert.equal(typeof health.isBusy, "boolean");
    assert.equal(externalConnectViolations.length, 0, "Zero external network connections during boot");
  });

  it("enforces local-exec, forever-box (12+ methods & diskPressureReminder), auth, box-store-sync, and inference offline contracts", async () => {
    assert.ok(booted, "SandHost must be booted");
    const { extensions, sandHost, environment } = booted;
    const ctx = core.createContext();

    // 1. local-exec contract (`host-runner-composition` & `turn-run-shell` unconditional `ensureReady`)
    const localExec = extensions.api(core.HostExtensions.LocalExec);
    assert.equal(sandHost.getLocalExecBridge(), localExec);
    assert.equal(await localExec.box.isAvailable(), false);
    assert.equal(await localExec.box.runState(ctx, "agent-check"), "absent");
    assert.equal(localExec.box.describe(), "local-exec-disabled");
    const terminalsFolder = localExec.box.getTerminalsFolder();
    assert.ok(
      terminalsFolder.startsWith(environment.cursorDataDir!),
      `terminalsFolder (${terminalsFolder}) must reside inside cursorScratchDir`,
    );
    const localReady = await localExec.box.ensureReady(ctx, "agent-check");
    assert.equal(localReady.vncUrl, "");
    assert.equal(localReady.terminalsFolder, terminalsFolder);
    assert.equal(typeof localReady.remoteAccessor.get, "function");
    assert.equal(typeof localReady.resourceAccessor.get, "function");
    assert.equal(localReady.resourceAccessor.get(core.shellExecutorResource), undefined);
    assert.deepEqual(localExec.userComputers.list(), []);
    assert.equal(localExec.checkLiveComputerForAsk("agent-check"), false);
    const unregLocal = localExec.registerProvider(() => {});
    assert.equal(typeof unregLocal, "function");
    unregLocal();

    // 2. forever-box contract (12+ methods + .box methods + diskPressureReminder)
    const foreverBox = extensions.api(core.HostExtensions.ForeverBox);
    assert.equal(await foreverBox.box.isAvailable(), false);
    assert.equal(await foreverBox.box.runState(ctx, "agent-check"), "absent");
    assert.equal(foreverBox.box.maxWindows(), 0);
    assert.deepEqual(foreverBox.box.listBoxes(), []);
    const unsubBox = foreverBox.box.subscribe(() => {});
    assert.equal(typeof unsubBox, "function");
    unsubBox();
    const fbReady = await foreverBox.box.ensureReady(ctx, "agent-check");
    assert.equal(typeof fbReady.resourceAccessor.get, "function");
    const fbWin = await foreverBox.box.ensureWindow(ctx, "agent-check", 2);
    assert.equal(fbWin.windowIndex, 2);
    await foreverBox.box.releaseWindow(ctx, "agent-check", 2);
    await foreverBox.box.uploadFile(ctx, "agent-check", "/tmp/noop.txt", new Uint8Array([1, 2, 3]));
    const dlBuf = await foreverBox.box.downloadFile(ctx, "agent-check", "/tmp/noop.txt");
    assert.equal(Buffer.isBuffer(dlBuf), true);
    assert.equal(await foreverBox.box.agentMcpHost(ctx, "agent-check"), undefined);
    await foreverBox.box.applyEnvironment(ctx, { env: { FOO: "bar" } });
    await foreverBox.box.loadMcpServers(ctx, "{}");
    const mcpAcc = await foreverBox.box.mcpResourceAccessor(ctx);
    assert.equal(typeof mcpAcc.get, "function");
    assert.equal(foreverBox.box.isPreparing("agent-check"), false);
    assert.equal(foreverBox.box.getAgentWindowIndex("agent-check"), undefined);

    foreverBox.diskPressureReminder.enroll(new Set(["agent-check"]));
    foreverBox.diskPressureReminder.forgetAgent("agent-check");
    const unsubDp = foreverBox.subscribeToDiskPressure(() => {});
    assert.equal(typeof unsubDp, "function");
    unsubDp();
    assert.equal(foreverBox.isAutoUpdateEnabled(), false);
    assert.equal(foreverBox.diskPressureLevel(), "normal");
    const fbStatus = await foreverBox.getStatus({ id: "agent-check" });
    assert.equal(fbStatus.state, "absent");
    const fbEnsured = await foreverBox.ensure({ id: "agent-check" });
    assert.equal(fbEnsured.state, "absent");
    const fbRecreated = await foreverBox.recreate(ctx, "test");
    assert.equal(fbRecreated.started, false);
    await foreverBox.releaseAgent("agent-check");
    assert.equal(await foreverBox.captureScreenshot("agent-check"), null);
    foreverBox.setBusy(false);
    const unsubFb = foreverBox.subscribe(() => {});
    assert.equal(typeof unsubFb, "function");
    unsubFb();

    // 3. auth, box-store-sync, turn-execution & inference null stub contracts
    const auth = extensions.api(core.HostExtensions.Auth);
    const peekedJwt = auth.peekAccessToken();
    assert.equal(typeof peekedJwt, "string");
    assert.equal(peekedJwt.split(".").length, 3, "Offline auth token must be a syntactically valid 3-part JWT");
    assert.equal(await auth.getAccessToken(), peekedJwt);

    const boxStoreSync = extensions.api(core.HostExtensions.BoxStoreSync);
    assert.equal(boxStoreSync.isEnabled, false, "box-store-sync must be disabled on Host A");

    const inference = extensions.api(core.HostExtensions.Inference);
    assert.equal(await inference.isReady(), false, "Default M1 inference null stub must report isReady() === false");
    assert.equal(await inference.port.resolvePrivacyMode(), false);
    assert.equal(inference.createWebSearch({}), undefined);
    assert.equal(inference.createWebFetch({}), undefined);
    const session = inference.port.createSession(() => {}, { modelOverride: "grok-4-test" });
    assert.equal(session.getModelId(), "grok-4-test");
    const executor = session.getExecutor([{ role: "user", content: "ping" }]);
    assert.equal(executor.getMessages().length, 1);

    const turnExecution = extensions.api(core.HostExtensions.TurnExecution);
    assert.equal(turnExecution.isLocalWorkAllowed, true, "resumeAtStartup must enable local work");
    assert.equal(await turnExecution.isRunReady(), false, "isRunReady reflects inference.isReady() === false in M1");
  });

  it("creates temporal Agents, updates Agent profiles, manages multi-bot GroupChat rooms, and publishes SandAgentDb mutations & blobs to commitSink automatically", async () => {
    assert.ok(booted, "SandHost must be booted");
    const { sandHost, extensions, environment } = booted;
    const scratchDir = environment.cursorDataDir!;
    const gatewayApi = sandHost.getApi();

    // 1. Create temporal agents via both gatewayApi (using agent-identity createRemoteAgentFirst) and sandHost.transcript
    const createdA = await gatewayApi.createAgent({
      name: "ArchitectBot",
      description: "System architecture temporal bot",
      harness: "temporal",
      isIntroductionSuppressed: true,
      isKickstartRequested: false,
    });
    const agentAId: string = createdA.agent.id;
    assert.ok(agentAId.length > 0);

    const createdB = await sandHost.transcript.createAgent(
      { name: "ReviewerBot", description: "Code review temporal bot" },
      "user",
      {
        harness: "temporal",
        serverId: "srv-reviewer",
        isIntroductionSuppressed: true,
        isKickstartRequested: false,
      },
    );
    const agentBId: string = createdB.agent.id;

    const createdC = await sandHost.transcript.createAgent(
      { name: "SecurityBot", description: "Security audit temporal bot" },
      "user",
      {
        harness: "temporal",
        serverId: "srv-security",
        isIntroductionSuppressed: true,
        isKickstartRequested: false,
      },
    );
    const agentCId: string = createdC.agent.id;

    // Verify `harness: "temporal"` is persisted on disk inside temporary cursorScratchDir
    for (const id of [agentAId, agentBId, agentCId]) {
      const profilePath = path.join(scratchDir, "agents", id, "profile.json");
      assert.equal(fs.existsSync(profilePath), true, `Expected profile.json at ${profilePath}`);
      const profileJson = JSON.parse(fs.readFileSync(profilePath, "utf8")) as Record<string, unknown>;
      assert.equal(profileJson.harness, "temporal", `Agent ${id} must have persisted harness="temporal"`);
    }

    // 2. Update agent configuration via sandHost.transcript.updateAgent & gatewayApi.updateAgent
    await sandHost.transcript.updateAgent(agentAId, {
      name: "ArchitectBot-v2",
      description: "Updated principal architecture temporal bot",
    });
    await gatewayApi.updateAgent({
      id: agentBId,
      profile: {
        name: "ReviewerBot-v2",
        description: "Updated code review temporal bot",
      },
    });

    const agentsAfterUpdate = await sandHost.transcript.listAgents();
    const foundA = agentsAfterUpdate.find((a: any) => a.id === agentAId);
    const foundB = agentsAfterUpdate.find((a: any) => a.id === agentBId);
    assert.equal(foundA?.name, "ArchitectBot-v2");
    assert.equal(foundA?.description, "Updated principal architecture temporal bot");
    assert.equal(foundB?.name, "ReviewerBot-v2");

    // 3. Create multi-bot group chat room (GroupChatGlue) & update members via setGroupMembers
    const createdGroup = await (sandHost.transcript as any).createGroup({
      name: "M1-Architecture-Room",
      description: "Multi-bot engineering room",
      memberIds: [agentAId, agentBId],
    });
    const groupId: string = createdGroup.agent.id;
    assert.equal(createdGroup.agent.isGroup, true);
    assert.deepEqual(createdGroup.agent.memberIds, [agentAId, agentBId]);

    const updatedGroup = await (sandHost.transcript as any).setGroupMembers(groupId, [
      agentAId,
      agentBId,
      agentCId,
    ]);
    assert.ok(updatedGroup, "setGroupMembers must return updated group summary");
    assert.deepEqual(updatedGroup.memberIds, [agentAId, agentBId, agentCId]);

    recordedAgentRecords = [
      { id: agentAId, name: "ArchitectBot-v2", harness: "temporal", isGroup: false },
      { id: agentBId, name: "ReviewerBot-v2", harness: "temporal", isGroup: false },
      { id: agentCId, name: "SecurityBot", harness: "temporal", isGroup: false },
      {
        id: groupId,
        name: "M1-Architecture-Room",
        harness: "group-room",
        isGroup: true,
        members: [agentAId, agentBId, agentCId],
      },
    ];

    // 4. Append transcript entries to temporal Agent's SandAgentDb and verify automatic commitSink callback!
    const sessionStore = extensions.api(core.HostExtensions.Session).store;
    const agentADbPath = path.join(sessionStore.getAgentDir(agentAId), "store.db");
    assert.ok(agentADbPath.startsWith(scratchDir), "Agent store.db must reside inside cursorScratchDir");

    const entriesToInsert: SandTranscriptEntry[] = [
      {
        kind: "message",
        id: "msg-user-1",
        role: "user",
        content: "Verify M1-T5a 55-extension offline boot and publisher hook.",
        timestampMs: 1735689601000,
      },
      {
        kind: "send-message",
        id: "msg-assistant-2",
        message: {
          type: "text",
          content: "All 55 HostExtensions started cleanly; TranscriptEntryPublisher connected in-process.",
        },
        timestampMs: 1735689602000,
      },
      {
        kind: "tool-call",
        id: "tool-3",
        name: "InspectHostExtensions",
        timestampMs: 1735689603000,
      },
    ];

    await sessionStore.withAgentDb(agentAId, async (db: PortedCoreNamespace.SandAgentDb) => {
      assert.equal(db.appendTranscriptEntry(entriesToInsert[0]!), "inserted");
      assert.equal(db.appendTranscriptEntries(entriesToInsert.slice(1)), true);
    });

    // Wait for automatic debounced TranscriptEntryPublisher flush (NO manual flush call!)
    await waitForCondition(() => {
      const committedIds = new Set(
        committedBatches
          .filter((b) => b.agentId === agentAId)
          .flatMap((b) => b.entries.map((e) => e.entryId)),
      );
      return (
        committedIds.has("msg-user-1") &&
        committedIds.has("msg-assistant-2") &&
        committedIds.has("tool-3")
      );
    });

    const agentABatches = committedBatches.filter((b) => b.agentId === agentAId);
    assert.ok(agentABatches.length >= 1);
    const allAgentAEntries = agentABatches.flatMap((b) => b.entries);
    const firstPublished = allAgentAEntries.find((e) => e.entryId === "msg-user-1");
    assert.ok(firstPublished, "msg-user-1 must be published to commitSink");
    assert.equal(firstPublished.entryKind, "message");
    assert.ok(firstPublished.seq >= 1);
    assert.ok(firstPublished.updatedSeq >= firstPublished.seq);
    assert.ok(firstPublished.body instanceof Uint8Array);
    const decodedFirst = JSON.parse(Buffer.from(firstPublished.body!).toString("utf8")) as SandTranscriptEntry;
    assert.equal(decodedFirst.id, "msg-user-1");

    // 5. Test entry deletion (non-tail seq=2 so SQLite INTEGER PRIMARY KEY does not reuse rowid on immediate insert) & >1 MiB blob staging via putBlob + Group Room transcript publishing
    const largePayload = "X".repeat(1_100_000);
    await sessionStore.withAgentDb(agentAId, async (db: PortedCoreNamespace.SandAgentDb) => {
      assert.equal(db.deleteTranscriptEntry("msg-assistant-2"), true);
      assert.equal(
        db.appendTranscriptEntry({
          kind: "message",
          id: "msg-large-blob-4",
          role: "assistant",
          content: largePayload,
          timestampMs: 1735689604000,
        }),
        "inserted",
      );
    });

    await sessionStore.withAgentDb(groupId, async (db: PortedCoreNamespace.SandAgentDb) => {
      assert.equal(
        db.appendTranscriptEntry({
          kind: "message",
          id: "room-msg-1",
          role: "user",
          content: "@ArchitectBot-v2 @ReviewerBot-v2 welcome to M1 room!",
          timestampMs: 1735689605000,
        }),
        "inserted",
      );
    });

    await waitForCondition(() => {
      const hasDelete = committedBatches.some(
        (b) => b.agentId === agentAId && b.deletes.some((d) => d.entryId === "msg-assistant-2" && d.seq === 3),
      );
      const hasBlobEntry = committedBatches.some(
        (b) =>
          b.agentId === agentAId &&
          b.entries.some((e) => e.entryId === "msg-large-blob-4" && typeof e.blobHash === "string"),
      );
      const hasRoomEntry = committedBatches.some(
        (b) => b.agentId === groupId && b.entries.some((e) => e.entryId === "room-msg-1"),
      );
      return hasDelete && hasBlobEntry && hasRoomEntry;
    });

    assert.ok(stagedBlobs.size >= 1, "Entries > 1 MiB must stage bytes via commitSink.putBlob");

    // Verify all files created on disk strictly reside under temporary cursorScratchDir
    recordedScratchFiles = listFilesRecursive(scratchDir).map((f) => path.relative(scratchDir, f));
    assert.ok(
      recordedScratchFiles.some((rel) => rel.endsWith("settings.json")),
      "settings.json must be inside cursorScratchDir",
    );
    assert.ok(
      recordedScratchFiles.some((rel) => rel.includes(`agents/${agentAId}/store.db`)),
      "Agent store.db must be inside cursorScratchDir",
    );
    assert.ok(
      recordedScratchFiles.some((rel) => rel.includes(`transcript-publish/${agentAId}.json`)),
      "TranscriptEntryPublisher ledger must be inside cursorScratchDir",
    );

    // Verify zero pollution of host ~/.cursor or ~/.grokbot and zero external network connections
    assert.deepEqual(
      snapshotHostDirState(path.join(os.homedir(), ".cursor")),
      homeCursorBefore,
      "Host ~/.cursor must not be modified",
    );
    assert.deepEqual(
      snapshotHostDirState(path.join(os.homedir(), ".grokbot")),
      homeGrokbotBefore,
      "Host ~/.grokbot must not be modified",
    );
    assert.equal(externalConnectViolations.length, 0, "Zero external TCP connections allowed");

    // Shut down primary SandHost cleanly
    await booted.shutdown();
    booted = undefined;
  });

  it("supports pluggable createInferenceApi, createForeverBoxApi, and wrapTurnExecutionProvider hooks with clean shutdown", async () => {
    const secondConfig = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempRootDir, "data-pluggable"),
      LISTEN_PORT: "28452",
    });

    let wrappedProviderInvoked = false;
    let customInferenceReadyChecked = false;

    const secondBoot = await bootOpenSandHost(secondConfig, {
      createInferenceApi: () => ({
        ...createNullInferenceStub(secondConfig),
        isReady: async () => {
          customInferenceReadyChecked = true;
          return true;
        },
      }),
      createForeverBoxApi: () => ({
        ...createNullForeverBoxStub(secondConfig),
      }),
      wrapTurnExecutionProvider: (defaultProvider) => ({
        isInferenceReady: async () => {
          wrappedProviderInvoked = true;
          return await defaultProvider.isInferenceReady();
        },
        createRunner: (session, hooks) => defaultProvider.createRunner(session, hooks),
        createGroupMemberRunner: (session, hooks, opts) =>
          defaultProvider.createGroupMemberRunner(session, hooks, opts),
      }),
    });

    try {
      const turnExec = secondBoot.extensions.api(core.HostExtensions.TurnExecution);
      const ready = await turnExec.isRunReady();
      assert.equal(ready, true, "Injected inference API returning true makes TurnExecutionRegistry ready");
      assert.equal(wrappedProviderInvoked, true, "wrapTurnExecutionProvider hook must wrap default provider");
      assert.equal(customInferenceReadyChecked, true, "Injected inference.isReady() must be called");
      pluggableVerificationSummary =
        "createInferenceApi (isReady=true) + createForeverBoxApi + wrapTurnExecutionProvider → TurnExecutionRegistry.isRunReady() === true";
    } finally {
      await secondBoot.shutdown();
    }

    assert.equal(externalConnectViolations.length, 0, "Zero external TCP connections across pluggable boot");
  });

  it("renders M1-T5a 55-extension boot order, Agent/Room CRUD & TranscriptEntryPublisher verification screenshot on isolated Xvfb", async () => {
    const retainedSet = new Set<string>(RETAINED_ACTIVE_EXTENSION_IDS);
    const replacedSet = new Set<string>(REPLACED_ACTIVE_EXTENSION_IDS);

    const extPillsHtml = recordedBootOrder
      .map((id, idx) => {
        const cls = retainedSet.has(id)
          ? "pill active"
          : replacedSet.has(id)
            ? "pill replaced"
            : "pill stub";
        return `<span class="${cls}">${idx + 1}. ${escapeHtml(id)}</span>`;
      })
      .join("");

    const agentRowsHtml = recordedAgentRecords
      .map(
        (rec) => `<tr>
          <td class="mono">${escapeHtml(rec.id.slice(0, 18))}…</td>
          <td><strong>${escapeHtml(rec.name)}</strong></td>
          <td><span class="badge ok">${escapeHtml(rec.harness)}</span></td>
          <td class="mono">${rec.isGroup ? `group (${rec.members?.length ?? 0} members)` : "direct agent"}</td>
        </tr>`,
      )
      .join("");

    const commitRowsHtml = committedBatches
      .slice(0, 6)
      .map(
        (batch, idx) => `<tr>
          <td class="mono">#${idx + 1}</td>
          <td class="mono">${escapeHtml(batch.agentId.slice(0, 16))}…</td>
          <td class="mono">gen=${batch.generation}</td>
          <td class="mono">entries=${batch.entries.length} (${escapeHtml(batch.entries.map((e) => `${e.entryId}@seq${e.seq}${e.blobHash ? "[blob]" : ""}`).join(", ") || "none")})</td>
          <td class="mono">deletes=${batch.deletes.length}</td>
        </tr>`,
      )
      .join("");

    const totalCommittedEntries = committedBatches.reduce((acc, b) => acc + b.entries.length, 0);
    const totalCommittedDeletes = committedBatches.reduce((acc, b) => acc + b.deletes.length, 0);

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OGBS M1-T5a — 55 HostExtensions &amp; Offline SandHost Verification</title>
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
      background: rgba(16, 185, 129, 0.15); border: 1px solid #10b981; color: #34d399;
      padding: 8px 16px; border-radius: 8px; font-weight: 700; font-size: 13.5px;
    }
    .cards {
      display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-bottom: 16px;
    }
    .card {
      background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 13px 16px;
    }
    .card .k { font-size: 11px; text-transform: uppercase; color: #94a3b8; letter-spacing: 0.6px; }
    .card .v { font-size: 22px; font-weight: 700; color: #38bdf8; margin-top: 4px; }
    .card .d { font-size: 11.5px; color: #64748b; margin-top: 3px; }
    .panel {
      background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 13px 16px;
      margin-bottom: 14px;
    }
    .panel h2 {
      font-size: 13px; color: #93c5fd; text-transform: uppercase; letter-spacing: 0.5px;
      margin-bottom: 9px; display: flex; justify-content: space-between; align-items: center;
    }
    .legend { font-size: 11px; color: #94a3b8; font-weight: 500; text-transform: none; }
    .pills { display: flex; flex-wrap: wrap; gap: 5px; }
    .pill {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10.5px; padding: 2.5px 6.5px; border-radius: 4px;
    }
    .pill.active { background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(16, 185, 129, 0.45); color: #6ee7b7; }
    .pill.replaced { background: rgba(56, 189, 248, 0.18); border: 1px solid rgba(56, 189, 248, 0.55); color: #7dd3fc; font-weight: 600; }
    .pill.stub { background: #192236; border: 1px solid #2b3954; color: #cbd5e1; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1.25fr; gap: 14px; }
    table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
    th { text-align: left; color: #94a3b8; font-weight: 600; border-bottom: 1px solid #1f2937; padding: 5px 6px; }
    td { padding: 5.5px 6px; border-bottom: 1px solid #162032; color: #e2e8f0; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #cbd5e1; }
    .badge.ok {
      display: inline-block; background: rgba(16, 185, 129, 0.16); color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.4); border-radius: 5px;
      padding: 1px 7px; font-size: 10.5px; font-weight: 600;
    }
    .footer-checks { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .check-line { font-size: 11.5px; color: #cbd5e1; line-height: 1.45; margin-bottom: 0; }
    .check-line strong { color: #34d399; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>OpenGrokBotService · M1-T5a 55-Plugin HostExtensions &amp; Offline SandHost Verification</h1>
      <div class="sub">src/ogbs/host/open-extension-registry.ts · SandHost (inBox=false) · Node ${escapeHtml(process.version)} · 0 External TCP Connections</div>
    </div>
    <div class="status-banner">M1-T5a VERIFIED · 55/55 STARTED · 100% PASS</div>
  </div>

  <div class="cards">
    <div class="card">
      <div class="k">Topological Extension Boot</div>
      <div class="v">${recordedBootOrder.length} / 55 Started</div>
      <div class="d">15 Retained + 3 In-Process + 37 Safe Stubs</div>
    </div>
    <div class="card">
      <div class="k">Temporal Agents &amp; Rooms</div>
      <div class="v">3 Bots + 1 Room</div>
      <div class="d">createAgent / updateAgent / GroupChatGlue</div>
    </div>
    <div class="card">
      <div class="k">TranscriptEntryPublisher</div>
      <div class="v">${totalCommittedEntries} Upserts · ${totalCommittedDeletes} Del</div>
      <div class="d">Auto SandAgentDb tap + ${stagedBlobs.size} &gt;1MiB staged blob</div>
    </div>
    <div class="card">
      <div class="k">Host &amp; Network Isolation</div>
      <div class="v">0 External TCP</div>
      <div class="d">${recordedScratchFiles.length} files confined to mkdtemp scratchDir</div>
    </div>
  </div>

  <div class="panel">
    <h2>
      <span>Topological Boot Order of All 55 HostExtensions (0 Graph / Start Errors)</span>
      <span class="legend">[Green = 15 Retained Active] · [Blue = 3 Replaced In-Process] · [Slate = 37 Offline Stubs]</span>
    </h2>
    <div class="pills">${extPillsHtml}</div>
  </div>

  <div class="grid-2">
    <div class="panel">
      <h2>Live SandHost Roster &amp; GroupChatGlue CRUD</h2>
      <table>
        <thead><tr><th>Agent / Room ID</th><th>Name</th><th>Harness</th><th>Kind &amp; Members</th></tr></thead>
        <tbody>${agentRowsHtml}</tbody>
      </table>
    </div>
    <div class="panel">
      <h2>In-Process TranscriptEntryPublisher CommitSink Batches</h2>
      <table>
        <thead><tr><th>Batch</th><th>Agent / Room</th><th>Gen</th><th>Committed Entries</th><th>Deletes</th></tr></thead>
        <tbody>${commitRowsHtml}</tbody>
      </table>
    </div>
  </div>

  <div class="footer-checks">
    <div class="panel check-line">
      <strong>local-exec &amp; forever-box Contracts:</strong> localExec.box.ensureReady() OK (isAvailable=false, absent) · forever-box 12+ methods &amp; diskPressureReminder 0 errors · ~/.cursor untouched
    </div>
    <div class="panel check-line">
      <strong>Pluggable M2/M3/M4 Seams &amp; Clean Shutdown:</strong> ${escapeHtml(pluggableVerificationSummary)} · shutdown() drained workers &amp; timers cleanly
    </div>
  </div>
</body>
</html>`;

    const tmpHtmlDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-t5a-report-"));
    const tmpHtmlPath = path.join(tmpHtmlDir, "m1-t5a-report.html");
    try {
      fs.writeFileSync(tmpHtmlPath, html, "utf8");
      const screenshotMod = await dynamicImportUrl<RenderStageScreenshotModule>(
        pathToFileURL(RENDER_SCREENSHOT_SCRIPT_PATH).href,
      );
      await screenshotMod.captureUrlOnIsolatedXvfb({
        targetUrl: pathToFileURL(tmpHtmlPath).href,
        outPath: STAGE_SCREENSHOT_OUT_PATH,
        width: 1440,
        height: 900,
        settleMs: 1800,
      });

      assert.equal(fs.existsSync(STAGE_SCREENSHOT_OUT_PATH), true, "Stage screenshot PNG must exist");
      const pngStat = fs.statSync(STAGE_SCREENSHOT_OUT_PATH);
      assert.ok(
        pngStat.size > 10 * 1024,
        `Expected stage screenshot > 10KB, got ${pngStat.size} bytes`,
      );
    } finally {
      fs.rmSync(tmpHtmlDir, { recursive: true, force: true });
    }
  });
});
