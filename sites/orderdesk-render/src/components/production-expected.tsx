import { useState, useRef, useEffect, type ReactNode } from 'react';
import { FileSpreadsheet, RotateCcw, TriangleAlert, Check, ChevronDown, CalendarDays } from 'lucide-react';
import { createProjection, lines, quantity } from '../../lib/production-expected.mjs';
import { adopt, editMonth, parseAdopted, validEdits, type Edit } from '../../lib/production-adopted.mjs';
import { readExpectedFile } from '../../lib/production-expected-import.mjs';
import { useSharedPlan, type SharedDraft } from './production-shared';
import './production-expected.css';

type Series = number[];
type Snapshot = import('../../lib/production-supply.mjs').PlanningSnapshot;
type Projection = ReturnType<typeof createProjection>;
type Base = ReturnType<Projection['project']>;
type Plan = ReturnType<Projection['schedule']>;
type Applied = ReturnType<typeof adopt>;
type Mode = Parameters<Projection['schedule']>[1];
type Line = typeof lines[number];
type Props = { zh: boolean; daily: boolean; setDaily: (daily: boolean) => void };
// A separate request keeps the existing annual view usable even when either
// source is offline. The factory runs once per loaded configuration.
export function ProductionScenario(props:Props) {
  const [View,setView] = useState<ReturnType<typeof createView> | null>(null);
  const [status,setStatus] = useState<'loading'|'missing'|'error'>('loading');
  const [attempt,retry] = useState(0);
  useEffect(()=>{
    const controller = new AbortController();
    setStatus('loading');
    void (async()=>{
      try {
        const r = await fetch('/api/production-planning/scenario', {cache:'no-store', signal:controller.signal});
        if (!r.ok) throw new Error('Scenario unavailable');
        const data = await r.json();
        if (controller.signal.aborted) return;
        if (!data.available) return setStatus('missing');
        const scenario = createView(data.snapshot);
        setView(()=>scenario);
      } catch {
        if (!controller.signal.aborted) setStatus('error');
      }
    })();
    return ()=>controller.abort();
  },[attempt]);
  if (View) return <View {...props}/>;
  if (status==='missing') return null;
  if (status==='loading') return <p className="pp-note">{props.zh?'正在读取排产方案…':'Loading production scenario…'}</p>;
  return <div className="pp-tools pp-notice" role="alert">
    {props.zh?'排产试算暂时无法读取，仍可查看下方年度计划。':'Scenario unavailable. Annual records are still available below.'}
    <button type="button" className="pp-refresh" onClick={()=>retry(n=>n+1)}>{props.zh?'重试':'Retry'}</button>
  </div>;
}

