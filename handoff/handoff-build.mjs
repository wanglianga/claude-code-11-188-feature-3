/**
 * 组装跨电脑离线诊断交接物（题目协议的“发布侧”）：
 *
 *   handoff-dist/
 *     R1-diagnostic/                 第一版诊断包（manifest + 语句台账 + 净化 maps + 真实工单）
 *     R2-diagnostic/                 第二版诊断包
 *     handoff-R1-full/               首班交接包：诊断包/ + 第一版完整源码 source/ + 零依赖工具 tool/
 *     handoff-R2-delta/              续班交接包：第二版诊断包 diagnostic/ + 仅新增/改动源码 source-delta/
 *     handoff-R1-full.tar.gz
 *     handoff-R2-delta.tar.gz
 *     build-manifest.json            全部产物字节/哈希、V1→V2 增量分类、解码器对拍结果
 *
 * 关键安全口径：
 *  - map.sources 中的发布机绝对路径（含题目样本里的 D:/...）一律归一为仓库逻辑相对路径；
 *  - 交接包内不写任何工作站本地绝对路径；
 *  - 每条工单的权威定位在构建期由真实 map 算出，并用 source-map 0.6.1 与内置解码器双向对拍。
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync } from "node:fs";
import { join, resolve, dirname, relative, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { SourceMapConsumer } from "source-map";
import { normalizeLogicalSource, parseStackFrames, createMapDecoder, walkFiles, sha256Buffer } from "./handoff-core.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const relRepo = (p) => relative(repoRoot, p).split(sep).join("/");
const DIST = join(repoRoot, "handoff-dist");
const TICKET_DIR = join(repoRoot, "reports/handoff/tickets");
const EXPECTED = JSON.parse(readFileSync(join(repoRoot, "handoff-lab/expected.json"), "utf8"));

const EDITIONS = [
  { release: "R1", snapshot: "handoff-lab/v1", build: ".handoff-build/R1", ticketIds: ["R1-hours", "R1-print"] },
  { release: "R2", snapshot: "handoff-lab/v2", build: ".handoff-build/R2", ticketIds: ["R2-hours", "R2-print"] },
];

function sha256File(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function dirBytes(dir) {
  let bytes = 0;
  let files = 0;
  if (!existsSync(dir)) return { bytes: 0, files: 0 };
  for (const f of walkFiles(dir)) {
    bytes += statSync(join(dir, f.rel)).size;
    files++;
  }
  return { bytes, files };
}

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function writeJson(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");
}

/** 复制并净化一个构建 map：sources 归一为逻辑路径，去除绝对路径痕迹。 */
function sanitizeMap(srcMapPath, destMapPath) {
  const raw = JSON.parse(readFileSync(srcMapPath, "utf8"));
  const before = raw.sources ?? [];
  raw.sources = before.map((s) => normalizeLogicalSource(s) ?? s);
  if (raw.file) raw.file = basename(raw.file);
  writeFileSync(destMapPath, JSON.stringify(raw));
  return { map: raw, rewrittenSources: before.map((s, i) => ({ from: s, to: raw.sources[i] })) };
}

/** 用 source-map 库（权威实现）查询同一帧，用于与内置解码器对拍。 */
function sourceMapLibPosition(map, frame) {
  const consumer = new SourceMapConsumer(map);
  const pos = consumer.originalPositionFor({ line: frame.line, column: frame.column });
  return {
    source: normalizeLogicalSource(pos.source),
    line: pos.line,
    column: pos.column,
    name: pos.name ?? null,
  };
}

