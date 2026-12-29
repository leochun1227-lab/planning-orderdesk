import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw, Search, X } from 'lucide-react';
import { readApiResponse } from '../../lib/api-response.mjs';
import TowablePlanner, {type TowablePlan} from './towable-planner';
import './monthly-schedule.css';

type Vehicle = {
  chassis: string; model: string; dealer: string; kind: string; status: string;
  location: string; finishDate: string; actualDate: string; dispatchDate: string;
  finished: boolean; matched: boolean; carryover: boolean;
  pick?: {reason:'customer'|'stock'|'dealer'|'fill'; orderType:'customer'|'stock'; modelGroup:string; eta:string; arrived:boolean};
};
type Month = {
  month: string; source: 'dispatch' | 'saved' | 'suggestion' | 'line';
  target: number; cn: number | null; lines: Record<string, number>; vehicles: Vehicle[];
  towable?: TowablePlan;
};
type Schedule = { today: string; version: number; savedAt: string | null; months: Month[] };
type Filter = 'all' | 'remaining' | 'finished' | 'carry' | 'unmatched' | 'customer' | 'stock' | 'fill';

const number = (n: number) => n.toLocaleString('en-AU');
const day = (s: string) => /^\d{4}-\d\d-\d\d/.test(s) ? s.slice(0,10).split('-').reverse().join('/') : '—';
function monthName(ym: string, zh: boolean) {
  return zh ? ym.slice(0,4)+' 年 '+Number(ym.slice(5))+' 月'
    : new Date(ym+'-01T00:00Z').toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'});
}
const norm = (s: string) => s.toLowerCase().replace(/[\s-]/g, '');
const finished = (vehicles: Vehicle[]) => vehicles.filter(v => v.finished).length;

