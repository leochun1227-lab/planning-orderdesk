// 产线顺序 → 排产表 · Orderlist (Planning, 2026-12-01: "产线现在的排产顺序是对的，你可以去覆盖第一页的排产表").
//
// The production line orders every unfinished vehicle: Transport → 澳洲生产 → 海运 → 国内生产 → 排产锁定线 →
// 滚动排产线 (then the unscheduled pools 库存订单池 / 处理中 / 后续排产). The Orderlist (state.schedule.rows) orders the same vehicles by row,
// and a row decides the forecast date (Calendar LOOKUP). Overwriting = the rows these vehicles already occupy are
// handed out again, top to bottom, in production-line order:
//   - only active Towable orders that have an Orderlist row and are on the scheduled part of the line move
//     (Transport → 滚动排产线); the pools 库存订单池 / 处理中 / 后续排产 are not scheduled yet and keep their rows
//     (Planning, 2026-12-01: "订单池和处理中的不要排");
//   - completed / cancelled orders, empty dealer slots, and active orders that are not on the line keep their rows;
//   - a vehicle takes its row's dealer with it; order.slotRow and order.forecastDate follow the new row.
// The set of occupied rows does not change, so nothing else in the Orderlist moves. The last overwrite can be undone.
import { createHash } from 'node:crypto';
import { forecastResolver, excelRowOf } from './schedule.mjs';
import { normalizeChassis } from './order-engine.mjs';

export const SYNC_GROUPS = ['transport', 'au', 'sea', 'cn', 'locked', 'rolling'];
export const POOL_GROUPS = ['customers', 'processing', 'later'];
export const GROUP_ZH = { transport: 'Transport', au: '澳洲生产', sea: '海运', cn: '国内生产', locked: '排产锁定线', rolling: '滚动排产线', customers: '库存订单池', processing: '处理中订单', later: '后续排产' };
const isCampervanId = id => /^SR[VM]/.test(String(id));
const days = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) : null);
const fail = (text, status = 400) => Object.assign(new Error(text), { status });

/**
 * What an overwrite would do. lineRows: production-line rows in display order (sortLineRows(productionLineDisplay(line).rows)).
 * Pure; returns { token, moves, rows, lineOnly, stay, summary }.
 */
export function planOrderlistSync(state, lineRows) {
  const rows = state?.schedule?.rows || [], orders = state?.orders || {};
  const forecast = forecastResolver(state?.calendar);
  const where = new Map(); rows.forEach((r, i) => { if (r?.chassis) where.set(r.chassis, i); });
  const seen = new Set(), matched = [], lineOnly = [], pool = new Map();
  for (const r of lineRows || []) {
    if (POOL_GROUPS.includes(r.group)) { const id = normalizeChassis(r.chassis); if (id && !pool.has(id)) pool.set(id, r.group); continue; }
    if (!SYNC_GROUPS.includes(r.group)) continue;
    const id = normalizeChassis(r.chassis); if (!id || seen.has(id)) continue; seen.add(id);
    const order = orders[id], at = where.get(id);
    const info = { chassis: id, group: r.group, stage: r.status || '', line: r.line || '', dealer: order?.dealer || r.dealer || '', model: order ? `${order.modelYear || ''} ${order.model || ''}`.trim() : r.model || '',
      customer: order?.customer ?? r.customer ?? '', auEnd: r.auEnd || r.expectedEnd || '', planRef: r.planRef || '' };
    if (at === undefined || !order || order.status !== 'active' || isCampervanId(id)) {
      lineOnly.push({ ...info, reason: !order ? 'notInOrderdesk' : isCampervanId(id) ? 'campervan' : order.status !== 'active' ? order.status : (state.schedule?.pending || []).includes(id) ? 'pending' : 'noRow' });
      continue;
    }
    matched.push({ ...info, at });
  }
  const slots = matched.map(m => m.at).sort((a, b) => a - b);
  const list = matched.map((m, k) => {
    const from = excelRowOf(m.at), to = excelRowOf(slots[k]), before = forecast(from), after = forecast(to);
    return { ...m, at: undefined, sequence: k + 1, from, to, before, after, days: days(before, after), rowDealer: rows[m.at].dealer };
  });
  const moves = list.filter(m => m.from !== m.to);
  const stay = [];
  rows.forEach((r, i) => {
    if (!r?.chassis || seen.has(r.chassis)) return;
    const o = orders[r.chassis]; if (o?.status !== 'active') return;
    stay.push({ chassis: r.chassis, group: pool.get(r.chassis) || '', reason: pool.has(r.chassis) ? `${GROUP_ZH[pool.get(r.chassis)]}：未排产，保持原行` : '产线上没有（多为 Ready for Dispatch）', row: excelRowOf(i), dealer: r.dealer, forecast: forecast(excelRowOf(i)), productionStatus: o.productionStatus || '', model: `${o.modelYear || ''} ${o.model || ''}`.trim(), customer: o.customer || '' });
  });
  const byGroup = {};
  for (const m of list) {
    const g = byGroup[m.group] ??= { group: m.group, zh: GROUP_ZH[m.group] || m.group, cars: 0, moved: 0, earlier: 0, later: 0, sameWeek: 0, totalDays: 0 };
    g.cars++; if (m.from !== m.to) g.moved++;
    if (m.days < 0) g.earlier++; else if (m.days > 0) g.later++; else g.sameWeek++;
    g.totalDays += m.days || 0;
  }
  for (const g of Object.values(byGroup)) g.avgDays = g.cars ? Math.round(g.totalDays / g.cars * 10) / 10 : 0;
  const summary = {
    lineCars: seen.size, matched: list.length, moved: moves.length, unchanged: list.length - moves.length,
    earlier: list.filter(m => m.days < 0).length, later: list.filter(m => m.days > 0).length, sameWeek: list.filter(m => !m.days).length,
    firstRow: list.length ? excelRowOf(slots[0]) : null, lastRow: list.length ? excelRowOf(slots.at(-1)) : null,
    lineOnly: lineOnly.length, stay: stay.length, pool: stay.filter(x => x.group).length, groups: SYNC_GROUPS.filter(g => byGroup[g]).map(g => byGroup[g]),
  };
  const token = createHash('sha1').update(JSON.stringify(moves.map(m => [m.chassis, m.from, m.to]))).digest('hex').slice(0, 16);
  return { token, moves, rows: list, lineOnly, stay, summary };
}