function buildDiagnostic(edition) {
  const diagDir = join(DIST, `${edition.release}-diagnostic`);
  rmSync(diagDir, { recursive: true, force: true });
  ensureDir(join(diagDir, "maps"));
  ensureDir(join(diagDir, "tickets"));

  const snapshotAbs = join(repoRoot, edition.snapshot);
  const buildAbs = join(repoRoot, edition.build);

  // 1) 源码快照文件身份清单（逻辑路径 -> sha256/bytes）
  const sourceFiles = walkFiles(snapshotAbs).map((f) => {
    const abs = join(snapshotAbs, f.rel);
    return { path: f.rel, sha256: sha256File(abs), bytes: statSync(abs).size, role: "source" };
  });
  const sourceHashByPath = new Map(sourceFiles.map((f) => [f.path, f.sha256]));

  // 2) 净化全部 map
  const mapEntries = [];
  for (const f of walkFiles(join(buildAbs, "assets"))) {
    if (!f.rel.endsWith(".map")) continue;
    const srcMapPath = join(buildAbs, "assets", f.rel);
    const destName = basename(f.rel);
    const destPath = join(diagDir, "maps", destName);
    const { map, rewrittenSources } = sanitizeMap(srcMapPath, destPath);
    mapEntries.push({
      mapFile: destName,
      chunkFile: map.file || destName.replace(/\.map$/, ""),
      mapSha256: sha256File(destPath),
      map,
      rewrittenSources,
    });
  }

  // 3) 复制真实工单
  for (const id of edition.ticketIds) {
    cpSync(join(TICKET_DIR, `${id}.json`), join(diagDir, "tickets", `${id}.json`));
  }

  // 4) 逐工单计算台账目标 + 三路对拍（作者期望 / 内置解码器 / source-map 库 / 本地源码行）
  const expectedById = new Map(EXPECTED.tickets.map((t) => [t.id, t]));
  const ledgerTickets = [];
  const parityResults = [];

  for (const id of edition.ticketIds) {
    const ticket = JSON.parse(readFileSync(join(TICKET_DIR, `${id}.json`), "utf8"));
    const exp = expectedById.get(id);
    const frames = parseStackFrames(ticket.receipt.stack);
    // 主帧：第一个能在本版 map 索引中命中的 hours/index 产物帧（取映射到 src/ 的第一帧）
    let primary = null;
    for (const frame of frames) {
      const entry = mapEntries.find((m) => m.chunkFile === frame.file || m.mapFile === frame.file + ".map");
      if (!entry) continue;
      const builtin = createMapDecoder(entry.map).originalPositionFor({ line: frame.line, column: frame.column });
      const builtinLogical = normalizeLogicalSource(builtin.source);
      const lib = sourceMapLibPosition(entry.map, frame);
      const agree =
        builtinLogical === lib.source &&
        Number(builtin.line) === Number(lib.line) &&
        Number(builtin.column) === Number(lib.column);
      parityResults.push({ ticketId: id, chunk: frame.file, frame: { line: frame.line, column: frame.column }, builtin: { source: builtinLogical, line: builtin.line, column: builtin.column }, sourceMapLib: lib, agree });
      if (agree && builtinLogical?.startsWith("src/") && !primary) {
        primary = { frame, entry, builtin, logicalPath: builtinLogical, line: builtin.line, column: builtin.column };
      }
    }
    if (!primary) throw new Error(`[build] ${id} 未能从堆栈映射到源码帧`);

    const { logicalPath, line } = primary;
    const sourceAbs = join(snapshotAbs, logicalPath);
    if (!existsSync(sourceAbs)) throw new Error(`[build] ${id} 映射逻辑路径 ${logicalPath} 在快照 ${edition.snapshot} 中不存在`);
    const sourceLines = readFileSync(sourceAbs, "utf8").split(/\r?\n/);
    const statement = sourceLines[line - 1] ?? null;
    const fileSha = sha256File(sourceAbs);

    // 与作者 canonical 期望核对
    const checks = {
      logicalPath: logicalPath === exp.logicalPath,
      line: Number(line) === exp.line,
      statementContains: Boolean(statement && statement.includes(exp.statementContains)),
      hashMatchesManifest: sourceHashByPath.get(logicalPath) === fileSha,
      decoderParity: parityResults.filter((p) => p.ticketId === id).every((p) => p.agree),
    };
    if (!Object.values(checks).every(Boolean)) {
      throw new Error(
        `[build] ${id} 台账核对失败：${JSON.stringify(checks)}\n` +
          `  映射=${logicalPath}:${line} 语句=${JSON.stringify(statement)}\n` +
          `  期望=${exp.logicalPath}:${exp.line} 包含 ${JSON.stringify(exp.statementContains)}\n` +
          `  对拍=${JSON.stringify(parityResults.filter((p) => p.ticketId === id), null, 2)}`,
      );
    }

    ledgerTickets.push({
      ticketId: id,
      release: edition.release,
      area: ticket.area,
      url: ticket.url,
      chunk: primary.frame.file,
      generated: { line: primary.frame.line, column: primary.frame.column },
      logicalPath,
      line,
      column: primary.column,
      statement: statement.trim(),
      statementRaw: statement,
      fileSha256: fileSha,
      mapFile: primary.entry.mapFile,
      mapSha256: primary.entry.mapSha256,
      canonicalChecks: checks,
    });
    console.log(`[build] 台账 ${id} -> ${logicalPath}:${line} 「${statement.trim()}」 对拍一致`);
  }

  const ledger = {
    schema: "repair-directory-handoff-ledger/1",
    release: edition.release,
    generatedAt: new Date().toISOString(),
    note: "每条工单的权威定位指纹；工作站查错时以本地源码 SHA-256 复核，不符即判位置无法核实。",
    tickets: ledgerTickets,
  };
  writeJson(join(diagDir, "statement-ledger.json"), ledger);

  const manifest = {
    schema: "repair-directory-handoff-pack/1",
    release: edition.release,
    editionTitle: edition.release === "R1" ? "第一版（旧二维码印出版，营业表走 src/legacy/hours.ts）" : "第二版（当前版，营业表走新增 src/hours.ts）",
    builtAt: new Date().toISOString(),
    sourceSnapshotLabel: edition.snapshot,
    pathPolicy: "所有源码身份均为仓库相对 POSIX 逻辑路径；map 中的发布机绝对路径已在构建期剥离归一；包内不含工作站本地绝对路径。",
    files: sourceFiles,
    chunks: mapEntries.map((m) => ({ chunkFile: m.chunkFile, mapFile: m.mapFile, mapSha256: m.mapSha256 })),
    ticketIds: edition.ticketIds,
    ledger: "statement-ledger.json",
    decoderParity: parityResults,
  };
  writeJson(join(diagDir, "pack-manifest.json"), manifest);

  // SHA256SUMS（诊断包内全部文件）
  const sumLines = [];
  for (const f of walkFiles(diagDir)) {
    if (f.rel === "SHA256SUMS") continue;
    sumLines.push(`${sha256File(join(diagDir, f.rel))}  ${f.rel}`);
  }
  writeFileSync(join(diagDir, "SHA256SUMS"), sumLines.join("\n") + "\n");

  return { diagDir, manifest, ledger, parityResults, sourceFiles };
}

