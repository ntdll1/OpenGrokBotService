# `AiService` Speech-to-Text (STT) and Text-to-Speech (TTS) Specification (`M5-R4`)

This document specifies the binary/JSON ConnectRPC wire schemas, desktop client (`Grok Bot 1.17.0` / `asar-1.17`) audio call chains, OpenAI-compatible `/v1/audio/transcriptions` and `/v1/audio/speech` forwarding contracts, keyless graceful-degradation status codes, and the single-responsibility `src/ogbs/edge/ai-audio-controller.ts` (`registerAiAudioController`) module interface for `OpenGrokBotService`.

All protocol details in this specification were cross-verified against:
- `src/ogbs/proto/aiserver-v1-descriptors.ts` and `src/ogbs/proto/connect-framing.ts`
- `asar-1.17/dist/electron-main/proto-cold.cjs`, `proto.cjs`, `mcp-cold.cjs`, and `main-app.cjs`
- `asar-1.17/dist/node-agent-coordinator/main.cjs` and `src/ported/e4c9fc7-core.cjs`
- `asar-1.17/dist/renderer/assets/chunk-voice-memo-bubble-e66yxhSr.js`, `chunk-pcm16-capture.worker-CyAsH6VJ.js`, `index.eager-platform-0-BxY9CWix.js`, `index.eager-platform-1-DcSrUdKo.js`, `index.eager-platform-3-DcwzBaXQ.js`, and `index.eager-app-1-CWloFoK6.js`

---

## 1. End-to-End Desktop Client Audio Call Chains (`asar-1.17`)

### 1.1 Desktop Microphone Voice Input (Dictation & Spoken `voice-memo` Sends)

In `Grok Bot 1.17.0`, pressing the composer microphone control (`dictationTake` in `index.eager-platform-0-BxY9CWix.js @399412` and `Mpe` recorder in `index.eager-app-1-CWloFoK6.js @668100`) supports two UI intents—`intent: "dictation"` (inserting text into the composer editor) and `intent: "voice-memo"` (recording loudness peaks + duration pill and auto-submitting upon release)—and touches the following RPCs:

```mermaid
sequenceDiagram
  participant UI as Renderer (AudioWorklet 16 kHz PCM16)
  participant Main as Electron Main (mcp-cold.cjs)
  participant OGBS as OpenGrokBotService (:8443)
  participant OpenAI as OpenAI-Compatible Audio API

  Note over UI,Main: Path A — Live Streaming Dictation (HTTP/2 BiDi)
  UI->>Main: IPC startDictation({ language? }) + pushDictationAudio({ sessionId, pcm16 })
  Main->>OGBS: BiDi AiService/StreamStt (httpVersion: "2", SttClientMessage)
  OGBS-->>Main: HTTP/1.1 ConnectCodec guard -> ConnectCode.Unimplemented (501)

  Note over UI,OpenAI: Path B — Unary Complete-Audio Transcription
  Main->>OGBS: POST /aiserver.v1.AiService/TranscribeAudio (TranscribeAudioRequest)
  OGBS->>OpenAI: POST /v1/audio/transcriptions (multipart/form-data)
  OpenAI-->>OGBS: 200 OK { "text": "..." }
  OGBS-->>Main: TranscribeAudioResponse { text, transcription_time_ms }

  Note over UI,OGBS: Path C — Post-Transcription Turn Submission
  UI->>OGBS: POST /aiserver.v1.GrokBotService/SendGrokBotUserMessage (text + message_id)
```

1. **Client Microphone Capture Format (`chunk-pcm16-capture.worker-CyAsH6VJ.js` & `index.eager-app-1-CWloFoK6.js @665600`):**
   - Requests `navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`.
   - Attaches `AudioWorkletProcessor` `"sand-pcm16-capture"` (or `ScriptProcessorNode` fallback) resampling hardware audio to **`16,000 Hz` mono signed 16-bit little-endian PCM (`pcm16: Uint8Array`)** in 512-sample frames (`1024` bytes per frame at `16 kHz`).
2. **Live BiDi Dictation (`aiserver.v1.AiService/StreamStt`, `MethodKind.BiDiStreaming`):**
   - Electron IPC `startDictation` / `pushDictationAudio` / `stopDictation` / `cancelDictation` (`main-app.cjs @2408457`) delegates to `SandTranscriptionManager.openDictation()` (`mcp-cold.cjs @55134`), which opens `AiService/StreamStt` with `httpVersion: "2"`.
   - Because `OpenGrokBotService` serves HTTP/1.1 via `HttpEdgeServer` (`node:http`) and OpenAI's standard `/v1/audio/transcriptions` REST contract is non-streaming file transcription, `AiService/StreamStt` is not backed by an upstream BiDi stream and must fail fast with `ConnectCode.Unimplemented` (`HTTP 501`) rather than falling through to unary decoding (see Section 2.3 and Section 4.3).
3. **Complete-Audio Unary Transcription (`aiserver.v1.AiService/TranscribeAudio`, `MethodKind.Unary`):**
   - Invoked over HTTP/1.1 ConnectRPC by `SandTranscriptionManager.transcribe({ audio, mimeType, language? })` (`mcp-cold.cjs @57522`, `60,000 ms` deadline `"cursor-transcribe-audio"`) and by `SandHost`'s coordinator gateway RPC `gateway.transcribeAudio({ audioBase64, mimeType, language? })` (`e4c9fc7-core.cjs @16260484` -> `inference.transcribeAudio` -> `AiService/TranscribeAudio`).
