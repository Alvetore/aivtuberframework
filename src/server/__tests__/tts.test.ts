import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../event-bus.js';
import { TtsFormSchema } from '../../shared/schemas';
import { TtsQueue, previewSettings } from '../tts.js';
import { defaultSettings, type Settings } from '../../shared/types.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(change: Partial<Settings> = {}) {
  let settings = { ...defaultSettings, ...change };
  const published: { type: string; payload: any }[] = [];
  const queue = new TtsQueue({
    bus: new EventBus(), getSettings: () => settings,
    publish: (type, payload) => published.push({ type, payload }),
  });
  return {
    queue, published,
    update(change: Partial<Settings>) { settings = { ...settings, ...change }; queue.rebuild(); },
    spoken: () => published.filter((m) => m.type === 'tts_speak').map((m) => m.payload),
  };
}

const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

describe('TTS cancellation and disabled queue', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('uses the voice draft once and restores the saved voice without saving', async()=>{
    const t=setup({ttsVoice:'saved'});
    const preview=t.queue.preview('preview',TtsFormSchema.parse({...defaultSettings,ttsVoice:'draft'}));
    expect(t.spoken()[0].voice).toBe('draft');
    t.queue.notifyDone('preview',t.spoken()[0].id);await preview;
    t.queue.enqueue('real');
    expect(t.spoken()[1].voice).toBe('saved');
    t.queue.cancel();
  });
  it('rejects masked voice credentials on a different origin and isolates a replacement',()=>{
    const saved={...defaultSettings,openaiTtsApiKey:'original'};
    const draft=TtsFormSchema.parse({...saved,ttsEngine:'openai',openaiTtsApiKey:'***',openaiTtsEndpoint:'https://other.invalid/speech'});
    expect(()=>previewSettings(saved,draft)).toThrow();
    expect(previewSettings(saved,{...draft,openaiTtsApiKey:'replacement'}).openaiTtsApiKey).toBe('replacement');
    expect(saved.openaiTtsApiKey).toBe('original');
    expect(TtsFormSchema.strict().safeParse({...draft,llmEndpoint:'https://other.invalid'}).success).toBe(false);
  });
  it('clears active playback and backlog on disable; enabling does not resurrect them', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.queue.enqueue('active'); t.queue.enqueue('queued');
    const old = t.spoken()[0];
    t.update({ ttsEnabled: false });
    t.queue.enqueue('disabled');
    expect(t.queue.state).toBe('idle');
    await flush();
    t.update({ ttsEnabled: true });
    await flush();
    expect(t.spoken().map((m) => m.text)).toEqual(['active']);
    t.queue.enqueue('fresh');
    t.queue.notifyDone(old.text, old.id);
    expect(t.queue.state).toBe('speaking');
    t.queue.cancel();
    await flush();
  });

  it('ignores stale completion for the same text after cancel and restart', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.queue.enqueue('repeat');
    const old = t.spoken()[0];
    t.queue.cancel(); t.queue.enqueue('repeat');
    const current = t.spoken()[1];
    expect(current.id).not.toBe(old.id);
    t.queue.notifyDone('repeat', old.id);
    t.queue.notifyDone('repeat');
    await flush();
    expect(t.queue.state).toBe('speaking');
    t.queue.notifyDone('repeat', current.id);
    await flush();
    expect(t.queue.state).toBe('idle');
  });

  it.each(['silero', 'openai', 'elevenlabs'] as const)('does not publish late %s synthesis after disabling', async (engine) => {
    vi.useFakeTimers();
    const body = deferred<ArrayBuffer>();
    let signal!: AbortSignal;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      signal = init.signal;
      return { ok: true, headers: new Headers(), arrayBuffer: () => body.promise };
    }));
    const t = setup({ ttsEngine: engine });
    t.queue.enqueue('old'); t.queue.enqueue('backlog');
    await flush();
    t.update({ ttsEnabled: false });
    expect(signal.aborted).toBe(true);
    body.resolve(new ArrayBuffer(1));
    await flush();
    expect(t.spoken()).toEqual([]);
    expect(t.queue.state).toBe('idle');
    t.update({ ttsEnabled: true, ttsEngine: 'webspeech' });
    t.queue.enqueue('new');
    expect(t.spoken().map((m) => m.text)).toEqual(['new']);
    t.queue.cancel(); await flush();
  });

  it('a synthesis that ignores abort does not block fresh playback after enabling', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const t = setup({ ttsEngine: 'silero' });
    t.queue.enqueue('never finishes');
    t.update({ ttsEnabled: false });
    t.update({ ttsEnabled: true, ttsEngine: 'webspeech' });
    t.queue.enqueue('fresh');
    expect(t.spoken().map((m) => m.text)).toEqual(['fresh']);
    expect(t.queue.state).toBe('speaking');
    t.queue.cancel(); await flush();
  });

  it('a stale synthesis finalizer cannot reset a newer playback', async () => {
    vi.useFakeTimers();
    const response = deferred<any>();
    vi.stubGlobal('fetch', vi.fn(() => response.promise));
    const t = setup({ ttsEngine: 'silero' });
    t.queue.enqueue('old');
    t.update({ ttsEnabled: false });
    t.update({ ttsEnabled: true, ttsEngine: 'webspeech' });
    t.queue.enqueue('new'); t.queue.enqueue('after new');
    response.resolve({ ok: true, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(1) });
    await flush();
    expect(t.queue.state).toBe('speaking');
    expect(t.spoken().map((m) => m.text)).toEqual(['new']);
    const current = t.spoken()[0];
    t.queue.notifyDone(current.text, current.id);
    await flush();
    expect(t.spoken().map((m) => m.text)).toEqual(['new', 'after new']);
    t.queue.cancel(); await flush();
  });

  it('tracks queue operations through real playback acknowledgement and never completes cancelled work', async()=>{
    vi.useFakeTimers();const published:any[]=[];const updates:any[]=[];
    const queue=new TtsQueue({bus:new EventBus(),getSettings:()=>defaultSettings,publish:(type,payload)=>published.push({type,payload}),onOperation:(...args)=>updates.push(args)});
    queue.enqueue('one','op1');queue.enqueue('two','op2');
    expect(queue.snapshot).toMatchObject({state:'speaking',pending:1,operationId:'op1',text:'one'});
    const speech=published.find(m=>m.type==='tts_speak').payload;
    expect(speech).toMatchObject({voice:defaultSettings.ttsVoice,language:defaultSettings.ttsLanguage,volume:1});
    expect(updates.some(u=>u[1]==='speaking')).toBe(false);
    queue.notifyStarted(speech.text,speech.id);
    expect(updates.some(u=>u[0]==='op1'&&u[1]==='speaking')).toBe(true);
    queue.cancel();queue.notifyDone(speech.text,speech.id);await flush();
    expect(updates.filter(u=>u[2]==='cancelled').map(u=>u[0]).sort()).toEqual(['op1','op2']);
    expect(updates.some(u=>u[2]==='completed')).toBe(false);
  });

  it('voice preview works when speech is disabled, stays separate and reports failures',async()=>{
    vi.useFakeTimers();const t=setup({ttsEnabled:false});
    const preview=t.queue.preview('preview');
    const result=preview.catch(e=>e.message);
    const speech=t.spoken()[0];
    expect(speech.text).toBe('preview');
    await expect(t.queue.preview('second')).rejects.toThrow('Уже идёт');
    t.queue.notifyDone(speech.text,speech.id,'device failed');
    expect(await result).toBe('device failed');
    expect(t.queue.snapshot).toMatchObject({state:'idle',pending:0});
    t.queue.enqueue('disabled');expect(t.spoken()).toHaveLength(1);
  });

  it.each([undefined, 'playback failed'])('drains a reply queued during preview even on preview error (%s)', async error => {
    vi.useFakeTimers();
    const t = setup();
    const done = t.queue.preview('preview').catch(e => e.message);
    t.queue.enqueue('reply', 'reply-id');
    expect(t.spoken()).toHaveLength(1);
    t.queue.notifyDone('preview', t.spoken()[0].id, error);
    await done;
    expect(t.spoken().map(s => s.text)).toEqual(['preview', 'reply']);
    t.queue.notifyDone('reply', t.spoken()[1].id);
    await flush();
    expect(t.queue.snapshot).toMatchObject({ state: 'idle', pending: 0 });
  });

  it.each([
    ['https://API.openai.com:443/speech', '', 'Bearer fixture-llm'],
    ['https://audio.invalid/speech', '', undefined],
    ['http://api.openai.com/speech', '', undefined],
    ['https://audio.invalid/speech', 'fixture-voice', 'Bearer fixture-voice'],
  ])('only shares the model key with a matching voice origin (%s)', async (endpoint, voiceKey, expected) => {
    const request = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', request);
    const t = setup({ ttsEngine: 'openai', llmApiKey: 'fixture-llm', openaiTtsEndpoint: endpoint, openaiTtsApiKey: voiceKey });
    await expect(t.queue.preview('hello')).rejects.toThrow('401');
    const [, options] = vi.mocked(fetch).mock.calls[0];
    expect(new Headers(options?.headers).get('authorization')).toBe(expected ?? null);
  });

  it('cancels a stuck preview immediately and ignores synthesis that resolves after cancel',async()=>{
    vi.useFakeTimers();const body=deferred<ArrayBuffer>();
    vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,headers:new Headers(),arrayBuffer:()=>body.promise})));
    const t=setup({ttsEngine:'silero'});const preview=t.queue.preview('old preview').catch(e=>e.message);
    await flush();t.queue.cancel();expect(await preview).toContain('отменено');
    body.resolve(new ArrayBuffer(1));await flush();expect(t.spoken()).toEqual([]);
  });
});
