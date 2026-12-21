import { useEffect, useMemo, useState } from "react";
import { off, onValue, ref } from "@dealer/lib/database";

import { database, subscribeToCampervanSchedule, subscribeToDateTrack } from "@dealer/lib/firebase";
import type { CampervanScheduleItem, ScheduleItem } from "@dealer/types";

import type { DateTrackRecord, Row } from "./types";
import { extractScheduleRowsById, getDateTrackByChassis, normalizeKey } from "./utils";

const normalizeChassis = (value: unknown) => String(value ?? "").trim().toUpperCase();
const textValue = (value: unknown) => String(value ?? "").trim();
const isMeaningfulText = (value: unknown) => {
  const text = textValue(value);
  if (!text) return false;
  const upper = text.toUpperCase();
  return upper !== "-" && upper !== "--" && upper !== "N/A" && upper !== "NA" && upper !== "NULL" && upper !== "UNDEFINED";
};

const firstNonEmpty = (...values: unknown[]) => {
  for (const value of values) {
    if (!isMeaningfulText(value)) continue;
    return textValue(value);
  }
  return "";
};

const pickText = (obj: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    if (!isMeaningfulText(obj[key])) continue;
    return textValue(obj[key]);
  }
  return "";
};

const toScheduleLikeFromCampervan = (item: CampervanScheduleItem): ScheduleItem & Record<string, unknown> => {
  const source = (item ?? {}) as Record<string, unknown>;
  const chassis = firstNonEmpty(item?.chassisNumber, source.Chassis, item?.vinNumber);
  return {
    Chassis: chassis,
    Customer: firstNonEmpty(item?.customer, source.Customer, source.customer),
    Dealer: firstNonEmpty(item?.dealer, source.Dealer, source.dealer),
    Model: firstNonEmpty(item?.model, source.Model, source.model),
    "Model Year": firstNonEmpty(
      source["Model Year"],
      source.ModelYear,
      source.modelYear,
      source.modelyear,
      source.Year,
      source.year,
    ),
    "Forecast Production Date": firstNonEmpty(item?.forecastProductionDate, source["Forecast Production Date"], source.forecastProductionDate),
    "Regent Production": firstNonEmpty(item?.regentProduction, source["Regent Production"], source.regentProduction),
    "Request Delivery Date": firstNonEmpty(item?.vehiclePlannedEta, source["Request Delivery Date"]),
    "Order Received Date": firstNonEmpty(item?.vehicleOrderDate, source["Order Received Date"]),
    "Signed Plans Received": firstNonEmpty(item?.signedOrderReceived, source["Signed Plans Received"]),
    "PO Number": pickText(source, ["PO Number", "poNumber"]),
    Vendor: pickText(source, ["Vendor", "vendor"]),
    Index1: "",
    Rank1: "",
    Rank2: "",
    "BOM Number": pickText(source, ["BOM Number", "Bom Number", "bomNumber"]),
    "LT Salesorder number": pickText(source, ["LT Salesorder number", "LT Salesorder Number", "ltSalesorderNumber"]),
    "PO Date": pickText(source, ["PO Date", "poDate"]),
    "Sales Order Number": pickText(source, ["Sales Order Number", "salesOrderNumber"]),
    "Vin Number": textValue(item?.vinNumber),
    duration: textValue(item?.duration),
    eurPartsEta: textValue(item?.eurPartsEta),
    eurPartsOrderDate: textValue(item?.eurPartsOrderDate),
    latestEurPartsOrder: textValue(item?.latestEurPartsOrder),
    latestLongtreePartsOrder: textValue(item?.latestLongtreePartsOrder),
    latestVehicleOrder: textValue(item?.latestVehicleOrder),
    longtreePartsEta: textValue(item?.longtreePartsEta),
    longtreePartsOrderDate: textValue(item?.longtreePartsOrderDate),
    productionPlannedEndDate: textValue(item?.productionPlannedEndDate),
    productionPlannedStartDate: textValue(item?.productionPlannedStartDate),
    rowNumber: (item as any)?.rowNumber ?? null,
    vehicle: textValue(item?.vehicle),
    vehiclePlannedEta: textValue(item?.vehiclePlannedEta),
  };
};

// Keep the Portal schedule merge rules without subscribing to unrelated pricing and target tables.
export function useRequisitionRows() {
  const [schedule, setSchedule] = useState<ScheduleItem[]>([]);
  const [campervanSchedule, setCampervanSchedule] = useState<CampervanScheduleItem[]>([]);
  const [dateTrack, setDateTrack] = useState<Record<string, DateTrackRecord>>({});

  const [ready, setReady] = useState({ schedule: false, campervanSchedule: false });
  const markReady = (key: keyof typeof ready) => {
    setReady((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  };

  useEffect(() => {
    const scheduleRef = ref(database, "schedule");
    const handler = (snapshot: any) => {
      setSchedule(extractScheduleRowsById(snapshot.val()));
      markReady("schedule");
    };
    onValue(scheduleRef, handler);
    const unsubDateTrack = subscribeToDateTrack((data) => {
      setDateTrack(getDateTrackByChassis(data));
    });
    const unsubCampervanSchedule = subscribeToCampervanSchedule((data) => {
      setCampervanSchedule(data);
      markReady("campervanSchedule");
    });

    return () => {
      off(scheduleRef, "value", handler);
      unsubCampervanSchedule?.();
      unsubDateTrack?.();
    };
  }, []);

  const mergedSchedule = useMemo<ScheduleItem[]>(() => {
    const mergedByChassis = new Map<string, ScheduleItem & Record<string, unknown>>();

    schedule.forEach((item) => {
      const chassis = normalizeChassis((item as any)?.Chassis);
      if (!chassis) return;
      mergedByChassis.set(chassis, { ...(item as any), Chassis: chassis });
    });

    campervanSchedule.forEach((item) => {
      const mapped = toScheduleLikeFromCampervan(item);
      const chassis = normalizeChassis((mapped as any)?.Chassis);
      if (!chassis) return;
      const existing = mergedByChassis.get(chassis);
      if (!existing) {
        mergedByChassis.set(chassis, mapped);
        return;
      }

      const next = { ...existing } as Record<string, unknown>;
      Object.entries(mapped).forEach(([key, value]) => {
        const existingHasValue = isMeaningfulText(next[key]);
        const incomingHasValue = isMeaningfulText(value);
        if (!existingHasValue && incomingHasValue) next[key] = value;
      });
      mergedByChassis.set(chassis, next as ScheduleItem & Record<string, unknown>);
    });

    return Array.from(mergedByChassis.values());
  }, [schedule, campervanSchedule]);

  const rows = useMemo<Row[]>(() =>
    mergedSchedule.filter((item) => normalizeKey(item?.Chassis)).map((item) => {
      const chassis = normalizeKey(item?.Chassis);
      return { chassis, schedule: item, dateTrack: dateTrack[chassis] };
    }), [mergedSchedule, dateTrack]);

  // DateTrack has no event for an empty database and is optional for customer lookup.
  return { rows, ready: ready.schedule && ready.campervanSchedule };
}
