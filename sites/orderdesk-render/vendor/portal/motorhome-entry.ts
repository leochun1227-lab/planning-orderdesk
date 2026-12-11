// Dealer Portal (zyansaber/dealertest2) motorhome Master Production Schedule, bundled unchanged so Orderdesk uses exactly
// the SRV / SRM "Month / week commencing" dates the Portal page shows (/motorhome-schedule/schedule/srv|srm).
// Rebuild: scripts/build-portal-motorhome-schedule.sh
import { readMotorhomeState } from "@/pages/productionPlanning/sources";
import { buildSchedule } from "@/pages/motorhome/scheduling";
import { YEARS } from "@/pages/motorhome/store";
export { readMotorhomeState, buildSchedule, YEARS };
