export type PlanningLang = "en" | "zh";

export const tr = (lang: PlanningLang, en: string, zh: string) =>
  lang === "zh" ? zh : en;

const statusMap: Record<string, { en: string; zh: string }> = {
  longtreeScheduling: { en: "Longtree Scheduling", zh: "Longtree排产" },
  productionCommencedRegent: {
    en: "Production Commenced Regent",
    zh: "Regent 开始生产",
  },
  productionInProgress: { en: "Production In Progress", zh: "生产中" },
  offLine: { en: "Off Line", zh: "下线" },
  shipped: { en: "Shipped", zh: "已发货" },
  departedPort: { en: "Departed Port", zh: "离开港口" },
  finished: { en: "Finished", zh: "已完成" },
  "Melbourn Factory": { en: "Melbourn Factory", zh: "墨尔本工厂" },
  "not confirmed orders": { en: "not confirmed orders", zh: "未确认订单" },
  "Not Start in Longtree": {
    en: "Not Start in Longtree",
    zh: "未开始",
  },
  "Dispatched from AU Factory": { en: "Dispatched from AU Factory", zh: "澳洲工厂发出" },
  "Chassis welding in Longtree": {
    en: "Chassis welding in Longtree",
    zh: "Longtree 底盘焊接",
  },
  "Assembly line Longtree": {
    en: "Assembly line Longtree",
    zh: "Longtree 总装线",
  },
  "Finishedin Longtree": { en: "Finishedin Longtree", zh: "Longtree 已完工" },
  "Finished+waiting in port": {
    en: "Finished + waiting in port",
    zh: "Longtree 已完工港口等待",
  },
  "Leaving factory from Longtree": {
    en: "Leaving factory from Longtree",
    zh: "Longtree 出厂",
  },
  "waiting in port": { en: "waiting in port", zh: "港口等待" },
  "On the sea": { en: "On the sea", zh: "海运中" },
  "Melbourn Port": { en: "Melbourn Port", zh: "墨尔本港" },
  "semi van": { en: "Semi Van", zh: "半成品车 (semi van)" },
  "in production au": { en: "In Production AU", zh: "澳洲生产中" },
  "ready for dispatch": { en: "Ready for dispatch", zh: "生产完成待发" },
};

export const statusText = (lang: PlanningLang, value: string) => {
  const found = statusMap[value];
  if (!found) return value;
  return lang === "zh" ? found.zh : found.en;
};

export const metricText = (lang: PlanningLang, metric: string) => {
  if (lang === "en" && metric === "Signed Plans Received") return "Signed Off Date";
  const map: Record<string, string> = {
    "Signed Plans Received": "签字日期",
    chassisWelding: "底盘焊接",
    assemblyLine: "总装线",
    finishGoods: "完工入库",
    leavingFactory: "离开工厂",
    estLeavngPort: "预计离港",
    "Left Port": "已离港",
    melbournePortDate: "墨尔本港到港",
  };
  return lang === "zh" ? (map[metric] ?? metric) : metric;
};