/** Apply a plan made by planOrderlistSync on this same state. Pure. */
// migration: true for the automatic overwrites (Planning, 2026-12-03) — bookkeeping events, kept in each order's own
// history but left out of 当日变更.
export function applyOrderlistSync(state, plan, { by = 'Planning', now = new Date().toISOString(), migration = false } = {}) {
  if (!plan?.moves?.length) throw fail('Orderlist 已经和产线顺序一致 / Already in production-line order');
  const rows = state.schedule.rows.map(r => ({ ...r })), old = state.schedule.rows;
  for (const m of plan.moves) if (old[m.from - 2]?.chassis !== m.chassis) throw fail(`${m.chassis}：排产表已变化，请重新生成预览 / Orderlist changed, preview again`, 409);
  const targets = new Set(plan.moves.map(m => m.to)), sources = new Set(plan.moves.map(m => m.from));
  if (targets.size !== plan.moves.length || [...targets].some(t => !sources.has(t))) throw fail('覆盖计划无效 / Invalid plan', 409);
  const forecast = forecastResolver(state.calendar);
  const orders = { ...state.orders }, events = { ...state.events }, stamp = now.replace(/\D/g, '').slice(0, 14), id = `lineSync_${stamp}`;
  for (const m of plan.moves) {
    rows[m.to - 2] = { chassis: m.chassis, dealer: old[m.from - 2].dealer };
    const o = orders[m.chassis], date = forecast(m.to);
    orders[m.chassis] = { ...o, slotRow: m.to, forecastDate: date, updatedAt: now };
    const eid = `schedule_lineSync_${m.chassis}_${stamp}`;
    events[eid] = { id: eid, orderId: m.chassis, chassis: o.chassis, dealer: o.dealer, type: 'changed', date: now.slice(0, 10), at: now, scheduleAction: 'lineSync', syncId: id, ...(migration ? { migration: true } : {}),
      changes: [{ field: 'slotRow', before: m.from, after: m.to }, ...(o.forecastDate !== date ? [{ field: 'forecastDate', before: o.forecastDate ?? null, after: date }] : [])] };
  }
  const s = plan.summary || {};
  const last = { id, at: now, by, token: plan.token, moved: plan.moves.length, earlier: s.earlier ?? null, later: s.later ?? null, moves: plan.moves.map(m => [m.chassis, m.from, m.to]) };
  const history = [{ ...last, moves: undefined }, ...(state.orderlistSync?.history || [])].slice(0, 20);
  return { ...state, orders, events, schedule: { ...state.schedule, rows }, orderlistSync: { last, history } };
}

