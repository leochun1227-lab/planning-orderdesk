// Orderdesk → Dealer Portal /schedule: a header button on the 排产表 page. Opens what a write would change (GET
// /api/portal-schedule, read-only) and writes it (POST). Automatic writes run after the 07:00 / 22:00 overwrite.
import { useState } from 'react';
import { readApiResponse } from '../../lib/api-response.mjs';
import { Check, RefreshCw, UploadCloud, AlertTriangle } from 'lucide-react';
import './orderlist-sync.css';

type Example = { chassis: string; before: string; after: string };
type Payload = { enabled: boolean; configured: boolean; notReady: string[]; sapAt: string; before: { vans: number };
  summary: { vans: number; slotsDropped: number; newVans: number; auEnd: number; keptForecast: number; noForecast: number; shipEta: number; salesOrder: number; productionOrder: number; vin: number; keptNotInOrderdesk: number; cancelledDropped: number; droppedFields: Record<string, number> };
  diff: { added: string[]; removed: string[]; changed: Record<string, number>; examples: Record<string, Example[]>; reordered?: boolean };
  last: { at: string; by: string; trigger: string; vans: number; added: number; removed: number } | null };
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';

export default function PortalScheduleSync({ zh }: { zh: boolean }) {
  const L = (a: string, b: string) => zh ? a : b;
  const [open, setOpen] = useState(false), [data, setData] = useState<Payload | null>(null), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  async function load() {
    setBusy(true); setError('');
    try { const r = await fetch('/api/portal-schedule', { cache: 'no-store' }); const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error'); setData(b); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  async function write() {
    if (!data || !window.confirm(L(`把 Orderdesk 的结果写入 Dealer Portal 的 schedule？共 ${data.summary.vans + data.summary.keptNotInOrderdesk} 台车（写入前会自动备份原来的 schedule）。`, 'Write Orderdesk\'s results into the Dealer Portal /schedule? (the current one is backed up first)'))) return;
    setBusy(true); setError(''); setNotice('');
    try { const r = await fetch('/api/portal-schedule', { method: 'POST' }); const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error');
      setNotice(b.written ? L(`已写入 ${b.vans} 台`, `Written: ${b.vans} vans`) : L(`没有写入：${b.skipped}`, `Not written: ${b.skipped}`)); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  }
  const s = data?.summary, d = data?.diff;
  const fields = d ? Object.entries(d.changed).sort((a, z) => z[1] - a[1]) : [];
  return <>
    <button type="button" className="os-open" onClick={() => { setOpen(true); if (!data) void load(); }}><UploadCloud size={18}/>{L('写入 Dealer Portal', 'Dealer Portal schedule')}</button>
    {open && <div className="os-backdrop" onClick={e => { if (e.target === e.currentTarget) setOpen(false); }}>
      <section className="os-dialog" role="dialog" aria-label="Dealer Portal schedule">
        <header className="os-head"><div><h2>{L('Orderdesk → Dealer Portal schedule', 'Orderdesk → Dealer Portal schedule')}</h2>
          <p>{L('一车一行（不留空位），按预计生产日期（澳洲下线）从早到晚排，同一天按产线顺序，没有日期的在最后。预计生产日期 = 产线澳洲下线；Regent Production = Regent 生产；Shipment = 未到港的船期 ETA；Sales Order / Production Order 来自 SAP。Excel 划掉的字段删除；Excel 没列、Portal 还在读的（BOM Number、PO Number 等）保留原值不更新；dealerprice、hotdip 删除。Vin Number = SAP 的真实 VIN。', 'One row per van. Forecast Production Date = line AU finish; SAP Sales / Production Order; old fields the Portal still reads are kept unchanged.')}</p></div>
          <button className="ra-btn" onClick={() => setOpen(false)}>×</button></header>
        {error && <div role="alert" className="message error"><AlertTriangle size={18}/>{error}</div>}
        {notice && <div role="status" className="message success"><Check size={18}/><span>{notice}</span></div>}
        {data && !data.enabled && <div role="alert" className="message error"><AlertTriangle size={18}/>{data.configured ? L('写入未开启（Render 环境变量 PORTAL_SCHEDULE_SYNC=on）。下面只是预览。', 'Writing is off (PORTAL_SCHEDULE_SYNC=on). Preview only.') : L('还没有 Dealer Portal Firebase 的写入凭证（Render 环境变量 PORTAL_FIREBASE_SERVICE_ACCOUNT），下面只是预览。', 'No Portal Firebase credential yet (PORTAL_FIREBASE_SERVICE_ACCOUNT). Preview only.')}</div>}
        {data?.notReady?.length ? <div role="alert" className="message error"><AlertTriangle size={18}/>{L(`产线数据源还没读好（${data.notReady.join('、')}），现在不能写入`, `Sources not ready: ${data.notReady.join(', ')}`)}</div> : null}
        {s && d ? <div className="os-scroll" style={{ padding: '10px 14px' }}>
          <p>{L(`现在 Portal 里 ${data!.before.vans} 台 → 写入后 ${s.vans + s.keptNotInOrderdesk} 台：Orderdesk 排产表 ${s.vans} 台（新增 ${d.added.length}），Orderdesk 没有、原样保留 ${s.keptNotInOrderdesk} 台，已取消删除 ${s.cancelledDropped} 台；去掉空位 ${s.slotsDropped} 行。`, `${data!.before.vans} → ${s.vans + s.keptNotInOrderdesk} vans`)}</p>
          <p>{L(`预计生产日期：产线 ${s.auEnd} 台，已完工保留原值 ${s.keptForecast} 台，没有日期 ${s.noForecast} 台。船期 ETA ${s.shipEta} 台。SAP：Sales Order ${s.salesOrder} 台，Production Order ${s.productionOrder} 台，Vin Number（SAP）${s.vin} 台。`, `Forecast: line ${s.auEnd}, kept ${s.keptForecast}, none ${s.noForecast}.`)}</p>
          <table><thead><tr><th>{L('字段', 'Field')}</th><th>{L('变化台数', 'Changed')}</th><th>{L('例子（原 → 新）', 'Examples (before → after)')}</th></tr></thead>
            <tbody>{fields.map(([f, n]) => <tr key={f}><td><strong>{f}</strong></td><td className="num">{n}</td>
              <td className="dim">{(d.examples[f] || []).slice(0, 3).map(x => `${x.chassis}: ${x.before || '（空）'} → ${x.after || '（空）'}`).join('；')}</td></tr>)}</tbody></table>
        </div> : <div className="os-empty">{busy ? L('正在读取 Dealer Portal schedule 和产线…', 'Loading…') : ''}</div>}
        <footer className="os-foot">
          {data?.last && <span className="os-last">{L(`上次写入：${time(data.last.at)} · ${data.last.by} · ${data.last.vans} 台`, `Last write: ${time(data.last.at)} · ${data.last.vans}`)}</span>}
          <span className="os-spacer"/>
          <button className="ra-btn" disabled={busy} onClick={() => void load()}><RefreshCw size={15}/>{L('重新计算', 'Recompute')}</button>
          <button className="ra-btn primary" disabled={busy || !data?.enabled || Boolean(data?.notReady?.length)} onClick={() => void write()}><Check size={15}/>{L('写入 Dealer Portal', 'Write to Dealer Portal')}</button>
        </footer>
      </section>
    </div>}
  </>;
}
