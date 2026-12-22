// UI hints only. Each API operation is authorized on the server.
export type DealerPage = 'spec' | 'request' | 'status';
export interface PlanningSession {
  username: string;
  mobileOnly?: boolean;
  direct?: boolean;
  pages: DealerPage[];
  type: 'admin' | 'user';
  canWrite: boolean;
  canMarkProductionUnreachable: boolean;
}
let session: PlanningSession | null = null;
export const loadSession = () => session;
export const setSession = (value: PlanningSession | null) => { session = value; };
export const isAdmin = (user: PlanningSession | null) => user?.type === 'admin';
