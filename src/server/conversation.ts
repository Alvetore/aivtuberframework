import { liveBlocker, modelConfigured } from '../shared/readiness.js';
import type { EventBus } from './event-bus.js';
import type { AppDatabase, ChatRecord } from './database.js';
import type { ChatMessage, Settings } from '../shared/types.js';
import { selectableMessage, type Operation, type RuntimeCommand, type RuntimeState } from '../shared/product.js';
import { OpenAICompatibleProvider } from './llm.js';
import { QuestionBatch, questionKey, replyKey, type QuestionGroup } from './question-selection.js';
import { buildMessages } from './prompt-builder.js';
import type { TtsQueue } from './tts.js';
import { redactSecrets } from './redact.js';
import { secretKeys } from '../shared/secrets.js';

const followUpWindowMs = 45_000;

function conflict(message:string):never {throw Object.assign(new Error(message),{statusCode:409});}

/** Owns broadcast lifecycle, cancellation and generation publication guards. */
export class ConversationEngine {
  private lastResponseAt = 0;
  private responseTimes: number[] = [];
  private generation = 0;
  private audioGeneration = 0;
  private batch?: QuestionBatch;
  private recent: {at: number; question: string; reply?: string}[] = [];
  private active?: {question?: string; controller:AbortController;operation:Operation;generation:number;audioGeneration:number};
  private runtime:RuntimeState;
  private selectedUntil = 0;
  private invitation?: { operationId: string; twitchId: string; question: string; until: number; queuedId?: string };
  constructor(private db:AppDatabase,private llm:OpenAICompatibleProvider,private bus:EventBus,private settings:()=>Settings,private tts?:TtsQueue,
    private environment:{twitch:()=>boolean;player:()=>boolean}={twitch:()=>true,player:()=>true}) {
    this.runtime={state:'stopped',muted:false,sessionId:null,profileId:db.activeProfileId(),cooldownUntil:0};
    bus.on('CHAT_MESSAGE',m=>void this.onMessage(m));
    bus.on('TWITCH_DISCONNECTED',()=>this.sourceLost('twitch_lost'));
  }
  get state(): RuntimeState {
    const batch = this.batch;
    return batch?.winner ? {
      ...this.runtime, selectedId: batch.winner.operationId,
      autoPick: {questions: batch.size, viewers: batch.winner.viewers.size},
    } : {...this.runtime};
  }
  get activeOperationId(){return this.active?.operation.id;}
  private changed(){this.bus.emit('WORKSPACE_CHANGED',undefined);}
  private safeError(error:string){const s=this.settings() as Settings & Partial<Record<typeof secretKeys[number],string>>;return redactSecrets(error,secretKeys.map(k=>s[k]));}
  private operation(op:Operation){this.db.saveOperation(op);this.changed();}
  updateOperation(id:string,stage:Operation['stage'],outcome?:Operation['outcome'],error?:string,metrics?:{synthesisMs?:number;playbackMs?:number}) {
    const op=this.db.getOperation(id);
    if(!op || op.outcome!=='pending') return;
    const terminal=outcome!==undefined&&outcome!=='pending';
    if (terminal && this.invitation?.operationId === id) {
      if (outcome === 'completed') this.invitation.until = Date.now() + followUpWindowMs;
      else this.invitation = undefined;
    }
    this.operation({...op,...metrics,stage,outcome:outcome??op.outcome,...(error?{error:this.safeError(error)}:{}),...(terminal?{finishedAt:new Date().toISOString()}: {})});
  }
  private cancel(reason:string){
    this.batch = undefined;
    this.runtime.selectedId = undefined;
    this.invitation = undefined;
    this.generation++;
    if(this.active){this.active.controller.abort();this.operation({...this.active.operation,stage:'finished',outcome:'cancelled',reason,finishedAt:new Date().toISOString()});this.active=undefined;}
    const pending=this.db.pendingOperations();
    this.tts?.cancel();
    for(const op of pending) this.operation({...op,stage:'finished',outcome:'cancelled',reason,finishedAt:new Date().toISOString()});
  }
  command(command:RuntimeCommand):RuntimeState {
    if(command==='start'||command==='resume') {
      if(this.runtime.state==='running') return this.state;
      if(command==='resume' && this.runtime.state!=='paused') conflict('Сначала запустите ведущую.');
      const s=this.settings();
      const blocker = liveBlocker(s, this.environment.twitch(), this.environment.player());
      if (blocker === 'llm') conflict('Проверьте модель и ключ в подключениях.');
      if (blocker === 'twitch') conflict('Подключите Twitch перед запуском эфира.');
      if (blocker === 'player') conflict('Аудиоплеер не подключён. Откройте главный экран.');
      this.cancel('new_run');
      if(this.runtime.sessionId===null) {this.runtime.sessionId=this.db.startSession(this.db.activeProfileId(), s.twitchChannel);this.db.currentSessionId=this.runtime.sessionId;}
      this.runtime.state='running';this.runtime.reason=undefined;
    } else if(command==='pause') {
      if(this.runtime.state==='running'){this.runtime.state='paused';this.runtime.reason='user_pause';}
      this.cancel('paused');
    } else if(command==='stop') {
      this.runtime.state='stopped';this.runtime.reason=undefined;this.cancel('stopped');this.endSession();
    } else if(command==='interrupt') this.cancel('interrupted');
    else if(command==='mute') {
      this.batch = undefined;
      this.runtime.selectedId=undefined;
      this.invitation = undefined;
      this.runtime.muted=true;this.audioGeneration++;
      const pending=this.db.pendingOperations();this.tts?.cancel();
      for(const op of pending) if(op.stage!=='generating') this.operation({...op,stage:'finished',outcome:'cancelled',reason:'muted',finishedAt:new Date().toISOString()});
    } else this.runtime.muted=false;
    this.runtime.profileId=this.db.activeProfileId();this.changed();return this.state;
  }
  private endSession(){
    if (this.runtime.sessionId !== null) {
      this.runtime.lastSessionId = this.runtime.sessionId;
      this.db.endSession(this.runtime.sessionId, this.db.messageCountInSession);
    }
    this.runtime.sessionId = this.db.currentSessionId = null;
    this.runtime.topic = undefined;
    this.runtime.captions = false;
    this.runtime.expressions = false;
    this.runtime.followUps = false;
    this.runtime.smartSelection = false;
    this.recent = [];
    this.db.messageCountInSession = 0;
  }
  setTopic(topic: string) { this.runtime.topic = topic.trim(); this.changed(); }
  setExpressions(enabled: boolean) { this.runtime.expressions = enabled; this.changed(); }
  setCaptions(enabled: boolean) { this.runtime.captions = enabled; this.changed(); }

