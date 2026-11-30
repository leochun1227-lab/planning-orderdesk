// Reallocation (转配): Dealer Portal reallocation requests, checked against the nightly CRM report.
//   核对中     not dispatched, CRM does not show the new dealer yet — highlighted, nothing to do here but chase it.
//   等待确认   not dispatched, CRM already shows the new dealer — Planning confirms; that moves the order and its
//              Orderlist row to the new dealer (排产表 / 产线 / 库存预测 follow).
//   已确认     in Orderdesk's schedule already (confirmed here, or the dealer was already updated).
//   已发运     Finished / dispatched — kept in a small list, no action.
// Data: /api/reallocations (read-only sources) and POST /api/reallocations/* (Orderdesk state only; never writes the Portal or CRM).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { readApiResponse } from '../../lib/api-response.mjs';
import { RefreshCw, AlertTriangle, Check, Plus, Undo2, Trash2, Search, ArrowRight, X } from 'lucide-react';
import './reallocation.css';

type Flag = { code: string; level: 'danger' | 'warn' | 'info'; zh: string; en: string };
type Row = {
  chassis: string; requestId: string; source: 'portal' | 'manual'; from: string; to: string; at: string; submitTime: string; note: string; by: string;
  portalStatus: string; portalDone: boolean; issue: string; model: string; customer: string; orderdeskDealer: string; slotRow: number | null; slotDealer: string;
  forecastDate: string; productionStatus: string; portalDealer: string; crmDealer: string; crmVia: string; crmRaw: string; commerceDealer: string; commerceStore: string;
  crmMatches: boolean | null; dispatched: boolean; bucket: 'checking' | 'awaiting' | 'confirmed' | 'done'; flags: Flag[]; inOrderdesk: boolean;
  confirmation: { at: string; by: string; previousDealer: string; current: boolean } | null; autoConfirmed: boolean; history: { from: string; to: string; at: string; source: string }[];
};
type Payload = { rows: Row[]; counts: Record<Row['bucket'], number>; dealers: string[]; revision: number; crmReportDate: string; crmImportedAt: string;
  sources: Record<string, { at: string; error: string } | null>; error?: string };

const POLL_MS = 5 * 60 * 1000;
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (v?: string) => v && /^\d{4}-\d{2}-\d{2}/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : v || '—';
const stamp = (v?: string) => v ? `${v.slice(8, 10)}/${v.slice(5, 7)} ${v.slice(11, 16)}` : '—';
const STATUS_TONE: Record<string, string> = { 'finished': 'done', 'ready for dispatch': 'ready', 'van arrived': 'au', 'production commenced regent': 'au', 'van on the sea': 'sea', 'production commenced longtree': 'cn' };

