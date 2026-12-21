import { database, off, onValue, ref, type DataSnapshot } from './database';
import type { CampervanScheduleItem, DateTrack, SpecPlan } from '../types';
export { database };

export const subscribeToCampervanSchedule = (
  callback: (data: CampervanScheduleItem[]) => void,
  onError?: (error: Error) => void,
) => {
  const scheduleRef = ref(database, "campervanSchedule");

  const handler = (snapshot: DataSnapshot) => {
    const raw = snapshot.val();
    const list: CampervanScheduleItem[] = Object.entries(raw ?? {})
      .filter(([, item]) => Boolean(item))
      .map(([key, item]) => ({ ...(item as CampervanScheduleItem), _id: key }));
    callback(list);
  };

  onValue(scheduleRef, handler, onError);
  return () => off(scheduleRef, "value", handler);
};

/** -------------------- spec_plan -------------------- */
export const subscribeToSpecPlan = (
  callback: (data: SpecPlan | Record<string, any> | any[]) => void,
) => {
  const paths = ["spec_plan", "specPlan", "specplan"];
  const unsubs: Array<() => void> = [];

  paths.forEach((p) => {
    const r = ref(database, p);
    const handler = (snap: DataSnapshot) => {
      const val = snap.exists() ? snap.val() : null;
      if (
        val &&
        (Array.isArray(val) ? val.length > 0 : Object.keys(val).length > 0)
      ) {
        callback(val);
      }
    };
    onValue(r, handler);
    unsubs.push(() => off(r, "value", handler));
  });

  return () => unsubs.forEach((u) => u && u());
};

export const subscribeToDateTrack = (
  callback: (data: DateTrack | Record<string, any> | any[]) => void,
) => {
  const paths = ["dateTrack", "datetrack"];
  const unsubs: Array<() => void> = [];

  paths.forEach((p) => {
    const r = ref(database, p);
    const handler = (snap: DataSnapshot) => {
      const val = snap.exists() ? snap.val() : null;
      if (
        val &&
        (Array.isArray(val) ? val.length > 0 : Object.keys(val).length > 0)
      ) {
        callback(val);
      }
    };
    onValue(r, handler);
    unsubs.push(() => off(r, "value", handler));
  });

  return () => unsubs.forEach((u) => u && u());
};
