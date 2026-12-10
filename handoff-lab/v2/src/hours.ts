// R2（第二版）新增的当前营业表组件。
// 换班时它作为“第二版新增源码”随增量交接到达值班工作站；
// 它与第一版已有的 src/legacy/hours.ts 同名（hours.ts），
// 交错处理两版工单时必须靠逻辑路径 + 内容哈希区分，不能按 basename 猜文件。
export function weekdayHours(fail: boolean): string {
  if (fail) {
    throw new Error("[R2] current business hours unavailable");
  }
  return import.meta.env.VITE_HANDOFF_HOURS || "周一至周五 10:00–18:00";
}
