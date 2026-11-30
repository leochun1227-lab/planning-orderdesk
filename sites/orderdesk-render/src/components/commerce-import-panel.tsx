// 数据连接 → SAP Commerce import: status of the daily import that replaces the CRM e-mail report, a preview
// (writes nothing) and a manual "import now". Data: /api/commerce-import.
import { useCallback, useEffect, useState } from 'react';
import { readApiResponse } from '../../lib/api-response.mjs';
import { DatabaseZap } from 'lucide-react';

type Summary = { newCount: number; changedCount: number; cancelledCount: number; reviewCount: number; rows: number };
type Status = { enabled: boolean; newSince: string; pending: boolean; last: { runId: string; sapRunAt: string; reportDate: string; importedAt: string; summary: Summary; stats?: any } | null;
  sap: { runId: string; lastRun: string; vehicles: number; ready: boolean } | null; error?: string };
type Preview = { runId: string; reportDate: string; summary: Summary; stats: any; duplicate?: boolean; changes: { chassis: string; dealer: string; type: string; changes: { field: string; before: any; after: any }[] }[]; skipped?: string };

const time = (v?: string) => v ? new Date(v).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';

export default function CommerceImportPanel({ zh, onImported }: { zh: boolean; onImported?: () => void }) {
  const [status, setStatus] = useState<Status | null>(null), [preview, setPreview] = useState<Preview | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [done, setDone] = useState('');
  const L = (a: string, b: string) => zh ? a : b;
  // A single failed read (e.g. a proxy 502) is retried quietly; only a third failure is shown.
  const load = useCallback(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { const r = await fetch('/api/commerce-import', { cache: 'no-store' }); const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error); setStatus(b); setError(''); return; }
      catch (e) { if (attempt === 2) setError(e instanceof Error ? e.message : String(e)); else await new Promise(done => setTimeout(done, 2000)); }
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function act(action: 'preview' | 'run') {
    if (action === 'run' && !window.confirm(L('立即把 SAP Commerce 的最新数据导入排产表？', 'Import the latest SAP Commerce data into the schedule now?'))) return;
    setBusy(true); setError(''); setDone('');
    try {
      const r = await fetch('/api/commerce-import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
      const b = await readApiResponse(r); if (!r.ok) throw new Error(b.error || 'Error');
      if (action === 'preview') setPreview(b);
      else { setPreview(null); setDone(b.skipped === 'already' ? L('这次同步已经导入过', 'This run was already imported') : b.skipped === 'older' ? L('SAP 同步日期早于已处理的报告，未导入', 'Commerce run is older than the last report; not imported') : L(`已导入：${b.summary.newCount} 新单 · ${b.summary.changedCount} 变更 · ${b.summary.cancelledCount} 取消`, `Imported: ${b.summary.newCount} new · ${b.summary.changedCount} changed · ${b.summary.cancelledCount} cancelled`)); await load(); onImported?.(); }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  const s = status;
  return <section className="connection-card">
    <div className="connection-icon"><DatabaseZap size={26}/></div>
    <h2>{L('SAP Commerce 导入（替代 CRM 邮件）', 'SAP Commerce import (replaces the CRM e-mail)')}</h2>
    <span className={`pill ${s?.enabled ? 'success' : 'warning'}`}>{!s ? L('正在读取状态…', 'Reading status…') : s.enabled ? L('每日自动导入已开启', 'Daily import on') : L('自动导入未开启', 'Automatic import off')}</span>
    <dl>
      <div><dt>{L('SAP 最近同步', 'Latest SAP sync')}</dt><dd>{s?.sap ? `${time(s.sap.lastRun)} · ${s.sap.vehicles} ${L('台', 'vehicles')}` : '—'}{s?.sap && !s.sap.ready && <strong style={{ color: '#c92a2a' }}> · {L('commerce_sync 还是旧版（缺出图日期字段）', 'commerce_sync is the old version')}</strong>}</dd></div>
      <div><dt>{L('上次导入', 'Last import')}</dt><dd>{s?.last ? `${time(s.last.importedAt)} · ${s.last.summary.newCount} ${L('新单', 'new')} · ${s.last.summary.changedCount} ${L('变更', 'changed')} · ${s.last.summary.cancelledCount} ${L('取消', 'cancelled')}` : L('还没有', 'None yet')}{s?.pending && <strong> · {L('有新的同步待导入', 'a new sync is waiting')}</strong>}</dd></div>
      <div><dt>{L('新单起始日', 'New orders since')}</dt><dd>{s?.newSince || '—'}</dd></div>
    </dl>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
      <button className="ra-btn" disabled={busy} onClick={() => void act('preview')}>{L('预览（不写入）', 'Preview (no changes)')}</button>
      <button className="ra-btn primary" disabled={busy || (s?.sap ? !s.sap.ready : true)} onClick={() => void act('run')}>{L('立即导入', 'Import now')}</button>
    </div>
    {error && <p role="alert" style={{ color: '#c92a2a', fontSize: 13 }}>{error}</p>}
    {done && <p role="status" style={{ color: '#2b8a3e', fontSize: 13 }}>{done}</p>}
    {preview && <div style={{ marginTop: 10 }}>
      {/* A run that is already imported has nothing left to apply: say so instead of repeating its old totals. */}
      {preview.duplicate
        ? <p style={{ fontSize: 13 }}><strong>{L('预览', 'Preview')} {preview.runId}</strong> · {L('这次同步已经导入过，没有待导入的变化。', 'This sync is already imported; nothing new to apply.')}</p>
        : <p style={{ fontSize: 13 }}><strong>{L('预览', 'Preview')} {preview.runId}</strong> · {preview.summary.rows} {L('条记录', 'records')} · {preview.summary.newCount} {L('新单', 'new')} · {preview.summary.changedCount} {L('变更', 'changed')} · {preview.summary.cancelledCount} {L('取消', 'cancelled')}
        {preview.stats?.heldCancellations?.length > 0 && <> · {L('转配中暂不取消', 'held (reallocation open)')}: {preview.stats.heldCancellations.join(', ')}</>}</p>}
      {preview.changes.length > 0 && <div className="ra-scroll" style={{ height: 'auto', minHeight: 0, maxHeight: 260, border: '1px solid #e3e7ee', borderRadius: 8 }}><table><thead><tr><th>{L('车架号', 'Chassis')}</th><th>Dealer</th><th>{L('类型', 'Type')}</th><th>{L('变化', 'Changes')}</th></tr></thead>
        <tbody>{preview.changes.map((c, i) => <tr key={i}><td><strong>{c.chassis}</strong></td><td>{c.dealer}</td><td>{c.type}</td><td>{(c.changes || []).map(x => `${x.field}: ${x.before ?? '—'} → ${x.after ?? '—'}`).join('； ')}</td></tr>)}</tbody></table></div>}
    </div>}
  </section>;
}
