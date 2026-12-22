// Copyright 2026 Andrew Brook
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Offline tests for LiveTestSession, the checks and runLiveConformance,
 * driven by a fake `@google/genai` whose "server" the tests script. No
 * network, no key. The real API is exercised by `npm run test:live`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DEFAULT_LIVE_CHECKS,
  LIVE_API_VERSION,
  LiveSetupError,
  LiveTestSession,
  LiveWaitError,
  assertLiveConformance,
  buildLiveConnectConfig,
  buildProfileConnectConfig,
  canarySilentToolResponse,
  canaryThinkingContract,
  canaryToolResponseName,
  canaryToolBehaviorContract,
  canaryToolCallOrdering,
  checkModelListed,
  checkSetupAccepted,
  checkTextTurn,
  checkToolRoundTrip,
  formatLiveConformanceReport,
  formatLiveTrace,
  resolveThinkingConfig,
  runLiveConformance,
} from '../../testing';

// ---------------------------------------------------------------------------
// Fake SDK
// ---------------------------------------------------------------------------

interface FakeServer {
  params: any;
  sent: Array<[kind: string, payload: any]>;
  /** Server accepts the setup: open, setupComplete, connect() resolves. */
  accept(): void;
  /** Server rejects the setup: open, then close. connect() never settles. */
  reject(code: number, reason: string): void;
  emit(message: any): void;
  close(code: number, reason: string): void;
}

const fake = vi.hoisted(() => ({
  clients: [] as any[],
  servers: [] as any[],
  onConnect: null as null | ((server: any) => void),
  /** What `models.list` enumerates. */
  listed: [] as Array<{ name: string; supportedActions?: string[] }>,
  /** What `models.get` resolves, by bare id; anything else 404s. */
  gettable: {} as Record<string, { name: string; supportedActions?: string[] }>,
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  class FakeGoogleGenAI {
    live: any;
    models: any;
    constructor(options: any) {
      fake.clients.push(options);
      this.models = {
        list: async () =>
          (async function* () {
            for (const m of fake.listed) yield m;
          })(),
        get: async ({ model }: { model: string }) => {
          const hit = fake.gettable[model.replace(/^models\//, '')];
          if (!hit) throw new Error(`{"error":{"code":404,"message":"Model is not found: models/${model}"}}`);
          return hit;
        },
      };
      this.live = {
        connect: (params: any) =>
          new Promise((resolve) => {
            const sent: Array<[string, any]> = [];
            let closed = false;
            const close = (code: number, reason: string) => {
              if (closed) return;
              closed = true;
              params.callbacks.onclose({ code, reason });
            };
            const session = {
              sendRealtimeInput: (p: any) => sent.push(['realtimeInput', p]),
              sendClientContent: (p: any) => sent.push(['clientContent', p]),
              sendToolResponse: (p: any) => {
                sent.push(['toolResponse', p]);
                server.onToolResponse?.(p);
              },
              close: () => close(1000, ''),
            };
            const server: any = {
              params,
              sent,
              accept: () => {
                params.callbacks.onopen?.();
                params.callbacks.onmessage({ setupComplete: {} });
                resolve(session);
              },
              reject: (code: number, reason: string) => {
                params.callbacks.onopen?.();
                close(code, reason);
              },
              emit: (message: any) => params.callbacks.onmessage(message),
              close,
            };
            fake.servers.push(server);
            queueMicrotask(() => (fake.onConnect ?? ((s: any) => s.accept()))(server));
          }),
      };
    }
  }
  return { ...actual, GoogleGenAI: FakeGoogleGenAI };
});

const audioPart = (bytes: number) => ({
  serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(bytes).toString('base64') } }] } },
});
const KEY = 'test-key-not-a-real-credential';
// A gemini-3.8-live config (thinking omitted), matching the model paired with it
// in the checks below. The default model (gemini-live-1) now sends MINIMAL.
const CONFIG = buildLiveConnectConfig({ systemInstruction: 'test', model: 'gemini-3.8-live' });

function lastServer(): FakeServer {
  return fake.servers[fake.servers.length - 1];
}

/** A scripted server that answers any text with a short spoken reply. */
function talkativeServer(reply = 'Hello there.') {
  return (server: any) => {
    server.accept();
    const original = server.sent.push.bind(server.sent);
    server.sent.push = (entry: [string, any]) => {
      const n = original(entry);
      if (entry[0] === 'realtimeInput' && typeof entry[1].text === 'string') {
        queueMicrotask(() => {
          server.emit(audioPart(4800));
          server.emit({ serverContent: { outputTranscription: { text: reply } } });
          server.emit({ serverContent: { generationComplete: true } });
          server.emit({ serverContent: { turnComplete: true } });
        });
      }
      return n;
    };
  };
}

beforeEach(() => {
  fake.clients.length = 0;
  fake.servers.length = 0;
  fake.onConnect = null;
  fake.listed = [];
  fake.gettable = {};
});

// ---------------------------------------------------------------------------
// LiveTestSession
// ---------------------------------------------------------------------------