  setSmartSelection(enabled: boolean) {
    this.runtime.smartSelection = enabled;
    if (!enabled) this.batch = undefined;
    this.changed();
  }

  setFollowUps(enabled: boolean) {
    this.runtime.followUps = enabled;
    if (!enabled) {
      if (this.invitation?.queuedId) this.runtime.selectedId = undefined;
      this.invitation = undefined;
    }
    this.changed();
  }

  private followUpFor(message: ChatMessage, now: number) {
    const invitation = this.invitation;
    if (!invitation || now >= invitation.until || invitation.twitchId !== message.twitchId ||
        this.runtime.selectedId || message.isChatReply || /@|^\s*[!/]/.test(message.message) ||
        !/[\p{L}\p{N}]/u.test(message.message)) return;
    return invitation;
  }

  private skipped(id: string) {
    const op = this.db.getOperation(id);
    if (!op?.messageId || this.runtime.state !== 'running' || this.runtime.sessionId === null ||
        !selectableMessage(op,this.runtime.sessionId,this.runtime.profileId)) return;
    const message = this.db.sessionMessage(op.messageId, this.runtime.sessionId, op.profileId);
    if (message) return { op, message: { ...message, badges: [] } };
  }
  selectQuestion(id: string | null) {
    if (id && !this.skipped(id)) conflict('Это сообщение недоступно для ответа.');
    this.invitation = undefined;
    this.batch = undefined;
    this.runtime.selectedId = id ?? undefined;
    this.selectedUntil = Date.now() + 90_000;
    this.changed();
  }
  async answerSelected() {
    const group = this.batch?.winner;
    const id = this.runtime.selectedId ?? group?.operationId;
    if (!id) return;
    const now = Date.now(), s = this.settings();
    if (now >= (this.batch?.expiresAt ?? this.selectedUntil)) {
      if (this.batch) { this.batch = undefined; this.changed(); return; }
      return this.selectQuestion(null);
    }
    if (this.batch && now < this.batch.readyAt) return;
    if (this.active || this.tts?.state === 'speaking' || this.lastResponseAt + s.responseCooldownSeconds * 1000 > now ||
        this.responseTimes.filter(t => now - t < 60_000).length >= s.maxResponsesPerMinute) return;
    const selected = this.skipped(id);
    const followUpQuestion = this.invitation?.queuedId === id ? this.invitation.question : undefined;
    this.selectQuestion(null);
    if (selected && !liveBlocker(s, this.environment.twitch(), this.environment.player())) {
      await this.receive(selected.message, 'twitch', { selected: selected.op, followUpQuestion, group });
    }
  }
  sourceLost(reason:string){if(this.runtime.state==='running'){this.runtime.state='paused';this.runtime.reason=reason;this.cancel(reason);this.changed();}}
  beforeProfileSelect(){if(this.runtime.state==='running') conflict('Поставьте эфир на паузу перед сменой профиля.');this.cancel('profile_changed');this.endSession();this.runtime.lastSessionId=undefined;this.lastResponseAt=0;this.responseTimes=[];this.runtime.cooldownUntil=0;}
  profileSelected(){this.runtime.profileId=this.db.activeProfileId();this.changed();}
  async test(text:string, voice=true):Promise<{operationId:string}> {
    if(this.runtime.state==='running') conflict('Поставьте эфир на паузу перед тестированием.');
    if(this.active) conflict('Дождитесь проверки или прервите текущую реплику.');
    const operationId=crypto.randomUUID();
    void this.receive({id:crypto.randomUUID(),twitchId:'test-user',username:'Тестовый зритель',message:text,timestamp:new Date().toISOString(),badges:[]},'test',{operationId,voice}).catch(error=>this.bus.emit('LOG',{level:'error',source:'Conversation',message:redactSecrets(String(error))}));
    return {operationId};
  }
  async onMessage(input:Pick<ChatMessage,'twitchId'|'username'|'message'> & Partial<ChatMessage>) {
    const message:ChatMessage={id:input.id??crypto.randomUUID(),timestamp:input.timestamp??new Date().toISOString(),badges:input.badges??[],...input};
    return this.receive(message,'twitch');
  }
  private async receive(message:ChatMessage,source:'twitch'|'test',options:{
    operationId?: string; voice?: boolean; initiativeContext?: ChatRecord[]; selected?: Operation; followUpQuestion?: string; group?: QuestionGroup;
  }={}):Promise<{operationId:string}> {
    const {selected,initiativeContext,group}=options;
    const operationId=selected?.id??options.operationId??crypto.randomUUID();
    const force=source==='test';
    const recordInput = initiativeContext === undefined && !selected;
    const sessionId=source==='test'?null:this.runtime.sessionId;
    const profileId=this.db.activeProfileId();
    if(recordInput){
      if(!this.db.recordChat(message,source==='twitch'))return {operationId};
      this.db.tagMessage(message.id,{profileId,sessionId,source});
      if(source==='twitch' && sessionId!==null) this.db.raw().prepare('UPDATE sessions SET message_count=message_count+1 WHERE id=?').run(sessionId);
    }
    const now=Date.now(),s=this.settings();
    const invitation = recordInput && !force ? this.followUpFor(message, now) : undefined;
    const followUpQuestion = options.followUpQuestion ?? invitation?.question;
    const trigger = group ? 'automatic' : followUpQuestion ? 'follow_up' :
      selected ? 'manual' : initiativeContext ? 'idle' : 'message';
    const addressed = this.addressed(message.message,s), question = this.question(message.message);
    const direct = source === 'twitch' && !initiativeContext;
    const automatic = direct && !selected && !invitation && this.runtime.smartSelection;
    const key = direct && this.runtime.smartSelection && (selected || addressed || question || invitation)
      ? group?.key ?? questionKey(message,s.characterName) : undefined;
    const groupSize = group?.viewers.size;
    this.recent = this.recent.filter(item => now - item.at < 60_000);
    let op: Operation = {
      id: operationId, messageId: initiativeContext ? undefined : message.id, trigger, groupSize,
      priorReason: group ? undefined : selected?.reason, author: message.username, prompt: message.message,
      profileId, sessionId, source, stage:'received', outcome:'pending', createdAt:new Date().toISOString(),
    };
    this.responseTimes=this.responseTimes.filter(t=>now-t<60_000);
    let reason:string|undefined,retryAfterMs:number|undefined;
    if(!force && this.runtime.state!=='running') reason=this.runtime.state;
    else if (automatic && (message.isChatReply || /^\s*[!/]/.test(message.message))) reason='not_addressed';
    else if (direct && !selected && !invitation && !addressed &&
      (!question || ((automatic || this.runtime.followUps) && (message.isChatReply || message.message.includes('@'))))) reason='not_addressed';
    else if (!force && this.runtime.selectedId) reason='busy';
    else if (automatic && key && modelConfigured(s)) {
      if (this.active?.question === key) reason = 'similar';
      else if (this.recent.some(item => item.question === key)) reason = 'already_answered';
      else {
        if (!this.batch || now >= this.batch.expiresAt) this.batch = new QuestionBatch(now);
        reason = this.batch.add(key, op.id, message, addressed, question);
      }
    }
    else if(this.active) reason='busy';
    else if(!modelConfigured(s)) reason='unconfigured';
    else if(!force && now<this.lastResponseAt+s.responseCooldownSeconds*1000){reason='cooldown';retryAfterMs=this.lastResponseAt+s.responseCooldownSeconds*1000-now;}
    else if(!force && this.responseTimes.length>=s.maxResponsesPerMinute){reason='minute_limit';retryAfterMs=this.responseTimes[0]+60_000-now;}
    if (reason) {
      // Reuse the single visible, cancellable selection slot. Manual selection always wins.
      const minuteReady = this.responseTimes.length >= s.maxResponsesPerMinute ? this.responseTimes[0] + 60_000 : now;
      if (invitation && retryAfterMs !== undefined && Math.max(now + retryAfterMs, minuteReady) < invitation.until) {
        this.batch = undefined;
        this.runtime.selectedId = invitation.queuedId = op.id;
        this.selectedUntil = invitation.until;
      }
      this.operation({...op,stage:'finished',outcome:'skipped',reason,retryAfterMs,finishedAt:new Date().toISOString()});
      return {operationId:op.id};
    }
    if (invitation) this.batch = undefined;
    this.invitation = undefined;
    op={...op,stage:'generating'};
    const run={question:key,controller:new AbortController(),operation:op,generation:this.generation,audioGeneration:this.audioGeneration};this.active=run;this.operation(op);
    const started=Date.now();
    try{
      const context = sessionId === null ? [] : initiativeContext ??
        this.db.scopedContext(s.contextMessageLimit, profileId, source, sessionId, group?.messageIds ?? [message.id]);
      const individual = direct && (groupSize ?? 1) === 1;
      const viewer = individual ? this.db.viewer(message.twitchId, profileId) : undefined;
      const note = individual ? this.db.viewerNote(profileId, s.twitchChannel, message.twitchId) : undefined;
      const messages = buildMessages(s, context, viewer, message.message, {
        topic: force ? undefined : this.runtime.topic, viewerNote: note, followUpQuestion, groupSize,
      });
      this.bus.emit('LLM_REQUEST',{prompt:message.message});
      const result=await this.llm.chatWithUsage(s,messages,run.controller.signal);
      op={...op,llmMs:Date.now()-started,usage:result.usage,attempts:result.attempts};
      if(run.generation!==this.generation||run.controller.signal.aborted){this.operation({...op,stage:'finished',outcome:'cancelled',reason:this.db.getOperation(op.id)?.reason??'cancelled',finishedAt:new Date().toISOString()});return {operationId:op.id};}
      const completedAt=Date.now();
      if(source==='twitch'){this.lastResponseAt=completedAt;this.responseTimes.push(completedAt);this.runtime.cooldownUntil=completedAt+s.responseCooldownSeconds*1000;}
      if (key && this.runtime.smartSelection) {
        const reply = replyKey(result.text);
        const duplicate = group && reply && this.recent.some(item => completedAt - item.at < 60_000 && item.reply === reply);
        this.recent.push({at:completedAt,question:key,reply:duplicate ? undefined : reply});
        if (duplicate) {
          // The provider already charged for this attempt. Keep usage and cooldown but publish nothing.
          this.operation({...op,stage:'finished',outcome:'skipped',reason:'repeated_reply',finishedAt:new Date().toISOString()});
          return {operationId:op.id};
        }
      }
      const replyId=this.db.recordBotResponse(result.text,s.characterName);
      this.db.tagMessage(replyId,{profileId,sessionId,source,replyToId:initiativeContext?undefined:message.id,operationId:op.id});
      op={...op,text:result.text,replyId};
      const audio=options.voice!==false&&s.ttsEnabled&&!this.runtime.muted&&run.audioGeneration===this.audioGeneration&&this.environment.player()&&Boolean(this.tts);
      if (individual && this.runtime.followUps && !this.runtime.muted && !this.runtime.selectedId && (!s.ttsEnabled || audio) &&
          /^[1-9]\d*$/.test(message.twitchId) && /[?？][!?.…"'»”\s]*$/u.test(result.text)) {
        // With speech enabled only a confirmed playback completion opens the window.
        this.invitation = { operationId: op.id, twitchId: message.twitchId, question: result.text,
          until: audio ? 0 : completedAt + followUpWindowMs };
      }
      this.operation({...op,stage:audio?'queued':'finished',outcome:audio?'pending':'completed',...(audio?{}:{finishedAt:new Date().toISOString()})});
      this.bus.emit('LLM_RESPONSE',{text:result.text,operationId:op.id});
      if(audio) this.tts?.enqueue(result.text,op.id);
    }catch(error){
      const cancelled=run.generation!==this.generation||run.controller.signal.aborted;
      const message=this.safeError(error instanceof Error?error.message:String(error));
      this.operation({...op,llmMs:Date.now()-started,attempts:(error as {attempts?:number})?.attempts,stage:'finished',outcome:cancelled?'cancelled':'failed',reason:cancelled?(this.db.getOperation(op.id)?.reason??'cancelled'):undefined,error:cancelled?undefined:message,finishedAt:new Date().toISOString()});
      if(!cancelled) this.bus.emit('LOG',{level:'error',source:'Conversation',message});
    }finally{if(this.active===run)this.active=undefined;this.changed();}
    return {operationId:op.id};
  }
  private addressed(text:string,s:Settings){const name=s.characterName.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');return new RegExp(`(?:^|\\s)@?${name}(?=[,.!?:\\s]|$)`,'iu').test(text);}
  private question(text:string){return text.includes('?')&&text.trim().split(/\s+/).length>=2;}
  async streamerTick(){
    const s=this.settings();
    if(this.batch||this.runtime.selectedId||this.runtime.state!=='running'||s.mode!=='streamer'||this.active||this.tts?.state==='speaking')return;
    const now=Date.now();
    // Do not create a skipped operation every five seconds while the host is
    // cooling down or has exhausted the minute budget.
    if(now<this.lastResponseAt+s.responseCooldownSeconds*1000)return;
    this.responseTimes=this.responseTimes.filter(t=>now-t<60_000);
    if(this.responseTimes.length>=s.maxResponsesPerMinute)return;
    if (this.runtime.sessionId === null || (this.invitation && now < this.invitation.until)) return;
    const context = this.db.feed(s.contextMessageLimit, this.runtime.sessionId);
    const recent = context.at(-1);
    if(!recent||now-Date.parse(recent.timestamp)<s.idleTimeoutSeconds*1000)return;
    if (recent.isBotResponse && recent.operationId && this.db.getOperation(recent.operationId)?.trigger === 'idle') return;
    await this.receive({id:crypto.randomUUID(),twitchId:'',username:s.characterName,message:`${s.characterName}, поддержи разговор со зрителями по недавним темам чата.`,timestamp:new Date().toISOString(),badges:[]},'twitch',{initiativeContext:context});
  }
}
