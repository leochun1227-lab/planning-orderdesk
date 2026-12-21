import type { PlanningSession } from '../pages/planningIntegration/auth';

type Device = { hash: string; key: CryptoKey };
const base64 = (value: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(value)));

async function device(value?: Device): Promise<Device | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('orderdesk-planning', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('device', value ? 'readwrite' : 'readonly');
      const store = tx.objectStore('device');
      const request = value ? store.put(value, 'current') : store.get('current');
      tx.oncomplete = () => { db.close(); resolve(value ?? request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

async function post(path: string, data: object) {
  const response = await fetch('/api/dealer/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (response.status >= 500) throw new Error('server');
  return response;
}

async function resume(saved: Device) {
  const response = await post('challenge', { hash: saved.hash });
  if (!response.ok) return false;
  const { challenge } = await response.json();
  const proof = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, saved.key, new TextEncoder().encode(challenge));
  return (await post('resume', { challenge, signature: base64(proof) })).ok;
}

export async function identify(): Promise<PlanningSession> {
  const token = new URLSearchParams(location.hash.split('?')[1]).get('invite');
  if (token) history.replaceState(null, '', location.hash.split('?')[0]);
  const session = () => fetch('/api/dealer/session', {cache: 'no-store'});
  let current = await session();
  if (current.ok) return current.json();
  if (current.status !== 403) throw new Error('server');
  const saved = await device();
  if (saved && await resume(saved)) {
    current = await session();
  } else if (token) {
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))),
      n => n.toString(16).padStart(2, '0')).join('');
    const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign', 'verify']);
    const publicKey = base64(await crypto.subtle.exportKey('spki', pair.publicKey));
    // Persist the non-exportable key before consuming the single-use link.
    await device({hash, key: pair.privateKey});
    const exchange = await post('activate', {token, publicKey});
    if (!exchange.ok) {
      if (saved) await device(saved);
      throw new Error('invite');
    }
    current = await session();
  }
  if (!current.ok) throw new Error('device');
  return current.json();
}
