import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../database';
import { registerViewerNotes } from '../viewer-notes';
import type { ViewerEntry } from '../../shared/product';

describe('viewer memory', () => {
  let db: AppDatabase;
  let app: ReturnType<typeof Fastify>;
  let profileId: string;
  let sessionId: number;
  const channel = 'channel_a';
  const url = '/api/live/viewers';
  function message(id: string, twitchId = '123', username = 'Alice', source: 'test'|'twitch' = 'twitch') {
    db.recordChat({id, twitchId, username, message: 'Hi', badges: [], timestamp: '2026-01-01T00:00:00Z'});
    db.tagMessage(id, {profileId, sessionId, source});
  }
  const get = () => app.inject({method:'GET', url, query:{profileId,channel}});
  const put = (change: object) => app.inject({method:'PUT', url, payload:{profileId, channel, ...change}});

  beforeEach(() => {
    db = new AppDatabase(':memory:');
    db.saveSettings({twitchChannel: '#Channel_A'});
    profileId = db.activeProfileId();
    sessionId = db.startSession(profileId, '#Channel_A');
    app = Fastify();
    registerViewerNotes(app, db);
    message('first');
  });
  afterEach(async () => {await app.close(); db.raw().close();});

  it('uses the most recent display name but stores preferences against stable identity', async () => {
    message('renamed', '123', 'New name');
    message('lookalike', '234', 'Alice');
    expect((await get()).json()).toEqual([
      {username:'Alice', messageId:'lookalike', note:null, revision:null},
      {username:'New name', messageId:'renamed', note:null, revision:null},
    ]);
    const result = await put({messageId:'renamed', note:'  puzzle games  '});
    expect(result.statusCode).toBe(200);
    expect(db.viewerNote(profileId, '#CHANNEL_A', '123')).toBe('puzzle games');
    expect(db.viewerNote(profileId, channel, '234')).toBeUndefined();
    expect(db.viewerNote(profileId, 'channel_b', '123')).toBeUndefined();
    expect(JSON.stringify([db.exportProfile(profileId), db.profileFeed(profileId), db.listProfiles()])).not.toContain('puzzle games');
    expect(result.json()[0]).not.toHaveProperty('twitchId');
  });

  it('edits and deletes after chat pruning without stale overwrites or resurrecting deleted notes', async () => {
    const saved: ViewerEntry = (await put({messageId:'first', note:'old'})).json()[0];
    expect((await put({messageId:'first', note:'duplicate'})).statusCode).toBe(409);
    db.pruneRetention(Date.parse('2026-04-01'), {messageDays:1});
    expect((await get()).json()[0]).toMatchObject({messageId:null, note:'old'});
    const edited: ViewerEntry = (await put({revision:saved.revision, note:'new'})).json()[0];
    expect(edited.revision).not.toBe(saved.revision);
    expect((await put({revision:saved.revision, note:null})).statusCode).toBe(409);
    expect(db.viewerNote(profileId, channel, '123')).toBe('new');
    expect((await put({revision:edited.revision, note:null})).json()).toEqual([]);
    expect((await put({revision:edited.revision, note:'stale'})).statusCode).toBe(409);
    expect(db.viewerNote(profileId, channel, '123')).toBeUndefined();
  });

  it('rejects stale channels, foreign sessions, tests, fallback logins and arbitrary identity', async () => {
    message('rehearsal','123','Test','test');
    message('fallback','login:123');
    sessionId = db.startSession(profileId, 'channel_b');
    message('foreign');
    sessionId = db.startSession(profileId);
    message('old');
    expect((await get()).json()).toHaveLength(1);
    for (const messageId of ['rehearsal','fallback','foreign','missing','old']) {
      expect((await put({messageId, note:'no'})).statusCode).toBe(409);
    }
    for (const change of [{twitchId:'123'}, {messageId:'first',username:'Fake'}, {messageId:'first', note:' '.repeat(2)},
        {messageId:'first', note:'x'.repeat(201)}, {messageId:'first', revision:crypto.randomUUID()}]) {
      expect((await put({note:'no', ...change})).statusCode).toBe(400);
    }
    db.saveSettings({twitchChannel:'channel_b'});
    expect((await get()).statusCode).toBe(409);
    expect((await put({messageId:'first',note:'x'})).statusCode).toBe(409);
    expect((await put({channel:'channel_b',messageId:'first',note:'x'})).statusCode).toBe(409);
  });

  it('does not transfer notes on profile switch, duplication or import', async () => {
    const [{revision}] = (await put({messageId:'first',note:'original'})).json();
    const previous = profileId;
    for (const p of [db.duplicateProfile(previous), db.importProfile(db.exportProfile(previous))]) {
      db.selectProfile(p.id);
      expect((await get()).statusCode).toBe(409);
      expect((await put({revision,note:null})).statusCode).toBe(409);
      expect((await put({profileId:p.id,revision,note:'stale'})).statusCode).toBe(409);
      expect((await put({profileId:p.id,messageId:'first',note:'stale'})).statusCode).toBe(409);
      expect(db.viewerEntries(p.id, channel)).toEqual([]);
    }
    expect(db.viewerNote(previous, channel, '123')).toBe('original');
  });
});
