import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { Hono } from 'hono';
import { registerDealer } from '../server/dealer.mjs';

const origin = 'https://orderdesk.test';
function setup(role = 'operator') {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const env = {NODE_ENV: 'production', SESSION_SECRET:randomBytes(32).toString('hex'), PLANNING_DEVICE_HASHES: JSON.stringify({[hash]: {role, activateBefore:Date.now()+60000}})};
  const app = new Hono();
  let open = 0;
  const rows = {};
  registerDealer(app, env, c => c.req.header('origin') === origin, createMemoryFirebase(), {
    get: async () => ({}),
    listen(path, emit) { open++; emit(rows[path] || null); return () => { open--; }; },
    async transaction(path, transform) {
      const value = transform(rows[path]);
      if (value === undefined) return false;
      rows[path] = value;
      return true;
    },
  });
  const req = (path, cookie = '', body, source = origin) => app.request('/api/dealer/' + path, {
    method: body ? 'POST' : 'GET', headers: { cookie, origin: source, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const activate = async () => {
    const result = await req('activate', '', {token});
    assert.equal(result.status, 200);
    assert.equal((await req('activate', '', {token})).status, 403);
    const cookie = result.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Strict/i);
    return cookie.split(';')[0];
  };
  return {req, activate, env, rows, open: () => open};
}

test('device links grant scoped access without a username or password and can be revoked', async () => {
  const {req, activate, env} = setup();
  assert.equal((await req('activate', '', {token:'incorrect'})).status, 403);
  assert.equal((await req('session')).status, 403);
  assert.equal((await req('write','',{})).status, 403);
  assert.equal((await req('upload','',{})).status, 403);
  const cookie = await activate();
  assert.deepEqual((await (await req('session', cookie)).json()).pages, ['spec','request','status']);
  assert.equal((await req('write', cookie, {}, 'https://other.test')).status, 403);
  for (const path of ['events?paths=planningTargets/authUsers','read?path=schedule', 'events?paths=schedule,mes']) {
    assert.equal((await req(path, cookie)).status, 403);
  }
  env.PLANNING_DEVICE_HASHES = '{}';
  assert.equal((await req('session', cookie)).status, 403);
});

test('SSE releases the database listener when a page closes', async () => {
  const {req, activate, open} = setup();
  const response = await req('events?paths=schedule', await activate());
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /ready/);
  assert.match(decoder.decode((await reader.read()).value), /"path":"schedule"/);
  assert.equal(open(), 1);
  await reader.cancel();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(open(), 0);
});

test('an operator can create and approve a test ticket but cannot delete it', async () => {
  const {req, activate, rows} = setup();
  const cookie = await activate();
  const path = 'mes/requisitionTickets/-0123456789abcdefghi';
  const value = {type:'order-cancel', chassis:'DEMO', approvals:{productionApproved:false}, createdAt:Date.now()};
  const action = {op:'set',path,value};
  assert.equal((await req('write',cookie,action)).status, 200);
  assert.equal((await req('write',cookie,action)).status, 409);
  const approval = {'approvals/productionApproved':true, 'approvals/productionUnreachable':false, earliestDepartureDate:''};
  assert.equal((await req('write',cookie,{op:'update',path,value:approval})).status, 200);
  assert.equal(rows[path].approvals.productionApproved, true);
  assert.equal((await req('write',cookie,{op:'remove',path})).status, 403);
});

test('a mobile link can only load the upload queue and submit a voucher', async () => {
  const {req, activate} = setup('mobile');
  const cookie = await activate();
  assert.equal((await req('events?paths=schedule', cookie)).status, 403);
  assert.equal((await req('write', cookie, {op:'remove', path:'mes/requisitionTickets/sample'})).status, 403);
  assert.equal((await req('read?path=planningintegration/requisitionEmailSettings', cookie)).status, 403);
  assert.equal((await req('upload?chassis=TEST',cookie,{})).status, 503);
});