4. **Spoken User Prompt Dispatch (`aiserver.v1.GrokBotService/SendGrokBotUserMessage`):**
   - Even when `intent === "voice-memo"`, the desktop client **never uploads raw user voice audio** to `GrokBotService`; it dispatches the transcribed text via `SendGrokBotUserMessage` (`index.eager-app-2-sXLeiStB.js @340062`) and correlates the local user waveform pill via `(agentId, clientNonce === request.message_id)` (`voiceMemos.recordSpokenSend`).

---

### 1.2 `voice_memo` Bubble Playback & Agent Voice Preview / Persistence

```mermaid
sequenceDiagram
  participant Watch as WatchGrokBotTranscripts
  participant Player as Renderer voiceMemoPlayer
  participant Main as Electron Main / Connect Wire
  participant OGBS as OpenGrokBotService (:8443)
  participant OpenAI as OpenAI-Compatible Audio API

  Watch-->>Player: Transcript entry (kind="send-message", message.type="text", message.voice_memo=true)
  Note over Player: Gz(text) splits into <=5 segments (seg 0 <= 280 chars, segs 1..4 <= 1500 chars)
  Player->>Main: Auto-warm seg 0 / User clicks Play -> synthesizeSpeech({ text, voiceId? })
  Main->>OGBS: POST /aiserver.v1.AiService/TextToSpeech (with_timestamps=true)
  OGBS->>OpenAI: POST /v1/audio/speech ({ model, input, voice, response_format: "mp3" })
  OpenAI-->>OGBS: 200 OK (audio/mpeg bytes)
  OGBS-->>Main: TextToSpeechResponse { audio, mime_type: "audio/mpeg", synthesis_time_ms, char_start_ms: [], char_end_ms: [] }
  Main-->>Player: HTMLAudioElement playback + duration-proportional karaoke alignment
```

1. **Transcript Condition Triggering a `voice_memo` Bubble (`index.eager-platform-3-DcwzBaXQ.js @1105195` & `chunk-voice-memo-bubble-e66yxhSr.js`):**
   - A `voice_memo` playback pill is rendered on assistant entries delivered via `GrokBotService/WatchGrokBotTranscripts` or `GrokBotService/ListGrokBotTranscriptEntries` when:
     ```ts
     entry.kind === "send-message" &&
     entry.author == null &&
     entry.message.type === "text" &&
     entry.message.voice_memo === true &&
     entry.message.channel == null
     ```
     (emitted when the agent invokes the `SendMessage` tool with `voice_memo: true`, schema verified at `e4c9fc7-core.cjs @25140384`).
2. **Client Segmentation & Pre-Warm Behavior (`index.eager-platform-1-DcSrUdKo.js @694655`, `@1236500`):**
   - `Gz(text)` splits spoken bubble text along sentence/whitespace boundaries into **at most 5 segments**:
     - **Segment `0`:** max **`280` characters** (`e_e(0) === 280`) for low time-to-first-audio (`ttfa_ms`).
     - **Segments `1..4`:** max **`1,500` characters** each (`SAND_SYNTHESIS_MAX_CHARS = 1500`).
   - Whenever the active conversation receives or displays its latest `voice_memo: true` entry (`jx` observer at `index.eager-platform-3 @1106150`), `voiceMemoPlayer.warm()` automatically prefetches **Segment `0`** via `AiService/TextToSpeech`. Pressing Play plays Segment `0` and pipelines Segments `1..N`.
3. **All RPCs Invoked by `voice_memo` Bubble Playback & Voice Configuration:**
   - **`aiserver.v1.AiService/TextToSpeech` (`MethodKind.Unary`):**
     - Called both via Electron IPC `synthesizeSpeech({ text, voiceId? })` (`main-app.cjs @2517166` -> `SandSpeechSynthesisManager.synthesize()` in `mcp-cold.cjs @58882`) and directly via Connect wire route `"cursor:aiserver.v1.AiService/TextToSpeech"` (`index.eager-platform-1 @1077149`), always passing `with_timestamps: true` and optional `voice_id` (`30,000 ms` deadline `"cursor-text-to-speech"`).
     - Also called by **Voice Preview** (`voicePreview` in `index.eager-platform-1 @1213040` and `SandHost` `inference.previewVoice` in `e4c9fc7-core.cjs @24545200`, `20,000 ms` deadline) using one of the 5 `SAND_VOICE_GREETINGS` phrases and optional `is_voice_preview: true`.
   - **`aiserver.v1.GrokBotService/SetGrokBotAgentVoice` (`MethodKind.Unary`, companion voice selector RPC):**
     - For `harness: "temporal"` agents, selecting a voice in Agent Settings invokes `GrokBotService/SetGrokBotAgentVoice` (`index.eager-platform-1 @1077476`, `main-app.cjs @2505052`). `voiceMemoPlayer` reads `agent.voiceId` from `GrokBotService/ListGrokBotAgents` (`GrokBotAgent` fields `25..27`) and forwards it as `TextToSpeechRequest.voice_id`.
   - **Auxiliary `AiService` Telemetry RPCs (Unary Empty-Response No-Ops):**
     - `AiService/ReportAgentFeedback`, `AiService/ReportClientNumericMetrics`, `AiService/ReportSandProcessMetrics` (already satisfied by `SAFE_EMPTY_FALLBACK_PREFIX` in `GrokBotServiceAdapter`).

---

## 2. Exact Protobuf & ConnectRPC Wire Schemas

