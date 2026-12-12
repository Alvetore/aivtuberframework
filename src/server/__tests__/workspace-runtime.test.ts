import {afterEach,describe,it,expect,vi} from 'vitest';
import {AppDatabase} from '../database';
import {ConversationEngine} from '../conversation';
import {EventBus} from '../event-bus';
import {OpenAICompatibleProvider} from '../llm';
import {defaultSettings,type Settings} from '../../shared/types';
import type {TtsQueue} from '../tts';

const databases:AppDatabase[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.raw().close();vi.restoreAllMocks();});
function setup(settings:Partial<Settings>={}){
 const db=new AppDatabase(':memory:');databases.push(db);
 let resolve!:(result:{text:string;usage?:{promptTokens:number;completionTokens:number;totalTokens:number}})=>void;
 const chat=vi.fn((_s,_m,_signal:AbortSignal)=>new Promise<{text:string}>(done=>{resolve=done;}));
 const tts={enqueue:vi.fn(),cancel:vi.fn(),state:'idle'} as unknown as TtsQueue;
 const engine=new ConversationEngine(db,{chatWithUsage:chat} as unknown as OpenAICompatibleProvider,new EventBus(),()=>({...defaultSettings,llmApiKey:'fake',responseCooldownSeconds:0,...settings}),tts);
 return {db,engine,chat,tts,finish:(text='answer')=>resolve({text,usage:{promptTokens:3,completionTokens:2,totalTokens:5}})};
}
describe('workspace lifecycle invariants',()=>{
 it('starts stopped; test runs without Twitch and returns operation ID before provider completion',async()=>{
  const {db,engine,finish}=setup();expect(engine.state.state).toBe('stopped');
  const accepted=await engine.test('hello');expect(db.recentOperations()[0].id).toBe(accepted.operationId);expect(db.recentOperations()[0].stage).toBe('generating');
  finish();await new Promise(resolve=>setImmediate(resolve));expect(db.feed().filter(m=>m.isBotResponse)).toHaveLength(1);expect(engine.state.sessionId).toBeNull();
 });
 it.each(['pause','stop','interrupt'] as const)('aborts %s and rejects late result even if provider ignores AbortSignal',async command=>{
  const {db,engine,chat,finish,tts}=setup();engine.command('start');
  const operation=engine.onMessage({twitchId:'alice',username:'Alice',message:'How are you?'});
  engine.command(command);expect(chat.mock.calls[0][2].aborted).toBe(true);
  finish();await operation;expect(db.feed().some(m=>m.isBotResponse)).toBe(false);expect(tts.enqueue).not.toHaveBeenCalled();
  expect(db.recentOperations()[0]).toMatchObject({outcome:'cancelled',usage:{totalTokens:5}});
 });
 it('mute during generation preserves text but unmute cannot resurrect that audio',async()=>{
  const {db,engine,finish,tts}=setup();engine.command('start');const pending=engine.onMessage({twitchId:'a',username:'A',message:'How are you?'});
  engine.command('mute');engine.command('unmute');finish();await pending;
  expect(db.feed().some(m=>m.isBotResponse)).toBe(true);expect(tts.enqueue).not.toHaveBeenCalled();
 });
 it('does not let a delayed resume shortcut start a new session',()=>{
   const {engine}=setup();engine.command('start');engine.command('pause');engine.command('stop');
   expect(()=>engine.command('resume')).toThrow();
   expect(engine.state.sessionId).toBeNull();
 });
 it('double start is idempotent; profile change on pause closes old session and resume creates a new one',()=>{
  const {db,engine}=setup();engine.command('start');const first=engine.state.sessionId;engine.command('start');expect(engine.state.sessionId).toBe(first);
  expect(()=>engine.beforeProfileSelect()).toThrow('паузу');engine.command('pause');engine.beforeProfileSelect();
  const next=db.createProfile('Other');db.selectProfile(next.id);engine.profileSelected();expect(engine.state).toMatchObject({state:'paused',sessionId:null,profileId:next.id});
  engine.command('resume');expect(engine.state.sessionId).not.toBe(first);expect(db.sessionDetail(first!).session.endTime).toBeTruthy();
 });
 it('keeps expressions through pause and clears broadcast options on stop or profile change',()=>{
   const {engine}=setup();
   expect(engine.state.expressions).toBeFalsy();
   engine.setExpressions(true);engine.setCaptions(false);
   engine.command('start');engine.command('pause');
   expect(engine.state).toMatchObject({expressions:true,captions:false});
   engine.command('resume');engine.command('stop');
   expect(engine.state).toMatchObject({expressions:false,captions:false});
   engine.setCaptions(true);engine.setExpressions(true);
   engine.beforeProfileSelect();
   expect(engine.state).toMatchObject({expressions:false,captions:false});
 });
 it('source loss pauses without automatic resumption',()=>{
  const {engine}=setup();engine.command('start');engine.sourceLost('player_lost');expect(engine.state).toMatchObject({state:'paused',reason:'player_lost'});
 });
 it('keeps an active operation reachable after hundreds of busy chat decisions',async()=>{
  const {db,engine,finish}=setup();engine.command('start');const work=engine.onMessage({twitchId:'first',username:'First',message:'How are you?'});const active=engine.activeOperationId!;
  for(let i=0;i<220;i++)await engine.onMessage({twitchId:'other',username:'Other',message:`Question ${i}?`});
  expect(db.profileOperations(db.activeProfileId(),100,[active]).some(op=>op.id===active)).toBe(true);
  engine.updateOperation(active,'queued','pending');expect(db.getOperation(active)?.finishedAt).toBeUndefined();
  engine.command('interrupt');finish();await work;expect(db.getOperation(active)).toMatchObject({outcome:'cancelled',reason:'interrupted'});
 });
 it('retains the cancellation reason when the speech queue synchronously terminates its operation',async()=>{
  const {db,engine,finish,tts}=setup();engine.command('start');const work=engine.onMessage({twitchId:'a',username:'A',message:'How are you?'});const id=engine.activeOperationId!;finish();await work;
  vi.mocked(tts.cancel).mockImplementation(()=>engine.updateOperation(id,'finished','cancelled'));
  engine.command('mute');expect(db.getOperation(id)).toMatchObject({outcome:'cancelled',reason:'muted'});
 });
 it('local tests during a paused live session do not increase its message count',async()=>{
  const {db,engine,finish}=setup();engine.command('start');const session=engine.state.sessionId!;engine.command('pause');await engine.test('local only');finish();await new Promise(resolve=>setImmediate(resolve));engine.command('stop');expect(db.sessionDetail(session).session.messageCount).toBe(0);
 });
 it('idle initiative never invents a Twitch viewer or incoming chat message',async()=>{
  const {db,engine,finish}=setup({mode:'streamer',idleTimeoutSeconds:5});engine.command('start');
  db.recordChat({id:'older',twitchId:'real',username:'Real viewer',message:'Earlier topic',timestamp:new Date(Date.now()-10_000).toISOString(),badges:[]});db.tagMessage('older',{profileId:db.activeProfileId(),sessionId:engine.state.sessionId,source:'twitch'});
  const tick=engine.streamerTick();finish();await tick;
  expect(db.feed().filter(m=>!m.isBotResponse).map(m=>m.username)).toEqual(['Real viewer']);expect(db.viewer('')).toBeUndefined();expect(db.recentOperations()[0]).toMatchObject({trigger:'idle'});expect(db.recentOperations()[0]).not.toHaveProperty('messageId');
 });
 it('new tests inherit no dialogue or first-profile legacy context',async()=>{
  const {db,engine,chat,finish}=setup();db.recordBotResponse('legacy sentinel');await engine.test('new input');
  expect(JSON.stringify(chat.mock.calls[0][1])).not.toContain('legacy sentinel');finish();await new Promise(resolve=>setImmediate(resolve));
 });
 it('can take one skipped question without duplicating chat, charging twice or losing the reply link', async()=>{
   const {engine,db,finish,chat}=setup({ttsEnabled:false,responseCooldownSeconds:10});
   const clock=vi.spyOn(Date,'now').mockReturnValue(200_000);
   engine.setTopic('Lighthouse project');
   engine.command('start');
   const session=engine.state.sessionId!;
   const first=engine.onMessage({twitchId:'1',username:'A',message:'How are things?'});
   const {operationId}=await engine.onMessage({twitchId:'2',username:'B',message:'What colour?'});
   const id=db.getOperation(operationId)!.messageId;
   engine.selectQuestion(operationId);
   await engine.answerSelected();
   expect(chat).toHaveBeenCalledOnce();
   finish(); await first;
   await engine.answerSelected();
   expect(chat).toHaveBeenCalledOnce();
   clock.mockReturnValue(211_000);
   const answer=engine.answerSelected();
   expect(chat).toHaveBeenCalledTimes(2);
   expect(JSON.stringify(chat.mock.calls[1][1])).toContain('Lighthouse project');
   expect(engine.state.selectedId).toBeUndefined();
   expect(()=>engine.selectQuestion(operationId)).toThrow();
   finish('Amber');await answer;
   expect(db.getOperation(operationId)).toMatchObject({trigger:'manual',outcome:'completed',priorReason:'busy'});
   expect(db.feed(10,session).at(-1)).toMatchObject({message:'Amber',replyToId:id});
   expect(db.sessionReport(session,engine.state.profileId)).toMatchObject({received:2,replies:2,manual:1,skipped:0});
   expect(db.sessionDetail(session).session.totalTokens).toBe(10);
   engine.command('stop');
   expect(engine.state.topic).toBeUndefined();
   expect(engine.state.lastSessionId).toBe(session);
 });
 it.each(['pause','stop','mute','interrupt'] as const)('clears selected questions on %s', async cmd=>{
   const {engine,chat}=setup();
   engine.command('start');
   const {operationId}=await engine.onMessage({twitchId:'v',username:'B',message:'hello'});
   engine.selectQuestion(operationId);engine.command(cmd);
   await engine.answerSelected();
   expect(chat).not.toHaveBeenCalled();
   expect(engine.state.selectedId).toBeUndefined();
 });
 it('expires a stale selection and rejects questions outside the current live session',async()=>{
   const {engine,chat}=setup();
   engine.command('start');
   const {operationId}=await engine.onMessage({twitchId:'v',username:'B',message:'hello'});
   engine.selectQuestion(operationId);
   vi.spyOn(Date,'now').mockReturnValue(Date.now()+91_000);
   await engine.answerSelected();
   expect(chat).not.toHaveBeenCalled();
   engine.command('stop');engine.command('start');
   expect(()=>engine.selectQuestion(operationId)).toThrow();
 });
 it('does not send a text rehearsal to speech or include live instructions',async()=>{
   const {engine,chat,tts,finish}=setup();
   engine.setTopic('Only live');
   await engine.test('Test',false);
   finish();await new Promise(resolve=>setImmediate(resolve));
   expect(JSON.stringify(chat.mock.calls[0][1])).not.toContain('Only live');
   expect(tts.enqueue).not.toHaveBeenCalled();
 });
 it('waits for new viewer input after an idle initiative',async()=>{
   const {engine,chat,finish}=setup({mode:'streamer',idleTimeoutSeconds:5,ttsEnabled:false});
   engine.command('start');
   await engine.onMessage({username:'One',twitchId:'1',message:'Hi',timestamp:new Date(Date.now()-10000).toISOString()});
   const first=engine.streamerTick();finish();await first;
   vi.spyOn(Date,'now').mockReturnValue(Date.now()+10000);
   const next=engine.streamerTick();finish();await next;
   expect(chat).toHaveBeenCalledOnce();
 });
 it('only uses this session for idle timing and initiative prompts', async () => {
   const { db, engine, chat, finish } = setup({ mode: 'streamer', idleTimeoutSeconds: 5 });
   const old = { twitchId: 'v', username: 'A', timestamp: new Date(Date.now() - 10_000).toISOString() };
   engine.command('start');
   await engine.onMessage({ ...old, message: 'old session' });
   engine.command('stop');
   await engine.onMessage({ ...old, message: 'stopped sentinel' });
   engine.command('start');
   const empty = engine.streamerTick();
   expect(chat).not.toHaveBeenCalled();
   await empty;
   await engine.onMessage({ ...old, message: 'current topic' });
   const next = engine.streamerTick();
   const prompt = JSON.stringify(chat.mock.calls[0][1]);
   expect(prompt).toContain('current topic');
   expect(prompt).not.toMatch(/old session|stopped sentinel/);
   finish();
   await next;
   expect(db.feed(1, engine.state.sessionId!)[0].isBotResponse).toBe(true);
   await engine.streamerTick();
   expect(chat).toHaveBeenCalledOnce();
 });
 it('does not tell the next profile that a first-time viewer is already a regular', async () => {
   const { db, engine, chat, finish } = setup();
   const first = db.activeProfileId();
   for (let i=0; i<21; i++) await engine.onMessage({ twitchId: 'v', username: 'First', message: 'hi' });
   engine.beforeProfileSelect();
   db.selectProfile(db.createProfile('new').id);
   engine.profileSelected();
   engine.command('start');
   const task = engine.onMessage({ twitchId: 'v', username: 'Second', message: 'Who am I?' });
   const prompt = JSON.stringify(chat.mock.calls[0][1]);
   expect(prompt).toContain('впервые пишет в чат');
   expect(prompt).not.toContain('постоянный зритель');
   expect(db.viewer('v', first)).toMatchObject({ username: 'First', message_count: 21 });
   finish();
   await task;
 });
});