describe('LiveTestSession.connect', () => {
  it('connects with the key on the pinned API version and records setup', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'gemini-3.8-live', config: CONFIG });
    expect(fake.clients[0]).toEqual({ apiKey: KEY, httpOptions: { apiVersion: LIVE_API_VERSION } });
    expect(lastServer().params.model).toBe('gemini-3.8-live');
    expect(lastServer().params.config).toBe(CONFIG);
    expect(session.trace.map((e) => e.type)).toEqual(['open', 'setupComplete']);
    expect(session.closed).toBeNull();
    await session.close();
    expect(session.closed).toEqual({ code: 1000, reason: '' });
  });

  it('uses an ephemeral token and an explicit API version when given', async () => {
    const session = await LiveTestSession.connect({
      ephemeralToken: 'auth_tokens/abcdef123456',
      apiVersion: 'v1beta',
      model: 'gemini-3.8-live',
      config: CONFIG,
    });
    expect(fake.clients[0]).toEqual({ apiKey: 'auth_tokens/abcdef123456', httpOptions: { apiVersion: 'v1beta' } });
    await session.close();
  });

  it('needs exactly one credential', async () => {
    await expect(LiveTestSession.connect({ model: 'm', config: {} })).rejects.toThrow(/needs an apiKey or an ephemeralToken/);
    await expect(
      LiveTestSession.connect({ apiKey: KEY, ephemeralToken: 'auth_tokens/x', model: 'm', config: {} }),
    ).rejects.toThrow(/not both/);
  });

  it('turns a rejected setup into a LiveSetupError carrying the close code and reason', async () => {
    // The SDK promise never settles here; only the close event arrives.
    fake.onConnect = (server) => server.reject(1007, 'Thinking level is not supported for this model.');
    const error = await LiveTestSession.connect({ apiKey: KEY, model: 'gemini-3.8-live', config: CONFIG }).catch((e) => e);
    expect(error).toBeInstanceOf(LiveSetupError);
    expect(error.code).toBe(1007);
    expect(error.reason).toBe('Thinking level is not supported for this model.');
    expect(error.message).toContain('socket closed with 1007');
    expect(error.message).toContain('before setupComplete');
  });

  it('redacts the credential from a rejection reason', async () => {
    fake.onConnect = (server) => server.reject(1008, `API key ${KEY} is not valid`);
    const error = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} }).catch((e) => e);
    expect(error).toBeInstanceOf(LiveSetupError);
    expect(error.message).not.toContain(KEY);
    expect(error.reason).toBe('API key [REDACTED] is not valid');
  });

  it('times out when the server never answers', async () => {
    fake.onConnect = () => {};
    const error = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {}, connectTimeoutMs: 30 }).catch((e) => e);
    expect(error).toBeInstanceOf(LiveSetupError);
    expect(error.message).toMatch(/Timed out after 30 ms/);
  });

  it('never keeps the credential on the session object or in the trace', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'gemini-3.8-live', config: CONFIG });
    session.sendText('hello');
    expect(JSON.stringify(session.trace)).not.toContain(KEY);
    const own = Object.values(session as unknown as Record<string, unknown>)
      .filter((v) => typeof v === 'string' || (typeof v === 'object' && v !== null && !('sendRealtimeInput' in v)))
      .map((v) => {
        try {
          return JSON.stringify(v);
        } catch {
          return '';
        }
      })
      .join('|');
    expect(own).not.toContain(KEY);
    await session.close();
  });
});

