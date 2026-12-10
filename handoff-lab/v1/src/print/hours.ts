// 柜台打印入口模块：R1/R2 两版共有、字节完全一致（跨版同内容 chunk）。
// 文件名同样是 hours.ts，是“三处同名 hours.ts”中负责柜台打印的那一个。
export function printCaption(fail: boolean): string {
  const caption = "柜台营业表";
  if (fail) {
    throw new Error("Counter print caption unavailable");
  }
  return caption;
}
