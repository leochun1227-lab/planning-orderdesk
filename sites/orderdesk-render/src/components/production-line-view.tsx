import { readApiResponse } from '../../lib/api-response.mjs';
// 产线: the Dealer Portal production board groups, with our own dates (Longtree CN finish, AU finish forecast from the
// Portal Production & dispatch plan), plus live facts per vehicle: Longtree node dates, AU factory station, SAP GR/GI.
// Data: /api/production-line (read-only).
import './production-line-targets.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { exportProductionLine } from './excel-export';
import { useFitHeight } from './use-fit-height';
import { AgGridReact } from 'ag-grid-react';
import { themeQuartz, type ColDef, type ColGroupDef } from 'ag-grid-community';
import { Button } from '@/components/ui/button';
import ValueFilter from '@/components/value-filter';
import BalancedRollingPanel, { type BalancedRolling, type RollingRequest } from './balanced-rolling-panel';
import { isStockCustomer } from '@/lib/dealership.mjs';
import { ArrowDownToLine, Factory, CalendarDays, Layers, Store, Search, X, ListFilter, RefreshCw, AlertTriangle } from 'lucide-react';

type Group = { id: string; band: 'dealer' | 'execution' | 'scheduling' | 'preschedule' | 'later'; zh: string; en: string; note: string; phase?: 'au' | 'sea' | 'cn' };
type Live = { stage: string; since: string; days: number | null; inLongtree: boolean; orderAt: string; weldAt: string; furnitureAt: string; assemblyAt: string; finishedAt: string; shippedAt: string; etd: string; atd: string; eta: string; ata: string; notes: Record<string, string>;
  ship: null | { container: string; voyage: string; vesselStatus: string; arrived: boolean; shippingDate: string; shippingText: string; eta: string; etaText: string; confidence: string; classification: string; containerGr: string; containerStatus: string };
  inSap: boolean; grAt: string; po: string; grDoc: string; giAt: string; giDoc: string; inProduction: boolean; location: string; station: string; flags: string[]; enteredAt: string; stationSince: string; daysAtStation: number | null; history: { stage: string; location: string; at: string }[] };
type View = { grText: string; grSub: string; giText: string; giSub: string; ltText: string; ltSub: string; prodText: string; prodSub: string; judge: string; judgeSub: string; judgeTone: string; differs: boolean };
type CnPlanCalc = { date: string; from: 'assembly' | 'weld'; start: string; days: number; adjusted?: { off: string[]; on: string[] } };
/** Longtree's hand-typed expected finish and the Feishu column it was read from. */
type CnForecast = { date: string; field: string };
type Row = { returnedToPool?: boolean;
  originalDealer?: string; plannedReallocation?: boolean; planningRequest?: RollingRequest; liveStageName?: string; liveTone?: string; v?: View;
  id: string; chassis: string; empty: boolean; line: string; source: string; group: string; portalGroup: string; status: string;
  planOrder: number | null; planRef: string; planWeld: string; planAssembly: string;
  regent: string; regentRank: number; regentDerived: boolean; ltRank: number; ltField: string; ltDate: string; issues: Issue[]; dealer: string; model: string; modelYear?: string; requestDate?: string; range: string; customer: string; orderId: string;
  production: null | { status: string; stage: string; location: string };
  cnActual: string; cnStart: string; cnPlanStart: string; cnPlanEnd: string; cnPlanMonth?: string; cnPlanCalc?: CnPlanCalc | null; cnForecast?: CnForecast | null; auActual: string; auStart: string; auPlanStart: string; auPlanEnd: string;
  today?: string; signedAt?: string; orderRow: number | null; forecast: string;
  cnEnd: string; cnEndActual: boolean; auEnd: string; auEndActual: boolean; auForecast?: AuForecast; build?: { month: string; seq: number; day: number; perDay: number };
  planStart: string; planEnd: string; expectedEnd: string; delay: number | null; cnMrp: string; auMrp: string; overdue: boolean; locked: boolean; warnings: string[]; live: Live | null;
  sapOrder?: SapOrder | null; port?: { code: string; zh: string; en: string; eta?: string };
  rollingOrder?: number; rollingKind?: 'customer' | 'stock'; stockRecommendation?: { admitted: boolean; cnStart: string; auEnd: string; arrival: string; reason: string }; dealerSite?: { slug: string; where: 'yard' | 'transit'; via?: 'pgi' | 'transport'; category: 'stock' | 'customer' | 'second'; since: string; days: number | null; arrive?: string; target: number };
};
type SapOrder = { type: 'plan' | 'production' | string; typeText: string; number: string; material: string; mrpStart: string; mrpFinish: string; delivery: string; salesOrder: string; status: string };
type AuForecast = { start?: string; beforeArrival?: string; kind?: 'towable' | 'srm' | 'srv'; seq?: number; order?: number; perDay?: number; stage?: string; note?: string; fixed?: 'portal' };
type AuForecastSummary = { towableStartsToday: number; towable: number; srm: number; srv: number; overflow: number; notInPortal?: number; campervanWeeks?: boolean; today: { date: string; towable: number; srm: number; srv: number } | null; last: string };
const KIND_NAME: Record<string, string> = { towable: 'Towable', srm: 'SRM', srv: 'SRV' };
type Issue = { code: string; level: 'error' | 'warn'; zh: string; en: string };
type SortKey = 'status' | 'date' | 'eta' | 'au';
/** Same as the server's etaKey: only the Dealer Portal Shipment page ETA; nothing filled in from Longtree or estimates. */
const etaOf = (r: Row) => r.live?.ship?.eta || '';
const NO_AU_FINISH = new Set(['transport']);
const KEY_ORDER: Record<string, string[]> = { transport: ['transportSince', 'cnEnd'], au: ['auEnd', 'cnEnd'], sea: ['eta', 'port', 'auEnd', 'cnEnd'], cn: ['cnEnd', 'auEnd'], locked: ['plan', 'cnEnd', 'auEnd'], rolling: ['rollingRef', 'stockAdmission', 'auEnd', 'cnEnd'], customers: ['stockAdmission', 'cnEnd', 'auEnd'], processing: ['cnEnd', 'auEnd'], dealership: [], later: ['cnEnd', 'auEnd'] };
type HandoverMonth = { month: string; stock: number; customer: number; second: number };
type DealerSummary = { slug: string; name: string; target: number; yard: { stock: number; customer: number; second: number; total: number }; transit: { stock: number; customer: number; second: number; total: number; transportStock?: number; transportCustomer?: number };
  handover: { months: HandoverMonth[]; thisMonth: HandoverMonth; avgStock: number; avgCustomer: number; avgSecond: number }; months: number; deliveredBy: string; pipeline: Record<string, number>; pipelineStock: number; pipelineCustomer: number;
  sold: number; projected: number; need: number; stockPicked: number; stockAvailable: number; customerPicked: number };
type Dealership = { deliveredBy: string; lockedLast: string; size: number; picked: number; customers: number; offsetDays: number; months: number; targetSource: string; dealers: DealerSummary[] };
type AdjustmentApplication = { enabled: boolean; requested: boolean; status: string; id: string | null; inputToken: string; planId: string | null; canApply: boolean; summary: { cancellations: number; delays: number; reallocations: number } | null; basis: { cancelled: number; shifted: number; reallocated: number; rollingBoundary: string } | null };
type LineTarget = { month:string; au:number; count:number; Towable:number; SRM:number; SRV:number };
type Payload = { sharedPlan?: {version:number; towableVersion?:number; savedAt:string|null; targets:LineTarget[]}; stockAdjustments?: AdjustmentApplication; balanced?: BalancedRolling; stockRolling?: { status: string; admitted: string[]; requested: string[] }; dealership?: Dealership | null; crmDone?: string[]; auForecast?: AuForecastSummary | null; campervanWeeksError?: string; cnForecast?: { field: string; count: number }; plan?: { name: string; source?: string; fallback?: boolean; files: string[]; activeUntil: string; count: number } | null; today: string; counts: Record<string, number>; completed: number; averages: Record<string, { days: number | null; count: number }>; rows: Row[]; groups: Group[]; stages: { id: string; zh: string; en: string; group: string }[]; refreshing?: boolean; sources: Record<string, { at: string; error: string; count: number; configured: boolean }> };

const EXEC = ['transport', 'au', 'sea', 'cn'];
const STAGE_TONE: Record<string, string> = { cn: '#b35c00', sea: '#1971c2', au: '#2b8a3e', done: '#5c677d' };
const FLAG_COLORS: Record<string, [string, string]> = { G: ['#2b8a3e', '#fff'], B: ['#1c7ed6', '#fff'], O: ['#f08c00', '#fff'], R: ['#e03131', '#fff'], Y: ['#fcc419', '#3d2c00'], M: ['#c2255c', '#fff'], P: ['#7048e8', '#fff'], D: ['#343a40', '#fff'] };
const CHIPS = [
  { id: 'overdue', zh: '已过国内计划上线日', en: 'Past CN plan start', test: (r: Row) => r.overdue },
  { id: 'station', zh: '同一工位 >14 天', en: 'Same station >14d', test: (r: Row) => (r.live?.daysAtStation ?? 0) > 14 },
  { id: 'issueErr', zh: '严重异常', en: 'Errors', test: (r: Row) => r.issues.some(i => i.level === 'error') },
  { id: 'issueAll', zh: '全部异常', en: 'All issues', test: (r: Row) => r.issues.length > 0 },
  { id: 'moved', zh: '分组与 Portal 不同', en: 'Group differs from Portal', test: (r: Row) => r.group !== r.portalGroup },
  { id: 'warn', zh: '有字段待补', en: 'Has warnings', test: (r: Row) => r.warnings.length > 0 },
] as const;

