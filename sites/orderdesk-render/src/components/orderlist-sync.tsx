// 产线顺序 → 排产表 · Orderlist: a header button on the schedule page that opens the difference analysis
// (GET /api/orderlist-sync), the Excel download, the overwrite and the undo of the last overwrite.
import { useState } from 'react';
import { readApiResponse } from '../../lib/api-response.mjs';
import { ArrowDownToLine, ArrowRight, Check, GitCompareArrows, RefreshCw, Undo2, X, AlertTriangle } from 'lucide-react';
import './orderlist-sync.css';

type Move = { sequence: number; chassis: string; group: string; stage: string; dealer: string; model: string; customer: string; from: number; to: number; before: string; after: string; days: number | null; auEnd: string };
type Group = { group: string; zh: string; cars: number; moved: number; earlier: number; later: number; sameWeek: number; avgDays: number };
type Last = { id: string; at: string; by: string; moved: number; undoneAt?: string; undoneBy?: string } | null;
type Payload = { token: string; revision: number; rows: Move[]; lineOnly: any[]; stay: any[]; last: Last;
  summary: { lineCars: number; matched: number; moved: number; unchanged: number; earlier: number; later: number; sameWeek: number; firstRow: number; lastRow: number; lineOnly: number; stay: number; pool: number; groups: Group[] } };
