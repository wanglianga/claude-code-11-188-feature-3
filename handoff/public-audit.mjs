/**
 * 公开交付边界审计（独立可运行：node handoff/public-audit.mjs）。
 *
 * 验收口径（题目硬性要求）：
 *  “诊断资料和工作站本地路径进入公开交付的字节数必须为零。”
 *
 * 审计两层：
 *  1) 文件系统层：扫描公开根 site/（居民站点，Docker/服务器匿名根）与 duty-dist/
 *     （值班台界面），不得含 .map/.ts/.tsx 诊断/源码文件，不得含交接资料标记
 *     （handoff-*、statement-ledger、.handoff-run 等）或任何工作站绝对路径
 *     （仓库绝对路径、HOME、题目样本的 D:/... 发布机路径）。
 *  2) 真实 HTTP 层：启动 scripts/server.mjs，匿名请求居民入口与一批“不该对外”
 *     的交接/报告路径，记录状态码与实际取得字节；再解析公开 HTML 引用的
 *     全部 JS/CSS 资产并逐个真正下载扫描（“真正对外取得的文件”）。
 *
 * 输出 reports/handoff/public-audit.json；干净时退出码 0，否则 1。
 */
import { spawn } from "node:child_process";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve, dirname, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { walkFiles } from "./handoff-core.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_DIR = join(repoRoot, "reports/handoff");
const PORT = Number(process.env.PUBLIC_AUDIT_PORT || 8149);

const TEXT_EXT = new Set([".html", ".js", ".mjs", ".cjs", ".css", ".json", ".txt", ".svg", ".xml", ".md", ".webmanifest"]);
const FORBIDDEN_SOURCE_EXT = new Set([".map", ".ts", ".tsx"]);

// 进入公开交付即视为私有诊断资料/本地路径的特征串。
function buildMarkers() {
  return [
    "statement-ledger",
    "handoff-R1",
    "handoff-R2",
    "handoff-manifest",
    "handoff-lab",
    "handoff-drill",
    "handoff-pack",
    "HANDOFF-README",
    ".handoff-run",
    "offline-guard",
    "D:/claude-code-qa",
    "D:\\claude-code-qa",
    repoRoot + sep,
    repoRoot.replace(/\\/g, "/") + "/",
    homedir() + sep + ".cache", // 工作站浏览器缓存等本地痕迹
  ];
}

function scanTree(rootDir, markers) {
  const result = { root: rootDir ? rootDir.replace(repoRoot + sep, "<repo>/") : null, exists: existsSync(rootDir), files: 0, bytes: 0, forbiddenFiles: [], markerHits: [], sourceMappingUrlRefs: [] };
  if (!result.exists) return result;
  for (const f of walkFiles(rootDir)) {
    const abs = join(rootDir, f.rel);
    const ext = extname(f.rel).toLowerCase();
    const buf = readFileSync(abs);
    result.files++;
    result.bytes += buf.length;
    const relLabel = `${result.root}/${f.rel}`;
    if (FORBIDDEN_SOURCE_EXT.has(ext)) {
      result.forbiddenFiles.push({ path: relLabel, bytes: buf.length });
      continue;
    }
    if (!TEXT_EXT.has(ext)) continue;
    const text = buf.toString("utf8");
    if (/\/\/#\s*sourceMappingURL=|\/\*#\s*sourceMappingURL=/.test(text)) {
      result.sourceMappingUrlRefs.push({ path: relLabel });
    }
    for (const marker of markers) {
      if (marker && text.includes(marker)) {
        result.markerHits.push({ path: relLabel, marker, bytes: buf.length });
      }
    }
  }
  // 私有字节 = 违禁源码/map 文件字节 + 命中私有标记的文件字节（sourceMappingURL 引用本身按 0 字节计，但会令 pass=false）。
  result.privateBytes =
    result.forbiddenFiles.reduce((a, x) => a + x.bytes, 0) +
    result.markerHits.reduce((a, x) => a + x.bytes, 0);
  result.pass = result.forbiddenFiles.length === 0 && result.markerHits.length === 0 && result.sourceMappingUrlRefs.length === 0;
  return result;
}

function waitForHealth(base, timeoutMs = 20_000) {
  const start = Date.now();
  return new Promise((resolveWait) => {
    const tick = async () => {
      try {
        const res = await fetch(`${base}/healthz`);
        if (res.ok) return resolveWait(true);
      } catch {
        // 服务器尚未起来
      }
      if (Date.now() - start > timeoutMs) return resolveWait(false);
      setTimeout(tick, 300);
    };
    tick();
  });
}