describe('LiveTestSession trace and helpers', () => {
  it('records every kind of server event', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {}, captureOutputAudio: true });
    const server = lastServer();
    server.emit({ sessionResumptionUpdate: { resumable: true, newHandle: 'HANDLE-123456789' } });
    server.emit({ serverContent: { inputTranscription: { text: 'what is the capital' } } });
    server.emit(audioPart(960));
    server.emit(audioPart(480));
    server.emit({ serverContent: { outputTranscription: { text: 'Paris.' } } });
    server.emit({ toolCall: { functionCalls: [{ id: 'call_1', name: 'getWeather', args: { city: 'Paris' } }] } });
    server.emit({ toolCallCancellation: { ids: ['call_1'] } });
    server.emit({ serverContent: { interrupted: true } });
    server.emit({ serverContent: { generationComplete: true, turnComplete: true } });
    server.emit({ goAway: { timeLeft: '10s' } });
    server.emit({ usageMetadata: { totalTokenCount: 12, promptTokenCount: 8, responseTokenCount: 4 } });
    server.emit({ interactionStatus: 'IDLE' });

    expect(session.trace.map((e) => e.type)).toEqual([
      'open', 'setupComplete', 'sessionResumptionUpdate', 'inputTranscription', 'audio', 'audio',
      'outputTranscription', 'toolCall', 'toolCallCancellation', 'interrupted', 'generationComplete',
      'turnComplete', 'goAway', 'usage', 'interactionStatus',
    ]);
    expect(session.audioBytes()).toBe(1440);
    expect(session.outputAudioPcm().byteLength).toBe(1440);
    expect(session.inputText()).toBe('what is the capital');
    expect(session.outputText()).toBe('Paris.');
    expect(session.latestResumptionHandle()).toBe('HANDLE-123456789');
    expect(session.first('toolCall')?.calls).toEqual([{ id: 'call_1', name: 'getWeather', args: { city: 'Paris' } }]);
    expect(session.events('audio', session.mark())).toEqual([]);

    const text = formatLiveTrace(session.trace).join('\n');
    expect(text).toContain('audio x2 (0.03 s)');
    expect(text).toContain('"handle":"HANDLE…"');
    expect(text).not.toContain('HANDLE-123456789');
    await session.close();
  });

  it('sends text, activity signals and tool responses in the shapes the hook uses', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    const server = lastServer();
    session.sendText('hello');
    session.sendClientText('typed turn');
    session.activityStart();
    session.activityEnd();
    session.audioStreamEnd();
    session.respondToTool({ id: 'call_9', name: 'getWeather' }, 'sunny');
    session.respondToTool({ id: 'call_10', name: 'getWeather' }, { tempC: 18 });
    expect(server.sent).toEqual([
      ['realtimeInput', { text: 'hello' }],
      ['clientContent', { turns: [{ role: 'user', parts: [{ text: 'typed turn' }] }], turnComplete: true }],
      ['realtimeInput', { activityStart: {} }],
      ['realtimeInput', { activityEnd: {} }],
      ['realtimeInput', { audioStreamEnd: true }],
      ['toolResponse', { functionResponses: [{ id: 'call_9', name: 'getWeather', response: { result: 'sunny' } }] }],
      ['toolResponse', { functionResponses: [{ id: 'call_10', name: 'getWeather', response: { tempC: 18 } }] }],
    ]);
    await session.close();
  });

  it('answers a tool call under a well-formed name, as the hook does; verbatimName sends it untouched', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    const server = lastServer();
    // The model wrote the declared name with a prefix (VoiceCommon#96).
    session.respondToTool({ id: 'call_1', name: 'thinker:getWeather' }, 'sunny');
    session.respondToTool({ id: 'call_2', name: 'thinker:getWeather' }, 'sunny', { verbatimName: true });
    session.respondToTool({ id: 'call_3', name: '' }, 'sunny');
    const names = server.sent.map(([, payload]) => [payload.functionResponses[0].id, payload.functionResponses[0].name]);
    expect(names).toEqual([
      ['call_1', 'thinker_getWeather'],
      ['call_2', 'thinker:getWeather'],
      ['call_3', 'unknown_tool'],
    ]);
    // The trace records the name that was sent.
    expect(session.events('sentToolResponse').map((e) => e.name)).toEqual([
      'thinker_getWeather',
      'thinker:getWeather',
      'unknown_tool',
    ]);
  });

  it('streams PCM in 100 ms chunks of 16 kHz audio', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    const pcm = Buffer.alloc(8000, 7); // 250 ms
    await session.sendAudioPcm16k(pcm, { realtime: false, label: 'x' });
    const chunks = lastServer().sent.map(([, p]) => p.audio);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((c: any) => c.mimeType === 'audio/pcm;rate=16000')).toBe(true);
    expect(chunks.map((c: any) => Buffer.from(c.data, 'base64').byteLength)).toEqual([3200, 3200, 1600]);
    expect(session.events('sentAudioStart')[0]).toMatchObject({ ms: 250, label: 'x' });
    expect(session.events('sentAudioEnd')[0]).toMatchObject({ complete: true });
    await session.close();
  });

  it('paces audio in real time by default', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    const started = Date.now();
    await session.sendSilence(300);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    await session.close();
  });

  it('waitFor resolves on a later event, honours `since`, and times out with a clear error', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    const server = lastServer();
    server.emit({ serverContent: { turnComplete: true } });
    const since = session.mark();
    setTimeout(() => server.emit({ serverContent: { turnComplete: true } }), 20);
    const event = await session.waitForType('turnComplete', 1_000, { since });
    expect(session.trace.indexOf(event)).toBe(since);

    const error = await session
      .waitFor(() => false, 30, { since: session.mark(), description: 'something impossible' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(LiveWaitError);
    expect(error.message).toBe('Timed out after 30 ms waiting for something impossible');
    expect(error.closed).toBeNull();
    await session.close();
  });

  it('waitFor fails fast, with the close code, when the socket closes', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    setTimeout(() => lastServer().close(1011, 'Internal error'), 10);
    const error = await session.waitForType('turnComplete', 5_000, { since: session.mark() }).catch((e) => e);
    expect(error).toBeInstanceOf(LiveWaitError);
    expect(error.closed).toEqual({ code: 1011, reason: 'Internal error' });
    expect(error.message).toContain('1011');
    expect(() => session.sendText('x')).toThrow(/Session is closed \(1011/);
  });

  it('keeps an open microphone streaming while it waits, when asked', async () => {
    const session = await LiveTestSession.connect({ apiKey: KEY, model: 'm', config: {} });
    const server = lastServer();
    setTimeout(() => server.emit({ serverContent: { turnComplete: true } }), 250);
    await session.waitForType('turnComplete', 2_000, { since: session.mark(), streamSilence: true });
    const silentChunks = server.sent.filter(([kind, p]) => kind === 'realtimeInput' && p.audio);
    expect(silentChunks.length).toBeGreaterThanOrEqual(2);
    expect(Buffer.from(silentChunks[0][1].audio.data, 'base64').every((b) => b === 0)).toBe(true);
    await session.close();
  });
});

// ---------------------------------------------------------------------------
// Checks against the fake server
// ---------------------------------------------------------------------------

