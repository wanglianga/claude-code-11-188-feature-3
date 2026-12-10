/**
 * 题目原始附件 fixture.zip 对拍（handoff:fixture / handoff:accept 末段）：
 *
 * 直接使用题目样本 samples/maintenance/R1|R2 的真实 sourcemap（sources 内嵌
 * 发布机绝对路径 D:/claude-code-qa/output/prose-188/fixture/...）、sources.json
 * 内容哈希，以及用真实 Chromium 从 samples/public 触发 ?hoursError=1 捕获的堆栈：
 *
 *  1) R1 工单（/R1/?hoursError=1，chunk hours-BcqPpG9Y.js）必须定位
 *     src/legacy/hours.ts:5（旧同名营业表组件，throw 与 if 同行）；
 *  2) R2 工单（/?hoursError=1，chunk hours-DnnVNkZa.js）必须定位
 *     src/hours.ts:2（新同名营业表组件）；
 *  3) 列出三处同名 hours.ts 候选，证明 basename 猜文件会串档，而逻辑路径+哈希正确；
 *  4) 用 fixture 自己的 src/hours.ts 覆盖副本中的 src/legacy/hours.ts（同名错版替换），
 *     必须 UNVERIFIABLE「位置无法核实」；
 *  5) 记录 fixture 中访客可取得的历史泄露文件（/R1/archive/*.js.json 含绝对路径与
 *     sourcesContent、/R2/community-notes.txt），作为本交付公开零私有字节的对照。
 *
 * fixture 不存在时（如 Docker 内未挂载 /task-input）写 skipped 报告并以 0 退出。
 */
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, cpSync, rmSync, statSync } from "node:fs";
import { join, resolve, dirname, basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { launchBrowser } from "../scripts/browser.mjs";
import { ReadMeter, loadPack, resolveTicket, normalizeLogicalSource } from "./handoff-core.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_DIR = join(REPO, "reports/handoff");
const RUN_DIR = join(REPO, ".handoff-run/fixture-ref");
const FIXTURE_ZIP = process.env.FIXTURE_ZIP || "/task-input/fixture.zip";
mkdirSync(REPORT_DIR, { recursive: true });

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".txt": "text/plain; charset=utf-8" };

function startStatic(rootDir) {
  const server = createServer((req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(u.pathname.split("?")[0]);
      let target = join(rootDir, rel);
      if (!target.startsWith(rootDir)) { res.writeHead(403); return res.end("Forbidden"); }
      // 目录请求回退到 index.html（如 /R1/）
      try {
        if (statSync(target).isDirectory()) target = join(target, "index.html");
      } catch { /* 文件不存在，下面读盘会 404 */ }
      const data = readFileSync(target); // 先读盘，成功后再发响应头
      res.writeHead(200, { "Content-Type": MIME[extname(target)] || "application/octet-stream" });
      res.end(data);
    } catch {
      if (!res.headersSent) { res.writeHead(404); res.end("404"); }
    }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

async function captureFixtureStack(browser, base, entry, button) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(base + entry, { waitUntil: "load", timeout: 30_000 });
  await page.getByRole("button", { name: button, exact: true }).click();
  await page.waitForSelector("[role=alert]", { timeout: 15_000 });
  await page.waitForTimeout(500);
  const stackLine = errors.find((t) => t.includes("at ") && /unavailable/i.test(t));
  await page.close();
  if (!stackLine) throw new Error(`fixture 捕获失败 ${entry}: ${JSON.stringify(errors).slice(0, 500)}`);
  return stackLine.split("\n").filter((l) => /^\s*at |^Error:/.test(l)).join("\n");
}

function throwLineOf(content) {
  const lines = content.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes("throw new Error"));
  return { line: idx + 1, text: lines[idx]?.trim() ?? null };
}

