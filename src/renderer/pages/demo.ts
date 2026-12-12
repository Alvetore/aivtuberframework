import type { FeedMessage, Operation, RuntimeCommand, SessionReport, Snapshot } from '../../shared/product';
import { defaultSettings } from '../../shared/types';

// This fixture is entirely local. No service handles, credentials or user records enter it.
export function createDemo(en: boolean, now = Date.now()): Snapshot {
  const name = en ? 'Ayame' : 'Аяме';
  const lines = [
    ['moonlight_fox', en ? 'Ayame, why build the lighthouse here?' : 'Аяме, почему маяк именно здесь?'],
    ['pixel_cat', en ? 'What colour should the glass be?' : 'Какой цвет стекла выберем для фонаря?'],
    ['quiet_star', en ? 'What should we build next?' : 'А что построим потом?'],
  ];
  const feed: FeedMessage[] = lines.map(([username,message],i)=>({
    id:'sample-'+i, username, message, timestamp:new Date(now-3000+i*1000).toISOString(),
    isBotResponse:false, source:'twitch', sessionId:1, profileId:'demo',
  }));
  const operations: Operation[] = feed.map((m,i)=>({
    id:m.id, messageId:m.id, source:'twitch', trigger:'message', sessionId:1, profileId:'demo',
    author:m.username, prompt:m.message, createdAt:m.timestamp, outcome:'skipped',
    stage:'finished', reason:i===2?'cooldown':'busy',
  }));
  return reply({
    serverInstanceId:'demo',seq:0,serverTime:now,
    profiles:[], feed, operations, logs:[],
    settings:{...defaultSettings, characterName:name,avatarMode:'internal',twitchChannel:'ayame_demo'},
    status:{twitch:'connected', avatar:'connected',llm:'ready',tts:'idle'},
    checks:{llm:{state:'unconfigured'}},queue:{state:'idle',pending:0},
    runtime:{state:'running',sessionId:1,profileId:'demo',cooldownUntil:0,muted:false,captions:true,expressions:true,
      topic:en?'Building a lighthouse in Minecraft':'Строим маяк в Minecraft'},
  }, 'sample-0',en);
}

function reply(s:Snapshot,id:string,en:boolean): Snapshot {
  const op = s.operations.find(item=>item.id===id);
  if (!op || op.outcome!=='skipped') return s;
  const text = id==='sample-0'
    ? en?'We can see the whole bay from this cliff! 😊':'С этого утёса видно всю бухту. А ночью мы найдём дорогу домой! 😊'
    : id==='sample-1'
      ? en?'Wow, amber glass would look like a little sun in the tower!':'Ого, а если взять янтарное стекло? Пусть маяк светит как маленькое солнце!'
      : en?'How about a pier for the boats?':'Давайте построим на берегу причал. Кто за?';
  const speaking = !s.runtime.muted;
  const replyId = 'answer-'+id;
  const answer:Operation = {...op, replyId, text, reason:undefined, trigger:id==='sample-0'?'message':'manual',
    outcome:speaking?'pending':'completed',stage:speaking?'speaking':'finished'};
  return {...s, runtime:{...s.runtime,selectedId:undefined},
    operations:s.operations.map(item=>item.id===id?answer:item),
    feed:[...s.feed,{id:replyId,username:s.settings.characterName,message:text,isBotResponse:true,
      timestamp:new Date().toISOString(),source:'twitch',sessionId:1,profileId:'demo',operationId:id,replyToId:op.messageId}],
    queue:speaking?{state:'speaking',operationId:id,text,pending:0}:{state:'idle',pending:0}};
}

export function demoAction(s:Snapshot, action:RuntimeCommand|'finish'|'choose', en:boolean, id?:string):Snapshot {
  if (action==='start') return createDemo(en);
  if (action==='resume') return {...s,runtime:{...s.runtime,state:'running'}};
  if (action==='unmute') return {...s,runtime:{...s.runtime,muted:false}};
  if (action==='choose') {
    if (s.runtime.state!=='running') return s;
    if (id && s.queue.state==='idle') return reply(s,id,en);
    return {...s,runtime:{...s.runtime,selectedId:id}};
  }
  const done:Snapshot = {...s,queue:{state:'idle',pending:0},
    operations:s.operations.map(op=>op.outcome==='pending'?{...op,stage:'finished',outcome:action==='finish'?'completed':'cancelled'}:op),
    runtime:{...s.runtime,selectedId:undefined,muted:action==='mute'||s.runtime.muted,
      state:action==='pause'?'paused':action==='stop'?'stopped':s.runtime.state}};
  return action==='finish' && s.runtime.selectedId ? reply(done,s.runtime.selectedId,en) : done;
}

export function demoReport(s:Snapshot):SessionReport {
  const count = (test:(op:Operation)=>boolean)=>s.operations.filter(test).length;
  return {received:s.operations.length,replies:count(op=>!!op.replyId),manual:count(op=>op.trigger==='manual'),
    skipped:count(op=>op.outcome==='skipped'),failed:0,interrupted:count(op=>op.outcome==='cancelled')};
}
