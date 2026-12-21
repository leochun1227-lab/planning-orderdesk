import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { writeDealer } from '../server/dealer-writes.mjs';

const root = 'mes/requisitionTickets';
const spec = 'planningTargets/chinesespec';
const id = '-0000000000000000001', path = root + '/' + id;
const writer = { type: 'user', username: 'op', canWrite: true, pages: ['spec', 'request', 'status'] };
const admin = { ...writer, type: 'admin' };
const signed = { chassis: 'RV230', type: 'after-signed-off-change', approvals: { productionApproved: false, techApproved: false },
  description: 'layout', planUrl: '', specUrl: '', createdAt: 10 };
const production = { 'approvals/productionApproved': true, 'approvals/productionUnreachable': false, earliestDepartureDate: '' };
const tech = { 'approvals/techApproved': true };

function fixture() {
  const db = createMemoryFirebase();
  db.transaction = async (target, transform) => {
    const next = transform(await db.get(target));
    if (next === undefined) return false;
    await db.put(target, next);
    return true;
  };
  const run = (op, target, value, user = writer) =>
    writeDealer(db, user, { op, path: target, value }, { R2_PUBLIC_BASE: 'https://files.example' });
  return { db, run };
}

test('new tickets cannot be pre-approved, carry privileged fields or overwrite an existing ticket', async () => {
  const { db, run } = fixture();
  for (const extra of [{ approvals: { productionApproved: true } }, { status: 'approved' }, { adminChecklist: {} }, { planUrl: 'javascript:bad' }])
    await assert.rejects(run('set', path, { ...signed, ...extra }), { status: 400 });
  for (const user of [null, { ...admin, canWrite: false }, { ...writer, pages: ['status'] }])
    await assert.rejects(run('set', path, signed, user), { status: 403 });
  await run('set', path, signed);
  await assert.rejects(run('set', path, signed), { status: 409 });
  assert.deepEqual(await db.get(path), signed);
});

test('ticket actions are scoped to status and preserve previous approvals and admin flags', async () => {
  const { db, run } = fixture();
  await run('set', path, signed);
  const list = path + '/adminChecklist';
  await assert.rejects(run('update', path, tech, { ...writer, pages: ['request'] }), { status: 403 });
  await assert.rejects(run('update', path, { ...tech, adminChecklist: { bomUpdated: true } }), { status: 400 });
  await assert.rejects(run('update', list, { bomUpdated: true }, admin), { status: 409 });
  await run('update', path, tech);
  await run('update', path, production);
  assert.equal((await db.get(path)).approvals.techApproved, true);
  await assert.rejects(run('update', path, production), { status: 409 });
  await assert.rejects(run('update', list, { bomUpdated: true }), { status: 403 });
  await run('update', list, { bomUpdated: true }, admin);
  await run('update', list, { comment: 'ok', updatedBy: 'spoof' }, admin);
  assert.equal((await db.get(list)).updatedBy, admin.username);
  assert.equal((await db.get(list)).bomUpdated, true);
  await assert.rejects(run('remove', path), { status: 403 });
  await run('remove', path, null, admin);
  assert.equal(await db.get(path), null);
  await assert.rejects(run('update', path, tech), { status: 409 });
});

test('marking an unachievable date requires permission, a valid day, and an unhandled date-change ticket', async () => {
  const { db, run } = fixture();
  await run('set', path, { type: 'change-production-date', changeMode: 'domestic-month', domesticMonthCode: '202608001',
    chassis: 'RV230', requestedDate: '', approvals: { productionApproved: false }, createdAt: 10 });
  const mark = { 'approvals/productionApproved': false, 'approvals/productionUnreachable': true, earliestDepartureDate: '2026-08-13' };
  await assert.rejects(run('update', path, mark), { status: 403 });
  await assert.rejects(run('update', path, { ...mark, earliestDepartureDate: '2026-02-31' }, admin), { status: 400 });
  await run('update', path, mark, { ...writer, canMarkProductionUnreachable: true });
  await assert.rejects(run('update', path, production), { status: 409 });
  assert.equal((await db.get(path)).earliestDepartureDate, '2026-08-13');
});

test('spec patches cannot replace reviews, point outside R2 or update unrelated paths', async () => {
  const { db, run } = fixture();
  const row = { chassis: 'RV230', completed: true, completedAt: new Date().toISOString(), reviewStatus: 'pending' };
  for (const bad of ['planningTargets/authUsers', spec + '/RV230', root, path + '/../bad', path + '/deleted', root + '/__proto__'])
    await assert.rejects(run('update', bad, tech), { status: 400 });
  await assert.rejects(run('update', spec, { RV230: row }, { ...writer, pages: ['request'] }), { status: 403 });
  await assert.rejects(run('update', spec, { 'RV/230': { ...row, chassis: 'RV/230' } }), { status: 400 });
  await assert.rejects(run('update', spec, { RV230: { ...row, reviewStatus: 'approved' } }), { status: 400 });
  await run('update', spec, { RV230: row });
  const voucher = { chassis: 'RV230', isChangedConfig: true, replacementVoucherUploadedAt: row.completedAt,
    replacementVoucherUrl: 'https://files.example/schedule/RV230.png' };
  await assert.rejects(run('update', spec, { RV230: { ...voucher, replacementVoucherUrl: 'https://bad.example' } }), { status: 400 });
  await run('update', spec, { RV230: voucher });
  assert.deepEqual(await db.get(spec + '/RV230'), { ...row, ...voucher });
  await run('update', spec, { RV230: { chassis: 'RV230', reviewStatus: 'pending', completed: false, completedAt: '' } });
  assert.equal((await db.get(spec + '/RV230')).replacementVoucherUrl, voucher.replacementVoucherUrl);
});

test('root update only archives approved signed changes for one chassis, atomically', async () => {
  const { db, run } = fixture();
  const batch = { [path + '/deleted']: true, [path + '/deletedAt']: 10,
    [root + '/second/deleted']: true, [root + '/second/deletedAt']: 10 };
  const previous = { ...signed, status: '已批准' };
  await db.put(root, { [id]: previous, second: signed });
  await assert.rejects(run('update', '', { ...batch, 'schedule/X': {} }), { status: 400 });
  await assert.rejects(run('update', '', batch), { status: 409 });
  assert.deepEqual(await db.get(path), previous);
  await db.put(root + '/second', previous);
  await run('update', '', batch);
  assert.equal((await db.get(path)).deleted, true);
  assert.equal((await db.get(root + '/second')).deleted, true);
  assert.equal((await db.get(path)).description, previous.description);
});
