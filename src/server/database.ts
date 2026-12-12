import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChatMessage, Settings } from '../shared/types.js';
import { defaultSettings } from '../shared/types.js';
import { secretKeys, type SecretKey, type SecretValues } from '../shared/secrets.js';
import { twitchChannelKey, type ViewerEntry, ProfileFileSchema, pickProfileSettings, type Profile, type ProfileSettings, type ProfileFile, type Operation, type FeedMessage, type SessionSummary, type SessionDetail, type PageResult } from '../shared/product.js';

export interface ContextOptions { excludeBot?: boolean }

export interface ChatRecord {
  username: string;
  message: string;
  timestamp: string;
  isBotResponse: boolean;
}

export class AppDatabase {
  private db: Database.Database;

  constructor(customPath?: string) {
    let resolvedPath = customPath;
    if (!resolvedPath) {
      const userData = process.env.ELECTRON_USER_DATA;
      if (userData && userData.trim()) {
        resolvedPath = join(userData, 'vtuber.sqlite');
      } else {
        resolvedPath = 'data/vtuber.sqlite';
      }
    }
    mkdirSync(dirname(resolvedPath), { recursive: true });
    this.db = new Database(resolvedPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('secure_delete = ON');
    this.migrate();
    this.migrateWorkspace();
    this.pruneRetention();
  }

  private retentionDays(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  }

  /** Remove old diagnostics by default; chat messages are only pruned when explicitly enabled. */
  pruneRetention(now = Date.now(), options: { operationDays?: number; messageDays?: number } = {}): { operations: number; messages: number } {
    const operationDays = options.operationDays ?? this.retentionDays('VTUBER_OPERATION_RETENTION_DAYS', 30);
    const messageDays = options.messageDays ?? this.retentionDays('VTUBER_MESSAGE_RETENTION_DAYS', 0);
    let operations = 0;
    let messages = 0;
    if (operationDays > 0) {
      const cutoff = new Date(now - operationDays * 86_400_000).toISOString();
      operations = this.db.prepare("DELETE FROM operations WHERE created_at < ? AND json_extract(data,'$.outcome') <> 'pending'").run(cutoff).changes;
    }
    if (messageDays > 0) {
      const cutoff = new Date(now - messageDays * 86_400_000).toISOString();
      this.db.transaction(() => {
        messages = (this.db.prepare('SELECT count(*) AS n FROM messages WHERE timestamp < ?').get(cutoff) as { n: number }).n;
        this.db.prepare('DELETE FROM message_context WHERE message_id IN (SELECT id FROM messages WHERE timestamp < ?)').run(cutoff);
        this.db.prepare('DELETE FROM messages WHERE timestamp < ?').run(cutoff);
      })();
    }
    return { operations, messages };
  }
  private migrateWorkspace() {
    this.db.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY,name TEXT NOT NULL,settings TEXT NOT NULL,created_at TEXT NOT NULL,legacy_context INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS viewer_notes (
          profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
          channel TEXT NOT NULL,
          viewer_id INTEGER NOT NULL REFERENCES viewers(id) ON DELETE CASCADE,
          username TEXT NOT NULL, note TEXT NOT NULL, revision TEXT NOT NULL UNIQUE,
          PRIMARY KEY (profile_id, channel, viewer_id)
        );
        CREATE TABLE IF NOT EXISTS workspace_state (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS message_context (message_id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,session_id INTEGER,source TEXT NOT NULL,reply_to_id TEXT,operation_id TEXT);
        CREATE INDEX IF NOT EXISTS idx_message_context_profile ON message_context(profile_id,source);
        CREATE INDEX IF NOT EXISTS idx_message_context_session ON message_context(session_id);
        CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,session_id INTEGER,source TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_operations_session ON operations(session_id,created_at);
        CREATE INDEX IF NOT EXISTS idx_operations_profile ON operations(profile_id,created_at);
        CREATE INDEX IF NOT EXISTS idx_operations_outcome ON operations(json_extract(data,'$.outcome'));`);
      const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as {name:string}[];
      if (!columns.some(c => c.name === 'profile_id')) this.db.exec('ALTER TABLE sessions ADD COLUMN profile_id TEXT');
      if (!columns.some(c => c.name === 'twitch_channel')) this.db.exec('ALTER TABLE sessions ADD COLUMN twitch_channel TEXT');
      if (!columns.some(c => c.name === 'legacy')) this.db.exec('ALTER TABLE sessions ADD COLUMN legacy INTEGER NOT NULL DEFAULT 1');
      if (!(this.db.prepare('SELECT id FROM profiles LIMIT 1').get())) {
        const profile = this.createProfile(this.getSettings().characterName);
        this.db.prepare('UPDATE profiles SET legacy_context=1 WHERE id=?').run(profile.id);
        this.db.prepare('INSERT OR REPLACE INTO workspace_state VALUES (?,?)').run('active_profile', profile.id);
        this.db.prepare('INSERT OR REPLACE INTO workspace_state VALUES (?,?)').run(`model:${profile.id}`,this.getSettings().live2dModelPath??'');
      }
    })();
    // An interrupted process cannot leave a running session or pending operation.
    this.db.prepare('UPDATE sessions SET end_time=? WHERE legacy=0 AND end_time IS NULL').run(new Date().toISOString());
    for (const op of this.pendingOperations()) {
      this.saveOperation({...op,stage:'finished',outcome:'cancelled',reason:'server_restarted',finishedAt:new Date().toISOString()});
    }
  }
  listProfiles(): Profile[] {
    return (this.db.prepare('SELECT * FROM profiles ORDER BY created_at,id').all() as {id:string;name:string;settings:string;created_at:string}[])
      .map(r => ({id:r.id,name:r.name,settings:JSON.parse(r.settings),createdAt:r.created_at}));
  }
  activeProfileId(): string { return (this.db.prepare('SELECT value FROM workspace_state WHERE key=?').get('active_profile') as {value:string}).value; }
  createProfile(name: string, values?: ProfileSettings): Profile {
    const parsed = ProfileFileSchema.parse({version:1,name,settings:values ?? pickProfileSettings(this.getSettings())});
    const profile = {id:crypto.randomUUID(),name:parsed.name,settings:parsed.settings as ProfileSettings,createdAt:new Date().toISOString()};
    this.db.prepare('INSERT INTO profiles (id,name,settings,created_at) VALUES (?,?,?,?)').run(profile.id,profile.name,JSON.stringify(profile.settings),profile.createdAt);
    return profile;
  }
  updateProfile(id:string,name:string): Profile {
    const profile = this.requireProfile(id);
    const parsed = ProfileFileSchema.parse({version:1,name,settings:profile.settings});
    this.db.prepare('UPDATE profiles SET name=? WHERE id=?').run(parsed.name,id);
    return {...profile,name:parsed.name};
  }
  private requireProfile(id:string): Profile { const profile=this.listProfiles().find(p=>p.id===id); if(!profile) throw new Error('Профиль не найден.'); return profile; }
  duplicateProfile(id:string,name?:string): Profile { const p=this.requireProfile(id); return this.createProfile(name ?? `${p.name.slice(0,55)} — копия`,p.settings); }
  exportProfile(id:string): ProfileFile { const p=this.requireProfile(id); return ProfileFileSchema.parse({version:1,name:p.name,settings:p.settings}); }
  importProfile(input:unknown): Profile { const p=ProfileFileSchema.parse(input); return this.createProfile(p.name,p.settings as ProfileSettings); }
  selectProfile(id:string): Settings {
    const profile=this.requireProfile(id);
    return this.db.transaction(()=>{
      this.db.prepare('UPDATE workspace_state SET value=? WHERE key=?').run(id,'active_profile');
      // A model path is local and must be bound explicitly for every profile.
      const model = this.db.prepare('SELECT value FROM workspace_state WHERE key=?').get(`model:${id}`) as {value:string}|undefined;
      return this.saveSettings({...profile.settings,live2dModelPath:model?.value ?? ''});
    })();
  }
  saveOperation(operation:Operation): void { this.db.prepare('INSERT INTO operations VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(operation.id,operation.profileId,operation.sessionId,operation.source,operation.createdAt,JSON.stringify(operation)); }
  recentOperations(limit=100): Operation[] { return (this.db.prepare('SELECT data FROM operations ORDER BY created_at DESC,rowid DESC LIMIT ?').all(limit) as {data:string}[]).map(r=>JSON.parse(r.data)); }
  getOperation(id:string):Operation|undefined {const row=this.db.prepare('SELECT data FROM operations WHERE id=?').get(id) as {data:string}|undefined;return row?JSON.parse(row.data):undefined;}
  pendingOperations():Operation[] {return (this.db.prepare("SELECT data FROM operations WHERE json_extract(data,'$.outcome')='pending'").all() as {data:string}[]).map(r=>JSON.parse(r.data));}
  profileOperations(profileId:string,limit=100,pinnedIds:(string|undefined)[]=[]):Operation[] {
    const recent=(this.db.prepare('SELECT data FROM operations WHERE profile_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(profileId,limit) as {data:string}[]).map(r=>JSON.parse(r.data) as Operation);
    const pinned=pinnedIds.flatMap(id=>{const op=id?this.getOperation(id):undefined;return op?.profileId===profileId?[op]:[];});
    const unique=new Map([...pinned,...recent].map(op=>[op.id,op]));
    return [...unique.values()].slice(0,limit).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
  }
  profileFeed(profileId:string,limit=100):FeedMessage[]{
    const legacy=Boolean((this.db.prepare('SELECT legacy_context FROM profiles WHERE id=?').get(profileId) as {legacy_context:number})?.legacy_context);
    const rows=this.db.prepare(`SELECT m.id FROM messages m LEFT JOIN message_context c ON c.message_id=m.id WHERE c.profile_id=? OR (? AND c.message_id IS NULL) ORDER BY m.timestamp DESC,m.rowid DESC LIMIT ?`).all(profileId,Number(legacy),limit) as {id:string}[];
    const ids=new Set(rows.map(r=>r.id));
    // Fetch only selected IDs; history size never bounds the visible current-profile window.
    if(!ids.size)return [];
    return this.feedByIds([...ids]);
  }
  private feedByIds(ids:string[]):FeedMessage[]{
    const rows=this.db.prepare(`SELECT m.*,c.profile_id,c.session_id,c.source,c.reply_to_id,c.operation_id FROM messages m LEFT JOIN message_context c ON c.message_id=m.id WHERE m.id IN (${ids.map(()=>'?').join(',')}) ORDER BY m.timestamp,m.rowid`).all(...ids) as any[];
    return rows.map(r=>({id:r.id,username:r.username,message:r.message,timestamp:r.timestamp,isBotResponse:Boolean(r.is_bot_response),profileId:r.profile_id??undefined,sessionId:r.session_id,source:r.source??'legacy',replyToId:r.reply_to_id??undefined,operationId:r.operation_id??undefined}));
  }
  tagMessage(id:string,meta:{profileId:string;sessionId:number|null;source:'twitch'|'test';replyToId?:string;operationId?:string}): void {
    this.db.prepare('INSERT OR REPLACE INTO message_context VALUES (?,?,?,?,?,?)').run(id,meta.profileId,meta.sessionId,meta.source,meta.replyToId??null,meta.operationId??null);
  }
  scopedContext(limit: number, profileId: string, source: 'twitch'|'test', sessionId: number|null, excludeIds: string[] = []): ChatRecord[] {
    // Unassigned legacy rows remain available to the original profile, outside live sessions only.
    const legacy = source === 'twitch' && sessionId === null &&
      Boolean((this.db.prepare('SELECT legacy_context FROM profiles WHERE id=?').get(profileId) as {legacy_context:number})?.legacy_context);
    const rows = this.db.prepare(`SELECT m.username,m.message,m.timestamp,m.is_bot_response AS isBotResponse
      FROM messages m ${legacy ? 'LEFT JOIN' : 'JOIN'} message_context c ON c.message_id=m.id
      WHERE m.id NOT IN (SELECT value FROM json_each(?)) AND ((c.profile_id=? AND c.source=? AND c.session_id IS ?)
        ${legacy ? 'OR c.message_id IS NULL' : ''})
      ORDER BY m.timestamp DESC,m.rowid DESC LIMIT ?`)
      .all(JSON.stringify(excludeIds), profileId, source, sessionId, limit) as ChatRecord[];
    return rows.map(r=>({...r,isBotResponse:Boolean(r.isBotResponse)})).reverse();
  }
  feed(limit=100,sessionId?:number,offset=0): FeedMessage[] {
    const rows=this.db.prepare(`SELECT m.id,m.username,m.message,m.timestamp,m.is_bot_response,c.profile_id,c.session_id,c.source,c.reply_to_id,c.operation_id FROM messages m LEFT JOIN message_context c ON c.message_id=m.id
      ${sessionId===undefined?'':'WHERE c.session_id=?'} ORDER BY m.timestamp DESC,m.rowid DESC LIMIT ? OFFSET ?`).all(...(sessionId===undefined?[]:[sessionId]),limit,offset) as any[];
    return rows.map(r=>({id:r.id,username:r.username,message:r.message,timestamp:r.timestamp,isBotResponse:Boolean(r.is_bot_response),profileId:r.profile_id??undefined,sessionId:r.session_id,source:r.source??'legacy',replyToId:r.reply_to_id??undefined,operationId:r.operation_id??undefined})).reverse();
  }
  sessions(offset=0,limit=20): PageResult<SessionSummary> {
    const rows=this.db.prepare(`SELECT s.*,p.name AS profile_name FROM sessions s LEFT JOIN profiles p ON p.id=s.profile_id ORDER BY s.id DESC LIMIT ? OFFSET ?`).all(limit,offset) as any[];
    return {items:rows.map(r=>this.sessionSummary(r)),total:(this.db.prepare('SELECT count(*) AS n FROM sessions').get() as {n:number}).n,offset,limit};
  }
  private sessionSummary(r:any):SessionSummary {
    // Aggregate in SQL instead of loading and parsing every operation row.
    // A reply suppressed after generation still consumes tokens.
    // Unknown usage for a real attempt makes the session total unknown.
    const stats = this.db.prepare(`SELECT count(*) AS opCount,
      CASE WHEN count(*) = count(tokens) THEN sum(tokens) END AS totalTokens
      FROM (SELECT CASE WHEN json_extract(data,'$.outcome')='skipped' AND json_extract(data,'$.llmMs') IS NULL THEN 0
                        ELSE json_extract(data,'$.usage.totalTokens') END AS tokens
            FROM operations WHERE session_id=?)`).get(r.id) as {opCount:number;totalTokens:number|null};
    return {id:r.id,profileId:r.profile_id??null,profileName:r.profile_name??null,startTime:r.start_time,endTime:r.end_time,messageCount:r.message_count,legacy:Boolean(r.legacy),operationCount:stats.opCount,totalTokens:stats.totalTokens};
  }
  sessionReport(id: number, profileId: string) {
    // Operations expire separately from messages. Never extrapolate from a page of the feed.
    return this.db.prepare(`SELECT
      count(*) FILTER (WHERE json_extract(data,'$.messageId') IS NOT NULL) AS received,
      count(*) FILTER (WHERE json_extract(data,'$.replyId') IS NOT NULL) AS replies,
      count(*) FILTER (WHERE json_extract(data,'$.outcome')='skipped') AS skipped,
      count(*) FILTER (WHERE json_extract(data,'$.trigger')='manual') AS manual,
      count(*) FILTER (WHERE json_extract(data,'$.outcome')='failed') AS failed,
      count(*) FILTER (WHERE json_extract(data,'$.outcome')='cancelled') AS interrupted
      FROM operations WHERE session_id=? AND profile_id=?`).get(id,profileId);
  }
  sessionMessage(id: string, session: number, profileId: string) {
    return this.db.prepare(`SELECT m.id, m.message, m.timestamp, m.username, v.twitch_id AS twitchId
      FROM messages m JOIN message_context c ON c.message_id=m.id JOIN viewers v ON v.id=m.viewer_id
      WHERE m.id=? AND c.session_id=? AND c.profile_id=? AND c.source='twitch' AND m.is_bot_response=0`)
      .get(id,session,profileId) as Omit<ChatMessage,'badges'> | undefined;
  }
  sessionDetail(id:number,offset=0,limit=200):SessionDetail {
    const row=this.db.prepare('SELECT s.*,p.name AS profile_name FROM sessions s LEFT JOIN profiles p ON p.id=s.profile_id WHERE s.id=?').get(id);
    if(!row) throw Object.assign(new Error('Сессия не найдена.'),{statusCode:404});
    const messages = this.feed(limit, id, offset);
    // A reply and its input can fall on different pages. Match either side
    // and include unsolicited replies, which have no input message.
    const messageIds = messages.map(message => message.id);
    const operationIds = messages.flatMap(message => message.operationId ? [message.operationId] : []);
    const rows = this.db.prepare(`SELECT data FROM operations WHERE session_id=? AND (
      id IN (SELECT value FROM json_each(?)) OR
      json_extract(data,'$.messageId') IN (SELECT value FROM json_each(?))
    ) ORDER BY created_at DESC, rowid DESC`).all(id, JSON.stringify(operationIds), JSON.stringify(messageIds)) as {data:string}[];
    return { session: this.sessionSummary(row), messages, operations: rows.map(r => JSON.parse(r.data)) };
  }
  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS viewers (
        id INTEGER PRIMARY KEY,
        twitch_id TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        viewer_id INTEGER,
        username TEXT NOT NULL,
        message TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        is_bot_response INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (viewer_id) REFERENCES viewers(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_viewer ON messages(viewer_id);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY,
        start_time TEXT NOT NULL,
        end_time TEXT,
        message_count INTEGER NOT NULL DEFAULT 0
      );
    `);
  }
  getSettings(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const saved: Record<string, unknown> = {};
    for (const r of rows) {
      if (secretKeys.includes(r.key as typeof secretKeys[number]) || r.key === 'vts_auth_token') continue;
      try { saved[r.key] = JSON.parse(r.value); }
      catch { this.db.prepare('DELETE FROM settings WHERE key=?').run(r.key); }
    }
    return { ...defaultSettings, ...saved } as Settings;
  }
  saveSettings(change: Partial<Settings>): Settings {
    if (secretKeys.some(key => Object.hasOwn(change, key))) throw new Error('Secrets cannot be saved as settings.');
    const insert = this.db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    return this.db.transaction(() => {
      for (const [key, value] of Object.entries(change)) insert.run(key, JSON.stringify(value));
      const active = this.activeProfileId();
      const saved = this.getSettings();
      const updated = this.db.prepare('UPDATE profiles SET settings=? WHERE id=?')
        .run(JSON.stringify(pickProfileSettings(saved)), active);
      if (!updated.changes) throw new Error('Активный профиль не найден.');
      if (Object.hasOwn(change, 'live2dModelPath')) {
        this.db.prepare('INSERT OR REPLACE INTO workspace_state VALUES (?,?)').run(`model:${active}`, change.live2dModelPath ?? '');
      }
      return saved;
    })();
  }
  async migrateSecrets(persist: (values: Partial<SecretValues>) => Promise<void>): Promise<void> {
    const legacy: Partial<SecretValues> = {};
    const legacyNames: Record<SecretKey, string> = {
      twitchOauthToken: 'twitchOauthToken', llmApiKey: 'llmApiKey',
      openaiTtsApiKey: 'openaiTtsApiKey', elevenlabsApiKey: 'elevenlabsApiKey',
      vtsAuthToken: 'vts_auth_token',
    };
    let found = false;
    const find = this.db.prepare('SELECT value FROM settings WHERE key=?');
    for (const key of secretKeys) {
      // Older builds kept the VTS plugin token in SQLite under a snake_case key.
      const row = find.get(legacyNames[key]) as { value: string } | undefined;
      if (!row) continue;
      found = true;
      const value: unknown = JSON.parse(row.value);
      if (typeof value !== 'string') throw new Error(`Invalid legacy secret: ${key}`);
      if (value && value !== '***') legacy[key] = value;
    }
    if (Object.keys(legacy).length) await persist(legacy);
    this.db.transaction(() => {
      const remove = this.db.prepare('DELETE FROM settings WHERE key=?');
      for (const key of secretKeys) {
        remove.run(legacyNames[key]);
        // Defensive cleanup for a field-name key written by early development builds.
        if (key === 'vtsAuthToken') remove.run('vtsAuthToken');
      }
    })();
    if (found) this.db.exec('VACUUM');
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }
  recordChat(message: ChatMessage,countInSession=true): boolean {
    if(this.db.prepare('SELECT id FROM messages WHERE id=?').get(message.id))return false;
    const now = message.timestamp;
    const tx = this.db.transaction(() => {
      let viewer = this.db.prepare('SELECT id FROM viewers WHERE twitch_id=?').get(message.twitchId) as { id: number } | undefined;
      if (!viewer) {
        const r = this.db
          .prepare('INSERT INTO viewers (twitch_id,username,first_seen,last_seen,message_count) VALUES (?,?,?,?,1)')
          .run(message.twitchId, message.username, now, now);
        viewer = { id: Number(r.lastInsertRowid) };
      } else {
        this.db.prepare('UPDATE viewers SET username=?,last_seen=?,message_count=message_count+1 WHERE id=?')
          .run(message.username, now, viewer.id);
      }
      this.db.prepare('INSERT OR IGNORE INTO messages (id,viewer_id,username,message,timestamp,is_bot_response) VALUES (?,?,?,?,?,0)')
        .run(message.id, viewer.id, message.username, message.message, now);
    });
    tx();
    if(countInSession)this.onChatRecorded();
    return true;
  }
  recordBotResponse(text: string,author='bot'): string {
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO messages (id,username,message,timestamp,is_bot_response) VALUES (?,?,?,?,1)')
      .run(id, author, text, new Date().toISOString());
    return id;
  }
  context(limit: number, opts: ContextOptions = {}): ChatRecord[] {
    if (limit <= 0) return [];
    const sql = opts.excludeBot
      ? 'SELECT username, message, timestamp, is_bot_response as isBotResponse FROM messages WHERE is_bot_response=0 ORDER BY timestamp DESC LIMIT ?'
      : 'SELECT username, message, timestamp, is_bot_response as isBotResponse FROM messages ORDER BY timestamp DESC LIMIT ?';
    const rows = this.db.prepare(sql).all(limit) as { username: string; message: string; timestamp: string; isBotResponse: number }[];
    return rows.map((r) => ({
      username: r.username,
      message: r.message,
      timestamp: r.timestamp,
      isBotResponse: Boolean(r.isBotResponse),
    })).reverse();
  }
  viewer(twitchId: string, profileId = this.activeProfileId()) {
    // The global viewer row owns the Twitch identity only. Derive familiarity
    // and display name from this character's retained chat, including legacy rows.
    return this.db.prepare(`SELECT m.username, count(*) OVER () AS message_count,
      min(m.timestamp) OVER () AS first_seen, max(m.timestamp) OVER () AS last_seen
      FROM viewers v JOIN messages m ON m.viewer_id=v.id
      LEFT JOIN message_context c ON c.message_id=m.id
      WHERE v.twitch_id=? AND m.is_bot_response=0 AND (
        (c.profile_id=? AND c.source='twitch') OR
        (c.message_id IS NULL AND (SELECT legacy_context FROM profiles WHERE id=?)=1)
      )
      ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1`).get(twitchId, profileId, profileId);
  }
  // Use only channel-bound sessions and tagged Twitch IDs. Names can change or collide.
  private viewerMessages(profileId: string, channel: string, messageId?: string) {
    return this.db.prepare(`SELECT m.id AS messageId, m.viewer_id AS id, m.username
      FROM messages m JOIN viewers v ON v.id=m.viewer_id
      JOIN message_context c ON c.message_id=m.id JOIN sessions s ON s.id=c.session_id
      WHERE c.profile_id=? AND s.profile_id=c.profile_id AND s.twitch_channel=?
        AND c.source='twitch' AND m.is_bot_response=0
        AND v.twitch_id GLOB '[1-9]*' AND v.twitch_id NOT GLOB '*[^0-9]*'
        ${messageId !== undefined ? 'AND m.id=?' : ''}
      ORDER BY m.rowid DESC LIMIT 100`).all(profileId, channel, ...(messageId !== undefined ? [messageId] : [])) as
      {messageId: string; id: number; username: string}[];
  }

  viewerEntries(profileId: string, channel: string): ViewerEntry[] {
    const saved = this.db.prepare(`SELECT viewer_id AS id, username, revision, note FROM viewer_notes
      WHERE profile_id=? AND channel=? ORDER BY username COLLATE NOCASE`).all(profileId, channel) as
      { id: number; username: string; revision: string; note: string }[];
    const entries = new Map<number, ViewerEntry>();
    for (const { id, ...note } of saved) entries.set(id, { ...note, messageId: null });
    for (const {id, username, messageId} of this.viewerMessages(profileId, channel)) {
      const previous = entries.get(id);
      if (!previous?.messageId) entries.set(id, {username, messageId, note: previous?.note ?? null, revision: previous?.revision ?? null});
    }
    return [...entries.values()];
  }

  changeViewerNote(profileId: string, channel: string, change:
    {messageId: string; note: string} | {revision: string; note: string | null}) {
    if ('revision' in change) {
      // Compare and swap, also for deletes. A stale editor cannot replace a newer note.
      const result = change.note === null
        ? this.db.prepare('DELETE FROM viewer_notes WHERE profile_id=? AND channel=? AND revision=?')
            .run(profileId, channel, change.revision)
        : this.db.prepare('UPDATE viewer_notes SET note=?, revision=? WHERE profile_id=? AND channel=? AND revision=?')
            .run(change.note, crypto.randomUUID(), profileId, channel, change.revision);
      return result.changes === 1;
    }
    const [viewer] = this.viewerMessages(profileId, channel, change.messageId);
    if (!viewer) return false;
    return this.db.prepare(`INSERT INTO viewer_notes (profile_id,channel,viewer_id,username,note,revision)
      VALUES (?,?,?,?,?,?) ON CONFLICT(profile_id,channel,viewer_id) DO NOTHING`)
      .run(profileId, channel, viewer.id, viewer.username, change.note, crypto.randomUUID()).changes === 1;
  }

  viewerNote(profileId: string, channel: string, twitchId: string): string | undefined {
    const row = this.db.prepare(`SELECT n.note FROM viewer_notes n JOIN viewers v ON n.viewer_id=v.id
      WHERE n.profile_id=? AND n.channel=? AND v.twitch_id=?`).get(profileId, twitchChannelKey(channel), twitchId) as {note:string} | undefined;
    return row?.note;
  }

  startSession(profileId?:string, channel = ''): number {
    const r = this.db.prepare('INSERT INTO sessions (start_time,profile_id,legacy,twitch_channel) VALUES (?,?,?,?)')
      .run(new Date().toISOString(),profileId??null,profileId?0:1,twitchChannelKey(channel) || null);
    return Number(r.lastInsertRowid);
  }
  endSession(id: number, messageCount: number): void {
    this.db.prepare('UPDATE sessions SET end_time=?, message_count=? WHERE id=?').run(new Date().toISOString(), messageCount, id);
  }
  currentSessionId: number | null = null;
  messageCountInSession = 0;
  onChatRecorded(): void {
    if (this.currentSessionId !== null) this.messageCountInSession++;
  }
  raw(): Database.Database { return this.db; }
}