export default function ReallocationView({ zh }: { zh: boolean }) {
  const [data, setData] = useState<Payload | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [query, setQuery] = useState(''), [picked, setPicked] = useState<Set<string>>(new Set()), [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ chassis: '', to: '', note: '' }), [showDone, setShowDone] = useState(false);
  const L = (a: string, b: string) => zh ? a : b;

  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    try {
      const r = await fetch('/api/reallocations' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' });
      const body = await readApiResponse(r);
      if (!r.ok) throw new Error(body.error || 'Error');
      setData(body); setError('');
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
    return (data?.rows || []).filter(r => !q || [r.chassis, r.from, r.to, r.crmDealer, r.orderdeskDealer, r.model].some(v => String(v || '').toLowerCase().replace(/[-\s]/g, '').includes(q)));
  }, [data, query]);
  const by = (b: Row['bucket']) => rows.filter(r => r.bucket === b);
  const checking = by('checking'), awaiting = by('awaiting'), confirmed = by('confirmed'), done = by('done');

  const confirm = (items: Row[]) => {
    if (!items.length) return;
    const text = zh ? `确认 ${items.length} 台车的转配？Orderdesk 排产表里这些车（含排产行）会改为新 Dealer。` : `Confirm ${items.length} reallocation(s)? Their Orderdesk dealer and Orderlist rows move to the new dealer.`;
    if (!window.confirm(text)) return;
    void post('/api/reallocations/confirm', { items: items.map(r => ({ chassis: r.chassis, requestId: r.requestId })) }, L(`已确认 ${items.length} 台，排产表已更新`, `Confirmed ${items.length}; schedule updated`)).then(ok => ok && setPicked(new Set()));
  };
  const undo = (r: Row) => { if (window.confirm(L(`撤回 ${r.chassis} 的确认？Dealer 改回 ${r.confirmation?.previousDealer || '原 Dealer'}。`, `Undo ${r.chassis}? Dealer goes back to ${r.confirmation?.previousDealer || 'the previous dealer'}.`))) void post('/api/reallocations/undo', { chassis: r.chassis }, L('已撤回', 'Undone')); };
  const removeManual = (r: Row) => { if (window.confirm(L(`删除手动转配 ${r.chassis}？`, `Delete manual entry ${r.chassis}?`))) void post('/api/reallocations/manual/delete', { id: r.requestId }, L('已删除', 'Deleted')); };
  const addManual = async () => { if (await post('/api/reallocations/manual', form, L('已添加手动转配', 'Manual reallocation added'))) { setForm({ chassis: '', to: '', note: '' }); setAdding(false); } };

  const src = data?.sources || {};
  const sourceLine = <div className="ra-sources">
    <span title={src.portal?.error || ''} className={src.portal?.error ? 'bad' : ''}>{L('Portal 转配申请', 'Portal requests')} {time(src.portal?.at)}</span>
    <span title={src.schedule?.error || ''} className={src.schedule?.error ? 'bad' : ''}>{L('Portal 生产状态', 'Portal status')} {time(src.schedule?.at)}</span>
    <span>{L('CRM 报告', 'CRM report')} {day(data?.crmReportDate)}（{L('导入', 'imported')} {time(data?.crmImportedAt)}）</span>
    {src.commerce && <span title={src.commerce.error || ''} className={src.commerce.error ? 'bad' : ''}>SAP Commerce {time(src.commerce.at)}</span>}
  </div>;

  const dealerCell = (value: string, ok: boolean | null, sub?: string) => <td className={ok === false ? 'ra-bad' : ok ? 'ra-ok' : 'ra-unknown'}>
    <strong>{value || '—'}</strong>{sub && <span className="ra-sub">{sub}</span>}</td>;
  const status = (r: Row) => <span className={`ra-status ${STATUS_TONE[r.productionStatus.toLowerCase()] || 'none'}`}>{r.productionStatus || L('未开始', 'Not started')}</span>;
  const chassisCell = (r: Row) => <td className="ra-chassis"><strong>{r.chassis}</strong>{r.history.length > 0 && <span className="ra-times" title={r.history.map(h => `${stamp(h.at)} ${h.from} → ${h.to}`).join('\n')}>×{r.history.length + 1}</span>}
    {r.source === 'manual' && <span className="ra-tag">{L('手动', 'Manual')}</span>}<span className="ra-sub">{r.model}{r.customer && r.customer !== 'Stock' ? ` · ${r.customer}` : r.customer ? ' · Stock' : ''}</span></td>;
  const move = (r: Row) => <td className="ra-move"><span>{r.from || '—'}</span><ArrowRight size={14}/><strong>{r.to}</strong><span className="ra-sub">{stamp(r.at)}{r.by ? ` · ${r.by}` : ''}{r.note ? ` · ${r.note}` : ''}</span></td>;
  const flags = (r: Row, skip: string[] = []) => <td className="ra-flags">{r.flags.filter(f => !skip.includes(f.code)).map(f => <span key={f.code} className={`ra-flag ${f.level}`}>{zh ? f.zh : f.en}</span>)}</td>;
  const schedCell = (r: Row) => <td className={r.inOrderdesk ? '' : 'ra-bad'}><strong>{r.orderdeskDealer || L('不在 Orderdesk', 'Not in Orderdesk')}</strong>
    <span className="ra-sub">{r.slotRow ? `${L('排产行', 'Row')} ${r.slotRow}` : ''}{r.forecastDate ? ` · ${day(r.forecastDate)}` : ''}</span></td>;

  const head = (extra?: string) => <><th>{L('车架号', 'Chassis')}</th><th>{L('转配', 'Move')}</th><th>{L('当前状态', 'Status')}</th><th>{L('CRM 报告 Dealer', 'CRM report dealer')}</th><th>{L('Orderdesk 排产表', 'Orderdesk schedule')}</th><th>{L('提示', 'Notes')}</th>{extra !== undefined && <th>{extra}</th>}</>;

  return <section className="ra-panel">
    <div className="ra-head">
      <div>{sourceLine}<div className="ra-note">{L('Dealer Portal 的转配申请，与邮件 CRM 报告逐台核对。CRM 已显示新 Dealer 的进入「等待确认」；确认后才会修改 Orderdesk 排产表（车辆保留原排产行和日期，行的 Dealer 改为新 Dealer）。不会写回 Portal 或 CRM。', 'Dealer Portal reallocation requests checked against the CRM report. Confirming moves the order and its Orderlist row (same slot and date) to the new dealer. Nothing is written back to the Portal or CRM.')}</div></div>
      <div className="ra-actions">
        <label className="ra-search"><Search size={15}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder={L('搜索车架号 / Dealer', 'Search chassis / dealer')}/></label>
        <button className="ra-btn" onClick={() => setAdding(v => !v)}><Plus size={16}/>{L('手动添加转配', 'Add reallocation')}</button>
        <button className={busy ? 'icon-button spinning' : 'icon-button'} disabled={busy} title={L('重新读取', 'Refresh')} onClick={() => void load(true)}><RefreshCw size={17}/></button>
      </div>
    </div>
    {error && <div role="alert" className="message error"><AlertTriangle size={18}/><span>{error}</span><button aria-label="close" onClick={() => setError('')}><X size={16}/></button></div>}
    {notice && <div role="status" className="message success"><Check size={18}/><span>{notice}</span><button aria-label="close" onClick={() => setNotice('')}><X size={16}/></button></div>}
    {adding && <div className="ra-add">
      <input placeholder={L('车架号，如 SRC264730', 'Chassis, e.g. SRC264730')} value={form.chassis} onChange={e => setForm({ ...form, chassis: e.target.value })}/>
      <input list="ra-dealers" placeholder={L('新 Dealer', 'New dealer')} value={form.to} onChange={e => setForm({ ...form, to: e.target.value })}/>
      <datalist id="ra-dealers">{(data?.dealers || []).map(d => <option key={d} value={d}/>)}</datalist>
      <input className="wide" placeholder={L('备注（可选）', 'Note (optional)')} value={form.note} onChange={e => setForm({ ...form, note: e.target.value })}/>
      <button className="ra-btn primary" disabled={busy || !form.chassis.trim() || !form.to.trim()} onClick={() => void addManual()}>{L('添加', 'Add')}</button>
      <span className="ra-sub">{L('只保存在 Orderdesk，和 Portal 申请一样走「核对 → 等待确认 → 确认」。', 'Saved in Orderdesk only; follows the same check → confirm flow.')}</span>
    </div>}

    <div className="ra-kpis">
      <div className="ra-kpi checking"><b>{data?.counts.checking ?? '—'}</b><span>{L('核对中 · CRM 未更新', 'Checking · CRM not updated')}</span></div>
      <div className="ra-kpi awaiting"><b>{data?.counts.awaiting ?? '—'}</b><span>{L('等待确认', 'Awaiting confirmation')}</span></div>
      <div className="ra-kpi confirmed"><b>{data?.counts.confirmed ?? '—'}</b><span>{L('已在排产表', 'In schedule')}</span></div>
      <div className="ra-kpi done"><b>{data?.counts.done ?? '—'}</b><span>{L('已发运', 'Dispatched')}</span></div>
    </div>

    <div className="ra-grid">
      <div className="ra-main">
        <div className="ra-section"><h3 className="bad"><AlertTriangle size={16}/>{L('核对中 · CRM 与申请不一致', 'Checking · CRM differs from request')}<span className="count-chip">{checking.length}</span></h3>
          {checking.length ? <div className="ra-table"><table><thead><tr>{head(L('操作', ''))}</tr></thead><tbody>{checking.map(r => <tr key={r.chassis} className="ra-row-bad">
            {chassisCell(r)}{move(r)}<td>{status(r)}</td>{dealerCell(r.crmDealer || L('看不出', 'Unknown'), r.crmDealer ? r.crmMatches : null, r.crmRaw && r.crmVia === 'store' ? r.crmRaw : r.crmVia === 'code' ? `code ${r.crmRaw}` : '')}{schedCell(r)}{flags(r, ['crmDiffers'])}
            <td>{r.source === 'manual' && <button className="icon-button" title={L('删除', 'Delete')} onClick={() => removeManual(r)}><Trash2 size={15}/></button>}</td></tr>)}</tbody></table></div>
            : <p className="ra-empty">{L('没有不一致的转配', 'Nothing to check')}</p>}
        </div>

        <div className="ra-section"><h3>{L('等待确认 · CRM 已显示新 Dealer', 'Awaiting confirmation · CRM shows the new dealer')}<span className="count-chip">{awaiting.length}</span>
          <span className="ra-spacer"/>
          <button className="ra-btn primary" disabled={busy || !picked.size} onClick={() => confirm(awaiting.filter(r => picked.has(r.chassis)))}><Check size={16}/>{L(`确认所选（${picked.size}）并更新排产表`, `Confirm selected (${picked.size})`)}</button></h3>
          {awaiting.length ? <div className="ra-table"><table><thead><tr><th className="ra-pick"><input type="checkbox" aria-label="all" checked={awaiting.length > 0 && awaiting.every(r => picked.has(r.chassis))} onChange={e => setPicked(e.target.checked ? new Set(awaiting.map(r => r.chassis)) : new Set())}/></th>{head(L('操作', ''))}</tr></thead>
            <tbody>{awaiting.map(r => <tr key={r.chassis} className={r.flags.some(f => f.level !== 'info') ? 'ra-row-warn' : ''}>
              <td className="ra-pick"><input type="checkbox" aria-label={r.chassis} checked={picked.has(r.chassis)} onChange={e => setPicked(p => { const n = new Set(p); if (e.target.checked) n.add(r.chassis); else n.delete(r.chassis); return n; })}/></td>
              {chassisCell(r)}{move(r)}<td>{status(r)}</td>{dealerCell(r.crmDealer, true, r.crmVia === 'code' ? `code ${r.crmRaw}` : r.crmRaw)}{schedCell(r)}{flags(r)}
              <td className="ra-row-actions"><button className="ra-btn small primary" disabled={busy} onClick={() => confirm([r])}>{L('确认', 'Confirm')}</button>{r.source === 'manual' && <button className="icon-button" title={L('删除', 'Delete')} onClick={() => removeManual(r)}><Trash2 size={15}/></button>}</td></tr>)}</tbody></table></div>
            : <p className="ra-empty">{L('没有等待确认的转配', 'Nothing awaiting confirmation')}</p>}
        </div>
      </div>

      <aside className="ra-side">
        <div className="ra-section"><h3>{L('已在排产表', 'In schedule')}<span className="count-chip">{confirmed.length}</span></h3>
          <ul className="ra-list">{confirmed.slice(0, 200).map(r => <li key={r.chassis} className={r.flags.some(f => f.level === 'danger') ? 'warn' : ''}>
            <div><strong>{r.chassis}</strong> {status(r)}</div>
            <div className="ra-sub">{r.from} → <b>{r.to}</b> · {r.confirmation?.current ? `${L('确认', 'confirmed')} ${time(r.confirmation.at)}${r.confirmation.by ? ` · ${r.confirmation.by}` : ''}` : L('Orderdesk 已是新 Dealer', 'already in Orderdesk')}</div>
            {r.flags.filter(f => f.level === 'danger').map(f => <div key={f.code} className="ra-flag danger">{zh ? f.zh : f.en}</div>)}
            {r.confirmation?.current && <button className="ra-link" onClick={() => undo(r)}><Undo2 size={13}/>{L('撤回', 'Undo')}</button>}</li>)}</ul>
        </div>
        <div className="ra-section"><h3>{L('已发运 · 无需操作', 'Dispatched · no action')}<span className="count-chip">{done.length}</span><span className="ra-spacer"/><button className="ra-link" onClick={() => setShowDone(v => !v)}>{showDone ? L('收起', 'Hide') : L('展开', 'Show')}</button></h3>
          {showDone && <ul className="ra-list compact">{done.slice(0, 300).map(r => <li key={r.chassis}><strong>{r.chassis}</strong> <span className="ra-sub">{r.from} → {r.to} · {stamp(r.at)}</span></li>)}</ul>}
        </div>
      </aside>
    </div>
  </section>;
}
