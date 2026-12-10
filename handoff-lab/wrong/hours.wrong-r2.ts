// 同名错版样本 B（演练用）：河口街道变体的 hours.ts（对应题目样本中的 R2-HE 形态）。
// 它与 R2 原件 src/hours.ts 同名，但营业时间文本与 throw 行位置不同、哈希不同。
// 第二轮用它替换工作站上的 R2 原件时，必须明确提示“位置无法核实”。
const hekouSchedule = "周一至周六 08:00–16:00";

export function weekdayHours(fail: boolean): string {
  const streetVariant = "河口";
  if (streetVariant && fail) {
    throw new Error("[R2-HE] hekou business hours unavailable");
  }
  return hekouSchedule;
}
