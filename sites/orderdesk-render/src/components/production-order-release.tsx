import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowDownToLine, RefreshCw, Search, X } from 'lucide-react';
import { readApiResponse } from '@/lib/api-response.mjs';
import { Button } from './ui/button';
import { saveExcel } from './excel-export';
import './dealer-customers.css';
import './production-order-release.css';

type Planned = {
  chassis: string; group: 'au' | 'sea'; salesOrder: string; container: string; voyage: string; eta: string;
};
type Motorhome = { chassis: string; salesOrder: string; week: string; scheduleStatus: 'scheduled' | 'pool' | 'missing' | 'unavailable' };
type Release = {
  today: string; planned: Planned[]; motorhomes: Motorhome[];
  sapAt: string; scheduleAt: string; weeksAvailable: boolean; warnings: string[];
};
type Sheet = { name: string; header: string[]; widths: number[]; rows: string[][] };
const syncKey = 'orderdesk.release.autoSync';
const syncInterval = 5 * 60 * 1000;
type Refresh = 'initial' | 'plan' | 'all';
const searchKey = (value: string) => value.toLowerCase().replace(/[-\s]/g, '');
const time = (value: string) => value && new Date(value).toLocaleString('en-AU', {
  timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

export default function ProductionOrderRelease({ zh, exportSlot }: { zh: boolean; exportSlot: HTMLElement | null }) {
  const L = (cn: string, en: string) => zh ? cn : en;
  const [data, setData] = useState<Release | null>(null);
  const [loading, setLoading] = useState<Refresh | null>('initial'), [exporting, setExporting] = useState(false);
  const busy = loading !== null;
  const [autoSync, setAutoSync] = useState(() => {
    try { return localStorage.getItem(syncKey) !== 'off'; } catch { return true; }
  });
  const request = useRef<AbortController | null>(null);
  const lastAttempt = useRef(0);
  const [error, setError] = useState(''), [query, setQuery] = useState('');

  const load = useCallback(async (mode: Refresh) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    lastAttempt.current = Date.now();
    const { signal } = controller;
    setLoading(mode);
    setError('');
    try {
      const suffix = mode === 'all' ? '?refresh=1' : mode === 'plan' ? '?refresh=plan' : '';
      const res = await fetch('/api/production-order-release' + suffix, { cache: 'no-store', signal });
      const body = await readApiResponse(res);
      if (!res.ok) throw new Error(body.error || 'Request failed');
      if (!signal.aborted) setData(body);
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(null);
      }
    }
  }, []);
  useEffect(() => {
    void load('initial');
    return () => { request.current?.abort(); request.current = null; };
  }, [load]);
  useEffect(() => {
    if (!autoSync || busy) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const delay = lastAttempt.current + syncInterval - Date.now();
      if (delay <= 0) void load('plan');
      else timer = window.setTimeout(schedule, delay);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [autoSync, busy, load]);
  function toggleSync() {
    const next = !autoSync;
    setAutoSync(next);
    try { localStorage.setItem(syncKey, next ? 'on' : 'off'); } catch { /* Session only. */ }
    if (next) void load('plan');
  }

  const q = searchKey(query);
  const matches = (row: string[]) => !q || row.some(value => searchKey(value).includes(q));
  const chassis = L('车架号', 'Chassis'), au = L('澳洲生产', 'AU production'), sea = L('海运', 'Shipping');
  const salesOrder = L('销售订单号', 'Sales order');
  const pool = L('订单池', 'Order pool'), missing = L('未录入主排产', 'Missing from master');
  function scheduleLabel(row: Motorhome) {
    if (!data?.weeksAvailable) return '—';
    if (row.week) return row.week;
    if (row.scheduleStatus === 'pool') return pool;
    if (row.scheduleStatus === 'missing') return missing;
    return '—';
  }
  const planned: Sheet = {
    name: 'Planned Orders',
    header: [chassis, salesOrder, L('阶段', 'Stage'), L('集装箱', 'Container'), L('船名 / 航次', 'Vessel / voyage'), 'ETA'],
    widths: [17, 18, 18, 19, 32, 16],
    rows: (data?.planned || []).map(r => [r.chassis, r.salesOrder, r.group === 'au' ? au : sea, r.container, r.voyage, r.eta]).filter(matches),
  };
  const motorhomes: Sheet = {
    name: 'SRV & SRM',
    header: [chassis, salesOrder, L('澳洲生产周', 'AU production week')],
    widths: [18, 18, 28],
    rows: (data?.motorhomes || []).map(r => [r.chassis, r.salesOrder || '', scheduleLabel(r)]).filter(matches),
  };
  const weekColumn = motorhomes.header.length - 1;
  const inPool = motorhomes.rows.filter(row => row[weekColumn] === pool).length;
  const notEntered = motorhomes.rows.filter(row => row[weekColumn] === missing).length;
  const sourceNames: Record<string, string> = {
    sapOrders: L('SAP 订单', 'SAP orders'), portal: 'Dealer Portal', sap: 'SAP GR / GI', prod: au,
    tms: L('船运', 'Shipping'), longtree: 'Longtree', plan: L('Portal 排程', 'Portal schedule'),
  };
  const warnings = data?.warnings.map(key => sourceNames[key] || key) || [];
  const noSap = data?.warnings.includes('sapOrders') && !data.sapAt;
  const noWeeks = data && !data.weeksAvailable;
  const planWarning = noWeeks || data?.warnings.includes('plan');
  const syncControls = <div className="release-sync">
    <button type="button" role="switch" aria-checked={autoSync} aria-label={L('自动同步', 'Auto-sync')}
      className="release-auto" onClick={toggleSync}>
      <span aria-hidden="true"/>{L('自动同步', 'Auto-sync')} · {autoSync ? L('5 分钟', '5 min') : L('已关', 'Off')}
    </button>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void load('plan')}>
      <RefreshCw className={loading === 'plan' ? 'animate-spin' : ''}/>
      {loading === 'plan' ? L('同步中…', 'Syncing…') : L('立即同步', 'Sync now')}
    </Button>
  </div>;
  async function download(sheets: Sheet[], name: string) {
    if (!data || exporting) return;
    setExporting(true);
    setError('');
    try {
      await saveExcel(sheets, `${name}-${data.today}.xlsx`);
    } catch {
      setError(L('Excel 导出失败，请重试。', 'Excel export failed. Please try again.'));
    } finally { setExporting(false); }
  }

  function table(sheet: Sheet, title: string, note: string, total: number, unavailable: string, filename: string) {
    const downloadLabel = L('下载', 'Download');
    return <section className="dc-card" aria-label={title}>
      <header className="release-heading">
        <div>
          <h2>{title}<span>{unavailable ? '—' : q ? `${sheet.rows.length} / ${total}` : total}</span></h2>
          <p>{unavailable || note}</p>
        </div>
        <Button variant="outline" size="sm" disabled={busy || exporting || !!unavailable}
          aria-label={`${downloadLabel} ${title} Excel`} onClick={() => void download([sheet], filename)}>
          <ArrowDownToLine/>{downloadLabel}
        </Button>
      </header>
      {sheet === motorhomes && syncControls}
      <div className="dc-scroll">
        <table aria-label={title}>
          <thead><tr>{sheet.header.map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{sheet.rows.map(row => <tr key={row[0]}>
            {row.map((value, i) => <td key={i} className={sheet === motorhomes && i === weekColumn
              ? value === pool ? 'release-pool' : value === missing ? 'release-pending' : undefined : undefined}>
              {i === 0 ? <strong>{value}</strong> : sheet === planned && i === 2
                ? <span className={value === au ? 'release-au' : 'release-sea'}>{value}</span> : value || '—'}
            </td>)}
          </tr>)}</tbody>
        </table>
        {!sheet.rows.length && <p className="dc-empty">{unavailable || (q ? L('没有匹配的车辆', 'No matching vehicles') : L('暂无待办车辆', 'No vehicles pending'))}</p>}
      </div>
    </section>;
  }

  const search = L('搜索车架号、销售订单号、集装箱或船名', 'Search chassis, sales order, container or vessel');
  return <>
    {exportSlot && createPortal(<>
      <Button variant="outline" className="action" disabled={busy} onClick={() => void load('all')}>
        <RefreshCw className={loading === 'all' ? 'animate-spin' : ''}/>{L('刷新全部', 'Refresh all')}
      </Button>
      <Button className="action primary export-main" disabled={!data || busy || exporting || noSap || !!noWeeks}
        onClick={() => void download([planned, motorhomes], 'Production-Order-Release')}>
        <ArrowDownToLine/>{L('下载两表 Excel', 'Download both tables')}
      </Button>
    </>, exportSlot)}
    {error && <div className="message error" role="alert"><AlertTriangle size={17}/>{error}</div>}
    {busy && !data && <p className="dc-empty" role="status">{L('正在读取产线、SAP 订单和 Portal 排程…', 'Loading production, SAP orders and the Portal schedule…')}</p>}
    {data && <>
      {warnings.length > 0 && <p role="alert" className="release-warning"><AlertTriangle size={16}/>{warnings.join(' · ')} {L('未能更新，数据可能不完整。', 'could not be refreshed. Data may be incomplete.')}</p>}
      <div className="release-tools">
        <label className="ra-search"><Search size={16}/><input type="search" aria-label={search} placeholder={search} value={query} onChange={e => setQuery(e.target.value)}/></label>
        {q && <><button onClick={() => setQuery('')}><X size={14}/>{L('清除筛选', 'Clear filters')}</button>
          <span className="dc-note">{L('仅下载筛选结果', 'Downloads include filtered rows only')}</span></>}
        <span className="dc-spacer"/>
        <span className="dc-note" role="status">SAP {time(data.sapAt) || '—'}　·　Portal {planWarning
          ? L('上次读取', 'last read') : L('排程同步', 'schedule sync')} {time(data.scheduleAt) || '—'} ({L('悉尼时间', 'Sydney')})</span>
      </div>
      <div className="release-tables" aria-busy={busy}>
        {table(planned, 'Planned Orders', L('澳洲生产及海运中尚未转为生产订单的车辆', 'Vehicles in AU production or shipping with a planned order'),
          data.planned.length, noSap ? L('SAP 订单暂不可用', 'SAP orders unavailable') : '', 'Planned-Orders')}
        {table(motorhomes, L('SRV / SRM · 澳洲未上线', 'SRV / SRM · Awaiting AU start'),
          `${pool} ${inPool} · ${missing} ${notEntered}`,
          data.motorhomes.length, noWeeks ? L('Portal 排程暂不可用', 'Portal schedule unavailable') : '', 'SRV-SRM')}
      </div>
    </>}
  </>;
}
