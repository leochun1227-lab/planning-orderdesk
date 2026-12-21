import { get, ref } from "@dealer/lib/database";

import { database } from "@dealer/lib/firebase";

import type { RequisitionTicket } from "./requisitionTypes";
import { ticketTypeLabelZh } from "./requisitionTypes";

export const REQUISITION_EMAIL_TEMPLATE_ID = "template_5w6vbcb";
const REQUISITION_EMAIL_SETTINGS_DB_PATH = "planningintegration/requisitionEmailSettings";

export type RequisitionOperationId =
  | "request_submit_au_date"
  | "request_submit_domestic_month"
  | "request_submit_after_signed_change"
  | "status_approve_tech"
  | "status_approve_production_change_date"
  | "status_approve_production_after_signed"
  | "status_production_unreachable";

export type RequisitionEmailOperationGroup = "request" | "status";

export type RequisitionEmailOperationDefinition = {
  id: RequisitionOperationId;
  group: RequisitionEmailOperationGroup;
  label: string;
  defaultSubject: string;
  defaultBody: string;
};

export type RequisitionEmailOperationSetting = {
  enabled: boolean;
  toEmail: string;
  toName: string;
  subject: string;
  body: string;
};

export type RequisitionEmailSettings = Record<RequisitionOperationId, RequisitionEmailOperationSetting>;

export const REQUISITION_EMAIL_OPERATIONS: RequisitionEmailOperationDefinition[] = [
  {
    id: "request_submit_au_date",
    group: "request",
    label: "提交澳洲日期",
    defaultSubject: "[计划请求] 提交澳洲生产日期 - {{chassis}}",
    defaultBody: "已提交澳洲生产日期请求。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n申请澳洲日期：{{requested_date}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
  {
    id: "request_submit_domestic_month",
    group: "request",
    label: "提交国内月份",
    defaultSubject: "[计划请求] 提交国内生产月份 - {{chassis}}",
    defaultBody: "已提交国内生产月份请求。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n国内月份编码：{{domestic_month_code}}\n申请澳洲日期：{{requested_date}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
  {
    id: "request_submit_after_signed_change",
    group: "request",
    label: "提交签字后更改",
    defaultSubject: "[计划请求] 提交签字后更改 - {{chassis}}",
    defaultBody: "已提交签字后更改请求。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
  {
    id: "status_approve_tech",
    group: "status",
    label: "技术批准",
    defaultSubject: "[计划请求] 技术批准完成 - {{chassis}}",
    defaultBody: "技术审批已完成。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
  {
    id: "status_approve_production_change_date",
    group: "status",
    label: "生产批准（改生产日期）",
    defaultSubject: "[计划请求] 生产批准（改生产日期）- {{chassis}}",
    defaultBody: "生产审批已完成（更改生产日期）。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n申请澳洲日期：{{requested_date}}\n国内月份编码：{{domestic_month_code}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
  {
    id: "status_approve_production_after_signed",
    group: "status",
    label: "生产批准（签字后更改）",
    defaultSubject: "[计划请求] 生产批准（签字后更改）- {{chassis}}",
    defaultBody: "生产审批已完成（签字后更改）。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
  {
    id: "status_production_unreachable",
    group: "status",
    label: "生产无法达到",
    defaultSubject: "[计划请求] 生产无法达到 - {{chassis}}",
    defaultBody: "生产确认无法达到。\n操作：{{operation_label}}\n底盘号：{{chassis}}\n车型类型：{{ticket_type}}\n最早离港时间：{{earliest_departure_date}}\n申请澳洲日期：{{requested_date}}\n国内月份编码：{{domestic_month_code}}\n说明：{{description}}\n操作人：{{actor}}\n时间：{{action_at}}\n来源页面：{{page_source}}",
  },
];

const operationDefinitionMap = Object.fromEntries(REQUISITION_EMAIL_OPERATIONS.map((item) => [item.id, item])) as Record<RequisitionOperationId, RequisitionEmailOperationDefinition>;

export const defaultRequisitionEmailSettings = (): RequisitionEmailSettings => {
  const settings = {} as RequisitionEmailSettings;
  REQUISITION_EMAIL_OPERATIONS.forEach((operation) => {
    settings[operation.id] = {
      enabled: false,
      toEmail: "",
      toName: "",
      subject: operation.defaultSubject,
      body: operation.defaultBody,
    };
  });
  return settings;
};

export const normalizeRequisitionEmailSettings = (raw: unknown): RequisitionEmailSettings => {
  const base = defaultRequisitionEmailSettings();
  if (!raw || typeof raw !== "object") return base;

  const obj = raw as Record<string, unknown>;
  REQUISITION_EMAIL_OPERATIONS.forEach((operation) => {
    const item = obj[operation.id];
    if (!item || typeof item !== "object") return;
    const entry = item as Record<string, unknown>;
    base[operation.id] = {
      enabled: Boolean(entry.enabled),
      toEmail: String(entry.toEmail ?? "").trim(),
      toName: String(entry.toName ?? "").trim(),
      subject: String(entry.subject ?? operation.defaultSubject),
      body: String(entry.body ?? operation.defaultBody),
    };
  });

  return base;
};

const interpolateTemplate = (template: string, vars: Record<string, string>) => {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => vars[key] ?? "");
};

export const loadRequisitionEmailSettings = async () => {
  const snapshot = await get(ref(database, REQUISITION_EMAIL_SETTINGS_DB_PATH));
  return normalizeRequisitionEmailSettings(snapshot.val());
};

export const sendRequisitionOperationEmail = async ({
  operationId,
  ticket,
  actor,
  pageSource,
}: {
  operationId: RequisitionOperationId;
  ticket: Pick<RequisitionTicket, "type" | "chassis" | "requestedDate" | "domesticMonthCode" | "description" | "earliestDepartureDate">;
  actor: string;
  pageSource: string;
}) => {
  const settings = await loadRequisitionEmailSettings();
  const operationConfig = settings[operationId];
  if (!operationConfig?.enabled || !operationConfig.toEmail.trim()) return;

  const serviceId = import.meta.env.VITE_EMAILJS_SERVICE_ID;
  const publicKey = import.meta.env.VITE_EMAILJS_PUBLIC_KEY;
  if (!serviceId || !publicKey) throw new Error("Missing EmailJS configuration");

  const definition = operationDefinitionMap[operationId];
  const actionAt = new Date().toISOString();

  const vars: Record<string, string> = {
    operation: operationId,
    operation_label: definition.label,
    chassis: String(ticket.chassis ?? "").trim(),
    ticket_type: ticketTypeLabelZh(ticket.type),
    requested_date: String(ticket.requestedDate ?? "").trim(),
    domestic_month_code: String(ticket.domesticMonthCode ?? "").trim(),
    description: String(ticket.description ?? "").trim(),
    earliest_departure_date: String(ticket.earliestDepartureDate ?? "").trim(),
    actor: actor.trim(),
    action_at: actionAt,
    page_source: pageSource,
  };

  const subject = interpolateTemplate(operationConfig.subject, vars);
  const message = interpolateTemplate(operationConfig.body, vars);

  const response = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      service_id: serviceId,
      template_id: REQUISITION_EMAIL_TEMPLATE_ID,
      user_id: publicKey,
      template_params: {
        to_email: operationConfig.toEmail,
        to_name: operationConfig.toName || operationConfig.toEmail,
        subject,
        message,
        ...vars,
      },
    }),
  });
  if (!response.ok) throw new Error(`EmailJS returned ${response.status}`);
};

export { REQUISITION_EMAIL_SETTINGS_DB_PATH };
