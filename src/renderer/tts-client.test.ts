import { afterEach, describe, expect, it, vi } from 'vitest';
import { TtsClient, selectSystemVoice } from './tts-client.js';

function speechSetup() {
  const utterances: any[] = [];
  const sent: any[] = [];
  vi.useFakeTimers({toFake:['setInterval','clearInterval','performance']});
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
  vi.stubGlobal('window', { speechSynthesis: {
    getVoices: () => [],
    speak: (u: any) => utterances.push(u),
    cancel: () => utterances.at(-1)?.onerror?.(),
  } });
  const client = new TtsClient({ send: (message) => sent.push(message) });
  return { client, utterances, sent, done: () => sent.filter((m) => m.type === 'tts_done') };
}

function frames(sent: any[]) {
  return {
    advance: (ms:number) => vi.advanceTimersByTime(ms),
    levels: () => sent.filter(m=>m.type==='lipsync').map(m=>m.payload.value),
  };
}

describe('TTS renderer cancellation', () => {
  afterEach(() => { vi.useRealTimers();vi.unstubAllGlobals(); });

  it('aligns the mouth to word boundaries, pauses and ignores retired speech events', () => {
    const t = speechSetup(), clock = frames(t.sent);
    t.client.speak({id:'first',text:'А... Мама',engine:'webspeech'});
    const first = t.utterances[0];
    first.onstart();clock.advance(15);
    expect(clock.levels()[0]).toBeGreaterThan(0.5);
    clock.advance(90);
    expect(clock.levels().at(-1)).toBe(0);
    first.onboundary({charIndex:5});clock.advance(34);
    expect(clock.levels().at(-1)).toBeLessThan(0.1);
    clock.advance(48);
    expect(clock.levels().at(-1)).toBeGreaterThan(0.5);
    first.onpause();clock.advance(800);
    expect(clock.levels().at(-1)).toBe(0);
    first.onresume();clock.advance(5);
    expect(clock.levels().at(-1)).toBeGreaterThan(0.5);
    t.client.cancel();
    expect(clock.levels().at(-1)).toBe(0);
    t.client.speak({id:'second',text:'Apple',engine:'webspeech'});
    const second=t.utterances[1];
    second.onstart();
    first.onboundary({charIndex:3});first.onpause();first.onresume();first.onend();
    clock.advance(40);
    expect(clock.levels().at(-1)).toBeGreaterThan(0.5);
    second.onend();
    expect(clock.levels().at(-1)).toBe(0);
    expect(t.done().map(m=>m.payload.id)).toEqual(['first','second']);
  });

  it('estimates speech without boundaries and keeps zero volume silent', () => {
    const t=speechSetup(), clock=frames(t.sent);
    t.client.speak({id:'muted',text:'A',engine:'webspeech',volume:0});
    t.utterances[0].onstart();
    expect(vi.getTimerCount()).toBe(0);
    t.client.speak({id:'one',text:'A, B',engine:'webspeech'});
    t.utterances[1].onstart();
    clock.advance(40);clock.advance(65);clock.advance(190);clock.advance(100);
    expect(clock.levels()).toEqual([0.77,0,0.05,0]);
    t.client.dispose();
  });

  it('measures speech energy, reuses samples, closes in silence and discards cancelled frames', async () => {
    const t=speechSetup(), clock=frames(t.sent);
    let amplitude=0.001;
    const read=vi.fn((buf:Float32Array)=>{for(let i=0;i<buf.length;i++)buf[i]=i%2?amplitude:-amplitude;});
    const players:any[]=[];
    vi.stubGlobal('Audio',class {
      constructor(){players.push(this);}
      play(){return Promise.resolve();} pause(){} removeAttribute(){}
    });
    (window as any).AudioContext=class {
      state='running';destination={};
      createAnalyser(){return {connect(){},getFloatTimeDomainData:read};}
      createMediaElementSource(){return {connect(){}};}
    };
    t.client.speak({id:'wave',text:'audio',engine:'openai',audio:'AA=='});
    await Promise.resolve();
    clock.advance(1);
    expect(clock.levels()).toEqual([]);
    amplitude=0.3;clock.advance(10);
    expect(read).toHaveBeenCalledOnce();
    clock.advance(30);
    const loud=clock.levels().at(-1);
    expect(loud).toBeGreaterThan(0.6);expect(loud).toBeLessThanOrEqual(1);
    amplitude=0;clock.advance(40);
    expect(clock.levels().at(-1)).toBeLessThan(loud);
    expect(clock.levels().at(-1)).toBeGreaterThan(0);
    clock.advance(240);
    expect(clock.levels().at(-1)).toBe(0);
    expect(read.mock.calls[0][0]).toBe(read.mock.calls[3][0]);
    amplitude=0.55;clock.advance(40);
    const reads=read.mock.calls.length;
    t.client.cancel();clock.advance(50);
    expect(clock.levels().at(-1)).toBe(0);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(vi.getTimerCount()).toBe(0);
    t.client.speak({id:'again',text:'audio',engine:'elevenlabs',audio:'AA=='});
    await Promise.resolve();clock.advance(1);
    expect(clock.levels().at(-1)).toBeGreaterThan(0);
    players[0].onended();clock.advance(40);
    expect(vi.getTimerCount()).toBe(0);
    expect(clock.levels().at(-1)).toBe(0);
    expect(t.done()).toHaveLength(2);
  });

  it('continues playback with estimated mouth motion when audio analysis fails', async () => {
    const t=speechSetup(), clock=frames(t.sent);
    vi.stubGlobal('Audio',class {play(){return Promise.resolve();}pause(){}removeAttribute(){}});
    const read=vi.fn(()=>{throw new Error('analyser unavailable');});
    (window as any).AudioContext=class {
      state='running';destination={};
      createAnalyser(){return {connect(){},getFloatTimeDomainData:read};}
      createMediaElementSource(){return {connect(){}};}
    };
    t.client.speak({id:'voice',text:'О!',engine:'silero',audio:'AA=='});
    await Promise.resolve();clock.advance(50);clock.advance(100);
    expect(clock.levels()).toEqual([0.77,0]);
    expect(read).toHaveBeenCalledOnce();expect(t.done()).toEqual([]);
    t.client.cancel();
  });

  it('acknowledges synchronous speech cancellation once with its playback ID', () => {
    const t = speechSetup();
    t.client.speak({ id: 'old', text: 'repeat', engine: 'webspeech' });
    t.client.cancel();
    expect(t.done()).toEqual([{ type: 'tts_done', payload: { text: 'repeat', id: 'old' } }]);
  });

  it('ignores an old utterance callback when the new utterance has the same text', () => {
    const t = speechSetup();
    t.client.speak({ id: 'old', text: 'repeat', engine: 'webspeech' });
    t.client.speak({ id: 'new', text: 'repeat', engine: 'webspeech' });
    t.utterances[0].onend();
    expect(t.done()).toHaveLength(1);
    t.utterances[1].onend();
    expect(t.done().map((m) => m.payload.id)).toEqual(['old', 'new']);
  });

  it('does not restart lipsync when cancelled audio.play resolves late', async () => {
    const t = speechSetup();
    let resolvePlay!: () => void;
    const analyse = vi.fn();
    vi.stubGlobal('Audio', class {
      pause() {} removeAttribute() {}
      play() { return new Promise<void>((r) => { resolvePlay = r; }); }
    });
    (window as any).AudioContext = class {
      state = 'running'; destination = {};
      createAnalyser() { return { connect() {}, getFloatTimeDomainData: analyse }; }
      createMediaElementSource() { return { connect() {} }; }
    };
    t.client.speak({ id: 'audio', text: 'old audio', engine: 'silero', audio: 'AA==' });
    t.client.cancel();
    resolvePlay(); await Promise.resolve();
    expect(analyse).not.toHaveBeenCalled();
    expect(t.done()).toEqual([{ type: 'tts_done', payload: { text: 'old audio', id: 'audio' } }]);
  });

  it('uses the selected voice URI, language and volume rather than the first Russian voice', () => {
    const t = speechSetup();
    const voices = [{name:'Russian',voiceURI:'ru',lang:'ru-RU'}, {name:'English selected',voiceURI:'chosen',lang:'en-GB'}] as SpeechSynthesisVoice[];
    window.speechSynthesis.getVoices = () => voices;
    t.client.speak({id:'chosen-playback',text:'Hello',engine:'webspeech',voice:'chosen',language:'en-GB',volume:.35});
    expect(t.utterances[0].voice).toBe(voices[1]);
    expect(t.utterances[0].lang).toBe('en-GB');
    expect(t.utterances[0].volume).toBe(.35);
    expect(t.sent.filter(m=>m.type==='tts_started')).toEqual([]);
    t.utterances[0].onstart();
    expect(t.sent.find(m=>m.type==='tts_started').payload.id).toBe('chosen-playback');
  });

  it('supports legacy voice names and reports a missing selection with a language fallback', () => {
    const voices = [{name:'Legacy',voiceURI:'legacy-uri',lang:'en-GB'},{name:'Russian',voiceURI:'ru-uri',lang:'ru-RU'}] as SpeechSynthesisVoice[];
    expect(selectSystemVoice(voices,'Legacy','ru-RU')).toEqual({voice:voices[0],missing:false});
    expect(selectSystemVoice(voices,'removed','ru-RU')).toEqual({voice:voices[1],missing:true});
    const t = speechSetup();window.speechSynthesis.getVoices=()=>voices;
    t.client.speak({id:'missing',text:'Тест',engine:'webspeech',voice:'removed',language:'ru-RU'});
    expect(t.sent.filter(m=>m.type==='player_warning')).toHaveLength(1);
  });

  it('reports actual speech errors instead of successful playback', () => {
    const t=speechSetup();
    t.client.speak({id:'failed',text:'test',engine:'webspeech'});
    t.utterances[0].onerror();
    expect(t.done()[0].payload).toMatchObject({id:'failed',error:expect.any(String)});
  });

  it('applies element output and volume when Web Audio sink selection is unavailable', async () => {
    const t=speechSetup();
    const sinks:string[]=[];const players:any[]=[];
    vi.stubGlobal('Audio',class {volume=1;constructor(){players.push(this);}async setSinkId(id:string){sinks.push(id);}play(){return Promise.resolve();}pause(){}removeAttribute(){}});
    t.client.speak({id:'sink',text:'audio',engine:'silero',audio:'AA==',volume:.4,outputDeviceId:'headphones'});
    await Promise.resolve();await Promise.resolve();
    expect(sinks).toEqual(['headphones']);
    expect(players[0].volume).toBe(.4);
    expect(t.sent.filter(m=>m.type==='tts_started')).toHaveLength(1);
  });

  it('falls back to default output when a saved device disappears', async () => {
    const t=speechSetup();const sinks:string[]=[];
    vi.stubGlobal('Audio',class {async setSinkId(id:string){sinks.push(id);if(id)throw new Error('missing');}play(){return Promise.resolve();}pause(){}removeAttribute(){}});
    t.client.speak({id:'sink',text:'audio',engine:'openai',audio:'AA==',outputDeviceId:'removed'});
    await Promise.resolve();await Promise.resolve();await Promise.resolve();
    expect(sinks).toEqual(['removed','']);
    expect(t.sent.filter(m=>m.type==='player_warning')).toHaveLength(1);
  });

  it('does not start audio when cancelled during asynchronous device selection', async () => {
    const t=speechSetup();let resolveSink!:()=>void;const play=vi.fn(()=>Promise.resolve());
    vi.stubGlobal('Audio',class {setSinkId(){return new Promise<void>(r=>{resolveSink=r;});}play=play;pause(){}removeAttribute(){}});
    t.client.speak({id:'old-sink',text:'old',engine:'elevenlabs',audio:'AA==',outputDeviceId:'headphones'});
    t.client.cancel();resolveSink();await Promise.resolve();await Promise.resolve();
    expect(play).not.toHaveBeenCalled();expect(t.done()).toHaveLength(1);
  });

  it('reuses one AudioContext across consecutive audio replies and closes it on dispose', async () => {
    const t = speechSetup();
    let contexts = 0;
    let closed = 0;
    (window as any).AudioContext = class {
      state = 'running'; destination = {};
      constructor() { contexts++; }
      createAnalyser() { return { connect() {}, getFloatTimeDomainData() {} }; }
      createMediaElementSource() { return { connect() {} }; }
      close() { closed++; return Promise.resolve(); }
    };
    vi.stubGlobal('Audio', class { volume = 1; play() { return Promise.resolve(); } pause() {} removeAttribute() {} });
    t.client.speak({ id: 'one', text: 'one', engine: 'silero', audio: 'AA==' });
    await Promise.resolve(); await Promise.resolve();
    t.client.speak({ id: 'two', text: 'two', engine: 'silero', audio: 'AA==' });
    await Promise.resolve(); await Promise.resolve();
    expect(contexts).toBe(1);
    t.client.dispose();
    expect(closed).toBe(1);
  });

  it('routes through the AudioContext output when audio is connected to Web Audio', async () => {
    const t=speechSetup();const contextSinks:string[]=[];const elementSink=vi.fn(async()=>{});
    vi.stubGlobal('Audio',class {setSinkId=elementSink;play(){return Promise.resolve();}pause(){}removeAttribute(){}});
    (window as any).AudioContext=class {state='running';destination={};async setSinkId(id:string){contextSinks.push(id);}close(){return Promise.resolve();}createAnalyser(){return {connect(){},getFloatTimeDomainData(){}};}createMediaElementSource(){return {connect(){}};}};
    t.client.speak({id:'context-sink',text:'audio',engine:'silero',audio:'AA==',outputDeviceId:'speaker'});
    await Promise.resolve();await Promise.resolve();
    expect(contextSinks).toEqual(['speaker']);expect(elementSink).not.toHaveBeenCalled();
    t.client.cancel();
  });

  it('reports unsupported output selection and keeps the system audio route', async()=>{
    const t=speechSetup();const play=vi.fn(()=>Promise.resolve());
    vi.stubGlobal('Audio',class {play=play;pause(){}removeAttribute(){}});
    t.client.speak({id:'unsupported',text:'audio',engine:'openai',audio:'AA==',outputDeviceId:'speaker'});
    await Promise.resolve();expect(play).toHaveBeenCalledOnce();
    expect(t.sent.filter(m=>m.type==='player_warning')).toHaveLength(1);t.client.cancel();
  });
});
