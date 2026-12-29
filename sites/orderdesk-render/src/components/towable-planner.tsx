import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, RotateCcw, Save, SlidersHorizontal } from 'lucide-react';
import { readApiResponse } from '../../lib/api-response.mjs';
import './towable-planner.css';

type Props = {
  onDirty: (dirty: boolean) => void;
  zh: boolean;
  month: string;
  plan: TowablePlan;
  onSchedule: (data: any) => void;
};

const fmt = (n: number) => n.toLocaleString('en-AU');
type StockMode = 'units' | 'remaining';
type CustomerMode = 'percent' | 'units';
type Category = 'customer' | 'stock';
type QuotaProps = {
  id?: string;
  label: string;
  value: string | number | undefined;
  change: (value: string) => void;
  placeholder?: string;
  percent?: boolean;
  max?: number;
  min?: number;
};

function acceptable(value: string, percent: boolean, min: number, max: number) {
  return (percent ? /^\d+(\.\d+)?$/ : /^\d+$/).test(value) && +value >= min && +value <= max;
}

function Quota({id, label, value, change, placeholder, percent = false, min = 0, max = percent ? 100 : 5000}: QuotaProps) {
  const raw = String(value ?? '');
  const valid = (!raw && !!placeholder) || acceptable(raw, percent, min, max);
  return <input type="text" id={id} aria-label={label} inputMode={percent ? 'decimal' : 'numeric'}
    aria-invalid={!valid} placeholder={placeholder} value={raw} autoComplete="off"
    onChange={e => change(e.target.value.trim())} />;
}

type Rules = {
  cutoff: number;
  customer: {mode: CustomerMode; value: number};
  stock: Record<string, {mode: StockMode; value: number}>;
  dealers: Record<string, Partial<Record<Category, number>>>;
};
type Draft = {
  cutoff: string;
  customer: {mode: CustomerMode; value: string};
  stock: Record<string, {mode: StockMode; value: string}>;
  dealers: Record<string, Partial<Record<Category, string>>>;
};
type Issue = {
  code: 'customer' | 'stock' | 'dealer-customer' | 'dealer-stock' | 'capacity' | 'date';
  key: string;
  wanted: number;
  actual: number;
};

function asDraft(rules: Rules): Draft {
  return {
    cutoff: String(rules.cutoff ?? 20),
    customer: {mode: rules.customer?.mode ?? 'percent', value: String(rules.customer?.value ?? 100)},
    stock: Object.fromEntries(Object.entries(rules.stock ?? {}).map(([k,r]) => [k,{mode:r.mode,value:String(r.value)}])),
    dealers: Object.fromEntries(Object.entries(rules.dealers ?? {}).map(([k,r]) =>
      [k,{customer:String(r.customer ?? ''),stock:String(r.stock ?? '')}])),
  };
}

// Empty quotas leave the decision to the allocator. A typed zero must survive the round trip.
function asRules(draft: Draft, lastDay: number): Rules | null {
  const {customer, cutoff} = draft;
  if (!acceptable(cutoff,false,1,lastDay) ||
      !acceptable(customer.value,customer.mode === 'percent',0,customer.mode === 'percent' ? 100 : 5000)) return null;
  const stock: Rules['stock'] = {};
  for (const [key,r] of Object.entries(draft.stock)) {
    if (!r.value) continue;
    if (!acceptable(r.value,r.mode !== 'units',0,r.mode !== 'units' ? 100 : 5000)) return null;
    stock[key] = {mode:r.mode,value:Number(r.value)};
  }
  const dealers: Rules['dealers'] = {};
  for (const [key,r] of Object.entries(draft.dealers)) {
    for (const field of ['customer','stock'] as const) {
      const value = r[field];
      if (!value) continue;
      if (!acceptable(value,false,0,5000)) return null;
      (dealers[key] ??= {})[field] = Number(value);
    }
  }
  return {cutoff:Number(cutoff),customer:{mode:customer.mode,value:Number(customer.value)},stock,dealers};
}

