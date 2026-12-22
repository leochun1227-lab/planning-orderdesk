// Reallocation (转配核对): Dealer Portal reallocation requests checked against the order data.
// One screen: four tabs (待确认 / 等待确认 / History / 每日变更), a manual-add bar, and one table that scrolls inside
// its own panel. 待确认 = SAP does not show the new dealer; 等待确认 = SAP does, the Portal schedule (API) not yet;
// when SAP and the API agree the server applies it (order + Orderlist row) and it moves to History with dispatched ones.
// A request deleted on the Portal's Reallocation page (Delete button / Dispatched Status Issue) is listed in History as
// Portal 手动删除 / Portal 自动删除; when Orderdesk had already moved the order for it, a notice offers the undo.
// Data: /api/reallocations, /api/commerce-import (read) and POST /api/reallocations/* (Orderdesk state only).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { readApiResponse } from '../../lib/api-response.mjs';
import { RefreshCw, AlertTriangle, Check, Plus, Undo2, Trash2, Search, ArrowRight, X } from 'lucide-react';
import './reallocation.css';

type Flag = { code: string; level: 'danger' | 'warn' | 'info'; zh: string; en: string };
type Bucket = 'checking' | 'awaiting' | 'confirmed' | 'done' | 'deleted';
type Row = { doneAt?: string;
  chassis: string; requestId: string; source: 'portal' | 'manual'; from: string; to: string; at: string; note?: string; by?: string;
  model: string; customer: string; orderdeskDealer?: string; slotRow?: number | null; forecastDate?: string; productionStatus: string;
  crmDealer?: string; crmMatches?: boolean | null; bucket: Bucket; flags: Flag[]; inOrderdesk?: boolean;
  sapDealer?: string; sapMatches?: boolean | null; apiDealer?: string; apiMatches?: boolean | null; ready?: boolean; autoConfirmed?: boolean;
  confirmation?: { at: string; by: string; auto?: boolean; previousDealer: string; current: boolean } | null; history: { from: string; to: string; at: string }[];
  deletedAt?: string; reason?: string; applied?: boolean;      // bucket 'deleted': removed on the Portal's Reallocation page
};
type Payload = { rows: Row[]; deleted?: Row[]; counts: Record<Bucket, number> & { deletedApplied?: number }; dealers: string[]; revision: number; crmReportDate: string; sources: Record<string, { at: string; error: string } | null>; error?: string };
type ImportRun = { id: string; reportDate: string; processedAt: string; newCount: number; changedCount: number; cancelledCount: number;
  changes: { chassis: string; dealer: string; type: string; changes: { field: string; before: any; after: any }[] }[] };
type Tab = 'checking' | 'history' | 'changes' | 'schedule';
type LogRow = { id: string; at: string; chassis: string; dealer: string; kind: 'dealer' | 'customer' | 'schedule'; how: string; by: string; changes: { field: string; before: any; after: any }[] };
type LogDay = { date: string; rows: LogRow[]; syncCount: number };

