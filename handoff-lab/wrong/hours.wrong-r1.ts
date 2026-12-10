// 同名错版样本 A（演练用）：一份来自其他候选发行的 hours.ts。
// 它与 R1 原件 src/legacy/hours.ts 同名、同导出函数，但内容哈希不同、
// throw 所在语句行也不同。验收时把它放到 R1 原件路径上“替换原件”，
// 交接定位必须判定“位置无法核实”，而不是按文件名强行给出 R1 行号。
const candidateSchedule = "周一至周五 11:00–19:00";
const candidateNote = "候选版营业表（未随 R1 交接核验）";

export function weekdayHours(fail: boolean): string {
  if (fail) {
    throw new Error("[R3-candidate] business hours unavailable");
  }
  return candidateSchedule + " / " + candidateNote;
}
