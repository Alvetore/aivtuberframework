import { useEffect, useState } from 'react';
import type { SessionReport, Snapshot } from '../../shared/product';
import { api } from '../hooks/api';
import { demoReport } from './demo';
import { useWorkspaceCopy } from './workspace-copy';

export function LiveReport({snapshot, demo, history}:{snapshot:Snapshot;demo:boolean;history:()=>void}){
  const c=useWorkspaceCopy();
  const id=snapshot.runtime.sessionId??snapshot.runtime.lastSessionId;
  const [report,setReport]=useState<SessionReport>();
  const [error,setError]=useState('');
  useEffect(()=>{
    if (demo || !id) return;
    let active=true;
    async function read(){
      try {
        const res=await api<{id:number|null;stats?:SessionReport}>('/api/live/report');
        if(active && id===res.id){setReport(res.stats);setError('');}
      }catch(e){if(active)setError((e as Error).message);}
    }
    void read();
    const timer=snapshot.runtime.sessionId?setInterval(read,5000):undefined;
    return ()=>{active=false;clearInterval(timer);};
  },[id,snapshot.runtime.sessionId,demo]);
  const data=demo?demoReport(snapshot):report;
  const items:[keyof SessionReport,string][]=[
    ['received',c('Сообщений зрителей','Viewer messages')],['replies',c('Текстовых ответов','Text responses')],
    ['manual',c('Выбрано вручную','Manually handled')],['skipped',c('Пропущено','Skipped')],
    ['failed',c('Ошибок','Failures')],['interrupted',c('Отменено','Cancelled')],
  ];
  return <article className="workspace-panel">
    <div className="panel-heading"><h3>{demo?c('Демонстрация','Demo'):id?c('Эфир №','Session #')+id:c('Итоги эфира','Session summary')}</h3>
      {!demo && <button className="secondary" type="button" onClick={history}>{c('Открыть историю','Open history')}</button>}
    </div>
    {error && <p role="alert" className="inline-error">{error}</p>}
    {data?<dl className="metrics-grid live-metrics">{items.map(([field,label])=><div key={field}><dt>{label}</dt><dd>{data[field]}</dd></div>)}</dl>
    :<p className="hint">{id?c('Загружаем данные…','Loading…'):c('После запуска ведущей здесь появятся итоги сессии. Прошлые эфиры есть в истории.','Start the host for live metrics. Past sessions are in History.')}</p>}
  </article>;
}
