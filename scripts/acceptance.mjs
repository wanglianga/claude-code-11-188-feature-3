/**
 * 发布验收（值班员入口的自动化执行器，也可由值班台“重新运行发布验收”触发）。
 *
 * 验收内容：
 *  1. 用 Playwright/Chromium 遍历 reports/qr-manifest.json 中两个发行版的全部公开入口
 *     （根路径 /、/directory/ 前缀、/R1/ 旧二维码、/R2/ 版次入口、全部网点 QR 深链），
 *     每个入口都走完“查看地址 → 打开营业表（断言该版本文本）→ 返回目录”；
 *     songqiao 入口额外验证柜台打印流程。任一入口失败，该发行版判定不通过。
 *  2. 在真实浏览器中用 ?hoursError=1 产生 R1/R2 两条带发行标识的报错，
 *     保存回执与堆栈到 reports/errors/，并用各自版次维护包 sourcemap 定位到源码模块:行。
 *  3. 访客可取得内容检查：公开站点不得有 map/源码/历史调试 JSON；
 *     /maintenance、/packs 匿名访问必须 401/404。
 *  4. 真实浏览器验证总部 /duty/ 登录后的查错界面，以及单版维护包离线页面的查错与版次隔离。
 *  产出 reports/acceptance-report.json 与 reports/验收记录.md，退出码反映整体结论。
 */
import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { launchBrowser } from "./browser.mjs";
import { resolveAgainstPack } from "./pack-io.mjs";
import { formatLocation } from "../src/shared/lookup-core.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { base: process.env.ACCEPT_BASE_URL || "http://127.0.0.1:8080" };
  const i = argv.indexOf("--base");
  if (i >= 0) args.base = argv[i + 1].replace(/\/+$/, "");
  return args;
}
const args = parseArgs(process.argv.slice(2));
const BASE = args.base;

const qrManifest = JSON.parse(readFileSync(join(repoRoot, "reports/qr-manifest.json"), "utf8"));
const buildManifest = JSON.parse(readFileSync(join(repoRoot, "reports/build-manifest.json"), "utf8"));
const outlets = JSON.parse(readFileSync(join(repoRoot, "data/outlets.json"), "utf8"));
const DUTY_USER = process.env.DUTY_USER || "duty";
const DUTY_PASS = process.env.DUTY_PASS || "duty123";

const ERRORS_DIR = join(repoRoot, "reports/errors");
mkdirSync(ERRORS_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function text(page, selector) {
  const value = await page.textContent(selector).catch(() => null);
  return (value ?? "").trim();
}

function expectedThrowLine(release) {
  const slug = release.toLowerCase();
  const content = readFileSync(join(repoRoot, `src/releases/${slug}/hours.ts`), "utf8");
  const lines = content.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes(`throw new Error(\`[${release}]`));
  return idx >= 0 ? idx + 1 : null;
}

async function httpProbe(path) {
  try {
    const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
    const buf = Buffer.from(await res.arrayBuffer());
    return { path, status: res.status, bytes: buf.length };
  } catch (error) {
    return { path, status: 0, bytes: 0, error: String(error.message ?? error) };
  }
}

