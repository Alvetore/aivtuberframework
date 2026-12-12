import { describe,it,expect } from 'vitest';
import { createDemo, demoAction, demoReport } from './demo';
import { hotkeyCommand } from '../components/Hotkeys';
import { livePresentation, expressionFor } from '../../shared/product';
import { liveBlocker } from '../../shared/readiness';
import { defaultSettings } from '../../shared/types';

describe('Live desk',()=>{
  it('keeps demo decisions and changes in memory',()=>{
    const s=createDemo(false);
    const marked=demoAction(s,'choose',false,'sample-2');
    const next=demoAction(marked,'finish',false);
    expect(next.queue.operationId).toBe('sample-2');
    expect(demoReport(next)).toMatchObject({received:3,manual:1,replies:2});
    expect(demoReport(s).manual).toBe(0);
    expect(demoAction(marked,'interrupt',false).runtime.selectedId).toBeUndefined();
    expect(demoAction(marked,'pause',false).queue.state).toBe('idle');
  });
  it('only reacts to confirmed live speech for the right profile and session',()=>{
    const s=createDemo(true);
    const id=s.queue.operationId;
    const quiet={text:'',expression:'neutral'};
    expect(livePresentation(s,id)).toEqual({text:s.queue.text,expression:'smile'});
    for(const patch of [{stage:'queued' as const},{source:'test' as const},{profileId:'someone'},{sessionId:42},
      {outcome:'cancelled' as const},{text:undefined}])
      expect(livePresentation({...s,operations:[{...s.operations[0],...patch}]},id)).toEqual(quiet);
    for(const patch of [{muted:true},{state:'paused' as const},{state:'stopped' as const},{sessionId:null},
      {captions:false,expressions:false}])
      expect(livePresentation({...s,runtime:{...s.runtime,...patch}},id)).toEqual(quiet);
    expect(livePresentation(s,'stale')).toEqual(quiet);
    expect(livePresentation(s)).toEqual(quiet);
    expect(livePresentation(demoAction(s,'mute',true),id)).toEqual(quiet);
  });
  it('keeps OBS text and expression choices independent',()=>{
    const s=createDemo(false);
    const id=s.queue.operationId;
    expect(livePresentation({...s,runtime:{...s.runtime,captions:false}},id)).toEqual({text:'',expression:'smile'});
    expect(livePresentation({...s,runtime:{...s.runtime,expressions:undefined}},id)).toEqual({text:s.queue.text,expression:'neutral'});
  });
  it.each([
    ['«Кто за?» ', 'curious'], ['Already?!','curious'], ['Ого, красиво!', 'surprised'],
    ['Wow!', 'surprised'], ['Спасибо.', 'smile'], ['That works 😊', 'smile'],
    ['Стой!', 'neutral'], ['Please stop!', 'neutral'], ['Привет, друзья!', 'smile'],
    ['Который час? Уже поздно.', 'neutral'], ['The lighthouse is here.', 'neutral'],
  ])('reads cues in %s', (text,expression)=>expect(expressionFor(text)).toBe(expression));
  it('never starts a stopped host from a shortcut',()=>{
    const s=createDemo(true);
    expect(hotkeyCommand('pause',{...s.runtime,state:'stopped'})).toBeUndefined();
    expect(hotkeyCommand('pause',s.runtime)).toBe('pause');
    expect(hotkeyCommand('mute',s.runtime)).toBe('mute');
  });
  it('shares the same blockers with the runtime including the audio client',()=>{
    const settings={...defaultSettings,llmEndpoint:'http://127.0.0.1:11434/v1'};
    expect(liveBlocker(settings,true,false)).toBe('player');
    expect(liveBlocker({...settings,ttsEnabled:false},true,false)).toBeUndefined();
    expect(liveBlocker(settings,false,true)).toBe('twitch');
  });
});
