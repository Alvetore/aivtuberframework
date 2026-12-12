import { useEffect, useRef, useState } from 'react';
import type { RuntimeCommand, Snapshot } from '../../shared/product';
import { useWorkspaceCopy } from '../pages/workspace-copy';

type Action = 'pause'|'interrupt'|'mute';
type Registration = { enabled: boolean; bindings: Record<Action,string>; conflict?: string };
declare global {
  interface Window {
    studioShortcuts?: {
      enable(active: boolean): Promise<Registration>;
      listen(callback: (action: Action) => void): () => void;
    };
  }
}
export function hotkeyCommand(action: Action, runtime: Snapshot['runtime']): RuntimeCommand | undefined {
  if (action === 'pause') return runtime.state === 'running' ? 'pause' : runtime.state === 'paused' ? 'resume' : undefined;
  if (action === 'mute') return runtime.muted ? 'unmute' : 'mute';
  if (action === 'interrupt') return 'interrupt';
}

export function Hotkeys({ runtime, run, ready }: {
  runtime: Snapshot['runtime']; run: (command: RuntimeCommand) => void; ready: boolean;
}) {
  const c = useWorkspaceCopy();
  const [config, setConfig] = useState<Registration>();
  const [error,setError] = useState('');
  const [changing,setChanging] = useState(false);
  const target = useRef({runtime,run,ready});
  target.current = {runtime,run,ready};
  const bridge = typeof window !== 'undefined' ? window.studioShortcuts : undefined;
  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    void bridge.enable(false).then(data => { if (mounted) setConfig(data); }).catch(e=>setError(String(e)));
    const off = bridge.listen(action => {
      const current = target.current;
      const command = hotkeyCommand(action,current.runtime);
      if (command && current.ready) current.run(command);
    });
    return () => { mounted=false; off(); void bridge.enable(false).catch(()=>{}); };
  },[bridge]);
  if (!bridge) return null;
  const toggle = async () => {
    setChanging(true); setError('');
    try { setConfig(await bridge.enable(!config?.enabled)); }
    catch (e) { setError(String(e)); }
    finally { setChanging(false); }
  };
  return <section className="workspace-panel hotkeys">
    <div className="panel-heading">
      <h3>{c('Глобальные горячие клавиши','Global shortcuts')}</h3>
      <button className="secondary" type="button" disabled={changing || !config} onClick={()=>void toggle()} aria-pressed={config?.enabled}>
        {config?.enabled ? c('Отключить','Disable') : c('Включить до выхода','Enable until exit')}
      </button>
    </div>
    {config && <div className="key-list">
      <span><kbd>{config.bindings.pause}</kbd>{c('Пауза / продолжить','Pause / resume')}</span>
      <span><kbd>{config.bindings.interrupt}</kbd>{c('Прервать реплику','Interrupt')}</span>
      <span><kbd>{config.bindings.mute}</kbd>{c('Выкл. / вкл. звук','Mute / unmute')}</span>
    </div>}
    {config?.conflict && <p role="alert" className="inline-error">{c('Комбинация занята. Все клавиши отключены.','Shortcut unavailable. All shortcuts are off.')} {config.conflict}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