const ISSUE_SHORT: Record<string, [string, string]> = { inFactoryNoGr: ['在厂没 GR', 'In factory, no GR'], arrivedNoGr: ['到港没 GR', 'Arrived, no GR'], giOpen: ['已 GI 未排除', 'GI, still open'], grNoShip: ['GR 无发运记录', 'GR, no shipping'], crmBehind: ['CRM 落后', 'CRM behind'], crmAhead: ['CRM 超前', 'CRM ahead'], dateOrder: ['日期不对', 'Bad dates'], duplicate: ['重复出现', 'Duplicate'], notInPlan: ['不在排产计划', 'Not in plan'] };
const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const gridTheme = themeQuartz.withParams({
  fontFamily: '"Segoe UI", Inter, "Microsoft YaHei", sans-serif', fontSize: 12.5, headerFontSize: 12, headerFontWeight: 700,
  foregroundColor: '#1d2433', backgroundColor: '#fff', headerBackgroundColor: '#1f3352', headerTextColor: '#fff',
  borderColor: '#d9dee7', rowBorder: { color: '#e6e9ef', width: 1 }, columnBorder: { color: '#edf0f4', width: 1 },
  wrapperBorder: false, wrapperBorderRadius: 0, cellHorizontalPadding: 7, rowHoverColor: '#eef4ff', accentColor: '#2f5be0', headerColumnResizeHandleColor: '#5a7097',
});
const Two = ({ top, sub, strong }: { top: React.ReactNode; sub?: React.ReactNode; strong?: boolean }) => <div className="pl-two">{strong ? <strong>{top}</strong> : <span>{top}</span>}{sub ? <small>{sub}</small> : null}</div>;
function OnlineDate({ actual, expected, baseline, zh }: { actual: string; expected: string; baseline: string; zh: boolean }) {
  return <div className="pl-two" title={actual ? `${zh ? '源数据实际日期' : 'Actual'}：${actual}` : `${zh ? '预计日期；原计划' : 'Expected; baseline'}：${baseline || '—'}`}>
    <strong>{actual || expected || '—'}</strong>
    <small><span className={`pl-kind ${actual ? 'actual' : ''}`}>{actual ? (zh ? '实际' : 'Actual') : expected ? (zh ? '预计' : 'Expected') : (zh ? '待补日期' : 'No date')}</span>{!actual && baseline && baseline !== expected ? ` ${zh ? '原计划' : 'plan'} ${baseline}` : ''}</small></div>;
}

/** The finish stays the grid value for sorting and filtering. Only waiting vehicles have a second line. */
function AuFinish({ r, zh }: { r: Row; zh: boolean }) {
  const f = r.auForecast;
  if (r.build) return <Two strong top={r.auEnd} sub={zh ? '造车计划' : 'Build plan'} />;
  if (f?.note === 'notInPortal') return <span className="pl-late" title={zh ? 'Dealer Portal 房车排程没有这台车的上线周' : 'No start week in the Dealer Portal motorhome schedule'}>{zh ? 'Portal 排程里没有' : 'Not in Portal schedule'}</span>;
  const beyond = f?.note === 'overflow';
  const finish = r.auEnd || (beyond ? (zh ? '超出计划产能' : 'Beyond plan') : (zh ? '待排' : 'To schedule'));
  const kind = KIND_NAME[f?.kind || 'towable'];
  const basis = f?.fixed === 'portal' ? (zh ? `${kind} 按 Dealer Portal 排程周上线，25 个自然日后完工` : `${kind} finishes 25 calendar days after its Portal start week begins`)
    : f?.seq ? (zh ? `${kind} 第 ${f.seq} 台 · 当日产能 ${f.perDay} 台` : `${kind} #${f.seq} · daily capacity ${f.perDay}`) : '';
  const warning = f?.beforeArrival ? (zh ? `早于到港 ETA ${f.beforeArrival}` : `Before ETA ${f.beforeArrival}`) : '';
  return <div className="pl-two" title={[basis, warning].filter(Boolean).join(' · ')}>
    <strong className={beyond ? 'pl-late' : !r.auEnd ? 'pl-quiet' : undefined}>{finish}</strong>
    {f?.start && <small><span className={warning ? 'pl-late' : undefined}>{warning && '⚠ '}{zh ? '预计上线' : 'Est. start'} {f.start}</span></small>}
  </div>;
}

/** CN finish: the actual date once finished; otherwise "未下线" with the plan, red when the plan has passed. The plan is the
 *  day in the Longtree plan sheets. When the sheets give no day, the server works one out from the sheet's own start date
 *  on the 国内工厂 work calendar (cnPlanCalc: 总装计划上线 + 10 working days, else 钣焊计划上线 + 14); it is shown as 推算.
 *  A day Longtree typed into its 预计发布 column (cnForecast) goes before both: it is shown as 预计. */
const PAST_CN = new Set(['transport', 'au', 'sea']);
const daysSince = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
type CnPlan = { cnForecast?: CnForecast | null; cnPlanEnd?: string; cnPlanMonth?: string; cnPlanCalc?: CnPlanCalc | null };
const cnCalc = (r: CnPlan) => (r.cnForecast || r.cnPlanEnd ? null : r.cnPlanCalc || null);
const cnPlanDay = (r: CnPlan) => r.cnForecast?.date || r.cnPlanEnd || r.cnPlanCalc?.date || '';
const monthOf = (r: CnPlan, zh: boolean) => (zh ? `${Number((r.cnPlanMonth || '').slice(5))} 月` : r.cnPlanMonth || '');
/** The sheet names another month than the worked-out day falls in (e.g. 「总装2月计划」 for a car worked out to 01-29). */
const otherMonth = (r: CnPlan) => { const c = cnCalc(r); return Boolean(c && r.cnPlanMonth && c.date.slice(0, 7) !== r.cnPlanMonth); };
function CnFinish({ r, zh }: { r: Row; zh: boolean }) {
  if (r.cnEndActual) return <OnlineDate zh={zh} actual={r.cnEnd} expected={r.cnEnd} baseline={r.cnPlanEnd} />;
  const today = r.today || new Date().toISOString().slice(0, 10), day = cnPlanDay(r), late = day && day < today ? daysSince(day, today) : 0;
  const calc = cnCalc(r), plan = r.cnForecast ? <><span className="pl-kind">{zh ? '预计' : 'Fcst'}</span> {r.cnForecast.date}</>
    : calc ? <><span className="pl-kind">{zh ? '推算' : 'Est.'}</span> {calc.date}{otherMonth(r) && !late ? (zh ? ` · 表上 ${monthOf(r, zh)}` : ` · sheet ${monthOf(r, zh)}`) : ''}</> : planText(r, zh);
  if (PAST_CN.has(r.group)) return <div className="pl-two" title={zh ? '已离开 Longtree，但飞书没有总装入库日期' : 'Left Longtree, but no finish date in Longtree'}><strong className="pl-quiet">{zh ? '没有下线记录' : 'No finish record'}</strong><small>{plan}</small></div>;
  return <div className="pl-two" title={planBasis(r, zh) || (zh ? '还没有总装入库日期（飞书）；计划 = 飞书的「总装计划入库日期」。12-10 前已上线、飞书没有计划日期的车，沿用原 Excel 排产计划表的日期' : 'No finish date yet (Longtree); plan = 总装计划入库日期 in Feishu (cars already on the line before 12-10 without plan dates in Feishu keep the day of the old plan workbook)')}><strong className="pl-quiet">{zh ? '未下线' : 'Not finished'}</strong>
    <small>{plan}{late > 0 && <span className="pl-late">{zh ? ` 已超期 ${late} 天` : ` ${late} d overdue`}</span>}</small></div>;
}
/** Plan as text: Longtree's hand-typed day (预计); else the sheet's day; else the worked-out day (推算); else only a month
 *  (「总装1月计划」 → 计划 1 月); else nothing. */
function planText(r: Row, zh: boolean) {
  if (r.cnForecast) return `${zh ? '预计' : 'Forecast'} ${r.cnForecast.date}`;
  if (r.cnPlanEnd) return `${zh ? '计划' : 'Plan'} ${r.cnPlanEnd}`;
  if (r.cnPlanCalc) return `${zh ? '推算' : 'Est.'} ${r.cnPlanCalc.date}${otherMonth(r) ? (zh ? `（表上 ${monthOf(r, zh)}）` : ` (sheet ${monthOf(r, zh)})`) : ''}`;
  if (r.cnPlanMonth) return zh ? `计划 ${monthOf(r, zh)}` : `Plan ${r.cnPlanMonth}`;
  return '';
}
/** What our own figures say for a car whose day is Longtree's hand-typed one: the plan day, the worked-out day or the month. */
function replaced(r: Row, zh: boolean) {
  if (r.cnPlanEnd) return zh ? `计划 ${r.cnPlanEnd}（总装计划入库日期）` : `plan ${r.cnPlanEnd}`;
  if (r.cnPlanCalc) return zh ? `推算 ${r.cnPlanCalc.date}` : `estimate ${r.cnPlanCalc.date}`;
  return r.cnPlanMonth ? (zh ? `计划 ${monthOf(r, zh)}` : `plan ${r.cnPlanMonth}`) : '';
}
const forecastField = (r: Row) => r.cnForecast?.field || '预计发布';
/** Drawer: the plan text plus, for a 推算 day, the start date it was worked out from; for a 预计 day, where it comes from. */
function planDetail(r: Row, zh: boolean) {
  if (r.cnForecast) { const under = replaced(r, zh); return `${planText(r, zh)} · ${zh ? `飞书「${forecastField(r)}」手填` : `typed by Longtree in Feishu (${forecastField(r)})`}${under ? (zh ? `，原来是${under}` : `; was ${under}`) : ''}`; }
  const c = cnCalc(r), text = planText(r, zh); if (!c) return text;
  return `${text} · ${c.from === 'assembly' ? (zh ? '总装计划上线' : 'assembly start') : (zh ? '钣焊计划上线' : 'welding start')} ${c.start} + ${c.days} ${zh ? '个工作日' : 'working days'}`;
}
/** Hand corrections of the factory calendar that a worked-out day passed (2027-01-28 不排产 …). */
function calendarNote(c: CnPlanCalc, zh: boolean) {
  const off = c.adjusted?.off || [], on = c.adjusted?.on || [];
  if (!off.length && !on.length) return '';
  return zh ? `；日历手工调整：${[off.length ? `${off.join('、')} 不排产` : '', on.length ? `${on.join('、')} 排产` : ''].filter(Boolean).join('，')}`
    : `; calendar corrections: ${[off.length ? `${off.join(', ')} not worked` : '', on.length ? `${on.join(', ')} worked` : ''].filter(Boolean).join('; ')}`;
}
/** Why a day is 预计 or 推算: who typed it, or what the sheet says and the start date and working days it was worked out
 *  from. '' for a sheet day. */