describe('checks', () => {
  const target = { apiKey: KEY, model: 'gemini-3.8-live', config: CONFIG };

  it('setup: pass, with metrics', async () => {
    const result = await checkSetupAccepted(target);
    expect(result).toMatchObject({ name: 'setup', pass: true, status: 'pass' });
    expect(result.metrics).toMatchObject({ toolDeclarations: 1, thinkingLevel: 'omitted' });
    expect(result.trace).toBeUndefined();
  });

  it('setup: fail reports the close code, the reason and a trace', async () => {
    fake.onConnect = (server) => server.reject(1007, 'Request contains an invalid argument.');
    const result = await checkSetupAccepted(target);
    expect(result).toMatchObject({ pass: false, status: 'fail' });
    expect(result.detail).toContain('1007');
    expect(result.detail).toContain('Request contains an invalid argument.');
    expect(result.metrics).toMatchObject({ closeCode: 1007 });
  });

  it('text-turn: pass when audio, transcription and turnComplete arrive', async () => {
    fake.onConnect = talkativeServer('Hello there.');
    const result = await checkTextTurn(target);
    expect(result).toMatchObject({ pass: true, status: 'pass' });
    expect(result.metrics).toMatchObject({ reply: 'Hello there.', audioSeconds: 0.1 });
  });

  it('text-turn: fail when the bot sends no audio, with a trace attached', async () => {
    fake.onConnect = (server) => {
      server.accept();
      setTimeout(() => server.emit({ serverContent: { turnComplete: true } }), 5);
    };
    const result = await checkTextTurn(target);
    expect(result).toMatchObject({ pass: false, status: 'fail' });
    expect(result.detail).toMatch(/no bot audio/);
    expect(result.trace?.join('\n')).toContain('turnComplete');
  });

  it('tool-round-trip: handles a turnComplete that precedes the spoken reply (async function calling)', async () => {
    fake.onConnect = (server) => {
      server.accept();
      server.onToolResponse = () => {
        // gemini-3.8-live: the calling turn ends first, then the reply starts.
        server.emit({ serverContent: { generationComplete: true } });
        server.emit({ serverContent: { turnComplete: true } });
        setTimeout(() => {
          server.emit(audioPart(4800));
          server.emit({ serverContent: { outputTranscription: { text: 'The code word is marigold.' } } });
          server.emit({ serverContent: { turnComplete: true } });
        }, 10);
      };
      setTimeout(
        () => server.emit({ toolCall: { functionCalls: [{ id: 'call_42', name: 'lookupConformanceCodeWord', args: {} }] } }),
        5,
      );
    };
    const result = await checkToolRoundTrip(target);
    expect(result).toMatchObject({ pass: true, status: 'pass' });
    expect(result.metrics).toMatchObject({ callIdPrefix: 'call', turnCompleteBeforeReply: true });
    // The built-in probe tool was added to the app's own declarations.
    const declared = lastServer().params.config.tools[0].functionDeclarations.map((d: any) => d.name);
    expect(declared).toEqual(['endSession', 'lookupConformanceCodeWord']);
  });

  it('tool-round-trip: hears the answer a turn after the filler ends (gemini-live-1)', async () => {
    // Measured 2026-12-21 in CarBot and weatherbot-app: the bot is still
    // finishing "let me check that for you" when the result goes back; that
    // utterance ends, and the answer follows as a further turn.
    fake.onConnect = (server) => {
      server.accept();
      server.onToolResponse = () => {
        server.emit(audioPart(2400));
        server.emit({ serverContent: { outputTranscription: { text: 'for you.' } } });
        server.emit({ serverContent: { turnComplete: true } });
        setTimeout(() => {
          server.emit(audioPart(4800));
          server.emit({ serverContent: { outputTranscription: { text: ' The code word is marigold.' } } });
          server.emit({ serverContent: { turnComplete: true } });
        }, 30);
      };
      setTimeout(() => {
        server.emit(audioPart(2400));
        server.emit({ serverContent: { outputTranscription: { text: 'Let me check that' } } });
        server.emit({ toolCall: { functionCalls: [{ id: 'call_7', name: 'lookupConformanceCodeWord', args: {} }] } });
      }, 5);
    };
    const result = await checkToolRoundTrip(target, undefined, { replyQuietMs: 500 });
    expect(result).toMatchObject({ pass: true, status: 'pass' });
    expect(result.metrics).toMatchObject({ replyTurns: 2, spokeBeforeToolResponse: true });
    expect(String(result.metrics?.reply)).toMatch(/marigold/);
  });

  it('tool-round-trip: still fails when the expected words never come', async () => {
    fake.onConnect = (server) => {
      server.accept();
      server.onToolResponse = () => {
        server.emit(audioPart(2400));
        server.emit({ serverContent: { outputTranscription: { text: 'for you.' } } });
        server.emit({ serverContent: { turnComplete: true } });
      };
      setTimeout(
        () => server.emit({ toolCall: { functionCalls: [{ id: 'call_8', name: 'lookupConformanceCodeWord', args: {} }] } }),
        5,
      );
    };
    const started = Date.now();
    const result = await checkToolRoundTrip(target, undefined, { replyQuietMs: 300 });
    expect(result).toMatchObject({ pass: false, status: 'fail' });
    expect(result.detail).toMatch(/reply "for you\." does not mention "marigold"/);
    expect(result.metrics).toMatchObject({ replyTurns: 1 });
    // It gave up after the quiet window, not the 30 s timeout.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('tool-round-trip: a call written as thinker:<tool> is the wanted call, answered without a colon', async () => {
    fake.onConnect = (server) => {
      server.accept();
      server.onToolResponse = (payload: any) => {
        // The real provider closes with 1007 on a colon in the response name.
        if (payload.functionResponses[0].name.includes(':')) {
          server.close(1007, 'Unsupported BidiGenerateContent field(s) for this model: tool_response.function_responses.name');
          return;
        }
        server.emit(audioPart(4800));
        server.emit({ serverContent: { outputTranscription: { text: 'The code word is marigold.' } } });
        server.emit({ serverContent: { turnComplete: true } });
      };
      setTimeout(
        () => server.emit({ toolCall: { functionCalls: [{ id: 'call_7', name: 'thinker:lookupConformanceCodeWord', args: {} }] } }),
        5,
      );
    };
    const result = await checkToolRoundTrip(target, undefined, { replyQuietMs: 100 });
    expect(result).toMatchObject({ pass: true, status: 'pass' });
    expect(result.metrics).toMatchObject({ otherToolsCalled: '' });
    const response = lastServer().sent.find(([kind]) => kind === 'toolResponse')![1].functionResponses[0];
    expect(response).toMatchObject({ id: 'call_7', name: 'thinker_lookupConformanceCodeWord' });
  });

  it('tool-round-trip: fails without connecting when the probed tool is not declared', async () => {
    const result = await checkToolRoundTrip(target, { prompt: 'x', expectTool: 'notDeclared' });
    expect(result).toMatchObject({ pass: false, status: 'fail' });
    expect(result.detail).toContain("'notDeclared' is not declared");
    expect(fake.servers).toHaveLength(0);
  });
});

