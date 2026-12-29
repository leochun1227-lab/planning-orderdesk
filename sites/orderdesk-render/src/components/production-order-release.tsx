import { useCallback, useEffect, useState } from 'react';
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
type Release = {
  today: string; planned: Planned[]; motorhomes: { chassis: string; week: string }[];
  sapAt: string; scheduleAt: string; weeksAvailable: boolean; warnings: string[];
};
type Sheet = { name: string; header: string[]; widths: number[]; rows: string[][] };
const searchKey = (value: string) => value.toLowerCase().replace(/[-\s]/g, '');
const time = (value: string) => value && new Date(value).toLocaleString('en-AU', {
  timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export default function ProductionOrderRelease({ zh, exportSlot }: { zh: boolean; exportSlot: HTMLElement | null }) {
  const L = (cn: string, en: string) => zh ? cn : en;
  const [data, setData] = useState<Release | null>(null);
  const [busy, setBusy] = useState(true), [exporting, setExporting] = useState(false);
  const [error, setError] = useState(''), [query, setQuery] = useState('');

  const load = useCallback(async (refresh = false, signal?: AbortSignal) => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/production-order-release' + (refresh ? '?refresh=1' : ''), { cache: 'no-store', signal });
      const body = await readApiResponse(res);
      if (!res.ok) throw new Error(body.error || 'Request failed');
      setData(body);
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [load]);

  const q = searchKey(query);
  const matches = (row: string[]) => !q || row.some(value => searchKey(value).includes(q));
  const chassis = L('车架号', 'Chassis'), au = L('澳洲生产', 'AU production'), sea = L('海运', 'Shipping');
  const pending = L('待排期', 'Unscheduled');
  const planned: Sheet = {
    name: 'Planned Orders',
    header: [chassis, L('销售订单号', 'Sales order'), L('阶段', 'Stage'), L('集装箱', 'Container'), L('船名 / 航次', 'Vessel / voyage'), 'ETA'],
    widths: [17, 18, 18, 19, 32, 16],
    rows: (data?.planned || []).map(r => [r.chassis, r.salesOrder, r.group === 'au' ? au : sea, r.container, r.voyage, r.eta]).filter(matches),
  };
  const motorhomes: Sheet = {
    name: 'SRV & SRM',
    header: [chassis, L('澳洲生产周', 'AU production week')],
    widths: [18, 28],
    rows: (data?.motorhomes || []).map(r => [r.chassis, r.week || (data?.weeksAvailable ? pending : '—')]).filter(matches),
  };
  const sourceNames: Record<string, string> = {
    sapOrders: L('SAP 订单', 'SAP orders'), portal: 'Dealer Portal', sap: 'SAP GR / GI', prod: au,
    tms: L('船运', 'Shipping'), longtree: 'Longtree', plan: L('Portal 排程', 'Portal schedule'),
  };
  const warnings = data?.warnings.map(key => sourceNames[key] || key) || [];
  const noSap = data?.warnings.includes('sapOrders') && !data.sapAt;
  const noWeeks = data && !data.weeksAvailable;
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
      <div className="dc-scroll">
        <table aria-label={title}>
          <thead><tr>{sheet.header.map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{sheet.rows.map(row => <tr key={row[0]}>
            {row.map((value, i) => <td key={i} className={value === pending ? 'release-pending' : undefined}>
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
      <Button variant="outline" className="action" disabled={busy} onClick={() => void load(true)}>
        <RefreshCw className={busy ? 'animate-spin' : ''}/>{L('刷新', 'Refresh')}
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
        <span className="dc-note">SAP {time(data.sapAt) || '—'}　·　Portal {time(data.scheduleAt) || '—'} ({L('悉尼时间', 'Sydney')})</span>
      </div>
      <div className="release-tables" aria-busy={busy}>
        {table(planned, 'Planned Orders', L('澳洲生产及海运中尚未转为生产订单的车辆', 'Vehicles in AU production or shipping with a planned order'),
          data.planned.length, noSap ? L('SAP 订单暂不可用', 'SAP orders unavailable') : '', 'Planned-Orders')}
        {table(motorhomes, L('SRV / SRM · 澳洲未上线', 'SRV / SRM · Awaiting AU start'), 'Month / week commencing',
          data.motorhomes.length, noWeeks ? L('Portal 排程暂不可用', 'Portal schedule unavailable') : '', 'SRV-SRM')}
      </div>
    </>}
  </>;
}
