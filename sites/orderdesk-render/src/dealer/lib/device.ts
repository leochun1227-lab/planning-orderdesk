import type { PlanningSession } from '../pages/planningIntegration/auth';

type Device = { hash: string; key: CryptoKey; publicKey?: string };
type Slot = 'current' | 'browser' | 'pending';
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

function device(slot: Slot, value?: Device | null): Promise<Device | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('orderdesk-planning', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('device', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('device');
      const request = store.get(slot);
      let result: Device | undefined;
      request.onsuccess = () => {
        result = request.result;
        if (value === null) store.delete(slot);
        // A second tab must use the same key, including during first enrollment.
        else if (value && (slot !== 'browser' || !result)) {
          result = value;
          store.put(value, slot);
        }
      };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

async function browserIdentity() {
  try {
    const existing = await device('browser');
    if (existing) return existing;
    const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign', 'verify']);
    const publicKey = base64(await crypto.subtle.exportKey('spki', pair.publicKey));
    const stored = await device('browser', { hash: await digest(publicKey), key: pair.privateKey, publicKey });
    if (stored) return stored;
  } catch { /* No enrollment until a non-exportable key can be saved. */ }
  throw new Error('storage');
}

async function post(path: string, data: object) {
  const response = await fetch('/api/dealer/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (response.status >= 500 || response.status === 429) throw new Error('server');
  return response;
}

async function resume(saved: Device) {
  const response = await post('challenge', { hash: saved.hash, optional: true });
  if (response.status === 204 || !response.ok) return false;
  const { challenge } = await response.json();
  const proof = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, saved.key, new TextEncoder().encode(challenge));
  return (await post('resume', { challenge, signature: base64(proof), publicKey: saved.publicKey })).ok;
}

async function session(): Promise<PlanningSession | null> {
  const response = await fetch('/api/dealer/session?optional=1', { cache: 'no-store' });
  if (response.status === 204) return null;
  if (!response.ok) throw new Error('server');
  return response.json();
}

export function invitation(fragment = location.hash) {
  const token = new URLSearchParams(fragment.split('?')[1]).get('invite');
  return token && /^[\w-]{43}$/.test(token) ? token : '';
}

export function pastedInvite(link: string) {
  try {
    const url = new URL(link.trim());
    if (url.origin === location.origin) return invitation(url.hash) || (/^#[\w-]{43}$/.test(url.hash) ? url.hash.slice(1) : '');
  } catch { /* Only exchange links addressed to this Orderdesk origin. */ }
  return '';
}

export type Access = { session: PlanningSession } | { fingerprint: string; used: boolean };

async function check(token: string): Promise<Access> {
  const active = await session();
  if (active && (!token || active.type === 'admin')) return {session: active};
  const browser = await browserIdentity();
  const saved = await device('current');
  const pending = await device('pending');
  const verified = async (identity: Device) => {
    const user = await session();
    if (!user) throw new Error('cookies');
    await device('current', identity);
    await device('pending', null);
    return {session: user};
  };
  // Restore a previously bound browser even after its session cookie expired.
  // A pending key can prove ownership if the activation response was lost.
  const seen = new Set<string>();
  for (const candidate of [saved, pending, browser]) {
    if (!candidate || seen.has(candidate.hash)) continue;
    seen.add(candidate.hash);
    if (await resume(candidate)) return verified(candidate);
  }
  if (token) {
    const identity = {...browser, hash: await digest(token)};
    await device('pending', identity);
    const exchange = await post('activate', {token, publicKey: browser.publicKey});
    if (exchange.ok || await resume(identity)) return verified(identity);
    await device('pending', null);
  }
  return {fingerprint: browser.hash, used: !!token};
}

// Coalesce simultaneous mounts and tab-focus events. Serialize a new invitation
// behind an in-flight check so a late anonymous response can't hide a success.
let pending: { token: string; result: Promise<Access> } | undefined;
export function identify(token = invitation()): Promise<Access> {
  if (pending) {
    if (!token || pending.token === token) return pending.result;
    return pending.result.catch(() => null).then(() => identify(token));
  }
  const result = check(token).then(access => {
    if (token && invitation() === token) history.replaceState(null, '', location.hash.split('?')[0]);
    return access;
  }).finally(() => { pending = undefined; });
  pending = { token, result };
  return result;
}