describe('provider-contract canaries', () => {
  /** A fake server that enforces whatever thinking contract it is given. */
  function serverWithThinkingContract(accepts: (level: string | undefined) => boolean) {
    return (server: any) => {
      const level = server.params.config.thinkingConfig?.thinkingLevel as string | undefined;
      if (accepts(level)) server.accept();
      else server.reject(1007, 'Thinking level is not supported for this model.');
    };
  }

  it('passes when the server behaves as the registry says', async () => {
    fake.onConnect = serverWithThinkingContract((level) => level === undefined);
    const result = await canaryThinkingContract(KEY, 'gemini-3.8-live');
    expect(result).toMatchObject({ pass: true, status: 'pass', name: 'thinking-contract:gemini-3.8-live' });
    expect(result.metrics).toEqual({
      none: 'accepted', MINIMAL: 'rejected(1007)', LOW: 'rejected(1007)', MEDIUM: 'rejected(1007)', HIGH: 'rejected(1007)',
    });
    // One setup attempt per request, each sending exactly what was asked.
    expect(fake.servers.map((s) => s.params.config.thinkingConfig?.thinkingLevel)).toEqual([
      undefined, 'MINIMAL', 'LOW', 'MEDIUM', 'HIGH',
    ]);
  });

  it('reports CONTRACT CHANGED, not a plain failure, when the server flips', async () => {
    // Suppose gemini-3.8-live starts accepting LOW.
    fake.onConnect = serverWithThinkingContract((level) => level === undefined || level === 'LOW');
    const result = await canaryThinkingContract(KEY, 'gemini-3.8-live');
    expect(result.status).toBe('contract-changed');
    expect(result.pass).toBe(false);
    expect(result.detail).toContain('PROVIDER CONTRACT CHANGED');
    expect(result.detail).toContain('LOW: registry says rejected, server accepted');
    expect(result.detail).toContain('src/services/liveModels.ts');
  });

  it('reports CONTRACT CHANGED when extended-thinking stops rejecting MINIMAL', async () => {
    fake.onConnect = serverWithThinkingContract((level) => level !== undefined);
    const result = await canaryThinkingContract(KEY, 'gemini-3.8-live-extended-thinking');
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('MINIMAL: registry says rejected, server accepted');
  });

  it('treats a non-1007 close as inconclusive (fail), not as a contract change', async () => {
    fake.onConnect = (server) => server.reject(1011, 'Internal error');
    const result = await canaryThinkingContract(KEY, 'gemini-3.8-live');
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('could not measure');
  });

  it('skips a model the registry does not know', async () => {
    const result = await canaryThinkingContract(KEY, 'gemini-99-live-future');
    expect(result).toMatchObject({ status: 'skipped', pass: true });
    expect(fake.servers).toHaveLength(0);
  });

  it('tool-behavior canary: BLOCKING is rejected only by async-only models', async () => {
    const enforce = (server: any) => {
      const behavior = server.params.config.tools?.[0]?.functionDeclarations?.[0]?.behavior;
      const asyncOnly = server.params.model === 'gemini-3.8-live-extended-thinking';
      if (asyncOnly && behavior === 'BLOCKING') server.reject(1007, 'BLOCKING function calls are not supported for this model.');
      else server.accept();
    };
    fake.onConnect = enforce;
    expect((await canaryToolBehaviorContract(KEY, 'gemini-3.8-live-extended-thinking')).status).toBe('pass');
    expect((await canaryToolBehaviorContract(KEY, 'gemini-3.8-live')).status).toBe('pass');
    // The async-only model is sent a thinking level it accepts, so only the tool is under test.
    expect(fake.servers[0].params.config.thinkingConfig).toEqual(resolveThinkingConfig('gemini-3.8-live-extended-thinking', 'auto'));

    fake.onConnect = (server) => server.accept();
    const flipped = await canaryToolBehaviorContract(KEY, 'gemini-3.8-live-extended-thinking');
    expect(flipped.status).toBe('contract-changed');
  });
});

