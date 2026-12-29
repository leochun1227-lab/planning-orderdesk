import { useEffect, useState } from 'react';
import { ArrowUpRight, RefreshCw, Ship } from 'lucide-react';
import { readApiResponse } from '../../lib/api-response.mjs';
import './production-planning.css';
import { ProductionScenario } from './production-expected';

type Month = {
  month: string; total: number; srv: number; srm: number; towable: number;
  days?: number | null; actual?: number; unavailable?: boolean;
};
type Planning = {
  savedAt?: string;
  today: string; au: Month[]; capacity: Month[]; cn: Month[]; dispatch: Month[];
  cnPending: number; seaDays: number; undated: number | null; cnAvailable: boolean;
  refreshing: boolean; stale: boolean; planAt: string; cnAt: string;
};
const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const count = (n: number) => n.toLocaleString('en-AU');
const stamp = (iso: string) => iso ? new Date(iso).toLocaleString('en-AU', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Australia/Melbourne',
}) : '—';

function Matrix({ title, rows, year, today, daily, zh, cn = false, dispatch = false }: {
  title: string; rows: Month[]; year: string; today: string; daily: boolean; zh: boolean; cn?: boolean; dispatch?: boolean;
}) {
  if (!rows.length) return <p className="pp-empty">{zh ? '暂时没有可用数据' : 'Data unavailable'}</p>;
  const annual = rows.filter(m => m.month.startsWith(year));
  type Metric = 'total' | 'srv' | 'srm' | 'towable' | 'actual' | 'days';
  const metrics: [Metric, string][] = [
    ['total', zh ? '合计' : 'Total'], ['srv', 'SRV'], ['srm', 'SRM'], ['towable', 'Towable'],
  ];
  if (cn) metrics.push(['actual', zh ? '其中已下线' : 'Completed']);
  if (!dispatch && !cn) metrics.push(['days', zh ? '工作日' : 'Working days']);
  const render = (items: Month[], key: Metric) => {
    if (!items.length || items.some(m => m.unavailable || m[key] == null)) return '—';
    const sum = items.reduce((s, m) => s + (m[key] ?? 0), 0);
    if (cn && key !== 'days' && !items.some(m => m.total)) return '—';
    if (key === 'days' || !daily) return count(sum);
    if (items.some(m => !m.days && m.total || cn && !m.total)) return '—';
    const days = items.reduce((s, m) => s + (m.days ?? 0), 0);
    return days ? (sum / days).toFixed(2) : '—';
  };
  return <div className="pp-scroll" tabIndex={0} role="region" aria-label={title}>
    <table aria-label={title}>
      <thead><tr><th scope="col">{daily ? (zh ? '台 / 工作日' : 'Units / day') : (zh ? '台数' : 'Units')}</th>
        {rows.map(({ month }) => {
          const [y, mm] = month.split('-');
          return <th scope="col" key={month} aria-current={today.startsWith(month) ? 'date' : undefined}>
            {zh ? Number(mm) + '月' : months[Number(mm) - 1]}{y !== year && <small>{y}</small>}
          </th>;
        })}
        <th scope="col">{year} {daily ? (zh ? '日均' : 'Avg') : (zh ? '合计' : 'Total')}</th>
      </tr></thead>
      <tbody>{metrics.map(([key, label]) => <tr key={key} className={'pp-' + key}>
        <th scope="row">{label}</th>
        {rows.map(m => <td key={m.month} className={today.startsWith(m.month) ? 'pp-now' : undefined}>{render([m], key)}</td>)}
        <td>{render(annual, key)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export default function ProductionPlanningView({ zh }: { zh: boolean }) {
  const [data, setData] = useState<Planning | null>(null);
  const [daily, setDaily] = useState(false), [line, setLine] = useState(false);
  const [request, setRequest] = useState({force:false}), [busy, setBusy] = useState(true), [error, setError] = useState('');
  useEffect(() => {
    // A new shared revision needs the cached line only. Manual refresh also
    // asks the upstream production feeds for fresh data.
    const onSave = () => setRequest({force:false});
    window.addEventListener('orderdesk-shared-production',onSave);
    return () => window.removeEventListener('orderdesk-shared-production',onSave);
  },[]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(force: boolean, followUp = true) {
      setBusy(true);
      setError('');
      try {
        const r = await fetch('/api/production-planning' + (force ? '?refresh=1' : ''), { cache: 'no-store', signal: controller.signal });
        const body = await readApiResponse(r);
        if (controller.signal.aborted) return;
        if (!r.ok) throw new Error(body.error || 'Production Planning · HTTP ' + r.status);
        setData(body);
        if (body.refreshing && followUp) timer = setTimeout(() => void load(false, false), 6000);
      } catch (e) {
        if (!controller.signal.aborted) setError(String(e instanceof Error ? e.message : e));
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void load(request.force);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request]);

  const year = (data?.au.at(-1) || data?.cn.at(-1))?.month.slice(0, 4) ?? '';
  const auTitle = zh ? '澳洲生产' : 'Australian production';
  const cnTitle = zh ? '国内生产' : 'China production';
  const dispatchTitle = zh ? 'Longtree 预计发运' : 'Estimated Longtree dispatch';
  const unit = zh ? ['澳洲月产量', '澳洲日均产量'] : ['AU monthly units', 'AU daily average'];
  const basis = zh ? ['原计划', '产线产能'] : ['Portal plan', 'Line capacity'];
  const records = <div className="pp" aria-busy={busy}>
    <div className="pp-tools">
      <div className="pp-switch" role="group" aria-label={zh ? '生产单位' : 'Production units'}>
        {unit.map((label, i) => <button key={label} aria-pressed={daily === !!i} onClick={() => setDaily(!!i)}>{label}</button>)}
      </div>
      <span>{year && (zh ? '年度列仅含 ' + year + ' 年 1–12 月' : 'Annual figures include Jan–Dec ' + year + ' only')}</span>
      <a href="https://dealerportal.onrender.com/production-dispatch-plan" target="_blank" rel="noopener noreferrer">Dealer Portal <ArrowUpRight size={14}/></a>
      <button className="pp-refresh" disabled={busy} onClick={() => setRequest({force:true})}><RefreshCw size={14}/>{busy ? (zh ? '读取中…' : 'Loading…') : (zh ? '刷新' : 'Refresh')}</button>
    </div>
    {error && <p role="alert" className="pp-notice">{error}</p>}
    {data && <>
      {data.stale && <p role="status" className="pp-notice">{zh ? '部分来源未能更新，以下为最近一次读取的数据。' : 'Some sources could not be refreshed. Showing the latest available data.'}</p>}
      <section className="pp-card">
        <header><h2><span>AU</span>{auTitle}</h2>
          <div className="pp-switch" role="group" aria-label={zh ? '澳洲数据来源' : 'AU data source'}>
            {basis.map((label, i) => <button key={label} aria-pressed={line === !!i} onClick={() => setLine(!!i)}>{label}</button>)}
          </div>
          <small>{line && data.savedAt ? 'Orderdesk · '+stamp(data.savedAt) : 'Dealer Portal · '+stamp(data.planAt)}</small>
        </header>
        <Matrix title={auTitle} rows={line ? data.capacity : data.au} year={year} today={data.today} daily={daily} zh={zh}/>
        {data.au.some(m => m.unavailable) && <p className="pp-notice">{zh ? '部分月份的计划不完整，或总量小于 SRV 与 SRM 之和。' : 'Some months are incomplete or below the combined SRV and SRM quantity.'}</p>}
        <p className="pp-note">{line && data.savedAt
          ? (zh ? '2027 年 1–7 月采用 Orderdesk 保存的澳洲下线目标，其他月份沿用原产线产能。固定房车排期可能影响各车型的实际分配。' : 'Jan–Jul 2027 uses the saved Orderdesk completion targets. Other months use line capacity. Fixed motorhome bookings may change the assigned mix.')
          : line
          ? (zh ? '按产线每日产能汇总。SRV、SRM 按上线周计，Towable 按下线日计，工作日采用维州工厂日历。' : 'Daily line capacity using VIC workdays. SRV and SRM count by start week, Towable by finish date.')
          : (zh ? '按原计划月份统计，含未配车的 SRV、SRM 车位。Towable = 总量 − SRV − SRM。' : 'Portal plan months include unassigned SRV and SRM slots. Towable = total − SRV − SRM.')}</p>
      </section>
      <section className="pp-card pp-china">
        <header><h2><span>CN</span>{cnTitle}</h2>
          {data.cnAvailable && data.cnPending > 0 && <strong>{zh ? '待定月份 ' + count(data.cnPending) + ' 台' : count(data.cnPending) + ' awaiting a month'}</strong>}
          <small>Longtree · {stamp(data.cnAt)}</small>
        </header>
        <Matrix title={cnTitle} rows={data.cnAvailable ? data.cn : []} year={year} today={data.today} daily={false} zh={zh} cn/>
        <p className="pp-note">{zh ? '仅统计当前产线上的车辆，按国内实际下线、预计下线、计划或推算日期依次取值。未排月份用 — 表示，合计只含已确定月份的车。' : 'Current line only. Uses actual CN finish, then forecast, planned or calculated finish. A dash means no dated records. Undated units are excluded.'}</p>
      </section>
      <details className="pp-card pp-dispatch">
        <summary><Ship size={17}/>{dispatchTitle}<span>{zh ? '海运 ' + data.seaDays + ' 天' : data.seaDays + ' days at sea'}</span></summary>
        <Matrix title={dispatchTitle} rows={data.dispatch} year={year} today={data.today} daily={false} zh={zh} dispatch/>
        <p className="pp-note">{zh ? '按 Dealer Portal 原计划倒推发运月份，独立于国内下线统计。' : 'Dispatch months use the Portal plan and are separate from CN finishes.'}
          {!!data.undated && (zh ? ' 有 ' + data.undated + ' 台缺少发运日期。' : ' Missing dispatch dates for ' + data.undated + ' units.')}</p>
      </details>
    </>}
  </div>;

  return <div className="pp">
    <ProductionScenario zh={zh} daily={daily} setDaily={setDaily}/>
    <details className="pp-live">
      <summary>{zh ? '查看原有年度计划和产线记录' : 'Annual plan and production line records'}</summary>
      {records}
    </details>
  </div>;
}
