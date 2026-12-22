import { useCallback, useEffect, useRef, useState } from 'react';
import { Toaster } from 'sonner';
import { setSession, type PlanningSession, type DealerPage } from './pages/planningIntegration/auth';
import type { PlanningLang } from './pages/planningIntegration/i18n';
import ChineseProductionSpecPage from './pages/planningIntegration/ChineseProductionSpecPage';
import HistoryPage from './pages/planningIntegration/ChineseProductionSpecHistoryPage';
import MobileUpload from './pages/planningIntegration/ChineseSpecVoucherUploadMobilePage';
import RequisitionPage from './pages/planningIntegration/RequsitionPage';
import { useRequisitionRows } from './pages/planningIntegration/useRequisitionRows';
import { identify, invitation, pastedInvite, type Access } from './lib/device';
import { reconnectAfterVerification } from './lib/database';
import './planning.css';

function Tickets({ lang, mode }: { lang: PlanningLang; mode: 'request' | 'status' }) {
  const { rows, ready } = useRequisitionRows();
  if (!ready) return <p role="status">{lang === 'zh' ? '正在读取排产数据…' : 'Loading schedule…'}</p>;
  return <RequisitionPage lang={lang} rows={rows} pageMode={mode}/>;
}

type Unbound = Extract<Access, { fingerprint: string }>;

function PairBrowser({zh, device, verify, busy}: {
  zh: boolean; device: Unbound; verify: (token?: string) => void; busy: boolean;
}) {
  const [link, setLink] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [copied, setCopied] = useState(false);
  return <section className="dealer-pair">
    <h2>{zh ? '连接这台设备' : 'Connect this browser'}</h2>
    <p>{zh ? '请在自己的常用浏览器中打开专属链接。首次连接后，三个页面都能直接使用。' :
      'Open the private link in your usual browser. This connects all three pages.'}</p>
    {device.used && <p role="alert">{zh ? '此链接已使用、已过期或已撤销。可用下方设备编号确认。' :
      'This link was used, expired or revoked. You can use the browser ID below.'}</p>}
    <form onSubmit={event => {
      event.preventDefault();
      const token = pastedInvite(link);
      setInvalid(!token);
      if (token) { setLink(''); verify(token); }
    }}>
      <label htmlFor="planning-link">{zh ? '如果点击链接后仍停在这里，请复制完整链接并粘贴到下方。' :
        'If you still see this page, copy and paste the complete private link.'}</label>
      <div className="pair-actions">
        <input id="planning-link" type="text" autoComplete="off" spellCheck={false} autoCapitalize="off"
          value={link} onChange={event => {setLink(event.target.value); setInvalid(false);}}
          placeholder={zh ? '粘贴专属链接' : 'Paste private link'}/>
        <button disabled={!link.trim() || busy}>{zh ? '连接' : 'Connect'}</button>
      </div>
      {invalid && <p role="alert">{zh ? '链接不完整，请复制原始专属链接，或使用下方设备编号。' : 'Incomplete link. Copy the original link or use the browser ID.'}</p>}
    </form>
    <hr/>
    <h3>{zh ? '备用方式 · 设备编号' : 'Alternative · Browser ID'}</h3>
    <p>{zh ? '可以将此编号发回原来的对话确认设备。只发编号，请勿转发专属链接。' :
      'Send only this ID in the original chat to approve your browser. Do not forward private links.'}</p>
    <code>{device.fingerprint}</code>
    <div className="pair-actions">
      <button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(device.fingerprint); setCopied(true); }
        catch { setCopied(false); }
      }}>{copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制编号' : 'Copy ID')}</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => verify()}>
        {zh ? '重新检查权限' : 'Recheck access'}
      </button>
    </div>
  </section>;
}

export default function DealerPlanning({page, lang}: {page: DealerPage; lang: PlanningLang}) {
  const [account, setAccount] = useState<PlanningSession | null>(null);
  const [unbound, setUnbound] = useState<Unbound | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [route, setRoute] = useState(() => location.hash.split('?')[0]);
  const sequence = useRef(0);
  const verify = useCallback((token?: string) => {
    const attempt = ++sequence.current;
    setBusy(true);
    identify(token).then(result => {
      if (attempt !== sequence.current) return;
      const user = 'session' in result ? result.session : null;
      if (user) reconnectAfterVerification();
      setSession(user);
      setAccount(user);
      setUnbound('fingerprint' in result ? result : null);
      setError('');
    }, e => {
      if (attempt === sequence.current) setError(e.message || 'server');
    }).finally(() => { if (attempt === sequence.current) setBusy(false); });
  }, []);
  useEffect(() => {
    const navigate = () => {
      setRoute(location.hash.split('?')[0]);
      if (invitation()) verify();
    };
    const refresh = () => { if (!document.hidden) verify(); };
    window.addEventListener('hashchange', navigate);
    window.addEventListener('planning-recheck', refresh);
    const timer = window.setInterval(refresh, 12 * 3600 * 1000);
    document.addEventListener('visibilitychange', refresh);
    verify();
    return () => {
      sequence.current++;
      setSession(null);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('hashchange', navigate);
      window.removeEventListener('planning-recheck', refresh);
    };
  }, [verify]);
  const zh = lang === 'zh';
  if (error || (account && !account.pages.includes(page))) {
    const msg = !error ? (zh ? '此设备没有该页面的访问权限。' : 'This page is not assigned to this browser.')
      : error === 'storage' ? (zh ? '此浏览器无法保存设备信息，请使用常规浏览器窗口并允许网站存储。' : 'Please allow site storage in a regular browser window.')
      : error === 'cookies' ? (zh ? '请允许 Orderdesk 使用 Cookie，然后重试。' : 'Please enable cookies for Orderdesk, then retry.')
      : (zh ? '暂时无法连接计划系统。' : 'Planning is temporarily unavailable.');
    return <div role="alert" className="dealer-pair">{msg}
      <button disabled={busy} onClick={() => verify()}>{zh ? '重试' : 'Retry'}</button>
    </div>;
  }
  if (unbound) return <PairBrowser zh={zh} device={unbound} verify={verify} busy={busy}/>;
  if (!account) return <p role="status">{zh ? '正在加载…' : 'Loading…'}</p>;
  if (account.mobileOnly) return <section className="dealer-planning"><Toaster richColors/><MobileUpload mobileOnly/></section>;
  return <section className="dealer-planning">
    <Toaster richColors position="top-center"/>
    <div className="mb-3 flex items-center justify-between gap-4 text-sm text-slate-600">
      <span>{account.direct ? (zh ? '所有访客均可编辑' : 'All visitors can edit') : account.username}{!account.canWrite && (zh ? ' · 只读' : ' · Read only')}</span>
      {page === 'spec' && route.includes('/') && <a href="#chinese-production-spec">{zh ? '返回中文配置表' : 'Back to production specs'}</a>}
    </div>
    {page !== 'spec' ? <Tickets lang={lang} mode={page}/> :
      route.endsWith('/history') ? <HistoryPage lang={lang}/> :
      route.endsWith('/mobile-upload') ? <MobileUpload/> : <ChineseProductionSpecPage lang={lang}/>}
  </section>;
}
