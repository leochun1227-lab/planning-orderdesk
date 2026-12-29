import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw, Save } from 'lucide-react';
import { validEdits, type Edit } from '../../lib/production-adopted.mjs';

export type SharedDraft = {
  cn: number[];
  ready: boolean;
  basis: 'expected' | 'upper';
  mode: 'original' | 'balanced' | 'target';
  edits: Edit[];
};
type Revision = { version:number; savedAt:string|null; draft:SharedDraft|null };
type Status = 'loading' | 'ready' | 'saving' | 'restoring' | 'conflict' | 'offline' | 'invalid';
type Options = {
  zh:boolean;
  value:SharedDraft|null;
  initial:SharedDraft;
  localVersion:number;
  blocked:boolean;
  importing:boolean;
  load:(draft:SharedDraft)=>void;
};

const endpoint = '/api/production-planning/shared';
function validRevision(record:Revision, count:number) {
  if (!Number.isSafeInteger(record?.version) || record.version<0) return false;
  const {draft,savedAt} = record;
  if (record.version===0) return draft===null && savedAt===null;
  return savedAt && Number.isFinite(Date.parse(savedAt)) && draft &&
    Array.isArray(draft.cn) && draft.cn.length===count &&
    draft.cn.every(n=>Number.isInteger(n) && n>=0 && n<=5000) &&
    ['original','balanced','target'].includes(draft.mode) && ['upper','expected'].includes(draft.basis) &&
    typeof draft.ready==='boolean' && validEdits(draft.edits,count);
}

export function useSharedPlan({ zh,value,initial,localVersion,blocked,importing,load }:Options) {
  const [remote,setRemote] = useState<Revision|null>(null);
  const [status,setStatus] = useState<Status>('loading');
  const version = remote?.version ?? localVersion;
  const identity = JSON.stringify(value);
  const dirty = blocked || identity!==JSON.stringify(remote?.draft ?? initial);
  const live = useRef({dirty,identity,importing});
  live.current = {dirty,identity,importing};
  const active = useRef<AbortController|null>(null);

  // An in-flight background check must never discard edits made since it began.
  async function request(action:'boot'|'check'|'restore'|'save') {
    const writing = action==='save';
    if (writing && (!value || blocked || importing || !remote)) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const timer = window.setTimeout(()=>controller.abort(),15000);
    if (writing) setStatus('saving');
    if (action==='restore') setStatus('restoring');
    try {
      const response = await fetch(endpoint,{
        signal:controller.signal,cache:'no-store',
        ...(writing ? {method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({version,draft:value})} : {}),
      });
      if (active.current!==controller) return;
      if (response.status===409) return setStatus('conflict');
      if (response.status===400) return setStatus('invalid');
      if (!response.ok) throw new Error();
      const record:Revision = await response.json();
      if (active.current!==controller) return;
      if (!validRevision(record,initial.cn.length) || (writing && record.version!==version+1)) throw new Error();
      if (!writing && (record.version!==version || action==='restore')) {
        const current = live.current;
        const different = JSON.stringify(record.draft ?? initial)!==current.identity;
        if (action!=='boot' && (current.identity!==identity ||
          (action!=='restore' && (current.importing || (current.dirty && different))))) {
          setStatus('conflict');
          return;
        }
        load(record.draft ?? initial);
      }
      setRemote(record);
      setStatus('ready');
      if (writing || (action!=='boot' && record.version!==version)) {
        window.dispatchEvent(new Event('orderdesk-shared-production'));
      }
    } catch {
      if (active.current===controller) setStatus('offline');
    } finally {
      window.clearTimeout(timer);
      if (active.current===controller) active.current=null;
    }
  }

  const check = useEffectEvent((first:boolean)=>{
    if (first) void request('boot');
    else if (!active.current && status!=='conflict') void request('check');
  });
  useEffect(()=>{
    check(true);
    const focus = ()=>check(false);
    window.addEventListener('focus',focus);
    return ()=>{
      window.removeEventListener('focus',focus);
      active.current?.abort();
      active.current=null;
    };
  },[]);

  const pending = status==='saving' || status==='restoring' || status==='loading';
  const conflict = status==='conflict';
  const offline = status==='offline';
  const canSave = !pending && !offline && !conflict && !blocked && !importing && !!value &&
    !!remote && (!version || dirty);
  const stamp = remote?.savedAt && new Date(remote.savedAt).toLocaleString(zh?'zh-CN':'en-AU',{
    timeZone:'Australia/Melbourne',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,
  });
  const state = status==='saving' ? (zh?'正在保存…':'Saving…') :
    status==='restoring' ? (zh?'正在加载…':'Loading…') :
    dirty ? (zh?'修改未保存':'Unsaved changes') :
    offline ? (zh?'离线试算':'Local draft') :
    version ? (zh?'已保存':'Saved') : (zh?'尚未共享':'Not shared yet');
  const warning = conflict ? (zh?'其他人已保存新版本。你的修改仍在本页，加载最新版会替换当前草稿。':
    'Someone saved a newer plan. Your edits are still here. Loading the latest version replaces this draft.') :
    offline ? (zh?'暂时无法确认共享版本。你可以继续试算，重试成功后再保存。':
      'Could not verify the shared plan. You can keep editing locally. Retry before saving.') :
    status==='invalid' ? (zh?'未保存，请检查每月发运量和澳洲产量。':'Not saved. Check monthly dispatches and AU output.') : '';
  const toolbar = <section className="v9-shared" aria-label={zh?'共享生产计划':'Shared production plan'}>
    <div className="v9-shared-row">
      <button className="v9-btn v9-share-save" disabled={!canSave} onClick={()=>void request('save')} type="button">
        <Save size={15}/>{zh?'保存共享计划':'Save shared plan'}
      </button>
      <div className="v9-share-copy" role="status">
        <div><strong className={dirty?'v9-unsaved':''}>{state}</strong>
          {stamp&&<small>{zh?'上次保存 ':'Last saved '}{stamp}{zh?'（墨尔本）':' Melbourne'}</small>}
        </div>
        <small>{zh?'同时保存国内发运和澳洲产量，更新产线预计下线日期。所有访客都能查看和修改。':
          'Save CN and AU volumes and update forecast finish dates. All visitors can view and edit this plan.'}</small>
      </div>
      {offline ? <button type="button" className="v9-btn" onClick={()=>void request('check')}>
        <RefreshCw size={14}/>{zh?'重试':'Retry'}</button> :
        (conflict || (dirty && version>0)) && <button type="button" className="v9-btn" disabled={pending || importing}
          onClick={()=>void request('restore')}><RefreshCw size={14}/>
          {conflict ? (zh?'加载最新版':'Load latest') : (zh?'放弃修改':'Discard edits')}</button>}
      <a href="#monthly-schedule">{zh?'当月与下月排程':'Monthly schedule'}<ArrowUpRight size={15}/></a>
    </div>
    {warning && <p role="alert" className="v9-alert">{warning}</p>}
  </section>;
  return { toolbar, version, loading:status==='loading' };
}