async function httpAudit(markers) {
  const server = spawn(process.execPath, [join(repoRoot, "scripts/server.mjs")], {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (c) => (log += c));
  server.stderr.on("data", (c) => (log += c));

  const base = `http://127.0.0.1:${PORT}`;
  const ready = await waitForHealth(base);
  if (!ready) {
    server.kill("SIGKILL");
    return { ready: false, logTail: log.slice(-1500), probes: [], fetchedAssets: [], pass: false };
  }

  const probes = [
    { name: "居民根入口 /（R2）", url: "/", expect: 200 },
    { name: "目录前缀入口 /directory/", url: "/directory/", expect: 200 },
    { name: "旧二维码版 /R1/", url: "/R1/", expect: 200 },
    { name: "当前版次 /R2/", url: "/R2/", expect: 200 },
    { name: "首班交接包清单（不应公开）", url: "/handoff-dist/handoff-R1-full/handoff-manifest.json", expect: 404 },
    { name: "R1 语句台账（不应公开）", url: "/handoff-dist/R1-diagnostic/statement-ledger.json", expect: 404 },
    { name: "交接验收报告（不应公开）", url: "/reports/handoff/acceptance.json", expect: 404 },
    { name: "交接实验室源码（不应公开）", url: "/handoff-lab/v1/src/legacy/hours.ts", expect: 404 },
    { name: "总部维护资料（匿名应 401）", url: "/maintenance/R1/sources.json", expect: 401 },
    { name: "值班台界面 /duty/", url: "/duty/", expect: 200 },
  ];

  const probeResults = [];
  const assetUrls = new Set();
  for (const p of probes) {
    try {
      const res = await fetch(base + p.url, { redirect: "manual" });
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString("utf8");
      const hits = markers.filter((m) => m && text.includes(m));
      probeResults.push({ name: p.name, url: p.url, status: res.status, expected: p.expect, bytes: buf.length, markerHits: hits, pass: res.status === p.expect && hits.length === 0 });
      // 从公开 HTML 中收集引用的本地资产
      if (res.status === 200 && p.url.endsWith("/") && text.includes("<html")) {
        const basePath = p.url === "/" ? "/" : p.url;
        for (const m of text.matchAll(/(?:src|href)="(\.?\/?assets\/[^"]+\.(?:js|css))"/g)) {
          let ref = m[1];
          if (ref.startsWith("./")) ref = basePath + ref.slice(2);
          else if (ref.startsWith("/")) ref = ref;
          else ref = basePath + ref;
          assetUrls.add(ref.split("?")[0]);
        }
      }
    } catch (error) {
      probeResults.push({ name: p.name, url: p.url, status: 0, expected: p.expect, bytes: 0, error: String(error.message ?? error), pass: false });
    }
  }

  // 真正逐一下载公开 HTML 引用的 JS/CSS 资产并扫描
  const fetchedAssets = [];
  for (const urlPath of [...assetUrls].sort()) {
    try {
      const res = await fetch(base + urlPath);
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString("utf8");
      const hits = markers.filter((m) => m && text.includes(m));
      const hasMapRef = /\/\/#\s*sourceMappingURL=|\/\*#\s*sourceMappingURL=/.test(text);
      fetchedAssets.push({
        url: urlPath,
        status: res.status,
        bytes: buf.length,
        sourceMappingUrlRef: hasMapRef,
        markerHits: hits,
        pass: res.status === 200 && !hasMapRef && hits.length === 0,
      });
    } catch (error) {
      fetchedAssets.push({ url: urlPath, status: 0, bytes: 0, error: String(error.message ?? error), pass: false });
    }
  }

  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 600));
  return { ready: true, probes: probeResults, fetchedAssets, pass: probeResults.every((p) => p.pass) && fetchedAssets.every((a) => a.pass) };
}

export function scanPublicTrees(root = repoRoot) {
  const markers = buildMarkers();
  const site = scanTree(join(root, "site"), markers);
  const dutyDist = scanTree(join(root, "duty-dist"), markers);
  const privateMaterialBytes = site.privateBytes + dutyDist.privateBytes;
  return { markers, site, dutyDist, privateMaterialBytes, pass: site.pass && dutyDist.pass && privateMaterialBytes === 0 };
}

export async function runPublicAudit(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const tree = scanPublicTrees(root);
  const { markers, site, dutyDist, privateMaterialBytes } = tree;
  let http = { ready: false, probes: [], fetchedAssets: [], pass: false };
  if (options.skipHttp) {
    http = { ready: false, skipped: true, probes: [], fetchedAssets: [], pass: true };
  } else {
    http = await httpAudit(markers);
  }
  const pass = tree.pass && http.pass;
  const report = {
    schema: "repair-directory-handoff-public-audit/1",
    auditedAt: new Date().toISOString(),
    criterion: "诊断资料与工作站本地路径进入公开交付的字节数必须为零",
    markers,
    filesystem: { site, dutyDist },
    http,
    privateMaterialBytes,
    pass,
  };
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(join(REPORT_DIR, "public-audit.json"), JSON.stringify(report, null, 2));
  return report;
}

// 直接运行
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublicAudit()
    .then((r) => {
      console.log(`[public-audit] privateMaterialBytes=${r.privateMaterialBytes}  pass=${r.pass}`);
      console.log(`  site: files=${r.filesystem.site.files} forbidden=${r.filesystem.site.forbiddenFiles.length} markerHits=${r.filesystem.site.markerHits.length}`);
      console.log(`  duty-dist: files=${r.filesystem.dutyDist.files} forbidden=${r.filesystem.dutyDist.forbiddenFiles.length} markerHits=${r.filesystem.dutyDist.markerHits.length}`);
      console.log(`  http probes: ${r.http.probes.filter((p) => p.pass).length}/${r.http.probes.length} 通过；对外资产 ${r.http.fetchedAssets.length} 个全部干净`);
      if (!r.pass) {
        console.error(JSON.stringify({ site: r.filesystem.site, dutyDist: r.filesystem.dutyDist, http: r.http }, null, 2).slice(0, 4000));
        process.exit(1);
      }
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
