import { useEffect, useMemo, useState } from "react";
import { off, onValue, ref, update } from "@dealer/lib/database";
import { Copy, Download, RefreshCw, RotateCcw } from "lucide-react";
import { toast } from "sonner";

import { database } from "@dealer/lib/firebase";
import type { PlanningLang } from "./i18n";
import { tr } from "./i18n";
import { parseDateToTimestamp } from "./utils";

type ChineseSpecRecord = {
  chassis?: string;
  model?: string;
  dealer?: string;
  completed?: boolean;
  completedAt?: string;
};

type ChineseSpecMap = Record<string, ChineseSpecRecord>;

type HistoryRow = {
  chassis: string;
  model: string;
  dealer: string;
  completedAt: string;
  completedAtTs: number;
};

const startOfDay = (d: Date) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

const toDateInput = (d: Date) => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

const parseDateInputStart = (value: string) => {
  if (!value) return null;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
};

const parseDateInputEnd = (value: string) => {
  if (!value) return null;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
};

const getWeekRangeMondayToSunday = (base = new Date()) => {
  const now = startOfDay(base);
  const day = now.getDay();
  const offsetToMonday = day === 0 ? -6 : 1 - day;
  const monday = new Date(now);
  monday.setDate(now.getDate() + offsetToMonday);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  sunday.setHours(23, 59, 59, 999);
  return {
    from: toDateInput(monday),
    to: toDateInput(sunday),
  };
};

const buildChassisText = (rows: HistoryRow[]) => rows.map((row) => row.chassis).join("\n");

