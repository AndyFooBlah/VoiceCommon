# Technical Design Document: VoiceCommon

## 1. System Architecture

VoiceCommon is a single-page React application (Vite + TypeScript) backed by Firebase. The frontend handles the entire session lifecycle — audio capture, Gemini Live streaming, transcript sync — without a custom backend. Firebase Cloud Functions provide an extensible hook for server-side post-session processing.

```
┌──────────────────────────────────────────────┐
│                  Browser                      │
│                                               │
│  React SPA (Vite + TypeScript + Tailwind)     │
│  ├── useSession hook                          │
│  │   ├── AudioWorklet (PCM → Gemini Live)     │
│  │   ├── AudioContext (bot audio playback)    │
│  │   └── MediaRecorder (mixed audio archive)  │
│  └── Firebase SDK                             │
│      ├── Auth                                 │
│      ├── Firestore                            │
│      └── Storage                             │
└──────────┬───────────────┬────────────────────┘
           │               │
    ┌──────┴──────┐  ┌──────┴──────┐
    │  Gemini     │  │  Firebase   │
    │  Live API   │  │  (Auth +    │
    │  (Google)   │  │  Firestore  │
    └─────────────┘  │  + Storage) │
                     └──────┬──────┘
                            │ Firestore trigger
                     ┌──────┴──────────────┐
                     │  Cloud Functions    │
                     │  onSessionCompleted │
                     └─────────────────────┘
```

---

## 2. Data Model

### Firestore

#### `users/{uid}`
Created on first login.

```typescript
{
  email: string;
  displayName: string;
  createdAt: Timestamp;
  timezone?: string;         // IANA timezone, set from browser
}
```

#### `sessions/{sessionId}`
One document per voice session.

```typescript
{
  userId: string;            // Firebase UID of the session owner
  startTime: Timestamp;
  endTime: Timestamp | null;
  audioUrl: string;          // GCS download URL (empty until upload completes)
  status: 'active' | 'completed' | 'interrupted';
  durationSeconds: number;
}
```

#### `sessions/{sessionId}/transcript/entries`
Single document holding the full transcript array for the session.

```typescript
{
  entries: TranscriptEntry[];
}
```

Each `TranscriptEntry`:

```typescript
{
  role: 'user' | 'bot' | 'tool';
  text: string;
  timestamp: Timestamp;
  messageIndex?: number;       // 0-based position
  toolName?: string;           // present when role === 'tool'
  toolArgs?: Record<string, unknown>;
  toolResult?: string;         // truncated to 500 chars
}
```

### Cloud Storage

```
sessions/{userId}/{sessionId}.webm    # Mixed session audio (WebM/Opus 128kbps)
```

---

## 3. Session Lifecycle

### 3.1 Start

1. `useSession.startSession()` is called.
2. A new Firestore session document is created with `status: 'active'`.
3. `useAudioMixer.startMixer()` initializes the microphone stream and MediaRecorder.
4. `AudioContext` is created for bot audio playback (24kHz).
5. `buildLiveConnectConfig()` (`src/services/liveConnectConfig.ts`, pure) builds and validates the Live setup config: system instruction, AUDIO modality, input/output transcription, `thinkingConfig` resolved for the model, tool declarations plus the injected `endSession`, turn detection, optional `speechConfig`, session resumption and context-window compression. A model the registry marks shut down, a thinking level the model is known to reject, or a `BLOCKING` tool on an async-only model throws a `LiveConfigError` here, before a token is minted or a socket opened.
6. An ephemeral token is minted through `tokenProvider`, and `GoogleGenAI.live.connect()` opens a WebSocket to the Gemini Live API with that config on API version `LIVE_API_VERSION` (`v1alpha`; override with `liveApiVersion`). The SDK promise resolves only after the server's `setupComplete`; if the server instead closes the socket (a rejected setup), the start fails with the close code and reason rather than waiting forever.
7. An `AudioWorkletNode` (pcm-processor.js) starts streaming 16kHz PCM chunks from the microphone to Gemini via `sendRealtimeInput`.

#### Live model selection

The model defaults to `DEFAULT_LIVE_MODEL` (`gemini-live-1`) and `thinkingLevel` to `'auto'`. `src/services/liveModels.ts` is a pure registry of the known Live models: lifecycle status, release and shutdown dates, the `thinkingConfig` contract and how tool calls execute. `resolveThinkingConfig(model, requested)` turns `'auto'` into the right setup field:

