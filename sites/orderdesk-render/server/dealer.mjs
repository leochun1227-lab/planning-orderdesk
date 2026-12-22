import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';
import { PORTAL_DATABASE_URL } from '../lib/campervan-plan.mjs';
import { registerDealerUpload, matchesTicket } from './dealer-upload.mjs';
import { writeDealer } from './dealer-writes.mjs';

const cookie = 'planning_device';
const shared = ['schedule', 'campervanSchedule', 'dateTrack', 'datetrack', 'spec_plan', 'specPlan', 'specplan', 'mes/requisitionTickets'];
const spec = ['planningTargets/chinesespec', 'planningTargets/vinChassisMap'];
const settings = 'planningintegration/requisitionEmailSettings';

const devicePath = hash => 'orderdesk/planning-devices/' + hash;
const signingAlgorithm = { name: 'ECDSA', namedCurve: 'P-256' };

async function remember(c, env, hash, seconds) {
  const expires = Date.now() + seconds * 1000;
  await setSignedCookie(c, cookie, hash + ':' + expires, env.SESSION_SECRET, {
    httpOnly: true, path: '/api/dealer', sameSite: 'Strict',
    secure: env.NODE_ENV === 'production', maxAge: seconds,
  });
}

function deviceKey(encoded) {
  return webcrypto.subtle.importKey('spki', Buffer.from(encoded, 'base64'), signingAlgorithm, false, ['verify']);
}

// Every request checks the current grant so removing a digest revokes access
// even while a signed cookie or a proof challenge is outstanding.
function deviceGrant(env, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) return null;
  const grant = JSON.parse(env.PLANNING_DEVICE_HASHES || '{}')[hash];
  if (!grant || !['manager', 'operator', 'mobile'].includes(grant.role)) return null;
  if (grant.browserKey === true && grant.persistent !== true) return null;
  return grant;
}

function policy(grant, username) {
  const mobileOnly = grant.role === 'mobile';
  return {
    username, type: grant.role === 'manager' ? 'admin' : 'user',
    canWrite: true, canMarkProductionUnreachable: !mobileOnly, mobileOnly,
    pages: mobileOnly ? ['spec'] : ['spec', 'request', 'status'],
  };
}

function mobileSummary(path, value) {
  if (path === 'mes/requisitionTickets') {
    return Object.values(value || {}).flatMap(ticket => {
      const chassis = String(ticket?.chassis ?? ticket?.Chassis ?? ticket?.vinNumber ?? '').trim().toUpperCase();
      return chassis && matchesTicket(ticket, chassis)
        ? [{chassis, type: 'after-signed-off-change', status: 'approved'}] : [];
    });
  }
  return Object.fromEntries(Object.entries(value || {}).filter(([, row]) => row?.replacementVoucherUrl)
    .map(([key]) => [key, {replacementVoucherUrl: true}]));
}

function connect(env) {
  const raw = env.PORTAL_FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('Missing Portal configuration');
  const serviceAccount = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString());
  const app = getApps().find(a => a.name === 'dealer-planning') || initializeApp({
    credential: cert(serviceAccount), databaseURL: env.PORTAL_DATABASE_URL || PORTAL_DATABASE_URL,
  }, 'dealer-planning');
  const db = getDatabase(app);
  return {
    check: path => db.ref(path).limitToFirst(1).once('value'),
    get: async path => (await db.ref(path).once('value')).val(),
    patch: (path, value) => db.ref(path).update(value),
    async transaction(path, change) {
      const ref = db.ref(path);
      // Transactions can start with a cold cache. Pin the value for the transaction.
      const keep = () => {};
      ref.on('value', keep);
      try {
        await ref.once('value');
        return (await ref.transaction(change, undefined, false)).committed;
      } finally { ref.off('value', keep); }
    },
    listen(path, emit, fail) {
      const ref = db.ref(path);
      const handler = snap => emit(snap.val());
      ref.on('value', handler, fail);
      return () => ref.off('value', handler);
    },
  };
}

