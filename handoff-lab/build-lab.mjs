/**
 * 一键构建跨电脑交接样本实验室：
 *   1) 分别以 handoff-lab/v1、handoff-lab/v2 为 root 执行 Vite 构建
 *      （hidden sourcemap，产物到 .handoff-build/R1| R2）；
 *   2) 真实 Chromium 捕获 4 张浏览器报错工单（R1/R2 × hours/print）；
 *   3) 调用 handoff/handoff-build.mjs 组装首班完整包与续班增量包。
 * 用法：node handoff-lab/build-lab.mjs [--skip-capture]
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rmSync, existsSync } from "node:fs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const skipCapture = process.argv.includes("--skip-capture");

function run(cmd, args, env = {}) {
  const result = spawnSync(cmd, args, { cwd: repoRoot, env: { ...process.env, ...env }, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const viteBin = resolve(repoRoot, "node_modules/vite/bin/vite.js");
const config = resolve(repoRoot, "handoff-lab/vite.handoff.config.mjs");

for (const edition of [
  { release: "R1", root: "handoff-lab/v1", out: ".handoff-build/R1", hours: "周一至周五 09:00–17:00" },
  { release: "R2", root: "handoff-lab/v2", out: ".handoff-build/R2", hours: "周一至周五 10:00–18:00" },
]) {
  const outAbs = resolve(repoRoot, edition.out);
  rmSync(outAbs, { recursive: true, force: true });
  console.log(`\n=== handoff-lab 构建 ${edition.release}（root=${edition.root}）===`);
  run(node, [
    viteBin,
    "build",
    resolve(repoRoot, edition.root),
    "--config", config,
    "--outDir", outAbs,
  ], { VITE_HANDOFF_RELEASE: edition.release, VITE_HANDOFF_HOURS: edition.hours });
  if (!existsSync(resolve(outAbs, "index.html"))) {
    console.error(`构建 ${edition.release} 后缺少 index.html`);
    process.exit(1);
  }
}

if (!skipCapture) {
  console.log("\n=== 捕获真实浏览器报错工单 ===");
  const { captureTickets } = await import("./capture-tickets.mjs");
  await captureTickets();
} else {
  console.log("[build-lab] 跳过浏览器捕获（--skip-capture）");
}

console.log("\n=== 组装跨电脑交接包 ===");
run(node, [resolve(repoRoot, "handoff/handoff-build.mjs")]);
console.log("[build-lab] 完成：handoff-dist/ 与 reports/handoff/");
