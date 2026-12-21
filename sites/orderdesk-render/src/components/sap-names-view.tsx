import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Pencil, Plus, RefreshCw, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { readApiResponse } from '@/lib/api-response.mjs';
import { bpKey, customerKey, storeKey } from '@/lib/name-rules.mjs';
import './sap-names.css';

type Kind = 'bp' | 'customer' | 'store';
type Source = 'reference' | 'builtin' | 'personal' | 'auto' | 'extra' | 'unknown' | 'custom';
type Row = {
  key: string; name: string; value: string; source: Source; original: string; originalSource: Source;
  related: { code: string; dealer: string }[]; stores: string[]; count: number; by?: string; at?: string;
};
type Data = Record<Kind, Row[]> & { dealers: string[]; revision: number; commerce: { at: string; error: string } | null };
const keys = { bp: bpKey, customer: customerKey, store: storeKey };
const pageSize = 50;
const time = (iso: string) => new Date(iso).toLocaleString('en-AU', {
  timeZone: 'Australia/Sydney', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

export default function SapNamesView({ zh, headerSlot, revision }: { zh: boolean; headerSlot: HTMLElement | null; revision?: number }) {
  const L = (cn: string, en: string) => zh ? cn : en;
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [kind, setKind] = useState<Kind>('bp'), [filter, setFilter] = useState('all'), [query, setQuery] = useState('');
  const [bp, setBp] = useState(''), [page, setPage] = useState(1);
  const [editor, setEditor] = useState<{ row?: Row } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const load = useCallback(async (force = false) => {
    setBusy(true);
    try {
      const r = await fetch('/api/sap-names' + (force ? '?refresh=1' : ''), { cache: 'no-store' });
      const body = await readApiResponse(r);
      if (!r.ok) throw new Error(body.error);
      setData(body); setError('');
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // Do not replace a form's revision while someone is editing it.
  useEffect(() => {
    if (data && revision && revision > data.revision && !editor && !busy && !error) void load();
  }, [revision, data, editor, busy, error, load]);

  const sources: Record<Source, string> = {
    reference: L('原始对照表', 'Reference'), builtin: L('系统预设', 'Built-in'), personal: L('客户例外', 'Personal name'),
    auto: L('自动识别', 'Automatic'), extra: L('仅转配核对', 'Reallocation only'), unknown: L('未匹配', 'Unmapped'), custom: L('自定义', 'Custom'),
  };
  const titles = { bp: 'BP → Dealer', customer: L('Customer 归类', 'Customer rules'), store: L('门店别名', 'Store aliases') };
  const fields = { bp: L('BP 编号', 'BP code'), customer: L('Customer 原名', 'Original customer'), store: L('SAP 门店名称', 'SAP store name') };
  const notes = {
    bp: L('按 SAP Dealer Code 匹配新订单和转配申请。修改不会更换已有订单的 Dealer 或排产位。', 'Match new orders and reallocation requests by SAP dealer code. Existing dealers and schedule positions stay unchanged.'),
    customer: L('同名客户在所有 BP 下共用此规则，下次导入或改名时生效。保留原名可覆盖系统的 Stock 判断。', 'Applies across all BPs on the next import or name edit. Choose Original name to override automatic Stock classification.'),
    store: L('转配核对时优先匹配 BP。找不到对应 Dealer 时，再按 SAP 门店名或 Customer 原名查找。', 'Reallocation checks use the SAP store or original customer name when the BP has no matching dealer.'),
  };
  const isBp = kind === 'bp', isCustomer = kind === 'customer';
  const original = L('保留原名', 'Original name'), unmapped = L('待匹配', 'Unmapped');
  const show = (value: string) => isCustomer ? (value === 'stock' ? 'Stock' : original) : (value || unmapped);
  const stockCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of data?.customer || []) if (r.value === 'stock') {
      for (const { code } of r.related) counts.set(code, (counts.get(code) || 0) + 1);
    }
    return counts;
  }, [data]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.[kind] || []).filter(r => {
      if (bp && !r.related.some(x => x.code === bp)) return false;
      if (filter === 'unknown' && r.value) return false;
      if (filter === 'custom' && r.source !== 'custom') return false;
      if ((filter === 'stock' || filter === 'customer') && r.value !== filter) return false;
      return !q || [r.key, r.name, r.value, ...r.stores, ...r.related.flatMap(x => [x.code, x.dealer])].some(v => v.toLowerCase().includes(q));
    });
  }, [data, kind, bp, query, filter]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize)), current = Math.min(pages, page);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [kind, bp, query, filter, current]);
  function switchList(tab: Kind, code = '') {
    setKind(tab); setFilter(tab === 'customer' ? 'stock' : 'all'); setBp(code); setQuery(''); setPage(1); setNotice('');
  }
  function saved(name: string, value: string | null) {
    setNotice(value === null ? L('已恢复默认规则', 'Default restored') + ' · ' + name : L('已保存', 'Saved') + ' · ' + name + ' → ' + show(value));
    if (!editor?.row) { setQuery(keys[kind](name)); setBp(''); setFilter('all'); setPage(1); }
    setEditor(null);
    void load();
  }

  return <section className="sap-names">
    {headerSlot && createPortal(<>
      {data?.commerce?.at && <span className="sn-time">{L('SAP 读取于', 'SAP read')} {time(data.commerce.at)}</span>}
      <Button className="action" variant="outline" disabled={busy} onClick={() => { setNotice(''); void load(true); }}><RefreshCw/>{busy ? L('读取中', 'Loading') : L('刷新', 'Refresh')}</Button>
    </>, headerSlot)}
    {data?.commerce?.error && <div role="alert" className="message error"><AlertTriangle size={17}/>{data.commerce.at
      ? L('SAP 暂时无法刷新，正在显示上次读取的结果。', 'SAP is unavailable. Showing the last successful read.')
      : L('暂时无法读取 SAP，仅显示已导入订单和已有规则。', 'SAP is unavailable. Showing imported orders and existing rules only.')}</div>}
    {error && <div role="alert" className="message error"><AlertTriangle size={17}/>{error}</div>}
    {notice && <div role="status" className="message success"><Check size={17}/><span>{notice}</span><button aria-label={L('关闭', 'Close')} onClick={() => setNotice('')}><X size={16}/></button></div>}
    <div className="table-panel">
      <div className="sn-tabs">
        {(['bp', 'customer', 'store'] as const).map(tab => <button key={tab} aria-pressed={kind === tab} onClick={() => switchList(tab)}>
          {titles[tab]}<span>{data?.[tab].length ?? '—'}</span>
        </button>)}
      </div>
      <div className="sn-toolbar">
        <label className="search"><Search size={16}/><input type="search" aria-label={L('搜索名称或 BP', 'Search names or BP')} value={query}
          placeholder={L('搜索 BP、名称或 Dealer', 'Search BP, name or dealer')} onChange={e => { setQuery(e.target.value); setPage(1); }}/></label>
        <select value={filter} aria-label={L('筛选规则', 'Filter rules')} onChange={e => { setFilter(e.target.value); setPage(1); }}>
          <option value="all">{L('全部', 'All')}</option>
          {isCustomer ? <><option value="stock">{L('默认 Stock', 'Default Stock')}</option><option value="customer">{original}</option></> : <option value="unknown">{unmapped}</option>}
          <option value="custom">{L('自定义', 'Custom')}</option>
        </select>
        {bp && <button className="sn-bp-filter" onClick={() => { setBp(''); setPage(1); }}>BP {bp} <X size={14}/></button>}
        <Button className="action sn-add" onClick={() => setEditor({})} disabled={busy || !data || !!error}><Plus/>
          {isBp ? L('新增 BP', 'Add BP') : isCustomer ? L('新增客户名', 'Add customer name') : L('新增别名', 'Add alias')}
        </Button>
      </div>
      <p className="sn-info">{notes[kind]}</p>
      <div className="sn-table" ref={scroll}>
        <table>
          <thead><tr><th>{fields[kind]}</th><th>{isBp ? fields.store : L('关联 BP · Dealer', 'Related BP · dealer')}</th>
            <th>{isCustomer ? L('默认归类', 'Classification') : 'Orderdesk Dealer'}</th>
            {isBp && <th className="sn-num">{L('Stock 名称', 'Stock names')}</th>}
            <th className="sn-num">{L('关联车辆', 'Vehicles')}</th><th>{L('规则来源', 'Rule source')}</th><th>{L('操作', 'Action')}</th>
          </tr></thead>
          <tbody>{rows.slice((current - 1) * pageSize, current * pageSize).map(r => {
            const count = stockCounts.get(r.key);
            return <tr key={r.key}>
              <td className={isBp ? 'sn-id' : 'sn-text'} data-label={fields[kind]}>{r.name}</td>
              <td className="sn-text" data-label={isBp ? fields.store : L('关联 BP', 'Related BP')}>{isBp ? r.stores.join(' · ') || '—' : r.related.map(x => [x.code, x.dealer].filter(Boolean).join(' · ')).join(' / ') || '—'}</td>
              <td data-label={isCustomer ? L('默认归类', 'Classification') : 'Dealer'}>{!r.value ? <span className="sn-tag unknown">{unmapped}</span> : isCustomer ? <span className={'sn-tag ' + r.value}>{show(r.value)}</span> : <strong>{r.value}</strong>}</td>
              {isBp && <td className="sn-num" data-label={L('Stock 名称', 'Stock names')}>{count ? <button className="sn-link" aria-label={L('查看 Stock 名称', 'View Stock names') + ' · ' + r.key} onClick={() => switchList('customer', r.key)}>{count}</button> : '—'}</td>}
              <td className="sn-num" data-label={L('关联车辆', 'Vehicles')}>{r.count.toLocaleString()}</td>
              <td className="sn-source" data-label={L('规则来源', 'Source')}><span className={'sn-tag ' + r.source}>{sources[r.source]}</span></td>
              <td>{isCustomer && r.key === 'stock' ? '—' : <button className="sn-edit" disabled={busy || !!error} onClick={() => setEditor({ row: r })} aria-label={L('编辑', 'Edit') + ' ' + r.name}>
                <Pencil size={14}/>{r.value ? L('编辑', 'Edit') : L('匹配', 'Match')}</button>}</td>
            </tr>;
          })}</tbody>
        </table>
        {!rows.length && <div className="sn-empty">{busy ? L('正在读取名称…', 'Loading names…') : error ? L('请刷新重试', 'Refresh to retry') : L('没有符合条件的名称', 'No matching names')}</div>}
      </div>
      <div className="sn-footer">
        <span>{zh ? '共 ' + rows.length.toLocaleString() + ' 条' : rows.length.toLocaleString() + ' results'}</span>
        {pages > 1 && <><Button variant="outline" size="icon-xs" aria-label={L('上一页', 'Previous')} onClick={() => setPage(current - 1)} disabled={current === 1}><ChevronLeft/></Button>
          {current} / {pages}
          <Button variant="outline" size="icon-xs" aria-label={L('下一页', 'Next')} onClick={() => setPage(current + 1)} disabled={current === pages}><ChevronRight/></Button></>}
      </div>
    </div>
    {data && editor && <NameEditor {...{ zh, data, kind, show, sources }} field={fields[kind]} row={editor.row} note={notes[kind]} onClose={() => setEditor(null)} onSaved={saved}/>}
  </section>;
}

