import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { registerDealerUpload } from '../server/dealer-upload.mjs';

const env = {
  R2_ACCESS_KEY_ID: 'fake-id', R2_SECRET_ACCESS_KEY: 'test-secret',
  R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com/scheduling/',
  R2_PUBLIC_BASE: 'https://example.invalid/',
};
const ticket = { chassis: 'ABC123456', type: 'after-signed-off-change', status: 'approved' };
const pdf = Buffer.from('%PDF-1.7\n...');
function setup(t, { config = env, tickets = [ticket], response = new Response() } = {}) {
  const app = new Hono();
  const get = t.mock.fn(async () => tickets);
  const put = t.mock.method(globalThis, 'fetch', async () => response);
  registerDealerUpload(app, config, { get });
  const upload = (chassis = ticket.chassis, body = pdf, headers = {}) =>
    app.request('/api/dealer/upload?' + new URLSearchParams({ chassis }), { method: 'POST', body, headers });
  return { upload, put, get };
}

test('desktop voucher preserves the legacy key, signs server-side, and returns only a public URL', async t => {
  const { get, upload, put } = setup(t);
  const response = await upload();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { url: 'https://example.invalid/schedule/ABC123456.png' });
  assert.deepEqual(get.mock.calls[0].arguments, ['mes/requisitionTickets']);
  const [request] = put.mock.calls[0].arguments;
  assert.equal(request.method, 'PUT');
  assert.equal(request.url, env.R2_ENDPOINT + 'schedule/ABC123456.png');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers.get('content-type'), 'application/pdf');
  assert.match(request.headers.get('authorization'), /AWS4-HMAC-SHA256 Credential=fake-id\/\d+\/auto\/s3\/aws4_request/);
  assert.deepEqual(Buffer.from(await request.arrayBuffer()), pdf);
});

test('mobile voucher accepts a photo and the two approvals on a VIN-based ticket', async t => {
  const { put, upload } = setup(t, { tickets: { id: { vinNumber: 'abc123456', type: '签字后更改',
    approvals: { techApproved: true, productionApproved: '已批准' } } } });
  const response = await upload('abc123456', Buffer.from([255, 216, 255, 224]));
  assert.equal(response.status, 200);
  assert.equal(put.mock.calls[0].arguments[0].headers.get('content-type'), 'image/jpeg');
});

test('reject unrelated, deleted or unapproved tickets and invalid objects before any R2 call', async t => {
  const { put, upload } = setup(t, { tickets: [
    { ...ticket, deleted: true }, { ...ticket, status: 'unread' },
    { ...ticket, type: 'order-cancel' }, { ...ticket, chassis: 'OTH000001' },
  ] });
  assert.equal((await upload()).status, 403);
  assert.equal((await upload('ABC/../test')).status, 400);
  assert.equal((await upload(ticket.chassis, '<html>', { 'content-type': 'image/png' })).status, 415);
  assert.equal((await upload(ticket.chassis, pdf, { 'content-length': '25000000' })).status, 413);
  assert.equal(put.mock.callCount(), 0);
});

test('R2 configuration is optional until a voucher is submitted', async t => {
  const { get, upload, put } = setup(t, { config: {} });
  assert.equal((await upload()).status, 503);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(put.mock.callCount(), 0);
});

test('a rejected upload never returns a voucher URL or forwards the provider response', async t => {
  const { upload } = setup(t, { response: new Response('sensitive provider details', { status: 403 }) });
  const response = await upload();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'R2 上传失败 (403)' });
});
