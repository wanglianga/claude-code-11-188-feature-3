// R1（第一版）营业表组件 —— 旧二维码印出版在发布时工作目录中使用的同名文件。
// 跨电脑交接注意：本文件与 R2 新增的 src/hours.ts 同名（文件名都叫 hours.ts），
// 但逻辑路径不同（src/legacy/hours.ts）、内容哈希不同，定位时必须按
// “逻辑路径 + 内容 SHA-256”核实，不能只按文件名打开。
const oldSchedule = "周一至周五 09:00–17:00";

export function weekdayHours(fail: boolean): string {
  const legacyDirectory = true;
  if (legacyDirectory && fail) {
    throw new Error("[R1] legacy business hours unavailable");
  }
  return oldSchedule;
}
