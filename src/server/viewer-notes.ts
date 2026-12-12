import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { twitchChannelKey, viewerNoteLimit } from '../shared/product.js';
import type { AppDatabase } from './database.js';

const scope = z.object({
  profileId: z.string().uuid(),
  channel: z.string().transform(twitchChannelKey).pipe(z.string().regex(/^[a-z0-9_]{1,25}$/)),
}).strict();
const note = z.string().trim().min(1).max(viewerNoteLimit);
const change = z.union([
  scope.extend({ messageId: z.string().min(1).max(128), note }),
  scope.extend({ revision: z.string().uuid(), note: note.nullable() }),
]);

// Only an explicit desk request reads notes. They never enter a workspace snapshot.
export function registerViewerNotes(app: FastifyInstance, db: AppDatabase) {
  function current({profileId, channel}: z.infer<typeof scope>) {
    return profileId === db.activeProfileId() && channel === twitchChannelKey(db.getSettings().twitchChannel);
  }
  app.get('/api/live/viewers', async (request, reply) => {
    const parsed = scope.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({error: 'Проверьте канал и профиль.'});
    if (!current(parsed.data)) return reply.code(409).send({error: 'Канал или профиль изменился.'});
    return db.viewerEntries(parsed.data.profileId, parsed.data.channel);
  });
  app.put('/api/live/viewers', async (request, reply) => {
    const parsed = change.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error: 'Проверьте данные заметки.'});
    const data = parsed.data;
    if (!current(data) || !db.changeViewerNote(data.profileId, data.channel, data)) {
      return reply.code(409).send({error: 'Данные изменились. Откройте список заново.'});
    }
    return db.viewerEntries(data.profileId, data.channel);
  });
}
