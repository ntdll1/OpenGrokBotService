# OpenGrokBotService

`OpenGrokBotService` is an open-source reconstruction of the `GrokBotService` control-plane server for the official **Grok Bot** desktop application (`1.17+`).

It sits between an **unmodified** official Grok Bot desktop client and one or more **unmodified** official `sand` sandbox containers, replacing the proprietary cloud backend and inference layer with standard **OpenAI `/chat/completions`** endpoints or **ACP (Agent Client Protocol)** CLI agents.

---

## How It Works

In recent versions of Grok Bot, the system is split into three parts:

1. **Desktop Client (`Grok Bot 1.17+`):** Provides the user interface. When launched with `SAND_ISOLATED_DEPLOYMENT=1`, it blocks all requests to official Cursor, xAI, and telemetry domains and talks exclusively to a configured backend URL over ConnectRPC and OIDC.
2. **Control Plane (`OpenGrokBotService`):** Reconstructs the server-side `GrokBotService` API by lifting the agent orchestration logic originally shipped inside pre-cloud `sand-host` builds (single-agent tool loops, multi-bot rooms, background memory synthesis, and scheduled automations) into a standalone service.
3. **Execution Sandbox (`sand` container):** Runs the official `universal:sand-box-*` container image without modification. It remains stateless and passive, executing shell commands, file operations, X11 desktop actions, and Playwright browser sessions over `:1337` (`exec-daemon`) and serving the virtual desktop over `:6080` (noVNC).

`OpenGrokBotService` and `sand` communicate strictly over the network and **can be deployed independently on separate machines**.

### Model and Agent Backends

Instead of Cursor's proprietary `InferenceService`, `OpenGrokBotService` supports two backend modes:

- **OpenAI `/chat/completions` (SSE):** Connects to any OpenAI-compatible API endpoint (OpenAI, xAI, Anthropic proxies, DeepSeek, vLLM, Ollama). `OpenGrokBotService` runs the native `sand` agent loop and maps streaming text, reasoning, and tool calls onto `PromptExecutor`.
- **ACP (Agent Client Protocol):** Spawns or connects to an ACP-compatible CLI agent (such as Claude Code, Codex CLI, Gemini CLI, or OpenCode) to support subscription-based CLI accounts. The ACP agent runs its own reasoning loop while accessing Grok Bot messaging, memory, and remote `sand:1337` sandbox tools through an internal MCP bridge.

---

## Usage

> **Note:** The project is currently in the design stage. The commands below describe the target deployment workflow.

### 1. Start a `sand` Sandbox Worker (Same Host or Remote Host)

```bash
docker run -d \
  --name grokbot-sand \
  --shm-size=2g \
  -p 1337:1337 -p 1340:1340 -p 6080:6080 \
  -e SAND_DISABLE_TELEMETRY=1 \
  -e SAND_BOX_AUTO_UPDATE=0 \
  -e SAND_GATEWAY_BIND_HOST=0.0.0.0 \
  public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest
```
*(Restrict ports `1337`, `1340`, and `6080` to your private network so only `OpenGrokBotService` can reach the worker.)*

### 2. Start `OpenGrokBotService`

With an OpenAI-compatible `/chat/completions` endpoint:

```bash
docker run -d \
  --name open-grokbot-service \
  -p 8443:8443 \
  -v ./data:/data \
  -e PUBLIC_BASE_URL=http://127.0.0.1:8443 \
  -e ADMIN_LOGIN_PASSWORD=change-me \
  -e INFERENCE_PROVIDER=openai-chat \
  -e OPENAI_BASE_URL=https://api.openai.com/v1 \
  -e OPENAI_API_KEY=sk-xxxx \
  -e OPENAI_MODEL=gpt-4.1 \
  -e SANDBOX_EXEC_URL=http://10.0.0.20:1337 \
  -e SANDBOX_VNC_URL=http://10.0.0.20:6080 \
  open-grokbot-service:latest
```

Or with an ACP CLI backend (mounting the host CLI binary or credentials into the service container):

```bash
  -e INFERENCE_PROVIDER=acp \
  -e ACP_COMMAND="claude-code-acp"
```

### 3. Launch the Official Desktop Client

Run the unmodified Grok Bot `1.17+` binary with isolated deployment enabled:

```bash
SAND_ISOLATED_DEPLOYMENT=1 \
SAND_BACKEND_URL="http://127.0.0.1:8443" \
SAND_CURSOR_WEBSITE_URL="http://127.0.0.1:8443" \
SAND_DISABLE_TELEMETRY=1 \
SAND_DISABLE_ANALYTICS=1 \
./Grok_Bot_1.17.0.AppImage
```
*(On macOS, export the same variables before running `/Applications/Grok Bot.app/Contents/MacOS/Grok Bot`; on Windows, set them before launching `Grok Bot.exe`. If using self-signed HTTPS on a private network, add your root CA to the operating system trust store.)*

Click **Sign in** in the client and complete authentication on `${PUBLIC_BASE_URL}/login`.

---

## Current Status and Known Limitations

**Current Status:** Architecture and protocol verification complete; implementation has not started yet. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for system design and [`docs/ROADMAP.md`](docs/ROADMAP.md) for planned milestones.

**Known Limitations and Open Items:**

- **First-party cloud services are out of scope:** Proprietary server-side cards (shopping, virtual payment cards, travel, slides), multi-account human collaboration/enterprise directory features, managed OAuth connector relays, and Cursor `CloudAgent` remote coding clusters will not be implemented.
- **Multimodal tool results on `/chat/completions`:** Standard OpenAI `/chat/completions` `tool` role messages do not accept raw image blocks (such as `Computer` or browser screenshots); screenshots returned by tools must be injected as a follow-up user image content part.
- **Mid-turn steering (`turnSteer`) across backends:** On `/chat/completions` (including subscription-to-API gateways such as `sub2api` or `CLIProxyAPI`), `OpenGrokBotService` owns the turn loop and injects mid-turn messages natively between steps. In ACP mode, where core ACP 1.0 lacks a standard steer method, `OpenGrokBotService` combines `_session/steering` (when supported by adapters like `codex-acp` / `claude-agent-acp`), public CLI lifecycle hooks (`PreInvocation` / `PostToolUse` / `Stop`), and internal MCP tool-result piggybacking to achieve non-destructive mid-turn steering without patching CLI binaries.
- **Client version drift:** Official desktop releases evolve their ConnectRPC schema rapidly; compatibility targets `1.17.x` first and requires schema checks before upgrading the desktop binary.

---

## License

MIT