All unary endpoints accept `application/proto`, `application/json`, `application/connect+proto`, and `application/connect+json` over `POST /aiserver.v1.<Service>/<Method>` with mandatory `Authorization: Bearer <access_token>`.

### 2.1 `aiserver.v1.AiService/TranscribeAudio` (`MethodKind.Unary`)

Verified identically across `src/ogbs/proto/aiserver-v1-descriptors.ts:3664-3665`, `proto-cold.cjs @289551`, and `e4c9fc7-core.cjs @2560866`.

#### `TranscribeAudioRequest` (`aiserver.v1.TranscribeAudioRequest`)

| Field No | Proto Name | ProtoJSON / TS Name | Wire / Scalar Type | Presence | Constraints & Client Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `audio` | `audio` | `bytes` (`ScalarType.BYTES`, `T: 12`) | implicit (`Uint8Array(0)`) | Raw encoded audio bytes on binary wire; base64 string in ProtoJSON. Must be non-empty (`1 B .. 16 MiB`, bounded by `ConnectCodec` `DEFAULT_READ_MAX_BYTES`). |
| `2` | `mime_type` | `mimeType` | `string` (`ScalarType.STRING`, `T: 9`) | implicit (`""`) | Client strips parameters via `(mimeType.split(";")[0] ?? mimeType).trim()` (e.g., `"audio/webm"`, `"audio/wav"`, `"audio/mpeg"`, `"audio/mp4"`, `"audio/ogg"`, `"audio/flac"`). |
| `3` | `language` | `language` | `optional string` (`ScalarType.STRING`, `T: 9`, `opt: true`) | explicit `optional` | Optional ISO-639-1 2-letter Whisper language hint (`"en"`, `"zh"`, `"ja"`, etc.; client normalizes BCP-47 tags via `raw.trim().split("-")[0].toLowerCase()` against 57 Whisper codes). |

#### `TranscribeAudioResponse` (`aiserver.v1.TranscribeAudioResponse`)

| Field No | Proto Name | ProtoJSON / TS Name | Wire / Scalar Type | Presence | Constraints & Client Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `text` | `text` | `string` (`ScalarType.STRING`, `T: 9`) | implicit (`""`) | Full UTF-8 transcript text returned by the STT engine. |
| `2` | `transcription_time_ms` | `transcriptionTimeMs` | `int64` (`ScalarType.INT64`, `T: 3`) | implicit (`0n`) | Non-negative elapsed transcription wall time in milliseconds (`bigint` in `@bufbuild/protobuf` runtime; varint in binary proto; decimal string in ProtoJSON; client reads `Number(r.transcriptionTimeMs)`). |

---

### 2.2 `aiserver.v1.AiService/TextToSpeech` (`MethodKind.Unary`)

Verified identically across `src/ogbs/proto/aiserver-v1-descriptors.ts:3646-3647` and `asar-1.17/dist/electron-main/proto-cold.cjs @289883` (note: field `6` `is_voice_preview` was added in `1.17.0` relative to `e4c9fc7`).

#### `TextToSpeechRequest` (`aiserver.v1.TextToSpeechRequest`)

| Field No | Proto Name | ProtoJSON / TS Name | Wire / Scalar Type | Presence | Constraints & Client Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `text` | `text` | `string` (`ScalarType.STRING`, `T: 9`) | implicit (`""`) | Spoken text line. Client enforces `1 <= text.trim().length <= 1500` (`SAND_SYNTHESIS_MAX_CHARS = 1500`); server enforces `1 <= text.trim().length <= 4096`. |
| `2` | `voice_id` | `voiceId` | `optional string` (`ScalarType.STRING`, `T: 9`, `opt: true`) | explicit `optional` | Optional Sand voice ID (one of 28 lowercase catalog IDs, e.g. `"ara"`, `"eve"`, `"rex"`) or upstream OpenAI voice ID (e.g. `"alloy"`, `"nova"`). |
| `3` | `language` | `language` | `optional string` (`ScalarType.STRING`, `T: 9`, `opt: true`) | explicit `optional` | Optional BCP-47 / ISO language tag or `"auto"` (informational hint; OpenAI TTS infers language from text). |
| `4` | `speed` | `speed` | `optional float` (`ScalarType.FLOAT`, `T: 2`, `opt: true`) | explicit `optional` | Optional 32-bit float synthesis speed multiplier (`0.75..2.0` in Sand UI; `0.25..4.0` valid range in OpenAI `/v1/audio/speech`). |
| `5` | `with_timestamps` | `withTimestamps` | `optional bool` (`ScalarType.BOOL`, `T: 8`, `opt: true`) | explicit `optional` | Always sent as `true` by `1.17.0` `voiceMemoPlayer` and `SandSpeechSynthesisManager`. |
| `6` | `is_voice_preview` | `isVoicePreview` | `optional bool` (`ScalarType.BOOL`, `T: 8`, `opt: true`) | explicit `optional` | `1.17.0` flag marking short voice-picker greeting previews (`SAND_VOICE_GREETINGS`). |

#### `TextToSpeechResponse` (`aiserver.v1.TextToSpeechResponse`)

