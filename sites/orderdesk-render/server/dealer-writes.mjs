// This service owns a Portal credential. Accept only actions on the three screens,
// never a generic Firebase path/value pair from the browser.
const tickets = 'mes/requisitionTickets';
const specs = 'planningTargets/chinesespec';
const signedChange = 'after-signed-off-change';
const changeDate = 'change-production-date';
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string';
const flag = x => ['true', '1', 'approved', 'yes', '已批准'].includes(String(x).trim().toLowerCase());
const reviewed = t => ['approved', '已批准'].includes(String(t.status).trim().toLowerCase());
const signedApproved = t => reviewed(t) || (flag(t.approvals?.techApproved) && flag(t.approvals?.productionApproved));
const validDay = s => text(s) && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const chassisKey = s => text(s) && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,127}$/.test(s) && !Object.hasOwn(Object.prototype, s);

function check(ok, status = 400) {
  if (!ok) throw Object.assign(new Error(status === 403 ? '无权执行此操作' : status === 409 ? '记录已变化，请刷新后重试' : '计划操作参数无效'), { status });
}
function fields(data, names) {
  check(record(data) && Object.keys(data).length > 0 && Object.keys(data).every(key => names.includes(key)));
}
async function commit(db, path, transform) {
  check(await db.transaction(path, transform), 409);
}

function newTicket(t) {
  fields(t, ['type', 'changeMode', 'chassis', 'customerName', 'orderCategory', 'priority', 'requestedDate',
    'domesticMonthCode', 'description', 'batchGroupId', 'batchDeleteReason', 'specUrl', 'planUrl', 'approvals', 'createdAt']);
  check([changeDate, signedChange, 'order-cancel', 'batch-delete'].includes(t.type) && chassisKey(t.chassis));
  check(Object.entries(t).every(([k, v]) => k === 'approvals' || k === 'createdAt' || text(v)));
  fields(t.approvals, ['productionApproved', 'techApproved']);
  check(t.approvals.productionApproved === false && (t.approvals.techApproved === undefined || t.approvals.techApproved === false));
  check(!t.specUrl && !t.planUrl && Number.isSafeInteger(t.createdAt));
  check(!t.orderCategory || ['customer-order', 'management-order'].includes(t.orderCategory));
  check(!t.priority || ['normal', 'important', 'urgent'].includes(t.priority));
  if (t.type === changeDate) {
    check(['australia-date', 'domestic-month', 'expedite'].includes(t.changeMode));
    check(t.changeMode !== 'domestic-month' || t.domesticMonthCode?.trim());
    check(t.changeMode !== 'australia-date' && !t.requestedDate || validDay(t.requestedDate));
  }
  if (t.type === 'batch-delete') check(/^batch-delete-\d+$/.test(t.batchGroupId) && t.batchDeleteReason?.trim());
}

function approve(v, session) {
  const tech = v['approvals/techApproved'] === true;
  const unreachable = v['approvals/productionUnreachable'] === true;
  if (tech) fields(v, ['approvals/techApproved']);
  else {
    fields(v, ['approvals/productionApproved', 'approvals/productionUnreachable', 'earliestDepartureDate']);
    check(v['approvals/productionApproved'] === !unreachable && v['approvals/productionUnreachable'] === unreachable);
    check(unreachable ? validDay(v.earliestDepartureDate) : v.earliestDepartureDate === '');
    if (unreachable) check(session.type === 'admin' || session.canMarkProductionUnreachable === true, 403);
  }
  return t => {
    const approvals = { ...t.approvals };
    if (tech) {
      if (t.type !== signedChange || flag(approvals.techApproved)) return;
      return { ...t, approvals: { ...approvals, techApproved: true } };
    }
    if (flag(approvals.productionApproved) || flag(approvals.productionUnreachable)) return;
    if (unreachable && (t.type !== changeDate || reviewed(t))) return;
    return { ...t, approvals: { ...approvals, productionApproved: !unreachable, productionUnreachable: unreachable },
      earliestDepartureDate: v.earliestDepartureDate };
  };
}

function checklist(v, session) {
  check(session.type === 'admin', 403);
  const flags = ['adminFeeAdded', 'bomUpdated', 'specialRequestChecked'];
  fields(v, [...flags, 'comment', 'updatedBy', 'updatedAt']);
  check(flags.every(k => !(k in v) || typeof v[k] === 'boolean') && (!('comment' in v) || text(v.comment)));
  check([...flags, 'comment'].some(k => k in v));
  const updatedAt = Date.now();
  return t => t.type === signedChange && signedApproved(t)
    ? { ...t, adminChecklist: { ...t.adminChecklist, ...v, updatedBy: session.username, updatedAt } } : undefined;
}