type EditorProps = {
  zh: boolean; data: Data; row?: Row; kind: Kind; field: string; note: string; sources: Record<Source, string>;
  show: (value: string) => string; onClose: () => void; onSaved: (name: string, value: string | null) => void;
};
function NameEditor({ zh, data, row, kind, field, note, sources, show, onClose, onSaved }: EditorProps) {
  const L = (cn: string, en: string) => zh ? cn : en;
  const dialog = useRef<HTMLDialogElement>(null), customer = kind === 'customer';
  const [name, setName] = useState(row?.name || ''), [value, setValue] = useState(row?.value || (customer ? 'stock' : ''));
  const [reset, setReset] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
  const key = keys[kind](name);
  const existing = row || data[kind].find(r => r.key === key);
  const reserved = customer && key === 'stock';
  const unchanged = existing && existing.source !== 'extra' && existing.value === value.trim();
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  async function save() {
    setSaving(true); setError('');
    const next = reset ? null : value.trim();
    try {
      const response = await fetch('/api/sap-names', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, name, value: next, revision: data.revision }),
      });
      const result = await readApiResponse(response);
      if (!response.ok) throw new Error(result.error);
      onSaved(name.trim(), next);
    } catch (e) { setError(errorText(e)); setSaving(false); }
  }
  const title = reset ? L('恢复默认规则', 'Restore default') : (row ? L('编辑', 'Edit') : L('新增', 'Add')) + ' ' + field;
  return <dialog className="sn-dialog" aria-labelledby="sn-title" ref={dialog} onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}>
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <header><h2 id="sn-title">{title}</h2>
        <button className="icon-button" disabled={saving} type="button" onClick={onClose} aria-label={L('关闭', 'Close')}><X size={20}/></button>
      </header>
      <label>{field}
        <input required readOnly={!!row} disabled={saving} autoFocus={!row} value={name} maxLength={kind === 'bp' ? 50 : 200}
          onChange={e => { setName(e.target.value); setError(''); }}/>
      </label>
      {reserved ? <p className="sn-warning">{L('Stock 是保留名称。', 'Stock is a reserved name.')}</p> : existing && <p>
        {L('当前', 'Current')} · <strong>{show(existing.value)}</strong> · {sources[existing.source]}
        {existing.at && ' · ' + existing.by + ' · ' + time(existing.at)}
      </p>}
      {reset && row ? <p className="sn-reset">{L('移除自定义规则后将恢复为', 'Removing this rule restores')} <strong>{show(row.original)}</strong> · {sources[row.originalSource]}</p>
        : customer ? <fieldset>
          <legend>{L('默认归类', 'Classification')}</legend>
          {['stock', 'customer'].map(v => <label key={v}>
            <input type="radio" name="classification" checked={value === v} disabled={saving} onChange={() => setValue(v)}/>{show(v)}
          </label>)}
        </fieldset> : <label>Orderdesk Dealer
          <input required autoFocus={!!row} list="sn-dealers" value={value} maxLength={80} disabled={saving}
            placeholder={L('选择或输入 Dealer 名称', 'Choose or enter a dealer')} onChange={e => setValue(e.target.value)}/>
          <datalist id="sn-dealers">{data.dealers.map(d => <option key={d} value={d}/>)}</datalist>
        </label>}
      {!reset && !customer && value.trim() && !data.dealers.includes(value.trim()) && <p className="sn-warning">
        {L('这是新的 Dealer 名称，请核对拼写和大小写。', 'This is a new dealer name. Check the spelling and case.')}
      </p>}
      <div className="sn-help">
        {customer && <p>{L('匹配不区分大小写和标点，会合并重复名称并忽略末尾的 Stock。', 'Matching ignores case and punctuation, repeated names and a trailing Stock.')}</p>}
        {existing?.source === 'extra' && <p>{L('此 BP 当前只用于转配核对。保存后，新订单也会使用选定的 Dealer。', 'This BP is currently used for reallocation only. Saving also enables the selected dealer for new orders.')}</p>}
        <p>{note}</p>
      </div>
      {error && <p role="alert" className="sn-warning">{error}</p>}
      <footer>
        {row?.source === 'custom' && !reset && <Button type="button" variant="ghost" onClick={() => { setReset(true); setError(''); }} disabled={saving}>{L('恢复默认', 'Reset')}</Button>}
        <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{L('取消', 'Cancel')}</Button>
        <Button type="submit" disabled={saving || !key || reserved || (!reset && (!value.trim() || !!unchanged))}>
          {saving ? L('保存中…', 'Saving…') : reset ? L('确认恢复', 'Confirm reset') : L('保存', 'Save')}
        </Button>
      </footer>
    </form>
  </dialog>;
}
