// 转配核对 › 排产表变更 (Planning, 2026-12-22): what changed in Orderdesk's own schedule, day by day, kept apart from
// 每日订单变更 (what the SAP Commerce import brought). Built from state.events, read-only:
//   dealer     a dealer change (reallocation applied automatically, confirmed by hand, changed on the 工作台, undone)
//   customer   a customer name typed in Orderdesk or on the Dealer Portal
//   schedule   a van placed on / moved in / released from the 排产表 by hand
// The Orderlist overwrite (lineSync) moves thousands of rows at once: counted per day, not listed.
const dayInSydney = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); };

export function buildScheduleChangeLog(state, { today, days = 14 } = {}) {
  const from = new Date(`${today}T00:00:00Z`); from.setUTCDate(from.getUTCDate() - days + 1);
  const since = from.toISOString().slice(0, 10), byDay = new Map();
  const dayOf = d => { if (!byDay.has(d)) byDay.set(d, { date: d, rows: [], syncCount: 0 }); return byDay.get(d); };
  for (const e of Object.values(state?.events || {})) {
    if (!e || e.type !== 'changed' || e.batchId) continue;                       // batchId: the SAP import and the live production status
    const date = (e.at && dayInSydney(e.at)) || e.date || ''; if (!date || date < since || date > today) continue;
    if (e.syncId) { dayOf(date).syncCount++; continue; }
    const kind = e.reallocation ? 'dealer' : e.customerEdit ? 'customer' : e.scheduleAction ? 'schedule' : ''; if (!kind) continue;
    const by = e.reallocation?.by || e.customerEdit?.by || e.by || '';
    const how = e.reallocation ? (e.reallocation.undo ? 'undo' : e.reallocation.auto ? 'auto' : 'manual') : e.customerEdit ? String(e.customerEdit.source || 'orderdesk') : String(e.scheduleAction || '');
    dayOf(date).rows.push({ id: e.id, at: e.at || '', chassis: e.chassis || e.orderId, dealer: e.dealer || '', kind, how, by,
      changes: (e.changes || []).map(c => ({ field: c.field, before: c.before ?? null, after: c.after ?? null })) });
  }
  const list = [...byDay.values()].sort((a, z) => z.date.localeCompare(a.date));
  for (const d of list) d.rows.sort((a, z) => String(z.at).localeCompare(String(a.at)));
  return { today, days, list };
}
