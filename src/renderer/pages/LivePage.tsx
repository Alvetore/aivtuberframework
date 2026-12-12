import { useEffect, useRef, useState } from 'react';
import type { Expression, FeedMessage, LiveAction, Operation, RuntimeCommand, Snapshot } from '../../shared/product';
import { livePresentation, quietPresentation, selectableMessage, twitchChannelKey } from '../../shared/product';
import { liveBlocker, modelConfigured } from '../../shared/readiness';
import { Hotkeys } from '../components/Hotkeys';
import { AvatarPreview, type AvatarState } from '../components/AvatarOverlay';
import { createDemo, demoAction } from './demo';
import { animateMouth, textMotion } from '../lip-sync';
import { ViewerMemory } from './ViewerMemory';
import { LiveReport } from './LiveReport';
import { StatusCards } from '../components/StatusCards';
import { ChatTester } from '../components/ChatTester';
import { Onboarding } from './Onboarding';
import { commandBlockReason, formatDuration, operationLabel, reasonLabel, useWorkspaceCopy } from './workspace-copy';
import './workspace.css';

export interface LivePageProps {
  snapshot: Snapshot; connected: boolean; busy: boolean; error: string;
  onCommand: (command: RuntimeCommand) => Promise<void>;
  playerReady?: boolean; visible?: boolean;
  onLive?: (action: LiveAction,body: object)=>Promise<void>;
  onTest: (text: string, voice: boolean) => Promise<{operationId: string}>;
  mouthOpen?: number;
  onAvatarState?: (state: AvatarState, error?:string)=>void;
  onNavigate: (section: string, guided?:boolean) => void;
}

export function MessageFeed({ messages, operations = [], onSelect, demo, session, chosen, onChoose }: {
  messages: FeedMessage[]; operations?: Operation[]; onSelect?: (id: string) => void; demo?: boolean;
  session?: number|null; chosen?: string; onChoose?: (id?:string)=>void;
}) {
  const c = useWorkspaceCopy();
  const list = useRef<HTMLOListElement>(null);
  const follow = useRef(true);
  const [hasNew, setHasNew] = useState(false);
  const lastId = messages.at(-1)?.id;
  useEffect(()=>{
    const node=list.current;
    if(!node || typeof ResizeObserver==='undefined')return;
    const observer=new ResizeObserver(()=>{if(follow.current && node.clientHeight)node.scrollTop=node.scrollHeight;});
    observer.observe(node);
    return ()=>observer.disconnect();
  },[messages.length===0]);
  useEffect(() => {
    if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight;
    else if (lastId) setHasNew(true);
  }, [lastId]);
  if (messages.length === 0) return <div className="workspace-empty"><strong>{c('Здесь начнётся разговор', 'The conversation starts here')}</strong><p>{c('Откройте «Подготовку» для пробной реплики или попробуйте демо.', 'Open Preparation to try a test message or start the demo.')}</p></div>;
  return <><ol ref={list} onScroll={() => { const node = list.current; if (!node) return; follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 50; if (follow.current) setHasNew(false); }} className="message-feed" aria-label={c('Чат и ответы', 'Chat and responses')}>
    {messages.map(message => {
      const repliedTo = messages.find(item => item.id === message.replyToId);
      const operation = operations.find(item => item.id === message.operationId || item.messageId === message.id);
      const actionable = !!session && message.sessionId===session && !message.isBotResponse && !!operation &&
        !!message.profileId && selectableMessage(operation,session,message.profileId);
      return <li className={`feed-message ${message.isBotResponse ? 'bot' : ''}`} key={message.id} id={`message-${message.id}`}>
        <div className="feed-meta"><strong>{message.username}</strong><time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}</time><span className="subtle-label">{demo ? c('Демо','Demo') : message.source === 'test' ? c('Тест', 'Test') : message.source === 'legacy' ? c('Архив', 'Legacy') : 'Twitch'}</span></div>
        {message.replyToId && <a className="reply-link" href={`#message-${message.replyToId}`}>
          {operation?.groupSize && operation.groupSize > 1
            ? `${c('Общий ответ', 'Group reply')} · ${operation.groupSize} · ${operation.prompt.slice(0,90)}`
            : repliedTo ? `${c('Ответ для','Reply to')} ${repliedTo.username}: ${repliedTo.message.slice(0,90)}`
              : c('Ответ на предыдущее сообщение', 'Reply to an earlier message')}
        </a>}
        <p>{message.message}</p>
        <div className="feed-actions">
        {actionable && operation && <button className="choose" type="button" disabled={!onChoose} aria-pressed={chosen===operation.id}
          onClick={()=>onChoose?.(chosen===operation.id?undefined:operation.id)}>{chosen===operation.id?c('Снять выбор','Clear selection'):c('Ответить следом','Answer next')}</button>}
        {operation && <button className={`operation-link outcome-${operation.outcome}`} type="button" onClick={() => onSelect?.(operation.id)}>{chosen===operation.id ? c('В очереди','Up next') : operationLabel(operation, c('ru', 'en') === 'en')}{chosen!==operation.id && operation.reason ? ` · ${reasonLabel(operation.reason, c('ru', 'en') === 'en')}` : ''}</button>}
        </div>
      </li>;
    })}
  </ol>{hasNew && <button type="button" className="new-messages-button secondary" onClick={() => {if (list.current) list.current.scrollTop = list.current.scrollHeight;follow.current=true;setHasNew(false);}}>{c('Новые сообщения ↓', 'New messages ↓')}</button>}</>;
}

