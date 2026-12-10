/**
 * 验收最后一环：在真实浏览器中登录总部值班台，打开“资料量与更正”页，
 * 断言计量报告、R1 更正重领清单与两种班次演练结果均已渲染。
 * 用法：node scripts/check-duty-materials.mjs --base http://127.0.0.1:8137
 */
import { launchBrowser } from "./browser.mjs";

function parseBase() {
  const i = process.argv.indexOf("--base");
  return (i >= 0 ? process.argv[i + 1] : process.env.ACCEPT_BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
}
const BASE = parseBase();
const DUTY_USER = process.env.DUTY_USER || "duty";
const DUTY_PASS = process.env.DUTY_PASS || "duty123";

const browser = await launchBrowser();
const page = await browser.newPage();
const failures = [];
try {
  await page.goto(`${BASE}/duty/`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-testid=duty-login]", { timeout: 10_000 });
  await page.fill("[data-testid=login-user]", DUTY_USER);
  await page.fill("[data-testid=login-pass]", DUTY_PASS);
  await page.click("[data-testid=login-submit]");
  await page.waitForSelector("[data-testid=duty-app]", { timeout: 15_000 });
  await page.click("[data-testid=tab-materials]");
  await page.waitForSelector(".materials-report", { timeout: 15_000 });
  const text = await page.textContent(".materials-report");
  const assertions = [
    ["柜台单版领用卡片", text.includes("柜台单版领用 · R1") && text.includes("柜台单版领用 · R2")],
    ["总部两版总量", text.includes("总部同时留存两版总量")],
    ["共有查询模块字节", text.includes("src/catalog/query.ts")],
    ["R1 更正重领清单", text.includes("旧版 R1 单网点更正") && text.includes("青石桥")],
    ["R2 隔离结论", text.includes("R2 原工单隔离验证")],
    ["两种班次演练", text.includes("连续同版班次") && text.includes("两版交错班次")],
  ];
  for (const [name, ok] of assertions) {
    console.log(`[duty-materials] ${ok ? "PASS" : "FAIL"} ${name}`);
    if (!ok) failures.push(name);
  }
} catch (error) {
  failures.push(`异常：${error.stack ?? error}`);
  console.error(error);
} finally {
  await browser.close();
}
if (failures.length) {
  console.error("[duty-materials] 失败：", failures);
  process.exit(1);
}
console.log("[duty-materials] 值班台资料计量页全部断言通过");