const POLL_MS = 5 * 60 * 1000;
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (v?: string) => v && /^\d{4}-\d{2}-\d{2}/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : v || '—';
const stamp = (v?: string) => v ? `${v.slice(8, 10)}/${v.slice(5, 7)} ${v.slice(11, 16)}` : '—';
const STATUS_TONE: Record<string, string> = { 'finished': 'done', 'ready for dispatch': 'ready', 'van arrived': 'au', 'production commenced regent': 'au', 'van on the sea': 'sea', 'production commenced longtree': 'cn' };
const FLAG_ZH: Record<string, string> = { crmDiffers: 'SAP 未改', crmUnknown: 'SAP 未知', portalDiffers: 'API 未改', portalMissing: 'API 无此车', commerceDiffers: 'Commerce 索引不同', fromDiffers: '原 Dealer 不符', issue: 'Portal 问题', noOrder: '无订单' };
const FLAG_EN: Record<string, string> = { crmDiffers: 'SAP not updated', crmUnknown: 'SAP unknown', portalDiffers: 'API not updated', portalMissing: 'Not in API', commerceDiffers: 'Commerce index differs', fromDiffers: 'From differs', issue: 'Portal issue', noOrder: 'No order' };
// 待确认 also lists the few requests SAP already agrees with that are about to be applied (or cannot be: no such order).
const inTab = (r: Row, tab: Tab | null) => tab === 'history' ? r.bucket === 'confirmed' || r.bucket === 'done' || r.bucket === 'deleted' : tab === 'checking' && (r.bucket === 'checking' || r.bucket === 'awaiting');
// History sort key: when it happened, as Melbourne wall-clock text (the Portal's own times already are).
const melbourne = (iso?: string) => iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Australia/Melbourne' }).replace(' ', 'T') : '';
const happened = (r: Row) => r.bucket === 'deleted' ? r.deletedAt || r.at || '' : r.confirmation?.at ? melbourne(r.confirmation.at) : r.at || '';
const rowKey = (r: Row) => r.bucket === 'deleted' ? `deleted:${r.chassis}:${r.requestId}` : r.chassis;
const FIELD_ZH: Record<string, string> = { slotRow: '排产行', forecastDate: '预计生产', signedAt: '签字', specAt: '出图', requestDate: '要求交付', customer: '客户', model: '车型', modelYear: '年款', status: '状态', productionStatus: '生产状态', dealer: 'Dealer', slotDealer: '排产行 Dealer' };
const TYPE_ZH: Record<string, string> = { new: '新单', changed: '变更', cancelled: '取消' };

