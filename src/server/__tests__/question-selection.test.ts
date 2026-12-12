import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, type Settings } from '../../shared/types';
import { OperationSchema, RuntimeStateSchema } from '../../shared/product';
import { AppDatabase } from '../database';
import { ConversationEngine } from '../conversation';
import { EventBus } from '../event-bus';
import type { OpenAICompatibleProvider, LlmMessage, LlmResult } from '../llm';
import { questionKey } from '../question-selection';
import type { TtsQueue } from '../tts';

let db: AppDatabase;
beforeEach(() => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
  db = new AppDatabase(':memory:');
});
afterEach(() => {db.raw().close(); vi.useRealTimers();});
const advance = (ms:number) => vi.setSystemTime(Date.now()+ms);
function setup(overrides:Partial<Settings>={}) {
  const settings = {...defaultSettings, llmApiKey:'fixture', ttsEnabled:false, twitchChannel:'studio',
    characterName:'Аяме', responseCooldownSeconds:0, ...overrides};
  const bus = new EventBus();
  const published = vi.fn();
  bus.on('LLM_RESPONSE',published);
  const tts = {state:'idle',enqueue:vi.fn(),cancel:vi.fn()};
  const chat = vi.fn(async (_settings: Settings, _messages: LlmMessage[]):Promise<LlmResult> =>
    ({text:'Давайте начнём с маяка!',usage:{totalTokens:7,promptTokens:5,completionTokens:2}}));
  const engine = new ConversationEngine(db,{chatWithUsage:chat} as unknown as OpenAICompatibleProvider,
    bus,()=>settings,tts as unknown as TtsQueue);
  engine.setSmartSelection(true);
  engine.command('start');
  const send = async (message:string,twitchId='1',isChatReply=false) => {
    const {operationId} = await engine.onMessage({message,username:'Viewer'+twitchId,twitchId,isChatReply});
    return db.getOperation(operationId)!;
  };
  const pick = async (ms=2_000) => {advance(ms); await engine.answerSelected();};
  return {engine, chat, published, tts, send, pick};
}