function createView(snapshot:Snapshot) {
  const { source, totals, project, schedule } = createProjection(snapshot);
  const {months,days,expected,upper,plan} = source;
  const pending = snapshot.transport.upperChassis;
  const incoming = Object.values(snapshot.transport.fixed).flat().reduce((a,b)=>a+b,0);
  const need = lines.reduce((n,k)=>n+expected.demand[k][6],0);
  const towNeed = expected.demand.Towable[6];
  const sum = (a: Series) => a.reduce((x,y) => x+y,0);
  const num = (n: number) => n.toLocaleString('en-AU');
  const sign = (n: number) => n > 0 ? '+' : '';
  const decimal = (n: number) => (Math.sign(n)*Math.round(Math.abs(n)*10+1e-10)/10).toFixed(1);
  const pct = (n: number, base: number) => sign(n) + decimal(n*100/base) + '%';
  const labels = ['Jan','Feb','Mar','Apr','May','Jun','Jul'];
  const month = (i: number,zh: boolean) => zh ? (i+1)+'月' : labels[i];
  const storageKey = 'orderdesk.cn-dispatch.2027.v9';
  type Draft = {fields:string[]; ready:boolean; basis:SharedDraft['basis']};
  const initial = ():Draft => ({fields:expected.cn.map(String), ready:true, basis:'expected'});

  const blankEdits = ():Edit[] => months.map(()=>({}));
  const auStorage = storageKey+'.adopted';
  function loadEdits():Record<string,Edit[]> {
    try {
      const entries=JSON.parse(sessionStorage.getItem(auStorage) || '{}');
      return Object.fromEntries(Object.entries(entries).filter(([,v])=>validEdits(v,months.length))) as Record<string,Edit[]>;
    } catch { return {}; }
  }

  function AdoptedRow({zh,daily,line,values,suggestion,applied,edits,save,setInvalid}:{
    zh:boolean; daily:boolean; line:Line|'all'; values:Series; suggestion:Plan; applied:Applied;
    edits:Edit[]; save:(next:Edit[])=>void; setInvalid:(invalid:boolean)=>void;
  }) {
    const [typing,setTyping] = useState<{i:number; value:string}|null>(null);
    const label = daily ? (zh?'采用日均':'My daily rate') : (zh?'采用月产量':'My monthly units');
    const scope = line==='all' ? (zh?'全厂':'All lines') : line;
    const format = (n:number,d:number) => daily ? decimal(n/d) : String(n);
    const invalid = typing && typing.value!=='' &&
      parseAdopted(typing.value,daily?days[typing.i]:null)===null;
    useEffect(()=>{
      setInvalid(!!invalid);
      return ()=>setInvalid(false);
    },[invalid,setInvalid]);
    const update = (i:number, value:string) => {
      const text=value.normalize('NFKC').trim();
      setTyping({i,value:text});
      const units=parseAdopted(text,daily?days[i]:null);
      if (text!==''&&units===null) return;
      const next=edits.slice();
      next[i]=editMonth(next[i],line,units,i,suggestion,applied);
      save(next);
    };
    return <>
      <tr className="v9-main v9-edit v9-adopted"><th scope="row">{label}</th>
        {months.map((key,i)=>{
          const changed = line==='all' ? Object.keys(edits[i]).length>0 :
            edits[i][line]!=null || values[i]!==suggestion.au[line][i];
          const display = format(values[i],days[i]);
          const auto = line==='all'?suggestion.output[i]:suggestion.au[line][i];
          return <td key={key}>
            <input aria-label={scope+' '+label+' '+key} inputMode={daily?'decimal':'numeric'}
              value={typing?.i===i?typing.value:display} placeholder={format(auto,days[i])}
              aria-invalid={!!invalid&&typing?.i===i} className={changed?'v9-changed':''}
              title={(zh?'建议 ':'Suggested ')+format(auto,days[i])}
              onFocus={e=>e.target.select()} onChange={e=>update(i,e.target.value)}
              onBlur={()=>{ if (!invalid) setTyping(null); }}
              onKeyDown={e=>{
                if (e.key==='Enter') e.currentTarget.blur();
                if (e.key==='Escape') setTyping(null);
              }}/>
          </td>;
        })}
        <td>{daily?decimal(sum(values)/sum(days)):num(sum(values))}</td>
      </tr>
      {invalid&&<tr><td colSpan={9} className="v9-input-issue" role="alert">{zh?
        (daily?'请输入非负数，最多两位小数。':'月产量请填非负整数。')+'按 Esc 恢复上次有效值。':
        'Enter a non-negative '+(daily?'rate with up to two decimals.':'whole number.')+' Press Esc to restore the last valid value.'}</td></tr>}
    </>;
  }


  function Matrix({zh, title, children, daily=false}: {
    zh:boolean; title:string; children:ReactNode; daily?:boolean;
  }) {
    return <div className="v9-scroll" role="region" aria-label={title} tabIndex={0}>
      <table aria-label={title}>
        <thead><tr><th scope="col">{daily ? (zh?'台 / 工作日':'Units / workday') : (zh?'台数':'Units')}</th>
          {months.map((key,i)=><th key={key} scope="col">{month(i,zh)}</th>)}
          <th scope="col">{daily ? (zh?'全期日均':'Daily avg') : (zh?'1–7 月':'Jan–Jul')}</th>
        </tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>;
  }

  function Row({name,values,daily=false,signed=false,kind='',end=false,summary}: {
    name:ReactNode; values:Series; daily?:boolean; signed?:boolean; kind?:string; end?:boolean; summary?:ReactNode;
  }) {
    const total = end ? values[values.length-1] : sum(values);
    const display = (n:number,d:number) => (signed?sign(n):'')+(daily ? decimal(n/d) : num(n));
    return <tr className={kind}><th scope="row">{name}</th>
      {values.map((v,i)=><td key={i} className={signed && v<0?'v9-minus':''}>{display(v,days[i])}</td>)}
      <td className={signed && total<0?'v9-minus':''}>{summary?? display(total,sum(days))}</td>
    </tr>;
  }

  function Bars({data,daily,zh}:{data:Plan;daily:boolean;zh:boolean}) {
    const v = (n:number,i:number) => daily ? n/days[i] : n;
    const max = Math.max(1,...data.baseline.map(v),...data.output.map(v));
    return <tr className="v9-bars"><th scope="row">
      <span><i/>{zh?'原计划':'Plan'}</span><span><i/>{zh?'采用产量':'My plan'}</span>
    </th>{data.baseline.map((n:number,i:number)=>
      <td key={i}><div className="v9-pair">{[n,data.output[i]].map((q,j)=>
        <i key={j} title={month(i,zh)+'  '+(daily?decimal(v(q,i)):num(q))} style={{height:100*v(q,i)/max+'%'}}/>
      )}</div></td>)}
      <td><span>{pct(sum(data.difference),sum(data.baseline))}</span><small>{zh?'较原计划':'vs plan'}</small></td>
    </tr>;
  }

  function Output({zh,data,raw,suggestion,edits,save,mode,setMode,daily,setDaily,setInvalid}:Props & {
    data:Applied; raw:Base; suggestion:Plan; edits:Edit[]; save:(next:Edit[])=>void;
    mode:Mode; setMode:(m:Mode)=>void; setInvalid:(invalid:boolean)=>void;
  }) {
    const [line,setLine] = useState<Line | 'all'>('all');
    const all = line==='all';
    const base = all ? data.baseline : plan.au[line];
    const actual = all ? data.output : data.au[line];
    const before = all ? raw.output : raw.au[line];
    const match = schedule(project(),mode);
    const defaultOutput = all ? match.output : match.au[line];
    const advised = all ? suggestion.output : suggestion.au[line];
    const edited = edits.filter(row=>Object.keys(row).length>0).length;
    const adjusted = !!suggestion.shift;
    const modes = [
      ['original',zh?'调平前':'Before'],
      ['balanced',zh?'均衡试算':'Balanced'],
      ['target',zh?'提前供货目标':'Earlier supply'],
    ] as const;
    const shift = data.shift;
    const moved = shift?.mayMoved ?? 0;
    const extra = shift?.earlyNeeded ?? 0;
    const standard = data.preset!=='custom';
    const limits = source.leveling?.[data.isUpper?'upper':'expected'];
    // For manual edits, hold the second half of May at the source schedule.
    const aprilMargin = limits && standard && data.manual ? limits.spare
      - (sum(data.au.Towable.slice(0,4))-sum(raw.au.Towable.slice(0,4)))
      - Math.max(-limits.earlyMay,data.au.Towable[4]-raw.au.Towable[4]) : null;
    const protectedStock = !!suggestion.atRisk.Towable;
    const showControls = !!source.leveling && !protectedStock;
    const delta = actual.map((n:number,i:number)=>n-base[i]);
    const rateLabel = zh?'建议日均下线':'Suggested daily';
    const unitsLabel = zh?'建议月产量':'Suggested units';
    const metric = { ...data, baseline:base, output:actual, difference:delta };
    return <section className="v9-panel">
      <div className="v9-head"><h2><b>AU</b>{zh?'澳洲生产':'Australian production'}</h2>
        <div className="v9-options" role="group" aria-label={zh?'澳洲产线':'AU lines'}>
          {(['all',...lines] as const).map(k=><button key={k} type="button" aria-pressed={k===line} onClick={()=>setLine(k)}>
            {k==='all'?(zh?'全厂':'All lines'):k}</button>)}
        </div>
        <div className="v9-options v9-end" role="group" aria-label={zh?'澳洲产量单位':'AU units'}>
          {[false,true].map(d=><button key={String(d)} type="button" aria-pressed={daily===d} onClick={()=>setDaily(d)}>
            {d?(zh?'日均产量':'Daily average'):(zh?'月产量':'Monthly units')}</button>)}
        </div>
      </div>
      {showControls&&<div className="v9-level">
        <div className="v9-options" role="group" aria-label={zh?'澳洲排产方式':'AU scheduling'}>
          {modes.map(([m,label])=><button type="button" key={m} onClick={()=>setMode(m)} aria-pressed={m===mode}>{label}</button>)}
        </div>
        <small>{zh?'建议排产方式':'Suggestion method'}</small>
      </div>}
      <div className="v9-adopt-tools">
        <span>{edited ? (zh?'已手填 '+edited+' 个月，其余沿用建议。':'Manual months: '+edited+'. Other months follow suggestions.') :
          (zh?'全部沿用建议，可直接修改下方采用值。':'All months follow suggestions. Edit your plan below.')}</span>
        <button type="button" className="v9-btn v9-end" disabled={!edited} onClick={()=>save(blankEdits())}><RotateCcw size={14}/>{zh?'全部沿用建议':'Use all suggestions'}</button>
      </div>
      {protectedStock&&<p className="v9-alert">{zh?'供货不足以保留已锁定名额，暂不调平。':'Protected slots are at risk. Levelling is paused.'}</p>}
      {shift&&mode==='target'&&<p role="status" className="v9-alert">{zh?
        '条件目标，尚未确认供货。'+(extra>0?'按 4 月 26 日库存检查，需比调平前多备 '+num(extra)+' 台常规拖挂，才能保留原有余量。':'请核对可用底盘及到厂日。')+'下方库存仍按现有到厂量计算。':
        'Conditional target. '+(extra>0?'The 26 April check requires '+num(extra)+' additional ordinary Towables to keep the previous margin. ':'Confirm chassis and receipt dates. ')+'Stock below still uses unchanged receipts.'}</p>}
      <Matrix zh={zh} daily={daily} title={zh?'澳洲下线量':'AU completions'}>
        <Bars zh={zh} daily={daily} data={metric}/>
        <Row name={zh?'原计划':'Original plan'} values={base} daily={daily}/>
        {adjusted&&<Row name={zh?'调平前':'Before'} values={before} daily={daily} kind="v9-muted"/>}
        <Row name={daily?unitsLabel:rateLabel} values={advised} daily={!daily} kind="v9-suggestion v9-peer"/>
        <Row name={daily?rateLabel:unitsLabel} values={advised} daily={daily} kind="v9-suggestion v9-suggested"/>
        <AdoptedRow key={line+String(daily)+mode} zh={zh} daily={daily} line={line} values={actual}
          suggestion={suggestion} applied={data} edits={edits} save={save} setInvalid={setInvalid}/>
        <Row name={daily?(zh?'采用月产量':'My monthly units'):(zh?'采用日均':'My daily rate')} values={actual} daily={!daily} kind="v9-rate"/>
        {data.manual&&<Row name={zh?'较建议':'vs suggestion'} values={actual.map((n:number,i:number)=>n-advised[i])} signed daily={daily} kind="v9-delta"/>}
        {adjusted&&!data.manual&&<Row name={zh?'较调平前':'vs before'} values={actual.map((n:number,i:number)=>n-before[i])} signed daily={daily} kind="v9-delta"/>}
        <Row name={zh?'较原计划':'Change'} values={delta} daily={daily} signed/>
        {data.preset!=='expected'&&<Row name={zh?'较 Expected':'vs Expected'}
          values={actual.map((n:number,i:number)=>n-defaultOutput[i])} signed daily={daily} kind="v9-delta"/>}
        <tr className="v9-muted"><th scope="row">{zh?'工时变化¹':'Hours change¹'}</th>
          {delta.map((x:number,i:number)=><td key={i}>{pct(x,base[i])}</td>)}<td>{pct(sum(delta),sum(base))}</td></tr>
        <Row name={zh?'生产工作日':'Workdays'} values={days} kind="v9-muted" summary={num(sum(days))}/>
      </Matrix>
      <p className="v9-note">{zh?
        '清空恢复当月建议，填 0 表示不下线。'+(daily?'日均乘当月工作日后四舍五入到整车。':'切到“日均产量”可直接填日均。')+
        (all?'全厂输入替换该月分线调整，优先保留 SRM 和 SRV 建议量，差额计入拖挂。':'分线输入会同步更新全厂合计。'):
        'Clear to follow suggestions. Enter 0 for no output. '+(daily?'Daily rates are rounded to whole vehicles per month. ':'Switch to Daily average to edit rates. ')+
        (all?'A factory total replaces that month’s line edits, keeping suggested motorised batches where possible.':'Line edits update factory totals.')}</p>
      {data.manual&&mode==='target'&&<p className="v9-alert">{zh?'当前建议以提前供货为条件，手填后须重新核对到厂日期。':'The suggestion assumes earlier supply. Confirm receipt dates for the edited plan.'}</p>}
      {aprilMargin!==null&&<p className={aprilMargin<0?'v9-alert':'v9-note v9-shift'}>{zh?
        '按 5 月下半月排期不变估算，4 月 26 日扣除至 5 月 14 日的需求后，常规拖挂'+(aprilMargin<0?'缺 ':'剩 ')+num(Math.abs(aprilMargin))+' 台。':
        'Estimated regular Towable balance on 26 April after demand through 14 May, holding late May fixed: '+num(aprilMargin)+'.'}</p>}
      {shift&&<p className="v9-note v9-shift">{zh?
        (moved?'需从 5 月上半月前移 '+num(moved)+' 台可调整的普通库存拖挂。':'')+
        (mode==='balanced'&&standard?'4 月 26 日检查至 5 月 14 日，预计保留 '+num(shift.spare-extra)+' 台常规拖挂余量。':'')+
        '实际可调车辆、到厂时间和生产周期仍需逐车核实。':
        (moved?'Requires '+num(moved)+' eligible stock Towables from the first half of May. ':'')+
        (mode==='balanced'&&standard?'The 26 April check through 14 May retains an estimated '+num(shift.spare-extra)+' ordinary Towables. ':'')+
        'Confirm vehicle eligibility, receipt dates and lead times before scheduling.'}</p>}
      <p className="v9-note">{zh?'¹ 按单台工时不变估算。全期日均按 '+sum(days)+' 个生产工作日计算，三条产线共用工作日。':
        '¹ Assumes constant hours per vehicle. The average uses '+sum(days)+' workdays shared across all three lines.'}</p>
    </section>;
  }

  function Stock({zh,data}:{zh:boolean;data:Applied}) {
    const custom = data.preset==='custom'&&!data.manual;
    const estimate = !!data.shift || data.manual;
    const flags = data.warnings;
    const hits = (list:[number,string][])=>list.map(([i,k])=>month(i,zh)+' '+k).join('、');
    const goal = sum(Object.values(source.target));
    const shortage = data.stockTotal[6]-sum(lines.map(k=>expected.demand[k][6]));
    const tow = data.stock.Towable[6]-expected.demand.Towable[6];
    const beyond = lines.filter(k=>data.residual[k]!==0);
    const atRisk = lines.filter(k=>data.atRisk[k]>0);
    const sub = (n:number) => sign(n)+num(n);
    const cover = (n:number) => n<0?'缺 '+num(-n)+' 台':n>0?'多 '+num(n)+' 台':'刚好够用';
    return <section className="v9-panel">
      <div className="v9-head"><h2><b className="v9-balance">AU</b>{zh?'到厂与留厂库存':'Receipts and factory stock'}</h2>
        <small className="v9-end">{zh?'7 月底目标留厂 '+goal+' 台':'July stock target '+goal}</small></div>
      <p className="v9-note v9-stock-note">{zh?
        '下线量按'+(data.manual?'手填值及其余月份的建议值':'建议值')+'计算。月末厂存 = 月初厂存 + 到厂量 − 下线量。到厂量随国内发运变化。':
        (data.manual?'Your edits and remaining suggestions':'Suggestions')+' determine completions. Closing stock = opening stock + receipts − completions. CN dispatches determine receipts.'}</p>
      <Matrix title={zh?'库存平衡':'Stock balance'} zh={zh}>
        <Row name={zh?'月初厂存':'Opening stock'} values={[sum(Object.values(source.opening)),...data.stockTotal.slice(0,-1)]} summary={num(sum(Object.values(source.opening)))}/>
        <Row name={zh?'到厂量':'Receipts'} values={data.inbound}/>
        <Row name={zh?'采用下线量':'My completions'} values={data.output}/>
        <Row name={zh?'月末厂存':'Closing stock'} values={data.stockTotal} end kind="v9-main"/>
        {!custom && <Row name={estimate?(zh?'28 天余缺估算':'Est. 28-day gap'):(zh?'随后 28 天余缺':'28-day surplus / gap')} values={totals(data.gap)} signed end/>}
      </Matrix>
      {data.manual&&<div className="v9-stock-flags" role="status">
        {flags.motor.length>0&&<p className="v9-alert">{zh?'全厂数量低于 SRM 与 SRV 建议量之和，按两线建议比例分摊，拖挂为零。':'Below combined motorised suggestions. Split proportionally between SRM and SRV, with zero Towables.'} {flags.motor.map((i:number)=>month(i,zh)).join('、')}</p>}
        {flags.capacity.length>0&&<p className="v9-alert">{zh?'采用量超过产线月产能，请复核':'Output exceeds monthly line capacity'}　{hits(flags.capacity)}</p>}
        {flags.protected.length>0&&<p className="v9-alert">{zh?'采用量低于预留名额，请复核客户车、在制和受限库存':'Below protected slots. Review customers, WIP and restricted stock'}　{hits(flags.protected)}</p>}
        {flags.stock.length>0&&<p className="v9-alert">{zh?'库存不足，负数表示累计缺车，不能按此直接排产。':'Negative stock is an unmet requirement, not available inventory.'}　{hits(flags.stock)}</p>}
      </div>}
      <div className="v9-warning"><TriangleAlert size={16}/><div>
        {zh?'8 月前 28 天全厂需 '+need+' 台，按 7 月底库存计算，'+cover(shortage)+'。其中 Towable 需 '+towNeed+' 台，'+cover(tow)+'。各产线不能互相抵补。':
          'The first 28 days of August require '+need+' units overall ('+sub(shortage)+'), including '+towNeed+' Towables ('+sub(tow)+'). Lines are not interchangeable.'}
        {!custom&&data.gap.Towable.slice(0,6).map((n:number,i:number)=>n<0&&<span key={i}>{zh?' '+month(i,zh)+'底拖挂预计缺 '+num(-n)+' 台。':' '+month(i,zh)+' Towable shortfall: '+num(-n)+'.'}</span>)}
      </div></div>
      {data.manual&&<p className="v9-note">{zh?'手填方案按下月 28 日以后的原排期不变估算四周余缺。请核实逐车到厂时间、工序和交期。':'Estimated four-week cover retains reference slots after the 28th. Check receipt dates, processing time and delivery commitments.'}</p>}
      {beyond.length>0&&<p className="v9-alert">{zh?'7 月末厂存较目标差额':'July closing stock vs target'}　{beyond.map(k=>k+' '+sub(data.residual[k])).join(' / ')}</p>}
      {!data.manual&&atRisk.length>0&&<p className="v9-alert">{zh?'供货不足以同时满足留厂目标和已锁定排期，以下名额需复核':'Supply cannot cover the reserve and all protected slots. Review'}　{atRisk.map(k=>k+' '+num(data.atRisk[k])).join(' / ')}</p>}
      <details className="v9-detail"><summary><ChevronDown size={16}/>{zh?'分产线核对发运、到厂及库存':'Dispatches, receipts and stock by line'}</summary>
        {lines.map(k=><div key={k}>
          <h3>{k}<span>{zh?'7 月底留厂目标 ':'July stock target '}{source.target[k]}</span></h3>
          <Matrix zh={zh} title={k}>
            <Row name={zh?'国内发运':'CN dispatches'} values={data.shipments[k]}/>
            <Row name={zh?'澳洲到厂':'AU receipts'} values={data.arrivals[k]}/>
            <Row name={zh?'原计划下线':'Original completions'} values={source.plan.au[k]}/>
            <Row name={zh?'当前下线':'Current completions'} values={data.au[k]} kind="v9-main"/>
            <Row name={zh?'月末厂存':'Closing stock'} values={data.stock[k]} end/>
            {!custom && <Row name={estimate?(zh?'28 天余缺估算':'Est. 28-day gap'):(zh?'随后 28 天余缺':'28-day surplus / gap')} values={data.gap[k]} signed end/>}
          </Matrix>
        </div>)}
      </details>
    </section>;
  }

  function loadDraft():Draft {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
      if (Array.isArray(saved?.fields) && saved.fields.length === months.length &&
          saved.fields.every((s:unknown)=>typeof s==='string' && quantity(s)!==null)) {
        return {fields:saved.fields as string[], ready:saved.ready!==false, basis:saved.basis==='upper'?'upper':'expected'};
      }
    } catch { /* Storage may be disabled in a local file. */ }
    return initial();
  }

  function Scenario({zh,daily,setDaily}:Props) {
    const [draft,setDraft] = useState(loadDraft);
    const [mode,setMode] = useState<Mode>(()=>{
      try { const prior=sessionStorage.getItem(auStorage+'.mode'); if (prior==='original'||prior==='target') return prior; } catch {}
      return 'balanced';
    });
    const [plans,setPlans] = useState(loadEdits);
    const [localVersion] = useState(()=>{
      try { return Number(sessionStorage.getItem(storageKey+'.revision')) || 0; }
      catch { return 0; }
    });
    const [invalidAu,setInvalidAu] = useState(false);
    const [loadKey,setLoadKey] = useState(0);
    const slot = draft.basis+'-'+mode;
    const edits = plans[slot] ?? blankEdits();
    const save = (next:Edit[])=>setPlans({...plans,[slot]:next});
    const [preview,setPreview] = useState<Record<string,string> | null>(null);
    const [inputStatus,setInputStatus] = useState<'idle'|'reading'|'error'>('idle');
    const input = useRef<HTMLInputElement>(null);
    const {fields, ready} = draft;
    const current = fields.map((s:string,i:number)=>{
      const n = s==='' ? expected.cn[i] : quantity(s);
      return n!==null && n<=5000 ? n : null;
    });
    const valid = !current.includes(null);
    const raw = valid ? project(current as number[],ready) : null;
    const suggestion = raw ? schedule(raw,mode) : null;
    const data = suggestion ? adopt(snapshot,suggestion,edits) : null;
    const excessive = data?.output.findIndex(n=>n>5000) ?? -1;
    const shared = useSharedPlan({
      zh,localVersion,
      value: data ? {cn:data.cn,ready,basis:draft.basis,mode,edits} : null,
      initial: {cn:expected.cn,ready:true,basis:'expected',mode:'balanced',edits:blankEdits()},
      blocked:invalidAu || excessive>=0,
      importing:inputStatus==='reading' || !!preview,
      load:latest=>{
        setDraft({fields:latest.cn.map(String),ready:latest.ready,basis:latest.basis});
        setMode(latest.mode);
        setPlans({[latest.basis+'-'+latest.mode]:latest.edits});
        setPreview(null);
        setInputStatus('idle');
        setInvalidAu(false);
        setLoadKey(k=>k+1);
      },
    });
    useEffect(()=>{
      if (shared.loading || !valid) return;
      try {
        // Keep local alternatives only while their shared revision is current.
        sessionStorage.setItem(storageKey,JSON.stringify({...draft,fields:draft.fields.map((s,i)=>s||String(expected.cn[i]))}));
        sessionStorage.setItem(auStorage,JSON.stringify(plans));
        sessionStorage.setItem(auStorage+'.mode',mode);
        sessionStorage.setItem(storageKey+'.revision',String(shared.version));
      } catch { /* Storage may be disabled. Saving to the server still works. */ }
    },[shared.loading,shared.version,draft,plans,mode,valid]);
    const scenario = !data ? (zh?'待修正':'Check input') : data.preset==='expected' ? 'Expected' :
      data.preset==='upper' ? 'Upper' : (zh?'自定义试算':'Custom estimate');
    const change = data ? sum(data.difference) : 0;
    const update = (next:typeof draft) => {
      setDraft(next);
      setPreview(null);
      if(inputStatus==='error') setInputStatus('idle');
    };
    const edit = (index:number,value:string) => {
      const next = [...fields];
      next[index] = value.normalize('NFKC').trim();
      update({...draft,fields:next});
    };
    const read = async (file:File) => {
      setInputStatus('reading');
      setPreview(null);
      try {
        const values = await readExpectedFile(await file.arrayBuffer(), months, '2027');
        setPreview(values);
        setInputStatus('idle');
      } catch { setInputStatus('error'); }
    };
    if (shared.loading) return <p className="pp-note" role="status">{zh?'正在读取共享生产计划…':'Loading shared production plan…'}</p>;
    return <div className="v9">
      <div className="v9-top">
        <strong><CalendarDays size={17}/>{zh?'2027 年 1–7 月':'Jan–Jul 2027'}</strong>
        <small>{zh?'排产基准 2026 年 12 月 27 日 · 第 9 版':'As of 27 Dec 2026 · v9'}</small>
        <div className="v9-options v9-end" role="group" aria-label={zh?'选择方案':'Scenario'}>
          <button type="button" aria-pressed={data?.preset==='expected'} onClick={()=>update(initial())}>Expected</button>
          <button type="button" aria-pressed={data?.preset==='upper'} onClick={()=>update({fields:upper.cn.map(String),ready:true,basis:'upper'})}>Upper</button>
        </div>
        <button className="v9-btn" type="button" onClick={()=>update(initial())}><RotateCcw size={14}/>{zh?'恢复 Expected':'Reset to Expected'}</button>
      </div>
      {shared.toolbar}
      {excessive>=0&&<p role="alert" className="v9-alert">{zh?
        month(excessive,zh)+'澳洲各线产量合计超过 5,000 台。请调整后再保存。':
        month(excessive,zh)+' AU output exceeds 5,000 units. Reduce the monthly total before saving.'}</p>}
      <div className="v9-kpis" aria-live="polite">
        <div><span>{zh?'澳洲原计划':'AU original plan'}</span><strong>{num(sum(totals(plan.au)))}</strong></div>
        <div><span>{data?.manual?(zh?'采用下线量':'My output'):(zh?'澳洲下线':'AU completions')} · {scenario}</span><strong>{data?num(sum(data.output)):'—'}</strong></div>
        <div><span>{zh?'较原计划变化':'Change vs plan'}</span><strong>{data?sign(change)+num(change):'—'} {data&&<small>{pct(change,sum(data.baseline))}</small>}</strong></div>
        <div><span>{zh?'澳洲日均下线':'AU daily average'}</span><strong>{data?decimal(sum(data.output)/sum(days)):'—'} <small>{zh?'台 / 工作日':'units / workday'}</small></strong></div>
      </div>
      <section className="v9-panel">
        <div className="v9-head"><h2><b className="v9-cn">CN</b>{zh?'国内生产':'China production'}</h2>
          <small>{zh?'按月发运总量，可直接修改':'Edit monthly dispatch totals'}</small>
          <input hidden type="file" ref={input} accept=".xlsx" onChange={e=>{
            const file=e.target.files?.[0]; e.target.value=''; if (file) void read(file);
          }}/>
          <button className="v9-btn v9-end" type="button" disabled={inputStatus==='reading'} onClick={()=>input.current?.click()}>
            <FileSpreadsheet size={15}/>{inputStatus==='reading'?(zh?'正在读取…':'Reading…'):(zh?'导入 Expected':'Import Expected')}</button>
        </div>
        {inputStatus==='error'&&<p className="v9-alert" role="alert">{zh?'未导入。请选用只含一组 Expected、月份为 2027 年 1–7 月的 .xlsx 表格。':'No changes made. Select an .xlsx with one Expected row or column and months within Jan–Jul 2027.'}</p>}
        {preview&&<div className="v9-preview"><span>{zh?'仅替换以下月份':'Replace these months only'}　{months.map((k,i)=>preview[k]?month(i,zh)+' '+preview[k]:'').filter(Boolean).join(' · ')}</span>
          <button className="v9-btn" type="button" onClick={()=>update({...draft,fields:months.map((k,i)=>preview[k]??fields[i])})}><Check size={14}/>{zh?'应用':'Apply'}</button>
          <button type="button" className="v9-btn" onClick={()=>setPreview(null)}>{zh?'取消':'Cancel'}</button>
        </div>}
        <Matrix zh={zh} title={zh?'国内月发运量':'Monthly CN dispatches'}>
          <Row name={zh?'原计划':'Original plan'} values={plan.cn}/>
          <tr className="v9-main v9-edit"><th scope="row">{data?.preset==='expected'?'Expected':(zh?'采用发运量':'Dispatches')}</th>
            {months.map((k,i)=><td key={k}><input
              aria-label={(zh?'国内发运 ':'CN dispatch ')+k} inputMode="numeric" value={fields[i]}
              className={current[i]!==expected.cn[i]?'v9-changed':''} aria-invalid={current[i]===null}
              placeholder={String(expected.cn[i])} onFocus={e=>e.target.select()}
              onBlur={()=>{if(fields[i]==='') edit(i,String(expected.cn[i]));}}
              onChange={e=>edit(i,e.target.value)}/></td>)}
            <td>{data?num(sum(data.cn)):'—'}</td>
          </tr>
          {data?.preset!=='expected' && <Row name="Expected" values={expected.cn} kind="v9-muted"/>}
          {data && <Row name={zh?'较原计划':'Change'} values={data.cn.map((n,i)=>n-plan.cn[i])} signed/>}
        </Matrix>
        {data ? <p className="v9-note">{zh?
          '2026 年 12 月已发运 '+source.december+' 台，原计划 '+source.decemberPlan+' 台。12 月至次年 2 月累计 '+num(source.december+data.cn[0]+data.cn[1])+' 台，'+(data.dispatchGap===0?'与原计划一致。':'比原计划'+(data.dispatchGap>0?'少 ':'多 ')+num(Math.abs(data.dispatchGap))+' 台。'):
          'Dec 2026 shipped '+source.december+' of '+source.decemberPlan+' planned units. Dec–Feb total '+num(source.december+data.cn[0]+data.cn[1])+' ('+sign(-data.dispatchGap)+num(-data.dispatchGap)+' vs plan).'}
          {' '}{zh?'清空恢复该月 Expected，填 0 表示不发运。保存共享计划后，月度排产会采用这组数量。':'Clear a month to restore Expected. Enter 0 for no dispatches. Save to update the monthly schedule.'}</p>
          : <p role="alert" className="v9-alert">{zh?'请输入 0 至 5,000 的整数。修正后将重新计算澳洲下线量。':'Enter a whole number from 0 to 5,000 to recalculate AU output.'}</p>}
        {data?.isUpper&&<label className="v9-ready"><input type="checkbox" checked={ready} onChange={e=>update({...draft,ready:e.target.checked})}/>
          {zh?'Upper 的 '+pending+' 台待核拖挂底盘能在 6 月 10 日前发运并于 7 月到厂':pending+' pending Towables ship by 10 June and arrive in July'}
          {data.missingChassis&&(zh?'　未到厂时，全期最多下线 '+num(sum(suggestion!.output))+' 台。':'　Without these arrivals, at most '+num(sum(suggestion!.output))+' units can finish.')}</label>}
      </section>
      {data&&raw&&suggestion&&<>
        {data.preset==='custom'&&<div className="v9-estimate" role="status">{zh?
          '自定义试算采用第 9 版的车型和到厂比例，按工作日调平受影响月份。7 月发运在本期后到厂。逐车排期仍需核对底盘、到厂日期和工序。':
          'Estimate using v9 line and receipt shares, balanced over affected workdays. July dispatches arrive after July. Confirm chassis, arrival dates and production slots before scheduling.'}</div>}
        <Output key={loadKey} zh={zh} daily={daily} setDaily={setDaily} data={data} raw={raw} mode={mode} setMode={setMode}
          suggestion={suggestion} edits={edits} save={save} setInvalid={setInvalidAu}/>
        <div className="v9-equation">
          <span>{zh?'期初厂存':'Opening'} <b>{sum(Object.values(source.opening))}</b></span>+
          <span>{zh?'到厂':'Receipts'} <b>{num(sum(data.inbound))}</b></span>−
          <span>{zh?'7 月底留厂':'July closing'} <b>{num(data.stockTotal[6])}</b></span>=
          <span>{zh?'澳洲下线':'AU completions'} <b>{num(sum(data.output))}</b></span>
        </div>
        <Stock zh={zh} data={data}/>
      </>}
      <details className="v9-detail v9-panel"><summary><ChevronDown size={16}/>{zh?'计算口径和试算限制':'Method and limitations'}</summary>
        <div className="v9-method">{zh?<>
          <p>“保存共享计划”会把当前方案的国内发运量和澳洲各线月产量一起保存。其他人可以查看和修改。未保存的试算仅在当前标签页有效，按 Expected、Upper 和澳洲排产方式分别保留。修改发运量时，手填月份保持固定，其他月份跟随新建议。“全部沿用建议”会清除本方案全厂和分线的手填量。</p>
          <p>国内生产按发运台数计，同一台车只计一次。澳洲按完工下线计，不含 NANO。期初已完工、已送店或在店的车辆不再占产能。</p>
          <p>Expected 和 Upper 采用第 9 版已选定的逐月排期。期初在途 {incoming} 台单独计入到厂，5 月发运中的 {snapshot.transport.advanceMay} 台拖挂已从 7 月到厂提前到 6 月。新增发运按约 50 天运输估算。</p>
          <p>“调平前”保留原排期。“均衡试算”把普通库存拖挂移到日均较低的月份，优先减轻年初降幅，保留客户车、在制车、受限库存及 SRM、SRV 的排期。按现有到厂量估算，不增加四周库存缺口。5 月减少的量按上半月前移估算。</p>
          <p>“提前供货目标”允许 4 月起的四周库存出现缺口。4 月 26 日按随后 18 天排期核对常规拖挂。提前备料数和月末短缺可能涉及同一批车，不应相加。调平后按下月 28 日之后的拖挂排期不变估算四周余缺。</p>
          <p>试算按基准批次比例分配产线和到厂月份。1–2 月变化参照两套原排期调平，后续月份按到厂时间调整。优先保留 1 月在制和已签客户名额，按各线原计划上限和 7 月底留厂目标分配整车。自定义试算不校验逐车交期、车型或每日工位，未手填澳洲产量时不显示逐月的 28 天余缺。</p>
          <p>逐车复核时，请确认运输、生产周期、门户排期及各车型的月度上限。待核车架的开关仅在 1–6 月发运量与 Upper 完全相同时适用。</p>
          <p>余缺为月末厂存减去随后 28 个自然日的下线需求，最后一列显示 7 月末余缺。原年度数据与本次试算独立。</p>
        </>:<>
          <p>Save shared plan updates the current CN dispatches and AU line totals for everyone. This tab keeps separate drafts for Expected, Upper and each scheduling method. Edited months stay fixed as CN dispatches change. Use all suggestions clears the current plan’s factory and line edits.</p>
          <p>Count each CN dispatch once. Australian figures count factory completions, excluding NANO and vehicles already finished or at a dealer.</p>
          <p>Expected and Upper use the two saved v9 schedules. Receipts include {incoming} in transit and move {snapshot.transport.advanceMay} May Towable dispatches from July to June receipts. New shipments assume roughly 50 days in transit.</p>
          <p>Before shows the source schedule. Balanced reduces the initial drop and smooths daily rates by moving ordinary stock Towables. It protects customer, WIP, restricted and motorised slots and avoids increasing four-week deficits. May reductions come from the first half of the month.</p>
          <p>Earlier supply allows shortfalls from April. The 26 April stock check covers the next 18 days. Early supply requirements and month-end deficits can overlap. Four-week estimates hold the Towable slots after the 28th of the next month fixed.</p>
          <p>Edits use reference batch shares by line and arrival month. Jan–Feb changes use both reference schedules. Later changes follow the receipt pattern. The estimate prioritises January work in progress and signed slots, with line capacity limits and July stock targets. Individual delivery dates, models and daily slots require review, so monthly gaps for custom dispatches are hidden until AU values are entered.</p>
          <p>Confirm lead times, portal dates and model-level limits before scheduling. The pending chassis option applies only when Jan–Jun dispatches match Upper exactly.</p>
          <p>Stock surplus equals closing stock less the next 28 calendar days of demand. The last column shows the July balance. Annual records remain separate.</p>
        </>}</div>
      </details>
    </div>;
  }
  return Scenario;
}