describe('tool-call ordering canary', () => {
  /**
   * A scripted server that calls the probe tool and then replies, in the
   * event order of the given style.
   */
  function toolServer(style: 'async-early-turn-complete' | 'blocking' | 'extended-thinking', idPrefix = style === 'blocking' ? 'fc_' : 'call_') {
    return (server: any) => {
      server.accept();
      const reply = (extra: Record<string, unknown> = {}) => {
        server.emit(audioPart(4800));
        server.emit({ serverContent: { outputTranscription: { text: 'The code word is marigold.' } } });
        server.emit({ serverContent: { generationComplete: true } });
        server.emit({ serverContent: { turnComplete: true, ...extra } });
      };
      server.onToolResponse = () => setTimeout(() => reply(style === 'extended-thinking' ? { interactionStatus: 'IDLE' } : {}), 5);
      setTimeout(() => {
        if (style === 'extended-thinking') {
          // Filler speech, then turnComplete while still IN_PROGRESS, then the call.
          server.emit(audioPart(2400));
          server.emit({ serverContent: { generationComplete: true } });
          server.emit({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } });
        }
        server.emit({ toolCall: { functionCalls: [{ id: `${idPrefix}1`, name: 'lookupConformanceCodeWord', args: {} }] } });
        if (style === 'async-early-turn-complete') {
          server.emit({ serverContent: { generationComplete: true } });
          server.emit({ serverContent: { turnComplete: true } });
        }
      }, 5);
    };
  }

  it.each([
    ['gemini-3.8-live', 'async-early-turn-complete'],
    ['gemini-3.1-flash-live-preview', 'blocking'],
    ['gemini-3.8-live-extended-thinking', 'extended-thinking'],
  ] as const)('passes when %s orders events as the registry says', async (model, style) => {
    fake.onConnect = toolServer(style);
    const result = await canaryToolCallOrdering(KEY, model);
    expect(result.detail).toContain('matches the registry');
    expect(result).toMatchObject({ status: 'pass', pass: true, name: `tool-call-ordering:${model}` });
  });

  it('records the observed order in the metrics', async () => {
    fake.onConnect = toolServer('async-early-turn-complete');
    const result = await canaryToolCallOrdering(KEY, 'gemini-3.8-live');
    expect(result.metrics).toMatchObject({
      turnCompleteBetweenCallAndReply: true,
      asynchronousCall: true,
      interactionStatus: 'none',
      order: 'toolCall > generationComplete > turnComplete > <toolResponse> > audio > generationComplete > turnComplete',
    });
  });

  it('reports CONTRACT CHANGED when gemini-3.8-live stops completing the calling turn early', async () => {
    fake.onConnect = toolServer('blocking', 'call_');
    const result = await canaryToolCallOrdering(KEY, 'gemini-3.8-live');
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('PROVIDER CONTRACT CHANGED');
    expect(result.detail).toContain('registry says a turnComplete arrives between the toolCall and the reply, but it did not');
    expect(result.detail).toContain('scripts/capture-live-traces.mjs');
  });

  it('reports CONTRACT CHANGED when the 3.1 preview starts completing the calling turn early', async () => {
    fake.onConnect = toolServer('async-early-turn-complete', 'fc_');
    const result = await canaryToolCallOrdering(KEY, 'gemini-3.1-flash-live-preview');
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('does not arrive between the toolCall and the reply, but it did');
  });

  it('reports CONTRACT CHANGED when extended-thinking stops reporting interactionStatus', async () => {
    fake.onConnect = toolServer('blocking', 'call_');
    const result = await canaryToolCallOrdering(KEY, 'gemini-3.8-live-extended-thinking');
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('registry says the model reports interactionStatus, but it did not');
  });

  it('reports CONTRACT CHANGED when a blocking model starts issuing asynchronous call ids', async () => {
    fake.onConnect = toolServer('blocking', 'call_');
    const result = await canaryToolCallOrdering(KEY, 'gemini-3.1-flash-live-preview');
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('registry says calls are blocking');
  });

  it('fails (inconclusive), not contract-changed, when the tool is never called', async () => {
    fake.onConnect = (server) => server.accept();
    const result = await canaryToolCallOrdering(KEY, 'gemini-3.8-live', { timeoutMs: 40 });
    expect(result.status).toBe('fail');
  });

  it('skips a model with no ordering recorded', async () => {
    expect((await canaryToolCallOrdering(KEY, 'gemini-99-live-future')).status).toBe('skipped');
    expect(fake.servers).toHaveLength(0);
  });
});

