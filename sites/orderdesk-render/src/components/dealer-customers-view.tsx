// 直营店客户名: the five dealerships (ST James / Perth, Geelong, Frankston, Launceston, Traralgon) change the customer
// name of their own orders. One dealer at a time, the orders above, the change history below.
// Data: GET /api/dealer-customers, POST /api/dealer-customers (one order per save).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { readApiResponse } from '../../lib/api-response.mjs';
import { AlertTriangle, Check, RefreshCw, Search, X, ArrowRight } from 'lucide-react';
import './dealer-customers.css';

type Row = { id: string; chassis: string; dealer: string; model: string; customer: string; status: string; productionStatus: string; slotRow: number | null; forecastDate: string; signedAt: string; manual: boolean; lastEdit: { at: string; by: string } | null };
type Edit = { id: string; chassis: string; display: string; dealer: string; model: string; before: string; after: string; by: string; at: string };
type Payload = { dealers: string[]; counts: Record<string, number>; rows: Row[]; history: Edit[]; revision: number };
const LABEL: Record<string, string> = { 'ST James': 'Perth (ST James)' };
const day = (v?: string) => v && /^\d{4}-\d{2}-\d{2}/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : '—';
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const BY_KEY = 'orderdesk.customerEditor';

export default function DealerCustomersView({ zh }: { zh: boolean }) {
  const L = (a: string, b: string) => zh ? a : b;
  const [data, setData] = useState<Payload | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [dealer, setDealer] = useState(() => { try { return localStorage.getItem('orderdesk.customerDealer') || 'ST James'; } catch { return 'ST James'; } });
  const [completed, setCompleted] = useState(false), [query, setQuery] = useState(''), [draft, setDraft] = useState<Record<string, string>>({});
  const [by, setBy] = useState(() => { try { return localStorage.getItem(BY_KEY) || ''; } catch { return ''; } });

  const load = useCallback(async () => {
    setBusy(true);
    try { const r = await fetch('/api/dealer-customers' + (completed ? '?completed=1' : ''), { cache: 'no-store' }); const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error'); setData(b); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }, [completed]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { try { localStorage.setItem('orderdesk.customerDealer', dealer); } catch { /* private mode */ } }, [dealer]);

  async function save(r: Row) {
    const customer = (draft[r.id] ?? '').trim();
    if (!by.trim()) { setError(L('请先在上面填写修改人', 'Enter your name first')); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await fetch('/api/dealer-customers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chassis: r.id, customer, by: by.trim() }) });
      const b = await readApiResponse(res); if (!res.ok) throw new Error(b.error || 'Error');
      try { localStorage.setItem(BY_KEY, by.trim()); } catch { /* private mode */ }
      setDraft(d => { const n = { ...d }; delete n[r.id]; return n; });
      setNotice(L(`${r.chassis} 客户名已改为「${customer}」`, `${r.chassis}: customer is now "${customer}"`)); await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  }

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/[-\s]/g, '');
    return (data?.rows || []).filter(r => r.dealer === dealer && (!q || [r.chassis, r.customer, r.model].some(v => String(v).toLowerCase().replace(/[-\s]/g, '').includes(q))));
  }, [data, dealer, query]);
  const history = useMemo(() => (data?.history || []).filter(h => h.dealer === dealer), [data, dealer]);

  return <section className="dc-panel">
    <div className="dc-dealers">
      {(data?.dealers || ['ST James', 'Geelong', 'Frankston', 'Launceston', 'Traralgon']).map(d => <button key={d} className={d === dealer ? 'selected' : ''} onClick={() => { setDealer(d); setDraft({}); }}>
        <span>{LABEL[d] || d}</span><b>{data?.counts[d] ?? '—'}</b></button>)}
    </div>

    <div className="dc-bar">
      <label className="dc-by">{L('修改人', 'Your name')}<input value={by} maxLength={60} placeholder={L('必填，例如 Perth – Sam', 'Required, e.g. Perth – Sam')} onChange={e => setBy(e.target.value)}/></label>
      <label className="ra-search"><Search size={15}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder={L('搜索车架号 / 客户 / 车型', 'Search chassis / customer / model')}/></label>
      <label className="dc-check"><input type="checkbox" checked={completed} onChange={e => setCompleted(e.target.checked)}/>{L('包括已完成订单', 'Include completed orders')}</label>
      <span className="dc-spacer"/>
      <span className="dc-note">{L('改过的客户名不会被 SAP 导入覆盖', 'Edited names are not overwritten by the SAP import')}</span>
      <button className={busy ? 'icon-button spinning' : 'icon-button'} disabled={busy} onClick={() => void load()}><RefreshCw size={17}/></button>
    </div>

    {error && <div role="alert" className="message error"><AlertTriangle size={18}/><span>{error}</span><button aria-label="close" onClick={() => setError('')}><X size={16}/></button></div>}
    {notice && <div role="status" className="message success"><Check size={18}/><span>{notice}</span><button aria-label="close" onClick={() => setNotice('')}><X size={16}/></button></div>}

    <div className="dc-card">
      <div className="dc-title">{L(`${LABEL[dealer] || dealer} 的订单`, `${LABEL[dealer] || dealer} orders`)} <span>{rows.length}</span></div>
      <div className="dc-scroll orders"><table><thead><tr>
        <th>{L('车架号', 'Chassis')}</th><th>{L('车型', 'Model')}</th><th>{L('生产状态', 'Status')}</th><th>{L('排产行', 'Row')}</th><th>{L('预计生产', 'Forecast')}</th><th className="wide">{L('客户名', 'Customer')}</th><th>{L('上次修改', 'Last edit')}</th>
      </tr></thead><tbody>{rows.map(r => {
        const value = draft[r.id] ?? r.customer, dirty = draft[r.id] !== undefined && draft[r.id].trim() !== r.customer;
        return <tr key={r.id} className={dirty ? 'dirty' : ''}>
          <td><strong>{r.chassis}</strong></td><td>{r.model}</td><td>{r.status === 'completed' ? L('已完成', 'Completed') : r.productionStatus || L('未开始', 'Not started')}</td>
          <td>{r.slotRow || '—'}</td><td>{day(r.forecastDate)}</td>
          <td className="wide"><form className="dc-edit" onSubmit={e => { e.preventDefault(); if (dirty && !busy) void save(r); }}>
            <input value={value} maxLength={120} aria-label={`${r.chassis} customer`} onChange={e => setDraft(d => ({ ...d, [r.id]: e.target.value }))} onKeyDown={e => { if (e.key === 'Escape') setDraft(d => { const n = { ...d }; delete n[r.id]; return n; }); }}/>
            {dirty && <button type="submit" className="ra-btn small primary" disabled={busy || !value.trim()}>{L('保存', 'Save')}</button>}
          </form></td>
          <td className="dim">{r.lastEdit ? `${time(r.lastEdit.at)} · ${r.lastEdit.by}` : ''}</td>
        </tr>; })}
        {!rows.length && <tr><td colSpan={7} className="dc-empty">{data ? L('没有订单', 'No orders') : L('正在读取…', 'Loading…')}</td></tr>}</tbody></table></div>
    </div>

    <div className="dc-card">
      <div className="dc-title">{L('更改历史', 'Change history')} <span>{history.length}</span></div>
      <div className="dc-scroll history"><table><thead><tr><th>{L('时间', 'Time')}</th><th>{L('车架号', 'Chassis')}</th><th>{L('车型', 'Model')}</th><th className="wide">{L('客户名', 'Customer')}</th><th>{L('修改人', 'By')}</th></tr></thead>
        <tbody>{history.map(h => <tr key={h.id}><td>{time(h.at)}</td><td><strong>{h.display || h.chassis}</strong></td><td>{h.model}</td>
          <td className="wide"><span className="dc-before">{h.before || '—'}</span><ArrowRight size={13}/><strong>{h.after}</strong></td><td>{h.by}</td></tr>)}
          {!history.length && <tr><td colSpan={5} className="dc-empty">{L('还没有修改记录', 'No changes yet')}</td></tr>}</tbody></table></div>
    </div>
  </section>;
}
