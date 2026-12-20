import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { exportGrid } from './excel-export';
import { useFitHeight } from './use-fit-height';
import { AgGridReact } from 'ag-grid-react';
import { themeQuartz, type ColDef, type CellStyle } from 'ag-grid-community';
import { ArrowDownToLine, Search, X, ListFilter, CalendarRange, Clock3, RefreshCw, Check, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import ValueFilter from '@/components/value-filter';
import { dealerColor } from '@/lib/schedule-colors.mjs';
import { isOverdue } from '@/lib/order-engine.mjs';
import { changeKinds, describeChange, describeSlot } from '@/lib/schedule-changes.mjs';
import { canDecide, currentDecision, requestDateOf, shownRequestDate } from '@/lib/request-decision.mjs';
import { readApiResponse } from '../../lib/api-response.mjs';
import { ALERTS, type AlertKey, type ScheduleRow, type Order } from './schedule-model';

type Chip = AlertKey | 'due' | 'overdue' | 'pending' | 'decide';
// The change lists (lib/schedule-changes.mjs): new orders, signed-off orders, unsigned orders, cancellations.
type Day = 'new' | 'signed' | 'unsigned' | 'cancelled';
export type Period = 'day' | 'week' | 'month' | 'all';
export type Decision = 'accepted' | 'declined' | 'clear';
// 澳洲下线: [expected AU finish, production-line group] per chassis, from GET /api/line-dates.
type LineDates = Record<string, [string, string]>;
const LINE_DONE: Record<string, [string, string]> = { transport: ['已下线 · Transport', 'Finished · transport'], dealership: ['已到店', 'At dealership'] };
const LINE_POOL: Record<string, [string, string]> = { customers: ['待排 · 订单池', 'Unscheduled · pool'], processing: ['待排 · 处理中', 'Unscheduled · processing'], later: ['待排 · 后续', 'Unscheduled · later'], rolling: ['待排 · 滚动线', 'Unscheduled · rolling'] };
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
// Only a van that can still be scheduled is asked about: on the production line and not yet finished in Australia
// (Transport / at the dealership = already built). When the line cannot be read at all, nothing is hidden.
const decidableWith = (o: Order | null | undefined, dates: LineDates | null, error: string) => { if (!o || !canDecide(o)) return false; if (!dates) return Boolean(error); const d = dates[o.id]; return Boolean(d) && !LINE_DONE[d[1]]; };
/** [first, last] day of the period that contains `date` (weeks start on Monday). */
export function periodRange(period: Period, date: string): [string, string] {
  if (period === 'day') return [date, date];
  if (period === 'all') return ['0000-01-01', '9999-12-31'];
  const d = new Date(`${date}T00:00:00Z`);
  if (period === 'month') { const a = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), b = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)); return [a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)]; }
  const a = new Date(d); a.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); const b = new Date(a); b.setUTCDate(a.getUTCDate() + 6);
  return [a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)];
}
const periodRangeTitle = (p: Period, date: string, zh: boolean) => { const [a, b] = periodRange(p, date); return `${zh ? '范围' : 'Range'} ${a} – ${b}`; };
export type ScheduleFilter = { alert: Chip | null; scope: 'open' | 'all' | 'slots' | 'campervan'; dealer: string; query: string; day: Day | null };
export const defaultScheduleFilter: ScheduleFilter = { alert: null, scope: 'open', dealer: '', query: '', day: null };

const fmt = (v: any) => !v ? '' : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? `${String(v).slice(8, 10)}/${String(v).slice(5, 7)}/${String(v).slice(0, 4)}` : String(v);
const gridTheme = themeQuartz.withParams({
  fontFamily: '"Segoe UI", Inter, "Microsoft YaHei", sans-serif', fontSize: 12.5, headerFontSize: 12, headerFontWeight: 700,
  foregroundColor: '#1d2433', backgroundColor: '#fff', headerBackgroundColor: '#1f3352', headerTextColor: '#fff',
  borderColor: '#d9dee7', rowBorder: { color: '#e6e9ef', width: 1 }, columnBorder: { color: '#edf0f4', width: 1 },
  wrapperBorder: false, wrapperBorderRadius: 0, cellHorizontalPadding: 6, rowHoverColor: '#eef4ff', selectedRowBackgroundColor: '#e3edff', accentColor: '#2f5be0',
  headerColumnResizeHandleColor: '#5a7097',
});
const DATE_FIELDS = ['requestDate', 'receivedAt', 'sentLongtreeAt', 'specAt', 'signedAt', 'purchaseAt'];

