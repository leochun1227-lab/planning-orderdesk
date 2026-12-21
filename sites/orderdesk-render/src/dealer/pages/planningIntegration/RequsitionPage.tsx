import { useEffect, useMemo, useRef, useState } from "react";
import { off, onValue, push, ref, remove, set, update } from "@dealer/lib/database";

import { database, subscribeToSpecPlan } from "@dealer/lib/firebase";

import type { PlanningLang } from "./i18n";
import { statusText, tr } from "./i18n";
import type { Row } from "./types";
import { getCurrentStatus } from "./vehicleStatus";
import { isAdmin as isAdminSession, loadSession } from "./auth";
import { sendRequisitionOperationEmail, type RequisitionOperationId } from "./requisitionEmail";
import { getPlanningOrderType } from "./orderType";
import type { RequisitionApprovalState as ApprovalState, RequisitionChangeProductionMode as ChangeProductionMode, RequisitionOrderCategory as OrderCategory, RequisitionPriority as Priority, RequisitionTicket as Ticket, RequisitionTicketType as TicketType } from "./requisitionTypes";
import { isApprovedFlag, isTicketFinalApproved } from "./requisitionTypes";

type ApprovedTypeFilter = TicketType | "production-unreachable";

type DomesticBatchRow = {
  chassis: string;
  requestedDate?: string;
  domesticMonthCode?: string;
};

const parseDdMmYyyyToIso = (value: string) => {
  const raw = value.trim();
  if (!raw) return "";
  const match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return "";
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const dt = new Date(year, month - 1, day);
  if (dt.getFullYear() !== year || dt.getMonth() + 1 !== month || dt.getDate() !== day) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const ticketTypeLabel = (lang: PlanningLang, ticket: Ticket) => {
  if (ticket.type === "change-production-date") {
    return tr(lang, "Change Production Date", "更改生产日期");
  }
  if (ticket.type === "order-cancel") return tr(lang, "Order Cancel", "订单取消");
  if (ticket.type === "batch-delete") return tr(lang, "Batch Delete", "批量删除");
  return tr(lang, "After Signed Off Change", "签字后更改");
};

const signedChangeDescription = (lang: PlanningLang, ticket: Ticket) => {
  const base = ticket.description?.trim() || tr(lang, "-", "-");
  if (ticket.type !== "after-signed-off-change") return base;
  const suffix = tr(lang, "Signed-off change: waiting for SpecPlan v2 (new config table).", "签字后更改：等待 SpecPlan v2（新配置表）。");
  return `${base}\n${suffix}`;
};

const buildSpecPlanV2Map = (raw: unknown) => {
  const map: Record<string, boolean> = {};
  const pushEntry = (chassisRaw: unknown, payload: unknown) => {
    const chassis = normalize(chassisRaw);
    if (!chassis || !payload || typeof payload !== "object") return;
    const val = payload as Record<string, unknown>;
    const hasV2 = Boolean(val.v2 && typeof val.v2 === "object");
    if (hasV2) map[chassis] = true;
  };

  if (Array.isArray(raw)) {
    raw.forEach((item) => {
      if (!item || typeof item !== "object") return;
      const obj = item as Record<string, unknown>;
      pushEntry(obj.Chassis ?? obj.chassis, obj);
    });
    return map;
  }

  if (raw && typeof raw === "object") {
    Object.entries(raw as Record<string, unknown>).forEach(([key, value]) => {
      if (!value || typeof value !== "object") return;
      const obj = value as Record<string, unknown>;
      pushEntry(obj.Chassis ?? key, obj);
    });
  }

  return map;
};

const normalize = (value: unknown) => String(value ?? "").trim().toUpperCase();
const displayValue = (value: unknown) => String(value ?? "").trim();
const pickScheduleField = (schedule: Record<string, any> | undefined, keys: string[]) => {
  for (const key of keys) {
    const value = displayValue(schedule?.[key]);
    if (value) return value;
  }
  return "";
};


const isCurrentFactoryMelbourne = (ticket: Ticket) => {
  const factory = String((ticket as Ticket & { currentfactory?: unknown }).currentfactory ?? "").trim().toLowerCase();
  return factory === "melbourne";
};

const resolveAustraliaDate = (ticket: Ticket) => {
  const requestedDate = String(ticket.requestedDate ?? "").trim();
  if (requestedDate) return requestedDate;
  const domesticMonthCode = String(ticket.domesticMonthCode ?? "").trim();
  if (!domesticMonthCode) return "";

  const isoLike = domesticMonthCode.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoLike) return domesticMonthCode;

  const ddmmyyyy = parseDdMmYyyyToIso(domesticMonthCode);
  if (ddmmyyyy) return ddmmyyyy;

  const yyyymmdd = domesticMonthCode.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (yyyymmdd) {
    const year = Number(yyyymmdd[1]);
    const month = Number(yyyymmdd[2]);
    const day = Number(yyyymmdd[3]);
    const dt = new Date(year, month - 1, day);
    if (dt.getFullYear() === year && dt.getMonth() + 1 === month && dt.getDate() === day) {
      return `${yyyymmdd[1]}-${yyyymmdd[2]}-${yyyymmdd[3]}`;
    }
  }

  return "";
};

const formatDateMinusDays = (isoDate: string | undefined, days: number) => {
  if (!isoDate) return "-";
  const dt = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return "-";
  dt.setDate(dt.getDate() - days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
};

const buildDomesticMonthCode = (year: number, month: number, seq: string) => {
  const safeSeq = seq.replace(/\D/g, "").slice(0, 3).padStart(3, "0");
  return `${year}${String(month).padStart(2, "0")}${safeSeq}`;
};

const parseDomesticBatchRows = (input: string, defaultYear: number, defaultMonth: number, defaultSeq: string): DomesticBatchRow[] => {
  return input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const cols = line.split(/[\t,]/).map((x) => x.trim());
      const chassis = normalize(cols[0]);
      if (!chassis) return null;

      const requestedDate = parseDdMmYyyyToIso(cols[1] || "");
      const monthCode = cols[2] || "";
      const row: DomesticBatchRow = { chassis };

      if (requestedDate) row.requestedDate = requestedDate;
      if (monthCode) {
        row.domesticMonthCode = monthCode;
      } else if (!requestedDate) {
        row.domesticMonthCode = buildDomesticMonthCode(defaultYear, defaultMonth, defaultSeq);
      }
      return row;
    })
    .filter((x): x is DomesticBatchRow => Boolean(x));
};

// All sibling writes must settle before a batch becomes actionable again.
const saveBatch = async (jobs: Promise<void>[]) => {
  const results = await Promise.allSettled(jobs);
  const failed = results.find((job) => job.status === "rejected");
  if (failed) throw failed.reason;
};

