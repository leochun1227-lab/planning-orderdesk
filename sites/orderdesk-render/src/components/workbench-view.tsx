// 工作台 (Planning's own operator): what still has to be done, in three lists.
//   新订单      new orders; a new order's request date is shown on the 排产表 only after it is accepted here
//   SAP 待办    vans at sea / in Australia without a usable Production order, with container and Melbourne ETA
//   客户名变更  customer names changed by SAP Commerce (our five dealerships), the Dealer Portal (other dealers) or by hand
// Data: GET /api/workbench (lib/workbench.mjs). Decisions: POST /api/request-decision.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowRight, ArrowDownToLine, RefreshCw, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { readApiResponse } from '../../lib/api-response.mjs';
import './dealer-customers.css';
import './workbench.css';

type Sap = { chassis: string; id: string; group: string; required: boolean; problem: 'none' | 'plan' | 'undated'; dealer: string; customer: string; model: string; orderType: string; orderNumber: string; mrpStart: string; mrpFinish: string; salesOrder: string; container: string; voyage: string; eta: string; arrived: boolean; port: { code: string; zh: string; en: string } | null; auEnd: string };
type NewOrder = { id: string; chassis: string; dealer: string; customer: string; model: string; modelYear: string; receivedAt: string; signedAt: string; requestDate: string; requestText: string; decision: '' | 'accepted' | 'declined'; pending: boolean; needsApproval: boolean; campervan: boolean; decidedBy: string; decidedAt: string };
type Change = { id: string; at: string; date: string; chassis: string; dealer: string; own: boolean; source: 'commerce' | 'portal' | 'orderdesk'; by: string; before: string; after: string; shown: string };
type Payload = { today: string; days: number; approvalSince: string; sap: Sap[]; newOrders: NewOrder[]; customers: Change[]; counts: Record<string, number>; sapOrders: { at: string; count: number; error: string }; dealerNames: { enabled: boolean; at: string; error: string; edits: number } };
type Tab = 'new' | 'sap' | 'customers';
const day = (v?: string) => v && /^\d{4}-\d{2}-\d{2}/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : '';
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const GROUPS: Record<string, [string, string]> = { sea: ['海运中', 'At sea'], au: ['已到澳洲', 'In Australia'], cn: ['国内已下线', 'Finished in China'], locked: ['国内排产锁定', 'Locked in China'] };