| Field No | Proto Name | ProtoJSON / TS Name | Wire / Scalar Type | Presence | Constraints & Client Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `audio` | `audio` | `bytes` (`ScalarType.BYTES`, `T: 12`) | implicit (`Uint8Array(0)`) | Synthesized audio file bytes (`Uint8Array` on binary wire; base64 string in ProtoJSON, which `voiceCallWire` `tDe()` reads directly as `audioBase64` and wraps in `data:${mimeType};base64,${audioBase64}`). |
| `2` | `mime_type` | `mimeType` | `string` (`ScalarType.STRING`, `T: 9`) | implicit (`""`) | Non-empty audio MIME type, canonically `"audio/mpeg"` for MP3 output (or `"audio/wav"`, `"audio/ogg"`, `"audio/opus"`, `"audio/aac"`, `"audio/flac"`). |
| `3` | `synthesis_time_ms` | `synthesisTimeMs` | `int64` (`ScalarType.INT64`, `T: 3`) | implicit (`0n`) | Non-negative elapsed synthesis latency in milliseconds (`bigint` in `@bufbuild/protobuf` runtime; decimal string in ProtoJSON). |
| `4` | `char_start_ms` | `charStartMs` | `repeated int32` (`ScalarType.INT32`, `T: 5`, `repeated: true`) | packed `repeated` | Optional per-character start offsets (ms). **Client Length Invariant (`mcp-cold.cjs @59065`, `index.eager-platform-1 @1077758`):** Only consumed if `charStartMs.length === text.trim().length && charStartMs.length === charEndMs.length`. When `[]`, client cleanly omits `charTimesMs` and uses proportional duration karaoke estimation (`Xz`). |
| `5` | `char_end_ms` | `charEndMs` | `repeated int32` (`ScalarType.INT32`, `T: 5`, `repeated: true`) | packed `repeated` | Optional per-character end offsets (ms). Must equal `char_start_ms.length` or be empty `[]`. |

---

### 2.3 `aiserver.v1.AiService/StreamStt` (`MethodKind.BiDiStreaming`)

Verified from `src/ogbs/proto/aiserver-v1-descriptors.ts:643-644, 3561-3566, 3862` and `proto-cold.cjs @288400`:

- **`SttClientMessage`** (`oneof payload`):
  - `1: SttConfig config` — `{ 1: optional string language, 3: repeated string keyterms, 4: optional uint32 sample_rate_hz, 5: optional bool diarize }` (note tag `2` is reserved/absent).
  - `2: SttAudioChunk audio` — `{ 1: bytes pcm16 }` (`16 kHz` signed 16-bit LE mono PCM).
  - `3: SttControl control` — `{ 1: SttControl.Type type }` (`0 = TYPE_UNSPECIFIED`, `1 = TYPE_STOP`, `2 = TYPE_CANCEL`).
- **`SttServerMessage`**:
  - `1: string text`, `2: bool is_final`, `3: SttServerMessage.Kind kind` (`0 = KIND_UNSPECIFIED`, `1 = KIND_PARTIAL`, `2 = KIND_SEGMENT`, `3 = KIND_FINAL`), `4: repeated SttSpeakerTurn turns` (`{ 1: uint32 speaker, 2: string text }`), `5: bool session_started`.
- **`ConnectCodec` BiDi Dispatch Guard Requirement:**
  In `src/ogbs/proto/connect-framing.ts:1300-1372`, `handleNodeRequest` currently branches on `methodDesc.kind === MethodKind.ServerStreaming` and otherwise falls through to unary request decoding. For any method with `methodDesc.kind === MethodKind.BiDiStreaming` or `MethodKind.ClientStreaming` (including `AiService/StreamStt`), `ConnectCodec` MUST immediately return `ConnectRpcError.unimplemented("streaming RPC kind not supported over HTTP/1.1: ...")` (`HTTP 501`) after auth/method lookup instead of attempting `readUnaryRequest`.

---

### 2.4 Companion Agent Voice Configuration Schema (`SetGrokBotAgentVoice` & `GrokBotAgent`)

Verified from `src/ogbs/proto/aiserver-v1-descriptors.ts:3452-3453, 4379`, `proto-cold.cjs @622984`, and `e4c9fc7-core.cjs @16175500, @26282092`:

- **`GrokBotService/SetGrokBotAgentVoice` (`MethodKind.Unary`):**
  - **`SetGrokBotAgentVoiceRequest`:**
    - `1: string id` — Target `agent_id` (caller must own the agent).
    - `2: optional string voice_id` — Lowercase Sand voice ID; desktop client sends `""` when resetting to default (`null` in `SandHost`).
    - `3: optional float voice_speed` (`T: 2`) — One of `0.75`, `1`, `1.25`, `1.5`, `2` (default `1`).
    - `4: optional string voice_language` — `"auto"` or BCP-47 tag (`"en"`, `"zh"`, `"ja"`, etc.).
  - **`SetGrokBotAgentVoiceResponse`:** `{ 1: GrokBotAgent agent }`.
  - **`GrokBotAgent` Voice Fields (`mapHostAgentToProto` projection):**
    - `25: optional string voice_id`
    - `26: optional float voice_speed`
    - `27: optional string voice_language`
- **28 Canonical `SAND_VOICES` IDs (`e4c9fc7-core.cjs @16175200`):**
  `altair`, `ara`, `atlas`, `aurora`, `carina`, `castor`, `celeste`, `cosmo`, `eve`, `helios`, `helix`, `iris`, `kepler`, `leo`, `liora`, `lumen`, `luna`, `lux`, `naksh`, `orion`, `perseus`, `rex`, `rigel`, `sal`, `sirius`, `ursa`, `zagan`, `zenith`.
- **5 Canonical `SAND_VOICE_GREETINGS` (`e4c9fc7-core.cjs @24545100`):**
  - `"how-i-sound"` (fallback default): `"Hey, this is how I sound on a call."`
  - `"how-its-going"`: `"Hi, how is it going?"`
  - `"good-to-meet-you"`: `"Hey there, good to meet you."`
  - `"what-are-we-on"`: `"Hi, what are we working on today?"`
  - `"ready-when-you-are"`: `"Hey, ready when you are."`