/* ---------------- 首班完整包 R1-full ---------------- */
function buildFullBundle(r1) {
  const bundle = join(DIST, "handoff-R1-full");
  rmSync(bundle, { recursive: true, force: true });
  ensureDir(join(bundle, "diagnostic"));
  ensureDir(join(bundle, "source"));
  ensureDir(join(bundle, "tool"));

  cpSync(r1.diagDir, join(bundle, "diagnostic"), { recursive: true });
  cpSync(join(repoRoot, "handoff-lab/v1"), join(bundle, "source"), { recursive: true });
  cpSync(join(repoRoot, "handoff/handoff-core.mjs"), join(bundle, "tool/handoff-core.mjs"));
  cpSync(join(repoRoot, "handoff/handoff-lookup.mjs"), join(bundle, "tool/handoff-lookup.mjs"));
  cpSync(join(repoRoot, "handoff/offline-guard.cjs"), join(bundle, "tool/offline-guard.cjs"));

  writeFileSync(join(bundle, "HANDOFF-README.md"), `# 首班跨电脑离线诊断交接包 · R1（第一版完整资料）

本包用于**新电脑首接旧版**：值班工作站把 \`source/\` 解到任意本地目录后，
在断网状态下用零依赖工具定位 R1 工单。

## 目录
- \`diagnostic/\`：R1 诊断包（pack-manifest.json、statement-ledger.json 语句台账、maps/ 净化 sourcemap、tickets/ 真实浏览器工单、SHA256SUMS）。
- \`source/\`：R1 第一版**完整源码快照**（含两处同名营业表组件之一 \`src/legacy/hours.ts\` 与共有 \`src/print/hours.ts\`）。
- \`tool/handoff-lookup.mjs\` + \`handoff-core.mjs\`：零第三方依赖查错工具（Node 18+；不需要 npm install，不访问网络）。

## 用法（路径可任意）
\`\`\`sh
# 1) 把 source/ 解到任意位置，例如 /home/duty/任意目录/r1-src
cp -r source /home/duty/任意目录/r1-src
# 2) 定位工单（在本包根目录执行）
node tool/handoff-lookup.mjs \\
  --pack diagnostic \\
  --source-root /home/duty/任意目录/r1-src \\
  --ticket diagnostic/tickets/R1-hours.json --json
\`\`\`
判定：\`VERIFIED\` 为定位核实通过（退出码 0）；\`UNVERIFIABLE\`（退出码 3）表示
同名原件被换成错版或指纹不符，结论为“位置无法核实”。
`);

  const stat = dirBytes(bundle);
  const files = walkFiles(bundle).map((f) => ({ path: f.rel, bytes: statSync(join(bundle, f.rel)).size, sha256: sha256File(join(bundle, f.rel)) }));
  writeJson(join(bundle, "handoff-manifest.json"), {
    schema: "repair-directory-handoff-bundle/1",
    bundle: "handoff-R1-full",
    handover: "first-shift",
    release: "R1",
    createdAt: new Date().toISOString(),
    layout: { diagnostic: "R1 诊断包（台账/map/工单）", source: "R1 完整源码快照", tool: "零依赖离线查错工具" },
    totalBytes: stat.bytes,
    fileCount: stat.files,
    files,
  });
  return { dir: bundle, ...stat };
}

