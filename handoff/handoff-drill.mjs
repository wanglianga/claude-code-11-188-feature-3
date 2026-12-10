/**
 * 跨电脑离线诊断交接 · 两轮验收演练（题目验收程序的可执行实现）。
 *
 * 第一轮「新电脑首接旧版」：
 *   - 模拟发布机值班点 A：使用发布时工作目录 handoff-lab/v1、v2 的冻结副本；
 *   - 模拟新值班工作站 B：把 R1 首班完整包拷入含中文/空格的任意路径，
 *     把 source/ 解到任意本地目录，用包内自带零依赖工具断网定位 2 张 R1 工单；
 *   - 整机搬迁到另一个任意路径后重查（移动资料）；
 *   - 用同名错版替换 src/legacy/hours.ts → 必须 UNVERIFIABLE「位置无法核实」；
 *     未被替换的 R1-print 仍 VERIFIED；恢复原件后恢复。
 *
 * 第二轮「已有旧版的电脑接第二版」：
 *   - 仅接收 R2 诊断包 + 相对 R1 新增/改动的源码增量并叠加；
 *   - 先续班定位 2 张 R2 工单；再按 R1-hours→R2-hours→R1-print→R2-print
 *     交错处理两版各两张工单（同名组件交错回查）；
 *   - R2 同名原件换成错版 → UNVERIFIABLE，且 R1 工单不受影响；恢复；
 *   - 单独移走 R2 诊断包 → R1 仍可定位、R2 明确缺资料（只影响第二版）；移回；
 *   - 最后把仍在使用的 src/legacy/hours.ts 移动到源码根内任意新位置，
 *     工具按内容哈希找回 → VERIFIED_RELOCATED，逻辑语句仍是同一条。
 *
 * 全程查错子进程注入 offline-guard（禁止任何网络调用）+ 黑洞代理环境。
 * 计量：首班定位 / 续班定位 / 交错定位各自实际读取字节；两次交班携带字节。
 * 公开边界：调用 public-audit 做文件系统 + 真实 HTTP 双层零私有字节审计。
 *
 * 产出：reports/handoff/acceptance.json、byte-accounting.json、交接验收报告.md
 * 退出码：全部断言通过 0，否则 1。
 */
