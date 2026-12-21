export type RequisitionTicket = {
  type?: string;
  chassis?: string;
  vinNumber?: string;
  description?: string;
  createdAt?: number;
  approvals?: { techApproved?: boolean; productionApproved?: boolean };
  status?: "unread" | "approved";
  deleted?: boolean;
  deletedAt?: number;
};

const isApprovedFlag = (value: unknown) => {
  if (value === true || value === 1) return true;
  const text = String(value ?? "").trim().toLowerCase();
  return text === "true" || text === "1" || text === "approved" || text === "yes" || text === "已批准";
};

export const isAfterSignedChangeApproved = (ticket: RequisitionTicket) => {
  const statusText = String(ticket.status ?? "").trim().toLowerCase();
  if (statusText === "approved" || statusText === "已批准") return true;
  return isApprovedFlag(ticket.approvals?.techApproved) && isApprovedFlag(ticket.approvals?.productionApproved);
};

export const isSignedChangeType = (value: unknown) => {
  const text = String(value ?? "").trim().toLowerCase();
  return text === "after-signed-off-change" || text.includes("signed-off-change") || text.includes("签字后更改");
};

export const buildSpecPlanMaps = (raw: unknown) => {
  const specByChassis: Record<string, string> = {};
  const planByChassis: Record<string, string> = {};
  const hasV2ByChassis: Record<string, boolean> = {};

  const extractPayload = (payload: any) => {
    if (!payload || typeof payload !== "object") return { source: payload, hasV2: false, forceHideLegacy: false };
    const hasVersionKeys = Object.prototype.hasOwnProperty.call(payload, "v1") || Object.prototype.hasOwnProperty.call(payload, "v2");
    if (!hasVersionKeys) return { source: payload, hasV2: false, forceHideLegacy: false };
    const v2 = (payload as any).v2;
    if (v2 && typeof v2 === "object") return { source: v2, hasV2: true, forceHideLegacy: false };
    return { source: null, hasV2: false, forceHideLegacy: true };
  };

  const put = (chassisRaw: unknown, payload: any) => {
    const chassis = String(chassisRaw ?? "").trim().toUpperCase();
    if (!chassis || !payload || typeof payload !== "object") return;
    const resolved = extractPayload(payload);
    if (resolved.hasV2) hasV2ByChassis[chassis] = true;
    if (resolved.forceHideLegacy) return;
    if (typeof resolved.source?.spec === "string" && resolved.source.spec.trim()) specByChassis[chassis] = resolved.source.spec;
    if (typeof resolved.source?.plan === "string" && resolved.source.plan.trim()) planByChassis[chassis] = resolved.source.plan;
  };
  if (Array.isArray(raw)) {
    raw.forEach((item) => put((item as any)?.Chassis ?? (item as any)?.chassis, item));
    return { specByChassis, planByChassis, hasV2ByChassis };
  }
  if (raw && typeof raw === "object") {
    Object.entries(raw as Record<string, any>).forEach(([key, value]) => {
      if (value && typeof value === "object") put((value as any)?.Chassis ?? key, value);
    });
  }
  return { specByChassis, planByChassis, hasV2ByChassis };
};