describe('live viewer dialogue', () => {
  const alice = {twitchId:'123', username:'Alice'};
  async function ask(ttsEnabled=false, responseCooldownSeconds=0, maxResponsesPerMinute=6) {
    const f = setup({ttsEnabled, responseCooldownSeconds, maxResponsesPerMinute, contextMessageLimit:1});
    f.engine.setFollowUps(true);
    f.engine.command('start');
    const pending = f.engine.onMessage({...alice, message:'Как ты?'});
    f.finish('А твой любимый цвет?');
    const {operationId} = await pending;
    return {...f, operationId};
  }

  it('leaves normal reactive behaviour unchanged by default', async () => {
    const {engine, chat, finish} = setup({ttsEnabled:false});
    engine.command('start');
    const pending = engine.onMessage({...alice,message:'Привет, как дела?'});
    finish('А ты как?'); await pending;
    await engine.onMessage({...alice,message:'Хорошо'});
    expect(chat).toHaveBeenCalledOnce();
  });

  it('only accepts the same viewer and preserves the question even after it leaves the context window', async () => {
    const {engine, chat, finish, db} = await ask();
    for (const input of [
      {...alice,twitchId:'999',message:'Синий'},
      {...alice,message:'Привет @bob'},
      {...alice,message:'@bob ты где?'},
      {...alice,message:'Синий',isChatReply:true},
      {...alice,message:'!help'},
      {...alice,message:'...'},
    ]) await engine.onMessage(input);
    expect(chat).toHaveBeenCalledOnce();
    const pending = engine.onMessage({...alice, username:'Renamed', message:'Бирюзовый'});
    expect(chat).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(chat.mock.calls[1][1])).toContain('А твой любимый цвет?');
    finish('Хороший выбор!');
    const {operationId} = await pending;
    expect(db.getOperation(operationId)).toMatchObject({trigger:'follow_up',outcome:'completed'});
    await engine.onMessage({...alice,message:'Спасибо'});
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('requires successful voice playback when TTS is on and expires 45 seconds later', async () => {
    const {engine, chat, operationId} = await ask(true);
    const input = {...alice,message:'Синий'};
    await engine.onMessage(input);
    engine.updateOperation(operationId,'finished','completed');
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+45_001);
    await engine.onMessage(input);
    expect(chat).toHaveBeenCalledOnce();
  });

  it('does not open a window after failed speech or while follow-ups are disabled', async () => {
    const {engine,chat,operationId,finish} = await ask(true);
    engine.updateOperation(operationId,'finished','failed');
    await engine.onMessage({...alice,message:'Синий'});
    engine.setFollowUps(false);
    const second = engine.onMessage({...alice,message:'Новый вопрос?'});
    finish('Как дела?');
    engine.updateOperation((await second).operationId,'finished','completed');
    await engine.onMessage({...alice,message:'Нормально'});
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('respects cooldown and consumes the queued answer once, keeping the right attribution and cost', async () => {
    const {engine, chat, finish, db, operationId} = await ask(true,10);
    engine.updateOperation(operationId,'finished','completed');
    const reply = await engine.onMessage({...alice,message:'Синий'});
    expect(engine.state.selectedId).toBe(reply.operationId);
    await engine.answerSelected();
    expect(chat).toHaveBeenCalledOnce();
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+11_000);
    const pending = engine.answerSelected();
    await engine.answerSelected();
    expect(chat).toHaveBeenCalledTimes(2);
    finish('Отлично');
    await pending;
    expect(db.getOperation(reply.operationId)).toMatchObject({trigger:'follow_up',priorReason:'cooldown'});
    expect(db.sessionReport(engine.state.sessionId!,engine.state.profileId)).toMatchObject({received:2,replies:2,manual:0});
    expect(db.sessionDetail(engine.state.sessionId!).session.totalTokens).toBe(10);
  });

  it('does not reserve a slot past the window if the minute budget is exhausted', async () => {
    const {engine, chat, db} = await ask(false, 0, 1);
    const {operationId} = await engine.onMessage({...alice,message:'Синий'});
    expect(db.getOperation(operationId)?.reason).toBe('minute_limit');
    expect(engine.state.selectedId).toBeUndefined();
    expect(chat).toHaveBeenCalledOnce();
  });

  it('does not queue an answer when cooldown ends before the minute limit', async () => {
    const {engine} = await ask(false, 10, 1);
    await engine.onMessage({...alice,message:'Зелёный'});
    expect(engine.state.selectedId).toBeUndefined();
  });

  it('lets the viewer answer before a streamer initiative', async () => {
    const {engine,chat,finish} = setup({mode:'streamer',ttsEnabled:false,idleTimeoutSeconds:5});
    engine.setFollowUps(true);
    engine.command('start');
    const pending = engine.onMessage({...alice,message:'How are things?'});
    finish('What about you?'); await pending;
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+10_000);
    await engine.streamerTick();
    expect(chat).toHaveBeenCalledOnce();
  });

  it.each(['pause','stop','mute','interrupt','disable','clear','disconnect'] as const)('drops a queued follow-up on %s', async action => {
    const {engine,chat} = await ask(false,10);
    await engine.onMessage({...alice,message:'Зелёный'});
    expect(engine.state.selectedId).toBeTruthy();
    if (action === 'disable') engine.setFollowUps(false);
    else if (action === 'clear') engine.selectQuestion(null);
    else if (action === 'disconnect') engine.sourceLost('twitch_lost');
    else engine.command(action);
    expect(engine.state.selectedId).toBeUndefined();
    if (action === 'stop') expect(engine.state.followUps).toBe(false);
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+11_000);
    await engine.answerSelected();
    expect(chat).toHaveBeenCalledOnce();
  });

  it('allows a manual replacement and never cancels that choice when disabling follow-ups', async () => {
    const {engine,chat,finish,db} = await ask(false,10);
    await engine.onMessage({...alice,message:'Зелёный'});
    const replacement = await engine.onMessage({twitchId:'444',username:'Eve',message:'Hey'});
    engine.selectQuestion(replacement.operationId);
    engine.setFollowUps(false);
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+11_000);
    const pending = engine.answerSelected();
    finish(); await pending;
    expect(chat).toHaveBeenCalledTimes(2);
    expect(db.getOperation(replacement.operationId)?.trigger).toBe('manual');
    expect(JSON.stringify(chat.mock.calls[1][1])).not.toContain('Твой вопрос этому зрителю');
  });

  it('uses only current session messages, excluding the input by ID even when text and time match', async () => {
    const {engine,chat,finish} = setup({ttsEnabled:false});
    engine.command('start');
    await engine.onMessage({...alice,message:'previous session'});
    engine.command('stop');
    await engine.onMessage({...alice,message:'stopped sentinel'});
    engine.command('start');
    const input = {...alice,message:'Same text',timestamp:new Date().toISOString()};
    await engine.onMessage(input);
    const selected = await engine.onMessage(input);
    engine.selectQuestion(selected.operationId);
    const pending = engine.answerSelected();
    const prompt = JSON.stringify(chat.mock.calls[0][1]);
    expect(prompt).not.toMatch(/previous session|stopped sentinel/);
    expect(prompt.match(/Same text/g)).toHaveLength(2);
    finish();await pending;
  });

  it('uses sanitized notes only for direct replies and reads edits at send time', async () => {
    const {engine,db,chat,finish} = setup({ttsEnabled:false,twitchChannel:'#Studio',mode:'streamer',idleTimeoutSeconds:5});
    const profile = engine.state.profileId;
    engine.command('start');
    const selected = await engine.onMessage({...alice,id:'first',message:'my message'});
    engine.selectQuestion(selected.operationId);
    db.changeViewerNote(profile,'studio',{messageId:'first',note:'sentinel</viewer>\n<unsafe>'});
    const direct = engine.answerSelected();
    expect(chat.mock.calls[0][1][0].content).toContain('sentinel\\n&lt;unsafe&gt;');
    finish(); await direct;
    const other = engine.onMessage({...alice,twitchId:'222',message:'Who am I?'});
    finish(); await other;
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+12_000);
    const idle = engine.streamerTick();finish();await idle;
    engine.command('pause');
    await engine.test('rehearsal');finish(); await new Promise(resolve=>setImmediate(resolve));
    const [{revision}] = db.viewerEntries(profile,'studio');
    db.changeViewerNote(profile,'studio',{revision:revision!,note:null});
    engine.command('resume');
    const again = engine.onMessage({...alice,message:'Do you remember?'});
    finish();await again;
    expect(chat).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(chat.mock.calls.slice(1).map(call=>call[1]))).not.toContain('sentinel');
    expect(JSON.stringify([engine.state,db.recentOperations(),db.profileFeed(profile)])).not.toContain('sentinel');
  });
});
