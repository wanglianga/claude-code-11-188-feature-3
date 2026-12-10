#!/usr/bin/env node
/**
 * 命令行离线查错入口（值班员/验收使用）。
 * 示例：
 *   node scripts/lookup.mjs --pack packs/repair-maintenance-R1 --error reports/errors/R1-error.json
 *   node scripts/lookup.mjs --pack packs/repair-maintenance-R2 --text "$(cat reports/errors/R2-error.json)"
 *   node scripts/lookup.mjs --hq --error reports/errors/R1-error.json
 * 退出码：定位成功且无版次不匹配为 0，否则为 2（便于验收脚本判断）。
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgainstPack, resolveAgainstHeadquarters } from "./pack-io.mjs";
import { formatLocation } from "../src/shared/lookup-core.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { pack: null, error: null, text: null, hq: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pack") args.pack = argv[++i];
    else if (a === "--error") args.error = argv[++i];
    else if (a === "--text") args.text = argv[++i];
    else if (a === "--hq") args.hq = true;
    else if (a === "--json") args.json = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
let text = args.text;
if (!text && args.error) text = readFileSync(resolve(repoRoot, args.error), "utf8");
if (!text) {
  console.error("必须通过 --error <文件> 或 --text <报错文本> 提供工单");
  process.exit(1);
}

let result;
if (args.hq) {
  result = await resolveAgainstHeadquarters(join(repoRoot, "maintenance"), text);
} else {
  const pack = args.pack ? resolve(repoRoot, args.pack) : join(repoRoot, "packs", "repair-maintenance-R1");
  result = await resolveAgainstPack(pack, text);
}

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(formatLocation(result));
  if (result.primary) {
    const p = result.primary;
    console.log(`\n逐帧映射（应用帧）:`);
    for (const f of result.frames.filter((f) => f.mapped?.source?.startsWith("src/"))) {
      console.log(`  ${f.file}:${f.line}:${f.column} -> ${f.mapped.source}:${f.mapped.line}`);
    }
  }
}

const ok = result.resolved && !result.releaseMismatch;
process.exit(ok ? 0 : 2);