/** Undo the last overwrite, only while every moved vehicle is still on the row it was given. Pure. */
export function revertOrderlistSync(state, { by = 'Planning', now = new Date().toISOString() } = {}) {
  const last = state?.orderlistSync?.last;
  if (!last || last.undoneAt) throw fail('没有可撤回的覆盖 / Nothing to undo');
  const old = state.schedule.rows, rows = old.map(r => ({ ...r }));
  const bad = last.moves.filter(([c, , to]) => old[to - 2]?.chassis !== c);
  if (bad.length) throw fail(`覆盖之后排产表又有变化（${bad.slice(0, 3).map(b => b[0]).join('、')}${bad.length > 3 ? ' 等' : ''}），不能整体撤回`, 409);
  const forecast = forecastResolver(state.calendar), orders = { ...state.orders }, events = { ...state.events }, stamp = now.replace(/\D/g, '').slice(0, 14);
  for (const [c, from, to] of last.moves) {
    rows[from - 2] = { chassis: c, dealer: old[to - 2].dealer };
    const o = orders[c], date = forecast(from);
    orders[c] = { ...o, slotRow: from, forecastDate: date, updatedAt: now };
    const eid = `schedule_lineSyncUndo_${c}_${stamp}`;
    events[eid] = { id: eid, orderId: c, chassis: o.chassis, dealer: o.dealer, type: 'changed', date: now.slice(0, 10), at: now, scheduleAction: 'lineSyncUndo', syncId: last.id,
      changes: [{ field: 'slotRow', before: to, after: from }, ...(o.forecastDate !== date ? [{ field: 'forecastDate', before: o.forecastDate ?? null, after: date }] : [])] };
  }
  const history = (state.orderlistSync.history || []).map(h => h.id === last.id ? { ...h, undoneAt: now, undoneBy: by } : h);
  return { ...state, orders, events, schedule: { ...state.schedule, rows }, orderlistSync: { last: { ...last, undoneAt: now, undoneBy: by }, history } };
}

