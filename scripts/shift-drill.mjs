/**
 * 两种班次的工单离线定位演练：
 *  - 连续同版：值班员连续处理 R1 工单（仅用 R1 单版包，模拟柜台/单版资料连续作业）；
 *  - 两版交错：总部在 R1/R2 工单间交错处理，用总部两版合并映射逐单定位。
 * 数据来自验收时真实浏览器捕获的 reports/errors/R{1,2}-error.json。
 * 产出 reports/shift-drill.json（值班台“资料量与更正”页读取）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgainstPack, resolveAgainstHeadquarters } from "./pack-io.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const R = (p) => join(repoRoot, p);

const docs = {
  R1: JSON.parse(readFileSync(R("reports/errors/R1-error.json"), "utf8")),
  R2: JSON.parse(readFileSync(R("reports/errors/R2-error.json"), "utf8")),
};
const expected = { R1: "src/releases/r1/hours.ts:16", R2: "src/releases/r2/hours.ts:15" };

async function runTicket(release, mode) {
  const text = JSON.stringify(docs[release]);
  const result =
    mode === "pack"
      ? await resolveAgainstPack(R(`packs/repair-maintenance-${release}`), text)
      : await resolveAgainstHeadquarters(R("maintenance"), text);
  const location = result.primary ? `${result.primary.source}:${result.primary.line}` : null;
  return {
    release,
    location,
    pass: location === expected[release] && !result.releaseMismatch,
    chunk: result.primaryChunk,
  };
}

const schedules = [];

// 班次一：连续处理同版工单（R1 ×3，柜台只持 R1 包）
{
  const tickets = [{ release: "R1" }, { release: "R1" }, { release: "R1" }];
  const results = [];
  for (const t of tickets) results.push(await runTicket(t.release, "pack"));
  schedules.push({
    id: "continuous-R1",
    name: "连续同版班次（R1 工单 ×3，仅用 R1 单版维护包）",
    tickets,
    results,
    pass: results.every((r) => r.pass),
  });
}

// 班次二：两版交错处理（R1→R2→R1→R2，总部两版合并资料）
{
  const order = ["R1", "R2", "R1", "R2"];
  const tickets = order.map((release) => ({ release }));
  const results = [];
  for (const t of tickets) results.push(await runTicket(t.release, "hq"));
  schedules.push({
    id: "interleaved-R1-R2",
    name: "两版交错班次（R1→R2→R1→R2，总部留存两版资料）",
    tickets,
    results,
    pass: results.every((r) => r.pass),
  });
}

// 补充：连续 R2（证明另一版原工单在 R1 更正演练前后始终可定位）
{
  const tickets = [{ release: "R2" }, { release: "R2" }];
  const results = [];
  for (const t of tickets) results.push(await runTicket(t.release, "pack"));
  schedules.push({
    id: "continuous-R2",
    name: "连续同版班次（R2 工单 ×2，仅用 R2 单版维护包）",
    tickets,
    results,
    pass: results.every((r) => r.pass),
  });
}

const report = {
  generatedAt: new Date().toISOString(),
  note: "工单均为验收时真实 Chromium 报错捕获；定位使用各版维护包 sourcemap，全程离线解析。",
  schedules,
  overallPass: schedules.every((s) => s.pass),
};
writeFileSync(R("reports/shift-drill.json"), JSON.stringify(report, null, 2));

for (const s of schedules) {
  console.log(`[shift] ${s.name}: ${s.pass ? "PASS" : "FAIL"}`);
  for (const r of s.results) console.log(`        ${r.release} -> ${r.location} ${r.pass ? "✓" : "✗"}`);
}
if (!report.overallPass) process.exit(1);
console.log("[shift] 写出 reports/shift-drill.json");