| Model | Status | `thinkingConfig` contract | `'auto'` |
|---|---|---|---|
| `gemini-live-1` | current (default) | optional; MINIMAL is the server default, XHIGH rejected | MINIMAL |
| `gemini-3.8-live` | legacy (replacement `gemini-live-1`) | rejected for every level | omitted |
| `gemini-3.8-live-extended-thinking` | legacy (replacement `gemini-live-1`) | required; MINIMAL rejected | LOW |
| `gemini-3.1-flash-live-preview` | legacy | optional | MINIMAL |
| unknown id | n/a | not known | omitted; an explicit level is passed through |

The provider reports a violation of this contract by closing the WebSocket with code 1007 during setup, which reads as a connection fault. Validating in the builder turns it into an error that names the model, the value and the fix. Unknown ids are never blocked, so a model newer than the library stays usable.

The registry is the single place a model id is recorded. `src/__tests__/noRetiredModels.test.ts` fails the build if a legacy or shut-down id appears anywhere else in shipping source, and the live suite re-measures the contract for every registry model (see [TESTING.md](TESTING.md)).

### 3.2 During

**User speech:**
- The AudioWorklet captures microphone samples and sends PCM16 at 16kHz to Gemini.
- **Greeting echo mute:** when a session auto-greets, mic audio is *not* forwarded to Gemini until the opening greeting has finished playing (`micSendEnabledRef`, released in the bot-audio `onended` drain, with a `GREETING_MUTE_MAX_MS` safety cap). Speaker→mic echo of the greeting would otherwise trip the server VAD and make the native-audio model restart its greeting (the "double greeting"). The mute applies only on the initial greeting connect, not on resume. Archival recording is unaffected — the mixer captures the mic on a separate audio graph.
- Gemini returns input transcription events. These arrive in many small chunks, which are **accumulated into a single user turn** — one live-updating message bubble (so the storyteller's words stream in as they speak) and, when the turn seals, one consolidated transcript entry. A user turn seals when the bot begins responding (its first audio or output-transcription chunk), on barge-in, or on stop. This mirrors the bot-turn accumulation (`appendBotChunk`/`sealBotTurn`) with `appendUserChunk`/`sealUserTurn`.
- Turn-taking has two modes:
  - **Server VAD (default):** Gemini's automatic activity detection (`realtimeInputConfig.automaticActivityDetection`). Start-of-speech sensitivity is HIGH (quick to yield when the user starts). `endOfSpeechSensitivity` is configurable (`'HIGH'` default, `'LOW'` = less eager to end the user's turn). `endOfSpeechSilenceMs` maps to `silenceDurationMs`. On clean audio the server honours it: the live suite streams two halves of a sentence around a silent gap and `gemini-3.8-live` waits out 2500 ms and 3000 ms settings, treating both halves as one turn. In a real room, intermittent noise can retrigger server VAD and restart its silence timer, which is why a multi-second patient wait is more dependable in manual mode.
  - **Manual turn control (`manualTurnControl: true`):** disables server VAD (`automaticActivityDetection.disabled`) and drives turn boundaries from a client-side energy VAD in the mic frame handler. It sends `activityStart` on sustained speech and holds `activityEnd` until `endOfSpeechSilenceMs` of continuous silence, so the bot waits patiently through pauses. An adaptive noise floor plus a re-trigger threshold (`VAD_RETRIGGER_MS`) keep transient background-noise blips from restarting the wait. Barge-in is preserved with a stricter threshold while the bot is speaking; the mic requests `echoCancellation`/`noiseSuppression`/`autoGainControl` so bot playback doesn't trip detection.
  - All of these options are held in refs so mid-session changes apply on the next (re)connect. The resolved config is logged at connect (`[Session] VAD: …`).

**Bot response:**
- Gemini returns `inlineData` audio parts (PCM at 24kHz) which are scheduled on the AudioContext for continuous playback.
- Gemini returns text parts which accumulate into a bot turn until `turnComplete`.
- On `turnComplete`, the bot turn is flushed to the Firestore transcript.

**Tool calls:**
- Gemini emits `toolCall` events with function name and arguments.
- The `onToolCall` callback dispatches to the appropriate tool implementation.
- The result is sent back via `sendToolResponse`.
- The tool call is recorded in the transcript.
- On `gemini-3.8-live`, function calls are asynchronous unless a declaration sets `behavior: BLOCKING`: the turn that issues the call ends at once (`turnComplete` arrives right after the `toolCall`), and the spoken reply to the tool result arrives as a further turn. The legacy 3.1 preview blocks instead and sends one `turnComplete` after the reply. `gemini-3.8-live-extended-thinking` runs tools asynchronously only and speaks a filler sentence first.

