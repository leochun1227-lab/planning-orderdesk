import { buildSpecPlanMaps, isAfterSignedChangeApproved, isSignedChangeType, type RequisitionTicket } from "./signedChangeDocuments";
import {useCommerce48V} from "@dealer/hooks/useCommerce48V";
import { useEffect, useMemo, useState } from "react";
import { off, onValue, ref, update } from "@dealer/lib/database";
import { toast } from "sonner";

import { database, subscribeToDateTrack, subscribeToSpecPlan } from "@dealer/lib/firebase";
import type { CampervanScheduleItem, ScheduleItem } from "@dealer/types";
import type { PlanningLang } from "./i18n";
import { statusText, tr } from "./i18n";
import { getPlanningOrderType, planningOrderTypeLabel } from "./orderType";
import { uploadToR2WithAwsV4 } from "./r2SignedUpload";
import { getDateTrackByChassis, isEligibleSpecSignOff, parseDateToTimestamp } from "./utils";
import type { DateTrackRecord } from "./types";
import { getCurrentStatus } from "./vehicleStatus";
import { subscribeToApprovedCancelledChassis, subscribeToVinChassisMap, type VinChassisMap } from "./vinChassis";

type ChineseSpecRecord = {
  chassis?: string;
  model?: string;
  dealer?: string;
  signedOff?: string;
  completed?: boolean;
  reviewStatus?: "pending" | "approved" | "rejected";
  reviewAt?: string;
  rejectedAt?: string;
  completedAt?: string;
  updatedAt?: string;
  isChangedConfig?: boolean;
  replacementVoucherUrl?: string;
  replacementVoucherUploadedAt?: string;
};

type DeletedSignedChangeTicket = RequisitionTicket & { id: string; normalizedChassis: string };

type ChineseSpecMap = Record<string, ChineseSpecRecord>;

type CandidateRow = {
  chassis: string;
  model: string;
  dealer: string;
  modelYear: string;
  signedOff: string;
  orderFilterTag: string;
  orderTypeLabel: string;
  completed: boolean;
  isChangedConfig: boolean;
  vinNumber: string;
  isCancelled: boolean;
  currentStatusKey: string;
  currentStatusLabel: string;
};

type PageTab = "pending" | "completed" | "rejected";
type OrderCategoryFilter = "all" | "stock" | "customer" | "signedchange" | "cancelled";
type VoucherUploadFilter = "missing" | "uploaded" | "waitingSpec";
type DownloadFile = { chassis: string; kind: "spec" | "plan"; url: string };
type TarEntry = { path: string; file: File };

const normalizeChassis = (value: unknown) => String(value ?? "").trim().toUpperCase();

const isSrvChassis = (value: unknown) => normalizeChassis(value).startsWith("SRV");

const HIDDEN_CHASSIS = new Set(["SRM250001", "SRM250002", "SRM250005"]);

const statusClass: Record<string, string> = {
  "Melbourn Factory": "bg-emerald-100 text-emerald-800 ring-emerald-200",
  "not confirmed orders": "bg-amber-100 text-amber-800 ring-amber-200",
  "Not Start in Longtree": "bg-sky-100 text-sky-800 ring-sky-200",
  "Chassis welding in Longtree": "bg-blue-100 text-blue-800 ring-blue-200",
  "Assembly line Longtree": "bg-indigo-100 text-indigo-800 ring-indigo-200",
  "Finishedin Longtree": "bg-violet-100 text-violet-800 ring-violet-200",
  "Leaving factory from Longtree": "bg-orange-100 text-orange-800 ring-orange-200",
  "waiting in port": "bg-pink-100 text-pink-800 ring-pink-200",
  "On the sea": "bg-cyan-100 text-cyan-800 ring-cyan-200",
  "Melbourn Port": "bg-lime-100 text-lime-800 ring-lime-200",
};

const shouldHideChassis = (value: unknown) => HIDDEN_CHASSIS.has(normalizeChassis(value));

const MOBILE_UPLOAD_PATH = "/#chinese-production-spec/mobile-upload";
const R2_PUBLIC_BASE = import.meta.env.VITE_R2_PUBLIC_BASE || "https://pub-796d2057d4084204a0867f08cb661e30.r2.dev";

const triggerDirectDownload = (url: string) => {
  if (!/^https:\/\//i.test(url)) return;
  // A temporary download target keeps the batch running without opening a popup for each file.
  const iframe = document.createElement("iframe");
  iframe.sandbox.add("allow-downloads");
  iframe.referrerPolicy = "no-referrer";
  iframe.style.display = "none";
  iframe.src = url;
  document.body.appendChild(iframe);
  window.setTimeout(() => iframe.remove(), 60000);
};

const splitBaseAndExt = (fileName: string) => {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) return { base: fileName, ext: "" };
  return {
    base: fileName.slice(0, dotIndex),
    ext: fileName.slice(dotIndex + 1),
  };
};

const buildOrganizedName = (originalFileName: string) => {
  const tokenMatch = originalFileName.toUpperCase().match(/([A-Z]{3})(\d{6})/);
  const normalizedFolder = tokenMatch ? `${tokenMatch[1]}-${tokenMatch[2]}` : "UNMATCHED";
  return {
    folder: normalizedFolder,
    fileName: originalFileName,
  };
};

const writeOctal = (target: Uint8Array, offset: number, length: number, value: number) => {
  const octal = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  const text = `${octal}\0`;
  for (let i = 0; i < length; i += 1) {
    target[offset + i] = text.charCodeAt(i) || 0;
  }
};

const writeString = (target: Uint8Array, offset: number, length: number, value: string) => {
  const bytes = new TextEncoder().encode(value);
  const size = Math.min(length, bytes.length);
  target.set(bytes.slice(0, size), offset);
};

const makeTarHeader = (path: string, size: number, mtimeMs: number) => {
  const header = new Uint8Array(512);
  const safePath = path.replace(/^\/+/, "");
  writeString(header, 0, 100, safePath);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.floor(mtimeMs / 1000));
  for (let i = 148; i < 156; i += 1) header[i] = 0x20;
  header[156] = "0".charCodeAt(0);
  writeString(header, 257, 6, "ustar");
  writeString(header, 263, 2, "00");
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  writeOctal(header, 148, 8, checksum);
  return header;
};

const createTarBlob = async (entries: TarEntry[]) => {
  const chunks: BlobPart[] = [];
  for (const entry of entries) {
    const data = new Uint8Array(await entry.file.arrayBuffer());
    const header = makeTarHeader(entry.path, data.length, entry.file.lastModified || Date.now());
    chunks.push(header, data);
    const remainder = data.length % 512;
    if (remainder > 0) {
      chunks.push(new Uint8Array(512 - remainder));
    }
  }
  chunks.push(new Uint8Array(1024));
  return new Blob(chunks, { type: "application/x-tar" });
};

const isSrmModel = (value: unknown) => {
  const text = String(value ?? "").trim().toUpperCase();
  return text.includes("SRM");
};

const isSrmOrder = (chassis: unknown, model: unknown) =>
  normalizeChassis(chassis).startsWith("SRM") || isSrmModel(model);

const isSrmSrvOrder = (chassis: unknown, model: unknown) =>
  isSrmOrder(chassis, model) || isSrvChassis(chassis) || String(model ?? "").trim().toUpperCase().startsWith("SRV");

