// The Portal's scheduling code works in local time; run the server on Sydney time.
process.env.TZ ||= 'Australia/Sydney';
import { serve } from '@hono/node-server';
import { createFirebase } from './firebase.mjs';
import { createStore } from './store.mjs';
import { createAuth } from './auth.mjs';
import { createApp } from './app.mjs';

const env = process.env;
const firebase = createFirebase(env);
const store = createStore(firebase, { root: env.FIREBASE_ROOT || 'orderdesk/v2' });
const auth = createAuth(env);
const app = createApp({ store, auth, env, firebase });
const port = Number(env.PORT) || 3000;

// Render's proxy keeps connections to this process open and reuses them. Node closes an idle connection after 5 s by
// default; when the proxy reuses one at that moment the visitor gets a 502. Keep them open longer than the proxy does.
const server = serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, () => {
  console.log(`Orderdesk listening on :${port} · Firebase ${firebase.url} (${firebase.kind}) · root ${store.info().root}`);
  if (firebase.kind === 'unauthenticated') console.warn('WARNING: no FIREBASE_SERVICE_ACCOUNT / FIREBASE_DATABASE_SECRET set; database rules must allow public access, which is unsafe for production.');
  if (!auth.enabled) console.warn('WARNING: APP_PASSWORD not set; sign-in is disabled (local development only).');
});
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

// Warm the cache so the first visitor does not wait for the full download.
store.readState().then(({ state }) => console.log(state ? `Loaded ${Object.keys(state.orders || {}).length} orders` : 'Database is empty: import the initial orders first'), e => console.error('Initial Firebase read failed:', e.message));

// SAP Commerce import (replaces the CRM e-mail): commerceSalesList refreshes Firebase once a day (about 05:30 Sydney);
// every 10 minutes this checks its run id and applies a new run once. A check reads two tiny values (the commerce
// run id and Orderdesk's revision number, about 1 KB together) and copies nothing; "立即导入" imports at once.
if (app.commerceEnabled) {
  const tick = () => app.runCommerceImport({ trigger: 'scheduled' }).then(r => { if (!r.skipped) console.log(`SAP Commerce import ${r.runId}: ${r.summary.newCount} new, ${r.summary.changedCount} changed, ${r.summary.cancelledCount} cancelled`); }, e => console.error('SAP Commerce import failed:', e.message));
  setTimeout(tick, 60000).unref(); setInterval(tick, 10 * 60000).unref();
  console.log('SAP Commerce import scheduled (every 10 minutes, one import per commerce run)');
}

// Reallocation, every 10 minutes (the page does both too whenever it refreshes). Production only.
//   - apply the requests that SAP and the Portal schedule (API) both already show   (REALLOCATION_AUTO_APPLY=false switches it off)
//   - take the customer names typed on the Portal's Reallocation page                (PORTAL_CUSTOMER_SYNC=false switches it off)
//   - take the customer names independent dealers typed on their own Portal page     (DEALER_PORTAL_NAMES_SYNC=false switches it off)
//   - Regent 生产 from the live 产线 sources, at most every 30 minutes                  (PRODUCTION_STATUS_SYNC=false switches it off)
//   - 排产表 Orderlist overwritten in production-line order, 07:00 / 22:00 Sydney (ORDERLIST_AUTO_SYNC=false / ORDERLIST_AUTO_HOURS)
//   - then Dealer Portal /schedule written from Orderdesk, same slots (PORTAL_SCHEDULE_SYNC=on + PORTAL_FIREBASE_SERVICE_ACCOUNT)
if (env.NODE_ENV === 'production') {
  const tick = () => app.runReallocationAuto().catch(e => console.error('Reallocation auto-apply failed:', e.message))
    .then(() => app.runPortalCustomerSync()).catch(e => console.error('Portal customer sync failed:', e.message))
    .then(() => app.runDealerPortalNames()).catch(e => console.error('Dealer Portal customer names failed:', e.message))
    .then(() => app.runProductionStatusSync()).catch(e => console.error('Production status sync failed:', e.message))
    .then(() => app.runOrderlistSyncAuto()).catch(e => console.error('Orderlist auto overwrite failed:', e.message))
    .then(() => app.runPortalScheduleAuto()).catch(e => console.error('Portal /schedule write failed:', e.message));
  setTimeout(tick, 120000).unref(); setInterval(tick, 10 * 60000).unref();
}

// 产线顺序 → Orderlist: overwrite once after this version goes live (retries every 10 minutes, at most 12 times, until
// the production-line sources are loaded). Since 2026-12-03 later overwrites are automatic too (runOrderlistSyncAuto, below).
if (env.NODE_ENV === 'production' && env.ORDERLIST_SYNC_ON_START !== 'false') {
  let tries = 0, timer = null;
  const tick = () => app.runOrderlistSyncOnce().then(r => {
    console.log('Orderlist line-order overwrite:', JSON.stringify(r));
    if (!r.retry || ++tries >= 12) clearInterval(timer);
  }, e => { console.error('Orderlist line-order overwrite failed:', e.message); if (++tries >= 12) clearInterval(timer); });
  setTimeout(() => { tick(); timer = setInterval(tick, 10 * 60000); timer.unref?.(); }, 3 * 60000).unref();
}

// Microsoft Graph mode only (the Planning PC mode is driven by the PC's own 00:20 task).
// Replaces the Cloudflare Cron Trigger of the old deployment.
if (env.MAIL_SYNC_MODE === 'graph' && env.MAIL_SYNC_ENABLED === 'true') {
  const minutes = Math.max(5, Number(env.MAIL_SYNC_INTERVAL_MINUTES) || 15);
  setInterval(() => app.runMailSync(false, 'scheduled').catch(e => console.error('Scheduled mail sync failed:', e.message)), minutes * 60000).unref();
  console.log(`Graph mail sync scheduled every ${minutes} minutes`);
}
