// "导出 Excel" for the 排产表 and 产线 pages (Planning, 2026-12-03: a big button at the top right instead of the small CSV).
//   排产表: every column of the table as shown, the rows currently listed (filters and sort applied).
//   产线:   a 页签数量 sheet (the numbers on the tabs), one sheet per tab with every vehicle of that tab, and 全部车辆 —
//           the same columns as the read-only API client (regent_production_api.py excel), Regent 生产 included.
import type { GridApi } from 'ag-grid-community';

type Cell = string | number | null | undefined;
type Sheet = { name: string; header: string[]; rows: Cell[][]; widths: number[] };

const HEAD_FILL = 'FF1F3A5F';

export async function saveExcel(sheets: Sheet[], fileName: string) {
  const ExcelJS = await import('exceljs');
  const wb = new ExcelJS.Workbook(), used = new Set<string>();
  for (const s of sheets) {
    let name = s.name.replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Sheet', k = 2;
    while (used.has(name)) name = `${name.slice(0, 28)} ${k++}`;
    used.add(name);
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = s.header.map((h, i) => ({ header: h, width: s.widths[i] ?? 14 }));
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Arial', size: 10 };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEAD_FILL } };
    head.alignment = { vertical: 'middle', wrapText: true };
    head.height = 30;
    for (const r of s.rows) ws.addRow(r.map(v => (v === null || v === undefined ? '' : v)));
    if (s.rows.length && s.header.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: s.rows.length + 1, column: s.header.length } };
  }
  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a'); a.href = url; a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const text = (v: unknown): Cell => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  if (typeof v === 'boolean') return v ? '是' : '';
  if (Array.isArray(v)) return v.map(x => text(x)).filter(Boolean).join('；');
  if (typeof v === 'object') return '';
  const t = String(v);
  return t === '…' ? '' : t; // still loading on the page
};

/** Every displayed column of a grid, the rows after its filters and sort, as one sheet. */
export async function exportGrid<T>(api: GridApi<T> | undefined, { sheet, fileName, skip = [] }: { sheet: string; fileName: string; skip?: string[] }) {
  if (!api) return 0;
  const cols = api.getAllDisplayedColumns().filter(c => !skip.includes(c.getColId()));
  const header = cols.map(c => api.getDisplayNameForColumn(c, 'header') || c.getColId());
  const rows: Cell[][] = [];
  api.forEachNodeAfterFilterAndSort(n => {
    if (!n.data) return;
    rows.push(cols.map(c => text(api.getCellValue({ rowNode: n, colKey: c, useFormatter: true }))));
  });
  const widths = cols.map((c, i) => Math.min(40, Math.max(8, Math.round((c.getActualWidth() || 100) / 7), header[i].length + 2)));
  await saveExcel([{ name: sheet, header, rows, widths }], fileName);
  return rows.length;
}