/* ---------------- 续班增量包 R2-delta ---------------- */
function buildDeltaBundle(r2) {
  const v1Map = new Map(walkFiles(join(repoRoot, "handoff-lab/v1")).map((f) => [f.rel, sha256File(join(repoRoot, "handoff-lab/v1", f.rel))]));
  const v2Files = walkFiles(join(repoRoot, "handoff-lab/v2"));
  const added = [];
  const changed = [];
  const unchanged = [];
  for (const f of v2Files) {
    const sha = sha256File(join(repoRoot, "handoff-lab/v2", f.rel));
    const prev = v1Map.get(f.rel);
    const item = { path: f.rel, sha256: sha, bytes: statSync(join(repoRoot, "handoff-lab/v2", f.rel)).size };
    if (!prev) added.push(item);
    else if (prev !== sha) changed.push({ ...item, previousSha256: prev });
    else unchanged.push(item);
  }

  const bundle = join(DIST, "handoff-R2-delta");
  rmSync(bundle, { recursive: true, force: true });
  ensureDir(join(bundle, "diagnostic"));
  ensureDir(join(bundle, "source-delta"));
  cpSync(r2.diagDir, join(bundle, "diagnostic"), { recursive: true });

  for (const item of [...added, ...changed]) {
    const dest = join(bundle, "source-delta", item.path);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(repoRoot, "handoff-lab/v2", item.path), dest);
  }

  writeFileSync(join(bundle, "HANDOFF-README.md"), `# 续班跨电脑离线诊断交接包 · R2（第二版诊断包 + 新增/改动源码增量）

前提：本工作站已在首班领取 \`handoff-R1-full\`，并把 R1 完整源码解包到本地源码根；
查错工具沿用首班包内的 \`tool/handoff-lookup.mjs\`（本包不重复携带工具）。

## 本次携带（仅这些）
- \`diagnostic/\`：R2 诊断包（R2 语句台账、净化 maps、R2 真实工单、SHA256SUMS）。
- \`source-delta/\`：R2 相对 R1 **新增或改动**的源码，共 ${added.length + changed.length} 个文件：
${[...added.map((x) => `  - [新增] ${x.path}`), ...changed.map((x) => `  - [改动] ${x.path}`)].join("\n")}
- 其余 ${unchanged.length} 个源码文件与 R1 快照字节一致（含 \`src/legacy/hours.ts\`、\`src/print/hours.ts\`），
  沿用工作站上已解包的 R1 原件即可，台账哈希会自动复核。

## 应用与定位
\`\`\`sh
# 把增量源码叠加到既有 R1 源码根（路径结构一致，覆盖改动文件、落入新增文件）
cp -r source-delta/. /path/to/r1-source-root/
# 用首班工具，同时挂 R1/R2 两个诊断包，可交错处理两版工单
node /path/to/handoff-R1-full/tool/handoff-lookup.mjs \\
  --pack diagnostic --pack /path/to/handoff-R1-full/diagnostic \\
  --source-root /path/to/r1-source-root \\
  --ticket diagnostic/tickets/R2-hours.json --json
\`\`\`
移走本 R2 包只影响 R2 工单；R1 工单仍由首班 R1 包与 R1 源码独立定位。
`);

  const deltaManifest = {
    schema: "repair-directory-handoff-delta/1",
    bundle: "handoff-R2-delta",
    handover: "continuation-shift",
    baseRelease: "R1",
    targetRelease: "R2",
    createdAt: new Date().toISOString(),
    added,
    changed,
    unchangedVerified: unchanged.map((x) => ({ path: x.path, sha256: x.sha256 })),
    application: "将 source-delta/ 按相对路径叠加到已解包的 R1 完整源码根。",
    toolNote: "查错工具沿用首班 handoff-R1-full/tool/，本增量包不重复携带。",
  };
  writeJson(join(bundle, "delta-manifest.json"), deltaManifest);

  const stat = dirBytes(bundle);
  const files = walkFiles(bundle).map((f) => ({ path: f.rel, bytes: statSync(join(bundle, f.rel)).size, sha256: sha256File(join(bundle, f.rel)) }));
  writeJson(join(bundle, "handoff-manifest.json"), {
    schema: "repair-directory-handoff-bundle/1",
    bundle: "handoff-R2-delta",
    handover: "continuation-shift",
    release: "R2",
    createdAt: new Date().toISOString(),
    totalBytes: stat.bytes,
    fileCount: stat.files,
    files,
  });
  return { dir: bundle, ...stat, deltaManifest };
}

