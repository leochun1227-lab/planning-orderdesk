import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScheduleChangeLog } from '../lib/schedule-change-log.mjs';

test('排产表变更: Orderdesk\'s own changes per day, apart from the SAP import; the Orderlist sync is only counted', () => {
  const ev = (id, extra) => ({ id, orderId: 'SRC000001', chassis: 'SRC-000001', dealer: 'Geelong', type: 'changed', date: '2026-12-22', at: '2026-12-22T01:00:00.000Z', changes: [], ...extra });
  const state = { events: {
    a: ev('a', { reallocation: { from: 'Geelong', to: 'ST James', by: '自动', auto: true }, changes: [{ field: 'dealer', before: 'Geelong', after: 'ST James' }] }),
    b: ev('b', { at: '2026-12-22T02:00:00.000Z', customerEdit: { by: 'Amy', before: 'Stock', after: 'John', source: 'orderdesk' }, changes: [{ field: 'customer', before: 'Stock', after: 'John' }] }),
    c: ev('c', { scheduleAction: 'moved', changes: [{ field: 'slotRow', before: 5, after: 9 }] }),
    d: ev('d', { scheduleAction: 'lineSync', syncId: 's1' }), e: ev('e', { scheduleAction: 'lineSync', syncId: 's1' }),
    f: ev('f', { batchId: 'import1', changes: [{ field: 'signedAt', before: null, after: '2026-12-22' }] }),          // SAP import: not here
    g: ev('g', { at: '2026-12-21T13:30:00.000Z', reallocation: { undo: true, by: 'Amy' } }),                              // 00:30 on the 22nd in Sydney
    h: ev('h', { date: '2026-11-01', at: '2026-11-01T01:00:00.000Z', scheduleAction: 'moved' }),                          // too old
  } };
  const log = buildScheduleChangeLog(state, { today: '2026-12-22', days: 14 });
  assert.equal(log.list.length, 1); const d = log.list[0];
  assert.equal(d.date, '2026-12-22'); assert.equal(d.syncCount, 2);
  assert.deepEqual(d.rows.map(r => [r.id, r.kind, r.how, r.by]), [['b', 'customer', 'orderdesk', 'Amy'], ['a', 'dealer', 'auto', '自动'], ['c', 'schedule', 'moved', ''], ['g', 'dealer', 'undo', 'Amy']]);
});