import { spawnSync } from "node:child_process";
import {
  cpSync, rmSync, mkdirSync, renameSync, existsSync, readFileSync, writeFileSync,
  readdirSync, statSync,
} from "node:fs";
import { join, resolve, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { sha256File } from "./handoff-core.mjs";
import { runPublicAudit, scanPublicTrees } from "./public-audit.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(REPO, "handoff-dist");
const REPORTS = join(REPO, "reports/handoff");
const METERS = join(REPORTS, "meters");
const SANDBOX = join(REPO, ".handoff-run");
const NODE = process.execPath;
const REPO_CLI = join(REPO, "handoff/handoff-lookup.mjs");
const GUARD = join(REPO, "handoff/offline-guard.cjs");

const rel = (p) => relative(REPO, p).split(sep).join("/");
const expected = JSON.parse(readFileSync(join(REPO, "handoff-lab/expected.json"), "utf8"));
const EXP_BY_ID = new Map(expected.tickets.map((t) => [t.id, t]));
const buildManifest = JSON.parse(readFileSync(join(DIST, "build-manifest.json"), "utf8"));

const checks = [];
function check(id, round, name, pass, detail = null) {
  checks.push({ id, round, name: String(name), pass: Boolean(pass), detail: detail ?? undefined });
  console.log(`  ${pass ? "PASS" : "FAIL"}  [${round}] ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}

const offlineEnv = {
  ...process.env,
  HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
  http_proxy: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9",
  ALL_PROXY: "http://127.0.0.1:9", all_proxy: "http://127.0.0.1:9",
  NO_PROXY: "", no_proxy: "",
  HANDOFF_OFFLINE: "1",
  NODE_OPTIONS: `--require ${GUARD}${process.env.NODE_OPTIONS ? " " + process.env.NODE_OPTIONS : ""}`,
};

/** 运行一次工作站查错 CLI（子进程、断网守卫、计量落盘）。 */
function runLookup({ cli, packs, sourceRoots, ticket, meterFile, label }) {
  // 计量文件目录由演练侧统一确保存在，避免 CLI 写计量失败影响 JSON 输出。
  ensureDir(dirname(meterFile));
  const args = [cli, "--json", "--meter-out", meterFile];
  for (const p of packs) args.push("--pack", p);
  for (const r of sourceRoots) args.push("--source-root", r);
  args.push("--ticket", ticket);
  const r = spawnSync(NODE, args, { cwd: REPO, env: offlineEnv, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  let result = null;
  try {
    result = JSON.parse(r.stdout);
  } catch {
    result = { parseError: true, stdout: r.stdout?.slice(-1200), stderr: r.stderr?.slice(-1200), status: r.status };
  }
  let meter = null;
  if (existsSync(meterFile)) meter = JSON.parse(readFileSync(meterFile, "utf8"));
  return { label, status: r.status, result, meter, stderr: r.stderr || "" };
}

function locationOf(run) {
  const p = run.result?.primary;
  return p ? `${p.logicalPath}:${p.line}` : null;
}
function statementOf(run) {
  return run.result?.expected?.statement ?? run.result?.primary?.sourceLineText ?? null;
}
function assertTicket(expectedId, run, where) {
  const exp = EXP_BY_ID.get(expectedId);
  const loc = locationOf(run);
  const verdict = run.result?.verdict;
  const stmt = statementOf(run) ?? "";
  const ok =
    run.status === 0 &&
    verdict === "VERIFIED" &&
    loc === `${exp.logicalPath}:${exp.line}` &&
    String(stmt).includes(exp.statementContains);
  check(`LOC-${expectedId}-${where}`, where, `${expectedId} 在${where}定位到确切语句 ${exp.logicalPath}:${exp.line}`, ok, {
    verdict, location: loc, expected: `${exp.logicalPath}:${exp.line}`,
    statement: String(stmt).trim().slice(0, 120), meterBytes: run.meter?.totalBytes ?? null,
  });
  return ok;
}

function ensureDir(p) { mkdirSync(p, { recursive: true }); }
function copyDir(src, dest) { cpSync(src, dest, { recursive: true }); }
function dirBytes(p) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else { bytes += st.size; files++; }
    }
  };
  walk(p);
  return { bytes, files };
}

/* ============================== 主流程 ============================== */
const startedAt = new Date().toISOString();
console.log("########## 跨电脑离线诊断交接 · 两轮验收演练 ##########");

rmSync(SANDBOX, { recursive: true, force: true });
rmSync(METERS, { recursive: true, force: true });
ensureDir(METERS);
ensureDir(REPORTS);

const pointA = join(SANDBOX, "point-A-release-machine");
const pointB = join(SANDBOX, "point-B-duty-workstation");
ensureDir(pointA);
ensureDir(pointB);

// 值班点 A：发布机，使用发布时工作目录（两版冻结快照的副本）。
const workdirR1 = join(pointA, "workdir-R1-release");
const workdirR2 = join(pointA, "workdir-R2-release");
copyDir(join(REPO, "handoff-lab/v1"), workdirR1);
copyDir(join(REPO, "handoff-lab/v2"), workdirR2);

const D_R1_DIAG = join(DIST, "R1-diagnostic");
const D_R2_DIAG = join(DIST, "R2-diagnostic");
const D_R1_FULL = join(DIST, "handoff-R1-full");
const D_R2_DELTA = join(DIST, "handoff-R2-delta");

const handover = {
  firstShift: {
    bundle: "handoff-dist/handoff-R1-full",
    dirBytes: buildManifest.artifacts.r1FullBundle.bytes,
    fileCount: buildManifest.artifacts.r1FullBundle.files,
    tarBytes: buildManifest.artifacts.r1FullBundle.tar.tarBytes,
    tarSha256: buildManifest.artifacts.r1FullBundle.tar.tarSha256,
  },
  continuation: {
    bundle: "handoff-dist/handoff-R2-delta",
    dirBytes: buildManifest.artifacts.r2DeltaBundle.bytes,
    fileCount: buildManifest.artifacts.r2DeltaBundle.files,
    tarBytes: buildManifest.artifacts.r2DeltaBundle.tar.tarBytes,
    added: buildManifest.delta.added,
    changed: buildManifest.delta.changed,
    unchangedCount: buildManifest.delta.unchangedCount,
  },
};
handover.totalCarriedDirBytes = handover.firstShift.dirBytes + handover.continuation.dirBytes;
handover.totalCarriedTarBytes = handover.firstShift.tarBytes + handover.continuation.tarBytes;
console.log(`[handover] 首班 R1 完整包 ${handover.firstShift.dirBytes} B（tar ${handover.firstShift.tarBytes} B）；续班 R2 增量 ${handover.continuation.dirBytes} B（tar ${handover.continuation.tarBytes} B）`);
console.log(`[handover] 两次交班合计携带 ${handover.totalCarriedDirBytes} B（tar.gz 合计 ${handover.totalCarriedTarBytes} B）`);

const byteAccounting = {
  schema: "repair-directory-handoff-bytes/1",
  startedAt,
  handover: handover,
  phases: {},
  note: "readBytes 为工作站查错子进程经 ReadMeter 计量的实际磁盘读取字节（含工单/清单/台账/被引用 map/源码指纹扫描）；每次查错为独立离线进程。",
};

const ticketResults = { round1: [], round2Continuation: [], interleaved: [], pointA: [] };
const meterSum = (runs) => runs.reduce((a, r) => a + (r.meter?.totalBytes ?? 0), 0);

/* ---------------- 第一轮：新电脑首接旧版 ---------------- */
console.log("\n===== 第一轮：新电脑首接旧版 R1 =====");
const r1Home0 = join(pointB, "值班工作站B", "首接旧版-任意目录 2026");
ensureDir(r1Home0);
const bundleAtWs0 = join(r1Home0, "handoff-R1-full");
copyDir(D_R1_FULL, bundleAtWs0); // 收到首班交接包并落到任意路径
const sourcesR1_0 = join(r1Home0, "解包源码", "r1-source");
copyDir(join(bundleAtWs0, "source"), sourcesR1_0); // 把源码解到本地任意位置
const toolCliB0 = join(bundleAtWs0, "tool/handoff-lookup.mjs");
const packR1Ws0 = join(bundleAtWs0, "diagnostic");
check("SETUP-R1-BUNDLE", "round1", "首班完整包（诊断包+完整源码+离线工具）到达新电脑任意路径", existsSync(toolCliB0) && existsSync(join(packR1Ws0, "statement-ledger.json")), rel(r1Home0));

const round1Runs = [];
const pointARuns = [];
for (const id of ["R1-hours", "R1-print"]) {
  const meterFile = join(METERS, "round1-first", `${id}.meter.json`);
  ensureDir(dirname(meterFile));
  const bRun = runLookup({
    cli: toolCliB0, packs: [packR1Ws0], sourceRoots: [sourcesR1_0],
    ticket: join(packR1Ws0, "tickets", `${id}.json`), meterFile, label: `round1-B-${id}`,
  });
  round1Runs.push(bRun);
  assertTicket(id, bRun, "round1-B");
  ticketResults.round1.push({ ticketId: id, side: "B-new-pc", ...summarizeRun(bRun) });

  const aMeter = join(METERS, "pointA", `round1-${id}.meter.json`);
  ensureDir(dirname(aMeter));
  const aRun = runLookup({
    cli: REPO_CLI, packs: [D_R1_DIAG], sourceRoots: [workdirR1],
    ticket: join(D_R1_DIAG, "tickets", `${id}.json`), meterFile: aMeter, label: `pointA-${id}`,
  });
  pointARuns.push(aRun);
  assertTicket(id, aRun, "round1-A-release-workdir");
  ticketResults.pointA.push({ ticketId: id, side: "A-release-workdir", ...summarizeRun(aRun) });

  const agree = locationOf(bRun) === locationOf(aRun) &&
    locationOf(bRun) === `${EXP_BY_ID.get(id).logicalPath}:${EXP_BY_ID.get(id).line}`;
  check(`AGREE-${id}`, "round1", `两处值班点对同一工单定位到同一条源码语句（B 任意解包路径 == A 发布工作目录）`, Boolean(agree), { A: locationOf(aRun), B: locationOf(bRun) });
}
byteAccounting.phases.firstShiftLocateBytes = meterSum(round1Runs);
byteAccounting.phases.firstShiftPointAReferenceBytes = meterSum(pointARuns);
console.log(`[bytes] 首班交接定位实际读取资料量：${byteAccounting.phases.firstShiftLocateBytes} B`);

// 移动资料：把整个工作站目录改名/移动到另一个任意路径，重查 R1-hours。
const r1Home1 = join(pointB, "搬迁后工作站-9f3a", "异地任意目录-交接点");
ensureDir(dirname(r1Home1));
renameSync(r1Home0, r1Home1);
const wsHome = r1Home1;
const bundleAtWs = join(wsHome, "handoff-R1-full");
const sources = join(wsHome, "解包源码", "r1-source");
const toolCliB = join(bundleAtWs, "tool/handoff-lookup.mjs");
const packR1Ws = join(bundleAtWs, "diagnostic");
const moveMeter = join(METERS, "round1-move", "R1-hours.meter.json");
ensureDir(dirname(moveMeter));
const moveRun = runLookup({
  cli: toolCliB, packs: [packR1Ws], sourceRoots: [sources],
  ticket: join(packR1Ws, "tickets/R1-hours.json"), meterFile: moveMeter, label: "round1-move-R1-hours",
});
assertTicket("R1-hours", moveRun, "round1-after-move");
check("MOVE-MATERIALS-R1", "round1", "移动整套交接资料到新任意路径后，R1 工单仍定位同一条语句（路径无关）",
  moveRun.result?.verdict === "VERIFIED" && locationOf(moveRun) === "src/legacy/hours.ts:10",
  { newRoot: rel(wsHome), location: locationOf(moveRun) });

// 错版替换原件（第一轮）：src/legacy/hours.ts 被同名错版覆盖。
const legacyTarget = join(sources, "src/legacy/hours.ts");
const wrongR1 = join(REPO, expected.wrongSwap.round1.wrongFile);
const legacyOriginalSha = sha256File(legacyTarget);
cpSync(wrongR1, legacyTarget);
const swap1Meter = join(METERS, "round1-swap", "R1-hours.meter.json");
ensureDir(dirname(swap1Meter));
const swap1Run = runLookup({
  cli: toolCliB, packs: [packR1Ws], sourceRoots: [sources],
  ticket: join(packR1Ws, "tickets/R1-hours.json"), meterFile: swap1Meter, label: "round1-swap-R1-hours",
});
const swap1Detail = swap1Run.result?.verification?.searches?.[0];
check("SWAP-R1-UNVERIFIABLE", "round1", "R1 原件被同名错版替换后明确判定“位置无法核实”（退出码 3，不给出自信行号）",
  swap1Run.status === 3 && swap1Run.result?.verdict === "UNVERIFIABLE" && String(swap1Run.result?.message).includes("无法核实"),
  { verdict: swap1Run.result?.verdict, exit: swap1Run.status, actualSha: swap1Detail?.conventional?.sha256?.slice(0, 12), expectedSha: swap1Run.result?.expected?.fileSha256?.slice(0, 12), message: swap1Run.result?.message });

// 同轮未被替换的 R1-print 仍可核实（错版只影响被换组件）。
const swap1PrintMeter = join(METERS, "round1-swap", "R1-print.meter.json");
const swap1PrintRun = runLookup({
  cli: toolCliB, packs: [packR1Ws], sourceRoots: [sources],
  ticket: join(packR1Ws, "tickets/R1-print.json"), meterFile: swap1PrintMeter, label: "round1-swap-R1-print",
});
assertTicket("R1-print", swap1PrintRun, "round1-swap-print-still-ok");
check("SWAP-R1-ISOLATION", "round1", "替换 legacy/hours.ts 不影响共有 print/hours.ts 的 R1-print 定位",
  swap1PrintRun.result?.verdict === "VERIFIED" && locationOf(swap1PrintRun) === "src/print/hours.ts:6");

// 恢复 R1 原件（取自首班包内完好源码快照）并重查。
cpSync(join(bundleAtWs, "source/src/legacy/hours.ts"), legacyTarget);
const restoredSha = sha256File(legacyTarget);
const restore1Meter = join(METERS, "round1-restore", "R1-hours.meter.json");
const restore1Run = runLookup({
  cli: toolCliB, packs: [packR1Ws], sourceRoots: [sources],
  ticket: join(packR1Ws, "tickets/R1-hours.json"), meterFile: restore1Meter, label: "round1-restore",
});
assertTicket("R1-hours", restore1Run, "round1-restored");
check("RESTORE-R1", "round1", "恢复 R1 原件后哈希复原且重新定位正确",
  restoredSha === legacyOriginalSha && restore1Run.result?.verdict === "VERIFIED", { shaMatch: restoredSha === legacyOriginalSha });

// 第一轮结束即做一次公开交付文件系统边界扫描（错版/移动等演练只发生在 .handoff-run 沙箱内），
// 保证“第一轮”也独立满足公开交付私有资料为零；第二轮末再做含真实 HTTP 的完整审计。
const round1Tree = scanPublicTrees(REPO);
check("PUBLIC-ZERO-ROUND1", "round1", "第一轮结束时公开交付树（site/+duty-dist/）诊断资料与本地路径字节为零",
  round1Tree.pass && round1Tree.privateMaterialBytes === 0,
  { privateMaterialBytes: round1Tree.privateMaterialBytes, siteForbidden: round1Tree.site.forbiddenFiles.length, siteMarkerHits: round1Tree.site.markerHits.length, dutyMarkerHits: round1Tree.dutyDist.markerHits.length });

const round1Pass = checks.filter((c) => c.round === "round1" || c.id.startsWith("LOC-R1") || c.id.startsWith("AGREE-R1") || c.id.startsWith("SETUP-R1")).every((c) => c.pass);
console.log(`[round1] 小结：${round1Pass ? "PASS" : "FAIL"}`);

/* ---------------- 第二轮：已有旧版的电脑接第二版 ---------------- */
console.log("\n===== 第二轮：已有 R1 的工作站接收 R2 续班增量 =====");
const deltaAtWs = join(wsHome, "handoff-R2-delta");
copyDir(D_R2_DELTA, deltaAtWs); // 续班只收到 R2 诊断包 + 增量源码

// 逐文件叠加增量源码到既有 R1 源码根（不整体覆盖目录，保证合并）。
const deltaSrc = join(deltaAtWs, "source-delta");
const deltaFiles = [];
{
  const walk = (d, prefix) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      const st = statSync(abs);
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) walk(abs, relPath);
      else deltaFiles.push({ abs, rel: relPath });
    }
  };
  walk(deltaSrc, "");
}
for (const f of deltaFiles) {
  const dest = join(sources, f.rel);
  ensureDir(dirname(dest));
  cpSync(f.abs, dest);
}
check("DELTA-CLASSIFICATION", "round2", "R2 增量仅含新增 src/hours.ts 与改动 src/App.tsx；legacy/print 等未改动文件不携带",
  buildManifest.delta.added.some((x) => x.path === "src/hours.ts") &&
  buildManifest.delta.changed.some((x) => x.path === "src/App.tsx") &&
  !buildManifest.delta.added.concat(buildManifest.delta.changed).some((x) => /legacy|print|main|style|index\.html/.test(x.path)),
  { added: buildManifest.delta.added.map((x) => x.path), changed: buildManifest.delta.changed.map((x) => x.path), unchanged: buildManifest.delta.unchangedCount, applied: deltaFiles.map((f) => f.rel) });

// 工作站 packs 目录：R1 沿用首班诊断包副本，R2 新到诊断包副本。
const wsPacks = join(wsHome, "packs");
const wsPackR1 = join(wsPacks, "R1");
const wsPackR2 = join(wsPacks, "R2");
copyDir(D_R1_DIAG, wsPackR1);
copyDir(D_R2_DIAG, wsPackR2);
check("SETUP-R2-DELTA", "round2", "R2 诊断包与增量源码到达既有 R1 工作站并叠加完成",
  existsSync(join(wsPackR2, "statement-ledger.json")) && existsSync(join(sources, "src/hours.ts")) && existsSync(join(sources, "src/legacy/hours.ts")));

// 续班定位：仅用 R2 包处理两张 R2 工单。
const contRuns = [];
for (const id of ["R2-hours", "R2-print"]) {
  const meterFile = join(METERS, "round2-continuation", `${id}.meter.json`);
  ensureDir(dirname(meterFile));
  const bRun = runLookup({
    cli: toolCliB, packs: [wsPackR2], sourceRoots: [sources],
    ticket: join(wsPackR2, "tickets", `${id}.json`), meterFile, label: `round2-cont-${id}`,
  });
  contRuns.push(bRun);
  assertTicket(id, bRun, "round2-continuation-B");
  ticketResults.round2Continuation.push({ ticketId: id, ...summarizeRun(bRun) });

  const aMeter = join(METERS, "pointA", `round2-${id}.meter.json`);
  const aRun = runLookup({
    cli: REPO_CLI, packs: [D_R2_DIAG], sourceRoots: [workdirR2],
    ticket: join(D_R2_DIAG, "tickets", `${id}.json`), meterFile: aMeter, label: `pointA-${id}`,
  });
  ticketResults.pointA.push({ ticketId: id, side: "A-release-workdir", ...summarizeRun(aRun) });
  check(`AGREE-${id}-R2`, "round2", `R2 工单在 B（增量叠加后任意源码根）与 A（R2 发布工作目录）定位同一条语句`,
    locationOf(bRun) === locationOf(aRun) && locationOf(bRun) === `${EXP_BY_ID.get(id).logicalPath}:${EXP_BY_ID.get(id).line}`,
    { A: locationOf(aRun), B: locationOf(bRun) });
}
byteAccounting.phases.continuationLocateBytes = meterSum(contRuns);
console.log(`[bytes] 续班交接定位实际读取资料量：${byteAccounting.phases.continuationLocateBytes} B`);

// 交错处理：R1-hours → R2-hours → R1-print → R2-print（两版各两张，同名组件交错回查）。
const interleaveOrder = ["R1-hours", "R2-hours", "R1-print", "R2-print"];
const interRuns = [];
const interleaveTrace = [];
for (let i = 0; i < interleaveOrder.length; i++) {
  const id = interleaveOrder[i];
  const release = id.slice(0, 2);
  const meterFile = join(METERS, "interleaved", `${i + 1}-${id}.meter.json`);
  ensureDir(dirname(meterFile));
  const run = runLookup({
    cli: toolCliB, packs: [wsPackR1, wsPackR2], sourceRoots: [sources],
    ticket: join(wsPacks, release, "tickets", `${id}.json`), meterFile, label: `interleaved-${id}`,
  });
  interRuns.push(run);
  const ok = assertTicket(id, run, `interleaved#${i + 1}`);
  interleaveTrace.push({ order: i + 1, ticketId: id, release, pass: ok, verdict: run.result?.verdict, location: locationOf(run), statement: String(statementOf(run) ?? "").trim(), chunk: run.result?.primary?.chunk, readBytes: run.meter?.totalBytes ?? 0 });
  ticketResults.interleaved.push({ order: i + 1, ticketId: id, ...summarizeRun(run) });
}
byteAccounting.phases.interleavedLocateBytes = meterSum(interRuns);
byteAccounting.phases.interleavedPerTicket = interleaveTrace.map((t) => ({ ticketId: t.ticketId, readBytes: t.readBytes }));
console.log(`[bytes] 交错定位实际读取资料量（4 次独立查错合计）：${byteAccounting.phases.interleavedLocateBytes} B`);
check("INTERLEAVE-2V-2EACH", "round2", "交错序列 R1h→R2h→R1p→R2p 四张工单全部定位到各自确切语句（同名 hours.ts 组件未串档）",
  interleaveTrace.every((t) => t.pass), interleaveTrace.map((t) => `${t.order}:${t.ticketId}=${t.location}`));

// 第二轮错版替换：R2 新增同名组件 src/hours.ts 被河口错版替换。
const r2Target = join(sources, "src/hours.ts");
const wrongR2 = join(REPO, expected.wrongSwap.round2.wrongFile);
const r2OriginalSha = sha256File(r2Target);
cpSync(wrongR2, r2Target);
const swap2Meter = join(METERS, "round2-swap", "R2-hours.meter.json");
ensureDir(dirname(swap2Meter));
const swap2Run = runLookup({
  cli: toolCliB, packs: [wsPackR1, wsPackR2], sourceRoots: [sources],
  ticket: join(wsPackR2, "tickets/R2-hours.json"), meterFile: swap2Meter, label: "round2-swap-R2-hours",
});
check("SWAP-R2-UNVERIFIABLE", "round2", "R2 同名原件被错版替换后明确提示“位置无法核实”",
  swap2Run.status === 3 && swap2Run.result?.verdict === "UNVERIFIABLE" && String(swap2Run.result?.message).includes("无法核实"),
  { verdict: swap2Run.result?.verdict, exit: swap2Run.status, message: swap2Run.result?.message });

// R1 工单在 R2 组件被换时仍正确（两版隔离）。
const swap2R1Meter = join(METERS, "round2-swap", "R1-hours.meter.json");
const swap2R1Run = runLookup({
  cli: toolCliB, packs: [wsPackR1, wsPackR2], sourceRoots: [sources],
  ticket: join(wsPackR1, "tickets/R1-hours.json"), meterFile: swap2R1Meter, label: "round2-swap-R1-hours",
});
assertTicket("R1-hours", swap2R1Run, "round2-swap-R1-still-ok");
check("SWAP-R2-ISOLATION", "round2", "替换 R2 src/hours.ts 不影响 R1 legacy/hours.ts 工单定位",
  swap2R1Run.result?.verdict === "VERIFIED" && locationOf(swap2R1Run) === "src/legacy/hours.ts:10");

// 恢复 R2 原件（增量包内完好副本）。
cpSync(join(deltaAtWs, "source-delta/src/hours.ts"), r2Target);
const r2RestoredSha = sha256File(r2Target);
const restore2Meter = join(METERS, "round2-restore", "R2-hours.meter.json");
const restore2Run = runLookup({
  cli: toolCliB, packs: [wsPackR1, wsPackR2], sourceRoots: [sources],
  ticket: join(wsPackR2, "tickets/R2-hours.json"), meterFile: restore2Meter, label: "round2-restore",
});
assertTicket("R2-hours", restore2Run, "round2-restored");
check("RESTORE-R2", "round2", "恢复 R2 原件后重新定位正确", r2RestoredSha === r2OriginalSha && restore2Run.result?.verdict === "VERIFIED");

// 单独移走第二版资料：R2 诊断包移出工作站；R1 不受影响，R2 明确缺资料。
const removedR2Pack = join(pointB, "removed-materials", "R2-diagnostic-pack-moved-away");
ensureDir(dirname(removedR2Pack));
renameSync(wsPackR2, removedR2Pack);
const removeR1Meter = join(METERS, "round2-remove", "R1-hours.meter.json");
const removeR1Run = runLookup({
  cli: toolCliB, packs: [wsPackR1], sourceRoots: [sources],
  ticket: join(wsPackR1, "tickets/R1-hours.json"), meterFile: removeR1Meter, label: "remove-R1",
});
check("MOVE-AWAY-R2-PACK-R1-OK", "round2", "单独移走 R2 资料后，R1 工单仍可离线定位",
  removeR1Run.result?.verdict === "VERIFIED" && locationOf(removeR1Run) === "src/legacy/hours.ts:10");

const removeR2Meter = join(METERS, "round2-remove", "R2-hours.meter.json");
ensureDir(dirname(removeR2Meter));
// R2 包目录已被移走：CLI 应在加载包阶段给出 MATERIAL_MISSING（退出码 2）。
// 工单使用仓库内原始捕获工单（工单本身不属于被移走的诊断包）。
const removeR2Run2 = runLookup({
  cli: toolCliB, packs: [wsPackR2], sourceRoots: [sources],
  ticket: join(REPO, "reports/handoff/tickets/R2-hours.json"), meterFile: removeR2Meter, label: "remove-R2",
});
check("MOVE-AWAY-R2-PACK-R2-BLOCKED", "round2", "R2 诊断包被单独移走后，R2 工单得到明确缺资料提示（退出码 2），不影响 R1",
  removeR2Run2.status === 2 && removeR2Run2.result?.verdict === "MATERIAL_MISSING" && String(removeR2Run2.result?.message).includes("R2"),
  { verdict: removeR2Run2.result?.verdict, exit: removeR2Run2.status, message: removeR2Run2.result?.message });
renameSync(removedR2Pack, wsPackR2); // 移回，恢复工作站完整状态
check("RESTORE-R2-PACK", "round2", "R2 资料移回后工作站恢复两版齐备", existsSync(join(wsPackR2, "statement-ledger.json")));

// 最后一步：移动一份仍在使用的源码（R1 legacy/hours.ts 移到源码根内任意新位置/新文件名）。
const legacyMovedRel = "_relocated-by-drill/legacy-hours.moved.ts";
const legacyMovedAbs = join(sources, legacyMovedRel);
ensureDir(dirname(legacyMovedAbs));
renameSync(legacyTarget, legacyMovedAbs);
const finalMoveMeter = join(METERS, "round2-final-move-source", "R1-hours.meter.json");
ensureDir(dirname(finalMoveMeter));
const finalMoveRun = runLookup({
  cli: toolCliB, packs: [wsPackR1, wsPackR2], sourceRoots: [sources],
  ticket: join(wsPackR1, "tickets/R1-hours.json"), meterFile: finalMoveMeter, label: "final-move-legacy",
});
check("FINAL-MOVE-INUSE-SOURCE", "round2", "最后移动仍在使用的 R1 营业表源码到任意新位置后，按内容哈希找回并定位同一条语句",
  finalMoveRun.result?.verdict === "VERIFIED_RELOCATED" &&
  locationOf(finalMoveRun) === "src/legacy/hours.ts:10" &&
  finalMoveRun.result?.relocated?.actualLocalPath === legacyMovedRel &&
  String(statementOf(finalMoveRun) ?? "").includes('[R1] legacy business hours unavailable'),
  { verdict: finalMoveRun.result?.verdict, location: locationOf(finalMoveRun), actualLocalPath: finalMoveRun.result?.relocated?.actualLocalPath });

const finalPrintMeter = join(METERS, "round2-final-move-source", "R1-print.meter.json");
const finalPrintRun = runLookup({
  cli: toolCliB, packs: [wsPackR1, wsPackR2], sourceRoots: [sources],
  ticket: join(wsPackR1, "tickets/R1-print.json"), meterFile: finalPrintMeter, label: "final-move-print",
});
assertTicket("R1-print", finalPrintRun, "round2-final-move-print-unaffected");

/* ---------------- 公开交付零私有字节审计 ---------------- */
console.log("\n===== 公开交付边界审计（文件系统 + 真实 HTTP）=====");
const audit = await runPublicAudit({ repoRoot: REPO });
check("PUBLIC-ZERO-PRIVATE", "public", "公开交付（site/ + duty-dist/ + 匿名 HTTP 实际取得文件）中诊断资料与工作站本地路径字节为零",
  audit.pass && audit.privateMaterialBytes === 0,
  { privateMaterialBytes: audit.privateMaterialBytes, siteForbidden: audit.filesystem.site.forbiddenFiles.length, siteMarkerHits: audit.filesystem.site.markerHits.length, httpProbesPass: `${audit.http.probes.filter((p) => p.pass).length}/${audit.http.probes.length}`, assetsScanned: audit.http.fetchedAssets.length });

// 断网执行证据：所有 B 侧查错均带 offline-guard；工具源码无网络模块导入。
const coreSrc = readFileSync(join(REPO, "handoff/handoff-core.mjs"), "utf8");
const cliSrc = readFileSync(join(REPO, "handoff/handoff-lookup.mjs"), "utf8");
const networkImport = /from\s+["']node:(http|https|net|tls|dgram)["']|require\(\s*["']node:(http|https|net|tls)["']|\bfetch\s*\(/.test(coreSrc + cliSrc);
check("OFFLINE-LOOKUP", "offline", "工作站定位进程注入断网守卫且查错核心/CLI 无任何网络模块或 fetch 调用",
  existsSync(GUARD) && !networkImport, { guard: rel(GUARD), networkApiInToolSource: networkImport });

/* ---------------- 汇总与报告 ---------------- */
const finishedAt = new Date().toISOString();
const overallPass = checks.every((c) => c.pass);

// 报告落盘前对任何绝对工作站/仓库路径做脱敏：验收证据只保留仓库相对逻辑路径。
function redactJson(obj) {
  return JSON.stringify(obj, null, 2)
    .split(REPO).join("<REPO>")
    .split(homedir()).join("<HOME>");
}

function summarizeRun(run) {
  return {
    verdict: run.result?.verdict ?? null,
    exitCode: run.status,
    location: locationOf(run),
    statement: String(statementOf(run) ?? "").trim(),
    chunk: run.result?.primary?.chunk ?? null,
    readBytes: run.meter?.totalBytes ?? null,
  };
}

const acceptance = {
  schema: "repair-directory-handoff-acceptance/1",
  startedAt, finishedAt,
  command: "npm run handoff:accept",
  criterion: "两轮均满足：可核实工单定位正确、错版明确提示无法核实、公开交付私有资料为零；定位在工作站断网完成。",
  environment: { node: process.version, platform: process.platform, sandbox: rel(SANDBOX), offlineGuard: rel(GUARD) },
  handover: handover,
  byteAccounting,
  interleaveTrace,
  ticketResults,
  checks,
  publicAudit: {
    pass: audit.pass, privateMaterialBytes: audit.privateMaterialBytes,
    site: { files: audit.filesystem.site.files, bytes: audit.filesystem.site.bytes, forbiddenFiles: audit.filesystem.site.forbiddenFiles, markerHits: audit.filesystem.site.markerHits },
    dutyDist: { files: audit.filesystem.dutyDist.files, bytes: audit.filesystem.dutyDist.bytes, forbiddenFiles: audit.filesystem.dutyDist.forbiddenFiles, markerHits: audit.filesystem.dutyDist.markerHits },
    http: { probes: audit.http.probes.map((p) => ({ name: p.name, url: p.url, status: p.status, expected: p.expected, bytes: p.bytes, pass: p.pass })), fetchedAssets: audit.http.fetchedAssets.map((a) => ({ url: a.url, status: a.status, bytes: a.bytes, sourceMappingUrlRef: a.sourceMappingUrlRef, pass: a.pass })) },
  },
  overallPass,
};
writeFileSync(join(REPORTS, "acceptance.json"), redactJson(acceptance) + "\n");
writeFileSync(join(REPORTS, "byte-accounting.json"), redactJson(byteAccounting) + "\n");

// 人类可读报告
const md = [];
md.push("# 跨电脑离线诊断交接 · 两轮验收报告");
md.push("");
md.push(`- 执行时间：${startedAt} → ${finishedAt}`);
md.push(`- 结论：**${overallPass ? "ALL PASS ✅" : "HAS FAILURE ❌"}**（${checks.filter((c) => c.pass).length}/${checks.length} 项断言通过）`);
md.push("");
md.push("## 1. 两次交班携带字节（实际打包目录口径）");
md.push("");
md.push("| 交班 | 内容 | 目录字节 | 文件数 | tar.gz 字节 |");
md.push("| --- | --- | ---: | ---: | ---: |");
md.push(`| 首班（新电脑首接旧版 R1） | 诊断包 + R1 完整源码 + 零依赖工具 | ${handover.firstShift.dirBytes} | ${handover.firstShift.fileCount} | ${handover.firstShift.tarBytes} |`);
md.push(`| 续班（已有 R1 接第二版 R2） | R2 诊断包 + 新增/改动源码 ${handover.continuation.added.length + handover.continuation.changed.length} 文件 | ${handover.continuation.dirBytes} | ${handover.continuation.fileCount} | ${handover.continuation.tarBytes} |`);
md.push(`| **两次合计** | | **${handover.totalCarriedDirBytes}** | | **${handover.totalCarriedTarBytes}** |`);
md.push("");
md.push(`R2 增量源码分类：新增 ${handover.continuation.added.map((x) => `\`${x.path}\``).join("、")}；改动 ${handover.continuation.changed.map((x) => `\`${x.path}\``).join("、")}；未改动沿用 R1 原件 ${handover.continuation.unchangedCount} 个。`);
md.push("");
md.push("## 2. 定位实际读取资料量（断网工作站、逐次查错计量）");
md.push("");
md.push("| 阶段 | 读取字节 | 说明 |");
md.push("| --- | ---: | --- |");
md.push(`| 首班交接定位（R1 两张工单） | ${byteAccounting.phases.firstShiftLocateBytes} | 新电脑用 R1 完整包在任意解包目录定位 |`);
md.push(`| 续班交接定位（R2 两张工单） | ${byteAccounting.phases.continuationLocateBytes} | 叠加增量后仅用 R2 诊断包定位 |`);
md.push(`| 交错定位（R1h→R2h→R1p→R2p 四张） | ${byteAccounting.phases.interleavedLocateBytes} | 同时挂 R1/R2 包，交错处理两版各两张 |`);
md.push("");
md.push("## 3. 交错回查：同名营业表组件各归各位");
md.push("");
md.push("| 顺序 | 工单 | 判定 | 定位语句 | 产物帧 | 读取字节 |");
md.push("| ---: | --- | --- | --- | --- | ---: |");
for (const t of interleaveTrace) {
  md.push(`| ${t.order} | ${t.ticketId} | ${t.verdict} | \`${t.location}\` | ${t.chunk} | ${t.readBytes} |`);
  md.push(`| | | | 语句：${t.statement} | | |`);
}
md.push("");
md.push("两处值班点（A=发布时工作目录；B=源码解到任意本地路径的新工作站）对每张工单的定位完全一致，详见 `acceptance.json` 的 `ticketResults.pointA` 与各 `LOC-*` 断言。");
md.push("");
md.push("## 4. 移动与错版替换演练（全部断言）");
md.push("");
for (const c of checks) {
  md.push(`- [${c.pass ? "x" : " "}] **[${c.round}] ${c.id}** ${c.name}`);
}
md.push("");
md.push("关键判定：");
md.push("- R1 原件 `src/legacy/hours.ts` 被同名错版替换 → 工具返回 `UNVERIFIABLE`（退出码 3）并提示「位置无法核实」，不按 basename 猜行号；恢复后重新 VERIFIED。");
md.push("- R2 新增同名组件 `src/hours.ts` 被河口错版替换 → 同样 `UNVERIFIABLE`；同轮 R1 工单仍 VERIFIED（版次/组件隔离）。");
md.push("- 整套资料搬迁、最后把仍在使用的 `src/legacy/hours.ts` 移到 `_relocated-by-drill/legacy-hours.moved.ts` → 按 SHA-256 内容指纹找回，判定 `VERIFIED_RELOCATED`，逻辑语句仍为 `src/legacy/hours.ts:10`。");
md.push("- 单独移走 R2 诊断包 → R1 两张工单不受影响；R2 工单得到 `MATERIAL_MISSING`（退出码 2）明确提示重新领用。");
md.push("");
md.push("## 5. 公开交付私有资料为零");
md.push("");
md.push(`- 文件系统扫描 site/ 与 duty-dist/：私有/源码/map 文件 ${audit.filesystem.site.forbiddenFiles.length + audit.filesystem.dutyDist.forbiddenFiles.length} 个，标记命中 ${audit.filesystem.site.markerHits.length + audit.filesystem.dutyDist.markerHits.length} 处；`);
md.push(`- 真实 HTTP 匿名探测 ${audit.http.probes.length} 条路径（含交接包/台账/报告/源码路径全部 404、/maintenance 401），并实际下载扫描公开 HTML 引用的 ${audit.http.fetchedAssets.length} 个 JS/CSS 资产；`);
md.push(`- **进入公开交付的诊断资料与工作站本地路径字节数：${audit.privateMaterialBytes} B（必须为 0）**。`);
md.push("");
md.push("## 6. 断网与复现");
md.push("");
md.push("所有工作站查错子进程均通过 `handoff/offline-guard.cjs` 禁止网络调用并使用黑洞代理环境；查错核心仅依赖 Node 内置模块。");
md.push("一键复现：`npm run handoff:accept`（重建两版样本 → Chromium 捕获真实工单 → 组装交接包 → 两轮演练 → 题目原始 fixture 对拍 → 公开审计）。");
writeFileSync(join(REPORTS, "交接验收报告.md"), md.join("\n") + "\n");

console.log("\n================ 演练断言汇总 ================");
for (const c of checks) console.log(`${c.pass ? "PASS" : "FAIL"}  [${c.round}] ${c.id} ${c.name}`);
console.log(`\n[drill] ${checks.filter((c) => c.pass).length}/${checks.length} 断言通过；overallPass=${overallPass}`);
console.log(`[drill] 报告：reports/handoff/acceptance.json、byte-accounting.json、交接验收报告.md`);
if (!overallPass) {
  console.error("[drill] 存在失败断言，详见 reports/handoff/acceptance.json");
  process.exit(1);
}