export default function ChineseProductionSpecHistoryPage({ lang }: { lang: PlanningLang }) {
  const [savedMap, setSavedMap] = useState<ChineseSpecMap>({});
  const thisWeek = useMemo(() => getWeekRangeMondayToSunday(new Date()), []);
  const [dateFrom, setDateFrom] = useState(thisWeek.from);
  const [dateTo, setDateTo] = useState(thisWeek.to);
  const [selectedChassis, setSelectedChassis] = useState<Record<string, boolean>>({});
  const [undoing, setUndoing] = useState(false);

  useEffect(() => {
    const chineseSpecRef = ref(database, "planningTargets/chinesespec");
    const handler = (snapshot: any) => {
      setSavedMap((snapshot.val() as ChineseSpecMap) || {});
    };
    onValue(chineseSpecRef, handler);
    return () => off(chineseSpecRef, "value", handler);
  }, []);

  const allCompletedRows = useMemo<HistoryRow[]>(() => {
    return Object.entries(savedMap)
      .map(([key, value]) => {
        if (!value?.completed) return null;
        const chassis = String(value.chassis ?? key).trim().toUpperCase();
        const completedAt = String(value.completedAt ?? "").trim();
        const completedAtTs = parseDateToTimestamp(completedAt);
        if (!chassis || completedAtTs == null) return null;
        return {
          chassis,
          model: String(value.model ?? "").trim().toUpperCase(),
          dealer: String(value.dealer ?? "").trim(),
          completedAt,
          completedAtTs,
        };
      })
      .filter((row): row is HistoryRow => Boolean(row))
      .sort((a, b) => b.completedAtTs - a.completedAtTs || a.chassis.localeCompare(b.chassis));
  }, [savedMap]);

  const filteredRows = useMemo(() => {
    const fromTs = parseDateInputStart(dateFrom);
    const toTs = parseDateInputEnd(dateTo);
    return allCompletedRows.filter((row) => {
      if (fromTs != null && row.completedAtTs < fromTs) return false;
      if (toTs != null && row.completedAtTs > toTs) return false;
      return true;
    });
  }, [allCompletedRows, dateFrom, dateTo]);

  const chassisText = useMemo(() => buildChassisText(filteredRows), [filteredRows]);
  const selectedRows = useMemo(() => filteredRows.filter((row) => selectedChassis[row.chassis]), [filteredRows, selectedChassis]);
  const allSelected = filteredRows.length > 0 && filteredRows.every((row) => selectedChassis[row.chassis]);

  useEffect(() => {
    setSelectedChassis((prev) => {
      const allowed = new Set(filteredRows.map((row) => row.chassis));
      const next: Record<string, boolean> = {};
      Object.entries(prev).forEach(([chassis, chosen]) => {
        if (chosen && allowed.has(chassis)) next[chassis] = true;
      });
      return next;
    });
  }, [filteredRows]);

  const onCopy = async () => {
    if (!chassisText) {
      toast.error("当前区间没有可复制的车架号。");
      return;
    }
    try {
      await navigator.clipboard.writeText(chassisText);
      toast.success(`已复制 ${filteredRows.length} 个车架号。`);
    } catch {
      toast.error("复制失败，请检查浏览器权限。");
    }
  };

  const onDownload = () => {
    if (!chassisText) {
      toast.error("当前区间没有可下载的车架号。");
      return;
    }
    const blob = new Blob([chassisText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `chinese-spec-completed-chassis-${dateFrom || "from"}-${dateTo || "to"}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const undoRows = async (rows: HistoryRow[]) => {
    if (!rows.length) {
      toast.error("请先选择要撤销的完成记录。");
      return;
    }
    const updates: Record<string, unknown> = {};
    const now = new Date().toISOString();
    rows.forEach((row) => {
      updates[row.chassis] = {
        chassis: row.chassis,
        completed: false,
        completedAt: "",
        reviewStatus: "pending",
        updatedAt: now,
      };
    });
    try {
      setUndoing(true);
      await update(ref(database, "planningTargets/chinesespec"), updates);
      setSelectedChassis({});
      toast.success(`已撤销 ${rows.length} 条完成记录。`);
    } catch {
      toast.error("撤销失败，请稍后重试。");
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div className="relative mx-auto max-w-6xl overflow-hidden rounded-3xl bg-gradient-to-br from-pink-50 via-sky-50 to-emerald-50 p-6 shadow-[0_20px_80px_rgba(15,23,42,0.08)]">
      <div className="pointer-events-none absolute -left-6 top-6 text-5xl opacity-70">🐰</div>
      <div className="pointer-events-none absolute right-4 top-4 text-4xl opacity-60">🦊</div>
      <div className="pointer-events-none absolute bottom-8 left-8 text-4xl opacity-60">🐻</div>
      <div className="pointer-events-none absolute bottom-6 right-10 text-5xl opacity-70">🦄</div>

      <div className="relative z-10 space-y-4">
        <header className="rounded-2xl border border-white/80 bg-white/75 p-5 backdrop-blur">
          <h1 className="text-2xl font-semibold text-slate-800">{tr(lang, "Chinese Spec Completion History", "中文配置表完成历史记录")}</h1>
          <p className="mt-1 text-sm text-slate-600">按时间区间查看完成车架号，支持一键复制和下载。</p>
        </header>

        <section className="rounded-2xl border border-white/80 bg-white/80 p-4 shadow-sm backdrop-blur">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-sm text-slate-700">
              <div className="mb-1 font-medium">开始日期</div>
              <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="rounded-md border border-slate-300 bg-white px-3 py-2" />
            </label>
            <label className="text-sm text-slate-700">
              <div className="mb-1 font-medium">结束日期</div>
              <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="rounded-md border border-slate-300 bg-white px-3 py-2" />
            </label>
            <button
              type="button"
              onClick={() => {
                const range = getWeekRangeMondayToSunday(new Date());
                setDateFrom(range.from);
                setDateTo(range.to);
              }}
              className="inline-flex items-center gap-2 rounded-md border border-blue-300 bg-blue-50 px-3 py-2 text-sm font-medium text-blue-700 hover:bg-blue-100"
            >
              <RefreshCw className="h-4 w-4" />
              这周（周一到周日）
            </button>
            <button
              type="button"
              onClick={() => {
                const today = toDateInput(new Date());
                setDateFrom(today);
                setDateTo(today);
                toast.success("已切换到今天完成内容。");
              }}
              className="inline-flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-700 hover:bg-amber-100"
            >
              今天完成内容
            </button>

            <button type="button" onClick={onCopy} className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm hover:bg-slate-50">
              <Copy className="h-4 w-4" />
              复制车架号
            </button>
            <button type="button" onClick={onDownload} className="inline-flex items-center gap-2 rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800">
              <Download className="h-4 w-4" />
              下载车架号
            </button>
            <button
              type="button"
              onClick={() => void undoRows(selectedRows)}
              disabled={undoing || !selectedRows.length}
              className="inline-flex items-center gap-2 rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RotateCcw className="h-4 w-4" />
              批量撤销完成（{selectedRows.length}）
            </button>

            <div className="ml-auto rounded-full bg-emerald-100 px-4 py-2 text-sm font-semibold text-emerald-700 ring-1 ring-emerald-200">
              完成数量：{filteredRows.length}
            </div>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-white/80 bg-white/90 shadow-sm backdrop-blur">
          <div className="max-h-[60vh] overflow-auto">
            <table className="min-w-full text-sm">
              <thead className="sticky top-0 bg-gradient-to-r from-pink-100 to-sky-100 text-left text-slate-700">
                <tr>
                  <th className="whitespace-nowrap px-3 py-2 font-semibold">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        const next: Record<string, boolean> = {};
                        if (checked) {
                          filteredRows.forEach((row) => {
                            next[row.chassis] = true;
                          });
                        }
                        setSelectedChassis(next);
                      }}
                    />
                  </th>
                  <th className="whitespace-nowrap px-3 py-2 font-semibold">完成时间</th>
                  <th className="whitespace-nowrap px-3 py-2 font-semibold">车架号</th>
                  <th className="whitespace-nowrap px-3 py-2 font-semibold">车型</th>
                  <th className="whitespace-nowrap px-3 py-2 font-semibold">经销商</th>
                  <th className="whitespace-nowrap px-3 py-2 font-semibold">操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row) => (
                  <tr key={`${row.chassis}-${row.completedAtTs}`} className="border-t border-slate-100 odd:bg-white even:bg-sky-50/40">
                    <td className="whitespace-nowrap px-3 py-2">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedChassis[row.chassis])}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setSelectedChassis((prev) => ({ ...prev, [row.chassis]: checked }));
                        }}
                      />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{row.completedAt}</td>
                    <td className="whitespace-nowrap px-3 py-2 font-medium text-slate-900">{row.chassis}</td>
                    <td className="whitespace-nowrap px-3 py-2">{row.model || "-"}</td>
                    <td className="whitespace-nowrap px-3 py-2">{row.dealer || "-"}</td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <button
                        type="button"
                        disabled={undoing}
                        onClick={() => void undoRows([row])}
                        className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-white px-2 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        撤销完成
                      </button>
                    </td>
                  </tr>
                ))}
                {!filteredRows.length ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-8 text-center text-slate-500">当前时间区间没有完成记录。</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );

}