---

## 3. OpenAI-Compatible `/v1/audio/transcriptions` and `/v1/audio/speech` Forwarding Contract

### 3.1 Configuration & Upstream Readiness Predicate

`ai-audio-controller.ts` reuses `OpenGrokBotConfig` (`openaiBaseUrl`, `openaiApiKey`) with optional audio-specific overrides (via `AiAudioControllerOptions` or optional environment variables):

| Setting / Option | Env Fallback | Default | Description |
| :--- | :--- | :--- | :--- |
| `baseUrl` | `OPENAI_AUDIO_BASE_URL` ?? `config.openaiBaseUrl` | `"https://api.openai.com/v1"` | Upstream OpenAI-compatible `/v1` base URL (trailing slashes stripped). |
| `apiKey` | `OPENAI_AUDIO_API_KEY` ?? `config.openaiApiKey` | `""` | Bearer API key for upstream audio endpoints. |
| `sttModel` | `OPENAI_STT_MODEL` | `"whisper-1"` | Model field sent to `/v1/audio/transcriptions`. |
| `ttsModel` | `OPENAI_TTS_MODEL` | `"tts-1"` | Model field sent to `/v1/audio/speech`. |
| `defaultVoice` | `OPENAI_TTS_DEFAULT_VOICE` | `"alloy"` | Default upstream voice when `TextToSpeechRequest.voice_id` is omitted or empty. |
| `passthroughUnknownVoices` | `OPENAI_TTS_PASSTHROUGH_VOICE` | `false` | When `true`, forwards non-Sand/non-OpenAI custom voice IDs verbatim to local TTS engines (e.g., Kokoro/Piper). |

**Upstream Readiness Predicate (`isAudioUpstreamConfigured`):**
```ts
const DEFAULT_OPENAI_CLOUD_BASE_URL = "https://api.openai.com/v1";

export function isAudioUpstreamConfigured(resolved: {
  baseUrl: string;
  apiKey: string;
}): boolean {
  if (resolved.apiKey.trim().length > 0) {
    return true;
  }
  const normalizedBase = resolved.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  return normalizedBase.length > 0 && normalizedBase !== DEFAULT_OPENAI_CLOUD_BASE_URL;
}
```
> [!IMPORTANT]
> Unlike `isOpenAIInferenceConfigured`, injecting a custom `fetchImpl` in tests MUST NOT bypass `isAudioUpstreamConfigured` when `baseUrl === "https://api.openai.com/v1"` and `apiKey === ""`. This guarantees that keyless unit and E2E tests can inject a spy `fetchImpl` and assert **zero outbound HTTP requests** on safe degradation.

---

### 3.2 `AiService/TranscribeAudio` -> `POST {baseUrl}/audio/transcriptions`

