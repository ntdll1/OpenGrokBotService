import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const OGBS_VERSION = "0.5.1";

export type InferenceProviderKind = "openai-chat" | "acp";

export interface SandboxWorkerConfig {
  workerId: string;
  host: string;
  execPort: number;
  windowRouterPort: number;
  gatewayPort: number;
  vncPort: number;
  forkVncPort: number;
  execToken: string;
  execPeerToken?: string;
  gatewayToken: string;
}

export interface OpenGrokBotConfig {
  listenHost: string;
  listenPort: number;
  publicBaseUrl: string;
  dataDir: string;
  cursorScratchDir: string;
  managedSkillsDir: string;
  managedSkillsDirExplicit: boolean;
  promptOverridesFile: string;
  promptOverridesFileExplicit: boolean;
  adminLoginPassword: string;
  jwtSecret: string;
  oidcJwksMode: boolean;
  oidcTokenRelay: boolean;
  inferenceProvider: InferenceProviderKind;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  maxVisualSteps: number;
  acpCommand: string;
  acpArgs: string[];
  acpSteeringEnabled: boolean;
  acpUseBwrap: boolean;
  sandboxEnabled: boolean;
  sandboxWorkersJson?: string;
  defaultWorker: SandboxWorkerConfig;
}

function parseUrlPort(rawUrl: string | undefined, fallbackHost: string, fallbackPort: number): { host: string; port: number } {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return { host: fallbackHost, port: fallbackPort };
  }
  const u = new URL(rawUrl);
  const port = u.port ? Number.parseInt(u.port, 10) : u.protocol === "https:" ? 443 : 80;
  return { host: u.hostname, port };
}

