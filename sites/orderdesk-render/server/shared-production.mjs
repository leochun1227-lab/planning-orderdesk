import { readProductionScenario } from './production-scenario.mjs';
import { createProjection, lines, sum } from '../lib/production-expected.mjs';
import { adopt, validEdits } from '../lib/production-adopted.mjs';

const empty = () => ({ version:0, savedAt:null, draft:null, targets:null });
const units = n => Number.isSafeInteger(n) && n >= 0 && n <= 5000;
const keyOf = n => 'v' + String(n).padStart(16,'0');
const error = (status,message) => Object.assign(new Error(message),{ status });
const unavailable = () => error(503,'共享计划暂时不可用 / Shared plan unavailable');
const invalid = () => error(400,'计划数据无效，每月最多 5000 台 / Invalid plan or monthly total above 5000');
const conflict = () => error(409,'计划已更新，请刷新后重试 / Plan changed, refresh and retry');

function cleanDraft(input,count) {
  const { cn, ready, basis, mode, edits } = input ?? {};
  if (!Array.isArray(cn) || cn.length !== count || !Array.from(cn).every(units) ||
      typeof ready !== 'boolean' || !['expected','upper'].includes(basis) ||
      !['balanced','original','target'].includes(mode) ||
      !Array.isArray(edits) || edits.length !== count || !validEdits(Array.from(edits),count) ||
      edits.some(row => sum(Object.values(row)) > 5000)) throw invalid();
  return { cn:[...cn], ready, basis, mode, edits:edits.map(row => ({ ...row })) };
}

// Only the server computes adopted volumes. Keep the saved targets alongside the
// inputs so subsequent changes to the scenario cannot silently rewrite history.
function compute(snapshot,draft) {
  const { project, schedule } = createProjection(snapshot);
  const selected = schedule(project(draft.cn,draft.ready),draft.mode);
  const result = adopt(snapshot,selected,draft.edits);
  return snapshot.months.map((month,i) => {
    const { Towable, SRM, SRV } = result.au;
    const au = result.output[i];
    if (!units(au)) throw invalid();
    return { month, cn:draft.cn[i], au, Towable:Towable[i], SRM:SRM[i], SRV:SRV[i] };
  });
}

export function suggestedTargets(snapshot) {
  return compute(snapshot,{cn:snapshot.expected.cn,ready:true,mode:'balanced',edits:snapshot.months.map(()=>({}))});
}

function decode(key,text,months) {
  const record = JSON.parse(text);
  const { version,savedAt } = record;
  if (!Number.isSafeInteger(version) || version < 1 || key !== keyOf(version) ||
      new Date(savedAt).toISOString() !== savedAt ||
      !Array.isArray(record.targets) || record.targets.length !== months.length) throw unavailable();
  const draft = cleanDraft(record.draft,months.length);
  const targets = months.map((month,i) => {
    const row = record.targets[i];
    const { cn,au,Towable,SRM,SRV } = row;
    if (row.month !== month || cn !== draft.cn[i] || ![au,Towable,SRM,SRV].every(units) ||
        au !== Towable+SRM+SRV) throw unavailable();
    return { month,cn,au,Towable,SRM,SRV };
  });
  return { version,savedAt,draft,targets };
}

export function createSharedProduction({ firebase,store,env }) {
  // Keep this outside orders, meta and blobs. Order imports and automatic
  // schedule reconciliation must neither trigger nor replace these snapshots.
  function config() {
    const raw = env?.ORDERDESK_PRODUCTION_SCENARIO;
    if (!raw || !firebase?.get || !firebase?.claim) return null;
    try {
      const root = store?.info?.()?.root;
      if (!root) return null;
      const snapshot = readProductionScenario(raw);
      const { months,plan } = snapshot;
      if (months.some((_,i) => !units(sum(lines.map(k => plan.au[k][i]))))) throw unavailable();
      // A sibling avoids downloading all prior versions on every order-store cold start.
      return { snapshot,path:root+'-shared-production/'+months[0]+'_'+months.at(-1)+'/versions' };
    } catch { throw unavailable(); }
  }

  async function latest({ path,snapshot }) {
    try {
      const records = await firebase.get(path,{ orderBy:'"$key"',limitToLast:'1' });
      if (records == null) return empty();
      if (typeof records !== 'object' || Array.isArray(records)) throw unavailable();
      // The memory adapter returns all children. Padded keys sort identically.
      const key = Object.keys(records).sort().at(-1);
      if (!key) return empty();
      return decode(key,records[key],snapshot.months);
    } catch { throw unavailable(); }
  }

  async function read() {
    const context = config();
    return context ? latest(context) : empty();
  }

  async function save(input) {
    const context = config();
    if (!context) throw unavailable();
    const { snapshot,path } = context;
    const version = input?.version;
    if (!Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER) throw invalid();
    const draft = cleanDraft(input.draft,snapshot.months.length);
    if ((await latest(context)).version !== version) throw conflict();
    const targets = compute(snapshot,draft);
    const record = { version:version+1,savedAt:new Date().toISOString(),draft,targets };
    // A conditional create elects a single winner across processes. Storing
    // JSON as text preserves empty per-month edits, including trailing ones.
    let claimed;
    try { claimed = await firebase.claim(path+'/'+keyOf(record.version),JSON.stringify(record)); }
    catch { throw unavailable(); }
    if (!claimed) throw conflict();
    return record;
  }
  return { read,save };
}