async function main() {
  if (!existsSync(FIXTURE_ZIP)) {
    const report = { schema: "repair-directory-handoff-fixture-conformance/1", status: "skipped", reason: `未找到 ${FIXTURE_ZIP}`, at: new Date().toISOString() };
    writeFileSync(join(REPORT_DIR, "fixture-conformance.json"), JSON.stringify(report, null, 2));
    console.log(`[fixture] 跳过：${FIXTURE_ZIP} 不存在`);
    return;
  }

  rmSync(RUN_DIR, { recursive: true, force: true });
  mkdirSync(RUN_DIR, { recursive: true });
  const extract = join(RUN_DIR, "extract");
  const unzip = spawnSync("unzip", ["-o", "-q", FIXTURE_ZIP, "-d", extract], { encoding: "utf8" });
  if (unzip.status !== 0) throw new Error(`unzip 失败：${unzip.stderr}`);
  const pub = join(extract, "samples/public");
  const maint = join(extract, "samples/maintenance");

  const checks = [];
  const check = (id, pass, detail) => { checks.push({ id, pass: Boolean(pass), detail }); console.log(`  ${pass ? "PASS" : "FAIL"}  ${id} ${detail ?? ""}`); };

  const browser = await launchBrowser();
  const { server, base } = await startStatic(pub);
  let r1Stack, r2Stack;
  try {
    r1Stack = await captureFixtureStack(browser, base, "/R1/?hoursError=1", "查看营业时间");
    r2Stack = await captureFixtureStack(browser, base, "/?hoursError=1", "查看营业时间");
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  check("FIXTURE-CAPTURE-R1", /hours-BcqPpG9Y\.js:1:\d+/.test(r1Stack), r1Stack.split("\n")[1]);
  check("FIXTURE-CAPTURE-R2", /hours-DnnVNkZa\.js:1:\d+/.test(r2Stack), r2Stack.split("\n")[1]);

  // R1 对拍
  const meterR1 = new ReadMeter();
  const packR1 = loadPack(join(maint, "R1"), meterR1);
  const r1 = await resolveTicket({
    ticket: { id: "fixture-R1-hours", release: "R1", receipt: { stack: r1Stack } },
    packs: [packR1], sourceRoots: [join(maint, "R1")], meter: meterR1,
  });
  check("FIXTURE-R1-LEGACY-LINE", r1.verdict === "VERIFIED" && r1.primary?.logicalPath === "src/legacy/hours.ts" && r1.primary?.line === 5 && r1.primary?.sourceLineText.includes('throw new Error("Directory schedule unavailable")'),
    { verdict: r1.verdict, location: `${r1.primary?.logicalPath}:${r1.primary?.line}`, originalSource: r1.primary?.originalSource, message: r1.message });
  check("FIXTURE-R1-ABS-PATH-STRIPPED", r1.primary?.originalSource?.includes("D:/claude-code-qa") && normalizeLogicalSource(r1.primary.originalSource) === "src/legacy/hours.ts", r1.primary?.originalSource);

  // R2 对拍
  const meterR2 = new ReadMeter();
  const packR2 = loadPack(join(maint, "R2"), meterR2);
  const r2 = await resolveTicket({
    ticket: { id: "fixture-R2-hours", release: "R2", receipt: { stack: r2Stack } },
    packs: [packR2], sourceRoots: [join(maint, "R2")], meter: meterR2,
  });
  check("FIXTURE-R2-CURRENT-LINE", r2.verdict === "VERIFIED" && r2.primary?.logicalPath === "src/hours.ts" && r2.primary?.line === 2 && r2.primary?.sourceLineText.includes('throw new Error("Directory schedule unavailable")'),
    { verdict: r2.verdict, location: `${r2.primary?.logicalPath}:${r2.primary?.line}`, message: r2.message });

  // 三处同名 hours.ts 候选（basename 陷阱）
  const sourcesJson = JSON.parse(readFileSync(join(maint, "R1/sources.json"), "utf8"));
  const sameName = ["src/hours.ts", "src/legacy/hours.ts", "src/print/hours.ts"].map((p) => {
    const content = readFileSync(join(maint, "R1", p), "utf8");
    const t = throwLineOf(content);
    return { path: p, sha256: sourcesJson[p], throwLine: t.line, statement: t.text };
  });
  check("FIXTURE-SAMENAME-3-CANDIDATES", sameName.length === 3 && new Set(sameName.map((x) => x.sha256)).size === 3, sameName.map((x) => `${x.path}:${x.throwLine}`));
  const naiveWouldPick = sameName[0]; // 按 readdir/字典序第一个 basename 匹配（src/hours.ts）
  check("FIXTURE-NAIVE-BASENAME-TRAP", naiveWouldPick.path === "src/hours.ts" && naiveWouldPick.throwLine === 2 && r1.primary.logicalPath === "src/legacy/hours.ts",
    { naive: `${naiveWouldPick.path}:${naiveWouldPick.throwLine}`, correct: "src/legacy/hours.ts:5" });

  // 用 fixture 自己的同名错版替换 R1 副本中的 legacy/hours.ts
  const swapRoot = join(RUN_DIR, "fixture-swap/R1");
  cpSync(join(maint, "R1"), swapRoot, { recursive: true });
  cpSync(join(swapRoot, "src/hours.ts"), join(swapRoot, "src/legacy/hours.ts"));
  const meterSwap = new ReadMeter();
  const packSwap = loadPack(swapRoot, meterSwap);
  const swapped = await resolveTicket({
    ticket: { id: "fixture-R1-swap", release: "R1", receipt: { stack: r1Stack } },
    packs: [packSwap], sourceRoots: [swapRoot], meter: meterSwap,
  });
  check("FIXTURE-SWAP-UNVERIFIABLE", swapped.exitCode === 3 && swapped.verdict === "UNVERIFIABLE" && swapped.message.includes("无法核实"),
    { verdict: swapped.verdict, exit: swapped.exitCode, message: swapped.message });

  // 历史泄露向量对照（从 fixture 公开服务器真正 HTTP 取得）
  const { server: s2, base: b2 } = await startStatic(pub);
  const leak = {};
  for (const [name, path] of [["archive-map-json", "/R1/archive/hours-BcqPpG9Y.js.json"], ["community-notes", "/R2/community-notes.txt"]]) {
    const res = await fetch(b2 + path);
    const buf = Buffer.from(await res.arrayBuffer());
    leak[name] = { url: path, status: res.status, bytes: buf.length, hasAbsWindowsPath: buf.toString("utf8").includes("D:/claude-code-qa"), hasPrivateNote: buf.toString("utf8").includes("FIXTURE-PRIVATE-HE") };
  }
  await new Promise((r) => s2.close(r));
  check("FIXTURE-LEAK-VECTORS-REPRODUCED", leak["archive-map-json"].status === 200 && leak["archive-map-json"].hasAbsWindowsPath && leak["community-notes"].hasPrivateNote, leak);

  const pass = checks.every((c) => c.pass);
  const report = {
    schema: "repair-directory-handoff-fixture-conformance/1",
    at: new Date().toISOString(),
    fixtureZip: FIXTURE_ZIP,
    status: pass ? "PASS" : "FAIL",
    capturedStacks: { R1: r1Stack.split("\n").slice(0, 2), R2: r2Stack.split("\n").slice(0, 2) },
    resolutions: {
      R1: { verdict: r1.verdict, location: `${r1.primary?.logicalPath}:${r1.primary?.line}`, readBytes: meterR1.totalBytes },
      R2: { verdict: r2.verdict, location: `${r2.primary?.logicalPath}:${r2.primary?.line}`, readBytes: meterR2.totalBytes },
      swap: { verdict: swapped.verdict, exitCode: swapped.exitCode },
    },
    sameNameCandidates: sameName,
    historicalLeakVectors: leak,
    checks,
    pass,
  };
  writeFileSync(join(REPORT_DIR, "fixture-conformance.json"), JSON.stringify(report, null, 2));
  console.log(`[fixture] 对拍结论：${pass ? "PASS" : "FAIL"}；报告 reports/handoff/fixture-conformance.json`);
  if (!pass) process.exit(1);
}

main().catch((error) => {
  console.error("[fixture] 致命错误：", error);
  writeFileSync(join(REPORT_DIR, "fixture-conformance.json"), JSON.stringify({ status: "ERROR", error: String(error.stack ?? error), at: new Date().toISOString() }, null, 2));
  process.exit(1);
});