type ChineseProductionSpecPageProps = {
  lang: PlanningLang;
  orderScope?: "standard" | "srm";
};

export default function ChineseProductionSpecPage({ lang, orderScope = "standard" }: ChineseProductionSpecPageProps) {
  const isSrmSrvPage = orderScope === "srm";
  const [scheduleRows, setScheduleRows] = useState<ScheduleItem[]>([]);
  const [campervanRows, setCampervanRows] = useState<CampervanScheduleItem[]>([]);
  const [dateTrackByChassis, setDateTrackByChassis] = useState<Record<string, DateTrackRecord>>({});
  const [savedMap, setSavedMap] = useState<ChineseSpecMap>({});
  const [specByChassis, setSpecByChassis] = useState<Record<string, string>>({});
  const [planByChassis, setPlanByChassis] = useState<Record<string, string>>({});
  const [hasV2ByChassis, setHasV2ByChassis] = useState<Record<string, boolean>>({});
  const [approvedSignedChangeCount, setApprovedSignedChangeCount] = useState(0);
  const [approvedSignedChangeByChassis, setApprovedSignedChangeByChassis] = useState<Record<string, number>>({});
  const [approvedSignedChangeTicketIdsByChassis, setApprovedSignedChangeTicketIdsByChassis] = useState<Record<string, string[]>>({});
  const [approvedSignedChangeChassisSet, setApprovedSignedChangeChassisSet] = useState<Set<string>>(new Set());
  const [approvedSignedChangeDescriptionByChassis, setApprovedSignedChangeDescriptionByChassis] = useState<Record<string, string>>({});
  const [deletedSignedChangeTickets, setDeletedSignedChangeTickets] = useState<DeletedSignedChangeTicket[]>([]);
  const [vinChassisMap, setVinChassisMap] = useState<VinChassisMap>({});
  const [cancelledChassisSet, setCancelledChassisSet] = useState<Set<string>>(new Set());

  const [tab, setTab] = useState<PageTab>("pending");
  const [selectedModel, setSelectedModel] = useState("all");
  const [orderCategoryFilter, setOrderCategoryFilter] = useState<OrderCategoryFilter>("all");
  const [voucherUploadFilter, setVoucherUploadFilter] = useState<VoucherUploadFilter>("missing");
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedChassis, setSelectedChassis] = useState<Record<string, boolean>>({});
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showOrganizerModal, setShowOrganizerModal] = useState(false);
  const [organizerFiles, setOrganizerFiles] = useState<File[]>([]);
  const [buildingTar, setBuildingTar] = useState(false);
  const [uploadingVoucherFor, setUploadingVoucherFor] = useState<string>("");
  const [deletingRequestFor, setDeletingRequestFor] = useState<string>("");
  const [showDeletedRequests, setShowDeletedRequests] = useState(false);

  useEffect(() => {
    const scheduleRef = ref(database, "schedule");
    const chineseSpecRef = ref(database, "planningTargets/chinesespec");
    const requisitionRef = ref(database, "mes/requisitionTickets");
    const campervanRef = ref(database, "campervanSchedule");

    const scheduleHandler = (snapshot: any) => {
      const raw = snapshot.val() || {};
      const rows = Object.values(raw)
        .map((item) => (item && typeof item === "object" ? item : null))
        .filter(Boolean) as ScheduleItem[];
      setScheduleRows(rows);
    };


    const campervanHandler = (snapshot: any) => {
      const raw = snapshot.val() || {};
      const rows = Object.values(raw)
        .map((item) => (item && typeof item === "object" ? item : null))
        .filter(Boolean) as CampervanScheduleItem[];
      setCampervanRows(rows);
    };

    const chineseSpecHandler = (snapshot: any) => {
      setSavedMap((snapshot.val() as ChineseSpecMap) || {});
    };

    const requisitionHandler = (snapshot: any) => {
      const raw = (snapshot.val() || {}) as Record<string, RequisitionTicket>;
      const byChassis: Record<string, number> = {};
      const ticketIdsByChassis: Record<string, string[]> = {};
      const descriptionByChassis: Record<string, { text: string; createdAt: number }> = {};
      const chassisSet = new Set<string>();
      const deletedTickets: DeletedSignedChangeTicket[] = [];
      let count = 0;
      Object.entries(raw).forEach(([ticketId, ticket]) => {
        if (!isSignedChangeType(ticket?.type)) return;
        const chassis = normalizeChassis(ticket.chassis ?? (ticket as any)?.Chassis ?? ticket.vinNumber);
        if (ticket.deleted) {
          if (chassis && isSrmSrvOrder(chassis, "") === isSrmSrvPage && !shouldHideChassis(chassis)) {
            deletedTickets.push({ ...ticket, id: ticketId, normalizedChassis: chassis });
          }
          return;
        }
        const isApproved = isAfterSignedChangeApproved(ticket);
        if (!isApproved) return;
        if (!chassis || shouldHideChassis(chassis)) return;
        const model = String((ticket as any)?.model ?? (ticket as any)?.Model ?? "").trim().toUpperCase();
        if (isSrmSrvOrder(chassis, model) !== isSrmSrvPage) return;
        count += 1;
        byChassis[chassis] = (byChassis[chassis] || 0) + 1;
        ticketIdsByChassis[chassis] = [...(ticketIdsByChassis[chassis] || []), ticketId];
        chassisSet.add(chassis);
        const descText = String(ticket.description ?? "").trim();
        if (descText) {
          const createdAt = Number(ticket.createdAt ?? 0) || 0;
          const prev = descriptionByChassis[chassis];
          if (!prev || createdAt >= prev.createdAt) {
            descriptionByChassis[chassis] = { text: descText, createdAt };
          }
        }
      });
      setApprovedSignedChangeCount(count);
      setApprovedSignedChangeByChassis(byChassis);
      setApprovedSignedChangeTicketIdsByChassis(ticketIdsByChassis);
      setApprovedSignedChangeChassisSet(chassisSet);
      setApprovedSignedChangeDescriptionByChassis(
        Object.fromEntries(Object.entries(descriptionByChassis).map(([chassis, item]) => [chassis, item.text])),
      );
      setDeletedSignedChangeTickets(deletedTickets.sort((a, b) => Number(b.deletedAt || 0) - Number(a.deletedAt || 0)));
    };

    onValue(scheduleRef, scheduleHandler);
    onValue(campervanRef, campervanHandler);
    onValue(chineseSpecRef, chineseSpecHandler);
    onValue(requisitionRef, requisitionHandler);

    const unsubDateTrack = subscribeToDateTrack((data) => setDateTrackByChassis(getDateTrackByChassis(data)));

    const unsubVinChassis = subscribeToVinChassisMap(setVinChassisMap);
    const unsubCancelledChassis = subscribeToApprovedCancelledChassis(setCancelledChassisSet);

    const unsubSpecPlan = subscribeToSpecPlan((data) => {
      const maps = buildSpecPlanMaps(data);
      setSpecByChassis(maps.specByChassis);
      setPlanByChassis(maps.planByChassis);
      setHasV2ByChassis(maps.hasV2ByChassis);
    });

    return () => {
      off(scheduleRef, "value", scheduleHandler);
      off(campervanRef, "value", campervanHandler);
      off(chineseSpecRef, "value", chineseSpecHandler);
      off(requisitionRef, "value", requisitionHandler);
      unsubDateTrack?.();
      unsubSpecPlan?.();
      unsubVinChassis?.();
      unsubCancelledChassis?.();
    };
  }, [isSrmSrvPage]);

  const candidates = useMemo<CandidateRow[]>(() => {
    const trailerCandidates = scheduleRows
      .map((row) => {
        const chassis = normalizeChassis((row as any)?.Chassis);
        if (!chassis || shouldHideChassis(chassis)) return null;
        const signedOff = String((row as any)?.["Signed Plans Received"] ?? "").trim();
        const model = String((row as any)?.Model ?? "").trim().toUpperCase();
        if (isSrmSrvOrder(chassis, model) !== isSrmSrvPage) return null;
        if (!isEligibleSpecSignOff(signedOff, isSrmSrvPage)) return null;

        const customer = String((row as any)?.Customer ?? "").trim();
        const orderType = getPlanningOrderType(customer);
        const tags = [planningOrderTypeLabel("zh", orderType)];
        const currentStatusKey = getCurrentStatus(row, dateTrackByChassis[chassis]);

        return {
          chassis,
          model,
          dealer: String((row as any)?.Dealer ?? "").trim(),
          modelYear: String((row as any)?.["Model Year"] ?? "").trim(),
          signedOff,
          orderFilterTag: tags.join(" / "),
          orderTypeLabel: planningOrderTypeLabel("zh", orderType),
          completed: Boolean(savedMap[chassis]?.completed),
          isChangedConfig: Boolean(savedMap[chassis]?.isChangedConfig),
          vinNumber: vinChassisMap[chassis]?.vinNumber || "",
          isCancelled: cancelledChassisSet.has(chassis),
          currentStatusKey,
          currentStatusLabel: statusText(lang, currentStatusKey),
        };
      })
      .filter((row): row is CandidateRow => Boolean(row));

    const campervanCandidates = campervanRows
      .map((row) => {
        const chassis = normalizeChassis((row as any)?.chassisNumber ?? (row as any)?.vinNumber);
        if (!chassis || shouldHideChassis(chassis)) return null;
        const signedOff = String((row as any)?.signedOrderReceived ?? "").trim();
        if (!isEligibleSpecSignOff(signedOff, isSrmSrvPage)) return null;

        const model = String((row as any)?.model ?? (row as any)?.vehicle ?? "").trim().toUpperCase();
        if (isSrmSrvOrder(chassis, model) !== isSrmSrvPage) return null;
        const customer = String((row as any)?.customer ?? "").trim();
        const orderType = getPlanningOrderType(customer);
        const tags = [planningOrderTypeLabel("zh", orderType)];
        const currentStatusKey = getCurrentStatus({ "Signed Plans Received": signedOff }, dateTrackByChassis[chassis]);

        return {
          chassis,
          model,
          dealer: String((row as any)?.dealer ?? "").trim(),
          modelYear: String((row as any)?.modelYear ?? (row as any)?.year ?? "").trim(),
          signedOff,
          orderFilterTag: tags.join(" / "),
          orderTypeLabel: planningOrderTypeLabel("zh", orderType),
          completed: Boolean(savedMap[chassis]?.completed),
          isChangedConfig: Boolean(savedMap[chassis]?.isChangedConfig),
          vinNumber: vinChassisMap[chassis]?.vinNumber || "",
          isCancelled: cancelledChassisSet.has(chassis),
          currentStatusKey,
          currentStatusLabel: statusText(lang, currentStatusKey),
        };
      })
      .filter((row): row is CandidateRow => Boolean(row));

    return [...trailerCandidates, ...campervanCandidates];
  }, [scheduleRows, campervanRows, savedMap, vinChassisMap, cancelledChassisSet, dateTrackByChassis, lang, isSrmSrvPage]);

  const signedChangeRows = useMemo<CandidateRow[]>(() => {
    const candidatesByChassis = new Map(candidates.map((row) => [row.chassis, row]));
    const scheduleByChassis = new Map<string, ScheduleItem>();
    scheduleRows.forEach((row) => {
      const chassis = normalizeChassis((row as any)?.Chassis);
      if (!chassis || shouldHideChassis(chassis)) return;
      const model = String((row as any)?.Model ?? "").trim().toUpperCase();
      if (isSrmSrvOrder(chassis, model) !== isSrmSrvPage) return;
      scheduleByChassis.set(chassis, row);
    });

    return Array.from(approvedSignedChangeChassisSet)
      .filter((chassis) => {
        if (shouldHideChassis(chassis)) return false;
        const row = scheduleByChassis.get(chassis);
        return isSrmSrvOrder(chassis, (row as any)?.Model) === isSrmSrvPage;
      })
      .map((chassis) => {
        const candidate = candidatesByChassis.get(chassis);
        if (candidate) return { ...candidate, isChangedConfig: true, orderFilterTag: `${candidate.orderTypeLabel} / 签字后更改` };
        const row = scheduleByChassis.get(chassis);
        const currentStatusKey = row ? getCurrentStatus(row, dateTrackByChassis[chassis]) : "-";
        const signedOff = String((row as any)?.["Signed Plans Received"] ?? "").trim();
        const model = String((row as any)?.Model ?? "").trim().toUpperCase();
        const customer = String((row as any)?.Customer ?? "").trim();
        const orderType = getPlanningOrderType(customer);
        return {
          chassis,
          model,
          dealer: String((row as any)?.Dealer ?? "").trim(),
          modelYear: String((row as any)?.["Model Year"] ?? "").trim(),
          signedOff,
          orderFilterTag: `${planningOrderTypeLabel("zh", orderType)} / 签字后更改`,
          orderTypeLabel: planningOrderTypeLabel("zh", orderType),
          completed: Boolean(savedMap[chassis]?.completed),
          isChangedConfig: true,
          vinNumber: vinChassisMap[chassis]?.vinNumber || "",
          isCancelled: cancelledChassisSet.has(chassis),
          currentStatusKey,
          currentStatusLabel: statusText(lang, currentStatusKey),
        };
      })
      .sort((a, b) => a.chassis.localeCompare(b.chassis));
  }, [candidates, scheduleRows, approvedSignedChangeChassisSet, savedMap, vinChassisMap, cancelledChassisSet, dateTrackByChassis, lang, isSrmSrvPage]);

  const rejectedRows = useMemo(
    () => candidates.filter((row) => savedMap[row.chassis]?.reviewStatus === "rejected"),
    [candidates, savedMap],
  );
  const pendingRows = useMemo(
    () => candidates.filter((row) => !row.completed && savedMap[row.chassis]?.reviewStatus !== "rejected"),
    [candidates, savedMap],
  );
  const completedRows = useMemo(() => candidates.filter((row) => row.completed), [candidates]);

  const rowsBeforeModelFilter = useMemo(() => {
    const baseRows = tab === "pending" ? pendingRows : tab === "completed" ? completedRows : rejectedRows;
    return baseRows.filter((row) => {
      if (orderCategoryFilter === "signedchange") return approvedSignedChangeChassisSet.has(row.chassis);
      if (orderCategoryFilter === "cancelled") return row.isCancelled;
      if (orderCategoryFilter === "stock") return row.orderTypeLabel === "管理订单";
      if (orderCategoryFilter === "customer") return row.orderTypeLabel === "客户订单";
      return true;
    });
  }, [tab, pendingRows, completedRows, rejectedRows, orderCategoryFilter, approvedSignedChangeChassisSet]);

  const signedChangeRowsWithCompletedSpec = useMemo(
    () => signedChangeRows.filter((row) => row.completed),
    [signedChangeRows],
  );
  const signedChangeRowsWaitingSpec = useMemo(
    () => signedChangeRows.filter((row) => !row.completed),
    [signedChangeRows],
  );

  const voucherUploadedRows = useMemo(
    () => signedChangeRowsWithCompletedSpec.filter((row) => Boolean(savedMap[row.chassis]?.replacementVoucherUrl)),
    [signedChangeRowsWithCompletedSpec, savedMap],
  );
  const voucherMissingRows = useMemo(
    () => signedChangeRowsWithCompletedSpec.filter((row) => !savedMap[row.chassis]?.replacementVoucherUrl),
    [signedChangeRowsWithCompletedSpec, savedMap],
  );

  const rowsForTab = useMemo(() => {
    let sourceRows = rowsBeforeModelFilter;
    if (orderCategoryFilter === "signedchange") {
      if (voucherUploadFilter === "uploaded") sourceRows = voucherUploadedRows;
      else if (voucherUploadFilter === "waitingSpec") sourceRows = signedChangeRowsWaitingSpec;
      else sourceRows = voucherMissingRows;
    }
    return sourceRows
      .filter((row) => {
        if (orderCategoryFilter === "signedchange") return true;
        return selectedModel === "all" || row.model === selectedModel;
      })
      .sort((a, b) => {
        const aTs = parseDateToTimestamp(a.signedOff);
        const bTs = parseDateToTimestamp(b.signedOff);
        if (aTs != null && bTs != null) return aTs - bTs || a.chassis.localeCompare(b.chassis);
        if (aTs != null) return -1;
        if (bTs != null) return 1;
        return a.chassis.localeCompare(b.chassis);
      });
  }, [rowsBeforeModelFilter, selectedModel, orderCategoryFilter, voucherUploadFilter, voucherUploadedRows, voucherMissingRows, signedChangeRowsWaitingSpec]);

  const chassisWith48V = useCommerce48V(isSrmSrvPage ? [] : rowsForTab);

  const rowsForModelSummary = useMemo(() => {
    if (orderCategoryFilter !== "signedchange") return rowsBeforeModelFilter;
    return signedChangeRows;
  }, [orderCategoryFilter, rowsBeforeModelFilter, signedChangeRows]);

  const modelSummary = useMemo(() => {
    const map = new Map<string, Map<string, number>>();
    rowsForModelSummary.forEach((row) => {
      const modelCode = row.model || "-";
      const group = modelCode.slice(0, 3);
      if (!group) return;
      if (!map.has(group)) map.set(group, new Map<string, number>());
      const inner = map.get(group)!;
      inner.set(modelCode, (inner.get(modelCode) || 0) + 1);
    });

    return Array.from(map.entries())
      .map(([group, inner]) => ({
        group,
        items: Array.from(inner.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      }))
      .sort((a, b) => a.group.localeCompare(b.group));
  }, [rowsForModelSummary]);

  const pendingRowsForSelection = useMemo(() => rowsForTab.filter((row) => !row.completed), [rowsForTab]);
  const selectedCount = useMemo(() => pendingRowsForSelection.filter((row) => selected[row.chassis]).length, [pendingRowsForSelection, selected]);
  const allPendingSelected = pendingRowsForSelection.length > 0 && selectedCount === pendingRowsForSelection.length;

  const dashboardBaseRows = useMemo(() => pendingRows.filter((row) => selectedModel === "all" || row.model === selectedModel), [pendingRows, selectedModel]);

  const pendingCustomerOrderCount = useMemo(
    () => dashboardBaseRows.filter((row) => row.orderTypeLabel === "客户订单").length,
    [dashboardBaseRows],
  );

  const cancelledPendingCount = useMemo(() => pendingRows.filter((row) => row.isCancelled).length, [pendingRows]);

  const pendingStockRows = useMemo(() => dashboardBaseRows.filter((row) => row.orderTypeLabel === "管理订单"), [dashboardBaseRows]);
  const overdueStock10Count = useMemo(() => {
    const now = Date.now();
    return pendingStockRows.filter((row) => {
      const signedTs = parseDateToTimestamp(row.signedOff);
      if (signedTs == null) return false;
      return signedTs + 10 * 24 * 60 * 60 * 1000 < now;
    }).length;
  }, [pendingStockRows]);

  const toggleSelectAll = () => {
    if (allPendingSelected) {
      setSelected({});
      return;
    }
    setSelected(Object.fromEntries(pendingRowsForSelection.map((row) => [row.chassis, true])));
  };

  const selectedRowsForDownload = useMemo(() => rowsForTab.filter((row) => selectedChassis[row.chassis]), [rowsForTab, selectedChassis]);
  const allSelectableChecked = rowsForTab.length > 0 && selectedRowsForDownload.length === rowsForTab.length;

  useEffect(() => {
    if (tab !== "pending") {
      setIsSelectionMode(false);
      setSelectedChassis({});
    }
  }, [tab]);

  const downloadSelected = async () => {
    if (!selectedRowsForDownload.length) {
      toast.error(tr(lang, "Please select at least one row", "请先至少选择一行"));
      return;
    }

    const files = selectedRowsForDownload
      .flatMap((row) => [
        { chassis: row.chassis, kind: "spec" as const, url: specByChassis[row.chassis] },
        { chassis: row.chassis, kind: "plan" as const, url: planByChassis[row.chassis] },
      ])
      .filter((item) => Boolean(item.url)) as DownloadFile[];

    if (!files.length) {
      toast.error(tr(lang, "No spec/plan files found in selected rows", "所选行没有可下载的 spec/plan 文件"));
      return;
    }

    setDownloadingAll(true);
    try {
      files.forEach((file, idx) => {
        window.setTimeout(() => {
          triggerDirectDownload(file.url);
        }, idx * 280);
      });
      toast.success(tr(lang, `Download started for ${files.length} files`, `已开始下载 ${files.length} 个文件`));
      setIsSelectionMode(false);
      setSelectedChassis({});
    } finally {
      setDownloadingAll(false);
    }
  };

  const addOrganizerFiles = (incoming: File[]) => {
    if (!incoming.length) return;
    setOrganizerFiles((prev) => {
      const map = new Map<string, File>();
      [...prev, ...incoming].forEach((file) => {
        const key = `${file.name}__${file.size}__${file.lastModified}`;
        map.set(key, file);
      });
      return Array.from(map.values());
    });
  };

  const downloadOrganizedTar = async () => {
    if (!organizerFiles.length) {
      toast.error("请先拖入文件。");
      return;
    }
    setBuildingTar(true);
    try {
      const usedPathCount = new Map<string, number>();
      const entries = organizerFiles.map((file) => {
        const organized = buildOrganizedName(file.name);
        let fullPath = `${organized.folder}/${organized.fileName}`;
        const current = usedPathCount.get(fullPath) || 0;
        if (current > 0) {
          const extInfo = splitBaseAndExt(organized.fileName);
          const suffixName = `${extInfo.base}-${current + 1}${extInfo.ext ? `.${extInfo.ext}` : ""}`;
          fullPath = `${organized.folder}/${suffixName}`;
        }
        usedPathCount.set(fullPath, current + 1);
        return { path: fullPath, file } satisfies TarEntry;
      });

      const tarBlob = await createTarBlob(entries);
      const href = URL.createObjectURL(tarBlob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `organized-files-${new Date().toISOString().slice(0, 10)}.tar`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(href);
      toast.success(`已整理 ${entries.length} 个文件并开始下载。`);
    } catch {
      toast.error("整理下载失败，请重试。");
    } finally {
      setBuildingTar(false);
    }
  };

  const specDetails = (row: CandidateRow) => ({
    chassis: row.chassis,
    model: row.model,
    dealer: row.dealer,
    signedOff: row.signedOff || savedMap[row.chassis]?.signedOff || "",
  });

  const saveCompleted = async () => {
    const selectedRows = pendingRowsForSelection.filter((row) => selected[row.chassis]);
    if (!selectedRows.length) {
      toast.error(tr(lang, "Please select at least one row.", "请至少选择一行。"));
      return;
    }

    const updates: Record<string, unknown> = {};
    const now = new Date().toISOString();
    selectedRows.forEach((row) => {
      updates[row.chassis] = {
        ...specDetails(row),
        completed: true,
        reviewStatus: "pending",
        isChangedConfig: row.isChangedConfig,
        completedAt: now,
        updatedAt: now,
      } satisfies ChineseSpecRecord;
    });

    try {
      setSaving(true);
      await update(ref(database, "planningTargets/chinesespec"), updates);
      setSelected({});
      toast.success(tr(lang, "Saved to completed list.", "已保存到已完成列表。"));
    } catch {
      toast.error(tr(lang, "Save failed.", "保存失败。"));
    } finally {
      setSaving(false);
    }
  };

  const undoCompleted = async (row: CandidateRow) => {
    try {
      setSaving(true);
      await update(ref(database, "planningTargets/chinesespec"), {
        [row.chassis]: {
          ...specDetails(row),
          completed: false,
          reviewStatus: "rejected",
          rejectedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } satisfies ChineseSpecRecord,
      });
      toast.success(tr(lang, "Moved back to pending.", "已撤销，回到待处理。"));
    } catch {
      toast.error(tr(lang, "Undo failed.", "撤销失败。"));
    } finally {
      setSaving(false);
    }
  };

  const openVoucherPopup = (url: string) => {
    if (!/^https:\/\//i.test(url)) return;
    window.open(url, "voucherPreview", "width=900,height=700,noopener,noreferrer");
  };

  const getCloudflareVoucherUrl = (chassis: string, originalUrl?: string) => {
    const base = R2_PUBLIC_BASE.replace(/\/+$/, "");
    const isAlreadyCloudflarePng = String(originalUrl || "").includes(`/schedule/${chassis}.png`);
    if (isAlreadyCloudflarePng) return String(originalUrl);
    return `${base}/schedule/${chassis}.png`;
  };

  const uploadReplacementVoucherFromDesktop = async (row: CandidateRow, file: File) => {
    try {
      setUploadingVoucherFor(row.chassis);
      const path = `schedule/${row.chassis}.png`;
      const url = await uploadToR2WithAwsV4(path, file);
      const now = new Date().toISOString();
      await update(ref(database, "planningTargets/chinesespec"), {
        [row.chassis]: {
          ...specDetails(row),
          isChangedConfig: true,
          replacementVoucherUrl: url,
          replacementVoucherUploadedAt: now,
          updatedAt: now,
        } satisfies ChineseSpecRecord,
      });
      toast.success("替换凭证上传成功");
    } catch (error) {
      const message = error instanceof Error ? error.message : "未知错误";
      toast.error(`替换凭证上传失败：${message}`);
    } finally {
      setUploadingVoucherFor("");
    }
  };

  const markRejectedAsCompleted = async (row: CandidateRow) => {
    try {
      setSaving(true);
      const now = new Date().toISOString();
      await update(ref(database, "planningTargets/chinesespec"), {
        [row.chassis]: {
          ...specDetails(row),
          completed: true,
          reviewStatus: "pending",
          isChangedConfig: row.isChangedConfig,
          completedAt: now,
          updatedAt: now,
        } satisfies ChineseSpecRecord,
      });
      toast.success("已完成并重新进入审核配置表。");
    } catch {
      toast.error("更新失败。");
    } finally {
      setSaving(false);
    }
  };

  const deleteSignedChangeRequest = async (row: CandidateRow) => {
    const ticketIds = approvedSignedChangeTicketIdsByChassis[row.chassis] || [];
    if (!ticketIds.length) {
      toast.error("找不到可删除的签字后更改 request。");
      return;
    }

    const requestLabel = ticketIds.length > 1 ? `全部 ${ticketIds.length} 个 requests` : "这个 request";
    if (!window.confirm(`确定将车架号 ${row.chassis} 的${requestLabel}标记为删除吗？删除后仍可通过“查看已删除”查看原内容。`)) return;

    const updates: Record<string, boolean | number> = {};
    const deletedAt = Date.now();
    ticketIds.forEach((ticketId) => {
      updates[`mes/requisitionTickets/${ticketId}/deleted`] = true;
      updates[`mes/requisitionTickets/${ticketId}/deletedAt`] = deletedAt;
    });

    try {
      setDeletingRequestFor(row.chassis);
      await update(ref(database), updates);
      setSelected((prev) => ({ ...prev, [row.chassis]: false }));
      setSelectedChassis((prev) => ({ ...prev, [row.chassis]: false }));
      toast.success(`已将 ${row.chassis} 的签字后更改 request 标记为删除。`);
    } catch {
      toast.error("删除 request 失败，请重试。");
    } finally {
      setDeletingRequestFor("");
    }
  };

  const tableColSpan = (isSelectionMode ? 1 : 0)
    + (tab === "pending" ? 1 : 0)
    + 11 + (isSrmSrvPage ? 0 : 1)
    + (orderCategoryFilter === "signedchange" ? 3 : 0)
    + (orderCategoryFilter === "signedchange" ? 1 : 0)
    + (tab === "completed" || tab === "rejected" ? 1 : 0);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-semibold">
          {isSrmSrvPage
            ? tr(lang, "SRV/SRM New Orders", "SRV/SRM 新订单")
            : tr(lang, "Chinese Production Spec", "中文配置表制作（Chinese Production Spec）")}
        </h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowOrganizerModal(true)}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            整理文件下载
          </button>
          <button
            type="button"
            onClick={() => window.open("/#chinese-production-spec/history", "_blank", "noopener,noreferrer")}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            历史完成记录
          </button>
        </div>
      </header>

      {showOrganizerModal ? (
        <div className="fixed inset-0 z-[65] flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-5 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold text-slate-900">整理文件下载</h3>
              <button type="button" onClick={() => setShowOrganizerModal(false)} className="rounded border px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">关闭</button>
            </div>
            <p className="mt-2 text-sm text-slate-600">拖入多个文件后，系统会先从文件名中识别九位编码（格式：前三位字母 + 后六位数字，如 SRC123456），并将相同编码的文件归到同一文件夹；文件夹统一命名为“XXX-123456”。未识别到编码的文件会放在 UNMATCHED 文件夹。整理完成后下载为一个 .tar 文件。</p>
            <div
              className="mt-4 rounded-lg border-2 border-dashed border-slate-300 bg-slate-50 p-6 text-center"
              onDragOver={(event) => {
                event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                addOrganizerFiles(Array.from(event.dataTransfer.files || []));
              }}
            >
              <p className="text-sm text-slate-700">把文件拖到这里，或者点击下方按钮选择文件</p>
              <label className="mt-3 inline-flex cursor-pointer rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800">
                选择文件
                <input
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    addOrganizerFiles(Array.from(event.target.files || []));
                    event.currentTarget.value = "";
                  }}
                />
              </label>
            </div>
            <div className="mt-4 flex items-center justify-between text-sm text-slate-700">
              <span>已添加文件：{organizerFiles.length}</span>
              <button type="button" onClick={() => setOrganizerFiles([])} className="rounded border px-3 py-1.5 hover:bg-slate-50">清空</button>
            </div>
            <div className="mt-3 max-h-52 overflow-auto rounded border border-slate-200">
              {organizerFiles.length ? (
                <ul className="divide-y divide-slate-100">
                  {organizerFiles.map((file, idx) => (
                    <li key={`${file.name}-${file.size}-${idx}`} className="px-3 py-2 text-xs text-slate-700">{file.name}</li>
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-4 text-xs text-slate-500">还没有文件。</p>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setShowOrganizerModal(false)} className="rounded border px-3 py-2 text-sm hover:bg-slate-50">取消</button>
              <button
                type="button"
                onClick={downloadOrganizedTar}
                disabled={buildingTar}
                className="rounded bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {buildingTar ? "整理中..." : "整理并下载"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="mb-3 grid gap-3 md:grid-cols-4">
          <button type="button" onClick={() => { setTab("pending"); setOrderCategoryFilter("customer"); }} className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-left hover:bg-blue-100">
            <p className="text-sm font-semibold text-blue-700">客户订单未完成配置表</p>
            <p className="mt-1 text-2xl font-bold text-blue-800">{pendingCustomerOrderCount}</p>
          </button>
          <button type="button" onClick={() => { setTab("pending"); setOrderCategoryFilter("stock"); }} className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-left hover:bg-amber-100">
            <p className="text-sm font-semibold text-amber-700">管理订单签字超过 10 天未完成</p>
            <p className="mt-1 text-2xl font-bold text-amber-800">{overdueStock10Count}</p>
            <p className="mt-1 text-xs text-amber-700">管理订单未完成共 {pendingStockRows.length} 台</p>
          </button>
          <button type="button" onClick={() => { setTab("pending"); setOrderCategoryFilter("signedchange"); setVoucherUploadFilter("missing"); setSelectedModel("all"); }} className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-left hover:bg-indigo-100">
            <p className="text-sm font-semibold text-indigo-700">签字后更改配置表（紧急完成）</p>
            <p className="mt-1 text-2xl font-bold text-indigo-800">{approvedSignedChangeCount}</p>
          </button>
          <button type="button" onClick={() => { setTab("pending"); setOrderCategoryFilter("cancelled"); setSelectedModel("all"); }} className="rounded-lg border border-rose-300 bg-rose-50 px-4 py-3 text-left hover:bg-rose-100">
            <p className="text-sm font-semibold text-rose-700">订单取消 / 待取消</p>
            <p className="mt-1 text-2xl font-bold text-rose-800">{cancelledPendingCount}</p>
            <p className="mt-1 text-xs text-rose-600">点击显示取消订单</p>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setTab("pending")} className={`rounded-md px-4 py-2 text-sm font-medium ${tab === "pending" ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700"}`}>{tr(lang, "Pending", "待处理")} ({pendingRows.length})</button>
          <button type="button" onClick={() => setTab("completed")} className={`rounded-md px-4 py-2 text-sm font-medium ${tab === "completed" ? "bg-emerald-600 text-white" : "bg-slate-100 text-slate-700"}`}>{tr(lang, "Completed", "已完成")} ({completedRows.length})</button>
          <button type="button" onClick={() => setTab("rejected")} className={`rounded-md px-4 py-2 text-sm font-medium ${tab === "rejected" ? "bg-rose-600 text-white" : "bg-slate-100 text-slate-700"}`}>未通过 ({rejectedRows.length})</button>

          {tab === "pending" ? (
            <>
              <button type="button" onClick={toggleSelectAll} className="ml-auto rounded-md border border-slate-300 px-3 py-2 text-sm">{allPendingSelected ? tr(lang, "Unselect All", "取消全选") : tr(lang, "Select All", "全选")}</button>
              <button type="button" onClick={saveCompleted} disabled={saving} className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">{saving ? tr(lang, "Saving...", "保存中...") : tr(lang, "Mark Completed & Save", "标记完成并保存")}</button>
              {!isSelectionMode ? (
                <button type="button" onClick={() => { setIsSelectionMode(true); setSelectedChassis({}); }} className="rounded-md border border-slate-300 bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800">{tr(lang, "Batch download spec & plan", "批量下载 spec & plan")}</button>
              ) : (
                <>
                  <button type="button" onClick={() => setSelectedChassis(Object.fromEntries(rowsForTab.map((row) => [row.chassis, true])))} className="rounded border px-3 py-2 text-sm">{tr(lang, "Select all", "全选")}</button>
                  <button type="button" onClick={downloadSelected} disabled={downloadingAll} className="rounded-md border border-slate-300 bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60">{downloadingAll ? tr(lang, "Preparing files...", "正在准备文件...") : tr(lang, "Download selected", "下载所选")}</button>
                  <button type="button" onClick={() => { setIsSelectionMode(false); setSelectedChassis({}); }} className="rounded border px-3 py-2 text-sm">{tr(lang, "Cancel", "取消")}</button>
                </>
              )}
            </>
          ) : null}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setOrderCategoryFilter("all")} className={`rounded-md px-3 py-1.5 text-sm ${orderCategoryFilter === "all" ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700"}`}>全部</button>
          <button type="button" onClick={() => setOrderCategoryFilter("stock")} className={`rounded-md px-3 py-1.5 text-sm ${orderCategoryFilter === "stock" ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700"}`}>管理订单</button>
          <button type="button" onClick={() => setOrderCategoryFilter("customer")} className={`rounded-md px-3 py-1.5 text-sm ${orderCategoryFilter === "customer" ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700"}`}>客户订单</button>
          <button type="button" onClick={() => { setOrderCategoryFilter("signedchange"); setVoucherUploadFilter("missing"); setSelectedModel("all"); }} className={`rounded-md px-3 py-1.5 text-sm ${orderCategoryFilter === "signedchange" ? "bg-indigo-600 text-white" : "bg-indigo-100 text-indigo-800"}`}>签字后更改</button>
          <button type="button" onClick={() => { setOrderCategoryFilter("cancelled"); setSelectedModel("all"); }} className={`rounded-md px-3 py-1.5 text-sm ${orderCategoryFilter === "cancelled" ? "bg-rose-600 text-white" : "bg-rose-100 text-rose-800"}`}>订单取消 / 待取消 ({cancelledPendingCount})</button>
          {orderCategoryFilter === "signedchange" ? (
            <div className="ml-auto flex items-center gap-2">
              <button type="button" onClick={() => setShowDeletedRequests(true)} className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
                查看已删除 ({deletedSignedChangeTickets.length})
              </button>
              <a href={MOBILE_UPLOAD_PATH} target="_blank" rel="noreferrer" className="rounded-md border border-indigo-300 bg-white px-3 py-1.5 text-sm text-indigo-700">手机上传入口</a>
            </div>
          ) : null}
        </div>

        {orderCategoryFilter === "signedchange" ? (
          <div className="mt-3 space-y-3">
            <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900">
              <p className="font-medium">扫码进入手机上传页面（上传替换凭证）</p>
              <img src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(window.location.origin + MOBILE_UPLOAD_PATH)}`} alt="mobile upload qr" className="mt-3 h-40 w-40 rounded bg-white p-1" />
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <button
                type="button"
                onClick={() => setVoucherUploadFilter("missing")}
                className={`rounded-lg border px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 ${voucherUploadFilter === "missing" ? "border-rose-400 bg-rose-50 ring-2 ring-rose-100" : "border-rose-200 bg-white hover:bg-rose-50"}`}
              >
                <p className="text-sm font-semibold text-rose-700">替换凭证未上传</p>
                <p className="mt-1 text-2xl font-bold text-rose-800">{voucherMissingRows.length}</p>
                <p className="mt-1 text-xs text-rose-600">点击显示未上传列表</p>
              </button>
              <button
                type="button"
                onClick={() => setVoucherUploadFilter("uploaded")}
                className={`rounded-lg border px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 ${voucherUploadFilter === "uploaded" ? "border-emerald-400 bg-emerald-50 ring-2 ring-emerald-100" : "border-emerald-200 bg-white hover:bg-emerald-50"}`}
              >
                <p className="text-sm font-semibold text-emerald-700">替换凭证已上传</p>
                <p className="mt-1 text-2xl font-bold text-emerald-800">{voucherUploadedRows.length}</p>
                <p className="mt-1 text-xs text-emerald-600">点击显示已上传列表</p>
              </button>
              <button
                type="button"
                onClick={() => setVoucherUploadFilter("waitingSpec")}
                className={`rounded-lg border px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 ${voucherUploadFilter === "waitingSpec" ? "border-amber-400 bg-amber-50 ring-2 ring-amber-100" : "border-amber-200 bg-white hover:bg-amber-50"}`}
              >
                <p className="text-sm font-semibold text-amber-700">未收到配置表</p>
                <p className="mt-1 text-2xl font-bold text-amber-800">{signedChangeRowsWaitingSpec.length}</p>
                <p className="mt-1 text-xs text-amber-600">配置表完成后自动移至“替换凭证未上传”</p>
              </button>
            </div>
          </div>
        ) : null}

        <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-slate-700">Model 汇总</p>
            <button
              type="button"
              onClick={() => setSelectedModel("all")}
              className={`rounded px-2 py-1 text-xs ${selectedModel === "all" ? "bg-blue-600 text-white" : "bg-blue-100 text-blue-800"}`}
            >
              全部车型 ({rowsForModelSummary.length})
            </button>
          </div>
          <div className="space-y-2 text-sm text-slate-700">
            {modelSummary.map((row) => (
              <div key={`row-${row.group}`} className="flex flex-wrap items-center gap-2">
                <span className="min-w-10 font-semibold">{row.group}:</span>
                {row.items.map(([modelCode, count]) => (
                  <button key={`${row.group}-${modelCode}`} type="button" onClick={() => setSelectedModel(modelCode)} className={`rounded px-2 py-1 text-xs ${selectedModel === modelCode ? "bg-blue-600 text-white" : "bg-blue-100 text-blue-800"}`}>{modelCode} ({count})</button>
                ))}
              </div>
            ))}
            {!modelSummary.length ? <div className="text-slate-400">-</div> : null}
          </div>
        </div>
      </section>

      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-100 text-left text-slate-700">
              <tr>
                {isSelectionMode ? <th className="whitespace-nowrap px-3 py-2 font-semibold"><input type="checkbox" checked={allSelectableChecked} onChange={(e) => setSelectedChassis(e.target.checked ? Object.fromEntries(rowsForTab.map((row) => [row.chassis, true])) : {})} /></th> : null}
                {tab === "pending" ? <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Select", "选择")}</th> : null}
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Chassis", "车架号")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "VIN Number", "VIN Number")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Cancel Status", "取消状态")}</th>
                {orderCategoryFilter === "signedchange" ? <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Current Status", "当前状态")}</th> : null}
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Dealer", "经销商")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Model", "车型")}</th>
                {!isSrmSrvPage && <th scope="col" className="whitespace-nowrap px-3 py-2 font-semibold">48v</th>}
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Model Year", "年款")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Signed Off Date", "签字日期")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Order Filter", "订单筛选分类")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Description", "描述")}</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">Spec（英文配置单）</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">Plan（布局图）</th>
                {orderCategoryFilter === "signedchange" ? <th className="whitespace-nowrap px-3 py-2 font-semibold">配置表已完成</th> : null}
                {orderCategoryFilter === "signedchange" ? <th className="whitespace-nowrap px-3 py-2 font-semibold">上传替换凭证</th> : null}
                {orderCategoryFilter === "signedchange" ? <th className="whitespace-nowrap px-3 py-2 font-semibold">删除 request</th> : null}
                {tab === "completed" || tab === "rejected" ? <th className="whitespace-nowrap px-3 py-2 font-semibold">{tr(lang, "Action", "操作")}</th> : null}
              </tr>
            </thead>
            <tbody>
              {rowsForTab.map((row) => (
                <tr key={row.chassis} className={`border-t ${approvedSignedChangeChassisSet.has(row.chassis) && hasV2ByChassis[row.chassis] ? "border-rose-200 bg-rose-50/60" : "border-slate-100"}`}>
                  {isSelectionMode ? <td className="whitespace-nowrap px-3 py-2"><input type="checkbox" checked={Boolean(selectedChassis[row.chassis])} onChange={(e) => setSelectedChassis((prev) => ({ ...prev, [row.chassis]: e.target.checked }))} /></td> : null}
                  {tab === "pending" ? <td className="whitespace-nowrap px-3 py-2"><input type="checkbox" checked={Boolean(selected[row.chassis])} onChange={(e) => setSelected((prev) => ({ ...prev, [row.chassis]: e.target.checked }))} /></td> : null}
                  <td className="whitespace-nowrap px-3 py-2 font-medium">
                    {row.chassis}
                    {approvedSignedChangeChassisSet.has(row.chassis) && hasV2ByChassis[row.chassis] ? (
                      <span className="ml-2 rounded bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-700">新配置表已收到</span>
                    ) : null}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">{row.vinNumber || "-"}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.isCancelled ? <span className="rounded bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-700">订单被取消 / 待取消</span> : "-"}</td>
                  {orderCategoryFilter === "signedchange" ? (
                    <td className="whitespace-nowrap px-3 py-2">
                      <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ring-1 ${statusClass[row.currentStatusKey] ?? "bg-slate-100 text-slate-700 ring-slate-200"}`}>
                        {row.currentStatusLabel || "-"}
                      </span>
                    </td>
                  ) : null}
                  <td className="whitespace-nowrap px-3 py-2">{row.dealer || "-"}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.model || "-"}</td>
                  {!isSrmSrvPage && <td className="whitespace-nowrap px-3 py-2">{chassisWith48V.has(row.chassis) ? "48V" : ""}</td>}
                  <td className="whitespace-nowrap px-3 py-2">{row.modelYear || "-"}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.signedOff || "-"}</td>
                  <td className="whitespace-nowrap px-3 py-2">{row.orderFilterTag || "-"}</td>
                  <td className="px-3 py-2">
                    {approvedSignedChangeChassisSet.has(row.chassis) ? (
                      <div className="space-y-1">
                        <div className="max-w-[420px] whitespace-pre-wrap break-words" title={approvedSignedChangeDescriptionByChassis[row.chassis] || "-"}>
                          {approvedSignedChangeDescriptionByChassis[row.chassis] || "-"}
                        </div>
                        <div className={`text-xs ${hasV2ByChassis[row.chassis] ? "text-rose-600" : "text-amber-700"}`}>
                          {hasV2ByChassis[row.chassis] ? "新配置表已收到" : "等待新配置表（SpecPlan v2）"}
                        </div>
                      </div>
                    ) : "-"}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {approvedSignedChangeChassisSet.has(row.chassis) && !hasV2ByChassis[row.chassis] ? (
                      <span className="text-xs text-slate-400">-</span>
                    ) : (
                      <button type="button" onClick={() => specByChassis[row.chassis] && triggerDirectDownload(specByChassis[row.chassis])} disabled={!specByChassis[row.chassis]} className="rounded border px-2 py-1 disabled:opacity-40">{tr(lang, "Download", "下载")}</button>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {approvedSignedChangeChassisSet.has(row.chassis) && !hasV2ByChassis[row.chassis] ? (
                      <span className="text-xs text-slate-400">-</span>
                    ) : (
                      <button type="button" onClick={() => planByChassis[row.chassis] && triggerDirectDownload(planByChassis[row.chassis])} disabled={!planByChassis[row.chassis]} className="rounded border px-2 py-1 disabled:opacity-40">{tr(lang, "Download", "下载")}</button>
                    )}
                  </td>
                  {orderCategoryFilter === "signedchange" ? <td className="whitespace-nowrap px-3 py-2">{row.completed ? "已完成" : "未完成"}</td> : null}
                  {orderCategoryFilter === "signedchange" ? <td className="whitespace-nowrap px-3 py-2">
                    {row.completed ? (
                      <div className={`inline-flex items-center gap-2 rounded-xl border p-1.5 shadow-sm ${savedMap[row.chassis]?.replacementVoucherUrl ? "border-emerald-200 bg-emerald-50/80" : "border-rose-200 bg-rose-50/80"}`}>
                        {savedMap[row.chassis]?.replacementVoucherUrl ? (
                          <button
                            type="button"
                            onClick={() => openVoucherPopup(getCloudflareVoucherUrl(row.chassis, savedMap[row.chassis]?.replacementVoucherUrl))}
                            className="rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-700 shadow-sm transition hover:border-emerald-500 hover:bg-emerald-100"
                          >
                            已上传 · 点击查看
                          </button>
                        ) : <span className="px-2 text-xs font-semibold text-rose-600">未上传</span>}
                        <label className="cursor-pointer rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 shadow-sm transition hover:border-indigo-500 hover:bg-indigo-50">
                          {uploadingVoucherFor === row.chassis ? "上传中..." : savedMap[row.chassis]?.replacementVoucherUrl ? "重新上传" : "上传替换凭证"}
                          <input type="file" accept="image/*,application/pdf" className="hidden" disabled={uploadingVoucherFor === row.chassis} onChange={(event) => { const file = event.target.files?.[0]; if (file) uploadReplacementVoucherFromDesktop(row, file); event.currentTarget.value = ""; }} />
                        </label>
                      </div>
                    ) : <span className="inline-flex rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-700">等待配置表完成</span>}
                  </td> : null}
                  {orderCategoryFilter === "signedchange" ? (
                    <td className="whitespace-nowrap px-3 py-2">
                      <button
                        type="button"
                        onClick={() => deleteSignedChangeRequest(row)}
                        disabled={deletingRequestFor === row.chassis}
                        className="rounded-md border border-rose-300 bg-rose-50 px-3 py-1.5 font-medium text-rose-700 hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {deletingRequestFor === row.chassis ? "删除中..." : "删除"}
                      </button>
                    </td>
                  ) : null}
                  {tab === "completed" ? <td className="whitespace-nowrap px-3 py-2"><button type="button" onClick={() => undoCompleted(row)} disabled={saving} className="rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-amber-800 hover:bg-amber-100 disabled:opacity-50">{tr(lang, "Undo", "撤销")}</button></td> : null}
                  {tab === "rejected" ? <td className="whitespace-nowrap px-3 py-2"><button type="button" onClick={() => markRejectedAsCompleted(row)} disabled={saving} className="rounded-md bg-emerald-600 px-3 py-1.5 text-white hover:bg-emerald-700 disabled:opacity-50">已完成</button></td> : null}
                </tr>
              ))}
              {rowsForTab.length === 0 ? (
                <tr>
                  <td colSpan={tableColSpan} className="px-3 py-8 text-center text-slate-500">{tr(lang, "No rows in this tab.", "当前 tab 无数据。")}</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>

      {showDeletedRequests ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true" aria-label="已删除的签字后更改 requests">
          <div className="max-h-[85vh] w-full max-w-4xl overflow-hidden rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b px-5 py-4">
              <div>
                <h3 className="text-lg font-semibold text-slate-900">之前删除的内容</h3>
                <p className="text-xs text-slate-500">这些 request 只做了删除标记，原始内容仍保留。</p>
              </div>
              <button type="button" onClick={() => setShowDeletedRequests(false)} className="rounded border px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50">关闭</button>
            </div>
            <div className="max-h-[70vh] overflow-auto p-5">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-100 text-left text-slate-700">
                  <tr>
                    <th className="px-3 py-2">车架号</th>
                    <th className="px-3 py-2">描述</th>
                    <th className="px-3 py-2">Request ID</th>
                    <th className="px-3 py-2">删除时间</th>
                  </tr>
                </thead>
                <tbody>
                  {deletedSignedChangeTickets.map((ticket) => (
                    <tr key={ticket.id} className="border-t border-slate-100 align-top">
                      <td className="whitespace-nowrap px-3 py-2 font-medium">{ticket.normalizedChassis}</td>
                      <td className="max-w-md whitespace-pre-wrap break-words px-3 py-2">{ticket.description || "-"}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-500">{ticket.id}</td>
                      <td className="whitespace-nowrap px-3 py-2">{ticket.deletedAt ? new Date(ticket.deletedAt).toLocaleString("zh-CN") : "-"}</td>
                    </tr>
                  ))}
                  {!deletedSignedChangeTickets.length ? <tr><td colSpan={4} className="px-3 py-8 text-center text-slate-500">暂无已删除内容</td></tr> : null}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