function planBasis(r: Row, zh: boolean) {
  if (r.cnForecast) { const under = replaced(r, zh);
    return zh ? `预计：Longtree 在飞书「${forecastField(r)}」手填的日期，优先于网站排出来的日期${under ? `（原来是${under}）` : ''}`
      : `Forecast: typed by Longtree in Feishu (${forecastField(r)}); it goes before our own date${under ? ` (was ${under})` : ''}`; }
  const c = cnCalc(r); if (!c) return '';
  const node = c.from === 'assembly' ? (zh ? '总装计划上线' : 'assembly plan start') : (zh ? '钣焊计划上线' : 'welding plan start');
  const sheet = r.cnPlanMonth ? (zh ? `只写了「总装 ${monthOf(r, zh)}计划」` : `only gives the month (${r.cnPlanMonth})`) : (zh ? '还没有总装计划入库日期' : 'has no planned finish day yet');
  return zh ? `推算：Longtree（飞书）${sheet}；按${node} ${c.start} + ${c.days} 个工作日算出（国内工厂工作日历：周末、假期、工厂停排不算，周六增班算${calendarNote(c, zh)}）`
    : `Estimated: Longtree (Feishu) ${sheet}; ${node} ${c.start} + ${c.days} factory working days (China factory work calendar${calendarNote(c, zh)})`;
}
/** Sorting on this page uses the worked-out day too. (The server's own order does not: see cnFinishKey in production-line.mjs.) */
export const cnFinishKey = (r: CnPlan & { cnEndActual?: boolean; cnEnd?: string }) => (r.cnEndActual ? r.cnEnd : cnPlanDay(r) || (r.cnPlanMonth ? `${r.cnPlanMonth}-32` : '')) || '';

const LT_NODES: [keyof Live, string, string][] = [['ata', '实际到港', 'Arrived AU port'], ['atd', '实际离港', 'Left CN port'], ['shippedAt', '发运', 'Shipped'], ['finishedAt', '总装入库', 'Finished'], ['assemblyAt', '总装上线', 'Assembly'], ['weldAt', '钣焊上线', 'Welding'], ['furnitureAt', '家具上线', 'Furniture'], ['orderAt', '订单接收', 'Order received']];
const LOCATION_ZH: Record<string, string> = { received: '已接收', 'pre-assembly': '预装', production: '生产', qc: '质检', transport: '待运输' };
/** The four live facts as plain results, plus a first reading that does not change the Portal group. */
function viewOf(r: Row, zh: boolean, today: string, stageName: (id?: string) => string, groupName: (id: string) => string, ltDown: string, prodDown: string, sapDown: string): View | undefined {
  const l = r.live; if (!l) return undefined;
  const node = LT_NODES.find(([f]) => { const d = l[f] as string; return d && d <= today; });
  const future = !node ? '' : '';
  const ltSub = !l.inLongtree ? '' : l.atd && !l.ata ? `${zh ? '预计到港' : 'ETA'} ${l.eta || '—'}` : l.shippedAt && !l.atd ? `${zh ? '预计离港' : 'ETD'} ${l.etd || '—'}` : Object.values(l.notes || {})[0] || future;
  const differs = r.group !== r.portalGroup;
  return {
    grText: sapDown || (l.grAt ? (zh ? '已 GR' : 'GR done') : (zh ? '未 GR' : 'No GR')),
    grSub: sapDown ? '' : l.grAt,
    giText: sapDown || (l.giAt ? (zh ? '已 GI' : 'GI done') : (zh ? '未 GI' : 'No GI')), giSub: sapDown ? '' : l.giAt ? `${l.giAt}${l.giDoc ? ` · ${l.giDoc}` : ''}` : '',
    ltText: ltDown ? ltDown : !l.inLongtree ? (zh ? '飞书表里还没有这台车' : 'Not in the Longtree table yet') : node ? `${zh ? node[1] : node[2]} · ${l[node[0]]}` : (zh ? '未开始' : 'Not started'), ltSub,
    prodText: prodDown ? prodDown : l.inProduction ? `${zh ? LOCATION_ZH[l.location] || l.location : l.location} · ${l.station || '—'}` : (zh ? '生产系统无此车' : 'Not in production API'),
    prodSub: !prodDown && l.inProduction ? `${zh ? '工位' : 'Station'} ${l.daysAtStation ?? '—'} ${zh ? '天' : 'd'}${l.enteredAt ? ` · ${zh ? '进厂' : 'in'} ${l.enteredAt}` : ''}` : '',
    judge: stageName(l.stage), judgeSub: differs ? `Portal：${groupName(r.portalGroup)}` : (l.days != null ? `${l.days} ${zh ? '天' : 'd'}` : ''), judgeTone: '', differs,
  };
}

