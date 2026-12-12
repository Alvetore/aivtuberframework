import { useEffect, useRef, useState } from 'react';
import { viewerNoteLimit, type ViewerEntry } from '../../shared/product';
import { api, ApiError } from '../hooks/api';
import { useWorkspaceCopy } from './workspace-copy';

export function ViewerMemory({profileId, channel, disabled}: {profileId: string; channel: string; disabled: boolean}) {
  const c = useWorkspaceCopy();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="text-button" data-action="viewers" disabled={disabled}
      onClick={() => setOpen(true)}>{c('Память зрителей', 'Viewer memory')}</button>
    {open && <ViewerDialog profileId={profileId} channel={channel} close={() => setOpen(false)}/>}
  </>;
}

function ViewerDialog({profileId, channel, close}: {profileId: string; channel: string; close: () => void}) {
  const c = useWorkspaceCopy();
  const dialog = useRef<HTMLDialogElement>(null);
  const [entries, setEntries] = useState<ViewerEntry[]>();
  const [viewer, setViewer] = useState<ViewerEntry>();
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<'deleted'|'saved'>();
  useEffect(() => {
    dialog.current?.showModal();
    if (!channel) return;
    let active = true;
    const query = new URLSearchParams({profileId, channel});
    api<ViewerEntry[]>('/api/live/viewers?' + query, {timeoutMs: 5000})
      .then(rows => { if (active) setEntries(rows); })
      .catch(() => { if (active) setError(true); });
    return () => {active = false;};
  }, [profileId, channel]);

  function edit(entry?: ViewerEntry) {
    setViewer(entry);
    setDraft(entry?.note ?? '');
    setError(false);
    setNotice(undefined);
    setConflict(false);
    setConfirm(false);
  }

  async function save(note: string | null) {
    if (!viewer || saving || conflict) return;
    const target = viewer.revision ? {revision: viewer.revision} : {messageId: viewer.messageId};
    setSaving(true);
    setError(false);
    try {
      const rows = await api<ViewerEntry[]>('/api/live/viewers', {
        method: 'PUT', timeoutMs: 5000, body: JSON.stringify({profileId, channel, ...target, note}),
      });
      setEntries(rows);
      edit();
      setNotice(note === null ? 'deleted' : 'saved');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      else setError(true);
    } finally { setSaving(false); }
  }

  const filtered = entries?.filter(row => row.username.toLowerCase().includes(search.trim().toLowerCase()));
  return <dialog className="workspace-panel viewer-dialog" ref={dialog} aria-labelledby="viewer-title"
    onCancel={event => {event.preventDefault(); if (!saving) close();}}>
    <div className="panel-heading">
      <h3 id="viewer-title">{c('Память зрителей', 'Viewer memory')}{channel && ' · #' + channel}</h3>
      <button type="button" className="text-button" onClick={close} disabled={saving}>{c('Закрыть','Close')}</button>
    </div>
    {!channel ? <p>{c('Сначала укажите канал Twitch в подключениях.', 'Set a Twitch channel in Connections first.')}</p> :
    viewer ? <form onSubmit={event => {event.preventDefault(); if (!confirm && draft.trim()) void save(draft.trim());}}>
      <label>{viewer.username} · {c('Обращение и предпочтения', 'Name and preferences')}
        <textarea autoFocus rows={3} value={draft} maxLength={viewerNoteLimit} disabled={saving || confirm}
          placeholder={c('Например, любит головоломки и просит без спойлеров', 'For example, likes puzzles and prefers no spoilers')}
          onChange={event => setDraft(event.target.value)}/>
      </label>
      <div className="subtle-label">{draft.length} / {viewerNoteLimit}</div>
      <p className="hint">{c(
        'При ответе этому зрителю заметку получит выбранная модель. Содержание может прозвучать в эфире. Не добавляйте личные данные.',
        'The selected model receives this note when replying to this viewer. It may be spoken on stream. Leave out personal data.')}</p>
      {confirm && <p role="alert">{c('Удалить заметку? Прежние ответы останутся в истории.', 'Delete this note? Previous replies stay in history.')}</p>}
      <div className="desk-tools">
        {confirm ? <>
          <button type="button" className="danger" disabled={saving || conflict} onClick={() => void save(null)}>{c('Удалить заметку','Delete note')}</button>
          <button type="button" className="secondary" disabled={saving} onClick={() => setConfirm(false)}>{c('Отмена','Cancel')}</button>
        </> : <>
          <button type="submit" disabled={saving || conflict || !draft.trim() || draft.trim() === viewer.note}>{c('Сохранить','Save')}</button>
          <button type="button" className="secondary" disabled={saving} onClick={() => edit()}>{c('К списку', 'Back to list')}</button>
          {viewer.revision && <button type="button" className="text-button" disabled={saving || conflict}
            onClick={() => setConfirm(true)}>{c('Удалить','Delete')}</button>}
        </>}
      </div>
    </form> : <>
      <p className="hint">{c(
        'Здесь видны сохранённые заметки этого профиля и авторы последних 100 сообщений канала. Выберите имя, чтобы вручную добавить предпочтения.',
        'Saved notes for this profile and authors of the last 100 channel messages. Pick a name to add preferences manually.')}</p>
      {notice && <p className="healthy" role="status">{notice === 'saved' ? c('Заметка сохранена','Note saved') : c('Заметка удалена','Note deleted')}</p>}
      {!entries && !error && <p role="status">{c('Загрузка…','Loading…')}</p>}
      {entries && entries.length > 0 && <input type="search" value={search} onChange={event => setSearch(event.target.value)}
        placeholder={c('Поиск по имени','Search by name')} aria-label={c('Поиск по имени','Search by name')}/>}
      {filtered?.length === 0 && <p className="workspace-empty">{entries?.length
        ? c('Никого не нашли','No matches')
        : c('Здесь появятся зрители, которые напишут в чат во время эфира.', 'Viewers will appear here when they chat during a live session.')}</p>}
      <div className="viewer-list">{filtered?.map(entry =>
        <button type="button" className="secondary" key={entry.revision ?? entry.messageId} onClick={() => edit(entry)}>
          <strong>{entry.username}</strong><span>{entry.note ?? c('Добавить заметку', 'Add note')}</span>
        </button>)}</div>
    </>}
    {error && <p className="inline-error" role="alert">{c('Не удалось обновить список. Откройте его заново.', 'Could not refresh the list. Reopen it and try again.')}</p>}
    {conflict && <p className="inline-error" role="alert">{c('Данные изменились. Скопируйте правки и откройте список заново.', 'Data changed. Copy your edits and reopen the list.')}</p>}
  </dialog>;
}