describe('smart live selection', () => {
  it('selects one question after two seconds, counts distinct viewers and excludes personal notes from group replies', async () => {
    const {engine,chat,send,pick} = setup();
    const sessionId = engine.state.sessionId!;
    await send('Аяме, привет!');
    const first = await send('Во сколько стрим?', '2');
    const direct = await send('Аяме, откуда маяк?', '3');
    await send('Во сколько стрим???', '2');
    expect(engine.state.selectedId).toBe(direct.id);
    db.changeViewerNote(engine.state.profileId,'studio',{messageId:first.messageId!,note:'private preference'});
    await send('Пожалуйста, ВО СКОЛЬКО   СТРИМ?!','4');
    expect(RuntimeStateSchema.parse(engine.state)).toMatchObject({selectedId:first.id, autoPick:{viewers:2,questions:3}});
    await pick(1_999);
    expect(chat).not.toHaveBeenCalled();
    await pick(1);
    expect(chat).toHaveBeenCalledOnce();
    const prompt = chat.mock.calls[0][1];
    expect(prompt[0].content).toContain('один общий ответ');
    expect(prompt[0].content).not.toMatch(/private preference|во сколько/i);
    expect(prompt[1].content).toBe('Во сколько стрим?');
    expect(OperationSchema.parse(db.getOperation(first.id))).toMatchObject({trigger:'automatic',groupSize:2,outcome:'completed'});
    expect(db.feed(1,sessionId)[0].replyToId).toBe(first.messageId);
    expect(db.sessionReport(sessionId,engine.state.profileId)).toMatchObject({received:5,replies:1,skipped:4,manual:0});
    expect(db.sessionDetail(sessionId).session.totalTokens).toBe(7);
    expect(engine.state.selectedId).toBeUndefined();
    await pick();
    expect(chat).toHaveBeenCalledOnce();
  });

  it('normalizes greetings and punctuation conservatively, keeping numbers, negations, personal context and programming languages distinct', () => {
    const key = (message:string,twitchId='1') => questionKey({id:'m',username:'a',twitchId,message,timestamp:'',badges:[]},'Аяме');
    expect(key('@Аяме, скажи, когда стрим???')).toBe(key('Когда стрим?', '2'));
    expect(key('Will you stream, please?')).toBe(key('Will you stream?', '2'));
    expect(key('Стрим в 12?')).not.toBe(key('Стрим в 13?'));
    expect(key('Ты не играешь?')).not.toBe(key('Ты играешь?'));
    expect(key('Кто я?')).not.toBe(key('Кто я?', '2'));
    expect(key('Do you remember me?')).not.toBe(key('Do you remember me?', '2'));
    expect(key('Do you know C++?')).not.toBe(key('Do you know C#?'));
  });

  it('declines commands, replies to chat, name-only chatter to someone else and non-questions', async () => {
    const {send,engine} = setup();
    for (const text of ['!song какая музыка?', '/ban why?', '@other когда игра?', 'Просто чат']) {
      expect((await send(text)).reason).toBe('not_addressed');
    }
    expect((await send('Как дела?','1',true)).reason).toBe('not_addressed');
    expect(engine.state.selectedId).toBeUndefined();
  });

  it('does not let a single repeated question fill the batch or outweigh a direct question', async () => {
    const {engine,send,pick,chat} = setup();
    for (let n=0;n<105;n++) await send('Когда игра?');
    const chosen = await send('Аяме, что за музыка?', '3');
    expect(engine.state.autoPick).toEqual({viewers:1, questions:2});
    expect(engine.state.selectedId).toBe(chosen.id);
    await pick();
    expect(chat).toHaveBeenCalledOnce();
    expect(db.getOperation(chosen.id)?.outcome).toBe('completed');
  });

  it('gives manual selection priority and does not silently requeue the rest', async () => {
    const {engine,chat,send,pick} = setup();
    const regular = await send('Просто чат');
    await send('Когда игра?');
    engine.selectQuestion(regular.id);
    await send('Аяме, как дела?', '2');
    expect(engine.state.autoPick).toBeUndefined();
    expect(engine.state.selectedId).toBe(regular.id);
    engine.setSmartSelection(false);
    await engine.answerSelected();
    expect(db.getOperation(regular.id)?.trigger).toBe('manual');
    await pick();
    expect(chat).toHaveBeenCalledOnce();
    await send('Снова вопрос?');
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('does not delay a follow-up to the host or let another batch displace it', async () => {
    const {engine,chat,send,pick} = setup({responseCooldownSeconds:10});
    engine.setFollowUps(true);
    chat.mockResolvedValueOnce({text:'А какой цвет выберешь ты?'});
    await send('Какая краска?');
    await pick();
    await send('Когда старт?', '2');
    const reply = await send('Жёлтый');
    expect(engine.state).toMatchObject({selectedId:reply.id});
    expect(engine.state.autoPick).toBeUndefined();
    await send('Что за игра?','3');
    await pick(10_000);
    expect(db.getOperation(reply.id)?.trigger).toBe('follow_up');
    expect(chat.mock.calls[1][1][1].content).toBe('Жёлтый');
  });

  it('skips repeated questions before the API, allows explicit override and resets on session end', async () => {
    const {engine,chat,send,pick} = setup();
    await send('Когда старт?'); await pick();
    const repeat = await send('Аяме, КОГДА старт?!','2');
    expect(repeat.reason).toBe('already_answered');
    await pick();
    expect(chat).toHaveBeenCalledOnce();
    engine.selectQuestion(repeat.id);
    await engine.answerSelected();
    expect(db.getOperation(repeat.id)?.outcome).toBe('completed');
    engine.command('stop');
    expect(engine.state.smartSelection).toBe(false);
    engine.setSmartSelection(true);
    engine.command('start');
    const fresh = await send('Когда старт?');
    await pick();
    expect(db.getOperation(fresh.id)?.outcome).toBe('completed');
  });

  it('suppresses a repeated generated answer before speech and OBS but accounts for both requests', async () => {
    const {engine,chat,send,pick,published,tts} = setup({ttsEnabled:true});
    const first = await send('Что построим?');
    await pick();
    engine.updateOperation(first.id,'finished','completed');
    const other = await send('Какие материалы?', '2');
    await pick();
    expect(chat).toHaveBeenCalledTimes(2);
    expect(published).toHaveBeenCalledOnce();
    expect(tts.enqueue).toHaveBeenCalledOnce();
    expect(db.getOperation(other.id)).toMatchObject({outcome:'skipped',reason:'repeated_reply',usage:{totalTokens:7}});
    expect(db.sessionDetail(engine.state.sessionId!).session.totalTokens).toBe(14);
    expect(db.feed().filter(m=>m.isBotResponse)).toHaveLength(1);
    expect(()=>engine.selectQuestion(other.id)).toThrow();
    advance(60_000);
    await send('Что построим?'); await pick();
    expect(tts.enqueue).toHaveBeenCalledTimes(2);
  });

  it('does not suppress valid short answers or invent usage for suppressed replies', async () => {
    const {engine,chat,send,pick,published} = setup();
    const usage = {totalTokens:4,promptTokens:3,completionTokens:1};
    chat.mockResolvedValueOnce({text:'Да.',usage}).mockResolvedValueOnce({text:'Да!',usage});
    await send('Ты играешь?'); await pick();
    await send('Сегодня стрим?'); await pick();
    expect(published).toHaveBeenCalledTimes(2);
    await send('Что строим?'); await pick();
    expect(db.sessionDetail(engine.state.sessionId!).session.totalTokens).toBe(15);
    chat.mockResolvedValueOnce({text:'давайте НАЧНЁМ с маяка...'});
    const repeat = await send('С чего начнём?'); await pick();
    expect(db.getOperation(repeat.id)?.reason).toBe('repeated_reply');
    expect(db.sessionDetail(engine.state.sessionId!).session.totalTokens).toBeNull();
  });

  it('waits for generation, playback and cooldown and never sends the same question twice', async () => {
    const {engine,chat,send,pick,tts} = setup({responseCooldownSeconds:10});
    let resolve!: (value:LlmResult)=>void;
    chat.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
    await send('Что строим?');
    const pending = pick();
    expect((await send('Что строим?', '3')).reason).toBe('similar');
    const next = await send('Что дальше?', '2');
    await pick();
    expect(chat).toHaveBeenCalledOnce();
    resolve({text:'Маяк!'});await pending;
    await pick(9_999);
    expect(chat).toHaveBeenCalledOnce();
    tts.state='speaking';
    await pick(1);
    expect(chat).toHaveBeenCalledOnce();
    tts.state='idle';
    await Promise.all([engine.answerSelected(),engine.answerSelected()]);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(db.getOperation(next.id)?.outcome).toBe('completed');
  });

  it('expires the batch at 45 seconds even when blocked by the minute limit', async () => {
    const {engine,chat,send,pick} = setup({maxResponsesPerMinute:1});
    await send('Первый вопрос?'); await pick();
    await send('Ещё вопрос?'); await pick();
    expect(engine.state.selectedId).toBeDefined();
    await pick(43_000);
    expect(engine.state.selectedId).toBeUndefined();
    await pick(20_000);
    expect(chat).toHaveBeenCalledOnce();
  });

  it.each(['stop','pause','mute','interrupt','disconnect','clear','disable'] as const)('clears the round on %s', async action => {
    const {engine,chat,send,pick} = setup();
    await send('Что строим?');
    if (action==='clear') engine.selectQuestion(null);
    else if (action==='disable') engine.setSmartSelection(false);
    else if (action==='disconnect') engine.sourceLost('twitch_lost');
    else engine.command(action);
    expect(engine.state.selectedId).toBeUndefined();
    await pick();
    expect(chat).not.toHaveBeenCalled();
  });
});
