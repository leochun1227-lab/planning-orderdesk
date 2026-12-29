import { readApiResponse } from '../../lib/api-response.mjs';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AgGridReact } from 'ag-grid-react';
import { AllCommunityModule, ModuleRegistry, themeQuartz, type ColDef } from 'ag-grid-community';
import { ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUpRight, Check, ChevronRight, Clock3, FileSpreadsheet, History, LayoutDashboard, ListFilter, Mail, Plus, RefreshCw, Search, Settings2, ShieldCheck, SlidersHorizontal, Upload, X, AlertTriangle, Minus, PanelLeftClose, LogOut, CalendarRange, ClipboardList } from 'lucide-react';
import ScheduleView, { defaultScheduleFilter, periodRange, type Period, type ScheduleFilter, type Decision } from '@/components/schedule-view';
import ProductionLineView from '@/components/production-line-view';
import ProductionPlanningView from '@/components/production-planning-view';
import MonthlyScheduleView from '@/components/monthly-schedule-view';
import DealerAnalysisView from '@/components/dealer-analysis-view';
import ReallocationView from '@/components/reallocation-view';
import OrderlistSync from '@/components/orderlist-sync';
import PortalScheduleSync from '@/components/portal-schedule-sync';
import DealerCustomersView from '@/components/dealer-customers-view';
import SapNamesView from './sap-names-view';
import WorkbenchView from './workbench-view';
import ProductionOrderRelease from './production-order-release';
import CommerceImportPanel from '@/components/commerce-import-panel';
import '@/components/reallocation.css';
import { type LucideIcon, Shuffle, BookUser, ClipboardCheck } from 'lucide-react';
import { Factory, Store, CalendarDays, CalendarCheck2 } from 'lucide-react';
import { buildSchedule, buildExtraRows, actionCounts } from '@/components/schedule-model';
import { translate, gridChinese, type Language } from '@/lib/i18n';
import type { GridState } from 'ag-grid-community';
import { Button } from '@/components/ui/button';
import MailConnection, {mailLabel, type MailStatus} from '@/components/mail-connection';
import { dayInSydney, FIELD_LABELS, isOverdue, parseReportRows, waitingDays } from '@/lib/order-engine.mjs';
import { PRODUCTION_SHEETS, parseProductionSources } from '@/lib/production-rules.mjs';
ModuleRegistry.registerModules([AllCommunityModule]);
type Order = Record<string, any>;
type Event = Record<string, any>;
type Data = {
    orders: Order[];
    events: Event[];
    imports: any[];
    meta: any;
    schedule?: { rows: [string | null, string | null][]; pending: string[]; source?: string } | null;
    calendar?: any;
    revision?: number;
};
// Retry only this read. A failed first load leaves no revision for the change poller to compare.
async function readOrders(retry = true): Promise<Data> {
    try {
        const response = await fetch('/api/orders', { cache: 'no-cache' });
        if (response.status !== 502 || !retry) {
            const data = await readApiResponse(response);
            if (!response.ok) throw new Error(data?.error || '无法读取订单');
            return data;
        }
    } catch (error) {
        if (!retry || !(error instanceof TypeError)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 800));
    return readOrders(false);
}
const DealerPlanning = lazy(() => import('@dealer/DealerPlanning'));
const dealerPages = {
    spec: ['chinese-production-spec', '中文配置表制作', 'Chinese Production Spec'],
    request: ['requsition-request', '计划请求', 'Requisition Request'],
    status: ['requsition-status', '计划请求状态', 'Requisition Status'],
} as const;
type DealerView = keyof typeof dealerPages;
function isDealerView(view: View): view is DealerView {
    return Object.hasOwn(dealerPages, view);
}
type View = DealerView | 'overview' | 'schedule' | 'workbench' | 'release' | 'production' | 'planning' | 'monthly' | 'customers' | 'dealers' | 'reallocation' | 'orders' | 'history' | 'imports' | 'connection' | 'sapNames';
const viewHashes: Partial<Record<View, string>> = {
    production: '#production-line', release: '#production-order-release',
    spec: '#chinese-production-spec', request: '#requsition-request', status: '#requsition-status',
    reallocation: '#reallocation', customers: '#dealer-customers', planning: '#production-planning', monthly: '#monthly-schedule', sapNames: '#sap-names',
};
const hashView = () => (Object.keys(viewHashes) as View[]).find(key => viewHashes[key] === window.location.hash.split(/[/?]/)[0]);
type Filter = 'active' | 'new' | 'changed' | 'cancelled' | 'overdue' | 'signed' | 'completed' | 'pending' | 'campervan';
const fmt = (v: any) => !v ? '—' : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? `${String(v).slice(8, 10)}/${String(v).slice(5, 7)}/${String(v).slice(0, 4)}` : String(v);
const tone = (o: Order, today: string) => o.status === 'cancelled' ? 'muted' : o.status === 'completed' ? 'muted' : isOverdue(o, today) ? 'danger' : o.signedAt ? 'success' : o.specAt ? 'warning' : 'info';
const gridTheme = themeQuartz.withParams({ fontFamily: '"Segoe UI", Inter, "Microsoft YaHei", sans-serif', fontSize: 13, headerFontSize: 12.5, headerFontWeight: 700, foregroundColor: '#1d2433', backgroundColor: '#ffffff', headerBackgroundColor: '#1f3352', headerTextColor: '#ffffff', borderColor: '#d9dee7', rowBorder: { color: '#e6e9ef', width: 1 }, columnBorder: { color: '#eef1f5', width: 1 }, wrapperBorder: false, wrapperBorderRadius: 0, cellHorizontalPadding: 7, selectedRowBackgroundColor: '#e3edff', rowHoverColor: '#eef4ff', accentColor: '#2f5be0', headerColumnResizeHandleColor: '#5a7097' });
export default function Dashboard() {
    const [language, setLanguage] = useState<Language>('zh');
    // The navigation shows its labels unless the user folded it (remembered on this computer).
    const [sidebarExpanded, setSidebarExpanded] = useState(() => { if (window.innerWidth <= 600) return false; try { return localStorage.getItem('orderdesk.navFolded') !== '1'; } catch { return true; } });
    useEffect(() => { if (window.innerWidth <= 600) return; try { localStorage.setItem('orderdesk.navFolded', sidebarExpanded ? '0' : '1'); } catch { /* private mode */ } }, [sidebarExpanded]);
    const savedGridState = useRef<GridState | undefined>(undefined);
    const t = useCallback((text: string) => translate(text, language), [language]);
    useEffect(() => { try {
        const saved = localStorage.getItem('orderdesk-language');
        if (saved === 'en' || saved === 'zh')
            setLanguage(saved);
    }
    catch { } }, []);
    useEffect(() => { document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en'; }, [language]);
    function changeLanguage(next: Language) { if (next === language)
        return; savedGridState.current = grid.current?.api?.getState(); setLanguage(next); try {
        localStorage.setItem('orderdesk-language', next);
    }
    catch { } }
    const formatTime = (v: string) => v ? new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(v)) : '—';
    const types: Record<string, string> = { new: t("新订单"), changed: t("订单变更"), cancelled: t("已取消") };
    const status = (o: Order, today: string) => o.status === 'cancelled' ? t("已取消") : o.status === 'completed' ? t("已完成") : isOverdue(o, today) ? t("签字逾期") : o.signedAt ? t("已签字") : o.specAt ? t("等待签字") : t("等待发图");
    const [session, setSession] = useState<any>(null);
    const [camperPlan, setCamperPlan] = useState<{ plan: Record<string, any>; portalUpdatedAt?: string; at?: string } | null>(null);
    useEffect(() => { fetch('/api/campervan-plan', { cache: 'no-store' }).then(async r => { if (r.ok) setCamperPlan(await readApiResponse(r)); }).catch(() => { }); }, []);
    const isCamper = (o: Order) => o.group === 'campervan' || /^SR[VM]/.test(String(o.id || ''));
    const forecastOf = (o: Order) => isCamper(o) ? (camperPlan?.plan?.[o.id]?.forecastDate ?? o.forecastDate ?? null) : o.forecastDate;
    const [mail, setMail] = useState<MailStatus|null>(null);
    // Orders come from SAP Commerce once it is enabled; the mail status and mail card are then not shown.
    const [commerce, setCommerce] = useState<{ enabled: boolean; last: { importedAt: string } | null; pending: boolean } | null>(null);
    // Re-read every 2 minutes, when the window comes back to the front, and whenever the page (view) changes, so the
    // top-bar status never lags behind the import panel.
    const refreshCommerce = useCallback(() => { fetch('/api/commerce-import',{cache:'no-store'}).then(async r=>{if(r.ok)setCommerce(await readApiResponse(r));}).catch(()=>{}); }, []);
    useEffect(()=>{refreshCommerce();const t=setInterval(()=>{if(!document.hidden)refreshCommerce();},2*60*1000);const front=()=>{if(!document.hidden)refreshCommerce();};document.addEventListener('visibilitychange',front);return()=>{clearInterval(t);document.removeEventListener('visibilitychange',front);};},[refreshCommerce]);
    const commerceLabel = (zh: boolean) => { const at = commerce?.last?.importedAt; const when = at ? new Date(at).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''; return at ? (zh ? `SAP Commerce 已更新 ${when}` : `SAP Commerce updated ${when}`) : (zh ? 'SAP Commerce · 等待首次导入' : 'SAP Commerce · waiting for first import'); };
    useEffect(()=>{fetch('/api/mail-sync',{cache:'no-store'}).then(async r=>{if(r.ok)setMail(await readApiResponse(r));}).catch(()=>{});},[]);
    const [data, setData] = useState<Data | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState<{
        duplicate: boolean;
        summary?: any;
    } | null>(null);
    const [view, setView] = useState<View>(() => hashView() ?? 'schedule'), [filter, setFilter] = useState<Filter>('active'), [date, setDate] = useState(dayInSydney()), [today, setToday] = useState(dayInSydney());
    const [query, setQuery] = useState(''), [dealer, setDealer] = useState(''), [selected, setSelected] = useState<Order | null>(null), [historyAll, setHistoryAll] = useState(false);
    const [pending, setPending] = useState<{
        records: any[];
        fileName: string;
        reportDate: string;
        productionSources?: Record<string, any[][]>;
    } | null>(null), [importing, setImporting] = useState(false), [exporting, setExporting] = useState(false);
    const input = useRef<HTMLInputElement>(null), dialogRef = useRef<HTMLDialogElement>(null), drawerRef = useRef<HTMLDialogElement>(null), grid = useRef<AgGridReact>(null);
    const load = useCallback(async () => { setBusy(true); setError(''); try {
        const d = await readOrders();
        setData(d);
        fetch('/api/session', { cache: 'no-store' }).then(async x => { if (x.ok) setSession(await x.json()); }).catch(() => { });
        if(d.meta?.localTest && d.meta?.lastImport?.businessDate)setDate(d.meta.lastImport.businessDate);
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "连接失败");
    }
    finally {
        setBusy(false);
    } }, []);
    useEffect(() => { void load(); const t = setInterval(() => setToday(dayInSydney()), 60000); return () => clearInterval(t); }, [load]);
    // Pick up saves made elsewhere (other users, Planning computer) without a manual refresh.
    const revisionRef = useRef<number | undefined>(undefined);
    const [exportSlot, setExportSlot] = useState<HTMLElement | null>(null); // the 排产表 / 产线 pages put their 导出 Excel button here
    useEffect(() => { revisionRef.current = (data as any)?.revision; }, [data]);
    useEffect(() => {
        const check = async () => { if (document.hidden || busy || importing) return; try { const r = await fetch('/api/revision', { cache: 'no-store' }); if (!r.ok) return; const { revision } = await readApiResponse(r); if (revisionRef.current !== undefined && revision !== revisionRef.current) void load(); } catch { } };
        const timer = setInterval(check, 30000); window.addEventListener('focus', check);
        return () => { clearInterval(timer); window.removeEventListener('focus', check); };
    }, [load, busy, importing]);
    useEffect(() => { if (pending)
        dialogRef.current?.showModal();
    else
        dialogRef.current?.close(); }, [pending]);
    useEffect(() => { if (selected)
        drawerRef.current?.showModal();
    else
        drawerRef.current?.close(); }, [selected]);
    // 需求交付日期 接受 / 不接受: the server returns the changed order and its log entry, which are patched in place
    // (no reload of every order). If someone else saved in between, the revision is left alone so the next poll reloads.
    const decideRequestDate = useCallback(async (order: Order, decision: Decision) => {
        const r = await fetch('/api/request-decision', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chassis: order.id, decision }) });
        const b: any = await readApiResponse(r);
        if (!r.ok) throw new Error(b.error || '保存失败');
        setData(d => d && b.order ? { ...d, orders: d.orders.map(o => o.id === b.order.id ? b.order : o), events: b.event ? [...d.events, b.event] : d.events, revision: b.revision === (d.revision ?? 0) + 1 ? b.revision : d.revision } : d);
    }, []);
    const orderById = useMemo(() => new Map((data?.orders || []).map(o => [o.id, o])), [data]);
    const eventsByOrder = useMemo(() => { const m = new Map<string, Event[]>(); for (const e of data?.events || []) { const list = m.get(e.orderId); if (list) list.push(e); else m.set(e.orderId, [e]); } return m; }, [data]);
    const [scheduleFilter, setScheduleFilter] = useState<ScheduleFilter>(defaultScheduleFilter);
    const scheduleRows = useMemo(() => buildSchedule(data, today), [data, today]);
    const scheduleCounts = useMemo(() => actionCounts(scheduleRows, data, today), [scheduleRows, data, today]);
    const extraRows = useMemo(() => buildExtraRows(data, camperPlan?.plan, today), [data, camperPlan, today]);
    const pendingSet = useMemo(() => new Set(data?.schedule?.pending || []), [data]);
    const dailyEvents = useMemo(() => data?.events.filter(e => e.date === date && !e.migration) || [], [data, date]);
    const [period, setPeriod] = useState<Period>('day');
    const periodEvents = useMemo(() => { const [a, b] = periodRange(period, date); return data?.events.filter(e => !e.migration && e.date >= a && e.date <= b) || []; }, [data, date, period]);
    const eventIds = useMemo(() => ({ new: new Set(dailyEvents.filter(e => e.type === 'new').map(e => e.orderId)), changed: new Set(dailyEvents.filter(e => e.type === 'changed').map(e => e.orderId)), cancelled: new Set(dailyEvents.filter(e => e.type === 'cancelled').map(e => e.orderId)) }), [dailyEvents]);
    const counts = { new: eventIds.new.size, changed: eventIds.changed.size, cancelled: eventIds.cancelled.size, overdue: data?.orders.filter(o => isOverdue(o, today)).length || 0 };
    const dealers = useMemo(() => Array.from(new Set(data?.orders.map(o => o.dealer).filter(Boolean) || [])).sort() as string[], [data]);
    const matches = useCallback((o: Order) => { const q = query.toLowerCase().replace(/-/g, ''); return (!dealer || o.dealer === dealer) && (!q || [o.chassis, o.model, o.customer, o.dealer].some(v => String(v || '').toLowerCase().replace(/-/g, '').includes(q))); }, [dealer, query]);
    const rows = useMemo(() => { let orders = data?.orders || []; return orders.filter(o => { if (!matches(o))
        return false; if (filter === 'new' || filter === 'changed')
        return eventIds[filter].has(o.id); if (filter === 'cancelled')
        return view === 'overview' ? eventIds.cancelled.has(o.id) : o.status === 'cancelled'; if (filter === 'overdue')
        return isOverdue(o, today); if (filter === 'pending')
        return pendingSet.has(o.id); if (filter === 'campervan')
        return isCamper(o) && o.status === 'active'; if (filter === 'signed')
        return o.status === 'active' && !!o.signedAt; if (filter === 'completed')
        return o.status === 'completed'; return o.status === 'active'; }).sort((a, b) => Number(isOverdue(b, today)) - Number(isOverdue(a, today)) || (waitingDays(b, today) || 0) - (waitingDays(a, today) || 0) || a.chassis.localeCompare(b.chassis)); }, [data, matches, filter, eventIds, view, today, pendingSet, camperPlan]);
    const logs = useMemo(() => [...(data?.events || [])].filter(e => (historyAll || (!e.migration && e.date === date)) && matches(orderById.get(e.orderId) || e)).sort((a, b) => String(b.at).localeCompare(String(a.at))), [data, orderById, date, historyAll, matches]);
    const [logPage, setLogPage] = useState(1);
    useEffect(() => setLogPage(1), [date, historyAll, query, dealer]);
    const openView = (next: View) => { if (window.innerWidth <= 600) setSidebarExpanded(false); setView(next); setFilter('active'); setQuery(''); setDealer(''); };
    const choose = (next: View) => {
        refreshCommerce();
        openView(next);
        window.history.replaceState(null, '', viewHashes[next] ?? window.location.pathname + window.location.search);
    };
    useEffect(() => {
        const navigate = () => { const next = hashView(); if (next) openView(next); };
        window.addEventListener('hashchange', navigate);
        return () => window.removeEventListener('hashchange', navigate);
    }, []);
    const metric = (next: Filter) => { setFilter(next); setView('overview'); };
    const columns = useMemo<ColDef[]>(() => [
        { field: 'chassis', headerName: t("Chassis"), pinned: 'left', width: 158, cellClass: 'chassis-cell', cellRenderer: (p: any) => <button className="chassis-link" onClick={() => setSelected(p.data)}>{p.value}{isCamper(p.data) && <span className="camper-badge">{String(p.data.id).slice(0, 3)}</span>}<ArrowUpRight size={14}/></button> },
        { headerName: t("状态"), colId: 'orderStatus', width: language === 'en' ? 144 : 100, valueGetter: p => status(p.data, today), cellRenderer: (p: any) => <span className={`pill ${tone(p.data, today)}`}>{p.value}</span> },
        { field: 'dealer', headerName: t("Dealer"), width: 116 },
        { field: 'modelYear', headerName: t("Model Year"), width: 76 },
        { field: 'model', headerName: t("Model"), width: 112 },
        { field: 'customer', headerName: t("Customer"), width: 150, cellRenderer: (p: any) => p.value === 'Stock' && p.data.crmCustomer ? <span className="xl-stock">Stock<small title={language === 'zh' ? 'CRM 原始客户名' : 'Original CRM customer'}>{p.data.crmCustomer}</small></span> : <span>{p.value || '—'}</span>, tooltipValueGetter: (p: any) => p.data?.crmCustomer ? `CRM: ${p.data.crmCustomer}` : '' },
        { field: 'requestDate', headerName: t("Request Date"), width: 108, valueFormatter: p => fmt(p.value) },
        { field: 'specAt', headerName: t("Plans Sent to Dealer"), width: 116, valueFormatter: p => fmt(p.value) },
        { field: 'signedAt', headerName: t("Signed Plans Received"), width: 116, valueFormatter: p => fmt(p.value) },
        { field: 'purchaseAt', headerName: t("Purchase Order Sent"), width: 116, valueFormatter: p => fmt(p.value) },
        { headerName: t("等待天数"), colId: 'waiting', width: 84, valueGetter: p => waitingDays(p.data, today), cellRenderer: (p: any) => <span className={isOverdue(p.data, today) ? 'text-danger' : ''}>{p.value === null ? '—' : `${p.value} ${t('天')}`}</span> },
        { colId: 'forecastDate', headerName: t("Forecast Production"), width: 120, valueGetter: (p: any) => forecastOf(p.data), valueFormatter: p => p.value ? fmt(p.value) : (isCamper(p.data) ? (language === 'zh' ? 'Portal 待排' : 'Portal: unscheduled') : '—'), cellClass: (p: any) => isCamper(p.data) ? 'camper-date' : '', tooltipValueGetter: (p: any) => isCamper(p.data) ? (language === 'zh' ? 'Dealer Portal 排产（只读）' : 'Dealer Portal schedule (read-only)') : '' },
        { field: 'receivedAt', headerName: t("Order Received"), width: 112, valueFormatter: p => fmt(p.value) },
        { field: 'sentLongtreeAt', headerName: t("Sent to Longtree"), width: 112, valueFormatter: p => fmt(p.value) },
        { field: 'shipment', headerName: t("Shipment"), width: 90 },
        { field: 'productionStatus', headerName: t("Production Status"), width: 120 },
        { field: 'priceVersion', headerName: t("Price Version"), width: 100 },
    ], [today, t, camperPlan, language]);
    async function readFile(file?: File) {
        if (!file)
            return;
        setImporting(true);
        setError('');
        setNotice(null);
        try {
            if (file.size > 10 * 1024 * 1024)
                throw new Error('Excel 文件不能超过 10 MB');
            if (!/\.xls[mx]$/i.test(file.name))
                throw new Error('请选择 .xlsx 或 .xlsm 文件');
            const ExcelJS = await import('exceljs');
            const wb = new ExcelJS.Workbook();
            await wb.xlsx.load(await file.arrayBuffer());
            if (PRODUCTION_SHEETS.some(name => wb.getWorksheet(name))) {
                const sheets: Record<string, any[][]> = {};
                for (const name of PRODUCTION_SHEETS) {
                    const source = wb.getWorksheet(name);
                    if (!source) throw new Error(`生产数据缺少或无效: ${name}`);
                    const values: any[][] = [];
                    source.eachRow({includeEmpty:true},row => { values.push(Array.from({length:5},(_,i) => {
                        let value: any = row.getCell(i+1).value;
                        if(value && typeof value === 'object' && !(value instanceof Date))value='result' in value?value.result:value.richText?value.richText.map((x:any)=>x.text).join(''):value.text??'';
                        return value instanceof Date?value.toISOString():value??'';
                    })); });
                    sheets[name]=values;
                }
                setPending({records:[],productionSources:parseProductionSources(sheets) as Record<string, any[][]>,fileName:file.name,reportDate:''});
                return;
            }
            const sheet = wb.worksheets[0];
            if (!sheet)
                throw new Error('Excel 没有工作表');
            const matrix: any[][] = [];
            sheet.eachRow({ includeEmpty: true }, row => { const values: any[] = []; for (let i = 1; i <= Math.max(15, row.cellCount); i++) {
                let v: any = row.getCell(i).value;
                if (v && typeof v === 'object' && !(v instanceof Date)) {
                    v = 'result' in v ? v.result : 'richText' in v ? v.richText.map((x: any) => x.text).join('') : v.text || '';
                }
                values.push(v instanceof Date ? v.toISOString().slice(0, 10) : v);
            } matrix.push(values); });
            const records = parseReportRows(matrix);
            const text = sheet.name + ' ' + matrix.slice(0, 8).flat().join(' ');
            const detected = text.match(/20\d{2}-\d{2}-\d{2}/)?.[0] || '';
            setPending({ records, fileName: file.name, reportDate: detected });
        }
        catch (e) {
            setError(e instanceof Error ? e.message : t("文件读取失败"));
        }
        finally {
            setImporting(false);
            if (input.current)
                input.current.value = '';
        }
    }
    async function confirmImport() { if (!pending || !pending.reportDate)
        return; setImporting(true); setError(''); try {
        const r = await fetch(pending.productionSources?'/api/production':'/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pending) });
        const result: any = await readApiResponse(r);
        if (!r.ok)
            throw new Error(result.error || '导入失败');
        setNotice({ duplicate: result.duplicate, summary: result.summary });
        setPending(null);
        setDate(today);
        await load();
    }
    catch (e) {
        setError(e instanceof Error ? e.message : t("导入失败"));
        setPending(null);
    }
    finally {
        setImporting(false);
    } }
    async function exportExcel() {
        setExporting(true);
        setError('');
        try {
            if(view !== 'history'){
                const visible: Order[] = [];
                grid.current?.api?.forEachNodeAfterFilterAndSort(n=>{if(n.data)visible.push(n.data);});
                const response=await fetch('/api/export',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:(grid.current?.api?visible:rows).map(o=>o.id)})});
                if(!response.ok){const result=await readApiResponse(response) as {error?:string};throw new Error(result.error||'导出失败');}
                const url=URL.createObjectURL(await response.blob());const a=document.createElement('a');a.href=url;a.download=`Planning-Orderlist-${date}.xlsx`;a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);return;
            }
            const ExcelJS = await import('exceljs');
            const wb = new ExcelJS.Workbook();
            wb.creator = 'Regent Orderdesk';
            wb.created = new Date();
            const sheet = wb.addWorksheet(view === 'history' ? t("Change Log") : t("Orders"));
            if (view === 'history') {
                sheet.columns = [{ header: t("Date"), key: 'date', width: 16 }, { header: t("Chassis"), key: 'chassis', width: 20 }, { header: t("Dealer"), key: 'dealer', width: 22 }, { header: t("Type"), key: 'type', width: 18 }, { header: t("Field"), key: 'field', width: 28 }, { header: t("Before"), key: 'before', width: 30 }, { header: t("After"), key: 'after', width: 30 }, { header: t("Batch"), key: 'batch', width: 20 }];
                for (const e of logs) {
                    for (const c of e.changes.length ? e.changes : [{ field: t("Order"), before: null, after: t("Created") }])
                        sheet.addRow({ date: e.date, chassis: e.chassis, dealer: e.dealer, type: types[e.type], field: t((FIELD_LABELS as Record<string, string>)[c.field] || c.field), before: c.before ?? '', after: c.after ?? '', batch: e.migration ? t("Initial reconciliation") : t("Daily report") });
                }
            }
            else {
                const exportColumns = [['chassis', t("Chassis")], ['modelYear', t("Model Year")], ['model', t("Model")], ['dealer', t("Dealer")], ['customer', t("Customer")], ['requestDate', t("Request Date")], ['forecastDate', t("Forecast Production")], ['receivedAt', t("Order Received")], ['sentLongtreeAt', t("Order Sent to Longtree")], ['specAt', t("Plans Sent to Dealer")], ['signedAt', t("Signed Plans Received")], ['purchaseAt', t("Purchase Order Sent")], ['productionStatus', t("Production Status")], ['shipment', t("Shipment")], ['priceVersion', t("Price Version")], ['displayStatus', t("Status")], ['wait', t("Waiting Days")]];
                sheet.columns = exportColumns.map(([key, header]) => ({ header, key, width: Math.max(18, header.length + 3) }));
                const visible: Order[] = [];
                grid.current?.api?.forEachNodeAfterFilterAndSort(n => { if (n.data)
                    visible.push(n.data); });
                for (const o of grid.current?.api ? visible : rows) {
                    const row = sheet.addRow({ ...o, displayStatus: status(o, today), wait: waitingDays(o, today) });
                    for (const key of ['requestDate', 'forecastDate', 'receivedAt', 'sentLongtreeAt', 'specAt', 'signedAt', 'purchaseAt'])
                        if (/^\d{4}-\d{2}-\d{2}$/.test(o[key] || '')) {
                            row.getCell(key).value = new Date(o[key] + 'T00:00:00Z');
                            row.getCell(key).numFmt = 'dd/mm/yyyy';
                        }
                }
            }
            sheet.views = [{ state: 'frozen', ySplit: 1 }];
            sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };
            sheet.getRow(1).height = 30;
            sheet.getRow(1).eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF17243D' } }; c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.alignment = { vertical: 'middle' }; });
            const buffer = await wb.xlsx.writeBuffer();
            const url = URL.createObjectURL(new Blob([buffer as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = `Orderdesk-${view === 'history' ? 'Log' : filter}-${date}.xlsx`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
        }
        catch (e) {
            setError(e instanceof Error ? e.message : t("导出失败"));
        }
        finally {
            setExporting(false);
        }
    }
    const monthlyLabel = language === 'zh' ? '当月与下月排程' : 'This & next month';
    const releaseLabel = 'Production Order Release';
    const taskLabel = language === 'zh' ? '待办工作' : 'To do';
    const reallocationLabel = language === 'zh' ? '转配核对' : 'Reallocation';
    const sapNamesLabel = language === 'zh' ? 'SAP 名称维护' : 'SAP names';
    const dealerTitle = (key: DealerView) => dealerPages[key][language === 'zh' ? 1 : 2];
    const navigation: { label: string; items: [View, LucideIcon, string][] }[] = [
        { label: taskLabel, items: [
            ['reallocation', Shuffle, reallocationLabel],
            ['workbench', ClipboardList, language === 'zh' ? '工作台' : 'Workbench'],
            ['release', ClipboardCheck, releaseLabel],
            ['spec', FileSpreadsheet, dealerTitle('spec')],
            ['request', Plus, dealerTitle('request')],
            ['status', Clock3, dealerTitle('status')],
        ] },
        { label: t("PLANNING"), items: [
            ['schedule', CalendarRange, language === 'zh' ? '排产表' : 'Schedule'],
            ['production', Factory, language === 'zh' ? '产线' : 'Production line'],
            ['planning', CalendarDays, 'Production Planning'],
            ['monthly', CalendarCheck2, monthlyLabel],
            ['dealers', Store, language === 'zh' ? 'Dealer 分析' : 'Dealer analysis'],
            ['orders', FileSpreadsheet, t("全部订单")],
            ['history', History, t("变更日志")],
            ['imports', Upload, t("导入记录")],
        ] },
        { label: language === 'zh' ? '维护' : 'Maintenance', items: [
            ['sapNames', BookUser, sapNamesLabel],
        ] },
    ];
    const sectionTitle = navigation.find(group => group.items.some(([id]) => id === view))?.label ?? t("PLANNING");
    const titles: Record<View, string> = {
        release: releaseLabel, monthly: monthlyLabel, spec: dealerTitle('spec'), request: dealerTitle('request'), status: dealerTitle('status'),
        overview: t("订单总览"), schedule: language === 'zh' ? '排产表 · Orderlist' : 'Production schedule · Orderlist', workbench: language === 'zh' ? '工作台 · 新订单 / SAP 待办 / 改客户 · Dealer' : 'Workbench · new orders / SAP to do / customer names', production: language === 'zh' ? '产线 · 国内 → 海运 → 澳洲 → GI' : 'Production line · China → sea → AU → GI', planning: 'Production Planning', customers: language === 'zh' ? '更改客户名字' : 'Edit customer names', dealers: language === 'zh' ? 'Dealer 分析 · 五家直营店' : 'Dealer analysis · our five dealerships', reallocation: reallocationLabel, sapNames: sapNamesLabel, orders: t("全部订单"), history: t("变更日志"), imports: t("导入记录"), connection: t("数据连接") };
    const filterTitles: Record<Filter, string> = { active: t("在排订单"), new: t("新订单"), changed: t("订单变更"), cancelled: t("取消订单"), overdue: t("逾期未签字"), signed: t("已签字订单"), completed: t("已完成订单"), pending: language === 'zh' ? '待排位订单' : 'Orders not placed', campervan: language === 'zh' ? 'Campervan（SRV / SRM）· 排产来自 Dealer Portal' : 'Campervans (SRV / SRM) · schedule from Dealer Portal' };
    return <div className={`app-shell compact ${sidebarExpanded ? 'nav-expanded' : ''}`}>
  <aside className="sidebar"><a href="/" className="brand"><span className="brand-mark">R<span /></span><div>REGENT RV<strong>Orderdesk</strong></div></a>
    <nav>
      {navigation.map(group => <div className="nav-group" key={group.label} role="group" aria-label={group.label}>
        <div className="nav-label">{group.label}</div>
        {group.items.map(([id, Icon, label]) => <button key={id} title={label} aria-label={label}
          aria-current={view === id ? 'page' : undefined} onClick={() => choose(id)}
          className={view === id ? 'nav-item selected' : 'nav-item'}>
          <Icon size={20}/><span>{label}</span>
        </button>)}
      </div>)}
    </nav>
    <div className="sidebar-bottom"><button title={t("数据连接")} aria-label={t("数据连接")} className={view === 'connection' ? 'nav-item selected' : 'nav-item'} onClick={() => choose('connection')}><Settings2 size={20}/><span>{t("数据连接")}</span></button><div className="user-block"><span className="avatar">{String(session?.user?.name || 'P').slice(0, 1).toUpperCase()}</span><div>{session?.user?.name && session.user.name !== 'Planning' ? session.user.name : t("Planning Team")}<span>Regent RV</span></div>{session?.signIn !== false && <a href="/logout" title={language === 'zh' ? '退出登录' : 'Sign out'} aria-label={language === 'zh' ? '退出登录' : 'Sign out'}><LogOut size={18}/></a>}</div></div></aside>
  <main className="main"><div className="topbar"><div className="topbar-leading"><button className="nav-toggle" title={t(sidebarExpanded?"收起导航":"展开导航")} aria-label={t(sidebarExpanded?"收起导航":"展开导航")} aria-expanded={sidebarExpanded} onClick={()=>setSidebarExpanded(v=>!v)}><PanelLeftClose size={19}/></button><div className="breadcrumb">{sectionTitle}<ChevronRight size={16}/><span>{titles[view]}</span></div></div><div className="topbar-actions"><div className="language-switch" role="group" aria-label="Language / 语言"><button type="button" aria-pressed={language === 'zh'} onClick={() => changeLanguage('zh')}>中文</button><button type="button" aria-pressed={language === 'en'} onClick={() => changeLanguage('en')}>English</button></div><button className="sync-status" onClick={() => choose('connection')}><span className={`status-dot ${commerce?.enabled && commerce.last && !commerce.pending ? 'green' : 'amber'}`}/>{commerce?.enabled ? commerceLabel(language === 'zh') : mailLabel(mail,language === 'zh')}<ChevronRight size={16}/></button></div></div>
   <div className={`workspace view-${view}`}><header className="page-header"><div><div className="eyebrow">{t("ORDER MANAGEMENT")}</div><h1>{titles[view]}</h1></div><div className="header-actions"><span ref={setExportSlot} className="export-slot"/>{!isDealerView(view) && view !== 'release' && view !== 'schedule' && view !== 'workbench' && view !== 'production' && view !== 'planning' && view !== 'monthly' && view !== 'customers' && view !== 'dealers' && view !== 'reallocation' && view !== 'sapNames' && <Button variant="outline" className="action" onClick={() => void exportExcel()} disabled={!data || exporting || view === 'connection' || view === 'imports'}><ArrowDownToLine size={18}/>{exporting ? t("正在导出") : t("导出 Excel")}</Button>}{view === 'schedule' && <><OrderlistSync zh={language === 'zh'} onChanged={() => void load()}/><PortalScheduleSync zh={language === 'zh'}/></>}{!isDealerView(view) && view !== 'release' && view !== 'monthly' && view !== 'sapNames' && <Button variant="ghost" className="action import-small" onClick={() => input.current?.click()} disabled={importing} title={t("导入报告")}><Plus size={13}/>{importing ? t("正在读取") : t("导入报告")}</Button>}<input ref={input} type="file" accept=".xlsx,.xlsm" hidden onChange={e => void readFile(e.target.files?.[0])}/></div></header>
   {error && <div role="alert" className="message error"><AlertTriangle size={19}/><span>{t(error)}</span><button aria-label={t("关闭错误")} onClick={() => setError('')}><X size={18}/></button></div>}
   {notice && <div role="status" className="message success"><Check size={19}/><span>{notice.duplicate ? t('这份报告已经处理，无重复更新') : notice.summary.kind === 'production' ? `${t('生产状态已重新计算')} · ${notice.summary.changedCount} ${t('个变更')}` : language === 'zh' ? `导入成功 · ${notice.summary.newCount} 个新订单 · ${notice.summary.changedCount} 个变更 · ${notice.summary.cancelledCount} 个取消` : `Imported · ${notice.summary.newCount} new · ${notice.summary.changedCount} changed · ${notice.summary.cancelledCount} cancelled`}</span><button aria-label={t("关闭通知")} onClick={() => setNotice(null)}><X size={18}/></button></div>}
   {view === 'history' && <div className="date-row"><div className="date-select"><Clock3 size={18}/><input aria-label={t("查看日期")} type="date" max={today} value={date} onChange={e => setDate(e.target.value || today)}/>{date === today && <span className="today-tag">{t("今天")}</span>}</div><div className="report-stamp">{t("报告日期 ")}<strong>{fmt(data?.meta.lastReportDate)}</strong><button aria-label={t("刷新订单")} className={busy ? 'icon-button spinning' : 'icon-button'} disabled={busy} onClick={() => void load()}><RefreshCw size={17}/></button></div></div>}
   {isDealerView(view) && <Suspense fallback={<p>{language === 'zh' ? '正在载入…' : 'Loading…'}</p>}>
      <DealerPlanning key={view} page={view} lang={language === 'zh' ? 'zh' : 'en'} />
   </Suspense>}
   {view === 'dealers' && <DealerAnalysisView zh={language === 'zh'}/>}
   {view === 'reallocation' && <ReallocationView zh={language === 'zh'}/>}
   {view === 'sapNames' && <SapNamesView zh={language === 'zh'} headerSlot={exportSlot} revision={data?.revision}/>}
   {view === 'customers' && <DealerCustomersView zh={language === 'zh'}/>}
   {view === 'release' && <ProductionOrderRelease zh={language === 'zh'} exportSlot={exportSlot}/>}
   {view === 'workbench' && <WorkbenchView zh={language === 'zh'} exportSlot={exportSlot} onChanged={() => void load()} onOpenOrder={id => { const o = orderById.get(id); if (o) setSelected(o); }}/>}
   {view === 'planning' && <ProductionPlanningView zh={language === 'zh'}/>}
   {view === 'monthly' && <MonthlyScheduleView zh={language === 'zh'} revision={data?.revision}/>}
   {view === 'production' && <ProductionLineView zh={language === 'zh'} exportSlot={exportSlot} onOpenOrder={id => { const o = orderById.get(id); if (o) setSelected(o); }}/>}
   {view === 'schedule' && <ScheduleView exportSlot={exportSlot} rows={scheduleRows} extras={extraRows} zh={language === 'zh'} filter={scheduleFilter} setFilter={setScheduleFilter} onOpen={setSelected} counts={scheduleCounts} date={date} setDate={setDate} today={today} dayEvents={periodEvents} period={period} setPeriod={setPeriod} reportDate={data?.meta.lastReportDate} busy={busy} onRefresh={() => void load()} onDecide={decideRequestDate} campervanSource={camperPlan?.at ? (language === 'zh' ? '更新于 ' : 'updated ') + formatTime(camperPlan.at) : null}/>}
   {view === 'orders' && <section className="table-panel"><div className="panel-heading"><div><h2>{filterTitles[filter]}</h2><span className="count-chip">{data ? rows.length.toLocaleString() : '—'}</span></div><div className="table-tabs">{([['active', t("在排")], ['signed', t("已签字")], ['campervan', 'Campervan'], ['completed', t("已完成")], ...(view === 'orders' ? [['cancelled', t("已取消")]] : [])] as [
            Filter,
            string
        ][]).map(([id, label]) => <button key={id} className={filter === id ? 'active' : ''} onClick={() => setFilter(id)}>{label}</button>)}</div></div>
    <div className="table-toolbar"><label className="search"><Search size={18}/><input placeholder={t("搜索 Chassis、客户、型号…")} aria-label={t("搜索订单")} value={query} onChange={e => setQuery(e.target.value)}/>{query && <button aria-label={t("清除搜索")} onClick={() => setQuery('')}><X size={16}/></button>}</label><label className="dealer-filter"><ListFilter size={18}/><select aria-label={t("筛选 Dealer")} value={dealer} onChange={e => setDealer(e.target.value)}><option value="">{t("全部 Dealer")}</option>{dealers.map(d => <option key={d}>{d}</option>)}</select></label><button className="reset-filters" onClick={() => { setQuery(''); setDealer(''); grid.current?.api?.setFilterModel(null); grid.current?.api?.resetColumnState(); }}><SlidersHorizontal size={17}/><span>{t("重置")}</span></button></div>
    <div className="order-grid"><AgGridReact key={language} initialState={savedGridState.current} ref={grid} theme={gridTheme} rowData={rows} columnDefs={columns} defaultColDef={{ sortable: true, resizable: true, filter: true, minWidth: 70, wrapHeaderText: true, autoHeaderHeight: true, tooltipValueGetter: p => p.value == null ? '' : String(p.value) }} getRowId={p => p.data.id} rowHeight={30} headerHeight={38} tooltipShowDelay={300} pagination paginationPageSize={50} paginationPageSizeSelector={[25, 50, 100]} loading={busy && !data} overlayNoRowsTemplate={`<span style='font-size:16px;color:#61718a'>${t('没有符合条件的订单')}</span>`} onRowDoubleClicked={e => setSelected(e.data)} localeText={language === 'zh' ? gridChinese : undefined}/></div>
   </section>}
   {view === 'history' && <section className="table-panel"><div className="panel-heading"><div><h2>{historyAll ? t("全部历史") : t("当日变更")}</h2><span className="count-chip">{logs.length.toLocaleString()}</span></div><div className="table-tabs"><button className={!historyAll ? 'active' : ''} onClick={() => setHistoryAll(false)}>{t("当日")}</button><button className={historyAll ? 'active' : ''} onClick={() => setHistoryAll(true)}>{t("全部历史")}</button></div></div><div className="table-toolbar"><label className="search"><Search size={18}/><input aria-label={t("搜索日志")} placeholder={t("搜索 Chassis、客户、Dealer…")} value={query} onChange={e => setQuery(e.target.value)}/></label><label className="dealer-filter"><ListFilter size={18}/><select aria-label={t("日志 Dealer")} value={dealer} onChange={e => setDealer(e.target.value)}><option value="">{t("全部 Dealer")}</option>{dealers.map(d => <option key={d}>{d}</option>)}</select></label></div><div className="log-list">{logs.slice((logPage - 1) * 30, logPage * 30).map(e => <button className="log-row" key={e.id} onClick={() => setSelected(orderById.get(e.orderId) || null)}><span className={`log-icon ${e.type}`}>{e.type === 'new' ? <Plus size={20}/> : e.type === 'cancelled' ? <Minus size={20}/> : <RefreshCw size={19}/>}</span><span className="log-body"><strong>{e.chassis}<span className="log-dealer">{e.dealer}</span></strong><span>{e.migration ? t("初始对账 · ") : ''}{types[e.type]}{e.changes.length > 0 ? ' · ' + e.changes.map((c: any) => t((FIELD_LABELS as Record<string, string>)[c.field] || c.field)).join(' / ') : ''}</span></span><span className="log-time">{formatTime(e.at)}</span><ChevronRight size={18}/></button>)}{!logs.length && <div className="empty-state"><History size={34}/><h3>{t("没有变更记录")}</h3></div>}</div>{logs.length > 30 && <div className="pager"><span>{logPage} / {Math.ceil(logs.length / 30)}</span><Button variant="outline" disabled={logPage <= 1} onClick={() => setLogPage(p => p - 1)}><ArrowLeft size={17}/>{t("上一页")}</Button><Button variant="outline" disabled={logPage >= Math.ceil(logs.length / 30)} onClick={() => setLogPage(p => p + 1)}>{t("下一页")}<ArrowRight size={17}/></Button></div>}</section>}
   {view === 'imports' && <section className="table-panel"><div className="panel-heading"><div><h2>{t("处理记录")}</h2><span className="count-chip">{data?.imports.length || 0}</span></div></div>{[...(data?.imports || [])].reverse().map(batch => <article key={batch.id} className="import-card"><div className="file-icon"><FileSpreadsheet size={25}/></div><div className="import-body"><h3>{batch.fileName}</h3><div className="import-meta"><span>{batch.kind === "production" ? t("生产数据") : batch.migration ? t("初始对账") : t("日报导入")}</span><span>{formatTime(batch.processedAt)}</span><span>{batch.rows.toLocaleString()} {t(" 条源记录")}</span></div><div className="import-counts"><span>{t("新增 ")}<b>{batch.newCount}</b></span><span>{t("变更 ")}<b>{batch.changedCount}</b></span><span>{t("已取消 ")}<b>{batch.cancelledCount}</b></span>{batch.reviewCount > 0 && <span className="text-danger">{t("待核对 ")}<b>{batch.reviewCount}</b></span>}</div></div><span className="pill success"><Check size={14}/>{t("已处理")}</span></article>)}{!data?.imports.length && <div className="empty-state"><Upload size={34}/><h3>{t("尚无导入记录")}</h3></div>}</section>}
   {view === 'connection' && <div className="connections"><CommerceImportPanel zh={language === 'zh'} onImported={() => { void load(); refreshCommerce(); }}/><section className="connection-card"><div className="connection-icon"><ShieldCheck size={26}/></div><h2>{t("订单数据库")}</h2><span className={`pill ${data ? 'success' : 'warning'}`}>{data ? t("已连接") : t("等待连接")}</span><dl><div><dt>{t("存储")}</dt><dd>{session?.store?.backend === 'memory' ? (language === 'zh' ? '本地测试数据' : 'Local test data') : 'Firebase'}</dd></div><div><dt>{t("数据保护")}</dt><dd>{language === 'zh' ? '仅服务端访问 · 团队登录' : 'Server-side only · team sign-in'}</dd></div><div><dt>{language === 'zh' ? '最近保存' : 'Last saved'}</dt><dd>{session?.store?.savedAt ? formatTime(session.store.savedAt) : '—'}{session?.store?.revision != null ? ` · r${session.store.revision}` : ''}</dd></div><div><dt>{t("订单")}</dt><dd>{data?.orders.length.toLocaleString() || '—'}</dd></div><div><dt>{t("最新报告")}</dt><dd>{fmt(data?.meta.lastReportDate)}</dd></div></dl><Button variant="outline" className="action" disabled={busy} onClick={() => void load()}><RefreshCw size={17}/>{t("刷新数据")}</Button></section>{!commerce?.enabled && <MailConnection zh={language==='zh'} status={mail} onStatus={setMail} onImported={load} onUpload={()=>input.current?.click()}/>}</div>}
   <footer className="workspace-footer"><span><span className="status-dot"/>{data?.meta.localTest ? (language === 'zh' ? '本地测试数据' : 'Local test data') : data ? t("Firebase 已连接") : t("等待数据连接")}</span><span>SYDNEY · {fmt(today)}</span></footer>
   </div>
  </main>
  <dialog ref={dialogRef} className="import-dialog" onCancel={() => setPending(null)}><div className="dialog-head"><h2>{t(pending?.productionSources?"导入生产数据":"导入 CRM 报告")}</h2><button aria-label={t("关闭导入")} disabled={importing} onClick={() => setPending(null)}><X size={22}/></button></div>{pending && <><div className="upload-preview"><FileSpreadsheet size={34}/><strong>{pending.fileName}</strong><span>{(pending.productionSources?Object.values(pending.productionSources).reduce((n,rows)=>n+rows.length-1,0):pending.records.length).toLocaleString()} {t(" 条记录")}</span></div>{pending.productionSources && <p>{t("按 PGI、Dispatch Special、Regent 和 Longtree 原始记录自动计算生产状态；请填写这份数据的更新日期。")}</p>}<label className="date-field">{t("报告日期")}<input type="date" value={pending.reportDate} max={today} onChange={e => setPending({ ...pending, reportDate: e.target.value })}/></label><div className="dialog-actions"><Button variant="outline" disabled={importing} onClick={() => setPending(null)}>{t("取消")}</Button><Button className="primary" disabled={!pending.reportDate || importing} onClick={() => void confirmImport()}>{importing ? t("正在更新…") : t("确认导入")}</Button></div></>}</dialog>
  <dialog ref={drawerRef} className="order-drawer" onCancel={() => setSelected(null)}>{selected && <><div className="drawer-header"><div><span className="eyebrow">{t("ORDER DETAILS")}</span><h2>{selected.chassis}</h2></div><button aria-label={t("关闭明细")} onClick={() => setSelected(null)}><X size={24}/></button></div><div className="drawer-content"><div className="drawer-status"><span className={`pill ${tone(selected, today)}`}>{status(selected, today)}</span>{isOverdue(selected, today) && <strong className="text-danger">{t("等待签字 ")}{waitingDays(selected, today)} {t(" 天")}</strong>}</div><div className="detail-grid">{[['dealer', t("Dealer")], ['customer', t("Customer")], ['crmCustomer', language === 'zh' ? 'CRM 原始客户名' : 'CRM customer'], ['modelYear', t("Model Year")], ['model', t("Model")], ['requestDate', t("Request Date")], ['forecastDate', t("Forecast Production")], ['slotRow', language === 'zh' ? '排产表行号' : 'Schedule row'], ['productionStatus', t("Production Status")]].map(([key, label]) => <div key={key}><span>{label}</span><strong>{fmt(selected[key])}</strong></div>)}</div>{isCamper(selected) && (() => { const pp = camperPlan?.plan?.[selected.id]; return <div className="camper-box"><strong>{language === 'zh' ? 'Dealer Portal 排产（只读）' : 'Dealer Portal schedule (read-only)'}</strong><span>{pp ? `${language === 'zh' ? '澳洲计划上线' : 'AU planned start'} ${pp.forecastDate ? fmt(pp.forecastDate) : (language === 'zh' ? '待排' : 'unscheduled')} · ${pp.model || ''}${pp.scheduleConfirmed ? (language === 'zh' ? ' · 已确认' : ' · confirmed') : ''}` : (language === 'zh' ? 'Portal 里没有这台车' : 'Not in the Portal')}</span>{pp && (pp.actualStart || pp.expectedStart) && <span>{pp.actualStart ? `${language === 'zh' ? '实际上线' : 'Actual start'} ${fmt(pp.actualStart)}` : `${language === 'zh' ? '预计上线' : 'Expected start'} ${fmt(pp.expectedStart)}`}{pp.boardStatus ? ` · ${pp.boardStatus}` : ''}</span>}</div>; })()}<h3 className="section-title">{t("订单进度")}</h3><div className="milestones">{[['receivedAt', t("Order Received")], ['sentLongtreeAt', t("Sent to Longtree")], ['specAt', t("Plans Sent to Dealer")], ['signedAt', t("Signed Plans Received")], ['purchaseAt', t("Purchase Order Sent")]].map(([key, label]) => <div className={selected[key] ? 'milestone done' : 'milestone'} key={key}><span className="milestone-dot">{selected[key] ? <Check size={14}/> : <span />}</span><span>{label}</span><strong>{fmt(selected[key])}</strong></div>)}</div><h3 className="section-title">{t("变更历史")}</h3><div className="detail-history">{[...(eventsByOrder.get(selected.id) || [])].reverse().map(e => <article key={e.id}><div className="history-heading"><strong>{e.migration ? t("初始对账 · ") : ''}{types[e.type]}</strong><span>{formatTime(e.at)}</span></div>{e.changes.map((c: any, i: number) => <div className="field-change" key={i}><span>{t((FIELD_LABELS as Record<string, string>)[c.field] || c.field)}</span><div><del>{c.field === 'status' || c.field === 'requestDecision' ? t(fmt(c.before)) : fmt(c.before)}</del><ArrowRight size={14}/><strong>{c.field === 'status' || c.field === 'requestDecision' ? t(fmt(c.after)) : fmt(c.after)}</strong></div></div>)}</article>)}{!eventsByOrder.has(selected.id) && <p className="no-history">{t("初始排程订单")}</p>}</div></div></>}</dialog>
 </div>;
}
