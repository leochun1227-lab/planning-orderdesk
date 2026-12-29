import { useState, useRef, useEffect, type ReactNode } from 'react';
import { FileSpreadsheet, RotateCcw, TriangleAlert, Check, ChevronDown, CalendarDays } from 'lucide-react';
import { createProjection, lines, quantity } from '../../lib/production-expected.mjs';
import { readExpectedFile } from '../../lib/production-expected-import.mjs';
import './production-expected.css';

type Series = number[];
type Snapshot = import('../../lib/production-supply.mjs').PlanningSnapshot;
type Projection = ReturnType<typeof createProjection>;
type Base = ReturnType<Projection['project']>;
type Plan = ReturnType<Projection['schedule']>;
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
  const initial = () => ({fields:expected.cn.map(String), ready:true});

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
    const max = Math.max(...data.baseline.map(v));
    return <tr className="v9-bars"><th scope="row">
      <span><i/>{zh?'原计划':'Plan'}</span><span><i/>{zh?'当前方案':'Current'}</span>
    </th>{data.baseline.map((n:number,i:number)=>
      <td key={i}><div className="v9-pair">{[n,data.output[i]].map((q,j)=>
        <i key={j} title={month(i,zh)+'  '+(daily?decimal(v(q,i)):num(q))} style={{height:100*v(q,i)/max+'%'}}/>
      )}</div></td>)}
      <td><span>{pct(sum(data.difference),sum(data.baseline))}</span><small>{zh?'较原计划':'vs plan'}</small></td>
    </tr>;
  }

  function Output({zh,data,raw,mode,setMode,daily,setDaily}:Props & {
    data:Plan; raw:Base; mode:Mode; setMode:(m:Mode)=>void;
  }) {
    const [line,setLine] = useState<Line | 'all'>('all');
    const all = line==='all';
    const base = all ? data.baseline : plan.au[line];
    const actual = all ? data.output : data.au[line];
    const before = all ? raw.output : raw.au[line];
    const match = schedule(project(),mode);
    const defaultOutput = all ? match.output : match.au[line];
    const adjusted = !!data.shift;
    const modes = [
      ['original',zh?'调平前':'Before'],
      ['balanced',zh?'均衡试算':'Balanced'],
      ['target',zh?'提前供货目标':'Earlier supply'],
    ] as const;
    const shift = data.shift;
    const moved = shift?.mayMoved ?? 0;
    const extra = shift?.earlyNeeded ?? 0;
    const standard = data.preset!=='custom';
    const protectedStock = !!data.atRisk.Towable;
    const showControls = !!source.leveling && !protectedStock;
    const delta = actual.map((n:number,i:number)=>n-base[i]);
    const name = data.preset==='expected' ? 'Expected' : data.preset==='upper' ? 'Upper' : (zh?'自定义试算':'Custom');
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
        <small>{zh?'只调整普通库存拖挂，保持各产线总量不变。':'Only ordinary stock Towables move. Line totals stay fixed.'}</small>
      </div>}
      {protectedStock&&<p className="v9-alert">{zh?'供货不足以保留已锁定名额，暂不调平。':'Protected slots are at risk. Levelling is paused.'}</p>}
      {shift&&mode==='target'&&<p role="status" className="v9-alert">{zh?
        '条件目标，尚未确认供货。'+(extra>0?'按 4 月 26 日库存检查，需比调平前多备 '+num(extra)+' 台常规拖挂，才能保留原有余量。':'请核对可用底盘及到厂日。')+'下方库存仍按现有到厂量计算。':
        'Conditional target. '+(extra>0?'The 26 April check requires '+num(extra)+' additional ordinary Towables to keep the previous margin. ':'Confirm chassis and receipt dates. ')+'Stock below still uses unchanged receipts.'}</p>}
      <Matrix zh={zh} daily={daily} title={zh?'澳洲下线量':'AU completions'}>
        <Bars zh={zh} daily={daily} data={metric}/>
        <Row name={zh?'原计划':'Original plan'} values={base} daily={daily}/>
        {adjusted&&<Row name={zh?'调平前':'Before'} values={before} daily={daily} kind="v9-muted"/>}
        <Row name={adjusted?(mode==='target'?(zh?'提前供货目标':'Target'):(zh?'均衡试算':'Balanced')):name} values={actual} daily={daily} kind="v9-main"/>
        {!daily&&<Row name={zh?'日均下线':'Units / workday'} values={actual} daily kind="v9-rate"/>}
        {adjusted&&<Row name={zh?'较调平前':'vs before'} values={actual.map((n:number,i:number)=>n-before[i])} signed daily={daily} kind="v9-delta"/>}
        <Row name={zh?'较原计划':'Change'} values={delta} daily={daily} signed/>
        {data.preset!=='expected'&&<Row name={zh?'较 Expected':'vs Expected'}
          values={actual.map((n:number,i:number)=>n-defaultOutput[i])} signed daily={daily} kind="v9-delta"/>}
        <tr className="v9-muted"><th scope="row">{zh?'工时变化¹':'Hours change¹'}</th>
          {delta.map((x:number,i:number)=><td key={i}>{pct(x,base[i])}</td>)}<td>{pct(sum(delta),sum(base))}</td></tr>
        <Row name={zh?'生产工作日':'Workdays'} values={days} kind="v9-muted" summary={num(sum(days))}/>
      </Matrix>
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

  function Stock({zh,data}:{zh:boolean;data:Plan}) {
    const custom = data.preset==='custom';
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
      <Matrix title={zh?'库存平衡':'Stock balance'} zh={zh}>
        <Row name={zh?'月初厂存':'Opening stock'} values={[sum(Object.values(source.opening)),...data.stockTotal.slice(0,-1)]} summary={num(sum(Object.values(source.opening)))}/>
        <Row name={zh?'到厂量':'Receipts'} values={data.inbound}/>
        <Row name={zh?'下线量':'Completions'} values={data.output}/>
        <Row name={zh?'月末厂存':'Closing stock'} values={data.stockTotal} end kind="v9-main"/>
        {!custom && <Row name={data.shift?(zh?'28 天余缺估算':'Est. 28-day gap'):(zh?'随后 28 天余缺':'28-day surplus / gap')} values={totals(data.gap)} signed end/>}
      </Matrix>
      <div className="v9-warning"><TriangleAlert size={16}/><div>
        {zh?'8 月前 28 天全厂需 '+need+' 台，按 7 月底库存计算，'+cover(shortage)+'。其中 Towable 需 '+towNeed+' 台，'+cover(tow)+'。各产线不能互相抵补。':
          'The first 28 days of August require '+need+' units overall ('+sub(shortage)+'), including '+towNeed+' Towables ('+sub(tow)+'). Lines are not interchangeable.'}
        {!custom&&data.gap.Towable.slice(0,6).map((n:number,i:number)=>n<0&&<span key={i}>{zh?' '+month(i,zh)+'底拖挂预计缺 '+num(-n)+' 台。':' '+month(i,zh)+' Towable shortfall: '+num(-n)+'.'}</span>)}
      </div></div>
      {beyond.length>0&&<p className="v9-alert">{zh?'受产能或可用库存限制，7 月末厂存偏离目标':'July closing stock differs from target due to capacity or supply'}　{beyond.map(k=>k+' '+sub(data.residual[k])).join(' / ')}</p>}
      {atRisk.length>0&&<p className="v9-alert">{zh?'供货不足以同时满足留厂目标和已锁定排期，以下名额需复核':'Supply cannot cover the reserve and all protected slots. Review'}　{atRisk.map(k=>k+' '+num(data.atRisk[k])).join(' / ')}</p>}
      <details className="v9-detail"><summary><ChevronDown size={16}/>{zh?'分产线核对发运、到厂及库存':'Dispatches, receipts and stock by line'}</summary>
        {lines.map(k=><div key={k}>
          <h3>{k}<span>{zh?'7 月底留厂目标 ':'July stock target '}{source.target[k]}</span></h3>
          <Matrix zh={zh} title={k}>
            <Row name={zh?'国内发运':'CN dispatches'} values={data.shipments[k]}/>
            <Row name={zh?'澳洲到厂':'AU receipts'} values={data.arrivals[k]}/>
            <Row name={zh?'原计划下线':'Original completions'} values={source.plan.au[k]}/>
            <Row name={zh?'当前下线':'Current completions'} values={data.au[k]} kind="v9-main"/>
            <Row name={zh?'月末厂存':'Closing stock'} values={data.stock[k]} end/>
            {!custom && <Row name={data.shift?(zh?'28 天余缺估算':'Est. 28-day gap'):(zh?'随后 28 天余缺':'28-day surplus / gap')} values={data.gap[k]} signed end/>}
          </Matrix>
        </div>)}
      </details>
    </section>;
  }

  function loadDraft() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
      if (Array.isArray(saved?.fields) && saved.fields.length === months.length &&
          saved.fields.every((s:unknown)=>typeof s==='string' && quantity(s)!==null)) {
        return {fields:saved.fields as string[], ready:saved.ready!==false};
      }
    } catch { /* Storage may be disabled in a local file. */ }
    return initial();
  }

  function Scenario({zh,daily,setDaily}:Props) {
    const [draft,setDraft] = useState(loadDraft);
    const [mode,setMode] = useState<Mode>('balanced');
    const [preview,setPreview] = useState<Record<string,string> | null>(null);
    const [inputStatus,setInputStatus] = useState<'idle'|'reading'|'error'>('idle');
    const input = useRef<HTMLInputElement>(null);
    const {fields, ready} = draft;
    const current = fields.map((s:string,i:number)=> s==='' ? expected.cn[i] : quantity(s));
    const valid = !current.includes(null);
    const raw = valid ? project(current as number[],ready) : null;
    const data = raw ? schedule(raw,mode) : null;
    const scenario = !data ? (zh?'待修正':'Check input') : data.preset==='expected' ? 'Expected' :
      data.preset==='upper' ? 'Upper' : (zh?'自定义试算':'Custom estimate');
    const change = data ? sum(data.difference) : 0;
    const update = (next:typeof draft) => {
      setDraft(next);
      setPreview(null);
      if(inputStatus==='error') setInputStatus('idle');
      try {
        if (next.fields.every((s:string)=>s==='' || quantity(s)!==null)) {
          sessionStorage.setItem(storageKey,JSON.stringify({...next,fields:next.fields.map((s:string,i:number)=>s||String(expected.cn[i]))}));
        }
      } catch { /* Keep editing in memory. */ }
    };
    const edit = (index:number,value:string) => {
      const next = [...fields];
      next[index] = value.normalize('NFKC').trim();
      update({fields:next,ready});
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
    return <div className="v9">
      <div className="v9-top">
        <strong><CalendarDays size={17}/>{zh?'2027 年 1–7 月':'Jan–Jul 2027'}</strong>
        <small>{zh?'排产基准 2026 年 12 月 27 日 · 第 9 版':'As of 27 Dec 2026 · v9'}</small>
        <div className="v9-options v9-end" role="group" aria-label={zh?'选择方案':'Scenario'}>
          <button type="button" aria-pressed={data?.preset==='expected'} onClick={()=>update(initial())}>Expected</button>
          <button type="button" aria-pressed={data?.preset==='upper'} onClick={()=>update({fields:upper.cn.map(String),ready:true})}>Upper</button>
        </div>
        <button className="v9-btn" type="button" onClick={()=>update(initial())}><RotateCcw size={14}/>{zh?'恢复 Expected':'Reset to Expected'}</button>
      </div>
      <div className="v9-kpis" aria-live="polite">
        <div><span>{zh?'澳洲原计划':'AU original plan'}</span><strong>{num(sum(totals(plan.au)))}</strong></div>
        <div><span>{zh?'澳洲下线':'AU completions'} · {scenario}</span><strong>{data?num(sum(data.output)):'—'}</strong></div>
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
          <button className="v9-btn" type="button" onClick={()=>update({fields:months.map((k,i)=>preview[k]??fields[i]),ready})}><Check size={14}/>{zh?'应用':'Apply'}</button>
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
          {' '}{zh?'清空恢复该月 Expected，填 0 表示不发运。修改仅在当前标签页生效。':'Clear a month to restore Expected. Enter 0 for no dispatches. Changes stay in this tab.'}</p>
          : <p role="alert" className="v9-alert">{zh?'请输入 0 至 999,999,999 的整数。修正后将重新计算澳洲下线量。':'Enter a whole number from 0 to 999,999,999 to recalculate AU output.'}</p>}
        {data?.isUpper&&<label className="v9-ready"><input type="checkbox" checked={ready} onChange={e=>update({fields,ready:e.target.checked})}/>
          {zh?'Upper 的 '+pending+' 台待核拖挂底盘能在 6 月 10 日前发运并于 7 月到厂':pending+' pending Towables ship by 10 June and arrive in July'}
          {data.missingChassis&&(zh?'　未到厂时，全期最多下线 '+num(sum(data.output))+' 台。':'　Without these arrivals, at most '+num(sum(data.output))+' units can finish.')}</label>}
      </section>
      {data&&raw&&<>
        {data.preset==='custom'&&<div className="v9-estimate" role="status">{zh?
          '自定义试算采用第 9 版的车型和到厂比例，按工作日调平受影响月份。7 月发运在本期后到厂。逐车排期仍需核对底盘、到厂日期和工序。':
          'Estimate using v9 line and receipt shares, balanced over affected workdays. July dispatches arrive after July. Confirm chassis, arrival dates and production slots before scheduling.'}</div>}
        <Output zh={zh} daily={daily} setDaily={setDaily} data={data} raw={raw} mode={mode} setMode={setMode}/>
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
          <p>国内生产按发运台数计，同一台车只计一次。澳洲按完工下线计，不含 NANO。期初已完工、已送店或在店的车辆不再占产能。</p>
          <p>Expected 和 Upper 采用第 9 版已选定的逐月排期。期初在途 {incoming} 台单独计入到厂，5 月发运中的 {snapshot.transport.advanceMay} 台拖挂已从 7 月到厂提前到 6 月。新增发运按约 50 天运输估算。</p>
          <p>“调平前”保留原排期。“均衡试算”把普通库存拖挂移到日均较低的月份，优先减轻年初降幅，保留客户车、在制车、受限库存及 SRM、SRV 的排期。按现有到厂量估算，不增加四周库存缺口。5 月减少的量按上半月前移估算。</p>
          <p>“提前供货目标”允许 4 月起的四周库存出现缺口。4 月 26 日按随后 18 天排期核对常规拖挂。提前备料数和月末短缺可能涉及同一批车，不应相加。调平后按下月 28 日之后的拖挂排期不变估算四周余缺。</p>
          <p>试算按基准批次比例分配产线和到厂月份。1–2 月变化参照两套原排期调平，后续月份按到厂时间调整。优先保留 1 月在制和已签客户名额，按各线原计划上限和 7 月底留厂目标分配整车。自定义试算不校验逐车交期、车型或每日工位，因此不显示逐月的 28 天余缺。</p>
          <p>逐车复核时，请确认运输、生产周期、门户排期及各车型的月度上限。待核车架的开关仅在 1–6 月发运量与 Upper 完全相同时适用。</p>
          <p>余缺为月末厂存减去随后 28 个自然日的下线需求，最后一列显示 7 月末余缺。原年度数据与本次试算独立。</p>
        </>:<>
          <p>Count each CN dispatch once. Australian figures count factory completions, excluding NANO and vehicles already finished or at a dealer.</p>
          <p>Expected and Upper use the two saved v9 schedules. Receipts include {incoming} in transit and move {snapshot.transport.advanceMay} May Towable dispatches from July to June receipts. New shipments assume roughly 50 days in transit.</p>
          <p>Before shows the source schedule. Balanced reduces the initial drop and smooths daily rates by moving ordinary stock Towables. It protects customer, WIP, restricted and motorised slots and avoids increasing four-week deficits. May reductions come from the first half of the month.</p>
          <p>Earlier supply allows shortfalls from April. The 26 April stock check covers the next 18 days. Early supply requirements and month-end deficits can overlap. Four-week estimates hold the Towable slots after the 28th of the next month fixed.</p>
          <p>Edits use reference batch shares by line and arrival month. Jan–Feb changes use both reference schedules. Later changes follow the receipt pattern. The estimate prioritises January work in progress and signed slots, with line capacity limits and July stock targets. Individual delivery dates, models and daily slots require review, so monthly 28-day gaps are hidden for estimates.</p>
          <p>Confirm lead times, portal dates and model-level limits before scheduling. The pending chassis option applies only when Jan–Jun dispatches match Upper exactly.</p>
          <p>Stock surplus equals closing stock less the next 28 calendar days of demand. The last column shows the July balance. Annual records remain separate.</p>
        </>}</div>
      </details>
    </div>;
  }
  return Scenario;
}