1. **Request Validation:**
   - Reject missing/empty `req.audio` (`req.audio.byteLength === 0`) with `ConnectRpcError.invalidArgument("TranscribeAudio requires non-empty audio bytes")`.
   - Reject `req.audio.byteLength > maxAudioBytes` (default `16 * 1024 * 1024` = `16 MiB`, matching `ConnectCodec` `DEFAULT_READ_MAX_BYTES` and within OpenAI's 25 MB limit) with `ConnectRpcError.invalidArgument(...)`.
2. **Precondition Check:**
   - If `!isAudioUpstreamConfigured(...)`, immediately throw `new ConnectRpcError("Audio transcription is unavailable: OPENAI_API_KEY is not configured", ConnectCode.FailedPrecondition)` without invoking `fetchImpl`.
3. **MIME Normalization & Required Filename Extension Mapping:**
   OpenAI `/v1/audio/transcriptions` validates file format from the multipart `filename` extension and rejects extensionless `"blob"` parts with `HTTP 400`. `normalizeAudioMimeAndFilename(mimeType, audioBytes)` strips `;...` parameters, sniffs magic bytes when `mimeType` is empty or `"application/octet-stream"`, and maps to a canonical `(contentType, filename)` pair:

   | Input Base MIME / Magic Bytes | Normalized `Blob.type` | Multipart `filename` |
   | :--- | :--- | :--- |
   | `audio/webm`, `video/webm`, EBML `1A 45 DF A3` | `audio/webm` | `audio.webm` |
   | `audio/wav`, `audio/wave`, `audio/x-wav`, `RIFF....WAVE` | `audio/wav` | `audio.wav` |
   | `audio/mpeg`, `audio/mp3`, `audio/mpga`, `ID3` / `FF FB` | `audio/mpeg` | `audio.mp3` |
   | `audio/mp4`, `audio/m4a`, `audio/x-m4a`, `....ftyp` | `audio/mp4` | `audio.m4a` |
   | `audio/ogg`, `audio/opus`, `audio/oga`, `OggS` | `audio/ogg` | `audio.ogg` |
   | `audio/flac`, `audio/x-flac`, `fLaC` | `audio/flac` | `audio.flac` |
   | Any other / unrecognized | `audio/webm` | `audio.webm` |

4. **Multipart `FormData` Fields & Headers:**
   - `file`: `new Blob([Buffer.from(req.audio)], { type: contentType })`, filename `filename`
   - `model`: `sttModel` (default `"whisper-1"`)
   - `response_format`: `"json"`
   - `language` *(included only when `req.language` normalizes via `raw.trim().split("-")[0].toLowerCase()` to a 2-letter ISO-639-1 code `^[a-z]{2}$` other than `"auto"`)*
   - Headers: `Authorization: Bearer <apiKey>` (omitted if `apiKey === ""` on custom self-hosted `baseUrl`), plus `extraHeaders` (never overriding `Content-Type` boundary generated by `fetch`).
   - Signal: composite `AbortSignal` combining `ctx.signal` and `sttTimeoutMs` (default `60_000 ms`).
5. **Response Mapping:**
   - Measure wall time `elapsedMs = Math.max(0, Math.round(performance.now() - startedAt))`.
   - Parse JSON `{ text?: unknown }` (if `Content-Type` is `text/plain`, use raw body string).
   - Return `{ text: typeof json.text === "string" ? json.text : "", transcriptionTimeMs: BigInt(elapsedMs) }`.

---

### 3.3 `AiService/TextToSpeech` -> `POST {baseUrl}/audio/speech`

1. **Request Validation:**
   - Let `trimmedText = (req.text ?? "").trim()`.
   - If `trimmedText.length === 0`, throw `ConnectRpcError.invalidArgument("TextToSpeech requires non-empty text")`.
   - If `trimmedText.length > maxTextChars` (default `4096`), throw `ConnectRpcError.invalidArgument("TextToSpeech text exceeds maximum length of 4096 characters")`.
   - If `req.speed !== undefined` and `(!Number.isFinite(req.speed) || req.speed < 0.25 || req.speed > 4.0)`, throw `ConnectRpcError.invalidArgument("TextToSpeech speed must be between 0.25 and 4.0")`.
2. **Precondition Check:**
   - If `!isAudioUpstreamConfigured(...)`, immediately throw `new ConnectRpcError("Speech synthesis is unavailable: OPENAI_API_KEY is not configured", ConnectCode.FailedPrecondition)` without invoking `fetchImpl`.
3. **Deterministic Sand-to-OpenAI Voice Mapping (`resolveOpenAiTtsVoice`):**
   When a user selects a Sand voice (e.g., `"ara"`, `"eve"`, `"rex"`) in `Grok Bot 1.17.0`, `TextToSpeechRequest.voice_id` carries that Sand ID. Forwarding an unmapped Sand voice ID directly to `api.openai.com/v1/audio/speech` causes an `HTTP 400` enum error. `resolveOpenAiTtsVoice(rawVoiceId, options)` resolves voices in this exact order:
   1. Custom `options.voiceMap?.[normalizedId]` override if provided.
   2. Native OpenAI TTS voice IDs passed through verbatim: `alloy`, `ash`, `ballad`, `coral`, `echo`, `fable`, `nova`, `onyx`, `sage`, `shimmer`, `verse`.
   3. Built-in deterministic mapping covering all 28 `SAND_VOICES`:

      | Sand Voice IDs | Mapped OpenAI Voice |
      | :--- | :--- |
      | `atlas`, `cosmo`, `kepler` | `alloy` |
      | `sal`, `rigel`, `zagan` | `ash` |
      | `luna`, `liora`, `perseus` | `ballad` |
      | `aurora`, `carina`, `iris` | `coral` |
      | `leo`, `castor`, `orion` | `echo` |
      | `helios`, `lumen`, `naksh` | `fable` |
      | `ara`, `lux`, `ursa` | `nova` |
      | `rex`, `altair`, `zenith` | `onyx` |
      | `celeste`, `helix` | `sage` |
      | `eve`, `sirius` | `shimmer` |

   4. If `rawVoiceId` is non-empty and `passthroughUnknownVoices === true`, pass `rawVoiceId.trim()` verbatim; otherwise fall back to `defaultVoice` (`"alloy"`).
4. **JSON Request Body & Headers:**
   ```json
   {
     "model": "tts-1",
     "input": "<trimmedText>",
     "voice": "<resolvedVoice>",
     "response_format": "mp3",
     "speed": 1.0
   }
   ```
   *(Omit `"speed"` when `req.speed === undefined`.)*
   - Headers: `Content-Type: application/json`, `Authorization: Bearer <apiKey>` (when non-empty), plus `extraHeaders`.
   - Signal: composite `AbortSignal` combining `ctx.signal` and `ttsTimeoutMs` (default `30_000 ms`, matching `SAND_SYNTHESIZE_DEADLINE_MS`).
5. **Response Mapping:**
   - Read binary payload `audioBytes = new Uint8Array(await res.arrayBuffer())`. If `audioBytes.byteLength === 0`, throw `ConnectRpcError.unavailable("Upstream TTS provider returned an empty audio stream")`.
   - Normalize upstream `Content-Type` header (strip `;...`): map `"audio/mp3"` -> `"audio/mpeg"`; if missing or not starting with `"audio/"`, default to `"audio/mpeg"`.
   - Measure `elapsedMs = Math.max(0, Math.round(performance.now() - startedAt))`.
   - Return:
     ```ts
     {
       audio: audioBytes,
       mimeType,
       synthesisTimeMs: BigInt(elapsedMs),
       charStartMs: [],
       charEndMs: [],
     }
     ```

---

## 4. Safe Degradation Status Codes & Error Mapping Matrix

### 4.1 Why `ConnectCode.FailedPrecondition` (`HTTP 400`) Is Mandatory for Missing API Keys

Binary analysis of `asar-1.17` reveals strict client side-effects tied to specific Connect error codes:

1. **Why NOT `ConnectCode.Unauthenticated` (`HTTP 401`):**
   In `main-app.cjs @186950`, any ConnectRPC response with `Code.Unauthenticated` (without specific internal `ErrorDetails` tags `46..49`) invokes `onUnauthenticatedResponse({ backendUrl, accessToken })`, invalidating the user's `OpenGrokBotService` login session! `Unauthenticated` MUST ONLY be returned when the caller's northbound OGBS Bearer token is missing or invalid.
2. **Why NOT `ConnectCode.PermissionDenied` (`HTTP 403`):**
   In `main-app.cjs @2353836` and `mcp-cold.cjs @58820`, `isSandSynthesisEntitlementRefusal(code, rawMessage)` treats `code === "permission_denied"` as a billing plan refusal (`SandSynthesizeNotEntitledError: "This plan cannot synthesize speech."`), which sets `playback.status = "not_entitled"`, permanently disables the Play button (`disabled: true`, `retry: null` in `chunk-voice-memo-bubble-e66yxhSr.js @10210`), and misleads self-hosted users with a Cursor Pro paywall state.
3. **Why NOT `ConnectCode.Unavailable` (`HTTP 503`) for Static Missing Config:**
   In `main-app.cjs` (`isUnavailableConnectError` / `installedSandRequestRecovery`) and `index.eager-platform-1 @1073880` (`JEe = new Set(["unavailable", "deadline_exceeded"])`), `Unavailable` is treated as transient network turbulence and triggers multi-attempt automatic backoff retries on every background `voiceMemoPlayer.warm()` prefetch.
4. **Why `ConnectCode.FailedPrecondition` (`"failed_precondition"`, `HTTP 400`) Is Optimal:**
   - Consistent with existing `OpenGrokBotService` unconfigured-subsystem guards (`grokbot-service-adapter.ts:4360`).
   - Fails fast in `<1 ms` with zero retry storms.
   - Background `voiceMemoPlayer.warm()` (`index.eager-platform-1 @1237400`) silently absorbs prefetch errors (`token === null`) with zero UI error toast, leaving the `voice_memo` text and pill completely clean, while explicit Play clicks remain retryable (`ie() === "play"`) as soon as the operator configures `OPENAI_API_KEY`.

### 4.2 Complete Error & Status Code Mapping Table

| Failure Condition | Connect Error Code (`ConnectCode`) | HTTP Status (`connectCodeToHttpStatus`) | Sanitized Wire Message Policy |
| :--- | :--- | :--- | :--- |
| Missing/invalid northbound OGBS `Authorization: Bearer` JWT | `unauthenticated` | `401` | `"missing or invalid Bearer access token"` |
| Empty `audio` / `audio > 16 MiB` / empty `text` / `text > 4096` chars / `speed` outside `[0.25, 4.0]` | `invalid_argument` | `400` | Explicit validation message (checked before upstream precondition) |
| **Unconfigured upstream key** (`apiKey === ""` with default `https://api.openai.com/v1`) | **`failed_precondition`** | **`400`** | `"Audio transcription/synthesis is unavailable: OPENAI_API_KEY is not configured"` |
| Upstream OpenAI returns `HTTP 401` or `HTTP 403` (bad/revoked upstream API key) | **`failed_precondition`** | **`400`** | `"Upstream audio provider rejected credentials (HTTP 401/403)"` *(never leak key; never emit `401`/`403` northbound)* |
| Upstream OpenAI returns `HTTP 400` or `HTTP 422` | `invalid_argument` | `400` | `"Upstream audio provider rejected request: <sanitized detail>"` |
| Upstream OpenAI returns `HTTP 413` | `invalid_argument` | `400` | `"Audio payload rejected by upstream provider (HTTP 413)"` |
| Upstream OpenAI returns `HTTP 429` | `resource_exhausted` | `429` | `"Upstream audio provider rate limit exceeded (HTTP 429)"` |
| Upstream OpenAI returns `HTTP 5xx` or DNS/TCP connection error | `unavailable` | `503` | `"Upstream audio provider unavailable: <sanitized reason>"` |
| Upstream deadline timeout (`60s` STT / `30s` TTS) | `deadline_exceeded` | `408` | `"Upstream audio request timed out after <N>ms"` |
| Client aborted request (`ctx.signal` aborted) | `canceled` | `408` | `"Audio request canceled by client"` |
| `AiService/StreamStt` (`BiDiStreaming`) invoked over HTTP/1.1 `ConnectCodec` | `unimplemented` | `501` | `"BiDiStreaming RPC aiserver.v1.AiService/StreamStt is not supported over HTTP/1.1"` |

---

## 5. Single-Responsibility `src/ogbs/edge/ai-audio-controller.ts` Interface Specification

### 5.1 Architectural Boundaries

`src/ogbs/edge/ai-audio-controller.ts` has a **strict single responsibility**:
- Owns `aiserver.v1.AiService/TranscribeAudio` and `aiserver.v1.AiService/TextToSpeech` ConnectRPC registration, input validation, MIME/filename detection, Sand-to-OpenAI voice resolution, OpenAI `/v1/audio/transcriptions` and `/v1/audio/speech` HTTP forwarding, and keyless `FailedPrecondition` safe degradation.
- Exposes programmatic `transcribeAudio`, `textToSpeech`, and `previewVoice` methods on the returned controller handle so `OpenHostInferenceOptions` (`SandHost` internal `inference.transcribeAudio` and `inference.previewVoice` hooks in `src/ogbs/inference/open-host-inference.ts`) can optionally delegate to the exact same controller without duplicating HTTP logic.
- Does **not** own memory synthesis, FTS5 search, routines/cron, or transcript storage.

### 5.2 Exported TypeScript Signatures

```ts
import type { OpenGrokBotConfig } from "../config.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";
import type { ConnectHandlerContext } from "../proto/connect-framing.ts";

export const DEFAULT_OPENAI_STT_MODEL = "whisper-1";
export const DEFAULT_OPENAI_TTS_MODEL = "tts-1";
export const DEFAULT_OPENAI_TTS_VOICE = "alloy";
export const DEFAULT_MAX_AUDIO_BYTES = 16 * 1024 * 1024; // 16 MiB (matches ConnectCodec DEFAULT_READ_MAX_BYTES)
export const DEFAULT_MAX_TTS_TEXT_CHARS = 4096;
export const DEFAULT_STT_TIMEOUT_MS = 60_000;
export const DEFAULT_TTS_TIMEOUT_MS = 30_000;

export const OPENAI_NATIVE_TTS_VOICES: ReadonlySet<string>;
export const SAND_TO_OPENAI_VOICE_MAP: Readonly<Record<string, string>>;
export const SAND_VOICE_GREETING_TEXTS: Readonly<Record<string, string>>;

/**
 * Matches `registerUnary` inside `GrokBotServiceAdapter.createDispatcher()`.
 */
export type RegisterConnectUnaryFn = (
  serviceFullName: string,
  methodName: string,
  handler: (
    req: any,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options?: { allowUnauthenticated?: boolean },
) => void;

export interface TranscribeAudioInput {
  readonly audio: Uint8Array;
  readonly mimeType?: string;
  readonly language?: string;
}

export interface TranscribeAudioOutput {
  readonly text: string;
  readonly transcriptionTimeMs: bigint;
}

export interface TextToSpeechInput {
  readonly text: string;
  readonly voiceId?: string;
  readonly language?: string;
  readonly speed?: number;
  readonly withTimestamps?: boolean;
  readonly isVoicePreview?: boolean;
}

export interface TextToSpeechOutput {
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly synthesisTimeMs: bigint;
  readonly charStartMs: number[];
  readonly charEndMs: number[];
}

export interface AiAudioControllerOptions {
  readonly config: Pick<OpenGrokBotConfig, "openaiBaseUrl" | "openaiApiKey">;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly sttModel?: string;
  readonly ttsModel?: string;
  readonly defaultVoice?: string;
  readonly voiceMap?: Readonly<Record<string, string>>;
  readonly passthroughUnknownVoices?: boolean;
  readonly maxAudioBytes?: number;
  readonly maxTextChars?: number;
  readonly sttTimeoutMs?: number;
  readonly ttsTimeoutMs?: number;
}

export interface RegisterAiAudioControllerParams extends AiAudioControllerOptions {
  readonly registerUnary: RegisterConnectUnaryFn;
}

export interface AiAudioController {
  isConfigured(): boolean;
  transcribeAudio(
    input: TranscribeAudioInput,
    options?: { signal?: AbortSignal },
  ): Promise<TranscribeAudioOutput>;
  textToSpeech(
    input: TextToSpeechInput,
    options?: { signal?: AbortSignal },
  ): Promise<TextToSpeechOutput>;
  /**
   * Adapter compatible with `OpenHostInferenceOptions.previewVoice` (`e4c9fc7-core.cjs` coordinator preview).
   */
  previewVoice(
    input: { voiceId: string; greetingId?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ audioBase64: string; mimeType: string }>;
}

export function isAudioUpstreamConfigured(resolved: {
  baseUrl: string;
  apiKey: string;
}): boolean;

export function normalizeAudioMimeAndFilename(
  rawMimeType: string | undefined,
  audioBytes: Uint8Array,
): { contentType: string; filename: string };

export function resolveOpenAiTtsVoice(
  rawVoiceId: string | undefined,
  options?: {
    defaultVoice?: string;
    voiceMap?: Readonly<Record<string, string>>;
    passthroughUnknownVoices?: boolean;
  },
): string;

export function createAiAudioController(
  options: AiAudioControllerOptions,
): AiAudioController;

/**
 * Registers `aiserver.v1.AiService/TranscribeAudio` and `aiserver.v1.AiService/TextToSpeech`
 * onto the ConnectRPC unary dispatcher and returns the underlying `AiAudioController`.
 */
export function registerAiAudioController(
  params: RegisterAiAudioControllerParams,
): AiAudioController;
```

### 5.3 Dispatcher Wiring Contract (`GrokBotServiceAdapter` & `ConnectCodec`)

1. **`GrokBotServiceAdapter.createDispatcher()` Integration:**
   - Calls `registerAiAudioController({ registerUnary, config: this.deps.config, ... })` to bind:
     - `aiserver.v1.AiService/TranscribeAudio`
     - `aiserver.v1.AiService/TextToSpeech`
   - Registers companion voice persistence `aiserver.v1.GrokBotService/SetGrokBotAgentVoice` (delegating to `SandHost` `setAgentVoice({ agentId, voiceId, voiceSpeed, voiceLanguage })` after `assertAgentOwnership`, and projecting `voiceId`, `voiceSpeed`, `voiceLanguage` in `mapHostAgentToProto`).
2. **`ConnectCodec.handleNodeRequest()` Non-Unary Guard:**
   - Explicitly rejects `methodDesc.kind === MethodKind.BiDiStreaming || methodDesc.kind === MethodKind.ClientStreaming` with `ConnectRpcError.unimplemented(...)` (`HTTP 501`) so `AiService/StreamStt` probes never fall into unary protobuf decoding.