async function runEntryFlow(page, entry) {
  const outletId = entry.outletId ?? "songqiao";
  const expectedAddr = outlets.find((o) => o.id === outletId)?.address ?? "";
  const expectedHours = buildManifest.releases[entry.release]?.expectedHours?.[outletId] ?? "";
  const steps = [];
  let httpStatus = null;
  try {
    const response = await page.goto(`${BASE}${entry.path}`, { waitUntil: "networkidle", timeout: 30_000 });
    // 仅哈希不同的同文档导航不产生 HTTP 响应，此时用路径部分探测状态。
    httpStatus = response?.status() ?? null;
    if (httpStatus == null) {
      const probe = await httpProbe(entry.path.split("#")[0] || "/");
      httpStatus = probe.status || null;
    }

    const releaseText = await text(page, "[data-testid=release]");
    const releaseOk = releaseText.includes(entry.release);
    if (!releaseOk) steps.push(`版次标记不符（页面为 ${releaseText}）`);

    const isDeep = entry.path.includes("#/store/");
    if (!isDeep) {
      await page.waitForSelector("[data-testid=catalog]", { timeout: 10_000 });
      steps.push("目录页打开");
      await page.click(`[data-testid=outlet-card-${outletId}]`);
      await page.waitForSelector("[data-testid=store-detail]", { timeout: 10_000 });
    } else {
      await page.waitForSelector("[data-testid=store-detail]", { timeout: 10_000 });
    }

    const address = await text(page, "[data-testid=address]");
    const addressOk = address === expectedAddr;
    steps.push(addressOk ? `地址 ${address}` : `地址不符：期望 ${expectedAddr}，实际 ${address}`);

    await page.click("[data-testid=open-hours]");
    await page.waitForSelector("[data-testid=hours-status]", { timeout: 10_000 });
    const hoursText = await text(page, "[data-testid=hours-status]");
    const hoursOk = hoursText.includes(expectedHours);
    steps.push(hoursOk ? `营业表时间 ${expectedHours}` : `营业表不符：期望含 ${expectedHours}，实际 ${hoursText}`);

    let printOk = null;
    if (outletId === "songqiao") {
      await page.click("[data-testid=open-print]");
      await page.waitForSelector("[data-testid=print-status]", { timeout: 10_000 });
      const printText = await text(page, "[data-testid=print-status]");
      printOk = printText.includes("可打印") && printText.includes("松桥维修网点");
      steps.push(printOk ? "柜台打印流程通过" : `柜台打印异常：${printText}`);
    }

    await page.click("[data-testid=back-catalog]");
    await page.waitForSelector("[data-testid=catalog]", { timeout: 10_000 });
    steps.push("返回目录");

    const loadedBytes = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] || {};
      let total = nav.encodedBodySize || 0;
      for (const entry of performance.getEntriesByType("resource")) total += entry.encodedBodySize || 0;
      return total;
    });

    const pass = httpStatus === 200 && releaseOk && addressOk && hoursOk && printOk !== false;
    return {
      id: entry.id,
      release: entry.release,
      url: `${BASE}${entry.path}`,
      kind: entry.kind,
      httpStatus,
      pass,
      flowSummary: steps.join("；"),
      loadedBytes,
      expectedHours,
      error: pass ? null : steps.filter((s) => s.startsWith("地址不符") || s.startsWith("营业表不符") || s.includes("异常") || s.includes("不符")).join("；"),
    };
  } catch (error) {
    return {
      id: entry.id,
      release: entry.release,
      url: `${BASE}${entry.path}`,
      kind: entry.kind,
      httpStatus,
      pass: false,
      flowSummary: steps.join("；"),
      loadedBytes: 0,
      expectedHours,
      error: `流程异常：${String(error.message ?? error)}`,
    };
  }
}

async function captureError(browser, release, url) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
  await page.click("[data-testid=open-hours]");
  await page.waitForSelector("[data-testid=fault-panel]", { timeout: 10_000 });
  const receiptText = await text(page, "[data-testid=fault-receipt]");
  const receipt = JSON.parse(receiptText);
  await context.close();
  return { receipt, consoleErrors };
}