- Before dispatching a tool call the hook seals whatever the bot has said so far as its own transcript entry, so the record reads bot, tool, bot in the order things happened. The early `turnComplete` of an asynchronous call therefore has nothing left to seal and changes nothing.
- Tool names (from 0.17.3, `src/services/toolNames.ts`): the Live model sometimes writes a declared name with a prefix (`thinker:resolve_time`). Before dispatching, the hook resolves the called name against the names the connection declared (taken from the config sent at connect, so `startSession` overrides and `endSession` are included): a name that is not declared, but whose part after the last colon is, runs that tool. Every function response is sent by call id under a well-formed name, never under the model's own spelling, because a `name` containing a colon makes the Live API close the session with 1007. A call that matches no declared tool is not passed to `onToolCall`; it is answered with an error that lists the declared tools, under the model's name with the offending characters replaced, and is recorded in the transcript as the model made it.
- A result is not sent for a call the server cancelled (`toolCallCancellation`, by id) or whose turn the user interrupted. The server cancels pending calls when bot speech is interrupted. If the user speaks while the bot is silent, `gemini-3.8-live` keeps the call open, and the result is sent and spoken when it arrives.

- Bookkeeping results (`silentTools`, from 0.17.1): on a model whose calls are asynchronous by default (`gemini-live-1`, `gemini-3.8-live`), every result makes the model speak again, so a bookkeeping call made mid-greeting produced a second greeting (LegacyBot#232). For a tool the app lists in `silentTools`, the result carries `scheduling: SILENT` when the bot has spoken since the issuing turn began (before the call, or while the tool ran). A listed tool called instead of speaking is answered normally, so the bot is never left silent. Models that do not accept `scheduling` never get it.

**Bot speaking state:**
- The bot counts as speaking from its first audio chunk until playback has drained **and** the provider has said the reply is fully generated (`generationComplete`, `turnComplete` or `interrupted`). An empty playback queue alone is not enough: most replies open with a one-sample chunk that finishes tens of milliseconds before the next arrives. `onBotSpeaking`, the greeting echo mute and manual-mode barge-in gating all use this state.
- On a model that reports `interactionStatus` (extended thinking), the greeting mute also waits for `IDLE`.

**Session end tool:**
- Gemini may call `endSession` when the user signals they want to stop.
- The hook acknowledges the call at once. If the bot has already said goodbye and the model's calls are asynchronous by default (`gemini-live-1`, `gemini-3.8-live`), the acknowledgement carries `scheduling: SILENT`, so the model does not speak again about the tool result.
- It then waits for the closing audio to finish playing: the playback queue must be empty for 300 ms; a closing reply that has not started yet is given 4 s to start; a model that reports `interactionStatus` must reach `IDLE`; the whole wait is capped at 12 s.
- Only then does it call `onSessionEndRequest`, which typically calls `stopSession()`. Stopping the session some other way during the wait cancels the request.

### 3.3 Stop

1. Gemini Live WebSocket is closed.
2. AudioContext is closed.
3. `useAudioMixer.stopMixer()` stops the MediaRecorder and returns the audio blob.
4. The audio blob is uploaded to `sessions/{userId}/{sessionId}.webm` in Cloud Storage.
5. The session document is updated: `status: 'completed'`, `endTime`, `durationSeconds`, `audioUrl`.
6. The `onSessionCompleted` Cloud Function fires and runs any configured post-processing.

### 3.4 Reconnection & error handling

The Live API caps a **connection at ~10 min** and an **audio session at ~15 min** (without compression), so long interviews *will* be disconnected. The session must survive that without losing the conversation or the recording.

**Session resumption (the reconnect mechanism).** `connect` enables `sessionResumption: {}` and `contextWindowCompression: { slidingWindow: {} }`. The server issues `sessionResumptionUpdate` messages with a `newHandle`, which we store. On an **unexpected disconnect** (an `onclose` that isn't an intentional stop), `resumeConnection` reconnects with `sessionResumption: { handle }` — resuming the **same** session with full context (no re-greeting). Context-window compression lets the session run past the 15-min cap.

**Continuous recording — the critical invariant.** On resume we re-establish only the Gemini WebSocket and the mic→PCM input worklet. We deliberately **do NOT stop or restart the mixer**, so the archival `MediaRecorder` runs continuously for the whole interview and produces **one file, uploaded once** at the end.

> Historical note: an earlier auto-reconnect flushed/cleared the recorder, uploaded a partial blob, and restarted the mixer; the post-reconnect segment was then uploaded to the *same* storage path, **overwriting** the first — silently losing the opening minutes. The PCM worklet's `addModule` is now registered once per AudioContext (the input context persists across resumes), keeping recording continuous.

**Halt conditions (recording integrity).** An interview must never continue unrecorded. The session halts — finalizing the complete recording once, then `connectionStatus = ERROR` with a user-facing `error` — if resumption fails `MAX_RESUME_FAILURES` (3) times in a row, or if the `MediaRecorder` fails to enter the recording state at start or emits `onerror` mid-session (`useAudioMixer.start(onRecordingError)`).

---

## 4. Audio Pipeline

### Microphone capture

```
Microphone → MediaStream → AudioContext (16kHz)
           → AudioWorkletNode (pcm-processor.js)
           → postMessage Float32Array chunks
           → encode() → Int16Array
           → Gemini Live sendRealtimeInput
```

### Bot playback

```
Gemini Live inlineData PCM → Int16Array → Float32Array
                           → AudioBuffer (24kHz)
                           → AudioBufferSourceNode
                           → scheduled on AudioContext
```

Audio chunks are scheduled sequentially using a `scheduleTime` cursor. If the lookahead exceeds 30 seconds (runaway loop), the cursor is reset and the current chunk is dropped.

### Mixed recording (archival)

`useAudioMixer` routes both the microphone stream and the bot audio through a Web Audio mixing graph into a `MediaRecorder`. The result is a single WebM/Opus file capturing the full conversation.

---

## 5. Security

### Firestore rules

- `users/{uid}`: read/write only by the owning user (UID match)
- `sessions/{sessionId}`: create requires `userId == request.auth.uid`; read/update requires the document's `userId` to match the caller
- `sessions/{sessionId}/transcript/entries`: access mirrors the parent session

### Storage rules

- `sessions/{userId}/{allPaths}`: read/write only by `request.auth.uid == userId`

### Gemini API key handling

VoiceCommon **never** accepts a long-lived Gemini API key. The only sanctioned auth path is `tokenProvider`:

```ts
initializeVoiceCommon({
  firebase: { /* ... */ },
  tokenProvider: async () => {
    // Call your own Cloud Function (which holds GEMINI_API_KEY in Secret
    // Manager and uses ai.authTokens.create to mint a single-use token).
    const result = await myMintGeminiLiveTokenCallable();
    return result; // { token: string, expireTime: string }
  },
});
```

`tokenProvider` is required by `VoiceCommonConfig` and called once per Live session opening. `useSession` uses the returned ephemeral token as the `apiKey` passed to `GoogleGenAI`; the long-lived key never reaches the browser.

The earlier `geminiApiKey?: string` field has been **removed** in 0.6.0 — even as a "local dev only" fallback it allowed key-bundling-by-accident, which is the exact incident pattern that triggered this redesign in the first place. Local dev that needs Gemini Live must implement a `tokenProvider`; the demo app in `src/index.tsx` ships a placeholder that throws an explanatory error so a missing broker fails loudly at session start instead of silently shipping a key.

### Testing against the real Live API

`@andyfooblah/voice-common/testing` is a separate, Node-only entry: a headless Live client (`LiveTestSession`), committed synthetic speech fixtures, named conformance checks and `runLiveConformance(profile, options)`. It builds its connect config with the same `buildLiveConnectConfig` the hook uses. Because it is Node test code, not browser code, it is the one place a long-lived key is accepted, always as a runtime argument from the test process environment; it never logs or stores the key and redacts it from every error. The build verifies that this entry imports only `@google/genai` and `node:` built-ins (`scripts/check-testing-entry.mjs`). See [TESTING.md](TESTING.md).

---

## 6. Built-in Tools

Each tool in `src/services/tools/` exports:
- A `FunctionDeclaration` for registration with the Gemini Live API
- An async implementation function

| Module | Tool name | External API |
|--------|-----------|-------------|
| `weather.ts` | `getWeather` | Google Maps Weather API |
| `maps.ts` | `searchPlace` | Google Maps Geocoding API |
| `maps.ts` | `getDistanceBetweenPlaces` | Google Maps Geocoding API |
| `jokes.ts` | `getJoke` | JokeAPI (jokeapi.dev) |
| `wikipedia.ts` | `searchWikipedia` | Wikipedia REST API |

All tools return plain strings. The AI uses these strings to compose natural voice responses rather than reading them verbatim.

---

## 7. Extending VoiceCommon

### Custom system instruction

`buildSessionInstruction(options)` in `src/services/gemini.ts` returns a generic instruction string. Applications can:
- Pass custom `assistantName` and `appContext` to `buildSessionInstruction`
- Replace `buildSessionInstruction` entirely with their own function
- Inject any string as `systemInstruction` in `useSession`

### Custom tools

Pass additional `FunctionDeclaration` objects in the `tools` array to `useSession`, and handle their calls in `onToolCall`. The built-in `allTools` array can be spread alongside custom tools.

### Post-session processing

Edit `functions/src/index.ts` → `onSessionCompleted` to add server-side logic triggered after each session completes.