export function OperationDetail({ operation }: {operation: Operation}) {
  const c = useWorkspaceCopy();
  const en = c('ru', 'en') === 'en';
  return <div className="operation-detail">
    <span className={`state-badge outcome-${operation.outcome}`}>{operationLabel(operation, en)}</span>
    <p className="hint">{operation.trigger==='automatic'?c('Автовыбор','Auto pick'):operation.trigger==='follow_up'?c('Продолжение диалога','Follow-up'):operation.trigger==='manual'?c('Ручной выбор','Manual selection'):operation.trigger==='idle'?c('Инициатива ведущей','Host initiative'):operation.source === 'test' ? c('Локальный тест', 'Local test') : 'Twitch'} · {operation.author}</p>
    {operation.groupSize && operation.groupSize > 1 && <p className="hint">{c('Общий ответ для зрителей','Viewers sharing this question')} · {operation.groupSize}</p>}
    {operation.priorReason && <p className="hint">{c('Почему было пропущено','Originally skipped')} · {reasonLabel(operation.priorReason,en)}</p>}
    {operation.reason && <p>{reasonLabel(operation.reason, en)}</p>}
    {operation.error && <p className="inline-error" role="alert">{operation.error}</p>}
    {operation.retryAfterMs !== undefined && operation.outcome === 'skipped' && <p className="hint">{c('Ожидание на момент решения:', 'Wait at decision time:')} {formatDuration(operation.retryAfterMs, en)}</p>}
    <dl className="metrics-grid"><div><dt>{c('Ответ модели', 'Model latency')}</dt><dd>{formatDuration(operation.llmMs, en)}</dd></div><div><dt>{c('Синтез голоса', 'Voice synthesis')}</dt><dd>{formatDuration(operation.synthesisMs, en)}</dd></div><div><dt>{c('Воспроизведение', 'Playback')}</dt><dd>{formatDuration(operation.playbackMs, en)}</dd></div><div><dt>{c('Попытки API', 'API attempts')}</dt><dd>{operation.attempts ?? c('Нет данных', 'No data')}</dd></div><div><dt>{c('Токены запроса', 'Input tokens')}</dt><dd>{operation.usage?.promptTokens ?? c('Нет данных', 'No data')}</dd></div><div><dt>{c('Токены ответа', 'Output tokens')}</dt><dd>{operation.usage?.completionTokens ?? c('Нет данных', 'No data')}</dd></div></dl>
    <details><summary>{c('Идентификаторы и время', 'Identifiers and timing')}</summary><p className="mono">{operation.id}</p><p>{new Date(operation.createdAt).toLocaleString()}</p>{operation.finishedAt && <p>{new Date(operation.finishedAt).toLocaleString()}</p>}</details>
  </div>;
}

type DeskTab = 'live' | 'setup' | 'report';