export default function RequsitionPage({ rows, lang, pageMode }: { rows: Row[]; lang: PlanningLang; pageMode: "request" | "status" }) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const rowsByChassis = useMemo(() => new Map(rows.map((row) => [normalize(row.chassis), row])), [rows]);
  const [signedChangeV2ByChassis, setSignedChangeV2ByChassis] = useState<Record<string, boolean>>({});
  const [canDeleteTickets, setCanDeleteTickets] = useState(false);
  const [ticketsLoaded, setTicketsLoaded] = useState(false);

  const [newType, setNewType] = useState<TicketType | "">("change-production-date");
  const [changeMode, setChangeMode] = useState<ChangeProductionMode>("australia-date");

  const [cpdChassis, setCpdChassis] = useState("");
  const [cpdDate, setCpdDate] = useState("");
  const [cpdPriority, setCpdPriority] = useState<Priority>("normal");
  const [domesticYear, setDomesticYear] = useState<number>(new Date().getFullYear());
  const [domesticMonth, setDomesticMonth] = useState<number>(new Date().getMonth() + 1);
  const [domesticSequence, setDomesticSequence] = useState("001");
  const [domesticBatchText, setDomesticBatchText] = useState("");
  const [expediteBatchText, setExpediteBatchText] = useState("");

  const [ascChassis, setAscChassis] = useState("");
  const [ascDesc, setAscDesc] = useState("");
  const [cancelBatchText, setCancelBatchText] = useState("");
  const [batchDeleteText, setBatchDeleteText] = useState("");
  const [batchDeleteReason, setBatchDeleteReason] = useState("");
  const [statusSearch, setStatusSearch] = useState("");
  const [pendingApprovalFilter, setPendingApprovalFilter] = useState<"all" | "production" | "technical">("all");
  const [approvedTypeFilter, setApprovedTypeFilter] = useState<ApprovedTypeFilter>("change-production-date");
  const [earliestDepartureByTicket, setEarliestDepartureByTicket] = useState<Record<string, string>>({});
  const [selectedPendingIds, setSelectedPendingIds] = useState<Record<string, boolean>>({});
  const [isBatchApproving, setIsBatchApproving] = useState(false);
  const [pendingPage, setPendingPage] = useState(1);
  const [approvedPage, setApprovedPage] = useState(1);
  const pageSize = 50;
  const session = loadSession();
  const canWrite = session?.canWrite === true;
  const currentUser = session?.username || "unknown";
  const canMarkProductionUnreachable = session?.type === "admin" || session?.canMarkProductionUnreachable !== false;
  const isAdminUser = canDeleteTickets;

  const [writeFailed, setWriteFailed] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const [emailFailed, setEmailFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const runAction = async (action: () => Promise<void>) => {
    if (saving || !canWrite) return;
    setSaving(true);
    setWriteFailed(false);
    try {
      await action();
    } catch {
      setWriteFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const fireEmail = async (operationId: RequisitionOperationId, ticket: Ticket) => {
    try {
      await sendRequisitionOperationEmail({
        operationId,
        ticket,
        actor: currentUser,
        pageSource: pageMode === "request" ? "/requsition-request" : "/requsition-status",
      });
    } catch {
      setEmailFailed(true);
    }
  };

  useEffect(() => {
    setCanDeleteTickets(isAdminSession(loadSession()));
  }, []);

  useEffect(() => {
    const unsubSpecPlan = subscribeToSpecPlan((data) => {
      setSignedChangeV2ByChassis(buildSpecPlanV2Map(data));
    });
    return () => {
      unsubSpecPlan?.();
    };
  }, []);

  useEffect(() => {
    const r = ref(database, "mes/requisitionTickets");
    const handler = (snap: any) => {
      const val = snap.val() || {};
      const list: Ticket[] = Object.entries(val)
        .map(([id, item]: any) => ({ ...(item || {}), id }))
        .filter((ticket) => !ticket.deleted)
        .sort((a, b) => b.createdAt - a.createdAt);
      setTickets(list);
      setTicketsLoaded(true);
    };
    onValue(r, handler);
    return () => off(r, "value", handler);
  }, []);

  const resetNewForm = () => {
    setNewType("change-production-date");
    setChangeMode("australia-date");
    setCpdChassis("");
    setCpdDate("");
    setCpdPriority("normal");
    setDomesticSequence("001");
    setDomesticBatchText("");
    setExpediteBatchText("");
    setAscChassis("");
    setAscDesc("");
    setCancelBatchText("");
    setBatchDeleteText("");
    setBatchDeleteReason("");
  };

  const resolveOrderCategoryFromCustomer = (customerName: string): OrderCategory => {
    return getPlanningOrderType(customerName) === "stock" ? "management-order" : "customer-order";
  };

  const resolveChassisOrderInfo = (chassisRaw: string) => {
    const chassis = normalize(chassisRaw);
    const schedule = rowsByChassis.get(chassis)?.schedule;
    const customerName = pickScheduleField(schedule, ["Customer", "customer", "Customer Name", "customerName", "Bill-to Customer", "Bill To Customer"]);
    const orderCategory = resolveOrderCategoryFromCustomer(customerName);
    return { customerName, orderCategory };
  };

  const orderCategoryLabel = (category?: OrderCategory) => {
    if (category === "customer-order") return tr(lang, "Customer Order", "客户订单");
    if (category === "management-order") return tr(lang, "Management Order", "管理订单");
    return "-";
  };

  const priorityLabel = (priority?: Priority) => {
    if (priority === "urgent") return tr(lang, "Urgent", "紧急");
    if (priority === "important") return tr(lang, "Important", "重要");
    return tr(lang, "Normal", "普通");
  };

  const cpdOrderInfo = useMemo(() => resolveChassisOrderInfo(cpdChassis), [cpdChassis, rowsByChassis]);

  const submitAustraliaProductionDate = async () => {
    if (!cpdChassis.trim() || !cpdDate) return;
    const p = push(ref(database, "mes/requisitionTickets"));
    const payload = {
      id: p.key || "",
      type: "change-production-date" as TicketType,
      changeMode: "australia-date" as ChangeProductionMode,
      chassis: cpdChassis.trim().toUpperCase(),
      requestedDate: cpdDate,
      ...resolveChassisOrderInfo(cpdChassis),
      priority: cpdPriority,
      approvals: { productionApproved: false },
      createdAt: Date.now(),
    };
    await set(p, {
      type: payload.type,
      changeMode: payload.changeMode,
      chassis: payload.chassis,
      requestedDate: payload.requestedDate,
      customerName: payload.customerName,
      orderCategory: payload.orderCategory,
      priority: payload.priority,
      approvals: payload.approvals,
      createdAt: payload.createdAt,
    });
    void fireEmail("request_submit_au_date", payload);
    resetNewForm();
  };

  const submitDomesticProductionMonth = async () => {
    const rows = parseDomesticBatchRows(domesticBatchText, domesticYear, domesticMonth, domesticSequence);
    const fallbackCode = buildDomesticMonthCode(domesticYear, domesticMonth, domesticSequence);

    if (rows.length === 0) {
      if (!cpdChassis.trim()) return;
      const p = push(ref(database, "mes/requisitionTickets"));
      const payload = {
        id: p.key || "",
        type: "change-production-date" as TicketType,
        changeMode: "domestic-month" as ChangeProductionMode,
        chassis: cpdChassis.trim().toUpperCase(),
        domesticMonthCode: fallbackCode,
        ...resolveChassisOrderInfo(cpdChassis),
        priority: cpdPriority,
        approvals: { productionApproved: false },
        createdAt: Date.now(),
      };
      await set(p, {
        type: payload.type,
        changeMode: payload.changeMode,
        chassis: payload.chassis,
        domesticMonthCode: payload.domesticMonthCode,
        customerName: payload.customerName,
        orderCategory: payload.orderCategory,
        priority: payload.priority,
        approvals: payload.approvals,
        createdAt: payload.createdAt,
      });
      void fireEmail("request_submit_domestic_month", payload);
      resetNewForm();
      return;
    }

    await saveBatch(rows.map(async (row) => {
      const p = push(ref(database, "mes/requisitionTickets"));
      const payload = {
        id: p.key || "",
        type: "change-production-date" as TicketType,
        changeMode: "domestic-month" as ChangeProductionMode,
        chassis: row.chassis,
        requestedDate: row.requestedDate || "",
        domesticMonthCode: row.domesticMonthCode || fallbackCode,
        ...resolveChassisOrderInfo(row.chassis),
        priority: cpdPriority,
        approvals: { productionApproved: false },
        createdAt: Date.now(),
      };
      await set(p, {
        type: payload.type,
        changeMode: payload.changeMode,
        chassis: payload.chassis,
        requestedDate: payload.requestedDate,
        domesticMonthCode: payload.domesticMonthCode,
        customerName: payload.customerName,
        orderCategory: payload.orderCategory,
        priority: payload.priority,
        approvals: payload.approvals,
        createdAt: payload.createdAt,
      });
      void fireEmail("request_submit_domestic_month", payload);
    }));

    resetNewForm();
  };

  const submitExpediteTickets = async () => {
    const chassisList = expediteBatchText
      .split(/\r?\n/)
      .map((line) => normalize(line))
      .filter(Boolean);
    if (chassisList.length === 0) return;

    await saveBatch(chassisList.map(async (chassis) => {
      const p = push(ref(database, "mes/requisitionTickets"));
      await set(p, {
        type: "change-production-date",
        changeMode: "expedite",
        chassis,
        description: tr(lang, "Urgent vehicle, complete ASAP", "加急车，尽快完成"),
        ...resolveChassisOrderInfo(chassis),
        priority: "urgent",
        approvals: { productionApproved: false },
        createdAt: Date.now(),
      });
    }));
    resetNewForm();
  };

  const submitAfterSigned = async () => {
    if (!ascChassis.trim()) return;
    const chassis = ascChassis.trim().toUpperCase();

    const p = push(ref(database, "mes/requisitionTickets"));
    const payload = {
      id: p.key || "",
      type: "after-signed-off-change" as TicketType,
      chassis,
      description: ascDesc,
      specUrl: "",
      planUrl: "",
      approvals: { techApproved: false, productionApproved: false },
      createdAt: Date.now(),
    };
    await set(p, {
      type: payload.type,
      chassis: payload.chassis,
      description: payload.description,
      specUrl: payload.specUrl,
      planUrl: payload.planUrl,
      approvals: payload.approvals,
      createdAt: payload.createdAt,
    });
    void fireEmail("request_submit_after_signed_change", payload);

    resetNewForm();
  };

  const submitBatchDelete = async () => {
    const chassisList = batchDeleteText
      .split(/\r?\n/)
      .map((line) => normalize(line))
      .filter(Boolean);
    const reason = batchDeleteReason.trim();
    if (chassisList.length === 0 || !reason) return;
    const batchGroupId = `batch-delete-${Date.now()}`;

    await saveBatch(chassisList.map(async (chassis) => {
      const p = push(ref(database, "mes/requisitionTickets"));
      await set(p, {
        type: "batch-delete",
        batchGroupId,
        batchDeleteReason: reason,
        chassis,
        description: reason,
        ...resolveChassisOrderInfo(chassis),
        approvals: { productionApproved: false },
        createdAt: Date.now(),
      });
    }));
    resetNewForm();
  };

  const submitOrderCancel = async () => {
    const chassisList = cancelBatchText
      .split(/\r?\n/)
      .map((line) => normalize(line))
      .filter(Boolean);
    if (chassisList.length === 0) return;

    await saveBatch(chassisList.map(async (chassis) => {
      const p = push(ref(database, "mes/requisitionTickets"));
      await set(p, {
        type: "order-cancel",
        chassis,
        description: tr(lang, "Order pending cancellation", "订单待取消"),
        approvals: { productionApproved: false },
        createdAt: Date.now(),
      });
    }));
    resetNewForm();
  };

  const updateApproval = async (id: string, current: Ticket, patch: Partial<ApprovalState>, ticketPatch?: Partial<Ticket>) => {
    const next: Ticket = { ...current, ...(ticketPatch || {}), approvals: { ...(current.approvals || {}), ...patch } };
    // Preserve any approval from another operator and any documents attached since this read.
    const changes = Object.fromEntries(Object.entries(patch).map(([key, value]) => [`approvals/${key}`, value]));
    await update(ref(database, `mes/requisitionTickets/${id}`), { ...changes, ...ticketPatch });
    if (patch.techApproved && current.type === "after-signed-off-change") {
      void fireEmail("status_approve_tech", next);
      return;
    }
    if (patch.productionApproved && current.type === "change-production-date") {
      void fireEmail("status_approve_production_change_date", next);
      return;
    }
    if (patch.productionApproved && current.type === "after-signed-off-change") {
      void fireEmail("status_approve_production_after_signed", next);
      return;
    }
    if (patch.productionUnreachable && current.type === "change-production-date") {
      void fireEmail("status_production_unreachable", next);
    }
  };

  const deleteTicket = async (id: string) => {
    if (!canDeleteTickets) return;
    await remove(ref(database, `mes/requisitionTickets/${id}`));
  };

  const updateAdminChecklist = async (
    id: string,
    patch: Partial<NonNullable<Ticket["adminChecklist"]>>,
  ) => {
    if (!isAdminUser || !canWrite) return;
    const nextChecklist = {
      ...patch,
      updatedAt: Date.now(),
      updatedBy: currentUser,
    };
    await update(ref(database, `mes/requisitionTickets/${id}/adminChecklist`), nextChecklist);
  };

  // Serialize remarks to keep a slower save from overwriting later typing.
  const comments = useRef(Promise.resolve());
  const saveComment = (id: string, comment: string) => {
    comments.current = comments.current
      .then(() => updateAdminChecklist(id, { comment }))
      .catch(() => setWriteFailed(true));
  };

  const visibleTickets = useMemo(() => {
    if (pageMode !== "status") return tickets;
    return tickets.filter((ticket) => !isCurrentFactoryMelbourne(ticket));
  }, [pageMode, tickets]);
  const pendingTickets = useMemo(() => visibleTickets.filter((t) => !isTicketFinalApproved(t)), [visibleTickets]);
  const approvedTickets = useMemo(() => visibleTickets.filter((t) => isTicketFinalApproved(t)), [visibleTickets]);
  const searchKeyword = statusSearch.trim().toUpperCase();
  const filteredPendingTickets = useMemo(
    () => (searchKeyword ? pendingTickets.filter((t) => normalize(t.chassis).includes(searchKeyword)) : pendingTickets),
    [pendingTickets, searchKeyword],
  );
  const pendingNeedProductionApproval = useMemo(
    () => filteredPendingTickets.filter((t) => !isApprovedFlag(t.approvals?.productionApproved) && !isApprovedFlag(t.approvals?.productionUnreachable)),
    [filteredPendingTickets],
  );
  const pendingNeedTechnicalApproval = useMemo(
    () => filteredPendingTickets.filter((t) => t.type === "after-signed-off-change" && !isApprovedFlag(t.approvals?.techApproved)),
    [filteredPendingTickets],
  );
  const pendingTicketsByFilter = useMemo(() => {
    if (pendingApprovalFilter === "production") return pendingNeedProductionApproval;
    if (pendingApprovalFilter === "technical") return pendingNeedTechnicalApproval;
    return filteredPendingTickets;
  }, [filteredPendingTickets, pendingApprovalFilter, pendingNeedProductionApproval, pendingNeedTechnicalApproval]);
  const filteredApprovedTickets = useMemo(
    () => (searchKeyword ? approvedTickets.filter((t) => normalize(t.chassis).includes(searchKeyword)) : approvedTickets),
    [approvedTickets, searchKeyword],
  );
  const productionUnreachableTickets = useMemo(
    () => filteredApprovedTickets.filter((ticket) => isApprovedFlag(ticket.approvals?.productionUnreachable)),
    [filteredApprovedTickets],
  );
  const filteredApprovedTicketsByType = useMemo(() => {
    if (approvedTypeFilter === "production-unreachable") return productionUnreachableTickets;
    return filteredApprovedTickets.filter((ticket) => ticket.type === approvedTypeFilter);
  }, [approvedTypeFilter, filteredApprovedTickets, productionUnreachableTickets]);
  const pendingTotalPages = Math.max(1, Math.ceil(pendingTicketsByFilter.length / pageSize));
  const approvedTotalPages = Math.max(1, Math.ceil(filteredApprovedTicketsByType.length / pageSize));
  const pendingPageSafe = Math.min(pendingPage, pendingTotalPages);
  const approvedPageSafe = Math.min(approvedPage, approvedTotalPages);
  const pendingPageTickets = useMemo(() => {
    const start = (pendingPageSafe - 1) * pageSize;
    return pendingTicketsByFilter.slice(start, start + pageSize);
  }, [pendingPageSafe, pendingTicketsByFilter]);
  const approvedPageTickets = useMemo(() => {
    const start = (approvedPageSafe - 1) * pageSize;
    return filteredApprovedTicketsByType.slice(start, start + pageSize);
  }, [approvedPageSafe, filteredApprovedTicketsByType]);

  useEffect(() => {
    setPendingPage(1);
  }, [statusSearch, pendingApprovalFilter]);

  useEffect(() => {
    setApprovedPage(1);
  }, [statusSearch, approvedTypeFilter]);

  const isLoading = !ticketsLoaded;
  const batchApprovablePendingTickets = pendingNeedProductionApproval;
  const selectedBatchPendingTickets = useMemo(
    () => batchApprovablePendingTickets.filter((t) => selectedPendingIds[t.id]),
    [batchApprovablePendingTickets, selectedPendingIds],
  );
  const areAllBatchPendingSelected = batchApprovablePendingTickets.length > 0 && selectedBatchPendingTickets.length === batchApprovablePendingTickets.length;

  const buildTicketExportRows = (list: Ticket[]) => {
    return list.map((ticket) => {
      const ch = normalize(ticket.chassis);
      const row = rowsByChassis.get(ch);
      const resolvedOrderInfo = resolveChassisOrderInfo(ticket.chassis);
      const exportCustomerName = ticket.customerName || resolvedOrderInfo.customerName || "-";
      const exportOrderCategory = resolvedOrderInfo.customerName ? resolvedOrderInfo.orderCategory : (ticket.orderCategory || resolvedOrderInfo.orderCategory);
      const status = row ? getCurrentStatus(row.schedule, row.dateTrack) : "-";
      const reqDate = ticket.createdAt ? new Date(ticket.createdAt).toLocaleDateString("en-GB") : "-";
      const resolvedAustraliaDate = resolveAustraliaDate(ticket);
      const hasAustraliaDate = Boolean(resolvedAustraliaDate);
      const displayAustraliaDate = hasAustraliaDate ? resolvedAustraliaDate : "-";
      const domesticShipmentDate = hasAustraliaDate ? formatDateMinusDays(resolvedAustraliaDate, 40) : "-";
      const isExpedite = ticket.type === "change-production-date" && ticket.changeMode === "expedite";
      return {
        类型: ticketTypeLabel("zh", ticket),
        底盘号: ticket.chassis,
        客户: exportCustomerName,
        订单类型: orderCategoryLabel(exportOrderCategory),
        重要程度: priorityLabel(ticket.priority),
        需求申请日期: reqDate,
        当前状态: statusText("zh", status),
        申请澳洲生产日期: isExpedite ? "加急车，尽快完成" : displayAustraliaDate,
        国内发货时间: isExpedite ? "加急车，尽快完成" : domesticShipmentDate,
        生产处理结果: isApprovedFlag(ticket.approvals?.productionUnreachable) ? "生产无法达到" : (isApprovedFlag(ticket.approvals?.productionApproved) ? "生产已批准" : "-"),
        最早离港时间: ticket.earliestDepartureDate || "-",
        描述: signedChangeDescription("zh", ticket),
      };
    });
  };

  const downloadTickets = async (list: Ticket[], mode: "approved" | "pending") => {
    if (list.length === 0) return;
    setExportFailed(false);
    try {
      const { Workbook } = await import("exceljs");
      const rows = buildTicketExportRows(list);
      const wb = new Workbook();
      const ws = wb.addWorksheet(`${mode}_tickets`);
      ws.columns = Object.keys(rows[0]).map((header) => ({ header, key: header, width: header === "描述" ? 45 : 20 }));
      ws.addRows(rows);
      const buffer = await wb.xlsx.writeBuffer();
      const url = URL.createObjectURL(new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
      const stamp = new Date().toISOString().slice(0, 10);
      const suffix = mode === "approved" ? approvedTypeFilter : "all";
      const link = document.createElement("a");
      link.href = url;
      link.download = `requisition_${mode}_${suffix}_${stamp}.xlsx`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch {
      setExportFailed(true);
    }
  };

  const toggleSelectAllPending = (checked: boolean) => {
    if (!checked) {
      setSelectedPendingIds({});
      return;
    }
    const next: Record<string, boolean> = {};
    batchApprovablePendingTickets.forEach((ticket) => {
      next[ticket.id] = true;
    });
    setSelectedPendingIds(next);
  };

  const batchApproveDeleteGroup = async (groupId: string) => {
    const groupTickets = pendingNeedProductionApproval.filter((ticket) => ticket.type === "batch-delete" && ticket.batchGroupId === groupId);
    if (groupTickets.length === 0) return;
    await saveBatch(groupTickets.map((ticket) => updateApproval(ticket.id, ticket, { productionApproved: true, productionUnreachable: false }, { earliestDepartureDate: "" })));
  };

  const batchApprovePending = async () => {
    if (selectedBatchPendingTickets.length === 0 || isBatchApproving) return;
    setIsBatchApproving(true);
    try {
      await saveBatch(
        selectedBatchPendingTickets.map(async (ticket) => updateApproval(ticket.id, ticket, { productionApproved: true, productionUnreachable: false }, { earliestDepartureDate: "" })),
      );
      setSelectedPendingIds({});
    } finally {
      setIsBatchApproving(false);
    }
  };

  const renderRows = (list: Ticket[], options?: { mergeExpediteColumns?: boolean; showAdminChecklist?: boolean; showBatchSelect?: boolean }) => {
    const mergeExpediteColumns = Boolean(options?.mergeExpediteColumns);
    const showAdminChecklist = Boolean(options?.showAdminChecklist);
    const showBatchSelect = Boolean(options?.showBatchSelect);
    if (list.length === 0) {
      return (
        <tr>
          <td colSpan={showBatchSelect ? 15 : 14} className="px-4 py-10 text-center text-slate-500">{tr(lang, "No tickets", "暂无 ticket")}</td>
        </tr>
      );
    }

    return list.map((t) => {
      const ch = normalize(t.chassis);
      const row = rowsByChassis.get(ch);
      const resolvedOrderInfo = resolveChassisOrderInfo(t.chassis);
      const rowCustomer = t.customerName || resolvedOrderInfo.customerName || "-";
      const rowOrderCategory = resolvedOrderInfo.customerName ? resolvedOrderInfo.orderCategory : (t.orderCategory || resolvedOrderInfo.orderCategory);
      const status = row ? getCurrentStatus(row.schedule, row.dateTrack) : "-";
      const reqDate = t.createdAt ? new Date(t.createdAt).toLocaleDateString("en-GB") : "-";
      const techDone = isApprovedFlag(t.approvals?.techApproved);
      const prodDone = isApprovedFlag(t.approvals?.productionApproved);
      const prodUnreachable = isApprovedFlag(t.approvals?.productionUnreachable);
      const productionHandled = prodDone || prodUnreachable;
      const canSetProductionUnreachable = t.type === "change-production-date" && !isTicketFinalApproved(t) && canMarkProductionUnreachable;
      const resolvedAustraliaDate = resolveAustraliaDate(t);
      const hasAustraliaDate = Boolean(resolvedAustraliaDate);
      const displayAustraliaDate = hasAustraliaDate ? resolvedAustraliaDate : "-";
      const domesticShipmentDate = hasAustraliaDate ? formatDateMinusDays(resolvedAustraliaDate, 40) : "-";
      const isExpedite = t.type === "change-production-date" && t.changeMode === "expedite";
      const signedChangeHasV2 = t.type === "after-signed-off-change" && Boolean(signedChangeV2ByChassis[ch]);
      const signedChangeTableNote = signedChangeHasV2
        ? tr(lang, "New config table received", "新配置表已收到")
        : tr(lang, "Waiting for SpecPlan v2", "等待新配置表（SpecPlan v2）");
      const adminChecklist = t.adminChecklist || {};
      const earliestDepartureValue = earliestDepartureByTicket[t.id] ?? t.earliestDepartureDate ?? "";
      const isPendingBatchApprovable = !prodDone && !prodUnreachable;

      return (
        <tr key={t.id} className={`border-t align-top ${t.type === "after-signed-off-change" ? "border-indigo-100 bg-indigo-50/40" : "border-amber-100 bg-amber-50/40"}`}>
          {showBatchSelect ? (
            <td className="px-3 py-2">
              <input
                type="checkbox"
                checked={Boolean(selectedPendingIds[t.id])}
                disabled={!canWrite || !isPendingBatchApprovable}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSelectedPendingIds((prev) => {
                    if (!checked) {
                      const { [t.id]: _removed, ...rest } = prev;
                      return rest;
                    }
                    return { ...prev, [t.id]: true };
                  });
                }}
              />
            </td>
          ) : null}
          <td className="px-3 py-2">{ticketTypeLabel(lang, t)}</td>
          <td className="px-3 py-2 font-medium">{t.chassis}</td>
          <td className="px-3 py-2">{rowCustomer}</td>
          <td className="px-3 py-2">{orderCategoryLabel(rowOrderCategory)}</td>
          <td className="px-3 py-2">{priorityLabel(t.priority)}</td>
          <td className="px-3 py-2">{reqDate}</td>
          <td className="px-3 py-2">{statusText(lang, status)}</td>
          {isExpedite && mergeExpediteColumns ? (
            <td colSpan={2} className="px-3 py-2 font-medium text-rose-600">{tr(lang, "Urgent vehicle, complete ASAP", "加急车，尽快完成")}</td>
          ) : (
            <>
              <td className="px-3 py-2">{displayAustraliaDate}</td>
              <td className="px-3 py-2">{domesticShipmentDate}</td>
            </>
          )}
          <td className="px-3 py-2">
            <div className="text-xs text-slate-600">
              {prodUnreachable ? tr(lang, "Production Unreachable", "生产无法达到") : (prodDone ? tr(lang, "Production Approved", "生产已批准") : tr(lang, "Pending", "待处理"))}
            </div>
          </td>
          <td className="px-3 py-2">
            {t.type === "change-production-date" ? (t.earliestDepartureDate || "-") : "-"}
          </td>
          <td className="px-3 py-2">
            {t.type === "after-signed-off-change" ? (
              <div className="space-y-1">
                <div className="max-w-[420px] whitespace-pre-wrap break-words">{signedChangeDescription(lang, t)}</div>
                <div className={`text-xs font-medium ${signedChangeHasV2 ? "text-rose-600" : "text-amber-700"}`}>{signedChangeTableNote}</div>
              </div>
            ) : (
              <div className="max-w-[420px] whitespace-pre-wrap break-words">{signedChangeDescription(lang, t)}</div>
            )}
            {t.type === "batch-delete" && t.batchGroupId ? (
              <div className="mt-1 text-xs text-rose-700">{tr(lang, "Delete batch", "删除批次")}: {t.batchGroupId}</div>
            ) : null}
          </td>
          <td className="px-3 py-2">
            {t.type === "after-signed-off-change"
              ? (signedChangeHasV2 ? tr(lang, "V2 received", "已收到新配置表") : tr(lang, "Waiting for v2", "等待新配置表"))
              : "-"}
          </td>
          <td className="px-3 py-2">
            <fieldset disabled={!canWrite} className="m-0 border-0 p-0">
            {t.type === "batch-delete" && t.batchGroupId && !productionHandled ? (
              <button type="button" onClick={() => void runAction(() => batchApproveDeleteGroup(t.batchGroupId || ""))} className="mb-2 rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100">
                {tr(lang, "Approve Whole Delete Batch", "整批删除批准")}
              </button>
            ) : null}
            {t.type === "after-signed-off-change" ? (
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={techDone} onClick={() => void runAction(() => updateApproval(t.id, t, { techApproved: true }))} className="rounded border px-3 py-2 text-sm font-medium disabled:opacity-40">
                  {techDone ? tr(lang, "Tech Approved", "技术部已批准") : tr(lang, "Tech Approve", "技术部批准")}
                </button>
                <button type="button" disabled={productionHandled} onClick={() => void runAction(() => updateApproval(t.id, t, { productionApproved: true, productionUnreachable: false }, { earliestDepartureDate: "" }))} className="rounded border px-3 py-2 text-sm font-medium disabled:opacity-40">
                  {prodDone ? tr(lang, "Longtree Approved", "Longtree 生产已批准") : tr(lang, "Longtree Approve", "Longtree 生产批准")}
                </button>
                {canDeleteTickets ? (
                  <button type="button" onClick={() => void runAction(() => deleteTicket(t.id))} className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100">
                    {tr(lang, "Delete", "删除")}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={productionHandled} onClick={() => void runAction(() => updateApproval(t.id, t, { productionApproved: true, productionUnreachable: false }, { earliestDepartureDate: "" }))} className="rounded border px-3 py-2 text-sm font-medium disabled:opacity-40">
                  {prodDone ? tr(lang, "Production Approved", "生产已批准") : tr(lang, "Production Approve", "生产批准")}
                </button>
                {canSetProductionUnreachable ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="date"
                      value={earliestDepartureValue}
                      onChange={(e) => setEarliestDepartureByTicket((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      className="rounded border border-slate-300 px-2 py-1.5 text-xs"
                    />
                    <button type="button" disabled={productionHandled || !earliestDepartureValue} onClick={() => void runAction(() => updateApproval(t.id, t, { productionApproved: false, productionUnreachable: true }, { earliestDepartureDate: earliestDepartureValue }))} className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800 disabled:opacity-40">
                      {tr(lang, "Production Unreachable", "生产无法达到")}
                    </button>
                  </div>
                ) : null}
                {canDeleteTickets ? (
                  <button type="button" onClick={() => void runAction(() => deleteTicket(t.id))} className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100">
                    {tr(lang, "Delete", "删除")}
                  </button>
                ) : null}
              </div>
            )}
            {showAdminChecklist && isAdminUser ? (
              <div className="mt-3 space-y-2 rounded-md border border-slate-200 bg-slate-50 p-2">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void runAction(() => updateAdminChecklist(t.id, { adminFeeAdded: !adminChecklist.adminFeeAdded }))}
                    className={`rounded border px-2.5 py-1 text-xs font-medium ${adminChecklist.adminFeeAdded ? "border-emerald-300 bg-emerald-50 text-emerald-700" : "border-slate-300 bg-white text-slate-700"}`}
                  >
                    {tr(lang, "Admin Fee Added", "Admin Fee已加")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void runAction(() => updateAdminChecklist(t.id, { bomUpdated: !adminChecklist.bomUpdated }))}
                    className={`rounded border px-2.5 py-1 text-xs font-medium ${adminChecklist.bomUpdated ? "border-emerald-300 bg-emerald-50 text-emerald-700" : "border-slate-300 bg-white text-slate-700"}`}
                  >
                    {tr(lang, "BoM Updated", "BoM修改已完成")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void runAction(() => updateAdminChecklist(t.id, { specialRequestChecked: !adminChecklist.specialRequestChecked }))}
                    className={`rounded border px-2.5 py-1 text-xs font-medium ${adminChecklist.specialRequestChecked ? "border-emerald-300 bg-emerald-50 text-emerald-700" : "border-slate-300 bg-white text-slate-700"}`}
                  >
                    {tr(lang, "Special Request Checked", "Special Request Check")}
                  </button>
                </div>
                <textarea
                  defaultValue={adminChecklist.comment || ""}
                  onChange={(e) => saveComment(t.id, e.currentTarget.value)}
                  className="h-20 w-full rounded border border-slate-300 px-2 py-1.5 text-xs"
                  placeholder={tr(lang, "Admin comment (auto saved)", "管理员备注（自动保存）")}
                />
              </div>
            ) : null}
            </fieldset>
          </td>
        </tr>
      );
    });
  };

  return (
    <>
      {exportFailed && <div role="alert" className="mb-3 text-rose-900">{tr(lang, "Export failed. Please retry.", "导出失败，请重试。")}</div>}
      {writeFailed && (
        <div role="alert" className="mb-3 rounded-lg border border-rose-300 bg-rose-50 p-3 text-rose-900">
          {tr(lang, "Some changes could not be confirmed. Check the ticket list before retrying.", "部分操作未能确认保存。请先核对请求列表，再重试未保存的项目。")}
        </div>
      )}
      {emailFailed && (
        <div role="alert" className="mb-3 flex justify-between rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">
          {tr(lang, "A ticket was saved but its notification failed. Check the email settings. Do not resubmit.", "请求已保存，但邮件通知发送失败。请检查邮件配置，无需重复提交。")}
          <button type="button" onClick={() => setEmailFailed(false)}>{tr(lang, "Dismiss", "关闭")}</button>
        </div>
      )}
      <fieldset disabled={saving || (pageMode === "request" && !canWrite)} aria-busy={saving} className="m-0 min-w-0 border-0 p-0 disabled:opacity-70">
      <div className="mb-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-2xl font-semibold">{pageMode === "request" ? tr(lang, "Requisition Request", "计划请求 - 请求页") : tr(lang, "Requisition Status", "计划请求 - 待处理+已批准")}</h2>
        </div>
      </div>

      {isLoading ? (
        <div className="flex min-h-[220px] items-center justify-center rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="h-10 w-10 animate-spin rounded-full border-4 border-slate-200 border-t-slate-700" />
        </div>
      ) : null}

      {!isLoading && pageMode === "request" ? (
        <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="mb-3 text-sm font-semibold">{tr(lang, "Add ticket", "添加 ticket")}</div>
          <div className="grid gap-3 md:grid-cols-2">
            <button type="button" onClick={() => setNewType("change-production-date")} className={`rounded border px-3 py-2 text-left text-sm ${newType === "change-production-date" ? "border-slate-800 bg-slate-100" : "border-slate-300"}`}>
              {tr(lang, "Change Production Date", "更改生产日期")}
            </button>
            <button type="button" onClick={() => setNewType("after-signed-off-change")} className={`rounded border px-3 py-2 text-left text-sm ${newType === "after-signed-off-change" ? "border-slate-800 bg-slate-100" : "border-slate-300"}`}>
              {tr(lang, "After Signed Off Change", "签字后更改")}
            </button>
            <button type="button" onClick={() => setNewType("order-cancel")} className={`rounded border px-3 py-2 text-left text-sm ${newType === "order-cancel" ? "border-slate-800 bg-slate-100" : "border-slate-300"}`}>
              {tr(lang, "Order Cancel", "订单取消")}
            </button>
            <button type="button" onClick={() => setNewType("batch-delete")} className={`rounded border px-3 py-2 text-left text-sm ${newType === "batch-delete" ? "border-slate-800 bg-slate-100" : "border-slate-300"}`}>
              {tr(lang, "Batch Delete", "批量删除")}
            </button>
          </div>

          {newType === "change-production-date" ? (
            <div className="mt-4 space-y-3 rounded-lg border border-slate-200 p-3">
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => setChangeMode("australia-date")} className={`rounded border px-3 py-1.5 text-sm ${changeMode === "australia-date" ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300"}`}>
                  {tr(lang, "Submit Australia Date", "提交澳洲生产日期")}
                </button>
                <button type="button" onClick={() => setChangeMode("domestic-month")} className={`rounded border px-3 py-1.5 text-sm ${changeMode === "domestic-month" ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300"}`}>
                  {tr(lang, "Submit Domestic Month", "提交国内生产月份")}
                </button>
                <button type="button" onClick={() => setChangeMode("expedite")} className={`rounded border px-3 py-1.5 text-sm ${changeMode === "expedite" ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300"}`}>
                  {tr(lang, "Submit Urgent", "提交加急处理")}
                </button>
              </div>

              {changeMode === "australia-date" ? (
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="text-sm">{tr(lang, "Chassis", "底盘号")}<input value={cpdChassis} onChange={(e) => setCpdChassis(e.target.value.toUpperCase())} className="mt-1 w-full rounded border px-2 py-1.5" /></label>
                  <label className="text-sm">{tr(lang, "Requested Production Date", "申请生产日期")}<input type="date" value={cpdDate} onChange={(e) => setCpdDate(e.target.value)} className="mt-1 w-full rounded border px-2 py-1.5" /></label>
                  <label className="text-sm">{tr(lang, "Priority", "重要程度")}<select value={cpdPriority} onChange={(e) => setCpdPriority(e.target.value as Priority)} className="mt-1 w-full rounded border px-2 py-1.5"><option value="normal">{tr(lang, "Normal", "普通")}</option><option value="important">{tr(lang, "Important", "重要")}</option><option value="urgent">{tr(lang, "Urgent", "紧急")}</option></select></label>
                  <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2 text-sm"><div>{tr(lang, "Customer", "客户")}: {cpdOrderInfo.customerName || "-"}</div><div>{tr(lang, "Order Category", "订单类型")}: {orderCategoryLabel(cpdOrderInfo.orderCategory)}</div></div>
                  <div className="md:col-span-2"><button type="button" onClick={() => void runAction(submitAustraliaProductionDate)} className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">{tr(lang, "Submit Australia Production Date", "提交澳洲生产日期")}</button></div>
                </div>
              ) : changeMode === "domestic-month" ? (
                <div className="space-y-3">
                  <div className="grid gap-3 md:grid-cols-4">
                    <label className="text-sm">{tr(lang, "Year", "年份")}
                      <select value={domesticYear} onChange={(e) => setDomesticYear(Number(e.target.value))} className="mt-1 w-full rounded border px-2 py-1.5">
                        {Array.from({ length: 6 }, (_, idx) => new Date().getFullYear() - 1 + idx).map((y) => <option key={y} value={y}>{y}</option>)}
                      </select>
                    </label>
                    <label className="text-sm">{tr(lang, "Month", "月份")}
                      <select value={domesticMonth} onChange={(e) => setDomesticMonth(Number(e.target.value))} className="mt-1 w-full rounded border px-2 py-1.5">
                        {Array.from({ length: 12 }, (_, idx) => idx + 1).map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </label>
                    <label className="text-sm">{tr(lang, "Nth this month", "这个月第几台")}
                      <input value={domesticSequence} onChange={(e) => setDomesticSequence(e.target.value.replace(/\D/g, "").slice(0, 3))} className="mt-1 w-full rounded border px-2 py-1.5" placeholder="001" />
                    </label>
                    <label className="text-sm">{tr(lang, "Chassis (single)", "底盘号（单条）")}
                      <input value={cpdChassis} onChange={(e) => setCpdChassis(e.target.value.toUpperCase())} className="mt-1 w-full rounded border px-2 py-1.5" />
                    </label>
                    <label className="text-sm">{tr(lang, "Priority", "重要程度")}<select value={cpdPriority} onChange={(e) => setCpdPriority(e.target.value as Priority)} className="mt-1 w-full rounded border px-2 py-1.5"><option value="normal">{tr(lang, "Normal", "普通")}</option><option value="important">{tr(lang, "Important", "重要")}</option><option value="urgent">{tr(lang, "Urgent", "紧急")}</option></select></label>
                  </div>
                  <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">{tr(lang, "Single chassis auto category", "单条底盘号自动识别")}: {cpdOrderInfo.customerName || "-"} / {orderCategoryLabel(cpdOrderInfo.orderCategory)}</div>

                  <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
                    <div className="font-medium">{tr(lang, "Batch paste (3 columns)", "批量粘贴（3列）")}</div>
                    <div className="mt-1 text-xs text-slate-600">{tr(lang, "Col1: Chassis, Col2: Australia date (dd/mm/yyyy), Col3: domestic code (e.g. 202603211). If col2/col3 is not empty, it will be used.", "第1列底盘号，第2列澳洲生产日期（dd/mm/yyyy），第3列年月+三位顺序（如 202603211）。后两列哪列不为空就取哪列。")}</div>
                    <textarea value={domesticBatchText} onChange={(e) => setDomesticBatchText(e.target.value)} className="mt-2 h-36 w-full rounded border px-2 py-1.5 font-mono text-xs" placeholder={"CHASSIS001\t10/04/2026\t\nCHASSIS002\t\t202603211"} />
                  </div>

                  <div><button type="button" onClick={() => void runAction(submitDomesticProductionMonth)} className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">{tr(lang, "Submit Domestic Production Month", "提交国内生产月份")}</button></div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="text-sm text-slate-700">{tr(lang, "Paste one chassis per line. Production approval only.", "每行粘贴一个车架号，仅需生产批准。")}</div>
                  <textarea
                    value={expediteBatchText}
                    onChange={(e) => setExpediteBatchText(e.target.value.toUpperCase())}
                    className="h-40 w-full rounded border px-2 py-1.5 font-mono text-xs"
                    placeholder={"CHASSIS001\nCHASSIS002"}
                  />
                  <div><button type="button" onClick={() => void runAction(submitExpediteTickets)} className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">{tr(lang, "Submit Urgent Tickets", "提交加急处理")}</button></div>
                </div>
              )}
            </div>
          ) : null}

          {newType === "after-signed-off-change" ? (
            <div className="mt-4 grid gap-3 md:grid-cols-1">
              <label className="text-sm">{tr(lang, "Chassis", "底盘号")}<input value={ascChassis} onChange={(e) => setAscChassis(e.target.value.toUpperCase())} className="mt-1 w-full rounded border px-2 py-1.5" /></label>
              <label className="text-sm">
                {tr(lang, "Description", "描述")}
                <textarea
                  value={ascDesc}
                  onChange={(e) => setAscDesc(e.target.value)}
                  className="mt-1 h-36 w-full rounded border px-2 py-1.5"
                  placeholder={tr(lang, "Support multi-line input", "支持多行输入")}
                />
              </label>
              <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">
                {tr(lang, "No need to upload spec/plan for signed-off changes.", "签字后更改不需要上传 spec/plan。")}
              </div>
              <div><button type="button" onClick={() => void runAction(submitAfterSigned)} className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">{tr(lang, "Submit", "提交")}</button></div>
            </div>
          ) : null}



          {newType === "batch-delete" ? (
            <div className="mt-4 space-y-3 rounded-lg border border-rose-200 bg-rose-50/40 p-3">
              <div className="text-sm text-slate-700">
                {tr(lang, "Paste one chassis per line, then enter one deletion reason shared by this batch.", "每行粘贴一个底盘号，并填写本批次统一删除原因。")}
              </div>
              <textarea
                value={batchDeleteText}
                onChange={(e) => setBatchDeleteText(e.target.value.toUpperCase())}
                className="h-40 w-full rounded border px-2 py-1.5 font-mono text-xs"
                placeholder={"CHASSIS001\nCHASSIS002\nCHASSIS003"}
              />
              <label className="block text-sm">
                {tr(lang, "Delete Reason", "删除原因")}
                <textarea
                  value={batchDeleteReason}
                  onChange={(e) => setBatchDeleteReason(e.target.value)}
                  className="mt-1 h-24 w-full rounded border px-2 py-1.5"
                  placeholder={tr(lang, "Reason applied to all chassis in this batch", "该原因会标注到本批次所有底盘号")}
                />
              </label>
              <div>
                <button type="button" onClick={() => void runAction(submitBatchDelete)} className="rounded bg-rose-700 px-4 py-2 text-sm font-medium text-white hover:bg-rose-800">
                  {tr(lang, "Submit Batch Delete", "提交批量删除")}
                </button>
              </div>
            </div>
          ) : null}

          {newType === "order-cancel" ? (
            <div className="mt-4 space-y-3 rounded-lg border border-slate-200 p-3">
              <div className="text-sm text-slate-700">
                {tr(lang, "Paste one chassis per line. Production approval only.", "每行粘贴一个底盘号，仅需生产批准。")}
              </div>
              <textarea
                value={cancelBatchText}
                onChange={(e) => setCancelBatchText(e.target.value.toUpperCase())}
                className="h-40 w-full rounded border px-2 py-1.5 font-mono text-xs"
                placeholder={"CHASSIS001\nCHASSIS002\nCHASSIS003"}
              />
              <div>
                <button type="button" onClick={() => void runAction(submitOrderCancel)} className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">
                  {tr(lang, "Submit Cancel Request", "提交取消请求")}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : !isLoading ? (
        <>
          <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <label className="text-sm font-medium text-slate-700">
              {tr(lang, "Search Chassis", "搜索车架号")}
              <input
                value={statusSearch}
                onChange={(e) => setStatusSearch(e.target.value.toUpperCase())}
                placeholder={tr(lang, "Enter chassis keyword", "请输入车架号关键字")}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
              />
            </label>
          </div>
          <div className="mb-4 grid gap-4 md:grid-cols-3">
            <button
              type="button"
              onClick={() => setPendingApprovalFilter("production")}
              className={`rounded-2xl border p-6 text-left shadow-sm transition ${pendingApprovalFilter === "production" ? "border-emerald-600 bg-emerald-50" : "border-slate-200 bg-white hover:border-emerald-300"}`}
            >
              <div className="text-base font-semibold text-slate-700">{tr(lang, "Need Production Approval", "待生产批准")}</div>
              <div className="mt-2 text-4xl font-bold text-emerald-700">{pendingNeedProductionApproval.length}</div>
            </button>
            <button
              type="button"
              onClick={() => setPendingApprovalFilter("technical")}
              className={`rounded-2xl border p-6 text-left shadow-sm transition ${pendingApprovalFilter === "technical" ? "border-indigo-600 bg-indigo-50" : "border-slate-200 bg-white hover:border-indigo-300"}`}
            >
              <div className="text-base font-semibold text-slate-700">{tr(lang, "Need Technical Approval", "待技术批准")}</div>
              <div className="mt-2 text-4xl font-bold text-indigo-700">{pendingNeedTechnicalApproval.length}</div>
            </button>
            <button
              type="button"
              onClick={() => setApprovedTypeFilter("production-unreachable")}
              className={`rounded-2xl border p-6 text-left shadow-sm transition ${approvedTypeFilter === "production-unreachable" ? "border-amber-600 bg-amber-50" : "border-slate-200 bg-white hover:border-amber-300"}`}
            >
              <div className="text-base font-semibold text-slate-700">{tr(lang, "Production Unreachable", "生产无法达到")}</div>
              <div className="mt-2 text-4xl font-bold text-amber-700">{productionUnreachableTickets.length}</div>
            </button>
          </div>

          <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              {([
                ["all", tr(lang, "All Pending", "全部待处理")],
                ["production", tr(lang, "Need Production Approval", "待生产批准")],
                ["technical", tr(lang, "Need Technical Approval", "待技术批准")],
              ] as Array<["all" | "production" | "technical", string]>).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setPendingApprovalFilter(value)}
                  className={`rounded border px-3 py-1.5 text-sm ${pendingApprovalFilter === value ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300 bg-white text-slate-700"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold">{tr(lang, "Pending", "待处理")}</div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void runAction(batchApprovePending)}
                  disabled={!canWrite || selectedBatchPendingTickets.length === 0 || isBatchApproving}
                  className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700 disabled:opacity-50"
                >
                  {isBatchApproving ? tr(lang, "Approving...", "批准中...") : tr(lang, "Batch Approve", "批量批准")}
                </button>
                <button
                  type="button"
                  onClick={() => downloadTickets(pendingTicketsByFilter, "pending")}
                  disabled={pendingTicketsByFilter.length === 0}
                  className="rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-700 disabled:opacity-50"
                >
                  {tr(lang, "Download Excel", "下载 Excel")}
                </button>
              </div>
            </div>
            <div className="overflow-auto">
              <table className="min-w-[1500px] text-sm">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="px-3 py-2 text-left">
                      <input
                        type="checkbox"
                        checked={areAllBatchPendingSelected}
                        onChange={(e) => toggleSelectAllPending(e.target.checked)}
                        disabled={!canWrite || batchApprovablePendingTickets.length === 0}
                      />
                    </th>
                    {[tr(lang, "Type", "类型"), tr(lang, "Chassis", "底盘号"), tr(lang, "Customer", "客户"), tr(lang, "Order Category", "客户订单/管理订单"), tr(lang, "Priority", "重要程度"), tr(lang, "Request Date", "需求申请日期"), tr(lang, "Current Status", "当前状态"), tr(lang, "Requested AU Date", "申请澳洲生产日期"), tr(lang, "Domestic Shipment Date", "国内发货时间"), tr(lang, "Production Result", "生产结果"), tr(lang, "Earliest Departure", "最早离港时间"), tr(lang, "Description", "描述"), tr(lang, "Upload Status", "上传状态"), tr(lang, "Actions", "操作")].map((h) => <th key={h} className="px-3 py-2 text-left">{h}</th>)}
                  </tr>
                </thead>
                <tbody>{renderRows(pendingPageTickets, { showBatchSelect: true })}</tbody>
              </table>
            </div>
            <div className="mt-3 flex items-center justify-between text-sm text-slate-600">
              <div>{tr(lang, "Showing", "显示")} {(pendingTicketsByFilter.length === 0 ? 0 : ((pendingPageSafe - 1) * pageSize + 1))}-{Math.min(pendingPageSafe * pageSize, pendingTicketsByFilter.length)} / {pendingTicketsByFilter.length}</div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setPendingPage((p) => Math.max(1, p - 1))} disabled={pendingPageSafe <= 1} className="rounded border px-3 py-1 disabled:opacity-40">{tr(lang, "Prev", "上一页")}</button>
                <span>{pendingPageSafe} / {pendingTotalPages}</span>
                <button type="button" onClick={() => setPendingPage((p) => Math.min(pendingTotalPages, p + 1))} disabled={pendingPageSafe >= pendingTotalPages} className="rounded border px-3 py-1 disabled:opacity-40">{tr(lang, "Next", "下一页")}</button>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold">{tr(lang, "Approved", "已批准")}</div>
              <button
                type="button"
                onClick={() => downloadTickets(filteredApprovedTicketsByType, "approved")}
                disabled={filteredApprovedTicketsByType.length === 0}
                className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700 disabled:opacity-50"
              >
                {tr(lang, "Download Excel", "下载 Excel")}
              </button>
            </div>
            <div className="mb-3 flex flex-wrap gap-2">
              {([
                ["change-production-date", tr(lang, "Change Production Date", "更改生产日期")],
                ["production-unreachable", tr(lang, "Production Unreachable", "生产无法达到")],
                ["order-cancel", tr(lang, "Order Cancel", "订单取消")],
                ["batch-delete", tr(lang, "Batch Delete", "批量删除")],
                ["after-signed-off-change", tr(lang, "After Signed Off Change", "签字后更改")],
              ] as Array<[ApprovedTypeFilter, string]>).map(([filterValue, label]) => (
                <button
                  key={filterValue}
                  type="button"
                  onClick={() => setApprovedTypeFilter(filterValue)}
                  className={`rounded border px-3 py-1.5 text-sm ${approvedTypeFilter === filterValue ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300 bg-white text-slate-700"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="overflow-auto">
              <table className="min-w-[1500px] text-sm">
                <thead className="bg-slate-100">
                  <tr>
                    {[tr(lang, "Type", "类型"), tr(lang, "Chassis", "底盘号"), tr(lang, "Customer", "客户"), tr(lang, "Order Category", "客户订单/管理订单"), tr(lang, "Priority", "重要程度"), tr(lang, "Request Date", "需求申请日期"), tr(lang, "Current Status", "当前状态"), tr(lang, "Requested AU Date", "申请澳洲生产日期"), tr(lang, "Domestic Shipment Date", "国内发货时间"), tr(lang, "Production Result", "生产结果"), tr(lang, "Earliest Departure", "最早离港时间"), tr(lang, "Description", "描述"), tr(lang, "Upload Status", "上传状态"), tr(lang, "Actions", "操作")].map((h) => <th key={h} className="px-3 py-2 text-left">{h}</th>)}
                  </tr>
                </thead>
                <tbody>{renderRows(approvedPageTickets, { mergeExpediteColumns: true, showAdminChecklist: approvedTypeFilter === "after-signed-off-change" })}</tbody>
              </table>
            </div>
            <div className="mt-3 flex items-center justify-between text-sm text-slate-600">
              <div>{tr(lang, "Showing", "显示")} {(filteredApprovedTicketsByType.length === 0 ? 0 : ((approvedPageSafe - 1) * pageSize + 1))}-{Math.min(approvedPageSafe * pageSize, filteredApprovedTicketsByType.length)} / {filteredApprovedTicketsByType.length}</div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setApprovedPage((p) => Math.max(1, p - 1))} disabled={approvedPageSafe <= 1} className="rounded border px-3 py-1 disabled:opacity-40">{tr(lang, "Prev", "上一页")}</button>
                <span>{approvedPageSafe} / {approvedTotalPages}</span>
                <button type="button" onClick={() => setApprovedPage((p) => Math.min(approvedTotalPages, p + 1))} disabled={approvedPageSafe >= approvedTotalPages} className="rounded border px-3 py-1 disabled:opacity-40">{tr(lang, "Next", "下一页")}</button>
              </div>
            </div>
          </div>
        </>
      ) : null}
      </fieldset>
    </>
  );
}