function makeTar(bundleDir, tarName) {
  const tarPath = join(DIST, tarName);
  rmSync(tarPath, { force: true });
  const r = spawnSync("tar", ["-czf", tarPath, "-C", DIST, basename(bundleDir)], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`tar 打包失败 ${tarName}`);
  return { tarPath, tarBytes: statSync(tarPath).size, tarSha256: sha256File(tarPath) };
}

/* ---------------- main ---------------- */
rmSync(DIST, { recursive: true, force: true });
ensureDir(DIST);

const r1 = buildDiagnostic(EDITIONS[0]);
const r2 = buildDiagnostic(EDITIONS[1]);
const full = buildFullBundle(r1);
const delta = buildDeltaBundle(r2);
const tar1 = makeTar(full.dir, "handoff-R1-full.tar.gz");
const tar2 = makeTar(delta.dir, "handoff-R2-delta.tar.gz");

const buildManifest = {
  schema: "repair-directory-handoff-build-manifest/1",
  builtAt: new Date().toISOString(),
  artifacts: {
    r1Diagnostic: { dir: relRepo(r1.diagDir), ...dirBytes(r1.diagDir) },
    r2Diagnostic: { dir: relRepo(r2.diagDir), ...dirBytes(r2.diagDir) },
    r1FullBundle: { dir: relRepo(full.dir), bytes: full.bytes, files: full.files, tar: { tarPath: relRepo(tar1.tarPath), tarBytes: tar1.tarBytes, tarSha256: tar1.tarSha256 } },
    r2DeltaBundle: { dir: relRepo(delta.dir), bytes: delta.bytes, files: delta.files, tar: { tarPath: relRepo(tar2.tarPath), tarBytes: tar2.tarBytes, tarSha256: tar2.tarSha256 }, deltaManifest: undefined },
  },
  delta: delta.deltaManifest && {
    added: delta.deltaManifest.added,
    changed: delta.deltaManifest.changed,
    unchangedCount: delta.deltaManifest.unchangedVerified.length,
  },
  parity: [...r1.parityResults, ...r2.parityResults],
  publicBoundary: {
    note: "handoff-dist/ 与 reports/handoff/ 为值班交接资料，不进入 site/ 公开根；公开边界审计由 handoff/public-audit.mjs 独立执行。",
  },
};
writeJson(join(DIST, "build-manifest.json"), buildManifest);
writeJson(join(repoRoot, "reports/handoff/bundle-build.json"), buildManifest);

console.log("\n[handoff-build] 产物字节：");
console.log(`  R1 首班完整包目录：${full.bytes} B（${full.files} 文件）；tar.gz ${tar1.tarBytes} B`);
console.log(`  R2 续班增量包目录：${delta.bytes} B（${delta.files} 文件）；tar.gz ${tar2.tarBytes} B`);
console.log(`  增量源码：新增 ${buildManifest.delta.added.map((x) => x.path).join(", ")}；改动 ${buildManifest.delta.changed.map((x) => x.path).join(", ")}`);
console.log("[handoff-build] 全部工单台账三路对拍通过。");