export default function ProductionLineView({ zh, onOpenOrder, exportSlot }: { zh: boolean; onOpenOrder: (id: string) => void; exportSlot?: HTMLElement | null }) {
  const [exporting, setExporting] = useState(false);
  async function exportAll() { setExporting(true); try { await exportProductionLine(data as any); } finally { setExporting(false); } }
  const [data, setData] = useState<Payload | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const [group, setGroup] = useState('au'), [line, setLine] = useState('All'), [chip, setChip] = useState(''), [sort, setSort] = useState<SortKey>('status');
  const [query, setQuery] = useState(''), [dealer, setDealer] = useState(''), [detail, setDetail] = useState<Row | null>(null);
  const [orderType, setOrderType] = useState<'all' | 'stock' | 'customer'>('all');
  const grid = useRef<AgGridReact<Row>>(null);
  const fit = useFitHeight<HTMLDivElement>();
  const [shown, setShown] = useState<number | null>(null), [colFilters, setColFilters] = useState(0);
  const syncShown = () => { const api = grid.current?.api; if (!api) return; const n = Object.keys(api.getFilterModel() || {}).length; setColFilters(n); setShown(n ? api.getDisplayedRowCount() : null); };
  const clearColFilters = () => { grid.current?.api.setFilterModel(null); };
  async function load(refresh = false) {
    setBusy(true); setError('');
    try {
      const r = await fetch(`/api/production-line${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
      const body = await readApiResponse(r);
      if (!r.ok) throw new Error(body.error || (zh ? '产线数据读取失败' : 'Could not load production data'));
      setData(body);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  async function applyStockAdjustments(enabled: boolean) {
    const basis = data?.stockAdjustments; if (!basis) return;
    setApplying(true); setError('');
    try {
      const r = await fetch('/api/production-line/stock-adjustments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, expectedId: basis.id, inputToken: basis.inputToken, planId: basis.planId }) });
      const body = await readApiResponse(r); if (!r.ok) throw new Error(body.error || 'Could not apply inventory adjustments');
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setApplying(false); }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    const checkPlan = async () => {
      if (!data || busy || applying) return;
      try {
        const r = await fetch('/api/production-planning/shared',{cache:'no-store'});
        if (r.ok) {
          const plan = await r.json();
          if (plan.version !== (data.sharedPlan?.version ?? 0) ||
              (plan.towableVersion ?? 0) !== (data.sharedPlan?.towableVersion ?? 0)) void load();
        }
      } catch { /* Keep the last loaded line on a transient network failure. */ }
    };
    window.addEventListener('focus',checkPlan);
    return () => window.removeEventListener('focus',checkPlan);
  },[data,busy,applying]);
  const groups = data?.groups || [];
  const groupOf = (id: string) => groups.find(g => g.id === id);
  const stageName = (id?: string) => { const s = data?.stages.find(x => x.id === id); return s ? (zh ? s.zh : s.en) : ''; };
  const stageTone = (id?: string) => STAGE_TONE[data?.stages.find(x => x.id === id)?.group || 'cn'];
  const groupName = (id: string) => { const x = groups.find(g => g.id === id); return x ? (zh ? x.zh : x.en) : id; };
  // A source that is not configured or could not be read says so, instead of "not found" on every row.
  const down = (k: string, name: string) => { const x = data?.sources?.[k]; if (!x || x.count) return ''; return x.error === 'not configured' ? (zh ? `${name}未配置` : `${name} not configured`) : x.error ? (zh ? `${name}读取失败` : `${name} unavailable`) : ''; };
  const rows = useMemo(() => { const lt = down('longtree', zh ? '飞书' : 'Longtree '), pr = down('prod', zh ? '生产系统' : 'Production API '), sp = data?.sources?.sap?.count ? '' : (zh ? 'SAP 未连接' : 'SAP not connected');
    const requests: Row[] = data?.balanced?.status === 'ready' ? (data.balanced.proposal?.requests || []).map((a, i) => ({ id: `request-${a.id}`, chassis: '', empty: true, line: 'Towable', source: zh ? '补单建议' : 'New order suggestion', group: 'rolling', portalGroup: 'rolling', status: a.status === 'newOrder' ? (zh ? '需新建Stock订单' : 'New stock order needed') : (zh ? '库存/设置受限' : 'Inventory/settings blocked'), dealer: a.dealer, model: a.model, customer: 'Stock', range: '', issues: [], warnings: [], live: null, planningRequest: a, auEnd: a.auEnd, cnStart: a.cnStart, cnEnd: '', signedAt: '', production: null, planOrder: null, planRef: '', planWeld: '', planAssembly: '', regent: '', regentRank: 99, regentDerived: false, ltRank: 0, ltField: '', ltDate: '', orderId: '', orderRow: null, forecast: '', cnActual: '', cnPlanStart: a.cnStart, cnPlanEnd: '', auActual: '', auStart: '', auPlanStart: '', auPlanEnd: '', cnEndActual: false, auEndActual: false, planStart: a.cnStart, planEnd: a.auEnd, expectedEnd: a.auEnd, delay: null, cnMrp: '', auMrp: '', overdue: false, locked: false } satisfies Row)) : [];
    return [...(data?.rows || []), ...requests].map(r => ({ ...r, liveStageName: r.live ? stageName(r.live.stage) : '', liveTone: r.live ? stageTone(r.live.stage) : '', v: viewOf(r, zh, data?.today || '', stageName, groupName, lt, pr, sp) })); }, [data, zh]);
  const searching = query.trim().length > 0;
  const base = useMemo(() => rows.filter(r => {
    if (r.group === 'processing' && !String(r.customer || '').trim()) return false;
    if ((line !== 'All' && r.line !== line) || (dealer && r.dealer !== dealer)) return false;
    if (orderType === 'all') return true;
    if ((r.empty && !r.planningRequest) || r.build) return false;
    const type = r.group === 'dealership' ? r.dealerSite?.category : isStockCustomer(r.customer) ? 'stock' : 'customer';
    return type === orderType;
  }), [rows, line, dealer, orderType]);
  // The Dealership tab counts new stock in the five yards (as the Dealer Portal does); its list also has transit and customer vans.
  const counts = useMemo(() => Object.fromEntries(groups.map(g => [g.id, base.filter(r => !r.planningRequest && r.group === g.id && (g.id !== 'dealership' || (r.dealerSite?.where === 'yard' && r.dealerSite.category === 'stock'))).length])), [base, groups]);
  const inGroup = useMemo(() => base.filter(r => r.group === group), [base, group]);
  const chipCounts = useMemo(() => Object.fromEntries(CHIPS.map(c => [c.id, inGroup.filter(c.test).length])), [inGroup]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/[-\s]/g, '');
    let list = searching ? base.filter(r => [r.chassis, r.model, r.modelYear, r.dealer, r.customer, r.live?.station].some(v => String(v || '').toLowerCase().replace(/[-\s]/g, '').includes(q))) : inGroup;
    const c = CHIPS.find(x => x.id === chip);
    if (c && !searching) list = list.filter(c.test);
    const key = sort === 'date' ? (r: Row) => cnFinishKey(r) : sort === 'eta' ? etaOf : sort === 'au' ? (r: Row) => r.auEnd || '' : null;
    return key ? [...list].sort((a, b) => (key(a) || '9999').localeCompare(key(b) || '9999')) : list;
  }, [base, inGroup, query, chip, sort]);
  const dealers = useMemo(() => Array.from(new Set(rows.map(r => r.dealer).filter(Boolean))).sort(), [rows]);
  const exec = EXEC.includes(group) || searching;
  const g = groupOf(group);
  const band = (ids: string[]) => ids.reduce((n, id) => n + (counts[id] || 0), 0);

  const columns = useMemo<(ColDef<Row> | ColGroupDef<Row>)[]>(() => { const cols: (ColDef<Row> | ColGroupDef<Row>)[] = [
    { headerName: zh ? '下线时间 / 车辆' : 'Finish dates / vehicle', children: [
      { colId: 'cnEnd', headerName: zh ? '国内下线时间' : 'CN finish', pinned: 'left', width: 176, cellClass: 'pl-fit',
        headerTooltip: zh ? `已下线：飞书的总装入库日期。未下线：飞书的「总装计划入库日期」；还没有日期的，按总装计划上线 + 10 个工作日（只写了「总装N月计划」的按钣焊计划上线 + 14 个工作日）在国内工厂工作日历上推算，标「推算」。Longtree 在飞书「预计发布」列手填了日期的，优先用手填的，标「预计」${data?.cnForecast?.count ? `（现在 ${data.cnForecast.count} 台，列名「${data.cnForecast.field}」）` : '（现在还没有读到手填日期）'}。` : `Finished: the Longtree (Feishu) finish date. Not finished: 总装计划入库日期 in Feishu; without a day it is estimated on the China factory work calendar (assembly plan start + 10 working days; welding plan start + 14 when only a month is given). A day Longtree types into its 预计发布 column goes first (${data?.cnForecast?.count || 0} now).`,
        valueGetter: p => !p.data ? '' : p.data.build ? '' : p.data.cnEndActual ? p.data.cnEnd : (zh ? '未下线' : 'Not finished'),
        comparator: (_a: any, _b: any, na: any, nb: any) => cnFinishKey(na?.data || {}).localeCompare(cnFinishKey(nb?.data || {})),
        cellRenderer: (p: any) => p.data && (p.data.build ? <span className="pl-missing">{zh ? '待定' : 'TBC'}</span> : <CnFinish r={p.data} zh={zh} />) },
      { colId: 'auEnd', headerName: zh ? '澳洲下线（完工）时间' : 'AU finish', pinned: 'left', width: 158, valueGetter: p => p.data?.auEnd || '',
        headerTooltip: zh ? '上行是完工日，下行是预计上线日。Towable 从第一台 Received 起按工作日产能安排上线。SRM / SRV 上线后 25 个自然日完工。' : 'Finish above, estimated start below. Towable starts use daily capacity from the first Received vehicle. SRM / SRV finish 25 calendar days after their scheduled start.',
        cellRenderer: (p: any) => p.data && <AuFinish r={p.data} zh={zh} /> },
      { field: 'chassis', headerName: zh ? '车架号 / 订单' : 'Chassis / order', pinned: 'left', width: 150, cellRenderer: (p: any) => p.data && <div className="pl-two">{p.data.planningRequest ? <><strong>{zh ? '补单建议' : 'New order needed'}</strong><small>{zh ? '未建单 · 未占实际产能' : 'Not ordered · not booked'}</small></> : p.data.build ? <><strong>{`${p.data.build.month} #${p.data.build.seq}`}</strong><small>{zh ? `第 ${p.data.build.day} 个工作日 · 当天 ${p.data.build.perDay} 台` : `working day ${p.data.build.day} · ${p.data.build.perDay} that day`}</small></> : <><button className="chassis-link" onClick={() => setDetail(p.data)}>{p.data.empty ? 'Empty slot' : p.value}</button><small>{p.data.line} · {p.data.source}{p.data.returnedToPool ? (zh ? ' · 取消排产退回' : ' · returned from cancelled production') : ''}</small></>}</div> },
      { colId: 'issues', headerName: zh ? '异常' : 'Issues', pinned: 'left', width: 128, valueGetter: p => (p.data?.issues || []).map(i => ISSUE_SHORT[i.code]?.[zh ? 0 : 1] || i.code).join(zh ? '、' : ', '),
        tooltipValueGetter: p => (p.data?.issues || []).map(i => (zh ? i.zh : i.en)).join(zh ? '；' : '; ') || undefined,
        cellRenderer: (p: any) => p.data && p.data.issues.length > 0 && <div className="pl-issues">{p.data.issues.map((i: Issue) => <span key={i.code} className={`pl-issue ${i.level}`}>{ISSUE_SHORT[i.code]?.[zh ? 0 : 1] || i.code}</span>)}</div> },
    ] },
    { headerName: zh ? 'Dealer Portal 排产（分组按 Orderdesk 规则）' : 'Dealer Portal board (Orderdesk grouping)', children: [
      ...(['customers', 'rolling'].includes(group) || searching ? [{ colId: 'stockAdmission', headerName: zh ? '库存池补货建议' : 'Pool replenishment', width: 210,
        valueGetter: p => p.data?.planningRequest ? (p.data.planningRequest.status === 'newOrder' ? (zh ? '需新建Stock订单' : 'New stock order needed') : (zh ? '库存约束 · 暂不生产' : 'Inventory constraint · held')) : p.data?.stockRecommendation ? (p.data.stockRecommendation.admitted ? (zh ? '已确认Stock入线' : 'Confirmed stock admission') : (zh ? '推荐加入滚动线' : 'Recommended for rolling')) : '',
        cellRenderer: (p: any) => p.data?.planningRequest ? <Two strong top={p.value} sub={`${zh ? '目标AU完工' : 'Target AU finish'} ${p.data.planningRequest.requestedAu}`} /> : p.data?.stockRecommendation ? <Two strong top={p.value} sub={`${zh ? 'AU完工' : 'AU finish'} ${p.data.stockRecommendation.auEnd} · ${zh ? '到店' : 'arrival'} ${p.data.stockRecommendation.arrival}`} /> : <span className="pl-quiet">—</span> } as ColDef<Row>] : []),
      ...(group === 'locked' && !searching ? [{ colId: 'plan', headerName: zh ? 'Longtree 排产计划' : 'Longtree plan', width: 192, cellClass: 'pl-fit', valueGetter: (p: any) => p.data?.planOrder ? `#${p.data.planOrder}` : '',
        cellRenderer: (p: any) => {
          if (!p.data) return null;
          if (!p.data.planOrder) return <span className="pl-missing">{zh ? '不在计划' : 'Not in plan'}</span>;
          const weld = p.data.planWeld && `${zh ? '钣焊' : 'Weld'} ${p.data.planWeld}`;
          // 总装计划上线: a day, or only a month (飞书写「总装2月计划」→ '2027-02')
          const assy = p.data.planAssembly && `${zh ? '总装' : 'Assy'} ${/^\d{4}-\d{2}$/.test(p.data.planAssembly) && zh ? `${Number(p.data.planAssembly.slice(5))} 月计划` : p.data.planAssembly}`;
          // a plan workbook also has sheet rows (12月#63 / 1月#102); the Feishu plan is just the two plan dates
          return p.data.planRef
            ? <Two strong top={`#${p.data.planOrder} · ${p.data.planRef.replace(/20\d\d-(\d+)#/g, (_: string, m: string) => `${Number(m)}${zh ? '月' : '/'}#`)}`} sub={[weld, assy].filter(Boolean).join(' · ')} />
            : <Two strong top={[`#${p.data.planOrder}`, weld].filter(Boolean).join(' · ')} sub={assy || ''} />;
        } }] : []),
      { field: 'dealer', headerName: 'Dealer', width: 116, cellRenderer: (p: any) => p.data?.plannedReallocation ? <span title={`${zh ? '计划转配，原Dealer：' : 'Planned transfer from: '}${p.data.originalDealer}`}>{p.value} ↔</span> : p.value || <span className="pl-missing">{zh ? '待分配 Dealer' : 'No dealer'}</span> },
      { field: 'customer', headerName: 'Customer name', width: 190, tooltipField: 'customer', cellClass: 'pl-clip' },
      { field: 'modelYear', headerName: 'Model year', width: 90 },
      { field: 'requestDate', headerName: 'Request Delivery Date', headerTooltip: zh ? 'Orderdesk 订单的需求交付日期（SAP Commerce 导入，和排产表的「需求交付」相同）；空 = ASAP / 没有要求日期。不读 Dealer Portal。' : 'Request date of the Orderdesk order (SAP Commerce import, same as the schedule page); blank = ASAP / none. Not read from the Dealer Portal.', width: 118,
        comparator: (a: string, b: string) => (a || '~').localeCompare(b || '~') },
      { field: 'model', headerName: 'Model / Range', width: 118, cellRenderer: (p: any) => p.data && <Two strong top={p.data.model || (zh ? '未提供车型' : 'No model')} sub={p.data.range} /> },
      { colId: 'orderType', headerName: zh ? '订单类型' : 'Order type', width: 100,
        valueGetter: p => !p.data || p.data.empty && !p.data.planningRequest ? '' : p.data.group === 'dealership'
          ? (({ stock: 'New stock', customer: 'Customer', second: zh ? '二手' : '2nd hand' } as Record<string, string>)[p.data.dealerSite?.category || ''] || '')
          : isStockCustomer(p.data.customer) ? 'Stock' : 'Customer' },
      { colId: 'prodLocation', headerName: zh ? '生产库位' : 'Location', width: 92, valueGetter: p => p.data?.production?.location || '', cellRenderer: (p: any) => p.value || (p.data?.build ? '' : <span className="pl-missing">{zh ? '未提供' : '—'}</span>) },
      ...(!exec && !['customers', 'processing'].includes(group) ? [{ colId: 'scheduleState', headerName: zh ? '排产状态' : 'Schedule state', width: 150,
        valueGetter: (p: any) => !p.data ? '' : p.data.empty ? (p.data.dealer ? (zh ? '等待车架号' : 'Waiting for chassis') : (zh ? '待分配 Dealer / 车架号' : 'Needs dealer / chassis')) : p.data.group === 'processing' ? (zh ? '未签字' : 'Awaiting signed plans') : group === 'customers' ? (zh ? '待匹配 slot' : 'Needs slot') : group === 'later' ? (p.data.cnPlanStart ? (zh ? '60 天以外' : 'Beyond 60 days') : (zh ? '计划日期待补' : 'Plan date missing')) : p.data.locked ? (zh ? '已确认锁定' : 'Locked') : (zh ? '待确认' : 'To confirm'),
        cellRenderer: (p: any) => p.data && <div className="pl-two"><span className={`pl-tag ${p.data.overdue ? 'overdue' : 'neutral'}`}>{p.value}</span>{p.data.overdue && <small className="pl-delay">{zh ? '已过国内计划上线日' : 'Past CN plan start'}</small>}</div> } as ColDef<Row>] : []),
    ] },
    { headerName: zh ? 'SAP 订单（MRP）' : 'SAP order (MRP)', children: [
      { colId: 'sapType', headerName: zh ? 'Plan / Production order' : 'Plan / Production order', width: 150, headerTooltip: zh ? 'SAP 里这台车现在是 Plan order（计划订单）还是 Production order（生产订单）；Planning 电脑从 SAP 推送' : 'Whether SAP holds a planned order or a production order for this van (pushed from the Planning computer)',
        valueGetter: p => p.data?.sapOrder?.typeText || '',
        cellRenderer: (p: any) => { if (!p.data || p.data.empty) return null; const o: SapOrder | null | undefined = p.data.sapOrder; if (!o) return <span className="pl-missing">{zh ? 'SAP 无订单' : 'None in SAP'}</span>;
          return <Two strong top={<span className={`pl-tag ${o.type === 'production' ? 'au' : 'neutral'}`}>{o.typeText}</span>} sub={`${o.number}${o.status ? ` · ${o.status}` : ''}`} />; } },
      { colId: 'mrp', headerName: zh ? 'MRP 日期' : 'MRP date', width: 130, headerTooltip: zh ? 'SAP MRP 按销售订单的交付日期（Delivery date）倒推出来的订单开始日期；下面一行是交付日期' : 'Order start date that SAP MRP works out backwards from the sales order delivery date; delivery date below',
        valueGetter: p => p.data?.sapOrder?.mrpStart || '', comparator: (a: string, b: string) => (a || '~').localeCompare(b || '~'),
        tooltipValueGetter: p => { const o = p.data?.sapOrder; return o ? [`${zh ? '开始' : 'Start'} ${o.mrpStart || '—'}`, `${zh ? '完成' : 'Finish'} ${o.mrpFinish || '—'}`, `${zh ? '交付日期' : 'Delivery'} ${o.delivery || '—'}`, o.salesOrder ? `SO ${o.salesOrder}` : ''].filter(Boolean).join(' · ') : undefined; },
        cellRenderer: (p: any) => { const o: SapOrder | null | undefined = p.data?.sapOrder; return o ? (o.mrpStart ? <Two strong top={o.mrpStart} sub={o.delivery ? `${zh ? '交付' : 'Delivery'} ${o.delivery}` : ''} /> : <span className="pl-missing" title={zh ? 'SAP 里是 2050-12-31 之类的占位日期：交付日期还没定，MRP 没排' : 'SAP holds a 2050 placeholder: no delivery date yet'}>{zh ? '未定（SAP 2050 占位）' : 'Not set (SAP 2050)'}</span>) : null; } },
      ...(['au', 'rolling'].includes(group) || searching ? [{ colId: 'bom', headerName: zh ? 'BOM 物料号' : 'BOM material', width: 150, headerTooltip: zh ? 'SAP Plan / Production order 上的物料号（BOM 表头物料）' : 'Material of the SAP planned / production order (BOM header)',
        valueGetter: (p: any) => p.data?.sapOrder?.material || '', cellRenderer: (p: any) => p.data && !p.data.empty ? (p.data.sapOrder?.material || <span className="pl-missing">—</span>) : null } as ColDef<Row>] : []),
    ] },
    { headerName: zh ? '实时来源' : 'Live sources', children: [
      { colId: 'longtree', headerName: zh ? '飞书 Longtree' : 'Longtree (Feishu)', width: 176, valueGetter: p => p.data?.v?.ltText || '', tooltipValueGetter: p => p.data?.v?.ltSub || undefined, cellRenderer: (p: any) => p.data?.v && <Two top={p.data.v.ltText} sub={p.data.v.ltSub} /> },
      { colId: 'ship', headerName: zh ? '集装箱 · 船 · ETA' : 'Container · vessel · ETA', width: 250, valueGetter: p => p.data?.live?.ship?.voyage || '',
        tooltipValueGetter: p => { const x = p.data?.live?.ship; return x ? [`${zh ? '集装箱' : 'Container'} ${x.container}`, x.voyage, `${zh ? '船状态' : 'Vessel'}：${x.vesselStatus || '—'}`, `${zh ? '发船' : 'Shipping'}：${x.shippingText || '—'}`, `ETA：${x.etaText || '—'}`, `${x.classification || ''} ${x.confidence || ''}`.trim(), x.containerGr ? `${zh ? '集装箱 GR' : 'Container GR'} ${x.containerGr}` : ''].filter(Boolean).join(' · ') : undefined; },
        cellRenderer: (p: any) => { const x = p.data?.live?.ship; if (!p.data?.live) return null; if (!x) return <span className="pl-missing">{zh ? '船运页没有' : 'Not in shipping'}</span>;
          const eta = x.arrived ? (zh ? '已到港' : 'Arrived') : x.eta ? `ETA ${x.eta}` : (x.etaText || (zh ? 'ETA 待定' : 'ETA TBC'));
          return <Two top={<><b className={x.arrived ? 'pl-ontime' : ''}>{eta}</b>{x.confidence && !x.arrived ? <span className={`pl-conf ${x.confidence.toLowerCase()}`}>{x.confidence}</span> : null}</>} sub={<span className="pl-clip" title={`${x.container} · ${x.voyage}`}>{x.container} · {x.voyage}</span>} />; } },
      { colId: 'gr', headerName: 'GR', width: 190, tooltipValueGetter: p => p.data?.live?.po ? `PO ${p.data.live.po} · ${p.data.live.grDoc}` : undefined, valueGetter: p => p.data?.v?.grSub || p.data?.v?.grText || '', cellRenderer: (p: any) => p.data?.v && <div className="pl-two"><span className={`pl-yes ${p.data.live.grAt ? 'on' : ''}`}>{p.data.v.grText}</span><small>{p.data.v.grSub}</small></div> },
      { colId: 'gi', headerName: 'GI', width: 150, valueGetter: p => p.data?.v?.giSub || p.data?.v?.giText || '', cellRenderer: (p: any) => p.data?.v && <div className="pl-two"><span className={`pl-yes ${p.data.live.giAt ? 'on' : ''}`}>{p.data.v.giText}</span><small>{p.data.v.giSub}</small></div> },
      { colId: 'judge', headerName: zh ? '初步判断' : 'First reading', width: 140, valueGetter: p => p.data?.v?.judge || '',
        cellRenderer: (p: any) => p.data?.v && <div className="pl-two"><span className="pl-stage" style={{ background: p.data.liveTone, alignSelf: 'flex-start' }}>{p.data.v.judge}</span><small className={p.data.v.differs ? 'pl-delay' : ''}>{p.data.v.judgeSub}</small></div> },
    ] },
  ];
    if (group === 'dealership' && !searching) {
      const site = (p: any) => p.data?.dealerSite;
      return [{ headerName: zh ? '五家直营店 · 店里和在途（Dealer Portal）' : 'Our five dealerships · yard and transit (Dealer Portal)', children: [
        { field: 'dealer', headerName: 'Dealer', width: 120 },
        { colId: 'where', headerName: zh ? '位置' : 'Where', width: 90, valueGetter: (p: any) => site(p)?.where === 'yard' ? (zh ? '在店' : 'In yard') : (zh ? '在途' : 'In transit'),
          cellRenderer: (p: any) => p.data && <span className={`pl-tag ${site(p)?.where === 'yard' ? 'neutral' : 'sea'}`}>{p.value}</span> },
        { colId: 'category', headerName: zh ? '类型' : 'Type', width: 100, valueGetter: (p: any) => ({ stock: 'New stock', customer: 'Customer', second: zh ? '二手' : '2nd hand' } as Record<string, string>)[site(p)?.category] || '' },
        { field: 'chassis', headerName: zh ? '车架号' : 'Chassis', width: 170 },
        { field: 'model', headerName: zh ? '车型' : 'Model', width: 150 },
        { field: 'modelYear', headerName: zh ? '年款' : 'Model Year', width: 108, cellRenderer: (p: any) => p.value || <span className="pl-missing">—</span> },
        { field: 'range', headerName: 'Range', width: 80 },
        { field: 'customer', headerName: zh ? '客户' : 'Customer', width: 200 },
        { colId: 'since', headerName: zh ? '进店 / PGI 日期' : 'In yard / PGI date', width: 130, valueGetter: (p: any) => site(p)?.since || '' },
        { colId: 'days', headerName: zh ? '天数' : 'Days', width: 90, valueGetter: (p: any) => site(p)?.days ?? null, valueFormatter: (p: any) => p.value == null ? '—' : String(p.value) },
        { colId: 'arrive', headerName: zh ? '预计到店' : 'Expected at dealer', width: 130, valueGetter: (p: any) => site(p)?.where === 'transit' ? site(p)?.arrive || '' : '',
          tooltipValueGetter: () => (zh ? '在途：PGI 日期 + 路上天数（Frankston、Geelong 1 天，St James、Launceston 20 天；Traralgon 暂不计算）；已过了还没进店的按今天' : 'Transit: PGI + travel days'),
          cellRenderer: (p: any) => site(p)?.where !== 'transit' ? null : p.value || <span className="pl-missing">{zh ? '暂不计算' : 'Not calculated'}</span> },
      ] }];
    }
    if (!searching && KEY_ORDER[group]) {
      const head = cols[0] as ColGroupDef<Row>, rest = cols.slice(1) as ColGroupDef<Row>[];
      const pool = new Map<string, any>(head.children.map((c: any) => [c.colId || c.field, c]));
      for (const g of rest) { const plan = g.children.find((c: any) => c.colId === 'plan'); if (plan) { pool.set('plan', { ...plan, pinned: 'left' }); g.children = g.children.filter((c: any) => c.colId !== 'plan'); } }
      pool.set('eta', { colId: 'eta', headerName: zh ? '到港 ETA' : 'Port ETA', pinned: 'left', width: 140, valueGetter: (p: any) => p.data ? etaOf(p.data) : '',
        cellRenderer: (p: any) => { if (!p.data) return null; const v = etaOf(p.data), ship = p.data.live?.ship, arrived = Boolean(ship?.arrived);
          return v ? <div className="pl-two" title={zh ? '取自 Dealer Portal 船运页（Shipment）' : 'From the Dealer Portal Shipment page'}><strong>{v}</strong><small><span className={`pl-kind ${arrived ? 'actual' : ''}`}>{arrived ? (zh ? '已到墨尔本港' : 'At Melbourne') : (zh ? '船期 ETA' : 'Vessel ETA')}</span>{!arrived && ship?.confidence ? ` ${ship.confidence}` : ''}</small></div>
            : <span className="pl-missing" title={zh ? 'Dealer Portal 船运页（Shipment）里还没有这台车的 ETA；不用飞书或估算补' : 'Not on the Dealer Portal Shipment page yet; not filled in'}>{ship ? (zh ? 'Shipment 没有 ETA' : 'No Shipment ETA') : (zh ? 'Shipment 没有这台车' : 'Not on Shipment')}</span>; } });
      pool.set('port', { colId: 'port', headerName: zh ? '墨尔本港' : 'Melbourne port', pinned: 'left', width: 170, headerTooltip: zh ? '是不是已经到了墨尔本港：只看 Dealer Portal 船运页（Shipment）的船状态和集装箱收货；飞书的到港日期不说是哪个港，不用' : 'Arrived in Melbourne? Only from the Dealer Portal Shipment page (vessel status, container GR); Longtree arrival is not used',
        valueGetter: (p: any) => p.data?.port ? (zh ? p.data.port.zh : p.data.port.en) : '',
        cellRenderer: (p: any) => { const x = p.data?.port; if (!x) return null; const tone = x.code === 'melbourne' || x.code === 'received' ? 'au' : x.code === 'overdue' ? 'overdue' : x.code === 'onWater' ? 'sea' : 'neutral';
          return <span className={`pl-tag ${tone} pl-clip`} style={{ maxWidth: '100%' }} title={zh ? x.zh : x.en}>{zh ? x.zh : x.en}</span>; } });
      pool.set('transportSince', { colId: 'transportSince', headerName: zh ? '进入 Transport' : 'At Transport since', pinned: 'left', width: 140, valueGetter: (p: any) => String(p.data?.live?.stationSince || p.data?.live?.enteredAt || '').slice(0, 10),
        cellRenderer: (p: any) => { const d = String(p.data?.live?.stationSince || p.data?.live?.enteredAt || '').slice(0, 10); return p.data && (d ? <div className="pl-two"><strong>{d}</strong><small>{p.data.live.daysAtStation != null ? (zh ? `已 ${p.data.live.daysAtStation} 天` : `${p.data.live.daysAtStation} days`) : ''}</small></div> : <span className="pl-missing">—</span>); } });
      pool.set('rollingRef', { colId: 'rollingRef', headerName: zh ? '滚动排产' : 'Rolling line', pinned: 'left', width: 150, valueGetter: (p: any) => p.data?.rollingOrder ?? null,
        cellRenderer: (p: any) => p.data && p.data.rollingOrder ? <Two strong top={`#${p.data.rollingOrder} · ${p.data.rollingKind === 'stock' ? 'Stock ✓' : 'Customer'}`} sub={p.data.orderRow ? (zh ? `排产表第 ${p.data.orderRow} 行` : `Orderlist row ${p.data.orderRow}`) : ''} /> : null });
      const order = KEY_ORDER[group], first = order.map(k => pool.get(k)).filter(Boolean);
      const others = head.children.filter((c: any) => !order.includes(c.colId || c.field) && !(NO_AU_FINISH.has(group) && c.colId === 'auEnd'));
      return [{ ...head, headerName: zh ? '关键日期 / 车辆' : 'Key dates / vehicle', children: [...first, ...others] }, ...rest];
    }
    return cols;
  }, [zh, group, exec, searching, data]);

  const defaultColDef = useMemo<ColDef<Row>>(() => ({ resizable: true, sortable: true, suppressMovable: true, wrapHeaderText: true, autoHeaderHeight: true, filter: ValueFilter, filterParams: { zh } }), [zh]);
  function exportCsv() { grid.current?.api.exportDataAsCsv({ fileName: `Production-line-${g?.id || 'search'}-${data?.today || ''}.csv` }); }
  const src = data?.sources || {};
  const srcLabel: Record<string, string> = { portal: zh ? 'Dealer Portal（排产）' : 'Dealer Portal (board)', longtree: 'Longtree', prod: zh ? '澳洲生产' : 'AU production', sap: 'SAP GR / GI', tms: zh ? '船运（Portal）' : 'Shipping (Portal)', plan: zh ? '月产量（Portal，5 分钟）' : 'Monthly plan (Portal, 5 min)' };
  const avg = g?.phase ? data?.averages?.[g.phase] : null;
  const pick = (id: string) => { setGroup(id); setChip(''); setQuery(''); clearColFilters(); setTimeout(() => { const api = grid.current?.api; if (api?.getDisplayedRowCount()) api.ensureIndexVisible(0, 'top'); }, 0); };
  const srcText = (k: string) => src[k]?.error === 'not configured' ? (zh ? '未配置' : 'not configured') : src[k]?.error === 'no upload yet' ? (zh ? '内网电脑还没有推送' : 'no upload from the in-network PC yet') : src[k]?.error ? `${zh ? '读取失败，显示上次数据' : 'failed, showing last copy'}：${src[k].error}` : time(src[k]?.at);
  const card = (ids: string[], Icon: any, step: string, sub: string, target: string) =>
    <button className={`pl-band ${ids.includes(group) && !searching ? 'on' : ''}`} onClick={() => pick(target)}><Icon size={20} /><div><span>{step}</span><strong>{band(ids).toLocaleString()} <small>{zh ? '辆' : ''}</small></strong><p>{sub}</p></div></button>;
  const planNote = !data?.plan || group !== 'locked' ? ''
    : data.plan.source === 'longtree' && !data.plan.count ? (zh ? '⚠ 飞书里没有读到任何「钣焊计划上线日期」，所以排产锁定线是空的（Excel 排产计划表已过期，不再沿用）' : '⚠ No 钣焊计划上线 date could be read from Feishu, so the locked line is empty (the plan workbooks have expired)')
    : data.plan.source === 'longtree' ? (zh ? `按飞书「钣焊计划上线日期」：有日期的 ${data.plan.count} 台里还没上线的在这里，按这个日期排；没有日期的留在订单池` : `By the Longtree (Feishu) 钣焊计划上线 date: of the ${data.plan.count} cars that have one, those not started yet are here, in that order; cars without one stay in the order pool`)
      : data.plan.fallback ? (zh ? `⚠ 飞书里没有读到任何「钣焊计划上线日期」，暂时沿用 Excel 排产计划表的顺序（${data.plan.files.join('、')}，到 ${data.plan.activeUntil}）` : `⚠ No 钣焊计划上线 date could be read from Feishu: still ordered by the plan workbooks (until ${data.plan.activeUntil})`)
      : (zh ? `按 ${data.plan.files.join('、')} 的顺序排（一次性，${data.plan.activeUntil} 后恢复 Portal 规则）` : `Ordered by the Longtree Nov / Dec plan (one-off, until ${data.plan.activeUntil})`);
  const dl = data?.dealership;
  const fc = data?.auForecast, next = fc?.today;
  const fcNote = fc && group === 'au' ? [
    zh ? `今日 Towable 预计上线 ${fc.towableStartsToday} 台` : `Towable starts today ${fc.towableStartsToday}`,
    next && (zh ? `${next.date} 预计下线 ${next.towable + next.srm + next.srv} 台（Towable ${next.towable} · SRM ${next.srm} · SRV ${next.srv}）` : `${next.date} finishes ${next.towable + next.srm + next.srv} (Towable ${next.towable} · SRM ${next.srm} · SRV ${next.srv})`),
    fc.last && (zh ? `排到 ${fc.last}` : `Last finish ${fc.last}`),
    fc.overflow && (zh ? `${fc.overflow} 台超出计划产能` : `${fc.overflow} beyond capacity`),
    data?.campervanWeeksError && (zh ? `⚠ 没读到 Dealer Portal 房车排程（${data.campervanWeeksError}），SRV / SRM 暂按月度数量安排上线` : '⚠ Portal schedule unavailable. SRV / SRM starts use monthly capacity.'),
    fc.notInPortal && (zh ? `${fc.notInPortal} 台 SRV / SRM 在 Portal 排程里没有` : `${fc.notInPortal} SRV / SRM missing from the Portal schedule`),
  ].filter(Boolean).join(' · ') : '';
  const note = searching ? (zh ? '在所有分组里搜索' : 'Searching every group') : [planNote, fcNote, g?.note].filter(Boolean).join(' · ');

  return <section className="table-panel schedule-panel pl-panel">
    {data?.stockAdjustments && (data.stockAdjustments.canApply || data.stockAdjustments.enabled) && <>
      <div className="sf-rolling-toolbar">
        <label><input type="checkbox" checked={data.stockAdjustments.enabled} disabled={busy || applying}
          onChange={e => void applyStockAdjustments(e.target.checked)} /> {zh ? '应用已保存的库存调整方案（延期、取消及转配）' : 'Apply saved inventory adjustments (delays, cancellations and reallocations)'}</label>
        {applying && <span>{zh ? '正在应用…' : 'Applying…'}</span>}
      </div>
      <p className="da-note">{data.stockAdjustments.enabled
        ? (zh ? `已应用保存方案：取消排产退回订单池 ${data.stockAdjustments.basis?.cancelled || 0} 台；延期 ${data.stockAdjustments.summary?.delays || 0} 台；Reallocation ${data.stockAdjustments.summary?.reallocations || 0} 台。调整后锁定线末台AU完工 ${data.stockAdjustments.basis?.rollingBoundary || '—'}。请重新按数量排产。` : `Saved inventory adjustments applied. ${data.stockAdjustments.basis?.cancelled || 0} cancellations returned to the pool; ${data.stockAdjustments.summary?.delays || 0} delays; ${data.stockAdjustments.summary?.reallocations || 0} reallocations. Adjusted locked-line tail: ${data.stockAdjustments.basis?.rollingBoundary || '—'}. Generate the rolling quantity next.`)
        : (zh ? '取消排产的车辆将返回订单池，转配将更改接收经销商。' : 'Cancellations return vehicles to the pool. Reallocations change the receiving dealer.')}</p>
    </>}
    {data?.stockAdjustments?.status === 'stale' && <p className="da-note" role="status">{zh ? '原库存调整方案已失效，已暂停应用。' : 'The previous inventory adjustments are out of date and no longer apply.'}</p>}
    <div className="pl-overview">
      {card(['dealership'], Store, 'Dealership', dl ? (zh ? `在途 ${dl.dealers.reduce((n, d) => n + d.transit.total, 0)} · 月均交付 stock ${dl.dealers.reduce((n, d) => n + d.handover.avgStock, 0).toFixed(0)}` : `Transit ${dl.dealers.reduce((n, d) => n + d.transit.total, 0)}`) : '', 'dealership')}
      {card(['transport', 'au', 'sea', 'cn'], Factory, zh ? '01 · 产线执行' : '01 · Execution', `Transport ${counts.transport ?? 0} · ${zh ? '澳洲' : 'AU'} ${counts.au ?? 0} · ${zh ? '海运' : 'Sea'} ${counts.sea ?? 0} · ${zh ? '国内' : 'CN'} ${counts.cn ?? 0}`, 'transport')}
      {card(['locked', 'rolling'], CalendarDays, zh ? '02 · 滚动 60 天' : '02 · Rolling 60 days', `${zh ? '锁定' : 'Locked'} ${counts.locked ?? 0} · ${zh ? '滚动' : 'Rolling'} ${counts.rolling ?? 0}${dl ? ` / ${dl.size}` : ''}`, 'locked')}
      {card(['customers', 'processing'], Layers, zh ? '03 · 订单处理' : '03 · Orders', `${zh ? '库存订单池' : 'Stock order pool'} ${counts.customers ?? 0} · ${zh ? '处理中订单' : 'Orders in progress'} ${counts.processing ?? 0}`, 'customers')}
      <div className="pl-band static"><div><span>{zh ? '已排除已发运' : 'Dispatched (excluded)'}</span><strong>{(data?.completed ?? 0).toLocaleString()}</strong><p>{rows.filter(r => !r.build && !r.planningRequest).length.toLocaleString()} {zh ? '条未发运车辆' : 'open vehicles'}{data?.crmDone?.length ? <span title={data.crmDone.join(', ')}> · {zh ? `CRM 已完工移出 ${data.crmDone.length}` : `CRM finished removed ${data.crmDone.length}`}</span> : null}</p></div></div>
    </div>
    {data?.sharedPlan && <div className="pl-targets">
      <a href="#production-planning"><CalendarDays size={16}/>{zh?'澳洲下线目标':'AU targets'}</a>
      {data.sharedPlan.targets.map(t => <span key={t.month}
        title={t.month+' · Towable '+t.Towable+' · SRM '+t.SRM+' · SRV '+t.SRV}>
        {zh?Number(t.month.slice(-2))+' 月':new Date(t.month+'-01T12:00Z').toLocaleString('en-AU',{month:'short'})}
        <b>{t.au}</b>
        {t.count!==t.au && <small>{zh?'已排 ':'Assigned '}{t.count}</small>}
      </span>)}
      <a href="#monthly-schedule">{zh?'当月与下月排程':'Monthly schedule'} ↗</a>
    </div>}
    <div className="pl-tabs" role="tablist">
      {groups.map(x => { const on = group === x.id && !searching;
        return <button key={x.id} role="tab" aria-selected={on} className={`pl-tab ${x.id} ${on ? 'on' : ''}`} onClick={() => pick(x.id)}>{zh ? x.zh : x.en}<b>{(counts[x.id] ?? 0).toLocaleString()}</b></button>; })}
      <i className="pl-break" aria-hidden="true" />
      <span className="pl-tabnote" title={note}>{searching && <strong>{zh ? `搜索「${query}」` : `Search "${query}"`}</strong>}{shown != null && <b>{shown.toLocaleString()} / </b>}<b>{visible.length.toLocaleString()}</b>{zh ? ' 条' : ' rows'} · {note}{avg && avg.days != null && !searching ? ` · ${zh ? '已完成节点平均' : 'avg completed stage'} ${avg.days} ${zh ? '天' : 'd'}` : ''}</span>
      <div className="pl-sources">
        {Object.entries(srcLabel).map(([k, l]) => <span key={k} className={src[k]?.error ? 'bad' : 'ok'} title={`${l} · ${srcText(k)}`}>{l}{src[k]?.error ? ` · ${src[k]?.error === 'not configured' ? (zh ? '未配置' : 'not configured') : (zh ? '有问题' : 'issue')}` : ''}</span>)}
      </div>
      <button className="pl-export" onClick={exportCsv} disabled={!visible.length} title={zh ? '只导出当前页签' : 'Current tab only'}><ArrowDownToLine size={13} />CSV</button>
      {exportSlot && createPortal(<Button className="action primary export-main" disabled={exporting || !data} onClick={() => void exportAll()} title={zh ? '全部页签：页签数量 + 每个页签一张明细表（含 Regent 生产）+ 全部车辆' : 'All tabs: counts, one sheet per tab, all vehicles'}><ArrowDownToLine size={18} />{exporting ? (zh ? '正在导出' : 'Exporting') : (zh ? '导出 Excel' : 'Export Excel')}</Button>, exportSlot)}
      <button aria-label={zh ? '刷新' : 'Refresh'} title={zh ? '刷新' : 'Refresh'} className={busy || data?.refreshing ? 'icon-button spinning' : 'icon-button'} disabled={busy} onClick={() => void load(true)}><RefreshCw size={14} /></button>
    </div>
    {group === 'dealership' && !searching && dl && <p className="pl-dealer-note">{zh ? `五家店里 new stock ${dl.dealers.reduce((n, d) => n + d.yard.stock, 0)} 台、在途 ${dl.dealers.reduce((n, d) => n + d.transit.total - (d.transit.transportStock || 0) - (d.transit.transportCustomer || 0), 0)} 台；交付、目标库存、还缺多少见左侧「Dealer 分析」页。` : 'Handovers, targets and stock needs: see the Dealer analysis page.'}</p>}
    {(group === 'rolling' || group === 'customers') && !searching && data?.stockRolling && data.stockRolling.admitted.length > 0 &&
      <p className="pl-dealer-note">{zh ? `已选 Stock ${data.stockRolling.admitted.length} 台。` : `${data.stockRolling.admitted.length} stock orders selected.`}</p>}
    {group === 'rolling' && !searching && data?.balanced && (data.balanced.canGenerate || data.balanced.proposal) &&
      <BalancedRollingPanel data={data.balanced} zh={zh} disabled={busy || applying} reload={() => load()} />}
    <div className="schedule-toolbar pl-toolbar">
      <div className="seg" role="group">{[['All', zh ? '全部' : 'All'], ['SRV', 'SRV'], ['SRM', 'SRM'], ['Towable', 'Towable']].map(([v, l]) => <button key={v} aria-pressed={line === v} onClick={() => setLine(v)}>{l}</button>)}</div>
      {!searching && <div className="chips">{CHIPS.map(c => <button key={c.id} className={`chip ${chip === c.id ? 'on' : ''}`} onClick={() => setChip(chip === c.id ? '' : c.id)}><i style={{ background: chipCounts[c.id] ? '#ffe3e3' : '#f1f3f5', color: chipCounts[c.id] ? '#c92a2a' : '#868e96' }}>{chipCounts[c.id] ?? 0}</i>{zh ? c.zh : c.en}</button>)}</div>}
      <div className="pl-toolbar-right">
        {colFilters > 0 && <button className="pl-clear-filters" onClick={clearColFilters}><X size={13} />{zh ? `清除列筛选（${colFilters}）` : `Clear column filters (${colFilters})`}</button>}
        <label className="search"><Search size={15} /><input placeholder={zh ? '车架号、Dealer、车型或客户…' : 'Chassis, dealer, model or customer…'} value={query} onChange={e => setQuery(e.target.value)} />{query && <button onClick={() => setQuery('')}><X size={14} /></button>}</label>
        <label className="dealer-filter"><ListFilter size={15} /><select value={dealer} onChange={e => setDealer(e.target.value)}><option value="">{zh ? '全部经销商' : 'All dealers'}</option>{dealers.map(d => <option key={d}>{d}</option>)}</select></label>
        <div className="seg" role="group" aria-label={zh ? '订单类型' : 'Order type'}>{(['all', 'stock', 'customer'] as const).map(v => <button key={v} aria-pressed={orderType === v} onClick={() => setOrderType(v)}>{v === 'all' ? (zh ? '全部' : 'All') : v === 'stock' ? (zh ? '库存' : 'Stock') : (zh ? '客户' : 'Customer')}</button>)}</div>
        <label className="pl-sort" title={zh ? '排序' : 'Sort'}><select value={sort} onChange={e => setSort(e.target.value as SortKey)}><option value="status" title={zh ? 'Transport：进入 Transport 时间；澳洲生产：澳洲预计下线日期；海运：到港 ETA；国内生产：Longtree 节点 → 国内下线；滚动 60 天：计划顺序；后续：排产表行顺序' : ''}>{zh ? '按分组默认排序' : 'Group default order'}</option><option value="date">{zh ? '按国内下线排序' : 'Sort by CN finish'}</option><option value="eta">{zh ? '按到港 ETA 排序' : 'Sort by ETA'}</option><option value="au">{zh ? '按澳洲预计下线排序' : 'Sort by expected AU finish'}</option></select></label>
      </div>
    </div>
    {error && <div className="message error compact-msg"><AlertTriangle size={16} />{error}</div>}
    {!data && !error && <div className="pl-loading">{zh ? '正在读取 Dealer Portal、Longtree 和澳洲生产系统…第一次大约需要 30–40 秒' : 'Loading Dealer Portal, Longtree and AU production… the first load takes ~30–40 s'}</div>}
    <div className="schedule-grid" ref={fit.ref} style={fit.style}>
      <AgGridReact<Row> ref={grid} theme={gridTheme} rowData={visible} columnDefs={columns} getRowId={p => p.data.id}
        defaultColDef={defaultColDef} onFilterChanged={syncShown} onModelUpdated={syncShown}
        rowHeight={42} headerHeight={34} groupHeaderHeight={24} tooltipShowDelay={250} enableCellTextSelection
        onRowDoubleClicked={e => e.data && setDetail(e.data)}
        overlayNoRowsTemplate={`<span style="color:#61718a">${zh ? '当前筛选下没有记录' : 'No matching records'}</span>`} />
    </div>
    {detail && <aside className="pl-detail" role="dialog" aria-label={detail.chassis || 'slot'}>
      <header><div><strong>{detail.empty ? 'Empty slot' : detail.chassis}</strong><span>{detail.model}{detail.dealerSite && <> · {zh ? '年款' : 'Model Year'} {detail.modelYear || '—'}</>} · {detail.dealer || '—'} · {detail.customer || '—'}</span></div><button className="icon-button" aria-label={zh ? '关闭' : 'Close'} onClick={() => setDetail(null)}><X size={16} /></button></header>
      <div className="pl-plan">
        {([
          [zh ? '国内上线' : 'CN start', detail.cnActual || detail.cnStart, detail.cnActual ? (zh ? '实际' : 'actual') : (zh ? '预计' : 'expected')],
          [zh ? '国内下线' : 'CN finish', detail.cnEndActual ? detail.cnEnd : (zh ? '未下线' : 'not finished'), detail.cnEndActual ? (zh ? '实际' : 'actual') : planDetail(detail, zh)],
          [zh ? '澳洲上线' : 'AU start', detail.auActual || detail.auForecast?.start || '', detail.auActual ? (zh ? '实际' : 'actual') : detail.auForecast?.start ? (zh ? '预计' : 'expected') : ''],
          [zh ? '澳洲下线（完工）' : 'AU finish', detail.auEnd || (detail.auForecast?.note === 'overflow' ? (zh ? '超出计划产能' : 'beyond plan') : (zh ? '待排' : 'to schedule')), ''],
        ] as string[][])
          .map(([l, v, n]) => <div key={l}><span>{l}</span><b>{v || '—'}</b><em>{n}</em></div>)}
      </div>
      {detail.live && <ol className="pl-timeline">
        {([[zh ? '家具上线' : 'Furniture', detail.live.furnitureAt], [zh ? '钣焊上线' : 'Welding', detail.live.weldAt], [zh ? '总装上线' : 'Assembly', detail.live.assemblyAt], [zh ? '总装入库' : 'Finished', detail.live.finishedAt], [zh ? '发运' : 'Shipped', detail.live.shippedAt], [zh ? '预计离港' : 'ETD', detail.live.etd], [zh ? '实际离港' : 'ATD', detail.live.atd], [zh ? '预计到港' : 'ETA', detail.live.eta], [zh ? '实际到港' : 'ATA', detail.live.ata], ['GR', detail.live.grAt], ['GI', detail.live.giAt]] as [string, string][])
          .map(([l, v]) => <li key={l} className={v ? 'done' : ''}><span>{l}</span><b>{v || '—'}</b></li>)}
      </ol>}
      {detail.live?.history?.length ? <><h4>{zh ? '澳洲工厂工位记录（实时）' : 'AU station history (live)'}</h4><ul className="pl-history">{detail.live.history.map((h, i) => <li key={i}><span>{time(h.at)}</span><b>{h.stage}</b><em>{h.location}</em></li>)}</ul></> : null}
      {detail.issues.length > 0 && <ul className="pl-issue-list">{detail.issues.map(i => <li key={i.code} className={i.level}>{zh ? i.zh : i.en}</li>)}</ul>}
      {detail.warnings.length > 0 && <p className="pl-notes">{detail.warnings.join('；')}</p>}
      {Object.keys(detail.live?.notes || {}).length > 0 && <p className="pl-notes">{Object.values(detail.live!.notes).join(' · ')}</p>}
      {detail.orderId && <Button variant="outline" className="action slim" onClick={() => onOpenOrder(detail.orderId)}>{zh ? '打开订单' : 'Open order'}</Button>}
    </aside>}
  </section>;
}
