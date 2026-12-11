import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AppDatabase } from '../database.js';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChatMessage } from '../../shared/types.js';
import type { Operation } from '../../shared/product.js';

describe('AppDatabase', () => {
  let db: AppDatabase;
  const testDbPath = join(tmpdir(), `vtuber_test_${Date.now()}_${Math.random().toString(36).substring(7)}.sqlite`);

  beforeEach(() => {
    db = new AppDatabase(testDbPath);
  });

  afterEach(() => {
    try {
      db.raw().close();
      if (existsSync(testDbPath)) {
        unlinkSync(testDbPath);
      }
    } catch {
      // ignore cleanup errors
    }
  });

  it('initializes the SQLite schema', () => {
    expect(db.raw()).toBeDefined();
    expect(db.raw().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('messages','sessions','settings','viewers')").all()).toHaveLength(4);
  });

  it('manages sessions and session message counts', () => {
    const sessionId = db.startSession();
    expect(sessionId).toBeGreaterThan(0);
    db.currentSessionId = sessionId;

    const chatMsg: ChatMessage = {
      id: 'msg-1',
      twitchId: 'user-1',
      username: 'Alice',
      message: 'Привет!',
      timestamp: new Date().toISOString(),
      badges: [],
    };

    db.recordChat(chatMsg);
    expect(db.messageCountInSession).toBe(1);

    db.endSession(sessionId, db.messageCountInSession);
  });

  it('tracks viewers and message counts accurately', () => {
    const chatMsg1: ChatMessage = {
      id: 'msg-1',
      twitchId: 'viewer_100',
      username: 'Alice',
      message: 'Привет!',
      timestamp: '2026-01-01T12:00:00.000Z',
      badges: [],
    };

    db.recordChat(chatMsg1);

    const viewer = db.viewer('viewer_100') as any;
    expect(viewer).toBeDefined();
    expect(viewer.username).toBe('Alice');
    expect(viewer.message_count).toBe(1);

    // Second message from same viewer
    const chatMsg2: ChatMessage = {
      id: 'msg-2',
      twitchId: 'viewer_100',
      username: 'AliceInWonderland',
      message: 'Второе сообщение',
      timestamp: '2026-01-01T12:05:00.000Z',
      badges: [],
    };
    db.recordChat(chatMsg2);

    const updated = db.viewer('viewer_100') as any;
    expect(updated.username).toBe('AliceInWonderland');
    expect(updated.message_count).toBe(2);
  });

  it('records chat history and bot responses, supporting excludeBot option', () => {
    const userMsg: ChatMessage = {
      id: 'msg-user-1',
      twitchId: 'user_bob',
      username: 'Bob',
      message: 'Какая сегодня погода?',
      timestamp: '2026-01-01T12:00:00.000Z',
      badges: [],
    };
    db.recordChat(userMsg);

    const botMsgId = db.recordBotResponse('Сегодня отличная солнечная погода!');
    expect(botMsgId).toBeDefined();

    // Context including bot responses
    const allContext = db.context(10, { excludeBot: false });
    expect(allContext.length).toBe(2);
    expect(allContext[0].username).toBe('Bob');
    expect(allContext[0].isBotResponse).toBe(false);
    expect(allContext[1].username).toBe('bot');
    expect(allContext[1].isBotResponse).toBe(true);
    expect(allContext[1].message).toBe('Сегодня отличная солнечная погода!');

    // Context excluding bot responses
    const userOnlyContext = db.context(10, { excludeBot: true });
    expect(userOnlyContext.length).toBe(1);
    expect(userOnlyContext[0].username).toBe('Bob');
  });

  it('aggregates session operation stats', () => {
    const sessionId = db.startSession();
    const op = (id: string, usage?: Operation['usage']): Operation => ({
      id, author: 'Alice', prompt: 'вопрос', profileId: db.activeProfileId(), sessionId,
      source: 'twitch', stage: 'finished', outcome: 'completed', createdAt: new Date().toISOString(), usage,
    });
    db.saveOperation(op('op-1', { promptTokens: 10, completionTokens: 5, totalTokens: 15 }));
    db.saveOperation(op('op-2', { promptTokens: 10, completionTokens: 5, totalTokens: 15 }));

    const summary = () => db.sessions().items.find(s => s.id === sessionId)!;
    expect(summary().operationCount).toBe(2);
    expect(summary().totalTokens).toBe(30);

    db.saveOperation({ ...op('skip'), outcome: 'skipped', reason: 'cooldown' });
    expect(summary()).toMatchObject({operationCount: 3, totalTokens: 30});
    // Unknown usage for an actual request invalidates the whole sum.
    db.saveOperation(op('op-3', { promptTokens: 1, completionTokens: 1, totalTokens: null }));
    expect(summary().operationCount).toBe(4);
    expect(summary().totalTokens).toBeNull();

    const emptySession = db.startSession();
    const empty = db.sessions().items.find(s => s.id === emptySession)!;
    expect(empty.operationCount).toBe(0);
    expect(empty.totalTokens).toBeNull();
    db.saveOperation({ ...op('only-skip'), sessionId: emptySession, outcome: 'skipped' });
    expect(db.sessionDetail(emptySession).session.totalTokens).toBe(0);
  });

  it('links operations by message on both sides of page breaks and for idle replies', () => {
    const profileId = db.activeProfileId();
    const sessionId = db.startSession(profileId);
    const meta = { profileId, sessionId, source: 'twitch' as const };
    const op = { ...meta, author: 'A', prompt: 'hello', createdAt: new Date().toISOString(), stage: 'finished' as const };
    db.recordChat({ id: 'input', username: 'A', twitchId: 'v', timestamp: op.createdAt, message: 'hello', badges: [] });
    db.tagMessage('input', meta);
    const replyId = db.recordBotResponse('reply');
    db.tagMessage(replyId, { ...meta, replyToId: 'input', operationId: 'answer' });
    db.saveOperation({ ...op, id: 'answer', messageId: 'input', replyId, outcome: 'completed' });
    const idleId = db.recordBotResponse('unsolicited');
    db.tagMessage(idleId, { ...meta, operationId: 'idle' });
    db.saveOperation({ ...op, id: 'idle', trigger: 'idle', replyId: idleId, outcome: 'completed' });
    expect(db.sessionDetail(sessionId, 0, 1).operations.map(o => o.id)).toEqual(['idle']);
    for (const offset of [1, 2]) expect(db.sessionDetail(sessionId, offset, 1).operations.map(o => o.id)).toEqual(['answer']);
    expect(db.sessionDetail(sessionId, 0, 3).operations).toHaveLength(2);
    expect(db.sessionDetail(sessionId, 3, 1).operations).toEqual([]);
  });

  it('rolls back global settings and profile fields when writing the model binding fails', () => {
    const before = db.getSettings();
    const profiles = db.listProfiles();
    db.raw().exec(`CREATE TRIGGER broken_binding BEFORE INSERT ON workspace_state
      WHEN NEW.key LIKE 'model:%' BEGIN SELECT raise(ABORT, 'fixture failure'); END`);
    expect(() => db.saveSettings({ characterName: 'Failed', llmModel: 'changed', live2dModelPath: 'failed.model3.json' })).toThrow('fixture failure');
    expect(db.getSettings()).toEqual(before);
    expect(db.listProfiles()).toEqual(profiles);
  });

  it('marks a missing session as not found', () => {
    let error: unknown;
    try { db.sessionDetail(9999); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ statusCode: 404 });
  });

  it('saves and loads settings properly', () => {
    db.saveSettings({
      characterName: 'МояВтуберша',
      characterLanguage: 'en',
    });

    const settings = db.getSettings();
    expect(settings.characterName).toBe('МояВтуберша');
    expect(settings.characterLanguage).toBe('en');
  });
});