function Topic({value,onSave,busy}:{value:string;onSave:(topic:string)=>Promise<void>;busy:boolean}){
  const c=useWorkspaceCopy();
  const [draft,setDraft]=useState<string>();
  const [error,setError]=useState('');
  return draft===undefined?<div className="stream-topic">
    <strong>{c('Тема эфира','Stream topic')}</strong>
    <span>{value || c('Свободная беседа','Free conversation')}</span>
    <button className="text-button" type="button" onClick={()=>setDraft(value)}>{c('Изменить','Edit')}</button>
  </div>:<form className="stream-topic editing" onSubmit={async e=>{
    e.preventDefault();setError('');
    try{await onSave(draft);setDraft(undefined);}catch(e){setError((e as Error).message);}
  }}>
    <label>{c('Тема и правила для модели до завершения эфира','Topic and instructions for the model until this session ends')}
      <textarea rows={2} maxLength={500} autoFocus disabled={busy} value={draft} onChange={e=>setDraft(e.target.value)}/>
    </label>
    <button disabled={busy}>{c('Применить','Apply')}</button>
    <button className="secondary" type="button" onClick={()=>{setDraft(undefined);setError('');}}>{c('Отмена','Cancel')}</button>
    {error && <span role="alert">{error}</span>}
  </form>;
}

function DemoAvatar({settings, expression, text}: {settings:Snapshot['settings']; expression:Expression; text?:string}) {
  const [mouth,setMouth] = useState(0);
  useEffect(() => {
    if (!text) return;
    const motion = textMotion(text);
    motion.seek();
    return animateMouth(motion.sample, setMouth);
  }, [text]);
  return <AvatarPreview settings={settings} expression={expression} mouthOpen={text ? mouth : 0}/>;
}