// The screen sends chassis-keyed records. Patch only changed fields so a concurrent
// reviewer or voucher upload cannot be overwritten by a stale browser snapshot.
function specPatch(rows, env) {
  const updates = {};
  const root = env.R2_PUBLIC_BASE || env.VITE_R2_PUBLIC_BASE || 'https://pub-796d2057d4084204a0867f08cb661e30.r2.dev';
  for (const [key, item] of Object.entries(rows)) {
    check(chassisKey(key) && item?.chassis === key);
    const common = ['chassis', 'model', 'dealer', 'signedOff', 'updatedAt', 'isChangedConfig'];
    if (item.replacementVoucherUrl) {
      fields(item, [...common, 'replacementVoucherUrl', 'replacementVoucherUploadedAt']);
      check(item.replacementVoucherUrl === root.replace(/\/+$/, '') + '/schedule/' + key + '.png');
      check(item.isChangedConfig === true && text(item.replacementVoucherUploadedAt));
    } else {
      fields(item, [...common, 'completed', 'completedAt', 'reviewStatus', 'rejectedAt']);
      check(typeof item.completed === 'boolean' && ['pending', 'rejected'].includes(item.reviewStatus));
      check(!item.completed || (item.reviewStatus === 'pending' && !!item.completedAt));
    }
    for (const [name, val] of Object.entries(item)) {
      check(['completed', 'isChangedConfig'].includes(name) ? typeof val === 'boolean' : text(val));
      updates[key + '/' + name] = val;
    }
  }
  return updates;
}

// Only approved, signed-off changes for a single chassis can be archived together.
async function archive(db, updates) {
  const ids = new Set();
  for (const key of Object.keys(updates)) {
    const m = /^mes\/requisitionTickets\/([\w-]{1,128})\/(deleted|deletedAt)$/.exec(key);
    check(m && !Object.hasOwn(Object.prototype, m[1]));
    ids.add(m[1]);
  }
  for (const id of ids) {
    const base = tickets + '/' + id;
    check(updates[base + '/deleted'] === true && Number.isSafeInteger(updates[base + '/deletedAt']));
  }
  const deletedAt = Date.now();
  const change = t => t && !t.deleted && /signed-off-change|签字后更改/i.test(t.type) && signedApproved(t)
    ? { ...t, deleted: true, deletedAt } : undefined;
  if (ids.size === 1) return commit(db, tickets + '/' + [...ids][0], change);
  return commit(db, tickets, existing => {
    const next = { ...existing };
    const chassis = new Set();
    for (const id of ids) {
      const ticket = change(existing?.[id]);
      if (!ticket) return;
      chassis.add(String(ticket.chassis ?? ticket.Chassis ?? ticket.vinNumber ?? '').trim().toUpperCase());
      next[id] = ticket;
    }
    if (chassis.size === 1 && !chassis.has('')) return next;
  });
}

export async function writeDealer(portal, session, action, env = process.env) {
  check(session?.canWrite === true && Array.isArray(session.pages), 403);
  const { op, path, value } = action || {};
  check(text(path) && ['set', 'update', 'remove'].includes(op));
  if (op !== 'remove') check(record(value) && Object.keys(value).length > 0);
  if (op === 'update' && (path === specs || path === '')) {
    check(session.pages.includes('spec'), 403);
    if (!path) return archive(portal, value);
    await portal.patch(specs, specPatch(value, env));
    return;
  }
  const match = /^mes\/requisitionTickets\/([\w-]{1,128})(\/adminChecklist)?$/.exec(path);
  check(match && !Object.hasOwn(Object.prototype, match[1]));
  if (op === 'set') {
    check(session.pages.includes('request'), 403);
    check(!match[2] && match[1].length === 20);
    newTicket(value);
    return commit(portal, path, current => current == null ? value : undefined);
  }
  check(session.pages.includes('status'), 403);
  const ticketPath = tickets + '/' + match[1];
  if (op === 'remove') check(!match[2] && session.type === 'admin', 403);
  const transform = op === 'remove' ? () => null : match[2] ? checklist(value, session) : approve(value, session);
  return commit(portal, ticketPath, t => {
    if (!record(t) || t.deleted || String(t.currentfactory ?? '').trim().toLowerCase() === 'melbourne') return;
    return transform(t);
  });
}