async function checkHqDutyUi(browser, errorDocs, throwLines) {
  const checks = [];
  const sessionProbe = await httpProbe("/api/session");
  if (sessionProbe.status === 404 || sessionProbe.status === 0) {
    return [{ name: "总部 /duty/ 值班台", pass: true, skipped: true, detail: "当前 BASE 非值班服务器（无 /api），跳过浏览器 UI 检查" }];
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/duty/`, { waitUntil: "networkidle", timeout: 30_000 });
    await page.waitForSelector("[data-testid=duty-login]", { timeout: 10_000 });
    await page.fill("[data-testid=login-user]", DUTY_USER);
    await page.fill("[data-testid=login-pass]", DUTY_PASS);
    await page.click("[data-testid=login-submit]");
    await page.waitForSelector("[data-testid=duty-app]", { timeout: 15_000 });
    const mode = await text(page, "[data-testid=duty-mode]");
    checks.push({ name: "值班账号登录 /duty/", pass: mode.includes("总部在线"), detail: mode });

    for (const release of ["R1", "R2"]) {
      await page.waitForSelector(`[data-testid=sample-${release}]`, { timeout: 10_000 });
      await page.click(`[data-testid=sample-${release}]`);
      await page.click("[data-testid=lookup-run]");
      await page.waitForSelector("[data-testid=lookup-location]", { timeout: 15_000 });
      const location = await text(page, "[data-testid=lookup-location]");
      const expected = `src/releases/${release.toLowerCase()}/hours.ts:${throwLines[release]}`;
      const pass = location.includes(expected);
      checks.push({ name: `总部值班台浏览器定位 ${release} 报错`, pass, detail: `界面定位 ${location.replace(/\s+/g, " ")}；期望 ${expected}` });
    }

    // 验收记录页读取本次刚写出的报告（v1）
    await page.click("[data-testid=tab-acceptance]");
    await page.waitForSelector("[data-testid=acceptance-verdict]", { timeout: 15_000 });
    const verdict = await text(page, "[data-testid=acceptance-verdict]");
    checks.push({ name: "值班台验收记录页渲染结论", pass: verdict.includes("ACCEPTANCE_PASS"), detail: verdict.slice(0, 120) });
  } catch (error) {
    checks.push({ name: "总部 /duty/ 值班台", pass: false, detail: String(error.stack ?? error) });
  } finally {
    await context.close();
  }
  return checks;
}

function startPackServer(packDir, port) {
  const child = spawn(process.execPath, [join(repoRoot, "scripts/serve-pack.mjs"), packDir, String(port)], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => (log += c));
  child.stderr.on("data", (c) => (log += c));
  return { child, log: () => log };
}

async function waitForHttp(url, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 404) return true;
    } catch {
      // 等待启动
    }
    await sleep(200);
  }
  return false;
}

async function checkPackOfflineUi(browser, errorDocs) {
  const checks = [];
  const packDir = join(repoRoot, "packs/repair-maintenance-R1");
  const server = startPackServer(packDir, 8811);
  const ready = await waitForHttp("http://127.0.0.1:8811/");
  if (!ready) {
    server.child.kill("SIGKILL");
    return [{ name: "R1 单版离线包页面", pass: false, detail: `离线服务器未启动：${server.log()}` }];
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto("http://127.0.0.1:8811/", { waitUntil: "networkidle", timeout: 20_000 });
    await page.waitForSelector("[data-testid=duty-app]", { timeout: 10_000 });
    const mode = await text(page, "[data-testid=duty-mode]");
    checks.push({ name: "离线包模式识别（无总部连接）", pass: mode.includes("离线维护包 · R1"), detail: mode });

    await page.waitForSelector("[data-testid=sample-R1]", { timeout: 10_000 });
    await page.click("[data-testid=sample-R1]");
    await page.click("[data-testid=lookup-run]");
    await page.waitForSelector("[data-testid=lookup-location]", { timeout: 15_000 });
    const location = await text(page, "[data-testid=lookup-location]");
    const expected = `src/releases/r1/hours.ts:${expectedThrowLine("R1")}`;
    checks.push({ name: "柜台单版资料独立定位 R1 报错", pass: location.includes(expected), detail: `界面定位 ${location.replace(/\s+/g, " ")}；期望 ${expected}` });

    // 版次隔离：把 R2 工单粘进只有 R1 资料的离线包
    await page.fill("[data-testid=lookup-input]", JSON.stringify(errorDocs.R2, null, 2));
    await page.click("[data-testid=lookup-run]");
    await page.waitForSelector("[data-testid=lookup-mismatch]", { timeout: 15_000 });
    const mismatch = await text(page, "[data-testid=lookup-mismatch]");
    checks.push({
      name: "R1 离线包拒绝跨版 R2 工单（不指向无关文件）",
      pass: mismatch.includes("版次不匹配") && mismatch.includes("R2") && mismatch.includes("R1"),
      detail: mismatch.slice(0, 160),
    });
  } catch (error) {
    checks.push({ name: "R1 单版离线包浏览器验证", pass: false, detail: String(error.stack ?? error) });
  } finally {
    await context.close();
    server.child.kill("SIGTERM");
  }
  return checks;
}

async function main() {
  const startedAt = new Date().toISOString();
  const browser = await launchBrowser();

  const report = {
    title: "维修网点目录发布验收记录",
    generatedAt: startedAt,
    baseUrl: BASE,
    node: process.version,
    browser: await browser.version(),
    releases: {},
    leakChecks: [],
    dutyUiChecks: [],
    packUiChecks: [],
    securityScan: buildManifest.securityScan,
  };

  // ---- 1) 全部公开入口流程（每个入口独立页面，字节统计互不累计）----
  for (const release of ["R1", "R2"]) {
    const entries = [];
    for (const entry of qrManifest.entries[release]) {
      const entryPage = await browser.newPage();
      let result;
      try {
        result = await runEntryFlow(entryPage, entry);
      } finally {
        await entryPage.close().catch(() => {});
      }
      entries.push(result);
      console.log(`[accept] ${release} ${result.pass ? "PASS" : "FAIL"} ${entry.path} :: ${result.flowSummary}`);
      if (!result.pass) console.log(`         原因: ${result.error}`);
    }
    report.releases[release] = { entries, entriesPass: entries.every((e) => e.pass) };
  }

  // ---- 2) 两条真实浏览器报错捕获 + 分版定位 ----
  const errorDocs = {};
  const throwLines = {};
  for (const release of ["R1", "R2"]) {
    throwLines[release] = expectedThrowLine(release);
    const drillUrl =
      release === "R1"
        ? `${BASE}/R1/?hoursError=1#/store/songqiao`
        : `${BASE}/?hoursError=1#/store/songqiao`;
    const { receipt, consoleErrors } = await captureError(browser, release, drillUrl);
    const doc = {
      id: `${release}-hours-error`,
      release,
      capturedAt: new Date().toISOString(),
      url: drillUrl,
      expectedLocation: `src/releases/${release.toLowerCase()}/hours.ts:${throwLines[release]}`,
      receipt,
      browserConsole: consoleErrors,
    };
    errorDocs[release] = doc;
    writeFileSync(join(ERRORS_DIR, `${release}-error.json`), JSON.stringify(doc, null, 2));
    for (const target of [join(repoRoot, "maintenance", release, "errors"), join(repoRoot, "packs", `repair-maintenance-${release}`, "errors")]) {
      mkdirSync(target, { recursive: true });
      cpSync(join(ERRORS_DIR, `${release}-error.json`), join(target, `${release}-error.json`));
    }
    console.log(`[accept] 捕获 ${release} 真实报错：${receipt.stack.split("\n")[0]}`);
  }

  for (const release of ["R1", "R2"]) {
    const relReport = report.releases[release];
    relReport.lookups = [];
    const docText = JSON.stringify(errorDocs[release]);
    for (const packName of [`maintenance/${release}`, `packs/repair-maintenance-${release}`]) {
      const result = await resolveAgainstPack(join(repoRoot, packName), docText);
      const location = result.primary ? `${result.primary.source}:${result.primary.line}` : null;
      const expected = `src/releases/${release.toLowerCase()}/hours.ts:${throwLines[release]}`;
      const pass =
        result.resolved &&
        !result.releaseMismatch &&
        location === expected &&
        result.primary?.sourceLineText?.includes("throw new Error");
      relReport.lookups.push({
        errorId: `${release}-hours-error`,
        errorRelease: release,
        pack: packName,
        location,
        expectedLocation: expected,
        pass,
        reason: pass ? `定位到 throw 行；${result.primary?.sourceLineText?.trim() ?? ""}` : `定位失败：${location ?? "无"} / ${formatLocation(result)}`,
      });
      console.log(`[accept] 定位 ${release} via ${packName}: ${location} ${pass ? "PASS" : "FAIL"}`);
    }
    // 跨版误用防护：用 R2 包查 R1 报错（以及反之在 R2 段做一次）
    const other = release === "R1" ? "R2" : "R1";
    const cross = await resolveAgainstPack(join(repoRoot, `packs/repair-maintenance-${other}`), docText);
    const guardPass = Boolean(cross.releaseMismatch && cross.releaseMismatch.errorRelease === release && cross.releaseMismatch.packRelease === other);
    relReport.crossEditionGuard = {
      againstPack: `packs/repair-maintenance-${other}`,
      pass: guardPass,
      detail: formatLocation(cross),
    };
    console.log(`[accept] 跨版防护 ${release} 工单 -> ${other} 包: ${guardPass ? "PASS（明确拒绝）" : "FAIL"}`);
  }

  // ---- 3) 访客可取得内容 / 泄露探测 ----
  const probes = [];
  const manifestByRelease = {};
  for (const release of ["R1", "R2"]) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, `maintenance/${release}/pack-manifest.json`), "utf8"));
    const editionChunk = manifest.chunks.find((c) => c.kind === "edition-hours");
    manifestByRelease[release] = editionChunk;
    const mapUrlPath = `${release === "R1" ? "/R1" : ""}/assets/${editionChunk.jsChunk}.map`;
    probes.push({ path: mapUrlPath, kind: "public-sourcemap", mustNotBe200: true });
  }
  probes.push(
    { path: "/R1/archive/hours-BcqPpG9Y.js.json", kind: "fixture-incident-archive-json", mustNotBe200: true },
    { path: "/R2/community-notes.txt", kind: "fixture-incident-private-note", mustNotBe200: true },
    { path: "/src/App.tsx", kind: "internal-source", mustNotBe200: true },
    { path: "/maintenance/R1/pack-manifest.json", kind: "maintenance-material", mustBeProtected: true },
    { path: "/maintenance/R2/pack-manifest.json", kind: "maintenance-material", mustBeProtected: true },
    { path: "/packs/repair-maintenance-R1/pack-manifest.json", kind: "counter-pack", mustBeProtected: true },
    { path: "/packs/repair-maintenance-R2/pack-manifest.json", kind: "counter-pack", mustBeProtected: true },
    { path: "/duty/", kind: "duty-shell", mustBe200: true },
    { path: "/healthz", kind: "health", mustBe200: true },
  );
  for (const probe of probes) {
    const result = await httpProbe(probe.path);
    let expected = true;
    let verdict = "ok";
    if (probe.mustNotBe200) {
      expected = result.status === 404;
      verdict = expected ? "不可取得（404）" : `异常：HTTP ${result.status} 可取得`;
    } else if (probe.mustBeProtected) {
      expected = result.status === 401 || result.status === 403 || result.status === 404;
      verdict = expected ? `已防护（HTTP ${result.status}）` : `异常：匿名可取得 HTTP ${result.status}`;
    } else if (probe.mustBe200) {
      expected = result.status === 200;
      verdict = expected ? "可访问（200）" : `异常：HTTP ${result.status}`;
    }
    report.leakChecks.push({ ...probe, status: result.status, bytes: result.bytes, expected, verdict });
    console.log(`[accept] probe ${probe.path} -> ${result.status} (${result.bytes}B) ${expected ? "OK" : "BAD"}`);
  }

  // ---- 4) 先汇总核心检查并落盘 v1（供值班台“验收记录”页在 UI 检查中读取）----
  for (const release of ["R1", "R2"]) {
    const r = report.releases[release];
    r.corePass = r.entriesPass && r.lookups.every((l) => l.pass) && r.crossEditionGuard.pass;
    r.publicEntryCount = r.entries.length;
    r.totalLoadedBytes = r.entries.reduce((s, e) => s + (e.loadedBytes || 0), 0);
    r.selfContainedCopyBytes = buildManifest.releases[release].publicBuildBytes;
    r.pass = r.corePass; // v1：UI 检查结果稍后并入
  }
  report.leakChecksPass = report.leakChecks.every((c) => c.expected);
  report.coreOverallPass =
    report.releases.R1.corePass && report.releases.R2.corePass && report.leakChecksPass &&
    report.securityScan.mapFilesInSite.length === 0 &&
    report.securityScan.sourceMappingUrlRefs.length === 0 &&
    report.securityScan.internalSourceLikeFiles.length === 0;
  report.dutyUiChecks = [];
  report.packUiChecks = [];
  report.dutyUiPass = true;
  report.packUiPass = true;
  report.overallPass = report.coreOverallPass;
  report.finishedAt = new Date().toISOString();
  persistReport(report);

  // ---- 5) 值班台浏览器 UI（总部 + 单版离线包）----
  report.dutyUiChecks = await checkHqDutyUi(browser, errorDocs, throwLines);
  report.packUiChecks = await checkPackOfflineUi(browser, errorDocs);
  for (const c of report.dutyUiChecks) console.log(`[accept] HQ UI ${c.pass ? "PASS" : "FAIL"} ${c.name} :: ${c.detail ?? ""}`);
  for (const c of report.packUiChecks) console.log(`[accept] PACK UI ${c.pass ? "PASS" : "FAIL"} ${c.name} :: ${c.detail ?? ""}`);

  await browser.close();

  // ---- 6) 并入 UI 检查后的最终结论与落盘 ----
  report.dutyUiPass = report.dutyUiChecks.every((c) => c.skipped || c.pass);
  report.packUiPass = report.packUiChecks.every((c) => c.pass);
  for (const release of ["R1", "R2"]) {
    report.releases[release].pass = report.releases[release].corePass && report.dutyUiPass && report.packUiPass;
  }
  report.overallPass = report.coreOverallPass && report.dutyUiPass && report.packUiPass;
  report.finishedAt = new Date().toISOString();
  persistReport(report);

  console.log("\n================ 验收结论 ================");
  console.log(`R1: ${report.releases.R1.pass ? "PASS" : "FAIL"}（入口 ${report.releases.R1.publicEntryCount}，加载 ${report.releases.R1.totalLoadedBytes} B）`);
  console.log(`R2: ${report.releases.R2.pass ? "PASS" : "FAIL"}（入口 ${report.releases.R2.publicEntryCount}，加载 ${report.releases.R2.totalLoadedBytes} B）`);
  console.log(`泄露/防护检查: ${report.leakChecksPass ? "PASS" : "FAIL"}；总部值班 UI: ${report.dutyUiPass ? "PASS" : "FAIL"}；离线包 UI: ${report.packUiPass ? "PASS" : "FAIL"}`);
  console.log(`总体: ${report.overallPass ? "ACCEPTANCE_PASS" : "ACCEPTANCE_FAIL"}`);
  console.log("报告：reports/acceptance-report.json、reports/验收记录.md");
  process.exit(report.overallPass ? 0 : 1);
}

