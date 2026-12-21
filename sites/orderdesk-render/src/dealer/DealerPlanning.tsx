import { useEffect, useState } from 'react';
import { Toaster } from 'sonner';
import { setSession, type PlanningSession, type DealerPage } from './pages/planningIntegration/auth';
import type { PlanningLang } from './pages/planningIntegration/i18n';
import ChineseProductionSpecPage from './pages/planningIntegration/ChineseProductionSpecPage';
import HistoryPage from './pages/planningIntegration/ChineseProductionSpecHistoryPage';
import MobileUpload from './pages/planningIntegration/ChineseSpecVoucherUploadMobilePage';
import RequisitionPage from './pages/planningIntegration/RequsitionPage';
import { useRequisitionRows } from './pages/planningIntegration/useRequisitionRows';
import './planning.css';

function Tickets({ lang, mode }: { lang: PlanningLang; mode: 'request' | 'status' }) {
  const { rows, ready } = useRequisitionRows();
  if (!ready) return <p role="status">{lang === 'zh' ? '正在读取排产数据…' : 'Loading schedule…'}</p>;
  return <RequisitionPage lang={lang} rows={rows} pageMode={mode}/>;
}

async function identify() {
  const token = new URLSearchParams(location.hash.split('?')[1]).get('invite');
  if (token) {
    history.replaceState(null, '', location.hash.split('?')[0]);
    const exchange = await fetch('/api/dealer/activate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    if (!exchange.ok) {
      if (exchange.status >= 500) throw new Error('server');
      const current = await fetch('/api/dealer/session', { cache: 'no-store' });
      if (current.ok) return await current.json() as PlanningSession;
      throw new Error('invite');
    }
  }
  const response = await fetch('/api/dealer/session', { cache: 'no-store' });
  if (!response.ok) throw new Error(response.status === 403 ? 'device' : 'server');
  return await response.json() as PlanningSession;
}

// StrictMode mounts effects twice. Exchange a private link only once.
let pending: Promise<PlanningSession> | null = null;
export default function DealerPlanning({page, lang}: {page: DealerPage; lang: PlanningLang}) {
  const [account, setAccount] = useState<PlanningSession | null>(null);
  const [error, setError] = useState('');
  const [route, setRoute] = useState(() => location.hash.split('?')[0]);
  useEffect(() => {
    let active = true;
    const navigate = () => setRoute(location.hash.split('?')[0]);
    window.addEventListener('hashchange', navigate);
    pending ??= identify().finally(() => { pending = null; });
    pending.then(user => {
      if (!active) return;
      setSession(user);
      setAccount(user);
    }, e => { if (active) setError(e.message || 'server'); });
    return () => { active = false; setSession(null); window.removeEventListener('hashchange', navigate); };
  }, []);
  const zh = lang === 'zh';
  if (error || (account && !account.pages.includes(page))) {
    const msg = account ? (zh ? '此设备没有该页面的访问权限。' : 'This page is not assigned to this device.')
      : error === 'device' ? (zh ? '请在此浏览器打开你的设备授权链接。授权后可直接访问，无需密码。' : 'Open your device link in this browser for passwordless access.')
      : error === 'invite' ? (zh ? '此链接已使用、已过期或已撤销。' : 'This device link is invalid, used or expired.')
      : (zh ? '暂时无法连接计划系统，请稍后刷新。' : 'Planning is unavailable. Please refresh later.');
    return <div role="alert" className="rounded-xl bg-white p-6">{msg}</div>;
  }
  if (!account) return <p role="status">{zh ? '正在确认访问权限…' : 'Checking access…'}</p>;
  if (account.mobileOnly) return <section className="dealer-planning"><Toaster richColors/><MobileUpload mobileOnly/></section>;
  return <section className="dealer-planning">
    <Toaster richColors position="top-center"/>
    <div className="mb-3 flex items-center justify-between gap-4 text-sm text-slate-600">
      <span>{account.username}{!account.canWrite && (zh ? ' · 只读' : ' · Read only')}</span>
      {page === 'spec' && route.includes('/') && <a href="#chinese-production-spec">{zh ? '返回中文配置表' : 'Back to production specs'}</a>}
    </div>
    {page !== 'spec' ? <Tickets lang={lang} mode={page}/> :
      route.endsWith('/history') ? <HistoryPage lang={lang}/> :
      route.endsWith('/mobile-upload') ? <MobileUpload/> : <ChineseProductionSpecPage lang={lang}/>}
  </section>;
}