function MonthView({plan,savedAt,zh,onSchedule,onDirty}: {
  plan:Month; savedAt:string|null; zh:boolean; onSchedule:(data:Schedule)=>void; onDirty:(dirty:boolean)=>void;
}) {
  const [query, search] = useState('');
  const [filter, select] = useState<Filter>('all');
  const [line, setLine] = useState('');
  const {target, vehicles, lines, source} = plan;
  const description = {
    dispatch: zh ? '下线计划清单' : 'Dispatch roster',
    saved: zh ? '已保存的生产计划' : 'Saved production plan',
    suggestion: zh ? '全厂产量采用建议值' : 'Suggested plant target',
    line: zh ? '产线排程' : 'Production line',
  }[source];
  const done = finished(vehicles);
  const remaining = Math.max(0, target - done);
  const unassigned = target - vehicles.length;
  const percent = target > 0 ? done / target * 100 : null;
  const carry = vehicles.filter(v => v.carryover).length;
  const unmatched = vehicles.filter(v => !v.matched).length;
  const measures = [
    [zh ? '计划下线' : 'Planned', target],
    [zh ? '已完成' : 'Finished', done],
    [zh ? '距目标剩余' : 'To target', remaining],
    [zh ? '已排车辆' : 'Assigned', vehicles.length],
    [unassigned < 0 ? (zh ? '超出目标' : 'Above plan') : (zh ? '待排空位' : 'Open slots'), Math.abs(unassigned)],
  ] as const;
  const updated = source === 'saved' && savedAt && Number.isFinite(Date.parse(savedAt))
    ? new Date(savedAt).toLocaleString('en-AU', {timeZone:'Australia/Sydney', day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit', hour12:false}) : '';
  const kinds = [...new Set([...Object.keys(lines), ...vehicles.map(v => v.kind)])];
  const counts = new Map(kinds.map(k => [k, vehicles.filter(v => v.kind === k).length]));
  const mixChanged = kinds.some(k => counts.get(k) !== lines[k]);
  const key = norm(query);
  const reasons = {customer:'Customer',stock:zh?'Stock · 车系':'Stock · Range',
    dealer:zh?'Stock · 门店':'Stock · Dealer',fill:zh?'Stock · 顺延补位':'Stock · Auto-fill'};
  const columns = zh ? ['底盘号','进度','车型','经销商','生产状态','当前位置','预计下线','实际下线','澳洲发运'] :
    ['Chassis','Progress','Model','Dealer','Production status','Location','Forecast finish','Actual finish','AU dispatch'];
  if (plan.towable) columns.splice(4,0,zh?'排入原因':'Selection', 'ETA');
  const pool = vehicles.filter(v => (!line || v.kind === line) && (!key ||
    [v.chassis, v.dealer, v.model, v.location, v.status, v.dispatchDate,
      v.pick?.modelGroup, v.pick?.eta, v.pick && reasons[v.pick.reason],
      v.dispatchDate && day(v.dispatchDate), v.dispatchDate && 'Dispatched 已发运'].some(s => norm(s || '').includes(key))));
  const filters: [Filter, string, (v: Vehicle) => boolean][] = [
    ['all', zh ? '全部' : 'All', () => true],
    ['remaining', zh ? '剩余' : 'Remaining', v => !v.finished],
    ['finished', 'Finished', v => v.finished],
  ];
  if (plan.towable) filters.push(['customer','Customer',v => v.pick?.orderType === 'customer'],
    ['stock','Stock',v => v.pick?.orderType === 'stock'],['fill',zh?'顺延补位':'Auto-fill',v => v.pick?.reason === 'fill']);
  if (carry) filters.push(['carry', zh ? '12 月清单' : 'December list', v => v.carryover]);
  if (unmatched) filters.push(['unmatched', zh ? '待核对' : 'Unmatched', v => !v.matched]);
  const current = filters.find(([id]) => id === filter) ?? filters[0];
  const visible = pool.filter(current[2]);
  const clear = () => { search(''); setLine(''); select('all'); };

  return <>
    <section className="ms-summary" aria-label={zh ? '本月进度' : 'Monthly progress'}>
      <div className="ms-source">
        <strong>{description}</strong>{updated && <span>{updated}</span>}
        {plan.cn != null && <span>{zh ? '国内发运 ' : 'CN dispatches '}{number(plan.cn)}{zh && ' 台'}</span>}
        <span className="ms-lines">
          <span>{mixChanged ? (zh ? '已排 / 目标' : 'Assigned / target') : (zh ? '排程分布' : 'Assigned')}</span>
          {kinds.map(k => <span key={k} className={counts.get(k) !== lines[k] ? 'ms-changed' : ''}>
            {k} <b>{number(counts.get(k) ?? 0)}{mixChanged && ' / '+(lines[k] == null ? '—' : number(lines[k]))}</b>
          </span>)}
        </span>
      </div>
      <dl>{measures.map(([label,n]) => <div key={label}><dt>{label}</dt><dd>{number(n)}</dd></div>)}</dl>
      <div className="ms-progress">
        <span>{zh ? '完成率' : 'Progress'}</span>
        <progress max={100} value={Math.min(100, percent ?? 0)} aria-label={zh ? '完成率' : 'Progress'}/>
        <b>{percent == null ? '—' : percent.toFixed(1)+'%'}</b>
      </div>
      {source !== 'dispatch' && <p className="ms-hint">{zh ?
        '按全厂目标排车。SRM、SRV 按已订上线周加 25 个自然日计算下线日，余下名额分给 Towable。' :
        'The plant total sets capacity. SRM and SRV finish 25 calendar days after their booked starts. Towables take the remaining places.'}</p>}
      <p className="ms-hint">{zh ?
        '进度按 Orderdesk 的 Finished 统计。SRM、SRV 以 Dealer Portal 的有效 PGI 确认发运，Towable 以 SAP PGI 确认。已发运（Dispatched）的车辆标记为 Finished。' :
        'Progress counts orders marked Finished. A valid Dealer Portal PGI for SRM and SRV or SAP PGI for Towables confirms AU dispatch (Dispatched) and sets Finished.'}</p>
      {(carry > 0 || unmatched > 0 || unassigned !== 0) && <div className="ms-notes">
        {carry > 0 && <span>{zh ? '本月已排车辆中有 '+number(carry)+' 台也在 12 月清单内。' : number(carry)+' assigned vehicles also appear on the December roster.'}</span>}
        {unmatched > 0 && <span>{zh ? number(unmatched)+' 台未匹配到系统记录，需核对完成状态。' : 'Verify the status of '+number(unmatched)+' unmatched vehicles.'}</span>}
        {unassigned !== 0 && <span>{zh ? '剩余清单只列已排车辆。' : 'Remaining only lists assigned vehicles.'}</span>}
      </div>}
    </section>
    {plan.towable && <TowablePlanner month={plan.month} plan={plan.towable} zh={zh} onSchedule={onSchedule} onDirty={onDirty}/>}
    <section className="ms-roster">
      <div className="ms-tools">
        <div className="ms-toggle" role="group" aria-label={zh ? '筛选车辆' : 'Filter vehicles'}>
          {filters.map(([id, name, check]) =>
            <button key={id} aria-pressed={current[0] === id} onClick={() => select(id)}>{name} <b>{number(pool.filter(check).length)}</b></button>)}
        </div>
        <select value={line} aria-label={zh ? '产线' : 'Line'} onChange={e => setLine(e.target.value)}>
          <option value="">{zh ? '全部产线' : 'All lines'}</option>
          {kinds.map(k => <option key={k}>{k}</option>)}
        </select>
        <div className="ms-find"><Search size={16} aria-hidden/>
          <input aria-label={zh ? '搜索车辆' : 'Search vehicles'} placeholder={zh ? '底盘号、车型、经销商…' : 'Chassis, model, dealer…'}
            value={query} onChange={e => search(e.target.value)}/>
          {query && <button onClick={() => search('')} aria-label={zh ? '清除搜索' : 'Clear search'}><X size={15}/></button>}
        </div>
      </div>
      <div className="ms-scroll" tabIndex={0} role="region" aria-label={zh ? '车辆清单' : 'Vehicle roster'}>
        <table>
          <thead><tr>{columns
            .map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
          {kinds.map(k => {
            const subset = visible.filter(v => v.kind === k);
            if (!subset.length) return null;
            const group = vehicles.filter(v => v.kind === k);
            return <tbody key={k}>
              <tr className="ms-group"><th scope="rowgroup" colSpan={columns.length}><div>
                <strong>{k}</strong>
                <span>{zh ? '显示 ' : 'Showing '}{number(subset.length)} / {number(group.length)}</span>
                <span>{zh ? '已完成 ' : 'Finished '}{number(finished(group))}</span>
                <span>{zh ? '计划 ' : 'Planned '}{lines[k] == null ? '—' : number(lines[k])}</span>
              </div></th></tr>
              {subset.map(v => <tr key={v.chassis}>
                <th scope="row">{v.chassis}</th>
                <td>
                  <span className={'ms-status '+(v.finished ? 'ms-finished' : !v.matched ? 'ms-unknown' : '')}>
                    {v.finished ? 'Finished' : !v.matched ? (zh ? '待核对' : 'Unmatched') : (zh ? '未完成' : 'Remaining')}
                  </span>
                  {v.carryover && <span className="ms-carry">{zh ? '12 月清单' : 'December list'}</span>}
                </td>
                <td>{v.model || '—'}{v.pick && <small className="ms-model-year">{v.pick.modelGroup}</small>}</td><td>{v.dealer || '—'}</td>
                {plan.towable && <>
                  <td>{v.pick ? reasons[v.pick.reason] : '—'}</td>
                  <td>{v.pick?.arrived ? (zh ? '已到澳' : 'Arrived') : day(v.pick?.eta || '')}</td>
                </>}
                <td>{v.status || '—'}</td><td>{v.location || '—'}</td>
                <td>{day(v.finishDate)}</td><td>{day(v.actualDate)}</td>
                <td>{v.dispatchDate ? <>
                  <time dateTime={v.dispatchDate}>{day(v.dispatchDate)}</time>{' '}
                  <span className="ms-status ms-finished">{zh ? '已发运' : 'Dispatched'}</span>
                </> : '—'}</td>
              </tr>)}
            </tbody>;
          })}
        </table>
        {!visible.length && <div className="ms-empty">
          {vehicles.length ? (zh ? '没有符合条件的车辆。' : 'No vehicles match these filters.') : (zh ? '本月暂未排车。' : 'No vehicles assigned yet.')}
          {(line || query || current[0] !== 'all') && <button onClick={clear}>{zh ? '清除筛选' : 'Clear filters'}</button>}
        </div>}
      </div>
      <footer><span role="status">{zh ? '显示 ' : 'Showing '}{number(visible.length)} / {number(vehicles.length)}{zh ? ' 台' : ' vehicles'}</span>
        <span>{zh ? '实际下线取最近一次进入 Transport 的日期，澳洲发运取 PGI 日期。仅进入 Transport 时状态为 Ready for Dispatch，仍计入剩余。' : 'Actual finish uses the latest Transport entry. AU dispatch uses the PGI date. Transport alone means Ready for Dispatch and still counts as remaining.'}</span>
      </footer>
    </section>
  </>;
}

export default function MonthlyScheduleView({zh, revision}: {zh:boolean; revision?:number}) {
  const [shared, setData] = useState<Schedule | null>(null);
  const [preview, setPreview] = useState<Schedule | null>(null);
  const [dirty, setDirty] = useState(false);
  const data = preview ?? shared;
  function onSchedule(result:Schedule) {
    if (result.months.some(m => m.towable?.preview)) return setPreview(result);
    setData(result);
    setPreview(null);
  }
  const [month, select] = useState('');
  const [attempt, reload] = useState(0);
  // Shared production targets may change independently of the order revision.
  const [visit, revisit] = useState(0);
  useEffect(() => {
    const onFocus = () => { if (!document.hidden) revisit(n => n+1); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  const lastAttempt = useRef(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (dirty) { setBusy(false); return; }
    const controller = new AbortController();
    const signal = controller.signal;
    const force = lastAttempt.current !== attempt;
    lastAttempt.current = attempt;
    setBusy(true);
    setError(false);
    void (async () => {
      try {
        const r = await fetch('/api/monthly-schedule'+(force ? '?refresh=1' : ''), { cache:'no-store', signal });
        const result: Schedule = await readApiResponse(r);
        if (!r.ok || !Array.isArray(result?.months)) throw new Error('Unavailable');
        if (!signal.aborted) setData(result);
      } catch { if (!signal.aborted) setError(true); }
      finally { if (!signal.aborted) setBusy(false); }
    })();
    return () => controller.abort();
  }, [attempt, revision, visit, dirty]);
  const active = data?.months.find(m => m.month === month)
    ?? data?.months.find(m => m.month === data.today.slice(0,7))
    ?? data?.months.find(m => m.month === '2026-12') ?? data?.months[0];
  function switchMonth(next:string) {
    if (next === active?.month) return;
    if (dirty && !window.confirm(zh ? '切换月份会放弃未保存的 Towable 调整。继续切换？' : 'Discard unsaved Towable changes and switch months?')) return;
    setPreview(null);
    setDirty(false);
    select(next);
  }
  return <div className="ms-view" aria-busy={busy}>
    <div className="ms-toolbar">
      {data?.months.length ? <div className="ms-toggle" role="group" aria-label={zh ? '排程月份' : 'Schedule month'}>
        {data.months.map(m => <button key={m.month} onClick={() => switchMonth(m.month)}
          aria-pressed={m.month === active?.month}>{monthName(m.month,zh)}</button>)}
      </div> : null}
      <a href="#production-planning">{zh ? '生产计划' : 'Production Planning'} <ArrowUpRight size={15}/></a>
      <a style={{marginLeft:0}} href="#production-line">{zh ? '产线' : 'Production line'} <ArrowUpRight size={15}/></a>
      {data?.today && <span>{zh ? '截至 ' : 'As of '}{day(data.today)}</span>}
      <button className="ms-reload" disabled={busy || dirty} onClick={() => reload(n => n+1)}>
        <RefreshCw size={15}/>{busy ? (zh ? '读取中…' : 'Loading…') : (zh ? '刷新' : 'Refresh')}
      </button>
    </div>
    {error && <p className="ms-notes" role="alert">{data
      ? (zh ? '更新失败，当前显示上次读取的排程。' : 'Refresh failed. Showing the last available schedule.')
      : (zh ? '排程暂时无法读取，请刷新重试。' : 'Schedule unavailable. Please refresh to retry.')}</p>}
    {active ? <MonthView key={active.month} plan={active} savedAt={data?.savedAt ?? null} zh={zh} onSchedule={onSchedule} onDirty={setDirty}/>
      : !error && <p role="status" className="ms-empty">{busy ? (zh ? '正在读取车辆清单…' : 'Loading roster…') :
        (zh ? '暂时没有可用排程。' : 'No schedule available.')}</p>}
  </div>;
}