describe('silent tool response canary', () => {
  function serverThatSpeaksAfterResponse(speaks: boolean) {
    return (server: any) => {
      server.accept();
      server.onToolResponse = (payload: any) => {
        server.lastResponse = payload;
        if (speaks) {
          setTimeout(() => {
            server.emit(audioPart(4800));
            server.emit({ serverContent: { outputTranscription: { text: 'The session has ended.' } } });
          }, 5);
        }
      };
      setTimeout(
        () => server.emit({ toolCall: { functionCalls: [{ id: 'call_1', name: 'lookupConformanceCodeWord', args: {} }] } }),
        5,
      );
    };
  }

  it('passes when nothing is spoken after a SILENT response, and really sends SILENT', async () => {
    fake.onConnect = serverThatSpeaksAfterResponse(false);
    const result = await canarySilentToolResponse(KEY, 'gemini-3.8-live', { quietMs: 60 });
    expect(result).toMatchObject({ status: 'pass', pass: true });
    expect(lastServer().sent.find(([kind]) => kind === 'toolResponse')![1].functionResponses[0].scheduling).toBe('SILENT');
  });

  it('reports CONTRACT CHANGED when the model speaks anyway', async () => {
    fake.onConnect = serverThatSpeaksAfterResponse(true);
    const result = await canarySilentToolResponse(KEY, 'gemini-3.8-live', { quietMs: 60 });
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('The session has ended.');
  });

  it('reports CONTRACT CHANGED when SILENT closes the session', async () => {
    fake.onConnect = (server) => {
      serverThatSpeaksAfterResponse(false)(server);
      const inner = server.onToolResponse;
      server.onToolResponse = (p: any) => {
        inner(p);
        server.close(1007, 'Function response scheduling is not supported for this model.');
      };
    };
    const result = await canarySilentToolResponse(KEY, 'gemini-3.8-live', { quietMs: 60 });
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain('closed the session');
  });

  it.each(['gemini-3.1-flash-live-preview', 'gemini-3.8-live-extended-thinking', 'gemini-99-live-future'])(
    'skips %s, which useSession never sends SILENT to',
    async (model) => {
      expect((await canarySilentToolResponse(KEY, model)).status).toBe('skipped');
      expect(fake.servers).toHaveLength(0);
    },
  );
});

describe('tool response name canary', () => {
  const COLON_CLOSE = 'Unsupported BidiGenerateContent field(s) for this model: tool_response.function_responses.name';
  /** A fake provider: calls the probe tool, then reacts to the response's name. */
  function serverWithNameRule(rule: { colonCloses: boolean; undeclaredCloses?: boolean }) {
    return (server: any) => {
      server.accept();
      server.onToolResponse = (payload: any) => {
        const name: string = payload.functionResponses[0].name;
        if (name.includes(':') && rule.colonCloses) return server.close(1007, COLON_CLOSE);
        if (!name.includes(':') && rule.undeclaredCloses) return server.close(1007, 'Unknown function.');
        setTimeout(() => {
          server.emit(audioPart(4800));
          server.emit({ serverContent: { outputTranscription: { text: 'The code word is marigold.' } } });
          server.emit({ serverContent: { turnComplete: true } });
        }, 5);
      };
      setTimeout(
        () => server.emit({ toolCall: { functionCalls: [{ id: `call_${fake.servers.length}`, name: 'lookupConformanceCodeWord', args: {} }] } }),
        5,
      );
    };
  }
  const sentNames = () =>
    fake.servers.map((server) => server.sent.find(([kind]: [string]) => kind === 'toolResponse')![1].functionResponses[0].name);

  it('passes, and reproduces the 1007 close, when a colon closes the session and a well-formed name does not', async () => {
    fake.onConnect = serverWithNameRule({ colonCloses: true });
    const result = await canaryToolResponseName(KEY, 'gemini-live-1', { settleMs: 200 });
    expect(result).toMatchObject({ name: 'tool-response-name:gemini-live-1', status: 'pass', pass: true });
    // Two sessions: a well-formed undeclared name, then the model's prefixed spelling sent verbatim.
    expect(sentNames()).toEqual(['thinker_lookupConformanceCodeWord', 'thinker:lookupConformanceCodeWord']);
    expect(result.metrics).toMatchObject({
      wellFormedUndeclaredNameSession: 'open',
      wellFormedUndeclaredNameReply: 'The code word is marigold.',
      colonNameSession: 'closed(1007)',
      colonNameCloseReason: COLON_CLOSE,
    });
    expect(result.detail).toContain('still closes it (1007)');
  });

  it('still passes, and says so, if the provider stops closing the session on a colon', async () => {
    fake.onConnect = serverWithNameRule({ colonCloses: false });
    const result = await canaryToolResponseName(KEY, 'gemini-live-1', { settleMs: 200 });
    expect(result.status).toBe('pass');
    expect(result.metrics).toMatchObject({ colonNameSession: 'open' });
    expect(result.detail).toContain('no longer closes it');
  });

  it('reports CONTRACT CHANGED when a well-formed undeclared name closes the session', async () => {
    fake.onConnect = serverWithNameRule({ colonCloses: true, undeclaredCloses: true });
    const result = await canaryToolResponseName(KEY, 'gemini-live-1', { settleMs: 200 });
    expect(result.status).toBe('contract-changed');
    expect(result.detail).toContain("'thinker_lookupConformanceCodeWord' closed the session (1007");
  });
});

// ---------------------------------------------------------------------------
// model-listed
// ---------------------------------------------------------------------------

