import { off, onValue, ref } from "@dealer/lib/database";

import { database } from "@dealer/lib/firebase";

import type { RequisitionTicket } from "./requisitionTypes";

export type VinChassisRecord = {
  vinNumber: string;
  chassisNumber: string;
  uploadedAt?: string;
};

export type VinChassisMap = Record<string, VinChassisRecord>;

export const VIN_CHASSIS_DB_PATH = "planningTargets/vinChassisMap";

export const normalizeChassisKey = (value: unknown) => String(value ?? "").trim().toUpperCase();
export const normalizeVinValue = (value: unknown) => String(value ?? "").trim().toUpperCase();

export const subscribeToVinChassisMap = (callback: (map: VinChassisMap) => void) => {
  const vinRef = ref(database, VIN_CHASSIS_DB_PATH);
  const handler = (snapshot: { val: () => unknown }) => {
    const raw = (snapshot.val() || {}) as Record<string, Partial<VinChassisRecord>>;
    const next: VinChassisMap = {};
    Object.entries(raw).forEach(([key, value]) => {
      const chassisNumber = normalizeChassisKey(value?.chassisNumber ?? key);
      const vinNumber = normalizeVinValue(value?.vinNumber);
      if (!chassisNumber || !vinNumber) return;
      next[chassisNumber] = {
        vinNumber,
        chassisNumber,
        uploadedAt: value?.uploadedAt,
      };
    });
    callback(next);
  };
  onValue(vinRef, handler);
  return () => off(vinRef, "value", handler);
};

export const subscribeToCancelledChassis = (callback: (chassisSet: Set<string>) => void) => {
  const ticketsRef = ref(database, "mes/requisitionTickets");
  const handler = (snapshot: { val: () => unknown }) => {
    const raw = (snapshot.val() || {}) as Record<string, RequisitionTicket>;
    const next = new Set<string>();
    Object.values(raw).forEach((ticket) => {
      if (!ticket || ticket.type !== "order-cancel") return;
      const ticketRecord = ticket as RequisitionTicket & { Chassis?: unknown; vinNumber?: unknown };
      const chassis = normalizeChassisKey(ticketRecord.chassis ?? ticketRecord.Chassis ?? ticketRecord.vinNumber);
      if (chassis) next.add(chassis);
    });
    callback(next);
  };
  onValue(ticketsRef, handler);
  return () => off(ticketsRef, "value", handler);
};

export const subscribeToApprovedCancelledChassis = subscribeToCancelledChassis;