export default function ScheduleView({ rows, extras, zh, filter, setFilter, onOpen, counts, date, setDate, today, dayEvents, reportDate, busy, onRefresh, campervanSource, period, setPeriod, onDecide, exportSlot }: {
  rows: ScheduleRow[]; extras: ScheduleRow[]; zh: boolean; filter: ScheduleFilter; setFilter: (f: ScheduleFilter) => void; onOpen: (o: Order) => void;
  counts: Record<string, number>; date: string; setDate: (d: string) => void; today: string; dayEvents: any[]; reportDate?: string; busy: boolean; onRefresh: () => void; period: Period; setPeriod: (p: Period) => void;
  campervanSource?: string | null; onDecide: (order: Order, decision: Decision) => Promise<void>; exportSlot?: HTMLElement | null;
}) {
  const grid = useRef<AgGridReact<ScheduleRow>>(null);
  const fit = useFitHeight<HTMLDivElement>();
  const [exporting, setExporting] = useState(false), [error, setError] = useState(''), [exportingAll, setExportingAll] = useState(false);
  async function exportAll() {
    setExportingAll(true); setError('');
    try { await exportGrid(grid.current?.api, { sheet: zh ? '排产表' : 'Schedule', fileName: `${zh ? '排产表' : 'Schedule'}-${new Date().toISOString().slice(0, 10)}.xlsx` }); }
    catch (e) { setError(e instanceof Error ? e.message : 'Export failed'); } finally { setExportingAll(false); }
  }
  // 澳洲下线 comes from the production line (first load can take a minute on a cold server); re-read every 10 minutes.
  const [lineDates, setLineDates] = useState<LineDates | null>(null), [lineError, setLineError] = useState('');
  useEffect(() => {
    let stop = false;
    const read = () => fetch('/api/line-dates', { cache: 'no-store' }).then(async r => { const b: any = await readApiResponse(r); if (stop) return; if (!r.ok) throw new Error(b.error || 'Error'); setLineDates(b.dates || {}); setLineError(''); })
      .catch(e => { if (!stop) setLineError(e instanceof Error ? e.message : String(e)); });
    void read(); const timer = setInterval(() => { if (!document.hidden) void read(); }, 10 * 60 * 1000);
    return () => { stop = true; clearInterval(timer); };
  }, []);
  // VIN (SAP) per chassis, from GET /api/sap-vins; re-read every 10 minutes like 澳洲下线.
  const [sapVins, setSapVins] = useState<Record<string, string>>({});
  useEffect(() => {
    let stop = false;
    const read = () => fetch('/api/sap-vins', { cache: 'no-store' }).then(async r => { const b: any = await readApiResponse(r); if (!stop && r.ok) setSapVins(b.vins || {}); }).catch(() => {});
    void read(); const timer = setInterval(() => { if (!document.hidden) void read(); }, 10 * 60 * 1000);
    return () => { stop = true; clearInterval(timer); };
  }, []);
  // 接受 / 不接受: one order at a time; the dashboard saves it and patches the order in place.
  const decidable = (o: Order | null | undefined) => decidableWith(o, lineDates, lineError);
  const [deciding, setDeciding] = useState<string | null>(null), decidingRef = useRef<string | null>(null), onDecideRef = useRef(onDecide);
  onDecideRef.current = onDecide;
  const decide = useCallback(async (order: Order, decision: Decision) => {
    if (decidingRef.current) return;
    decidingRef.current = order.id; setDeciding(order.id); setError('');
    try { await onDecideRef.current(order, decision); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { decidingRef.current = null; setDeciding(null); }
  }, []);
  const [shown, setShown] = useState<number | null>(null), [colFilters, setColFilters] = useState(0);
  const syncShown = () => { const api = grid.current?.api; if (!api) return; const n = Object.keys(api.getFilterModel() || {}).length; setColFilters(n); setShown(n ? api.getDisplayedRowCount() : null); };
  const defaultColDef = useMemo<ColDef<ScheduleRow>>(() => ({ resizable: true, sortable: false, suppressMovable: true, wrapHeaderText: true, autoHeaderHeight: true, filter: ValueFilter, filterParams: { zh } }), [zh]);
  const dealers = useMemo(() => Array.from(new Set([...rows, ...extras].map(r => r.dealer).filter(Boolean))).sort() as string[], [rows, extras]);

  // Changes in the selected period, per order: new / signed off / unsigned / cancelled. Customer-name changes and
  // Orderdesk's own slot, forecast and reallocation bookkeeping do not list an order.
  const orderById = useMemo(() => { const m = new Map<string, Order>(); for (const r of rows) if (r.order) m.set(r.order.id, r.order); for (const r of extras) if (r.order) m.set(r.order.id, r.order); return m; }, [rows, extras]);
  const day = useMemo(() => {
    const by = new Map<string, any[]>(), ids: Record<Day, Set<string>> = { new: new Set(), signed: new Set(), unsigned: new Set(), cancelled: new Set() };
    for (const e of dayEvents) { (by.get(e.orderId) ?? by.set(e.orderId, []).get(e.orderId)!).push(e); for (const k of changeKinds(e, orderById.get(e.orderId)) as Day[]) ids[k].add(e.orderId); }
    for (const list of by.values()) list.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.at).localeCompare(String(b.at)));
    return { by, ids };
  }, [dayEvents, orderById]);
  // Cell callbacks read the latest values through this ref and the cells are refreshed when they change: the grid keeps
  // the callbacks of the column definitions it already has while new rows arrive, so a closure over `day` would show
  // the previous period's text.
  const live = useRef({ day, lineDates, lineError, deciding, sapVins });
  live.current = { day, lineDates, lineError, deciding, sapVins };
  useEffect(() => { grid.current?.api?.refreshCells({ force: true, columns: ['change', 'auFinish', 'decision', 'sapVin'] }); }, [day, lineDates, lineError, deciding, sapVins]);
  const camperCount = useMemo(() => extras.filter(r => r.kind === 'campervan' && r.order?.status === 'active').length, [extras]);

  const visible = useMemo(() => {
    const q = filter.query.toLowerCase().replace(/-/g, '');
    const all = [...rows, ...extras];
    let list: ScheduleRow[];
    const matches = (r: ScheduleRow) => { const o = r.order; return !!o && [o.chassis, o.customer, o.crmCustomer, o.model].some(v => String(v || '').toLowerCase().replace(/-/g, '').includes(q)); };
    // A search always looks through every vehicle (Orderlist rows, campervans, not placed, cancelled).
    if (q) list = all.filter(matches);
    else if (filter.day) list = all.filter(r => r.order && day.ids[filter.day!].has(r.order.id));
    else if (filter.alert === 'overdue') list = all.filter(r => r.order && isOverdue(r.order, today));
    else if (filter.alert === 'pending') list = extras.filter(r => r.kind === 'pending');
    else if (filter.alert === 'decide') list = all.filter(r => decidable(r.order) || (r.order && canDecide(r.order) && currentDecision(r.order)));
    else if (filter.scope === 'campervan') list = extras.filter(r => r.kind === 'campervan' && r.order?.status === 'active');
    else {
      // "Open" starts at the first row that is not Finished, like scrolling past the finished block in Excel.
      const firstOpen = rows.findIndex(r => !r.finished);
      list = rows.filter((r, i) => filter.scope === 'all' || (filter.scope === 'slots' ? !r.order : i >= firstOpen && !r.finished));
      if (filter.alert) list = list.filter(r => filter.alert === 'due' ? r.due : r.alert === filter.alert || (filter.alert === 'grey' && r.alert === 'greyNoRequest'));
    }
    return list.filter(r => {
      if (filter.dealer && r.dealer !== filter.dealer) return false;
      return true;
    });
  }, [rows, extras, filter, day, today, lineDates, lineError]);

  const dueStyle = (p: any, field?: string) => (p.data?.due && (!field || DATE_FIELDS.includes(field)) ? { background: '#FFFF00', fontWeight: 700 } : null) as CellStyle | null;
  const dateCol = (field: string, header: string, width = 92, milestone = false): ColDef<ScheduleRow> => ({
    headerName: header, colId: field, width,
    valueGetter: p => { const o = p.data?.order; if (!o) return ''; const v = o[field]; return milestone && !v ? 'No' : v ?? ''; },
    valueFormatter: p => fmt(p.value), cellClass: p => (p.value === 'No' ? 'xl-no' : ''), cellStyle: p => dueStyle(p, field),
  });
  const md = (d?: string) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}` : '');
  const kindLabel = (k?: string) => (zh ? { campervan: 'Campervan', pending: '待排位', cancelled: '已取消', other: '不在排产表' } : { campervan: 'Campervan', pending: 'Not placed', cancelled: 'Cancelled', other: 'Not in schedule' } as any)[k || ''] || '';
  const columns = useMemo<ColDef<ScheduleRow>[]>(() => [
    { headerName: '#', colId: 'row', width: 62, pinned: 'left', cellClass: 'xl-rownum', valueGetter: p => p.data?.excelRow || '',
      cellRenderer: (p: any) => p.data?.kind ? <span className={`row-kind ${p.data.kind}`}>{kindLabel(p.data.kind)}</span> : p.value },
    { headerName: zh ? '预计生产' : 'Forecast Production Date', field: 'forecastDate', width: 98, pinned: 'left', valueFormatter: p => p.value ? fmt(p.value) : (p.data?.kind === 'campervan' ? (zh ? 'Portal 待排' : 'Portal TBD') : ''),
      cellStyle: p => { const a = p.data?.alert ? ALERTS[p.data.alert] : null; return (a ? { background: a.bg, color: a.fg, fontWeight: 700 } : p.data?.kind === 'campervan' ? { color: '#5f3dc4', fontWeight: 700 } : { fontWeight: 600 }) as CellStyle; },
      tooltipValueGetter: p => (p.data?.alert ? ALERTS[p.data.alert][zh ? 'zh' : 'en'] : p.data?.kind === 'campervan' ? (zh ? 'Dealer Portal 澳洲计划上线（只读）' : 'Dealer Portal AU planned start (read-only)') : '') },
    { headerName: zh ? '车架号' : 'Chassis', colId: 'chassis', width: 118, pinned: 'left', valueGetter: p => p.data?.order?.chassis || '',
      cellRenderer: (p: any) => p.data?.order ? <button className={`xl-link ${p.data.order.status === 'cancelled' ? 'cancelled' : ''}`} onClick={() => onOpen(p.data.order)}>{p.value}</button> : <span className="xl-slot">{zh ? '空位' : 'Empty slot'}</span> },
    { headerName: zh ? (period === 'day' ? '当日变化' : '变化') : 'Change', colId: 'change', width: period === 'day' ? 200 : 300, hide: !filter.day,
      valueGetter: p => (p.data?.order ? live.current.day.by.get(p.data.order.id) || [] : [])
        .map(e => { const text = describeChange(e, { zh, fmt }) || describeSlot(e, { zh, fmt }); return text ? (period === 'day' ? '' : md(e.date) + ' ') + text : ''; }).filter(Boolean).join('；'),
      tooltipValueGetter: p => p.value || undefined,
      cellClass: p => { const o = p.data?.order, k = new Set((o ? live.current.day.by.get(o.id) || [] : []).flatMap(e => changeKinds(e, o))); return k.has('cancelled') ? 'chg chg-cancelled' : k.has('new') ? 'chg chg-new' : k.has('signed') ? 'chg chg-signed' : 'chg chg-unsigned'; } },
    // Request date, the production line's AU finish and Planning's accept / not accept, side by side (2026-12-02).
    { ...dateCol('requestDate', zh ? '需求交付' : 'Request Delivery', 96), valueGetter: p => { const o = p.data?.order; return o ? shownRequestDate(o) ?? '' : ''; },
      headerTooltip: zh ? '新订单的需求交付日期要先在「工作台 › 新订单」同意才显示；不同意的不显示。' : 'A new order shows its request date after it is accepted on Workbench › New orders; a declined date is not shown.',
      tooltipValueGetter: p => { const o = p.data?.order, raw = o ? requestDateOf(o) : ''; return o && raw && !shownRequestDate(o) ? (currentDecision(o) === 'declined' ? (zh ? `不同意：${fmt(raw)}` : `Declined: ${fmt(raw)}`) : (zh ? `待同意：${fmt(raw)}` : `Awaiting approval: ${fmt(raw)}`)) : undefined; },
      cellStyle: p => (p.data?.mismatch ? { background: '#BD340F', color: '#fff' } : dueStyle(p, 'requestDate')) as CellStyle | null },
    { headerName: zh ? '澳洲下线' : 'AU finish', colId: 'auFinish', width: 104,
      headerTooltip: zh ? '产线页的「澳洲下线（完工）时间」：Towable 按日产能排完工，SRM / SRV 为计划上线日加 25 个自然日。标红 = 晚于需求交付。' : 'Towable finishes use daily capacity. SRM / SRV finish 25 calendar days after their scheduled start. Red = later than the request date.',
      valueGetter: p => { const o = p.data?.order, { lineDates, lineError } = live.current; if (!o) return ''; if (!lineDates) return lineError ? '' : '…'; const d = lineDates[o.id]; if (!d) return '';
        return d[0] || (LINE_DONE[d[1]] || LINE_POOL[d[1]] || ['', ''])[zh ? 0 : 1]; },
      valueFormatter: p => fmt(p.value),
      cellClass: p => { const o = p.data?.order, d = o && live.current.lineDates?.[o.id], req = o ? requestDateOf(o) : ''; return !d ? 'sv-au' : !d[0] ? 'sv-au quiet' : req && d[0] > req ? 'sv-au late' : 'sv-au'; },
      tooltipValueGetter: p => { const o = p.data?.order, { lineDates, lineError } = live.current, d = o && lineDates?.[o.id], req = o ? requestDateOf(o) : ''; if (!d?.[0] || !req) return lineError && !lineDates ? lineError : undefined; const n = dayDiff(req, d[0]);
        return n > 0 ? (zh ? `比需求交付 ${fmt(req)} 晚 ${n} 天` : `${n} days after the request date ${fmt(req)}`) : n < 0 ? (zh ? `比需求交付 ${fmt(req)} 早 ${-n} 天` : `${-n} days before the request date ${fmt(req)}`) : (zh ? '和需求交付同一天' : 'Same day as the request date'); } },
    { headerName: zh ? '是否接受' : 'Accept?', colId: 'decision', width: 150,
      headerTooltip: zh ? '已签字、有需求交付日期、还没在澳洲下线的车：接受 = 按这个日期排；不接受 = 随意排，优先级降低。目前只记录，不改排产。' : 'Signed off, with a request date, not yet finished in AU. Accept = schedule for that date; not accept = schedule freely, lower priority. Recorded only for now.',
      valueGetter: p => { const o = p.data?.order; if (!o || !canDecide(o)) return ''; const d = currentDecision(o);
        return d === 'accepted' ? (zh ? '已接受' : 'Accepted') : d === 'declined' ? (zh ? '不接受' : 'Not accepted') : decidableWith(o, live.current.lineDates, live.current.lineError) ? (zh ? '待决定' : 'To decide') : ''; },
      cellRenderer: (p: any) => { const o: Order | null | undefined = p.data?.order; if (!o || !p.value) return null; const d = currentDecision(o), busyNow = live.current.deciding;
        const who = o.requestDecision?.by ? `${o.requestDecision.by} · ${fmt(String(o.requestDecision.at || '').slice(0, 10))}` : '';
        return d ? <span className="sv-decision"><b className={d} title={who}>{d === 'accepted' ? <Check size={12} /> : <X size={12} />}{p.value}</b><button disabled={!!busyNow} title={zh ? '撤回，重新决定' : 'Undo'} aria-label={zh ? '撤回' : 'Undo'} onClick={() => void decide(o, 'clear')}><Undo2 size={12} /></button></span>
          : <span className="sv-decision"><button className="yes" disabled={!!busyNow} onClick={() => void decide(o, 'accepted')}>{busyNow === o.id ? '…' : (zh ? '接受' : 'Accept')}</button><button className="no" disabled={!!busyNow} onClick={() => void decide(o, 'declined')}>{zh ? '不接受' : 'Not accept'}</button></span>; } },
    { headerName: zh ? '经销商' : 'Dealer', field: 'dealer', width: 118, cellStyle: p => (dealerColor(p.value) || {}) as CellStyle },
    { headerName: zh ? '客户' : 'Customer', colId: 'customer', width: 190, valueGetter: p => p.data?.order?.customer || '', cellStyle: p => dueStyle(p),
      cellRenderer: (p: any) => { const o = p.data?.order; if (!o) return ''; const raw = o.crmCustomer; return o.customer === 'Stock' && raw ? <span className="xl-stock">Stock<small title={zh ? 'CRM 原始客户名' : 'Original CRM customer'}>{raw}</small></span> : (o.customer || ''); },
      tooltipValueGetter: p => p.data?.order?.crmCustomer ? `CRM: ${p.data.order.crmCustomer}` : '' },
    { headerName: zh ? '车型' : 'Model', colId: 'model', width: 82, valueGetter: p => p.data?.order?.model || '' },
    { headerName: zh ? '年款' : 'MY', colId: 'modelYear', width: 58, valueGetter: p => p.data?.order?.modelYear || '', cellStyle: p => dueStyle(p) },
    { headerName: zh ? 'Regent 生产' : 'Regent Production', colId: 'productionStatus', width: 150, valueGetter: p => p.data?.order?.productionStatus || '', cellClass: p => (p.value === 'Finished' ? 'xl-finished' : ''),
      headerTooltip: zh ? '实时状态，约每 30 分钟更新一次（不再用 Excel）。SAP 已出库 → Finished；澳洲生产库位 transport → Ready for Dispatch，production / qc → Production Commenced Regent，received / pre-assembly / caravan-store → Van Arrived；Longtree 已发运 → Van on the sea，已上线 → Production Commenced Longtree。SRV / SRM 只按 Longtree 填空白。'
        : 'Live, refreshed about every 30 minutes (no longer from the workbook). SAP goods issue → Finished; AU production location transport → Ready for Dispatch, production / qc → Production Commenced Regent, received / pre-assembly / caravan-store → Van Arrived; Longtree shipped → Van on the sea, on the line → Production Commenced Longtree. SRV / SRM: blanks filled from Longtree only.' },
    { headerName: zh ? '签字等待' : 'Waiting', colId: 'waiting', width: 78, valueGetter: p => { const o = p.data?.order; if (!o?.specAt || o.signedAt) return null; return Math.max(0, Math.round((Date.parse(today) - Date.parse(o.specAt)) / 86400000)); },
      valueFormatter: p => p.value == null ? '' : `${p.value} ${zh ? '天' : 'd'}`, cellStyle: p => (p.data?.order && isOverdue(p.data.order, today) ? { background: '#d9480f', color: '#fff', fontWeight: 700 } : null) as CellStyle | null },
    dateCol('receivedAt', zh ? '收到订单' : 'Order Received'),
    dateCol('sentLongtreeAt', zh ? '发 Longtree' : 'Sent to Longtree'),
    dateCol('specAt', zh ? '图纸发经销商' : 'Plans Sent', 96, true),
    dateCol('signedAt', zh ? '收到签字图' : 'Signed Plans', 96, true),
    dateCol('purchaseAt', zh ? 'PO 已发' : 'PO Sent', 92, true),
    { headerName: zh ? '船运' : 'Shipment', colId: 'shipment', width: 170, valueGetter: p => p.data?.order?.shipment || '' },
    { headerName: 'VIN (SAP)', colId: 'sapVin', width: 160, valueGetter: p => { const o = p.data?.order; return o ? live.current.sapVins[o.id] || '' : ''; },
      headerTooltip: zh ? 'SAP 的车辆识别号（VIN），由 Planning 电脑和 Plan / Production order 一起推送，约 10 分钟刷新。写入 Dealer Portal 的 Vin Number 就是这一列。' : 'Vehicle identification number from SAP, pushed by the Planning PC with the Plan / Production orders. This is what goes to the Dealer Portal Vin Number.' },
    { headerName: zh ? '排程状态' : 'Schedule Status', colId: 'vinNumber', width: 180, valueGetter: p => p.data?.order?.vinNumber || '' },
    { headerName: 'Price Date', colId: 'priceVersion', width: 78, valueGetter: p => p.data?.order?.priceVersion || '' },
    { headerName: zh ? '预计半成品到货' : 'Est. Semi Received', colId: 'estimatedSemiReceivedAt', width: 110, valueGetter: p => { const v = p.data?.order?.estimatedSemiReceivedAt; return v && v !== 'null' ? v : ''; } },
  ], [zh, onOpen, filter.day, today, period, decide]);

  async function exportExcel() {
    setExporting(true); setError('');
    try {
      const ids: string[] = []; grid.current?.api?.forEachNodeAfterFilterAndSort(n => { if (n.data) ids.push(n.data.id); });
      const r = await fetch('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
      if (!r.ok) throw new Error(((await r.json()) as any).error || 'Export failed');
      const url = URL.createObjectURL(await r.blob()); const a = document.createElement('a'); a.href = url; a.download = `Planning-Schedule-${new Date().toISOString().slice(0, 10)}.xlsx`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { setError(e instanceof Error ? e.message : 'Export failed'); } finally { setExporting(false); }
  }

  const chips: [Chip, string, string, string, string][] = [
    ['overdue', '#d9480f', '#fff', zh ? '签字逾期' : 'Signature overdue', zh ? '发图满 5 天未签字' : 'Plans sent ≥5 days, unsigned'],
    ['red', ALERTS.red.bg, ALERTS.red.fg, zh ? '空位未填' : 'Empty slot', ALERTS.red[zh ? 'zh' : 'en']],
    ['yellow', ALERTS.yellow.bg, ALERTS.yellow.fg, zh ? '图纸未发' : 'Plans not sent', ALERTS.yellow[zh ? 'zh' : 'en']],
    ['lightBlue', ALERTS.lightBlue.bg, ALERTS.lightBlue.fg, zh ? '等签字' : 'Awaiting signature', ALERTS.lightBlue[zh ? 'zh' : 'en']],
    ['grey', ALERTS.grey.bg, ALERTS.grey.fg, zh ? '已签未发 PO' : 'Signed, no PO', ALERTS.grey[zh ? 'zh' : 'en']],
    ['due', '#FFFF00', '#000', zh ? '110 天内未签字' : 'Due ≤110d, unsigned', zh ? '预计生产 110 天内、有交付日期、还没签字' : 'Production within 110 days, has request date, unsigned'],
    ['pending', '#5b4bd1', '#fff', zh ? '待排位' : 'Not placed', zh ? '经销商没有空位 / 不在排产表' : 'No dealer slot / not in schedule'],
    ['decide', '#0b7285', '#fff', zh ? '需求交付待决定' : 'Request date to decide', zh ? '已签字、有需求交付日期、还没在澳洲下线的车：接受 / 不接受还没决定的台数（点开能看到已决定的）' : 'Signed off, has a request date, not yet finished in AU: still to accept / not accept (the list also shows the decided ones)'],
  ];
  const special = (a: Chip | null) => a === 'overdue' || a === 'pending' || a === 'decide';
  const undecided = useMemo(() => (lineDates || lineError ? [...rows, ...extras].filter(r => decidable(r.order) && !currentDecision(r.order)).length : null), [rows, extras, lineDates, lineError]);
  const chipCount = (k: Chip) => k === 'decide' ? (undecided ?? '…') : k === 'grey' ? (counts.grey || 0) + (counts.greyNoRequest || 0) : k === 'due' ? rows.filter(r => r.due).length : counts[k] ?? 0;
  const set = (p: Partial<ScheduleFilter>) => setFilter({ ...filter, ...p });
  const periodName = zh ? { day: date === today ? '今天' : '当天', week: '本周', month: '本月', all: '全部' }[period] : { day: date === today ? 'Today' : 'Day', week: 'Week', month: 'Month', all: 'All time' }[period];
  const dayChips: [Day, string, string][] = [
    ['new', zh ? '新订单' : 'New', zh ? `${periodName}新进来的订单` : 'Orders first seen in the period'],
    ['signed', zh ? '已签字' : 'Signed off', zh ? `${periodName}签字的订单，以及签字之后需求交付 / 车型有变化的订单` : 'Signed off in the period, or changed after sign-off (request date, model)'],
    ['unsigned', zh ? '未签字' : 'Unsigned', zh ? `${periodName}有变化、还没签字的订单（发图、需求交付、车型）` : 'Unsigned orders that changed in the period (plans sent, request date, model)'],
    ['cancelled', zh ? '取消' : 'Cancelled', zh ? `${periodName}取消的订单` : 'Cancelled in the period'],
  ];
  const periodText = () => { const r = periodRange(period, date); return period === 'day' ? fmt(date) : period === 'all' ? (zh ? '全部日期' : 'all dates') : `${fmt(r[0])} – ${fmt(r[1] > today ? today : r[1])}`; };

  return <section className="table-panel schedule-panel">
    <div className="schedule-daybar">
      <label className={`day-date ${period === 'all' ? 'muted' : ''}`}><Clock3 size={15} /><input type="date" max={today} value={date} onChange={e => setDate(e.target.value || today)} aria-label={zh ? '查看日期' : 'Date'} />{date === today && period === 'day' && <span className="today-tag">{zh ? '今天' : 'Today'}</span>}</label>
      <div className="seg period-seg" role="group" aria-label={zh ? '时间范围' : 'Period'}>{([['day', date === today ? (zh ? '今天' : 'Today') : (zh ? '当天' : 'Day')], ['week', zh ? '本周' : 'Week'], ['month', zh ? '本月' : 'Month'], ['all', zh ? '全部' : 'All']] as [Period, string][]).map(([k, l]) => <button key={k} aria-pressed={period === k} onClick={() => setPeriod(k)} title={k === 'week' || k === 'month' ? periodRangeTitle(k, date, zh) : undefined}>{l}</button>)}</div>
      <div className="day-chips">{dayChips.map(([k, l, tip]) => <button key={k} title={tip} className={`day-chip ${k} ${filter.day === k ? 'on' : ''} ${day.ids[k].size ? '' : 'zero'}`} onClick={() => set({ day: filter.day === k ? null : k, alert: null })}><b>{day.ids[k].size}</b>{l}</button>)}</div>
      <span className="count-chip sv-count"><CalendarRange size={14} /> {shown != null && <>{shown.toLocaleString()} / </>}{visible.length.toLocaleString()} {zh ? '行' : 'rows'}</span>
      <Button variant="outline" className="action slim sv-export" disabled={exporting} onClick={() => void exportExcel()} title={zh ? '按 Planning Schedule 的 Orderlist 格式导出当前列出的行' : 'The listed rows in the Planning Schedule Orderlist layout'}><ArrowDownToLine size={15} />{exporting ? (zh ? '导出中' : 'Exporting') : (zh ? 'Orderlist 格式' : 'Orderlist layout')}</Button>
      {exportSlot && createPortal(<Button className="action primary export-main" disabled={exportingAll || !visible.length} onClick={() => void exportAll()} title={zh ? '导出表格里的所有列，当前列出的所有行（按现在的筛选和排序）' : 'Every column, every listed row (current filters and sort)'}><ArrowDownToLine size={18} />{exportingAll ? (zh ? '正在导出' : 'Exporting') : (zh ? '导出 Excel' : 'Export Excel')}</Button>, exportSlot)}
      <span className="report-stamp small">{zh ? '最新报告' : 'Latest report'} <strong>{fmt(reportDate) || '—'}</strong><button aria-label={zh ? '刷新' : 'Refresh'} className={busy ? 'icon-button spinning' : 'icon-button'} disabled={busy} onClick={onRefresh}><RefreshCw size={15} /></button></span>
    </div>
    <div className="schedule-toolbar">
      <div className="seg" role="group">
        {([['open', zh ? '在排' : 'Open'], ['all', zh ? '全部行' : 'All rows'], ['slots', zh ? '仅空位' : 'Empty slots'], ['campervan', `Campervan ${camperCount}`]] as const).map(([k, l]) => <button key={k} aria-pressed={!filter.day && !special(filter.alert) && filter.scope === k} onClick={() => set({ scope: k, day: null, alert: special(filter.alert) ? null : filter.alert })}>{l}</button>)}
      </div>
      <div className="chips">
        {chips.map(([k, bg, fg, label, tip]) => <button key={k} className={`chip ${filter.alert === k && !filter.day ? 'on' : ''}`} title={tip} onClick={() => set({ alert: filter.alert === k ? null : k, day: null })}>
          <i style={{ background: bg, color: fg }}>{chipCount(k)}</i>{label}</button>)}
      </div>
      <label className="search"><Search size={16} /><input placeholder={zh ? '搜索车架号、客户、车型' : 'Search chassis, customer, model'} value={filter.query} onChange={e => set({ query: e.target.value })} />{filter.query && <button onClick={() => set({ query: '' })}><X size={14} /></button>}</label>
      <label className="dealer-filter"><ListFilter size={16} /><select value={filter.dealer} onChange={e => set({ dealer: e.target.value })}><option value="">{zh ? '全部经销商' : 'All dealers'}</option>{dealers.map(d => <option key={d}>{d}</option>)}</select></label>
      {colFilters > 0 && <button className="pl-clear-filters" onClick={() => grid.current?.api.setFilterModel(null)}><X size={13} />{zh ? `清除列筛选（${colFilters}）` : `Clear column filters (${colFilters})`}</button>}
    </div>
    {(filter.query || filter.day || special(filter.alert) || filter.scope === 'campervan') && <div className="filter-note">
      {filter.query ? (zh ? `在全部车里搜索「${filter.query}」：包括 Orderlist、Campervan、待排位和已取消的车。` : `Searching all vehicles for "${filter.query}" (Orderlist, campervans, not placed, cancelled).`)
        : filter.day ? (zh ? `${periodText()} · ${dayChips.find(c => c[0] === filter.day)?.[2] || ''}（含 Campervan）。只看签字、发图、需求交付、车型的变化；客户名、排位和 Forecast 的变化不列。` : `${periodText()} · ${dayChips.find(c => c[0] === filter.day)?.[2] || ''} (incl. campervans). Customer-name, slot and forecast changes are not listed.`)
        : filter.scope === 'campervan' && !filter.alert ? (zh ? `SRV / SRM 不占 Orderlist 空位；预计生产为 Dealer Portal 的澳洲计划上线${campervanSource ? `（${campervanSource}）` : ''}。` : 'SRV / SRM do not use Orderlist slots; dates are the Dealer Portal AU planned start.')
        : filter.alert === 'overdue' ? (zh ? '所有发图满 5 天仍未签字的车（含 Campervan）。' : 'All orders with plans sent ≥5 days and unsigned (incl. campervans).')
        : filter.alert === 'decide' ? (zh ? '已签字、有需求交付日期、还没在澳洲下线的车。接受 = 按这个日期排；不接受 = 随意排、优先级降低。现在只记录决定，不改任何排产时间。澳洲下线标红 = 晚于需求交付。' : 'Signed off, with a request date, not yet finished in AU. Accept = schedule for that date; not accept = schedule freely, lower priority. Decisions are only recorded for now. A red AU finish is later than the request date.')
        : (zh ? '经销商没有空位、或不在排产表里的在排订单。' : 'Active orders without a dealer slot / not in the schedule.')}
      <button onClick={() => set({ day: null, alert: null, scope: 'open', query: '' })}>{zh ? '回到在排' : 'Back to open'}</button></div>}
    {error && <div className="message error compact-msg">{error}</div>}
    <div className="schedule-grid" ref={fit.ref} style={fit.style}>
      <AgGridReact<ScheduleRow> ref={grid} theme={gridTheme} rowData={visible} columnDefs={columns} getRowId={p => p.data.id}
        defaultColDef={defaultColDef} onFilterChanged={syncShown} onModelUpdated={syncShown}
        rowHeight={26} headerHeight={34} tooltipShowDelay={250}
        getRowClass={p => [p.data?.weekStart && !filter.day ? 'week-start' : '', p.data?.order ? '' : 'slot-row', p.data?.finished ? 'finished-row' : '', p.data?.order?.status === 'cancelled' ? 'cancelled-row' : ''].join(' ')}
        onRowDoubleClicked={e => e.data?.order && onOpen(e.data.order)}
        overlayNoRowsTemplate={`<span style="color:#61718a">${zh ? '没有符合条件的行' : 'No matching rows'}</span>`} />
    </div>
  </section>;
}