// ---- 产线 ----
type Any = Record<string, any>;
const WHERE: Record<string, string> = { yard: '店里', transit: '在途' };
const LINE_COLUMNS: [string, number, (r: Any, stage: Record<string, string>, group: string) => unknown][] = [
  ['车架号', 13, r => r.chassis], ['页签', 12, (_r, _s, g) => g],
  ['Regent 生产', 26, r => r.regent], ['生产库位', 12, r => r.live?.location || r.production?.location], ['工位', 16, r => r.live?.station || r.production?.stage],
  ['工位停留天数', 8, r => r.live?.daysAtStation], ['实时阶段', 12, (r, s) => s[r.live?.stage] || r.live?.stage],
  ['Line', 8, r => r.line], ['系列', 7, r => r.range], ['车型', 18, r => r.model], ['年款', 6, r => r.modelYear],
  ['经销商', 14, r => r.dealer], ['客户', 22, r => r.customer], ['类型', 9, r => { const c = String(r.customer || '').trim(); return c.toLowerCase().endsWith('stock') ? 'Stock' : c ? 'Customer' : ''; }],
  ['Plan / Production order', 16, r => r.sapOrder?.typeText], ['SAP 订单号', 12, r => r.sapOrder?.number], ['BOM 物料号', 16, r => r.sapOrder?.material],
  ['MRP 开始', 11, r => r.sapOrder?.mrpStart], ['MRP 完成', 11, r => r.sapOrder?.mrpFinish], ['SAP 交付日期', 11, r => r.sapOrder?.delivery],
  ['签字日期', 11, r => r.signedAt], ['Request Delivery Date', 11, r => r.requestDate], ['排产表行号', 8, r => r.orderRow],
  ['预计澳洲上线', 14, r => r.auForecast?.start], ['澳洲下线', 11, r => r.auEnd], ['澳洲下线是实际', 7, r => (r.auEndActual ? '是' : '')],
  ['国内上线', 11, r => r.cnStart], ['国内下线', 11, r => r.cnEnd], ['国内计划月', 9, r => r.cnPlanMonth],
  ['钣焊', 11, r => r.live?.weldAt], ['总装', 11, r => r.live?.assemblyAt], ['总装入库', 11, r => r.live?.finishedAt], ['发运', 11, r => r.live?.shippedAt],
  ['集装箱', 13, r => r.live?.ship?.container], ['船', 24, r => r.live?.ship?.voyage], ['船状态', 10, r => r.live?.ship?.vesselStatus || r.live?.ship?.containerStatus],
  ['ETA', 11, r => r.live?.ship?.eta || r.live?.ship?.etaText], ['墨尔本港', 22, r => r.port?.zh],
  ['SAP PO', 11, r => r.live?.po], ['SAP 收货 GR', 11, r => r.live?.grAt], ['SAP 出库 GI', 11, r => r.live?.giAt],
  ['店里 / 在途', 8, r => WHERE[r.dealerSite?.where] || ''], ['到店日期', 11, r => r.dealerSite?.since], ['在店天数', 7, r => r.dealerSite?.days],
  ['异常', 40, r => (r.issues || []).map((i: Any) => i.zh || i.code).join('；')], ['待补字段', 30, r => (r.warnings || []).join('；')],
];

/** The whole 产线 (all tabs), from /api/production-line. */
export async function exportProductionLine(data: Any | null) {
  if (!data) return 0;
  const groups: Any[] = data.groups || [], counts: Any = data.counts || {};
  const stage: Record<string, string> = Object.fromEntries((data.stages || []).map((s: Any) => [s.id, s.zh]));
  const name: Record<string, string> = Object.fromEntries(groups.map(g => [g.id, g.zh || g.id]));
  const rows: Any[] = (data.rows || []).filter((r: Any) => !r.empty && r.chassis);
  const header = LINE_COLUMNS.map(c => c[0]), widths = LINE_COLUMNS.map(c => c[1]);
  const line = (r: Any) => LINE_COLUMNS.map(([, , f]) => text(f(r, stage, name[r.group] || r.group)));
  const tally: Cell[][] = groups.map(g => {
    const n = rows.filter(r => r.group === g.id).length;
    return [g.zh || g.id, counts[g.id] ?? n, n, g.id === 'dealership' ? '数量 = 五家直营店店里的车；明细里还有在途的车（看「店里 / 在途」列）' : g.note || ''];
  });
  tally.push([], ['数据日期', data.today || ''], ['已发运（不在明细里）', data.completed ?? 0]);
  const sheets: Sheet[] = [{ name: '页签数量', header: ['页签', '数量（页签上显示的）', '明细行数', '说明'], rows: tally, widths: [22, 12, 10, 90] }];
  for (const g of groups) sheets.push({ name: g.zh || g.id, header, rows: rows.filter(r => r.group === g.id).map(line), widths });
  sheets.push({ name: '全部车辆', header, rows: rows.map(line), widths });
  await saveExcel(sheets, `产线-${data.today || new Date().toISOString().slice(0, 10)}.xlsx`);
  return rows.length;
}