describe('checkModelListed', () => {
  it('passes when models.list enumerates the id with bidiGenerateContent', async () => {
    fake.listed = [{ name: 'models/gemini-3.8-live', supportedActions: ['bidiGenerateContent'] }];
    const result = await checkModelListed(KEY, 'gemini-3.8-live');
    expect(result).toMatchObject({ name: 'model-listed', pass: true, status: 'pass' });
    // @google/genai 3.x defaults to v1, where the Live models 404: the catalogue calls must pin v1beta.
    expect(fake.clients).toEqual([{ apiKey: KEY, httpOptions: { apiVersion: 'v1beta' } }]);
  });

  it('warns (still passing) when the id is not enumerated but models.get resolves it', async () => {
    // Measured 2026-12-21: gemini-live-1 resolves and connects, but models.list
    // omits it and its resource declares no supportedActions.
    fake.listed = [{ name: 'models/gemini-4-live', supportedActions: ['bidiGenerateContent'] }];
    fake.gettable = { 'gemini-live-1': { name: 'models/gemini-live-1' } };
    const result = await checkModelListed(KEY, 'gemini-live-1');
    expect(result).toMatchObject({ pass: true, status: 'warn' });
    expect(result.detail).toMatch(/resolves via models\.get/);
    expect(result.detail).toMatch(/supportedActions: none declared/);
    expect(result.metrics).toMatchObject({ resolvedByGet: 'yes', registryStatus: 'current' });
  });

  it('fails when the id is neither enumerated nor resolvable (retired or mistyped)', async () => {
    fake.listed = [{ name: 'models/gemini-4-live', supportedActions: ['bidiGenerateContent'] }];
    const result = await checkModelListed(KEY, 'gemini-live-typo');
    expect(result).toMatchObject({ pass: false, status: 'fail' });
    expect(result.detail).toMatch(/neither listed .* nor resolvable via models\.get/);
    expect(result.detail).toContain('gemini-4-live');
    expect(result.detail).not.toContain(KEY);
  });

  it('ignores enumerated models that are not Live models', async () => {
    fake.listed = [{ name: 'models/gemini-3.8-live', supportedActions: ['generateContent'] }];
    const result = await checkModelListed(KEY, 'gemini-3.8-live');
    expect(result.status).toBe('fail');
  });
});

// ---------------------------------------------------------------------------
// runLiveConformance
// ---------------------------------------------------------------------------

describe('runLiveConformance', () => {
  const profile = { name: 'demo-app', systemInstruction: 'You are a demo.' };

  it('builds the connect config with the same builder useSession uses', () => {
    const built = buildProfileConnectConfig({
      ...profile,
      endOfSpeechSensitivity: 'LOW',
      endOfSpeechSilenceMs: 2500,
    });
    expect(built.model).toBe('gemini-live-1');
    expect(built.config).toEqual(
      buildLiveConnectConfig({
        systemInstruction: profile.systemInstruction,
        endOfSpeechSensitivity: 'LOW',
        endOfSpeechSilenceMs: 2500,
      }),
    );
  });

  it('uses a direct-connect config verbatim when the profile supplies one', () => {
    const connectConfig = { responseModalities: [] };
    expect(buildProfileConnectConfig({ ...profile, model: 'x', connectConfig })).toEqual({ model: 'x', config: connectConfig });
  });

  it('runs the chosen checks in order and reports', async () => {
    fake.onConnect = talkativeServer();
    const seen: string[] = [];
    const report = await runLiveConformance(profile, {
      apiKey: KEY,
      checks: ['setup', 'text-turn', 'context-compression'],
      onResult: (r) => seen.push(r.name),
    });
    expect(seen).toEqual(['setup', 'text-turn', 'context-compression']);
    expect(report).toMatchObject({ profile: 'demo-app', model: 'gemini-live-1', ok: true });
    expect(report.counts).toEqual({ pass: 3, warn: 0, skipped: 0, fail: 0, 'contract-changed': 0 });
    expect(() => assertLiveConformance(report)).not.toThrow();
    const text = formatLiveConformanceReport(report);
    expect(text).toContain('Live conformance: demo-app on gemini-live-1');
    expect(text).toContain('OK: 3 passed');
    expect(text).not.toContain(KEY);
  });

  it('reports an invalid profile as a failed setup without opening a connection', async () => {
    const report = await runLiveConformance(
      { ...profile, model: 'gemini-3.8-live', thinkingLevel: 'MINIMAL' },
      { apiKey: KEY },
    );
    expect(fake.servers).toHaveLength(0);
    expect(report.ok).toBe(false);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ name: 'setup', status: 'fail' });
    expect(report.results[0].detail).toContain("does not accept a thinking level");
    expect(() => assertLiveConformance(report)).toThrow(/Live conformance failed for demo-app on gemini-3.8-live: setup/);
  });

  it('a rejected setup makes the report not ok and names the check', async () => {
    fake.onConnect = (server) => server.reject(1007, 'Unsupported voice.');
    const report = await runLiveConformance(profile, { apiKey: KEY, checks: ['setup'] });
    expect(report.ok).toBe(false);
    expect(formatLiveConformanceReport(report)).toContain('FAIL');
    expect(formatLiveConformanceReport(report)).toContain('Unsupported voice.');
  });

  it('requires a key and has a sensible default check list', async () => {
    await expect(runLiveConformance(profile, { apiKey: '' })).rejects.toThrow(/needs options.apiKey/);
    expect(DEFAULT_LIVE_CHECKS).toContain('ephemeral-token');
    expect(DEFAULT_LIVE_CHECKS).not.toContain('thinking-contract');
  });
});