const EN: Record<string, string> = { transport: 'Transport', au: 'AU production', sea: 'At sea', cn: 'China production', locked: 'Locked line', rolling: 'Rolling line', customers: 'Order pool', processing: 'Processing', later: 'Later' };
const day = (v?: string) => v && /^\d{4}-\d{2}-\d{2}/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(2, 4)}` : '—';
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';

export default function OrderlistSync({ zh, onChanged }: { zh: boolean; onChanged: () => void }) {
  const L = (a: string, b: string) => zh ? a : b;
  const [open, setOpen] = useState(false), [data, setData] = useState<Payload | null>(null), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [group, setGroup] = useState(''), [onlyMoved, setOnlyMoved] = useState(true);

  async function load(refresh = false) {
    setBusy(true); setError('');
    try { const r = await fetch('/api/orderlist-sync' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' }); const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error'); setData(b); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  async function post(path: string, body: any, done: string) {
    setBusy(true); setError(''); setNotice('');
    try { const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error'); setNotice(done); onChanged(); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  }
  const apply = () => { if (data && window.confirm(L(`按产线顺序覆盖排产表？${data.summary.moved} 台车的 Orderlist 行和预计生产日期会改变（可撤回上一次覆盖）。`, `Overwrite the Orderlist in production-line order? ${data.summary.moved} vehicles change row and forecast date (the last overwrite can be undone).`))) void post('/api/orderlist-sync/apply', { token: data.token }, L(`已覆盖：${data.summary.moved} 台车按产线顺序重新排行`, `Done: ${data.summary.moved} vehicles re-ordered`)); };
  const undo = () => { if (window.confirm(L('撤回上一次覆盖，所有车回到原来的 Orderlist 行？', 'Undo the last overwrite?'))) void post('/api/orderlist-sync/undo', {}, L('已撤回上一次覆盖', 'Last overwrite undone')); };

  const s = data?.summary, last = data?.last;
  const rows = (data?.rows || []).filter(r => (!group || r.group === group) && (!onlyMoved || r.from !== r.to));
  return <>
    <button type="button" className="os-open" onClick={() => { setOpen(true); if (!data) void load(); }}><GitCompareArrows size={18}/>{L('按产线顺序覆盖', 'Production-line order')}</button>
    {open && <div className="os-backdrop" onClick={e => { if (e.target === e.currentTarget) setOpen(false); }}>
      <section className="os-dialog" role="dialog" aria-label={L('产线顺序 → Orderlist', 'Production line → Orderlist')}>
        <header className="os-head">
          <div><h2>{L('产线顺序 → 排产表 · Orderlist', 'Production-line order → Orderlist')}</h2>
            <p>{L('产线上已排产、有 Orderlist 行的在排 Towable 订单按产线顺序（Transport → 澳洲 → 海运 → 国内 → 锁定线 / 滚动线）重新占用它们现在的行；订单池、处理中、后续排产，已完成 / 已取消，空 Dealer 位和产线上没有的车都不动。预计生产 = 新行在 Calendar 里对应的周。',
              'Scheduled active Towable orders on the line (Transport → locked / rolling) take the rows they already occupy again, in line order. Order pool, processing and later, completed / cancelled orders, empty dealer slots and vehicles not on the line keep their rows. Forecast = the Calendar week of the new row.')}</p></div>
          <button className="icon-button" aria-label="close" onClick={() => setOpen(false)}><X size={18}/></button>
        </header>
        {error && <div role="alert" className="message error"><AlertTriangle size={18}/><span>{error}</span></div>}
        {notice && <div role="status" className="message success"><Check size={18}/><span>{notice}</span></div>}
        {s ? <>
          <div className="os-stats">
            <div><b>{s.matched}</b><span>{L('参与排序', 'In scope')}</span></div>
            <div className="warn"><b>{s.moved}</b><span>{L('行号会变', 'Row changes')}</span></div>
            <div className="good"><b>{s.earlier}</b><span>{L('预计生产提前', 'Earlier')}</span></div>
            <div className="bad"><b>{s.later}</b><span>{L('预计生产推后', 'Later')}</span></div>
            <div><b>{s.sameWeek}</b><span>{L('同一周', 'Same week')}</span></div>
            <div className="muted"><b>{s.lineOnly}</b><span>{L('产线有·Orderlist 无', 'Line only')}</span></div>
            <div className="muted" title={L(`订单池 / 处理中 / 后续 ${s.pool ?? 0} · 产线上没有 ${s.stay - (s.pool ?? 0)}`, '')}><b>{s.stay}</b><span>{L('保持原行', 'Keep their rows')}</span></div>
          </div>
          <div className="os-groups">
            <button className={!group ? 'selected' : ''} onClick={() => setGroup('')}>{L('全部', 'All')} <b>{s.matched}</b></button>
            {s.groups.map(g => <button key={g.group} className={group === g.group ? 'selected' : ''} onClick={() => setGroup(g.group)} title={L(`提前 ${g.earlier} · 推后 ${g.later} · 平均 ${g.avgDays} 天`, `earlier ${g.earlier} · later ${g.later} · avg ${g.avgDays} d`)}>{zh ? g.zh : EN[g.group] || g.group} <b>{g.cars}</b><i className={g.avgDays < 0 ? 'good' : g.avgDays > 0 ? 'bad' : ''}>{g.avgDays > 0 ? '+' : ''}{g.avgDays}{L('天', 'd')}</i></button>)}
            <label><input type="checkbox" checked={onlyMoved} onChange={e => setOnlyMoved(e.target.checked)}/>{L('只看行号变化的', 'Changed rows only')}</label>
          </div>
          <div className="os-scroll"><table><thead><tr>
            <th>#</th><th>{L('车架号', 'Chassis')}</th><th>{L('产线', 'Line group')}</th><th>{L('状态', 'Stage')}</th><th>Dealer</th><th>{L('车型', 'Model')}</th>
            <th>{L('Orderlist 行', 'Row')}</th><th>{L('预计生产', 'Forecast')}</th><th>{L('变化', 'Change')}</th><th>{L('产线预计下线', 'Line AU finish')}</th>
          </tr></thead><tbody>{rows.slice(0, 2500).map(r => <tr key={r.chassis}>
            <td className="num">{r.sequence}</td><td><strong>{r.chassis}</strong></td><td>{zh ? ({ transport: 'Transport', au: '澳洲生产', sea: '海运', cn: '国内生产', locked: '锁定线', rolling: '滚动线', customers: '订单池', processing: '处理中', later: '后续' } as Record<string, string>)[r.group] : EN[r.group]}</td>
            <td className="dim">{r.stage}</td><td>{r.dealer}</td><td>{r.model}</td>
            <td className="num">{r.from === r.to ? r.from : <>{r.from}<ArrowRight size={12}/>{r.to}</>}</td>
            <td>{r.before === r.after ? day(r.after) : <>{day(r.before)}<ArrowRight size={12}/>{day(r.after)}</>}</td>
            <td className={`num ${r.days && r.days < 0 ? 'good' : r.days && r.days > 0 ? 'bad' : ''}`}>{r.days ? `${r.days > 0 ? '+' : ''}${r.days}${L('天', 'd')}` : '—'}</td>
            <td>{day(r.auEnd)}</td></tr>)}
            {!rows.length && <tr><td colSpan={10} className="os-empty">{L('没有差异', 'No differences')}</td></tr>}</tbody></table></div>
        </> : <div className="os-empty">{busy ? L('正在计算产线顺序…（第一次约需 1 分钟）', 'Computing the production line…') : ''}</div>}
        <footer className="os-foot">
          {last && <span className="os-last">{last.undoneAt ? L(`上次覆盖 ${time(last.at)} 已于 ${time(last.undoneAt)} 撤回`, `Last overwrite ${time(last.at)} undone ${time(last.undoneAt)}`) : L(`上次覆盖：${time(last.at)} · ${last.by} · ${last.moved} 台`, `Last overwrite: ${time(last.at)} · ${last.by} · ${last.moved}`)}</span>}
          <span className="os-spacer"/>
          <button className="ra-btn" disabled={busy} onClick={() => void load(true)}><RefreshCw size={15}/>{L('重新计算', 'Recompute')}</button>
          <a className={`ra-btn ${!data ? 'disabled' : ''}`} href="/api/orderlist-sync/report.xlsx"><ArrowDownToLine size={15}/>{L('差异分析 Excel', 'Difference analysis (Excel)')}</a>
          {last && !last.undoneAt && <button className="ra-btn" disabled={busy} onClick={undo}><Undo2 size={15}/>{L('撤回上次覆盖', 'Undo last overwrite')}</button>}
          <button className="ra-btn primary" disabled={busy || !s?.moved} onClick={apply}><Check size={15}/>{L(`覆盖 Orderlist（${s?.moved ?? 0} 台）`, `Overwrite Orderlist (${s?.moved ?? 0})`)}</button>
        </footer>
      </section>
    </div>}
  </>;
}