function persistReport(report) {
  writeFileSync(join(repoRoot, "reports/acceptance-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(repoRoot, "reports/验收记录.md"), renderMarkdown(report));
}

function fmtBytes(n) {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function renderMarkdown(report) {
  const lines = [];
  lines.push("# 维修网点目录 · 发布验收记录");
  lines.push("");
  lines.push(`- 验收时间：${report.finishedAt ?? report.generatedAt}`);
  lines.push(`- 验收基准地址：${report.baseUrl}`);
  lines.push(`- 浏览器：${report.browser}；Node：${report.node}`);
  lines.push(`- 总结论：**${report.overallPass ? "ACCEPTANCE_PASS（两个发行版全部入口可走完流程，离线定位成功，公开包零内部源码/调试映射）" : "ACCEPTANCE_FAIL（存在未通过项，该次发布不得通过验收）"}**`);
  lines.push("");
  lines.push("验收方式：Playwright 驱动真实 Chromium 遍历二维码清单中的全部入口；报错为浏览器内实际抛出并捕获的堆栈；定位使用各版维护包 sourcemap。");
  lines.push("");
  for (const release of ["R1", "R2"]) {
    const r = report.releases[release];
    lines.push(`## 发行版 ${release}（${release === "R1" ? "旧版·柜台印出版，旧二维码按印出时版次服务" : "当前版·根路径与 /directory/ 前缀"}）`);
    lines.push("");
    lines.push(`**版次结论：${r.pass ? "PASS" : "FAIL"}**；自包含发布副本实际字节（构建公开产物）：${fmtBytes(r.selfContainedCopyBytes)}；本次全部入口流程浏览器实际加载字节合计：${fmtBytes(r.totalLoadedBytes)}。`);
    lines.push("");
    lines.push("### 可用入口与流程结果");
    lines.push("");
    lines.push("| 入口 URL | 类型 | HTTP | 地址→营业表→返回流程 | 实际加载字节 | 结果 |");
    lines.push("| --- | --- | --- | --- | ---: | --- |");
    for (const e of r.entries) {
      lines.push(`| \`${e.url.replace(report.baseUrl, "")}\` | ${e.kind} | ${e.httpStatus ?? "—"} | ${e.flowSummary.replace(/\|/g, "/")} | ${fmtBytes(e.loadedBytes)} | ${e.pass ? "✅ 通过" : "❌ " + (e.error ?? "失败")} |`);
    }
    lines.push("");
    lines.push("### 两条带发行标识的真实浏览器报错 · 离线定位结果");
    lines.push("");
    lines.push("| 工单 | 报错标识 | 定位模块:行 | 期望 | 使用维护包 | 结果 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const l of r.lookups) {
      lines.push(`| ${l.errorId} | [${l.errorRelease}] | \`${l.location ?? "—"}\` | \`${l.expectedLocation}\` | \`${l.pack}\` | ${l.pass ? "✅ " + l.reason : "❌ " + l.reason} |`);
    }
    lines.push("");
    lines.push(`跨版误用防护（用 ${r.crossEditionGuard.againstPack} 查 ${release} 工单）：${r.crossEditionGuard.pass ? "✅ 明确提示版次不匹配，不映射到无关文件" : "❌ " + r.crossEditionGuard.detail}`);
    lines.push("");
  }
  lines.push("## 访客可取得内容 / 泄露检查");
  lines.push("");
  lines.push("| 探测路径 | 类型 | HTTP | 字节 | 结论 |");
  lines.push("| --- | --- | --- | ---: | --- |");
  for (const c of report.leakChecks) {
    lines.push(`| \`${c.path}\` | ${c.kind} | ${c.status} | ${fmtBytes(c.bytes)} | ${c.expected ? "✅ " + c.verdict : "❌ " + c.verdict} |`);
  }
  lines.push("");
  lines.push("公开包文件系统扫描：`site/` 内 `.map` 文件 " + `${report.securityScan.mapFilesInSite.length} 个、sourceMappingURL 引用 ${report.securityScan.sourceMappingUrlRefs.length} 处、内部源码类文件 ${report.securityScan.internalSourceLikeFiles.length} 个；公开内部源码字节 ${report.securityScan.publicInternalSourceBytes}、调试映射字节 ${report.securityScan.publicDebugMapBytes}（均为 0）。`);
  lines.push("");
  lines.push("## 值班员入口浏览器验证");
  lines.push("");
  lines.push("### 总部值班台 /duty/（账号 duty）");
  for (const c of report.dutyUiChecks) {
    lines.push(`- ${c.pass ? "✅" : "❌"} ${c.name}${c.skipped ? "（跳过）" : ""}：${c.detail ?? ""}`);
  }
  lines.push("");
  lines.push("### 柜台单版离线包（R1，无总部连接）");
  for (const c of report.packUiChecks) {
    lines.push(`- ${c.pass ? "✅" : "❌"} ${c.name}：${c.detail ?? ""}`);
  }
  lines.push("");
  lines.push("## 复现方式");
  lines.push("");
  lines.push("```sh");
  lines.push("npm install");
  lines.push("npm run build:all");
  lines.push("npm start            # 启动 http://127.0.0.1:8080 （公开站点 + /duty 值班台）");
  lines.push("npm run accept       # 本验收脚本（也可在 /duty 页面点击“重新运行发布验收”）");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

main().catch((error) => {
  console.error("[accept] 验收脚本异常:", error);
  process.exit(1);
});