export function LivePage(props:LivePageProps) {
  const c=useWorkspaceCopy();
  const en=c('ru','en')==='en';
  const real=props.snapshot;
  const [sample,setSample]=useState<Snapshot>();
  const [tab,setTab]=useState<DeskTab>(()=>modelConfigured(real.settings)?'live':'setup');
  const [selectedId,setSelectedId]=useState<string>();
  const [askStop,setAskStop]=useState(false);
  const [commandError,setCommandError]=useState('');
  const [guide,setGuide]=useState(!modelConfigured(real.settings));
  const [compact,setCompact]=useState(false);
  const [now,setNow]=useState(Date.now);
  const [clock,setClock]=useState({server:real.serverTime,local:Date.now()});
  const detail=useRef<HTMLElement>(null);
  const testPanel=useRef<HTMLDivElement>(null);

  const demo=!!sample && real.runtime.state==='stopped';
  const s=demo?sample!:real;
  const {runtime,settings,queue,operations}=s;
  const channel = twitchChannelKey(settings.twitchChannel);
  const running=runtime.state==='running';
  const stopped=runtime.state==='stopped';
  const enabled=demo || (props.connected && !props.busy);
  const player=props.playerReady ?? true;
  const command:RuntimeCommand=running?'pause':stopped?'start':'resume';
  const blocked=demo?'':commandBlockReason(s,command,props.connected,props.busy,en,player);
  const target=liveBlocker(settings,s.status.twitch==='connected',player);
  const pending=operations.find(op=>op.id===queue.operationId)??operations.find(op=>op.outcome==='pending');
  const chosen=operations.find(op=>op.id===runtime.selectedId);
  const selected=operations.find(op=>op.id===selectedId);
  const {text:caption, expression}=demo || props.connected ? livePresentation(s,queue.operationId) : quietPresentation;
  const cooldown=runtime.cooldownUntil<=clock.server?0:Math.max(0, Math.ceil((runtime.cooldownUntil-(clock.server+now-clock.local))/1000));

  useEffect(()=>{
    setSample(undefined);setAskStop(false);setSelectedId(undefined);setCommandError('');
  },[real.serverInstanceId,real.runtime.profileId]);
  useEffect(()=>{setClock({server:real.serverTime,local:Date.now()});},[real.serverTime]);
  useEffect(()=>{
    if(!runtime.cooldownUntil || runtime.cooldownUntil <= clock.server)return;
    const tick=()=>{const t=Date.now();setNow(t);if(t-clock.local+clock.server >= runtime.cooldownUntil)clearInterval(timer);};
    const timer=setInterval(tick,1000);
    tick();
    return ()=>clearInterval(timer);
  },[runtime.cooldownUntil,clock]);
  useEffect(()=>{
    if(real.runtime.state==='running'){setSample(undefined);setTab('live');}
  },[real.runtime.state]);
  useEffect(()=>{
    if(!sample?.queue.operationId)return;
    const timer=setTimeout(()=>setSample(prev=>prev?demoAction(prev,'finish',en):undefined),8500);
    return ()=>clearTimeout(timer);
  },[sample?.queue.operationId,en]);
  useEffect(()=>{if(selectedId)detail.current?.scrollIntoView({block:'nearest'});},[selectedId]);
  useEffect(()=>{
    if(props.visible===false && sample){setSample(undefined);setAskStop(false);}
  },[props.visible,sample]);

  function changePage(next:DeskTab){
    setTab(next);setAskStop(false);setSelectedId(undefined);
  }
  function toggleDemo(){
    setSample(demo?undefined:createDemo(en));
    changePage(!demo||modelConfigured(real.settings)?'live':'setup');
    setCommandError('');
  }
  async function invoke(cmd:RuntimeCommand){
    setCommandError('');setAskStop(false);
    try{
      if(demo)setSample(demoAction(s,cmd,en));
      else await props.onCommand(cmd);
      if(cmd==='start'||cmd==='resume')changePage('live');
      if(cmd==='stop')changePage('report');
    }catch(e){setCommandError((e as Error).message);}
  }
  function choose(id?:string){
    if(demo)setSample(demoAction(s,'choose',en,id));
    else void props.onLive?.('selection',{id:id??null}).catch(()=>{});
  }
  function toggleAvatar(option: 'captions'|'expressions'){
    const enabled=!runtime[option];
    if(demo)setSample({...s,runtime:{...runtime,[option]:enabled}});
    else void props.onLive?.(option,{enabled}).catch(()=>{});
  }
  function jumpToTest(){
    changePage('setup');
    requestAnimationFrame(()=>{testPanel.current?.scrollIntoView({block:'center'});testPanel.current?.querySelector('textarea')?.focus();});
  }

  return <div className={'live-workspace'+(compact?' compact':'')}>
    <div className="desk-tabs">
      <div className="segmented-control" role="group" aria-label={c('Раздел эфира','Live desk')}>
        {(['live','setup','report'] as const).map((id,i)=>
          <button key={id} type="button" className={tab===id?'active':''} aria-pressed={tab===id} disabled={demo&&id==='setup'}
            onClick={()=>changePage(id)}>{[c('Пульт','Desk'),c('Подготовка','Preparation'),c('Итоги','Summary')][i]}</button>)}
      </div>
      <div className="desk-tools">
        {tab==='live' && <button className="secondary" type="button" aria-pressed={compact} onClick={()=>setCompact(!compact)}>{compact?c('Полный вид','Full view'):c('Компактно','Compact')}</button>}
        {stopped || demo ? <button className={demo?'':'secondary'} type="button" data-action="demo" disabled={!demo&&(!enabled||!!pending||queue.state!=='idle')} onClick={toggleDemo}>
          {demo?c('Выйти из демо','Leave demo'):c('Попробовать демо','Try demo')}</button>:null}
      </div>
    </div>
    {demo && <div className="demo-label" role="status">{c('ДЕМО · Вымышленный чат и готовые ответы. Без звука, API и записи в историю.','DEMO · Simulated chat and scripted replies. No sound, API calls or history.')}</div>}
    <div className="runtime-strip">
      <div className="host-identity">
        <strong className={'runtime-state state-'+runtime.state}><i aria-hidden="true"/>{running?c('В эфире','Live'):stopped?c('Остановлена','Stopped'):c('На паузе','Paused')}</strong>
        <span className="hint">{settings.characterName} · {s.status.twitch==='connected'?'#'+settings.twitchChannel:c('Twitch отключён','Twitch offline')}</span>
      </div>
      <div className="runtime-actions">
        <button type="button" data-action="primary" onClick={()=>void invoke(command)} disabled={!!blocked||askStop}>
          {command==='start'?c('Начать эфир','Start live'):command==='resume'?c('Продолжить','Resume'):c('Пауза','Pause')}</button>
        <button type="button" className="secondary" data-action="interrupt" disabled={!enabled||(!pending&&queue.state==='idle'&&!runtime.selectedId)} onClick={()=>void invoke('interrupt')}>{c('Прервать реплику','Interrupt')}</button>
        <button type="button" className="secondary" aria-pressed={runtime.muted} disabled={!enabled} onClick={()=>void invoke(runtime.muted?'unmute':'mute')}>{runtime.muted?c('Включить звук','Unmute'):c('Выключить звук','Mute')}</button>
        <button type="button" className="secondary stop" disabled={!enabled||stopped||askStop} onClick={()=>setAskStop(true)}>{c('Стоп','Stop')}</button>
      </div>
    </div>
    {askStop && <div className="workspace-banner">{c('Завершить текущую сессию?','End this session?')}
      <button className="secondary" type="button" onClick={()=>setAskStop(false)}>{c('Отмена','Cancel')}</button>
      <button className="danger" type="button" disabled={!enabled} onClick={()=>void invoke('stop')}>{c('Завершить','End session')}</button>
    </div>}
    {blocked && <div className="command-hint hint">{blocked}
      {enabled&&target&&target!=='player'&&<button className="text-button" type="button" onClick={()=>props.onNavigate(target)}>
        {target==='llm'?c('Открыть настройки модели →','Model settings →'):c('Открыть Twitch →','Open Twitch →')}</button>}
      {enabled&&tab!=='setup'&&<button className="text-button" type="button" onClick={jumpToTest}>{c('Тест без Twitch','Test without Twitch')}</button>}
    </div>}
    {runtime.reason&&<div className="workspace-banner">{reasonLabel(runtime.reason,en)}</div>}
    {(!demo&&props.error||commandError)&&<p className="inline-error" role="alert">{props.error||commandError}</p>}
    <div hidden={tab!=='live'} className="desk-body">
      {demo?<div className="stream-topic"><strong>{c('Тема эфира','Stream topic')}</strong> {runtime.topic}</div>:
        <Topic key={real.serverInstanceId+runtime.profileId+runtime.lastSessionId} value={runtime.topic??''} busy={!enabled} onSave={async topic=>{await props.onLive?.('topic',{topic});}}/>}
      {!demo && <div className="dialogue-tools">
        <label className="inline-check">
          <input type="checkbox" checked={!!runtime.followUps} disabled={!enabled} data-action="follow-ups"
            onChange={e=>void props.onLive?.('follow-ups',{enabled:e.target.checked}).catch(()=>{})}/>
          {c('Продолжать диалог','Follow up')}
        </label>
        <label className="inline-check">
          <input type="checkbox" checked={!!runtime.smartSelection} disabled={!enabled} data-action="smart-selection"
            onChange={e=>void props.onLive?.('smart-selection',{enabled:e.target.checked}).catch(()=>{})}/>
          {c('Автовыбор вопросов','Auto pick questions')}
        </label>
        <details className="dialogue-help">
          <summary>{c('Как это работает?', 'How does it work?')}</summary>
          <p>{c('После вопроса ведущей у зрителя есть 45 секунд, чтобы ответить без упоминания.',
            'After the host asks a question, the viewer has 45 seconds to reply without a mention.')}</p>
          <p>{c('Автовыбор ждёт 2 секунды и выбирает один вопрос. Приоритет получают прямые обращения и вопросы от нескольких зрителей. Минуту ведущая пропускает повторы. Ручной выбор важнее автоматического.',
            'Auto pick waits 2 seconds and selects one question. It gives priority to direct mentions and questions shared by several viewers. Repeats are skipped for one minute. Manual selection takes priority.')}</p>
        </details>
        {props.visible !== false && tab === 'live' && props.connected &&
          <ViewerMemory key={real.serverInstanceId+runtime.profileId+channel} profileId={runtime.profileId} channel={channel} disabled={!enabled}/>}
      </div>}
      <div className="live-grid">
        <article className="workspace-panel feed-panel">
          <div className="panel-heading"><h3>{c('Разговор','Conversation')}</h3>
            <span className="subtle-label">{demo?c('Демо','Demo'):settings.mode==='streamer'?c('Ведёт разговор','Streamer'):c('Ответы зрителям','Reactive')}</span>
          </div>
          <MessageFeed messages={s.feed} operations={operations} onSelect={setSelectedId} demo={demo}
            session={running?runtime.sessionId:null} chosen={runtime.selectedId} onChoose={enabled?choose:undefined}/>
        </article>
        <div className="live-side">
          <article className="workspace-panel avatar-panel">
            <div className="panel-heading"><h3>{c('Аватар','Avatar')}</h3>
              {!demo&&<button type="button" className="text-button" onClick={()=>props.onNavigate('avatar')}>{c('Настроить','Configure')}</button>}
            </div>
            {settings.avatarMode==='internal' && <div className="avatar-options">
              <label className="inline-check"><input type="checkbox" data-action="expressions" checked={!!runtime.expressions} disabled={!enabled} onChange={()=>toggleAvatar('expressions')}/>{c('Мимика','Expressions')}</label>
              <label className="inline-check"><input type="checkbox" data-action="captions" checked={!!runtime.captions} disabled={!enabled} onChange={()=>toggleAvatar('captions')}/>{c('Субтитры OBS','OBS captions')}</label>
            </div>}
            <div className="live-avatar-preview">
              {demo ? <DemoAvatar settings={settings} expression={expression} text={queue.text}/> :
                settings.avatarMode==='internal' ? <AvatarPreview settings={settings} expression={expression}
                  mouthOpen={props.mouthOpen} onState={props.onAvatarState}/> : <div className="workspace-empty">{settings.avatarMode==='vtube-studio'?c('Аватар в VTube Studio','Avatar in VTube Studio'):c('Можно работать только с голосом или выбрать аватар.','Use voice only or select an avatar.')}</div>}
              {caption&&<div className="broadcast-caption">{caption}</div>}
            </div>
          </article>
          <article className="workspace-panel now-panel">
            <div className="panel-heading"><h3>{c('Сейчас','Now')}</h3><span className="subtle-label">{c('В очереди речи','Speech queue')} · {queue.pending}</span></div>
            <p className="current-action">{pending?operationLabel(pending,en):queue.state==='speaking'?c('Проверка голоса','Voice preview'):runtime.muted?c('Звук выключен','Muted'):running?c('Слушает чат','Listening to chat'):c('Ожидание запуска','Waiting to start')}</p>
            {queue.text&&<p className="queue-text">{queue.text}</p>}
            {cooldown>0&&<p className="hint">{c('До следующего ответа','Cooldown')} · {cooldown} {c('с','s')}</p>}
            {chosen&&<div className="next-choice">
              <strong>{runtime.autoPick ? c('Автовыбор','Auto pick') : chosen.trigger==='follow_up'?c('Продолжение диалога','Follow-up'):c('Следом','Up next')} · {chosen.author}</strong>
              {runtime.autoPick && <p className="hint">{c('Вариантов','Candidates')} · {runtime.autoPick.questions} / {c('Спросили','Viewers asking')} · {runtime.autoPick.viewers}{runtime.autoPick.viewers===100?'+':''}</p>}
              <p>{chosen.prompt}</p>
              <button type="button" className="text-button" disabled={!enabled} onClick={()=>choose()}>{c('Снять выбор','Clear selection')}</button></div>}
            {demo&&pending&&<button type="button" className="text-button" onClick={()=>setSample(demoAction(s,'finish',en))}>{c('Закончить реплику','Finish line')}</button>}
          </article>
        </div>
      </div>
      {selected && <article ref={detail} className="workspace-panel"><div className="panel-heading"><h3>{c('Подробности реплики','Response details')}</h3><button className="text-button" type="button" onClick={()=>setSelectedId(undefined)}>{c('Закрыть','Close')}</button></div><OperationDetail operation={selected}/></article>}
    </div>
    <div className="preflight" hidden={tab!=='setup'||demo}>
      <StatusCards status={real.status} check={real.checks.llm} player={player} onNavigate={props.onNavigate}/>
      {guide&&<Onboarding snapshot={real} onNavigate={section=>section==='test'?jumpToTest():props.onNavigate(section,true)} onDismiss={()=>setGuide(false)}/>}
      <div ref={testPanel}>
        <ChatTester key={real.serverInstanceId+real.runtime.profileId} onTest={props.onTest} operations={real.operations} voiceAvailable={player&&real.settings.ttsEnabled&&!real.runtime.muted}
          disabled={!enabled||running||!modelConfigured(real.settings)}
          disabledReason={running?c('Сначала поставьте эфир на паузу.','Pause the host first.'):!modelConfigured(real.settings)?c('Сначала настройте модель или откройте демо.','Configure a model or try the demo first.'):undefined}/>
      </div>
      <Hotkeys runtime={runtime} run={invoke} ready={enabled&&!askStop}/>
      {!guide&&<button type="button" className="text-button setup-link" onClick={()=>setGuide(true)}>{c('Мастер настройки','Setup guide')}</button>}
    </div>
    {tab==='report'&&<LiveReport key={real.serverInstanceId+real.runtime.profileId+String(demo)+(runtime.sessionId??runtime.lastSessionId??'')} snapshot={s} demo={demo} history={()=>props.onNavigate('history')}/>}
  </div>;
}
