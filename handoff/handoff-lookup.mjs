#!/usr/bin/env node
/**
 * 跨电脑离线诊断交接 · 工作站查错 CLI（零依赖、可断网运行）。
 *
 * 用法：
 *   node handoff-lookup.mjs \
 *     --pack  <诊断包目录>           # 可重复传入，如同时给 R1/R2 两个包
 *     --source-root <解包源码根目录>  # 可重复传入；源码解到任意位置均可
 *     --ticket <工单.json>           # 真实浏览器故障回执（本协议工单/旧回执/堆栈 JSON）
 *     [--json] [--meter-out <计量.json>] [--fallback-release R1]
 *
 * 退出码：
 *   0  VERIFIED / VERIFIED_RELOCATED（定位到确切语句且本地源码哈希核实通过）
 *   2  MATERIAL_MISSING / RELEASE_MISMATCH / UNRESOLVED（缺资料或映射不到）
 *   3  UNVERIFIABLE（同名错版替换/指纹不符 —— 位置无法核实）
 *   1  参数或读取错误
 *
 * 本文件与 handoff-core.mjs 会被一起拷进交接包 tool/ 目录；不读取仓库、
 * 不访问网络、不需要 npm install。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ReadMeter,
  loadPack,
  resolveTicket,
  formatConclusion,
} from "./handoff-core.mjs";

function parseArgs(argv) {
  const args = { packs: [], sourceRoots: [], ticket: null, text: null, json: false, meterOut: null, fallbackRelease: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pack") args.packs.push(argv[++i]);
    else if (a === "--source-root") args.sourceRoots.push(argv[++i]);
    else if (a === "--ticket") args.ticket = argv[++i];
    else if (a === "--text") args.text = argv[++i];
    else if (a === "--meter-out") args.meterOut = argv[++i];
    else if (a === "--fallback-release") args.fallbackRelease = argv[++i];
    else if (a === "--json") args.json = true;
    else if (a === "-h" || a === "--help") {
      process.stdout.write(
        "用法: node handoff-lookup.mjs --pack <dir>... --source-root <dir>... (--ticket <file> | --text <json|stack>) [--json] [--meter-out <file>]\n",
      );
      process.exit(0);
    } else {
      console.error(`未知参数：${a}`);
      process.exit(1);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.packs.length) {
  console.error("必须通过 --pack 提供至少一个诊断包目录（可重复）。");
  process.exit(1);
}
if (!args.sourceRoots.length) {
  console.error("必须通过 --source-root 提供工作站上解包源码的根目录（可重复）。");
  process.exit(1);
}

let ticketInput;
const meter = new ReadMeter();
try {
  if (args.ticket) {
    const ticketPath = resolve(args.ticket);
    if (!existsSync(ticketPath)) {
      console.error(`工单文件不存在：${args.ticket}`);
      process.exit(1);
    }
    const raw = meter.readText(ticketPath, "ticket", `ticket:${args.ticket.split(/[\\/]/).pop()}`);
    try {
      ticketInput = JSON.parse(raw);
    } catch {
      ticketInput = raw; // 纯堆栈文本
    }
  } else if (args.text != null) {
    try {
      ticketInput = JSON.parse(args.text);
    } catch {
      ticketInput = args.text;
    }
  } else {
    console.error("必须通过 --ticket <工单文件> 或 --text <工单文本> 提供工单。");
    process.exit(1);
  }
} catch (error) {
  console.error(`读取工单失败：${error.message}`);
  process.exit(1);
}

const packs = [];
for (const p of args.packs) {
  const dir = resolve(p);
  if (!existsSync(dir)) {
    const missing = {
      schema: "repair-directory-handoff/1",
      verdict: "MATERIAL_MISSING",
      exitCode: 2,
      message: `诊断包目录不存在：${p}；该版资料可能已被移走，请重新领取交接包。`,
      meter: meter.toJSON(),
    };
    if (args.json) console.log(JSON.stringify(missing, null, 2));
    else console.log(missing.message);
    if (args.meterOut) writeFileSync(resolve(args.meterOut), JSON.stringify(meter.toJSON(), null, 2));
    process.exit(2);
  }
  packs.push(loadPack(dir, meter));
}

for (const root of args.sourceRoots) {
  if (!existsSync(resolve(root))) {
    console.error(`源码根目录不存在：${root}`);
    process.exit(1);
  }
}

const result = await resolveTicket({
  ticket: ticketInput,
  packs,
  sourceRoots: args.sourceRoots.map((r) => resolve(r)),
  meter,
  fallbackRelease: args.fallbackRelease,
});

// 用最终计量快照覆盖 resolveTicket 内的早期快照，确保 --meter-out 是完整读取量。
result.meter = meter.toJSON();
if (args.meterOut) {
  writeFileSync(resolve(args.meterOut), JSON.stringify(result.meter, null, 2));
}

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(formatConclusion(result));
}
process.exit(result.exitCode);
