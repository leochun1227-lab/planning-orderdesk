import type { ScheduleItem } from "@dealer/types";
import { parseDateToTimestamp, normalizeKey, extractScheduleRowsById, getDateTrackByChassis } from "./utils";

const normalizeChassis = normalizeKey;

export const getCurrentStatus = (
  schedule: ScheduleItem | Record<string, unknown>,
  dateTrack: Record<string, unknown> | undefined,
  isPgiDispatched = false,
) => {
  if (isPgiDispatched) return "Dispatched from AU Factory";
  if (parseDateToTimestamp(dateTrack?.["Received in Melbourne"]) != null) return "Melbourn Factory";
  if (parseDateToTimestamp(dateTrack?.melbournePortDate) != null) return "Melbourn Port";
  if (parseDateToTimestamp(dateTrack?.["Left Port"]) != null) return "On the sea";
  if (parseDateToTimestamp(dateTrack?.estLeavngPort) != null) return "waiting in port";
  if (parseDateToTimestamp(dateTrack?.leavingFactory) != null) return "Leaving factory from Longtree";
  if (parseDateToTimestamp(dateTrack?.finishGoods) != null) return "Finishedin Longtree";
  if (parseDateToTimestamp(dateTrack?.assemblyLine) != null) return "Assembly line Longtree";
  if (parseDateToTimestamp(dateTrack?.chassisWelding) != null) return "Chassis welding in Longtree";
  if (parseDateToTimestamp(schedule?.["Signed Plans Received"]) != null) return "Not Start in Longtree";
  if (parseDateToTimestamp(schedule?.["Order Received Date"]) != null) return "not confirmed orders";
  return "-";
};

export function buildPgiRecordSet(raw: unknown): Set<string> {
const set = new Set<string>();

      if (typeof raw === "string") {
        raw
          .split(/\r?\n/)
          .map((x) => normalizeChassis(x))
          .filter(Boolean)
          .forEach((chassis) => set.add(chassis));
      } else if (Array.isArray(raw)) {
        raw
          .map((item) => normalizeChassis(item?.chassis ?? item?.Chassis ?? item))
          .filter(Boolean)
          .forEach((chassis) => set.add(chassis));
      } else if (raw && typeof raw === "object") {
        Object.entries(raw as Record<string, any>).forEach(([key, value]) => {
          const chassisFromKey = normalizeChassis(key);
          if (chassisFromKey) set.add(chassisFromKey);

          const chassisFromValue = normalizeChassis(value?.chassis ?? value?.Chassis ?? "");
          if (chassisFromValue) set.add(chassisFromValue);
        });
      }
  return set;
}

type RecordValue = Record<string, unknown>;
const meaningful = (value: unknown) => {
  const text = String(value ?? "").trim();
  return Boolean(text) && !["-", "--", "N/A", "NA", "NULL", "UNDEFINED"].includes(text.toUpperCase());
};
const firstText = (...values: unknown[]) => String(values.find(meaningful) ?? "").trim();

export function buildSeriesVehicleStatusMap(scheduleRaw: unknown, campervanRaw: unknown, dateTrackRaw: unknown, pgiRaw: unknown) {
  const schedules = new Map<string, RecordValue>();
  for (const item of extractScheduleRowsById(scheduleRaw)) {
    const chassis = normalizeChassis(item.Chassis);
    if (chassis) schedules.set(chassis, { ...item });
  }
  const campers = campervanRaw && typeof campervanRaw === "object" ? Object.values(campervanRaw) : [];
  for (const item of campers) {
    if (!item || typeof item !== "object") continue;
    const record = item as RecordValue;
    const chassis = normalizeChassis(firstText(record.chassisNumber, record.Chassis, record.vinNumber));
    if (!chassis) continue;
    const mapped: RecordValue = {
      "Order Received Date": firstText(record.vehicleOrderDate, record["Order Received Date"]),
      "Signed Plans Received": firstText(record.signedOrderReceived, record["Signed Plans Received"]),
    };
    const current = { ...(schedules.get(chassis) || {}) };
    for (const [key, value] of Object.entries(mapped)) {
      if (!meaningful(current[key]) && meaningful(value)) current[key] = value;
    }
    schedules.set(chassis, current);
  }
  const dateTrack = getDateTrackByChassis(dateTrackRaw);
  const dispatched = buildPgiRecordSet(pgiRaw);
  const chassisKeys = new Set([...schedules.keys(), ...Object.keys(dateTrack), ...dispatched]);
  return new Map([...chassisKeys].map((chassis) => [
    chassis, getCurrentStatus(schedules.get(chassis) || {}, dateTrack[chassis], dispatched.has(chassis)),
  ]));
}
