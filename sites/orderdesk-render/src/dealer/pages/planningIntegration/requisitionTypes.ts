export type RequisitionTicketType = "change-production-date" | "after-signed-off-change" | "order-cancel" | "batch-delete";
export type RequisitionChangeProductionMode = "australia-date" | "domestic-month" | "expedite";
export type RequisitionOrderCategory = "customer-order" | "management-order";
export type RequisitionPriority = "normal" | "important" | "urgent";

export type RequisitionApprovalState = {
  techApproved?: boolean;
  productionApproved?: boolean;
  productionUnreachable?: boolean;
};

export type RequisitionTicket = {
  id: string;
  type: RequisitionTicketType;
  changeMode?: RequisitionChangeProductionMode;
  chassis: string;
  currentfactory?: string;
  customerName?: string;
  orderCategory?: RequisitionOrderCategory;
  priority?: RequisitionPriority;
  requestedDate?: string;
  domesticMonthCode?: string;
  description?: string;
  batchGroupId?: string;
  batchDeleteReason?: string;
  specUrl?: string;
  planUrl?: string;
  approvals?: RequisitionApprovalState;
  earliestDepartureDate?: string;
  adminChecklist?: {
    adminFeeAdded?: boolean;
    bomUpdated?: boolean;
    specialRequestChecked?: boolean;
    comment?: string;
    updatedAt?: number;
    updatedBy?: string;
  };
  status?: "unread" | "approved";
  deleted?: boolean;
  deletedAt?: number;
  createdAt: number;
};

export const isApprovedFlag = (value: unknown) => {
  if (value === true || value === 1) return true;
  const text = String(value ?? "").trim().toLowerCase();
  return text === "true" || text === "1" || text === "approved" || text === "yes" || text === "已批准";
};

export const isTicketFinalApproved = (ticket: Pick<RequisitionTicket, "type" | "approvals" | "status">) => {
  const statusText = String(ticket.status ?? "").trim().toLowerCase();
  if (statusText === "approved" || statusText === "已批准") return true;
  if (ticket.type === "change-production-date") {
    return isApprovedFlag(ticket.approvals?.productionApproved) || isApprovedFlag(ticket.approvals?.productionUnreachable);
  }
  if (ticket.type === "order-cancel" || ticket.type === "batch-delete") return isApprovedFlag(ticket.approvals?.productionApproved);
  if (ticket.type === "after-signed-off-change") {
    return isApprovedFlag(ticket.approvals?.techApproved) && isApprovedFlag(ticket.approvals?.productionApproved);
  }
  return false;
};

export const ticketTypeLabelZh = (ticketType: RequisitionTicketType) => {
  if (ticketType === "change-production-date") return "更改生产日期";
  if (ticketType === "order-cancel") return "订单取消";
  if (ticketType === "batch-delete") return "批量删除";
  return "签字后更改";
};