export default function WorkbenchView({ zh, exportSlot, onChanged }: { zh: boolean; exportSlot?: HTMLElement | null; onChanged?: () => void }) {
  const L = (a: string, b: string) => zh ? a : b;
  const [data, setData] = useState<Payload | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [deciding, setDeciding] = useState('');
  const [tab, setTab] = useState<Tab>(() => { try { return (localStorage.getItem('orderdesk.workbenchTab') as Tab) || 'new'; } catch { return 'new'; } });
  const [query, setQuery] = useState(''), [group, setGroup] = useState('sea'), [newFilter, setNewFilter] = useState<'pending' | 'campervan' | 'all'>('pending'), [source, setSource] = useState<'all' | 'commerce' | 'portal' | 'orderdesk'>('all');

  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    try { const r = await fetch('/api/workbench' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' }); const b: any = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error'); setData(b); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { try { localStorage.setItem('orderdesk.workbenchTab', tab); } catch { /* private mode */ } }, [tab]);

  async function decide(o: NewOrder, decision: 'accepted' | 'declined' | 'clear') {
    if (deciding) return;
    setDeciding(o.id); setError('');
    try {
      const r = await fetch('/api/request-decision', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chassis: o.id, decision }) });
      const b: any = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error');
      const d = decision === 'clear' ? '' : decision;
      setData(v => v ? { ...v, newOrders: v.newOrders.map(x => x.id === o.id ? { ...x, decision: d, pending: !d && x.needsApproval, decidedAt: d ? new Date().toISOString() : '', decidedBy: d ? 'Planning' : '' } : x), counts: { ...v.counts, pending: v.counts.pending + (o.pending ? -1 : 0) + (!d && o.needsApproval ? 1 : 0) } } : v);
      onChanged?.();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setDeciding(''); }
  }

  const q = query.trim().toLowerCase().replace(/[-\s]/g, '');
  const hit = (...v: string[]) => !q || v.some(x => String(x || '').toLowerCase().replace(/[-\s]/g, '').includes(q));
  const sap = useMemo(() => (data?.sap || []).filter(x => (group === 'all' || x.group === group) && hit(x.chassis, x.dealer, x.customer, x.container, x.voyage, x.orderNumber)), [data, group, q]);
  const orders = useMemo(() => (data?.newOrders || []).filter(x => (newFilter === 'all' || (newFilter === 'pending' ? Boolean(x.requestDate) : x.campervan)) && hit(x.chassis, x.dealer, x.customer, x.model)), [data, newFilter, q]);
  const changes = useMemo(() => (data?.customers || []).filter(x => (source === 'all' || x.source === source) && hit(x.chassis, x.dealer, x.before, x.after)), [data, source, q]);
  const c = data?.counts || {};
  const problem = (x: Sap) => x.problem === 'none' ? <span className="wb-tag red">{L('没有 Plan / Production order', 'No plan / production order')}</span>
    : x.problem === 'plan' ? <span className="wb-tag amber">{L('只有 Plan order，未转 Production', 'Plan order only')}</span>
    : <span className="wb-tag amber">{L('Production order 日期是 2050（未 issue）', 'Production order dated 2050')}</span>;
  const decisionCell = (o: NewOrder) => !o.requestDate ? <span className="dim">{o.requestText || '—'}</span>
    : o.decision ? <span className="wb-actions"><span className={`wb-tag ${o.decision === 'accepted' ? 'green' : 'red'}`} title={`${o.decidedBy} ${time(o.decidedAt)}`}>{o.decision === 'accepted' ? L('已同意', 'Accepted') : L('不同意', 'Declined')}</span><button disabled={!!deciding} onClick={() => void decide(o, 'clear')}>{L('撤回', 'Undo')}</button></span>
    : <span className="wb-actions"><button className="yes" disabled={!!deciding} onClick={() => void decide(o, 'accepted')}>{deciding === o.id ? '…' : L('同意', 'Accept')}</button><button className="no" disabled={!!deciding} onClick={() => void decide(o, 'declined')}>{L('不同意', 'Decline')}</button>{!o.needsApproval && <span className="dim" title={L(`${day(data?.approvalSince)} 之前收到的订单：没决定时排产表照旧显示日期`, 'Older order: the date stays visible until decided')}>{L('旧订单', 'older')}</span>}</span>;

  function exportCsv() {
    const rows: (string | number)[][] = tab === 'sap' ? [['Chassis', 'Stage', 'Problem', 'SAP order type', 'SAP order', 'MRP start', 'MRP finish', 'Sales order', 'Container', 'Vessel / voyage', 'Melbourne ETA', 'Port status', 'Dealer', 'Customer', 'Model'],
        ...sap.map(x => [x.chassis, GROUPS[x.group]?.[1] || x.group, x.problem, x.orderType, x.orderNumber, x.mrpStart, x.mrpFinish, x.salesOrder, x.container, x.voyage, x.eta, x.port?.en || '', x.dealer, x.customer, x.model])]
      : tab === 'new' ? [['Chassis', 'Dealer', 'Customer', 'Model year', 'Model', 'Order received', 'Signed', 'Request delivery', 'Decision'], ...orders.map(x => [x.chassis, x.dealer, x.customer, x.modelYear, x.model, x.receivedAt, x.signedAt, x.requestDate || x.requestText, x.decision || (x.pending ? 'pending' : '')])]
      : [['Time', 'Chassis', 'Dealer', 'Source', 'By', 'Before', 'After'], ...changes.map(x => [time(x.at), x.chassis, x.dealer, x.source, x.by, x.before, x.after])];
    const csv = '\ufeff' + rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), a = document.createElement('a');
    a.href = url; a.download = `Workbench-${tab}-${data?.today || ''}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  const chip = <T extends string>(value: T, current: T, set: (v: T) => void, label: string, n?: number) => <button key={value} className={value === current ? 'on' : ''} onClick={() => set(value)}>{label}{n == null ? '' : ` ${n}`}</button>;

  return <section className="dc-panel">
    {exportSlot && createPortal(<Button className="action primary export-main" onClick={exportCsv} disabled={!data}><ArrowDownToLine size={16}/>{L('导出这张清单', 'Export this list')}</Button>, exportSlot)}
    <div className="wb-tabs">
      <button className={tab === 'new' ? 'selected' : ''} onClick={() => setTab('new')}><strong>{L('新订单', 'New orders')}</strong><span><b>{c.pending ?? '—'}</b>{L('个需求交付日期待同意', 'request dates to decide')} · {L(`近 ${data?.days ?? 30} 天新订单 ${c.newOrders ?? '—'}（SRV / SRM ${c.newCampervan ?? '—'}）`, `${c.newOrders ?? '—'} new in ${data?.days ?? 30} days (SRV / SRM ${c.newCampervan ?? '—'})`)}</span></button>
      <button className={tab === 'sap' ? 'selected' : ''} onClick={() => setTab('sap')}><strong>{L('SAP 待办 · Production order', 'SAP to do · Production order')}</strong><span><b>{c.sapSea ?? '—'}</b>{L('台海运中没有可用的 Production order', 'at sea without a usable production order')} · {L(`已到澳洲 ${c.sapAu ?? '—'}`, `in Australia ${c.sapAu ?? '—'}`)}</span></button>
      <button className={tab === 'customers' ? 'selected' : ''} onClick={() => setTab('customers')}><strong>{L('客户名变更', 'Customer names')}</strong><span><b>{c.customers ?? '—'}</b>{L(`次变更（近 ${data?.days ?? 30} 天）`, `changes in ${data?.days ?? 30} days`)}</span></button>
    </div>
    <div className="dc-bar">
      <label className="ra-search"><Search size={15}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder={L('搜索车架号 / Dealer / 客户 / 集装箱', 'Search chassis / dealer / customer / container')}/></label>
      <div className="wb-chips">
        {tab === 'new' && [chip('pending', newFilter, setNewFilter, L('有需求交付日期', 'With a request date')), chip('campervan', newFilter, setNewFilter, 'SRV / SRM'), chip('all', newFilter, setNewFilter, L('全部新订单', 'All new orders'))]}
        {tab === 'sap' && [chip('sea', group, setGroup, GROUPS.sea[zh ? 0 : 1], c.sapSea), chip('au', group, setGroup, GROUPS.au[zh ? 0 : 1], c.sapAu), ...['cn', 'locked'].map(g => chip(g, group, setGroup, GROUPS[g][zh ? 0 : 1], (data?.sap || []).filter(x => x.group === g).length)), chip('all', group, setGroup, L('全部', 'All'))]}
        {tab === 'customers' && [chip('all', source, setSource, L('全部', 'All')), chip('commerce', source, setSource, 'SAP Commerce'), chip('portal', source, setSource, 'Dealer Portal'), chip('orderdesk', source, setSource, L('Orderdesk 手改', 'Typed in Orderdesk'))]}
      </div>
      <span className="dc-spacer"/>
      <span className="dc-note">{tab === 'sap' ? L(`SAP 数据 ${time(data?.sapOrders.at) || '—'}（Planning 电脑推送）`, `SAP data ${time(data?.sapOrders.at) || '—'}`) : tab === 'customers' ? (data?.dealerNames.error ? L(`Dealer Portal 改名读取失败：${data.dealerNames.error}`, `Dealer Portal names: ${data.dealerNames.error}`) : L(`Dealer Portal 改名每 10 分钟读取一次${data?.dealerNames.at ? '，上次 ' + time(data.dealerNames.at) : ''}`, 'Dealer Portal names are read every 10 minutes')) : L(`${day(data?.approvalSince)} 起收到的订单：同意后排产表才显示需求交付日期；不同意的不显示`, `Orders received from ${day(data?.approvalSince)}: the request date shows on the schedule once accepted`)}</span>
      <button className={busy ? 'icon-button spinning' : 'icon-button'} disabled={busy} title={L('刷新', 'Refresh')} onClick={() => void load(true)}><RefreshCw size={17}/></button>
    </div>
    {error && <div role="alert" className="message error"><AlertTriangle size={18}/><span>{error}</span><button aria-label="close" onClick={() => setError('')}><X size={16}/></button></div>}
    {tab === 'sap' && data?.sapOrders.error && <div role="alert" className="message error"><AlertTriangle size={18}/><span>{L(`SAP Plan / Production order 数据有问题：${data.sapOrders.error}`, `SAP orders: ${data.sapOrders.error}`)}</span></div>}

    {tab === 'new' && <div className="dc-card"><div className="dc-title">{newFilter === 'pending' ? L('有需求交付日期的新订单', 'New orders with a request date') : newFilter === 'campervan' ? L('SRV / SRM 新订单', 'New SRV / SRM orders') : L('全部新订单', 'All new orders')} <span>{orders.length}</span></div>
      <div className="dc-scroll wb-scroll"><table><thead><tr><th>{L('车架号', 'Chassis')}</th><th>Dealer</th><th>{L('客户', 'Customer')}</th><th>{L('车型', 'Model')}</th><th>{L('收到订单', 'Received')}</th><th>{L('签字', 'Signed')}</th><th>{L('需求交付日期', 'Request delivery')}</th><th>{L('是否同意', 'Decision')}</th></tr></thead>
        <tbody>{orders.map(o => <tr key={o.id} className={o.pending ? 'dirty' : ''}><td><strong>{o.chassis}</strong></td><td>{o.dealer}</td><td>{o.customer}</td><td>{o.modelYear} {o.model}</td><td>{day(o.receivedAt)}</td><td>{day(o.signedAt) || L('未签', 'No')}</td><td><strong>{day(o.requestDate)}</strong></td><td>{decisionCell(o)}</td></tr>)}
          {!orders.length && <tr><td colSpan={8} className="dc-empty">{data ? L('没有符合的订单', 'Nothing here') : L('正在读取…（第一次可能要一分钟）', 'Loading…')}</td></tr>}</tbody></table></div></div>}

    {tab === 'sap' && <div className="dc-card"><div className="dc-title">{group === 'all' ? L('全部', 'All') : GROUPS[group]?.[zh ? 0 : 1]} · {L('没有可用 Production order 的车', 'vans without a usable production order')} <span>{sap.length}</span></div>
      <div className="dc-scroll wb-scroll"><table><thead><tr><th>{L('车架号', 'Chassis')}</th><th>{L('阶段', 'Stage')}</th><th>{L('问题', 'Problem')}</th><th>{L('SAP 订单', 'SAP order')}</th><th>{L('MRP 开始 → 完成', 'MRP start → finish')}</th><th>{L('集装箱', 'Container')}</th><th>{L('船名航次', 'Vessel / voyage')}</th><th>{L('墨尔本 ETA', 'Melbourne ETA')}</th><th>{L('到港情况', 'Port')}</th><th>Dealer</th><th>{L('客户', 'Customer')}</th></tr></thead>
        <tbody>{sap.map(x => <tr key={x.id}><td><strong>{x.chassis}</strong></td><td>{GROUPS[x.group]?.[zh ? 0 : 1] || x.group}</td><td>{problem(x)}</td>
          <td>{x.orderNumber ? `${x.orderType === 'production' ? 'Production' : 'Plan'} ${x.orderNumber}` : '—'}</td><td>{x.orderNumber ? `${day(x.mrpStart) || '2050'} → ${day(x.mrpFinish) || '2050'}` : '—'}</td>
          <td>{x.container || '—'}</td><td>{x.voyage || '—'}</td><td><strong>{day(x.eta) || '—'}</strong></td><td>{x.port ? <span className={`wb-tag ${x.port.code === 'overdue' ? 'red' : x.port.code === 'onWater' ? 'blue' : x.port.code === 'unknown' || x.port.code === 'none' ? 'grey' : 'green'}`}>{zh ? x.port.zh : x.port.en}</span> : <span className="dim">{L('没有 Shipment 记录', 'No shipment record')}</span>}</td>
          <td>{x.dealer}</td><td>{x.customer}</td></tr>)}
          {!sap.length && <tr><td colSpan={11} className="dc-empty">{data ? L('这一段没有待办', 'Nothing to do here') : L('正在读取…（第一次可能要一分钟）', 'Loading…')}</td></tr>}</tbody></table></div></div>}

    {tab === 'customers' && <div className="dc-card"><div className="dc-title">{L('客户名变更记录', 'Customer-name changes')} <span>{changes.length}</span></div>
      <div className="dc-scroll wb-scroll"><table><thead><tr><th>{L('时间', 'Time')}</th><th>{L('车架号', 'Chassis')}</th><th>Dealer</th><th>{L('来源', 'Source')}</th><th className="wide">{L('客户名', 'Customer')}</th><th>{L('排产表现在显示', 'Shown on schedule')}</th></tr></thead>
        <tbody>{changes.map(x => <tr key={x.id}><td>{time(x.at) || day(x.date)}</td><td><strong>{x.chassis}</strong></td><td>{x.dealer}{x.own && <span className="wb-tag grey" style={{ marginLeft: 6 }}>{L('直营', 'Own')}</span>}</td>
          <td><span className={`wb-tag ${x.source === 'commerce' ? 'blue' : x.source === 'portal' ? 'green' : 'grey'}`}>{x.source === 'commerce' ? 'SAP Commerce' : x.source === 'portal' ? 'Dealer Portal' : L('Orderdesk 手改', 'Orderdesk')}</span></td>
          <td className="wide"><span className="dc-before">{x.before || '—'}</span><ArrowRight size={13}/><strong>{x.after || '—'}</strong></td><td>{x.shown}</td></tr>)}
          {!changes.length && <tr><td colSpan={6} className="dc-empty">{data ? L('这段时间没有变更', 'No changes') : L('正在读取…', 'Loading…')}</td></tr>}</tbody></table></div></div>}
  </section>;
}