export default function ReallocationView({ zh }: { zh: boolean }) {
  const [data, setData] = useState<Payload | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [query, setQuery] = useState(''), [picked, setPicked] = useState<Set<string>>(new Set()), [tab, setTab] = useState<Tab | null>(null);
  const [form, setForm] = useState({ chassis: '', to: '', note: '' });
  const [imports, setImports] = useState<ImportRun[]>([]), [run, setRun] = useState('');
  const [log, setLog] = useState<LogDay[]>([]), [logDay, setLogDay] = useState('');
  const L = (a: string, b: string) => zh ? a : b;

  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    fetch('/api/commerce-import', { cache: 'no-store' }).then(async r => { if (r.ok) { const b = await readApiResponse(r); setImports(b.history || []); setRun(o => o || b.history?.[0]?.id || ''); } }).catch(() => { });
    fetch('/api/schedule-change-log', { cache: 'no-store' }).then(async r => { if (r.ok) { const b = await readApiResponse(r); setLog(b.list || []); } }).catch(() => { });
    try {
      const r = await fetch('/api/reallocations' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' });
      const body = await readApiResponse(r);
      if (!r.ok) throw new Error(body.error || 'Error');
      setData(body); setError('');
      setTab(t => t ?? 'checking');
      setPicked(p => new Set([...p].filter(c => body.rows.some((x: Row) => x.chassis === c && x.bucket === 'awaiting'))));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); const t = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS); return () => clearInterval(t); }, [load]);

  async function post(path: string, body: any, done: string) {
    setBusy(true); setNotice('');
    try {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, revision: data?.revision }) });
      const res = await readApiResponse(r); if (!r.ok) throw new Error(res.error || 'Error');
      setNotice(done); setError(''); await load(); return true;
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); return false; }
  }

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/[-\s]/g, '');
    const list = [...(data?.rows || []), ...(tab === 'history' ? data?.deleted || [] : [])].filter(r => inTab(r, tab) && (!q || [r.chassis, r.from, r.to, r.sapDealer, r.apiDealer, r.orderdeskDealer, r.model].some(v => String(v || '').toLowerCase().replace(/[-\s]/g, '').includes(q))));
    // History: newest first by when it happened (applied / confirmed / deleted, else the request time); dispatched last.
    return tab === 'history' ? list.sort((a, b) => (a.bucket === 'done' ? 1 : 0) - (b.bucket === 'done' ? 1 : 0) || happened(b).localeCompare(happened(a))) : list;
  }, [data, query, tab]);

  const confirm = (items: Row[]) => {
    if (!items.length || !window.confirm(L(`确认 ${items.length} 台车的转配并更新排产表？`, `Confirm ${items.length} reallocation(s) and update the schedule?`))) return;
    void post('/api/reallocations/confirm', { items: items.map(r => ({ chassis: r.chassis, requestId: r.requestId })) }, L(`已确认 ${items.length} 台`, `Confirmed ${items.length}`)).then(ok => ok && setPicked(new Set()));
  };
  const undo = (r: Row) => { if (window.confirm(L(`撤回 ${r.chassis}？Dealer 改回 ${r.confirmation?.previousDealer || '原 Dealer'}。`, `Undo ${r.chassis}?`))) void post('/api/reallocations/undo', { chassis: r.chassis }, L('已撤回', 'Undone')); };
  const dismiss = (r: Row) => { if (window.confirm(L(`把 ${r.chassis} 的转配申请从这张表里删掉？（Portal 上的申请不受影响）`, `Remove the request for ${r.chassis} from this list? (The Portal keeps it.)`))) void post('/api/reallocations/dismiss', { chassis: r.chassis, requestId: r.requestId }, L('已删除', 'Removed')); };
  const removeManual = (r: Row) => { if (window.confirm(L(`删除手动转配 ${r.chassis}？`, `Delete manual entry ${r.chassis}?`))) void post('/api/reallocations/manual/delete', { id: r.requestId }, L('已删除', 'Deleted')); };
  const addManual = async () => { if (await post('/api/reallocations/manual', form, L(`已添加 ${form.chassis.toUpperCase()} → ${form.to}`, `Added ${form.chassis.toUpperCase()} → ${form.to}`))) setForm({ chassis: '', to: '', note: '' }); };

  const src = data?.sources || {};
  const sourceTip = [`Portal ${time(src.portal?.at)}`, `${L('生产状态', 'Status')} ${time(src.schedule?.at)}`, `${L('订单数据', 'Orders')} ${day(data?.crmReportDate)}`, src.commerce ? `SAP Commerce ${time(src.commerce.at)}` : ''].filter(Boolean).join('  ·  ');
  const sourceError = [src.portal?.error, src.schedule?.error].filter(Boolean).join(' / ');
  const current = imports.find(r => r.id === run) || imports[0];
  const sydneyDay = (iso?: string) => iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }) : '';
  const todayKey = sydneyDay(new Date().toISOString());
  const currentLog = log.find(d => d.date === logDay) || log.find(d => d.date === todayKey) || log[0];
  // History › 工作记录: what happened per day. SAP changed → applied automatically; changed by hand; became 已发运.
  const workLog = useMemo(() => {
    const days = new Map<string, { date: string; auto: string[]; manual: string[]; done: string[] }>();
    const at = (d: string) => { if (!days.has(d)) days.set(d, { date: d, auto: [], manual: [], done: [] }); return days.get(d)!; };
    for (const r of data?.rows || []) {
      if (r.bucket === 'confirmed' && r.confirmation?.current && r.confirmation.at) { const d = sydneyDay(r.confirmation.at); at(d)[r.confirmation.auto ? 'auto' : 'manual'].push(`${r.chassis} → ${r.to}`); }
      if (r.bucket === 'done' && r.doneAt) at(sydneyDay(r.doneAt)).done.push(r.chassis);
    }
    return [...days.values()].sort((a, z) => z.date.localeCompare(a.date)).slice(0, 7);
  }, [data]);

  const tabs: [Tab, string, number | string, string][] = [
    ['checking', L('待确认', 'Not in SAP'), data ? data.counts.checking + data.counts.awaiting : '—', L('SAP 还没有显示新 Dealer；SAP 一改，自动确认并改排产表', 'SAP does not show the new dealer yet; applied automatically as soon as it does')],
    ['history', 'History', data ? data.counts.confirmed + data.counts.done + (data.counts.deleted || 0) : '—', L(`已改排产表 ${data?.counts.confirmed ?? '—'} · 已发运 ${data?.counts.done ?? '—'} · Portal 已删除 ${data?.counts.deleted ?? 0}`, `In schedule ${data?.counts.confirmed ?? '—'} · dispatched ${data?.counts.done ?? '—'} · deleted on the Portal ${data?.counts.deleted ?? 0}`)],
    ['changes', L('每日订单变更', 'Daily order changes'), imports[0] ? imports[0].newCount + imports[0].changedCount + imports[0].cancelledCount : '—', L('SAP Commerce 每天带来的新单、变更、取消', 'What the daily SAP Commerce import brought')],
    ['schedule', L('排产表变更', 'Schedule changes'), log.length ? (log.find(d => d.date === todayKey)?.rows.length ?? 0) : '—', L('今天 Orderdesk 排产表自己的改动：改 Dealer、改客户名、手动排产', 'Today: dealer, customer and manual schedule changes made in Orderdesk')],
  ];
  const status = (r: Row) => <span className={`ra-status ${STATUS_TONE[String(r.productionStatus).toLowerCase()] || 'none'}`}>{r.productionStatus || L('未开始', 'Not started')}</span>;
  const full = tab === 'checking';
  const autoDeleted = (r: Row) => Boolean(r.reason && r.reason !== 'manual');
  const result = (r: Row) => r.bucket === 'deleted' ? (autoDeleted(r) ? L('Portal 自动删除', 'Portal: auto-deleted') : L('Portal 手动删除', 'Portal: deleted')) : r.bucket === 'done' ? L('已发运', 'Dispatched') : r.confirmation?.auto ? L('自动改（SAP 已是新 Dealer）', 'Auto (SAP shows the new dealer)') : r.confirmation ? L('手动确认', 'Confirmed') : L('排产表已是新 Dealer', 'Already in schedule');
  const deletedApplied = (data?.deleted || []).filter(r => r.applied);

  return <section className="ra-panel">
    <div className="ra-tabs">
      {tabs.map(([id, label, n, tip]) => <button key={id} title={tip} className={`ra-tab ${id} ${tab === id ? 'selected' : ''}`} onClick={() => setTab(id)}><b>{n}</b><span>{label}{tip && <small>{tip}</small>}</span></button>)}
    </div>

    <form className="ra-add" onSubmit={e => { e.preventDefault(); if (!busy && form.chassis.trim() && form.to.trim()) void addManual(); }}>
      <strong><Plus size={16}/>{L('手动添加转配', 'Add reallocation')}</strong>
      <input placeholder={L('车架号', 'Chassis')} value={form.chassis} onChange={e => setForm({ ...form, chassis: e.target.value })}/>
      <ArrowRight size={16}/>
      <select value={form.to} onChange={e => setForm({ ...form, to: e.target.value })}><option value="">{L('新 Dealer', 'New dealer')}</option>{(data?.dealers || []).map(d => <option key={d} value={d}>{d}</option>)}</select>
      <input className="wide" placeholder={L('备注（可选）', 'Note (optional)')} value={form.note} onChange={e => setForm({ ...form, note: e.target.value })}/>
      <button type="submit" className="ra-btn primary" disabled={busy || !form.chassis.trim() || !form.to.trim()}>{L('添加', 'Add')}</button>
    </form>

    {error && <div role="alert" className="message error"><AlertTriangle size={18}/><span>{error}</span><button aria-label="close" onClick={() => setError('')}><X size={16}/></button></div>}
    {notice && <div role="status" className="message success"><Check size={18}/><span>{notice}</span><button aria-label="close" onClick={() => setNotice('')}><X size={16}/></button></div>}
    {deletedApplied.length > 0 && <div role="alert" className="message error ra-deleted-note"><AlertTriangle size={18}/><span>{L(`${deletedApplied.length} 台车的转配申请已在 Portal 删除，但排产表已经改成了新 Dealer：${deletedApplied.slice(0, 6).map(r => r.chassis).join('、')}${deletedApplied.length > 6 ? ' 等' : ''}。需要改回去的话，在 History 里点「撤回」。`, `${deletedApplied.length} request(s) were deleted on the Portal after the schedule had been moved to the new dealer: ${deletedApplied.slice(0, 6).map(r => r.chassis).join(', ')}. Use Undo in History to move them back.`)}</span><button className="ra-btn small" onClick={() => setTab('history')}>History</button></div>}

    <div className="ra-card">
      <div className="ra-toolbar">
        {tab === 'schedule'
          ? <select className="ra-run-select" value={currentLog?.date || ''} onChange={e => setLogDay(e.target.value)}>{log.length ? log.map(d => <option key={d.date} value={d.date}>{day(d.date)}{d.date === todayKey ? L('（今天）', ' (today)') : ''} · {d.rows.length} {L('处改动', 'changes')}</option>) : <option value="">{L('近 14 天没有改动', 'No changes in 14 days')}</option>}</select>
          : tab === 'changes'
          ? <select className="ra-run-select" value={current?.id || ''} onChange={e => setRun(e.target.value)}>{imports.length ? imports.map(r => <option key={r.id} value={r.id}>{day(r.reportDate)} · {r.newCount} {L('新单', 'new')} · {r.changedCount} {L('变更', 'changed')} · {r.cancelledCount} {L('取消', 'cancelled')}</option>) : <option value="">{L('还没有导入记录', 'No import yet')}</option>}</select>
          : <label className="ra-search"><Search size={15}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder={L('搜索车架号 / Dealer', 'Search chassis / dealer')}/></label>}
        <span className="ra-spacer"/>
        {sourceError && <span className="ra-flag danger" title={sourceError}>{L('数据源读取失败', 'Source error')}</span>}
        
        <button className={busy ? 'icon-button spinning' : 'icon-button'} disabled={busy} title={sourceTip} onClick={() => void load(true)}><RefreshCw size={17}/></button>
      </div>

      <div className="ra-scroll">
        {tab === 'history' && <div className="ra-worklog"><strong>{L('工作记录', 'Work log')}</strong>
          {workLog.length ? workLog.map(d => <div key={d.date} className="ra-worklog-day"><b>{day(d.date)}{d.date === todayKey ? L(' 今天', ' today') : ''}</b>
            {d.auto.length > 0 && <span><i className="ok">{L(`SAP 已改 Dealer，自动改排产表 ${d.auto.length} 台`, `SAP changed, applied automatically: ${d.auto.length}`)}</i>{d.auto.join('、')}</span>}
            {d.manual.length > 0 && <span><i>{L(`手动改 Dealer ${d.manual.length} 台`, `Changed by hand: ${d.manual.length}`)}</i>{d.manual.join('、')}</span>}
            {d.done.length > 0 && <span><i className="done">{L(`变成已发运 ${d.done.length} 台`, `Became dispatched: ${d.done.length}`)}</i>{d.done.join('、')}</span>}</div>)
            : <span className="ra-worklog-empty">{L('近期没有记录。已发运从这次更新上线后开始记。', 'Nothing recent. Dispatched vans are logged from this release on.')}</span>}</div>}
        {tab === 'schedule' ? <table><thead><tr><th>{L('时间', 'Time')}</th><th>{L('车架号', 'Chassis')}</th><th>Dealer</th><th>{L('类型', 'Type')}</th><th>{L('变化', 'Change')}</th><th>{L('谁改的', 'By')}</th></tr></thead>
          <tbody>{(currentLog?.rows || []).map(c => <tr key={c.id}><td>{time(c.at)}</td><td><strong>{c.chassis}</strong></td><td>{c.dealer}</td>
            <td>{c.kind === 'dealer' ? (c.how === 'undo' ? L('撤回改 Dealer', 'Dealer undo') : c.how === 'auto' ? L('改 Dealer（SAP 已改，自动）', 'Dealer (auto, SAP)') : L('改 Dealer（手动）', 'Dealer (by hand)')) : c.kind === 'customer' ? L('改客户名', 'Customer name') : L('排产调整', 'Schedule')}</td>
            <td>{c.changes.map(x => `${zh ? FIELD_ZH[x.field] || x.field : x.field}：${x.before != null && x.before !== '' ? day(String(x.before)) : '—'} → ${x.after != null && x.after !== '' ? day(String(x.after)) : '—'}`).join('　')}</td><td>{c.by}</td></tr>)}
            {!currentLog?.rows.length && <tr><td colSpan={6} className="ra-empty">{L('这一天没有改动', 'No changes that day')}</td></tr>}
            {(currentLog?.syncCount || 0) > 0 && <tr><td colSpan={6} className="ra-empty">{L(`另外：Orderlist 整体同步调整了 ${currentLog!.syncCount} 台车的排产行 / 日期（不逐条列出）`, `Also: the Orderlist sync moved ${currentLog!.syncCount} vans (not listed)`)}</td></tr>}</tbody></table>
        : tab === 'changes' ? <table><thead><tr><th>{L('车架号', 'Chassis')}</th><th>Dealer</th><th>{L('类型', 'Type')}</th><th>{L('变化', 'Changes')}</th></tr></thead>
          <tbody>{(current?.changes || []).map((c, i) => <tr key={i} className={c.type === 'cancelled' ? 'bad' : ''}><td><strong>{c.chassis}</strong></td><td>{c.dealer}</td><td>{zh ? TYPE_ZH[c.type] || c.type : c.type}</td>
            <td>{c.changes.filter(x => x.field !== 'purchaseAt').map(x => `${zh ? FIELD_ZH[x.field] || x.field : x.field}：${x.before ? day(String(x.before)) : '—'} → ${x.after ? day(String(x.after)) : '—'}`).join('　') || (c.type === 'new' ? L('新订单', 'New order') : '')}</td></tr>)}
            {!current?.changes.length && <tr><td colSpan={4} className="ra-empty">{L('没有变化', 'No changes')}</td></tr>}</tbody></table>
        : <table><thead><tr>
            
            <th>{L('车架号', 'Chassis')}</th><th>{L('车型', 'Model')}</th><th>{L('原 Dealer', 'From')}</th><th>{L('新 Dealer', 'To')}</th><th>{L('申请时间', 'Requested')}</th><th>{L('生产状态', 'Status')}</th>
            {full && <><th>SAP Dealer</th><th>{L('Portal 排产表（API）', 'Portal schedule (API)')}</th><th>{L('排产表 Dealer', 'Schedule dealer')}</th><th>{L('排产行', 'Row')}</th><th>{L('预计生产', 'Forecast')}</th><th>{L('提示', 'Flags')}</th><th/></>}
            {tab === 'history' && <><th>{L('排产表 Dealer', 'Schedule dealer')}</th><th>{L('排产行', 'Row')}</th><th>{L('结果', 'Result')}</th><th>{L('改动时间', 'Changed')}</th><th/></>}
          </tr></thead>
          <tbody>{rows.map(r => <tr key={rowKey(r)} className={tab === 'checking' ? 'bad' : r.bucket === 'done' ? 'dim' : r.bucket === 'deleted' ? (r.applied ? 'gone bad' : 'gone') : ''}>
            
            <td><strong>{r.chassis}</strong>{r.history?.length > 0 && <span className="ra-times" title={r.history.map(h => `${stamp(h.at)} ${h.from} → ${h.to}`).join('\n')}>×{r.history.length + 1}</span>}{r.source === 'manual' && <span className="ra-tag" title={[r.by, r.note].filter(Boolean).join(' · ')}>{L('手动', 'Manual')}</span>}</td>
            <td>{r.model}</td><td>{r.from || '—'}</td><td><strong>{r.to}</strong></td><td>{stamp(r.at)}</td><td>{status(r)}</td>
            {full && <>
              <td className={r.sapDealer ? (r.sapMatches ? 'ok' : 'no') : 'unknown'}>{r.sapDealer || '?'}</td>
              <td className={r.apiDealer ? (r.apiMatches ? 'ok' : 'no') : 'unknown'}>{r.apiDealer || '?'}</td>
              <td className={r.inOrderdesk ? '' : 'no'}>{r.orderdeskDealer || '—'}</td><td>{r.slotRow || '—'}</td><td>{r.forecastDate ? day(r.forecastDate) : '—'}</td>
              <td className="ra-flags">{r.ready && <span className="ra-flag ok">{L('下次更新自动改', 'Auto on next update')}</span>}{r.flags.filter(f => !(tab === 'checking' && f.code === 'crmDiffers') && f.code !== 'portalDiffers' && f.code !== 'portalMissing').map(f => <span key={f.code} className={`ra-flag ${f.level}`} title={zh ? f.zh : f.en}>{(zh ? FLAG_ZH : FLAG_EN)[f.code] || f.code}</span>)}</td>
              <td className="ra-row-actions">
                
                {r.source === 'manual' ? <button className="icon-button" title={L('删除', 'Delete')} onClick={() => removeManual(r)}><Trash2 size={15}/></button>
                  : <button className="icon-button" disabled={busy} title={L('从这张表里删掉（Portal 上的申请不受影响）', 'Remove from this list (the Portal keeps the request)')} onClick={() => dismiss(r)}><Trash2 size={15}/></button>}
              </td></>}
            {tab === 'history' && <>
              <td>{r.orderdeskDealer || (r.bucket === 'done' ? '' : '—')}</td><td>{r.slotRow || ''}</td>
              <td className={r.bucket === 'deleted' ? 'no' : r.confirmation?.auto ? 'ok' : ''} title={r.bucket === 'deleted' ? (autoDeleted(r) ? L(`标了「${r.reason}」的申请，Portal 页面自动删除`, `Marked "${r.reason}" and removed automatically by the Portal page`) : L('在 Portal 的 Reallocation 页面点了 Delete', 'Deleted with the Delete button on the Portal Reallocation page')) : undefined}>{result(r)}{r.applied && <span className="ra-flag danger" title={L('Orderdesk 之前已经按这条申请把订单和排产行改成了新 Dealer', 'Orderdesk had already moved the order and its row for this request')}>{L('排产表已改', 'Schedule already moved')}</span>}</td>
              <td>{r.bucket === 'deleted' ? stamp(r.deletedAt) : r.bucket === 'done' && r.doneAt ? time(r.doneAt) : r.confirmation ? `${time(r.confirmation.at)}${r.confirmation.auto ? '' : ' · ' + (r.confirmation.by || '')}` : ''}</td>
              <td className="ra-row-actions">{(r.bucket === 'confirmed' || r.applied) && r.confirmation?.current && <button className="ra-btn small" disabled={busy} title={`${time(r.confirmation.at)} ${r.confirmation.by || ''}`} onClick={() => undo(r)}><Undo2 size={13}/>{L('撤回', 'Undo')}</button>}</td></>}
          </tr>)}
          {!rows.length && <tr><td colSpan={13} className="ra-empty">{data ? L('没有记录', 'Nothing here') : L('正在读取…', 'Loading…')}</td></tr>}</tbody></table>}
      </div>
    </div>
  </section>;
}