export function loadOpenGrokBotConfig(env: NodeJS.ProcessEnv = process.env): OpenGrokBotConfig {
  const listenHost = env.LISTEN_HOST?.trim() || "127.0.0.1";
  const listenPort = Number.parseInt(env.LISTEN_PORT ?? "8443", 10);
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error(`Invalid LISTEN_PORT: ${String(env.LISTEN_PORT)}`);
  }

  const publicBaseUrl = (env.PUBLIC_BASE_URL?.trim() || `http://127.0.0.1:${listenPort || 8443}`).replace(/\/+$/, "");
  const dataDir = path.resolve(env.DATA_DIR?.trim() || path.join(process.cwd(), "data"));
  const cursorScratchDir = path.join(dataDir, "cursor-scratch");
  const rawManagedSkillsDir = env.MANAGED_SKILLS_DIR?.trim();
  const managedSkillsDirExplicit = Boolean(rawManagedSkillsDir && rawManagedSkillsDir.length > 0);
  const managedSkillsDir = managedSkillsDirExplicit
    ? path.resolve(rawManagedSkillsDir!)
    : path.join(dataDir, "managed-skills");
  const rawPromptOverridesFile = env.PROMPT_OVERRIDES_FILE?.trim();
  const promptOverridesFileExplicit = Boolean(
    rawPromptOverridesFile && rawPromptOverridesFile.length > 0,
  );
  const promptOverridesFile = promptOverridesFileExplicit
    ? path.resolve(rawPromptOverridesFile!)
    : path.join(dataDir, "prompt-overrides.json");
  const hasExplicitAdminPassword = Boolean(env.ADMIN_LOGIN_PASSWORD?.trim());
  const adminLoginPassword = env.ADMIN_LOGIN_PASSWORD?.trim() || "admin";
  const isLoopbackBind =
    listenHost === "127.0.0.1" || listenHost === "localhost" || listenHost === "::1" || listenHost === "[::1]";
  if (!isLoopbackBind && !hasExplicitAdminPassword) {
    console.warn(
      `[OpenGrokBotService] SECURITY WARNING: LISTEN_HOST=${listenHost} is non-loopback without an explicit ADMIN_LOGIN_PASSWORD.`,
    );
  }

  let jwtSecret = env.JWT_SECRET?.trim() || "";
  if (!jwtSecret) {
    const secretFile = path.join(dataDir, ".jwt-secret.key");
    try {
      if (fs.existsSync(secretFile)) {
        jwtSecret = fs.readFileSync(secretFile, "utf8").trim();
      }
      if (!jwtSecret) {
        fs.mkdirSync(dataDir, { recursive: true });
        jwtSecret = crypto.randomBytes(32).toString("hex");
        fs.writeFileSync(secretFile, `${jwtSecret}\n`, { encoding: "utf8", mode: 0o600 });
      }
    } catch {
      jwtSecret = crypto.randomBytes(32).toString("hex");
    }
  }

  const oidcJwksMode = env.OIDC_JWKS_MODE === "true" || env.OIDC_JWKS_MODE === "1";
  const oidcTokenRelay = env.OIDC_TOKEN_RELAY === "true" || env.OIDC_TOKEN_RELAY === "1";

  const providerRaw = env.INFERENCE_PROVIDER?.trim() || "openai-chat";
  if (providerRaw !== "openai-chat" && providerRaw !== "acp") {
    throw new Error(`Unsupported INFERENCE_PROVIDER: ${providerRaw}`);
  }

  const sandboxWorkersJson = env.SANDBOX_WORKERS_JSON?.trim() || undefined;
  const sandboxEnabled = Boolean(
    (env.SANDBOX_EXEC_URL && env.SANDBOX_EXEC_URL.trim().length > 0) ||
      (sandboxWorkersJson && sandboxWorkersJson.length > 0),
  );
  const execEndpoint = parseUrlPort(env.SANDBOX_EXEC_URL, "127.0.0.1", 1337);
  const routerEndpoint = parseUrlPort(env.SANDBOX_WINDOW_ROUTER_URL, execEndpoint.host, 1339);
  const gatewayEndpoint = parseUrlPort(env.SANDBOX_GATEWAY_URL, execEndpoint.host, 1340);
  const vncEndpoint = parseUrlPort(env.SANDBOX_VNC_URL, execEndpoint.host, 6080);
  const forkVncEndpoint = parseUrlPort(env.SANDBOX_FORK_VNC_URL, execEndpoint.host, 6081);

  return {
    listenHost,
    listenPort,
    publicBaseUrl,
    dataDir,
    cursorScratchDir,
    managedSkillsDir,
    managedSkillsDirExplicit,
    promptOverridesFile,
    promptOverridesFileExplicit,
    adminLoginPassword,
    jwtSecret,
    oidcJwksMode,
    oidcTokenRelay,
    inferenceProvider: providerRaw,
    openaiBaseUrl: (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, ""),
    openaiApiKey: env.OPENAI_API_KEY?.trim() || "",
    openaiModel: env.OPENAI_MODEL?.trim() || "gpt-4.1",
    maxVisualSteps: Math.max(1, Number.parseInt(env.MAX_VISUAL_STEPS ?? "4", 10) || 4),
    acpCommand: env.ACP_COMMAND?.trim() || "claude-agent-acp",
    acpArgs: env.ACP_ARGS ? env.ACP_ARGS.trim().split(/\s+/).filter(Boolean) : [],
    acpSteeringEnabled: env.ACP_STEERING_ENABLED !== "false" && env.ACP_STEERING_ENABLED !== "0",
    acpUseBwrap: env.ACP_USE_BWRAP === "true" || env.ACP_USE_BWRAP === "1",
    sandboxEnabled,
    ...(sandboxWorkersJson ? { sandboxWorkersJson } : {}),
    defaultWorker: {
      workerId: env.SANDBOX_WORKER_ID?.trim() || "worker-default",
      host: execEndpoint.host,
      execPort: execEndpoint.port,
      windowRouterPort: routerEndpoint.port,
      gatewayPort: gatewayEndpoint.port,
      vncPort: vncEndpoint.port,
      forkVncPort: forkVncEndpoint.port,
      execToken: env.SANDBOX_EXEC_TOKEN?.trim() || "local",
      execPeerToken: env.SANDBOX_EXEC_PEER_TOKEN?.trim() || undefined,
      gatewayToken: env.SANDBOX_GATEWAY_TOKEN?.trim() || "",
    },
  };
}
