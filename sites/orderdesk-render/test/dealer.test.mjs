import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { Hono } from 'hono';
import { registerDealer } from '../server/dealer.mjs';

const origin = 'https://orderdesk.test';
function setup(role = 'operator', persistent = false, firebase = createMemoryFirebase()) {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const env = {NODE_ENV: 'production', SESSION_SECRET:randomBytes(32).toString('hex'), PLANNING_DEVICE_HASHES: JSON.stringify({[hash]: {role, persistent, activateBefore:Date.now()+60000}})};
  const app = new Hono();
  let open = 0;
  const rows = {};
  registerDealer(app, env, c => c.req.header('origin') === origin, firebase, {
    get: async () => ({}),
    listen(path, emit) { open++; emit(rows[path] || null); return () => { open--; }; },
    async transaction(path, transform) {
      const value = transform(rows[path]);
      if (value === undefined) return false;
      rows[path] = value;
      return true;
    },
  });
  const req = (path, cookie = '', body, source = origin, site = source === origin ? 'same-origin' : 'cross-site') => app.request('/api/dealer/' + path, {
    method: body ? 'POST' : 'GET', headers: { ...(cookie && {cookie}), origin: source, 'Content-Type': 'application/json',
      'sec-fetch-site': site },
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
  return {req, activate, env, rows, hash, token, open: () => open};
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

test('full planning access covers all three views, approvals and deletions, scoped to planning data', async () => {
  const {req, activate, rows} = setup('manager');
  const cookie = await activate();
  const session = await (await req('session', cookie)).json();
  assert.equal(session.type, 'admin');
  assert.equal(session.canWrite, true);
  assert.equal(session.canMarkProductionUnreachable, true);
  assert.deepEqual(session.pages, ['spec', 'request', 'status']);
  const path = 'mes/requisitionTickets/-0123456789abcdefghi';
  const ticket = {type:'order-cancel', chassis:'DEMO', approvals:{productionApproved:false}, createdAt:Date.now()};
  const approval = {'approvals/productionApproved':true, 'approvals/productionUnreachable':false, earliestDepartureDate:''};
  assert.equal((await req('write', cookie, {op:'set', path, value:ticket})).status, 200);
  assert.equal((await req('write', cookie, {op:'update', path, value:approval})).status, 200);
  assert.equal(rows[path].approvals.productionApproved, true);
  assert.equal((await req('write', cookie, {op:'remove', path})).status, 200);
  assert.equal(rows[path], null);
  assert.equal((await req('events?paths=planningTargets/authUsers', cookie)).status, 403);
  assert.equal((await req('write', cookie, {op:'remove', path:'schedule'})).status, 400);
});

test('public-manager grants all three planning views and ticket actions without a cookie or device', async () => {
  const { req, env, rows } = setup();
  env.PLANNING_ACCESS_MODE = 'public-manager';
  delete env.PLANNING_DEVICE_HASHES;
  for (const url of ['session', 'session?optional=1']) {
    const response = await req(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    const session = await response.json();
    assert.equal(session.direct, true);
    assert.equal(session.type, 'admin');
    assert.equal(session.canWrite, true);
    assert.equal(session.mobileOnly, false);
    assert.deepEqual(session.pages, ['spec', 'request', 'status']);
  }
  const path = 'mes/requisitionTickets/-0123456789abcdefghi';
  const value = {type:'order-cancel', chassis:'DEMO', approvals:{productionApproved:false}, createdAt:Date.now()};
  const approval = {'approvals/productionApproved':true, 'approvals/productionUnreachable':false, earliestDepartureDate:''};
  assert.equal((await req('write', '', {op:'set', path, value})).status, 200);
  assert.deepEqual(rows[path], value);
  assert.equal((await req('write', '', {op:'update', path, value:approval})).status, 200);
  assert.equal(rows[path].approvals.productionApproved, true);
  assert.equal((await req('write', '', {op:'remove', path})).status, 200);
  assert.equal(rows[path], null);
});

test('public-manager still enforces the write origin and planning path allowlists', async () => {
  const { req, env, rows } = setup();
  env.PLANNING_ACCESS_MODE = 'public-manager';
  const path = 'mes/requisitionTickets/-0123456789abcdefghi';
  const action = {op:'set', path, value:{type:'order-cancel', chassis:'DEMO', approvals:{productionApproved:false}, createdAt:Date.now()}};
  assert.equal((await req('write', '', action, 'https://other.test', 'same-site')).status, 403);
  assert.equal((await req('write', '', action, origin, 'cross-site')).status, 403);
  assert.equal((await req('write', '', {op:'remove', path:'schedule'})).status, 400);
  assert.equal((await req('events?paths=planningTargets/authUsers')).status, 403);
  assert.equal((await req('read?path=schedule')).status, 403);
  assert.deepEqual(rows, {});
});

test('missing or invalid planning access modes never grant anonymous manager access', async () => {
  const { req, env, activate } = setup('operator');
  for (const mode of [undefined, '', 'public', 'manager', 'public-manager-extra']) {
    env.PLANNING_ACCESS_MODE = mode;
    assert.equal((await req('session')).status, 403);
    assert.equal((await req('session?optional=1')).status, 204);
    assert.equal((await req('write', '', {op:'remove', path:'mes/requisitionTickets/demo'})).status, 403);
  }
  const cookie = await activate();
  assert.equal((await (await req('session', cookie)).json()).type, 'user');
  assert.equal((await req('write', cookie, {op:'remove', path:'mes/requisitionTickets/demo'})).status, 403);
});

test('owner access resumes beyond 30 days only with the original device key', async t => {
  const {req, env, token, hash} = setup('manager', true);
  const generate = () => crypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, false, ['sign','verify']);
  const owner = await generate(), other = await generate();
  const bind = async pair => req('activate', '', {
    token, publicKey: Buffer.from(await crypto.subtle.exportKey('spki',pair.publicKey)).toString('base64'),
  });
  assert.equal((await req('activate', '', {token})).status, 403);
  const first = await bind(owner);
  assert.equal(first.status, 200);
  assert.equal((await bind(other)).status, 403);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 400 * 86400000);
  assert.equal((await req('session', first.headers.get('set-cookie').split(';')[0])).status, 403);
  const challenge = async () => (await (await req('challenge', '', {hash})).json()).challenge;
  const sign = async (pair, nonce) => ({
    challenge: nonce, signature: Buffer.from(await crypto.subtle.sign(
      {name:'ECDSA',hash:'SHA-256'}, pair.privateKey, Buffer.from(nonce))).toString('base64'),
  });
  const substitute = Buffer.from(await crypto.subtle.exportKey('spki',other.publicKey)).toString('base64');
  assert.equal((await req('resume','',{...await sign(other, await challenge()), publicKey: substitute})).status, 403);
  const valid = await sign(owner, await challenge());
  const resumed = await req('resume','',valid);
  assert.equal(resumed.status, 200);
  const cookie = resumed.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await req('session', cookie)).json()).type, 'admin');
  assert.equal((await req('resume','',valid)).status, 403);
  env.PLANNING_DEVICE_HASHES = '{}';
  assert.equal((await req('session', cookie)).status, 403);
  assert.equal((await req('challenge', '', {hash})).status, 403);
});