export function registerDealer(app, env, originOk, firebase, portal = null) {
  const challenges = new Map();
  const db = () => portal ??= connect(env);
  // Verify the service account against the real paths without consuming an
  // invitation, writing production data or logging customer records.
  if (env.NODE_ENV === 'production' && env.PLANNING_DEVICE_HASHES && !portal) {
    void Promise.all(['schedule', 'mes/requisitionTickets', 'planningTargets/chinesespec'].map(async path => {
      await db().check(path);
    })).then(() => console.info('Dealer planning: schedule, tickets and specs readable'),
      () => console.warn('Dealer planning: database check failed'));
  }
  const direct = () => env.PLANNING_ACCESS_MODE === 'public-manager';
  const denied = c => c.json({error: direct() ? '请求来源或操作范围无效' : '请先授权此设备'}, 403);
  const limit = bodyLimit({maxSize: 1024 * 1024, onError: c => c.json({error: '请求过大'}, 413)});
  app.use('/api/dealer/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    if (c.req.method !== 'GET' && !originOk(c)) return denied(c);
    if (c.req.header('sec-fetch-site') === 'cross-site') return denied(c);
    const enrollment = ['/api/dealer/activate', '/api/dealer/challenge', '/api/dealer/resume'].includes(c.req.path);
    // Explicit service-level sharing for the three planning pages only.
    // Keep the origin, resource and business validation used by device sessions.
    if (direct()) {
      if (enrollment) return c.json({error: '设备绑定已关闭'}, 404);
      c.set('planning', { ...policy({role: 'manager'}, 'Orderdesk'), direct: true });
    } else if (!enrollment) {
      if (!env.SESSION_SECRET) return denied(c);
      const signed = await getSignedCookie(c, env.SESSION_SECRET, cookie);
      const [hash, expiry] = (signed || '').split(':');
      const grant = deviceGrant(env, hash);
      if (!(Number(expiry) > Date.now()) || !grant) {
        if (c.req.method === 'GET' && c.req.path === '/api/dealer/session' && c.req.query('optional') === '1') {
          return c.body(null, 204);
        }
        return denied(c);
      }
      c.set('deviceExpiry', Number(expiry));
      if (c.req.path === '/api/dealer/session' && Number(expiry) - Date.now() < 4 * 86400000 &&
          grant.persistent === true) {
        await remember(c, env, hash, 7 * 86400);
      }
      c.set('planning', policy(grant, 'Orderdesk · ' + hash.slice(0, 8)));
    }
    await next();
  });
  app.post('/api/dealer/activate', limit, async c => {
    const {token, publicKey} = await c.req.json().catch(() => ({})) || {};
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token) || !env.SESSION_SECRET) return denied(c);
    const hash = createHash('sha256').update(token).digest('hex');
    const grant = deviceGrant(env, hash);
    if (!grant || grant.browserKey === true || !(grant.activateBefore > Date.now())) return denied(c);
    const persistent = grant.persistent === true;
    if (persistent) {
      if (typeof publicKey !== 'string' || publicKey.length > 256) return denied(c);
      try { await deviceKey(publicKey); } catch { return denied(c); }
    }
    const seconds = (persistent ? 7 : 30) * 86400;
    const record = persistent ? {publicKey, enrolledAt: Date.now()} : {expires: Date.now() + seconds * 1000};
    // A second browser cannot redeem the same invitation.
    try {
      if (!await firebase.claim(devicePath(hash), record)) return denied(c);
    } catch { return c.json({error: '暂时无法激活设备'}, 503); }
    await remember(c, env, hash, seconds);
    return c.json({ok: true});
  });

  // The device grant has no fixed expiry. Short sessions are recovered using
  // a fresh signed challenge, never by reusing the original invitation.
  app.post('/api/dealer/challenge', limit, async c => {
    const {hash, optional} = await c.req.json().catch(() => null) || {};
    if (!env.SESSION_SECRET || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return denied(c);
    const grant = deviceGrant(env, hash);
    if (grant?.persistent !== true) return optional === true ? c.body(null, 204) : denied(c);
    const challenge = randomBytes(32).toString('base64url');
    for (const [key, value] of challenges) if (value.until <= Date.now()) challenges.delete(key);
    if (challenges.size >= 256) return c.json({error: '请稍后重试'}, 429);
    challenges.set(challenge, {hash, browserKey: grant.browserKey === true, until: Date.now() + 60000});
    return c.json({challenge});
  });
  app.post('/api/dealer/resume', limit, async c => {
    const {challenge, signature, publicKey} = await c.req.json().catch(() => null) || {};
    const proof = challenges.get(challenge);
    challenges.delete(challenge);
    if (!env.SESSION_SECRET || !proof || proof.until <= Date.now() ||
        typeof signature !== 'string' || signature.length > 128) return denied(c);
    const grant = deviceGrant(env, proof.hash);
    if (grant?.persistent !== true || (grant.browserKey === true) !== proof.browserKey) return denied(c);
    let encoded;
    if (proof.browserKey) {
      // This digest is of the exact base64 SPKI text. A caller-supplied key
      // must never replace a key bound by a one-time invitation.
      if (typeof publicKey !== 'string' || publicKey.length > 256 ||
          createHash('sha256').update(publicKey, 'utf8').digest('hex') !== proof.hash) return denied(c);
      encoded = publicKey;
    } else {
      try { encoded = (await firebase.get(devicePath(proof.hash)))?.publicKey; }
      catch { return c.json({error: '暂时无法验证设备'}, 503); }
    }
    try {
      if (!encoded || !await webcrypto.subtle.verify(
        {name: 'ECDSA', hash: 'SHA-256'}, await deviceKey(encoded),
        Buffer.from(signature, 'base64'), Buffer.from(challenge))) return denied(c);
    } catch { return denied(c); }
    await remember(c, env, proof.hash, 7 * 86400);
    return c.json({ok: true});
  });
  app.get('/api/dealer/session', c => c.json(c.get('planning')));
  app.get('/api/dealer/read', async c => {
    if (!c.get('planning').pages.some(p => p !== 'spec') || c.req.query('path') !== settings) return denied(c);
    try { return c.json({value: await db().get(settings)}); }
    catch { return c.json({error: '无法读取通知设置'}, 502); }
  });
  app.get('/api/dealer/events', c => {
    const mobile = c.get('planning').mobileOnly;
    const allowed = new Set(mobile ? ['mes/requisitionTickets', 'planningTargets/chinesespec'] : [...shared, ...spec]);
    const paths = [...new Set((c.req.query('paths') || '').split(','))];
    if (paths.some(path => !allowed.has(path))) return denied(c);
    let source;
    try { source = db(); }
    catch { return c.json({error: '未配置计划数据源'}, 503); }
    return streamSSE(c, async stream => {
      const subscriptions = [];
      let finish;
      const closed = new Promise(resolve => { finish = resolve; });
      const keepAlive = setInterval(() => { void stream.write(': ping\n\n'); }, 20000);
      const deadline = c.get('deviceExpiry');
      const expiry = deadline ? setTimeout(finish, Math.min(2147483647, deadline - Date.now())) : undefined;
      stream.onAbort(finish);
      try {
        await stream.write(': ready\n\n');
        for (const path of paths) {
          subscriptions.push(source.listen(path, value => {
            void stream.writeSSE({ data: JSON.stringify({path, value: mobile ? mobileSummary(path, value) : value}) }).catch(finish);
          }, finish));
        }
        await closed;
      } finally {
        clearInterval(keepAlive);
        clearTimeout(expiry);
        subscriptions.forEach(stop => stop());
      }
    });
  });
  app.post('/api/dealer/write', limit, async c => {
    if (c.get('planning').mobileOnly) return denied(c);
    const action = await c.req.json().catch(() => null);
    try {
      await writeDealer(db(), c.get('planning'), action, env);
      return c.json({ok: true});
    } catch (e) {
      if ([400, 403, 409].includes(e.status)) return c.json({error: e.message}, e.status);
      return c.json({error: '无法保存计划数据，请核对连接与权限'}, 502);
    }
  });
  app.use('/api/dealer/upload', async (c, next) => {
    const session = c.get('planning');
    if (!session.canWrite || !session.pages.includes('spec')) return denied(c);
    await next();
  });
  registerDealerUpload(app, env, {get: path => db().get(path), patch: (path, data) => db().patch(path, data)});
}