export type TowablePlan = {
  version: number;
  savedAt: string | null;
  productionVersion: number;
  preview: boolean;
  rules: Rules;
  capacity: number;
  customerAvailable: number;
  customerGoal: number;
  customerSelected: number;
  remaining: number;
  groups: {key: string; available: number; goal: number | null; selected: number; fill: number}[];
  dealers: {id: string; name: string; customer: number; stock: number; customerAvailable: number; stockAvailable: number; other: boolean}[];
  explicit: number;
  open: number;
  fill: number;
  vacant: number;
  issues: Issue[];
};

function sum<K extends string>(rows: Record<K,number>[], key: K) {
  return rows.reduce((n,r) => n+r[key],0);
}

function issueName(issue: Issue, plan: TowablePlan, zh: boolean) {
  const dealer = plan.dealers.find(d => d.id === issue.key)?.name ?? issue.key;
  const customer = zh ? '客户车' : 'Customer';
  return ({
    customer, stock: issue.key, date: zh ? '可用下线日期' : 'Finish dates', capacity: zh ? '总名额' : 'Total slots',
    'dealer-customer': dealer+' · '+customer, 'dealer-stock': dealer+' · Stock',
  })[issue.code];
}

export default function TowablePlanner({zh, month, plan, onSchedule, onDirty}: Props) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  // Hold the original revisions across previews so a stale draft cannot overwrite a newer plan.
  const [edit, setEdit] = useState<{version: number; productionVersion: number; draft: Draft} | null>(null);
  const [status, setStatus] = useState<'idle'|'pending'|'ready'|'saving'|'reverting'|'conflict'|'error'>('idle');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const schedule = useRef(onSchedule);
  schedule.current = onSchedule;
  const [year, mm] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, mm, 0)).getUTCDate();
  const draft = edit?.draft ?? asDraft(plan.rules);
  const rules = asRules(draft, lastDay);
  const conflict = status === 'conflict' || !!edit && (edit.version !== plan.version || edit.productionVersion !== plan.productionVersion);
  const busy = status === 'saving' || status === 'reverting';
  const canPreview = !!edit && !!rules && !conflict;
  const shareDefaults = open && !edit && !!rules && !plan.savedAt && !plan.preview;
  const canSave = !busy && !conflict && (shareDefaults || (canPreview && status === 'ready' && plan.preview));
  const update = (change: Partial<Draft>) => {
    request.current?.abort();
    setEdit({version:edit?.version ?? plan.version, productionVersion:edit?.productionVersion ?? plan.productionVersion, draft:{...draft,...change}});
    setError('');
    setStatus('pending');
  };

  async function load(action: 'preview'|'save'|'revert') {
    if ((action === 'preview' && !canPreview) || (action === 'save' && !canSave)) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const {signal} = controller;
    setError('');
    setStatus(action === 'revert' ? 'reverting' : action === 'save' ? 'saving' : 'pending');
    try {
      const get = action === 'revert';
      const response = await fetch('/api/monthly-schedule'+(get ? '' : '/towable'), {
        cache:'no-store', signal, ...(get ? {} : {
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({month,version:edit?.version ?? plan.version,
            productionVersion:edit?.productionVersion ?? plan.productionVersion,rules,action}),
        }),
      });
      const data = await readApiResponse(response);
      if (signal.aborted) return;
      if (response.status === 409) return setStatus('conflict');
      if (!response.ok || !Array.isArray(data?.months)) throw new Error(data?.error || '');
      if (action !== 'preview') setEdit(null);
      setStatus(action === 'preview' ? 'ready' : 'idle');
      schedule.current(data);
    } catch (e) {
      if (signal.aborted) return;
      setStatus('error');
      setError(e instanceof Error && !(e instanceof TypeError) ? e.message : '');
    }
  }

  useEffect(() => {
    if (!canPreview || status !== 'pending') return;
    const timer = window.setTimeout(() => void load('preview'), 350);
    return () => window.clearTimeout(timer);
  }, [edit, canPreview, status, month]);
  useEffect(() => () => request.current?.abort(), []);
  const dirty = !!edit || busy;
  useEffect(() => { onDirty(dirty); },[onDirty,dirty]);

  const auto = t('自动','Auto');
  const units = t('台数','Units');
  const customer = t('客户车','Customer');
  const steps = [customer,'Stock',t('直营店','Dealers')];
  const saturation = plan.rules.customer.mode === 'percent' ? plan.rules.customer.value+'%' : t('目标 ','target ')+fmt(plan.customerGoal);
  const metrics = [
    [t('Towable 名额','Towable slots'),plan.capacity,''],
    [customer+' ('+saturation+')',plan.customerSelected,''],
    ['Stock',sum(plan.groups,'selected'),''],
    [t('已指定','Assigned before fill'),plan.explicit,''],
    [t('补位前空位','Open before fill'),plan.open,''],
    [t('自动补位','Auto-filled'),plan.fill,'twp-good'],
    [t('最终空位','Final vacancies'),plan.vacant,plan.vacant ? 'twp-warn' : 'twp-good'],
  ] as const;
  const valid = !edit || !!rules;
  const caption = conflict ? t('需要更新','Reload required') : !valid ? t('请检查输入','Check inputs') :
    status === 'saving' ? t('正在保存…','Saving…') :
    status === 'reverting' ? t('正在还原…','Reverting…') :
    status === 'pending' ? t('更新预览中…','Updating preview…') :
    status === 'error' ? t('更新失败','Update failed') :
    edit ? t('预览 · 未保存','Preview · unsaved') :
    plan.savedAt ? t('已共享','Shared') : t('默认规则','Default rules');

  return <section className="twp" aria-label={t('Towable 月排程','Towable monthly plan')}>
    <div className="twp-head">
      <button className="twp-open" type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
        <SlidersHorizontal size={15} aria-hidden/>{t('调整 Towable 排程','Plan Towables')}
        {open ? <ChevronUp size={15} aria-hidden/> : <ChevronDown size={15} aria-hidden/>}
      </button>
      <div className="twp-metrics">
        {metrics.map(([label,value,tone]) => <span key={label}>{label}<b className={tone}>{fmt(value)}</b></span>)}
      </div>
      <div className="twp-actions">
        <span role="status" className={edit || conflict || status === 'error' ? 'twp-warn' : 'twp-good'}>{caption}</span>
        {(open || edit || conflict) && <>
          <button disabled={busy || (!edit && !conflict)} onClick={() => void load('revert')} type="button">
            <RotateCcw size={13} aria-hidden/>{conflict ? t('加载最新','Reload latest') : t('还原','Revert')}
          </button>
          <button type="button" className="twp-primary" disabled={!canSave} onClick={() => void load('save')}>
            <Save size={13} aria-hidden/>{t('保存并共享','Save shared plan')}
          </button>
        </>}
      </div>
    </div>
    {conflict ? <div className="twp-alert" role="alert">{t('共享计划已更新。请加载最新版本后再调整。','The shared plan changed. Reload the latest plan before editing.')}</div>
      : !valid ? <div className="twp-alert" role="alert">{t(
        '请输入 0–5000 的整数台数、0–100 的百分比和本月有效日期。清单仍为上次预览。',
        'Use whole units from 0 to 5,000, percentages from 0 to 100 and a valid day this month. The last roster is still shown.')}</div>
      : status === 'error' && <div className="twp-alert" role="alert">{error || t('请求失败，请核对排程。','Request failed. Check the schedule.')}
        <button type="button" onClick={() => edit ? setStatus('pending') : void load('revert')}>
          {edit ? t('重试预览','Retry preview') : t('加载最新','Reload latest')}
        </button></div>}
    {plan.issues.length > 0 && <div className="twp-alert">
      {t('未排满（已排 / 目标）','Shortfalls (assigned / target)')}　{plan.issues.slice(0,open ? undefined : 2).map(i =>
        issueName(i,plan,zh)+' '+fmt(i.actual)+' / '+fmt(i.wanted)).join(' · ')}
      {!open && plan.issues.length > 2 && ' +'+(plan.issues.length-2)}
    </div>}
    <fieldset id={panelId} hidden={!open} className="twp-body" disabled={busy || conflict}>
      <div className="twp-tabs" role="group" aria-label={t('排程步骤','Planning steps')}>
        {steps.map((label,index) => <button type="button" key={index} aria-pressed={step === index} onClick={() => setStep(index)}>
          <span>{index+1}</span>{label}
        </button>)}
      </div>
      {step === 0 && <>
        <p className="twp-copy">{t(
          '先排客户车。已到澳洲或已到港的车辆均可选。其他车辆的 Dealer Portal 船运 ETA 必须早于截止日，缺少 ETA 或当天到港均不计入。',
          'Schedule customers first. Vehicles already in Australia or at port qualify. All others need a Dealer Portal shipment ETA strictly before the cutoff date.')}</p>
        <div className="twp-controls">
          <label>{t('ETA 截止日','ETA cutoff')}
            <Quota label={t('ETA 截止日（不含当天）','ETA cutoff day (exclusive)')} min={1} max={lastDay} value={draft.cutoff}
              change={cutoff => update({cutoff})}/>{t('日之前','(exclusive)')}
          </label>
          <div className="twp-choice"><label htmlFor={panelId+'-customer'}>{t('客户饱和度','Customer saturation')}</label>
            <Quota id={panelId+'-customer'} label={t('客户饱和度或台数','Customer saturation or units')} value={draft.customer.value}
              percent={draft.customer.mode === 'percent'} change={value => update({customer:{...draft.customer,value}})}/>
            <select aria-label={t('客户车计算方式','Customer allocation basis')} value={draft.customer.mode}
              onChange={e => {
                const mode = e.target.value as CustomerMode;
                const value = mode === 'units' ? plan.customerGoal :
                  plan.customerAvailable ? Math.min(100,Math.round(10000*plan.customerGoal/plan.customerAvailable)/100) : 100;
                update({customer:{mode,value:String(value)}});
              }}>
              <option value="percent">{t('% 可排客户车','% of eligible')}</option>
              <option value="units">{units}</option>
            </select>
          </div>
          <div className="twp-metrics">
            <span>{t('可排客户车','Eligible customers')}<b>{fmt(plan.customerAvailable)}</b></span>
            <span>{t('客户目标','Customer target')}<b>{fmt(plan.customerGoal)}</b></span>
            <span>{t('已排客户车','Assigned customers')}<b>{fmt(plan.customerSelected)}</b></span>
            <span>{t('余下名额','Slots left')}<b>{fmt(plan.remaining)}</b></span>
          </div>
        </div>
      </>}
      {step === 1 && <>
        <p className="twp-copy">{t(
          '按年款和系列分配 Stock。可填台数或按排完客户车后剩余的 '+fmt(plan.remaining)+' 个名额填写百分比。留空自动补位，填 0 停止分配。',
          'For each model year and range, enter units or a percentage of the '+fmt(plan.remaining)+' slots left after customers. Blank allows auto-fill. Zero blocks the group.')}</p>
        <div className="twp-scroll" role="region" tabIndex={0} aria-label={t('Stock 分配','Stock allocation')}>
          <table>
            <thead><tr>
              <th scope="col">{t('年款 + 系列','MY + Range')}</th><th scope="col">{t('可排','Eligible')}</th>
              <th scope="col">{t('分配设置','Allocation rule')}</th><th scope="col">{t('配额','Quota')}</th>
              <th scope="col">{t('已排（含补位）','Assigned incl. fill')}</th><th scope="col">{t('其中补位','Auto-filled')}</th>
            </tr></thead>
            <tbody>{plan.groups.map(g => {
              const rule = draft.stock[g.key] ?? {mode:'units',value:''};
              const changeStock = (mode: StockMode, value: string) => update({stock:{...draft.stock,[g.key]:{mode,value}}});
              return <tr key={g.key}>
                <th scope="row">{g.key}</th><td>{fmt(g.available)}</td>
                <td><Quota label={g.key+' '+t('Stock 分配值','stock rule')} placeholder={auto} percent={rule.mode !== 'units'}
                  value={rule.value} change={value => changeStock(rule.mode,value)}/>
                  <select aria-label={g.key+' '+t('分配方式','allocation basis')} value={rule.mode}
                    onChange={e => changeStock(e.target.value as StockMode,rule.value)}>
                    <option value="units">{units}</option>
                    <option value="remaining">{t('% 剩余名额','% of remaining')}</option>
                  </select>
                </td>
                <td>{g.goal == null ? auto : fmt(g.goal)}</td>
                <td className={g.goal != null && g.selected < g.goal ? 'twp-warn' : ''}><b>{fmt(g.selected)}</b></td>
                <td>{fmt(g.fill)}</td>
              </tr>;
            })}</tbody>
            <tfoot><tr><th scope="row">{t('合计','Total')}</th><td>{fmt(sum(plan.groups,'available'))}</td>
              <td></td><td>{plan.groups.some(g => g.goal != null) ? fmt(plan.groups.reduce((n,g) => n+(g.goal ?? 0),0)) : auto}</td>
              <td>{fmt(sum(plan.groups,'selected'))}</td><td>{fmt(sum(plan.groups,'fill'))}</td></tr></tfoot>
          </table>
          {plan.groups.length === 0 && <p className="twp-copy">{t('没有符合条件的 Stock 车辆。','No eligible stock vehicles.')}</p>}
        </div>
      </>}
      {step === 2 && <>
        <p className="twp-copy">{t(
          '按车辆原经销商排车。可分别调整五家直营店的客户车和 Stock 台数。留空自动分配，填 0 停排。其他经销商仅供查看。',
          'Vehicles stay with their original dealer. Set customer and stock units for each of the five owned dealerships. Blank uses automatic allocation. Zero blocks allocation. Other dealers are read-only.')}</p>
        <div className="twp-scroll" role="region" tabIndex={0} aria-label={t('门店分配','Dealer allocation')}>
          <table>
            <thead><tr>
              <th scope="col">{t('经销商','Dealer')}</th>
              <th scope="col">{t('预计客户车','Expected customers')}</th><th scope="col">{t('调整客户车','Set customers')}</th>
              <th scope="col">{t('预计 Stock','Expected stock')}</th><th scope="col">{t('调整 Stock','Set stock')}</th>
              <th scope="col">{t('预计合计','Expected total')}</th>
            </tr></thead>
            <tbody>{plan.dealers.map(d => {
              const name = d.other ? t('其他经销商','Other dealers') : d.name;
              const field = (type: Category) => d.other ? '—' :
                <Quota label={name+' '+(type === 'customer' ? customer : 'Stock')} placeholder={auto}
                  value={draft.dealers[d.id]?.[type]} change={value =>
                    update({dealers:{...draft.dealers,[d.id]:{...draft.dealers[d.id],[type]:value}}})}/>;
              return <tr key={d.id}>
                <th scope="row">{name}</th>
                <td>{fmt(d.customer)} <small>/ {fmt(d.customerAvailable)}</small></td><td>{field('customer')}</td>
                <td>{fmt(d.stock)} <small>/ {fmt(d.stockAvailable)}</small></td><td>{field('stock')}</td>
                <td><b>{fmt(d.customer+d.stock)}</b></td>
              </tr>;
            })}</tbody>
            <tfoot><tr><th scope="row">{t('合计','Total')}</th>
              <td>{fmt(sum(plan.dealers,'customer'))} / {fmt(sum(plan.dealers,'customerAvailable'))}</td><td></td>
              <td>{fmt(sum(plan.dealers,'stock'))} / {fmt(sum(plan.dealers,'stockAvailable'))}</td><td></td>
              <td>{fmt(sum(plan.dealers,'customer')+sum(plan.dealers,'stock'))}</td>
            </tr></tfoot>
          </table>
        </div>
      </>}
      <div className="twp-foot">
        <span>{step === 2 && t('台数为预计 / 可排。','Figures show expected / eligible. ')}
          {t('修改后下方清单自动预览，保存后才会共享。','The roster below previews changes. Save to share them.')}</span>
        {step < 2 ? <button type="button" onClick={() => setStep(step+1)}>{t('下一步','Next')} · {steps[step+1]} <ChevronRight size={14}/></button>
          : <button type="button" onClick={() => setOpen(false)}>{t('收起并查看清单','Collapse to view roster')}<ChevronUp size={14}/></button>}
      </div>
    </fieldset>
  </section>;
}