test('optional probes return empty responses without opening access to protected endpoints', async () => {
  const { req, activate, hash, env } = setup();
  const unknown = randomBytes(32).toString('hex');
  for (const response of [
    await req('session?optional=1'),
    await req('challenge', '', {hash: unknown, optional: true}),
    await req('challenge', '', {hash, optional: true}),
  ]) {
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(response.headers.get('cache-control'), /no-store/);
  }
  assert.equal((await req('session')).status, 403);
  assert.equal((await req('session?optional=1', '', undefined, 'https://other.test')).status, 403);
  assert.equal((await req('events?paths=schedule&optional=1')).status, 403);
  assert.equal((await req('write?optional=1', '', {optional: true})).status, 403);
  assert.equal((await req('challenge', '', {hash: unknown})).status, 403);
  assert.equal((await req('challenge', '', {hash: 'bad', optional: true})).status, 403);
  assert.equal((await req('challenge', '', {hash: unknown, optional: true}, 'https://other.test')).status, 403);
  const cookie = await activate();
  assert.deepEqual(await (await req('session?optional=1', cookie)).json(), await (await req('session', cookie)).json());
  env.PLANNING_DEVICE_HASHES = '{}';
  assert.equal((await req('session?optional=1', cookie)).status, 204);
  assert.equal((await req('session', cookie)).status, 403);
});

test('approved browser key requires a fresh proof and never reads or claims an invitation', async t => {
  const firebase = { get: t.mock.fn(), claim: t.mock.fn() };
  const { req, env, hash: invitation, token } = setup('manager', true, firebase);
  const generate = () => crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign','verify']);
  const encode = async key => Buffer.from(await crypto.subtle.exportKey('spki', key.publicKey)).toString('base64');
  const owner = await generate(), other = await generate();
  const publicKey = await encode(owner);
  const hash = createHash('sha256').update(publicKey, 'utf8').digest('hex');
  const grant = {persistent: true, role: 'manager', browserKey: true};
  env.PLANNING_DEVICE_HASHES = JSON.stringify({[hash]: grant, [invitation]: {...grant, activateBefore: Date.now()+60000}});
  assert.equal((await req('activate', '', { token, publicKey })).status, 403);
  const prove = async (key, encoded = publicKey) => {
    const challengeResponse = await req('challenge', '', {hash, optional: true});
    assert.equal(challengeResponse.status, 200);
    const {challenge} = await challengeResponse.json();
    const sig = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key.privateKey, Buffer.from(challenge));
    return {challenge, publicKey: encoded, signature: Buffer.from(sig).toString('base64')};
  };
  assert.equal((await req('resume', '', await prove(other))).status, 403);
  assert.equal((await req('resume', '', await prove(other, await encode(other)))).status, 403);
  assert.equal((await req('resume', '', await prove(owner, publicKey + '\n'))).status, 403);
  assert.equal((await req('resume', '', await prove(owner, null))).status, 403);
  const valid = await prove(owner);
  const response = await req('resume', '', valid);
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await req('session?optional=1', cookie)).json()).type, 'admin');
  assert.equal((await req('resume', '', valid)).status, 403);
  const expired = await prove(owner);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61000);
  assert.equal((await req('resume', '', expired)).status, 403);
  const revoked = await prove(owner);
  env.PLANNING_DEVICE_HASHES = '{}';
  assert.equal((await req('resume', '', revoked)).status, 403);
  assert.equal((await req('session', cookie)).status, 403);
  assert.equal(firebase.get.mock.callCount(), 0);
  assert.equal(firebase.claim.mock.callCount(), 0);
});