/** Difference analysis as an Excel workbook (exceljs). */
export async function orderlistSyncWorkbook(plan, { generatedAt = new Date().toISOString(), title = '产线顺序 → 排产表 · Orderlist 差异分析' } = {}) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook(); wb.creator = 'Regent Orderdesk'; wb.created = new Date(generatedAt);
  const font = { name: 'Arial', size: 10 }, head = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  const fill = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
  const dateCell = v => (v ? new Date(v + 'T00:00:00Z') : null);
  const sheet = (name, columns, data, widths) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = columns.map(([header, key, width, fmt]) => ({ header, key, width: width || 14, style: { font, ...(fmt ? { numFmt: fmt } : {}) } }));
    ws.getRow(1).eachCell(c => { c.font = head; c.fill = fill('FF1F3A5F'); c.alignment = { vertical: 'middle', wrapText: true }; });
    ws.getRow(1).height = 30;
    for (const d of data) ws.addRow(d);
    if (data.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
    return ws;
  };
  const s = plan.summary;
  const sum = wb.addWorksheet('汇总');
  sum.columns = [{ width: 34 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 16 }];
  const put = (vals, opts = {}) => { const r = sum.addRow(vals); r.eachCell(c => { c.font = { ...font, ...(opts.bold ? { bold: true } : {}) }; if (opts.fill) c.fill = fill(opts.fill); }); return r; };
  put([title], { bold: true }).getCell(1).font = { name: 'Arial', size: 14, bold: true };
  put([`生成时间 ${generatedAt.slice(0, 16).replace('T', ' ')} UTC · 只移动 Transport → 锁定线 / 滚动线上、有 Orderlist 行的在排 Towable 订单；订单池 / 处理中 / 后续排产、已完成 / 已取消、空 Dealer 位、产线上没有的车保持原行`]);
  put(['预计生产 = 新行在 Calendar 里对应的周（和 Orderlist A 列同一个 LOOKUP）；「新预计生产 − 产线下线」一列是它和产线预计澳洲下线的差']);
  put([]);
  put(['产线上已排产的车（Transport → 锁定线 / 滚动线）', s.lineCars], { bold: true });
  put(['其中有 Orderlist 行、参与排序', s.matched]);
  put(['行号会变', s.moved]);
  put(['行号不变', s.unchanged]);
  put(['预计生产（Calendar 周）提前', s.earlier]);
  put(['预计生产推后', s.later]);
  put(['预计生产同一周', s.sameWeek]);
  put(['参与排序的行范围', s.firstRow ? `${s.firstRow} – ${s.lastRow}` : '—']);
  put(['产线有、Orderlist 没有行（不变）', s.lineOnly]);
  put(['保持原行的在排订单', s.stay]);
  put(['  其中 订单池 / 处理中 / 后续排产', s.pool]);
  put(['  其中 产线上没有', s.stay - s.pool]);
  put([]);
  put(['产线分组', '车数', '行号会变', '提前', '推后', '同一周', '平均变化（天）'], { bold: true, fill: 'FFDCE6F1' });
  for (const g of s.groups) put([g.zh, g.cars, g.moved, g.earlier, g.later, g.sameWeek, g.avgDays]);
  const byDealer = {};
  for (const m of plan.rows) { const d = byDealer[m.dealer || '—'] ??= [0, 0, 0, 0, 0]; d[0]++; if (m.from !== m.to) d[1]++; if (m.days < 0) d[2]++; else if (m.days > 0) d[3]++; d[4] += m.days || 0; }
  put([]);
  put(['Dealer', '车数', '行号会变', '提前', '推后', '平均变化（天）'], { bold: true, fill: 'FFDCE6F1' });
  for (const [d, v] of Object.entries(byDealer).sort((a, b) => b[1][0] - a[1][0])) put([d, v[0], v[1], v[2], v[3], Math.round(v[4] / v[0] * 10) / 10]);

  const detail = sheet('排序明细', [
    ['产线顺序', 'sequence', 9], ['车架号', 'chassis', 13], ['产线分组', 'group', 12], ['产线状态', 'stage', 22], ['Dealer', 'dealer', 16], ['车型', 'model', 14], ['客户', 'customer', 22],
    ['原 Orderlist 行', 'from', 11], ['新 Orderlist 行', 'to', 11], ['行变化', 'rowDelta', 9], ['原预计生产', 'before', 12, 'dd/mm/yyyy'], ['新预计生产', 'after', 12, 'dd/mm/yyyy'],
    ['变化（天）', 'days', 10], ['产线预计澳洲下线', 'auEnd', 14, 'dd/mm/yyyy'], ['新预计生产 − 产线下线（天）', 'gap', 14], ['计划行', 'planRef', 12],
  ], plan.rows.map(m => ({ ...m, group: GROUP_ZH[m.group] || m.group, rowDelta: m.to - m.from, before: dateCell(m.before), after: dateCell(m.after), auEnd: dateCell(m.auEnd), gap: days(m.auEnd, m.after) })));
  detail.eachRow((r, i) => { if (i > 1) { const d = r.getCell('days').value; if (d < 0) r.getCell('days').font = { ...font, color: { argb: 'FF1B7F3B' } }; else if (d > 0) r.getCell('days').font = { ...font, color: { argb: 'FFC0392B' } }; } });
  sheet('产线有·Orderlist无', [['车架号', 'chassis', 13], ['产线分组', 'group', 12], ['线别', 'line', 9], ['产线状态', 'stage', 22], ['Dealer', 'dealer', 16], ['车型', 'model', 14], ['原因', 'reason', 34]],
    plan.lineOnly.map(m => ({ ...m, group: GROUP_ZH[m.group] || m.group, reason: { campervan: 'SRV / SRM：排产在 Dealer Portal，不进 Orderlist', pending: '待排位订单（Dealer 没有空位）', notInOrderdesk: 'Orderdesk 没有这台车', noRow: '没有 Orderlist 行', completed: 'Orderdesk 已完成', cancelled: 'Orderdesk 已取消' }[m.reason] || m.reason })));
  sheet('保持原行', [['Orderlist 行', 'row', 11], ['车架号', 'chassis', 13], ['原因', 'reason', 30], ['Dealer', 'dealer', 16], ['车型', 'model', 14], ['客户', 'customer', 22], ['预计生产', 'forecast', 12, 'dd/mm/yyyy'], ['Regent Production', 'productionStatus', 20]],
    plan.stay.map(m => ({ ...m, forecast: dateCell(m.forecast) })));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
