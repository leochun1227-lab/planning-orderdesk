// Only named planning resources are available through the Orderdesk session.
// A single stream carries the active page's subscriptions, including legacy path aliases.
import { toast } from 'sonner';

export const database = Symbol('Dealer');
export type DataSnapshot = { val(): any; exists(): boolean };
type Listener = (data: DataSnapshot) => void;
const snapshot = (value: unknown): DataSnapshot => ({ val: () => value, exists: () => value != null });
export function ref(_db: typeof database, path = '') {
  return { path, key: path.split('/').at(-1) || null };
}
type Reference = ReturnType<typeof ref>;

const listeners = new Map<string, Set<Listener>>();
let source: EventSource | undefined;
let queued = false;
let attemptedRecovery = false;
export function reconnectAfterVerification() {
  if (listeners.size && source?.readyState === EventSource.CLOSED) refresh();
}
function refresh() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    source?.close();
    if (!listeners.size) { attemptedRecovery = false; return; }
    const stream = new EventSource('/api/dealer/events?paths=' + encodeURIComponent([...listeners.keys()].join(',')));
    source = stream;
    stream.onmessage = event => {
      if (stream !== source) return;
      const { path, value } = JSON.parse(event.data);
      for (const listener of listeners.get(path) ?? []) listener(snapshot(value));
    };
    stream.onopen = () => {
      if (stream !== source) return;
      attemptedRecovery = false;
      toast.dismiss('planning-stream');
    };
    stream.onerror = () => {
      if (stream !== source || !listeners.size) return;
      // A terminal HTTP error stops the browser's built-in EventSource retries.
      // Verify the browser once before reconnecting. Never replay writes.
      if (stream.readyState === EventSource.CLOSED && !attemptedRecovery) {
        attemptedRecovery = true;
        window.dispatchEvent(new Event('planning-recheck'));
        return;
      }
      toast.error(stream.readyState === EventSource.CLOSED ? '连接受限，请刷新页面检查授权。' : '数据连接中断，正在重连…',
        { id: 'planning-stream', duration: Infinity });
    };
  });
}
export function onValue({path}: Reference, handler: Listener, _error?: (e: Error) => void) {
  if (!listeners.has(path)) listeners.set(path, new Set());
  listeners.get(path)!.add(handler);
  refresh();
  return () => off(ref(database, path), 'value', handler);
}
export function off({path}: Reference, _event: 'value', handler: Listener) {
  const set = listeners.get(path);
  if (!set) return;
  set.delete(handler);
  if (!set.size) {
    listeners.delete(path);
    refresh();
  }
}
export async function get({path}: Reference) {
  const response = await fetch('/api/dealer/read?path=' + encodeURIComponent(path), { cache: 'no-store' });
  if (!response.ok) throw new Error('无法读取通知配置');
  return snapshot((await response.json()).value);
}

// Use the same lexicographically ordered key format as RTDB push().
export function push(parent: Reference) {
  const alphabet = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
  let time = Date.now(), id = '';
  for (let i = 0; i < 8; i++) {
    id = alphabet[time % 64] + id;
    time = Math.floor(time / 64);
  }
  for (const n of crypto.getRandomValues(new Uint8Array(12))) id += alphabet[n % 64];
  return ref(database, parent.path + '/' + id);
}
async function write(op: string, {path}: Reference, value: unknown) {
  const response = await fetch('/api/dealer/write', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op, path, value }) });
  if (!response.ok) throw new Error((await response.json()).error || '保存失败');
}
export const set = (r: Reference, value: unknown) => write('set', r, value);
export const update = (r: Reference, value: unknown) => write('update', r, value);
export const remove = (r: Reference) => write('remove', r, null);
