/**
 * 按版次组装值班维护资料：
 *   maintenance/R1/、maintenance/R2/ —— 总部留存的两版维护资料（映射+源码快照+清单）；
 *   packs/repair-maintenance-R1/、packs/repair-maintenance-R2/ —— 可单独领走的离线包，
 *     内含该版 maps/、sources、pack-manifest.json、值班台构建（index.html+assets）、
 *     离线静态服务器与中文说明。单包即可完成该版报错的离线定位，不依赖总部。
 * 公开站点 site/ 不含任何 map/source；维护资料只在本脚本产物中。
 */
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const rmLoud = (p) => rmSync(p, { recursive: true, force: true });

function copyDir(src, dest) {
  if (!existsSync(src)) throw new Error(`缺少目录 ${src}，请先运行构建`);
  mkdirSync(dest, { recursive: true });
  cpSync(src, dest, { recursive: true });
}

function shaManifest(rootDir, relPaths) {
  const out = {};
  for (const rel of relPaths) {
    const abs = join(rootDir, rel);
    if (existsSync(abs)) out[rel] = sha256(readFileSync(abs));
  }
  return out;
}

/** 在源码中找到诊断 throw 的行号（与验收断言对照）。 */
function findThrowLine(sourceRel) {
  const content = readFileSync(join(repoRoot, sourceRel), "utf8");
  const lines = content.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes("throw new Error(`["));
  return idx >= 0 ? idx + 1 : null;
}

function classifyMap(map, release) {
  const sources = (map.sources ?? []).map((s) => s.replace(/\\/g, "/"));
  const joined = sources.join("\n");
  if (joined.includes(`src/releases/${release.toLowerCase()}/hours.ts`)) {
    return { kind: "edition-hours", module: `src/releases/${release.toLowerCase()}/hours.ts`, role: `${release} 专属营业表（版次差异所在）` };
  }
  if (joined.includes("src/print/hours.ts")) {
    return { kind: "shared-print", module: "src/print/hours.ts", role: "两版共有的柜台打印模块" };
  }
  if (joined.includes("src/App.tsx")) {
    return { kind: "app-index", module: "src/App.tsx", role: "应用入口 + 两版共有查询模块（catalog/query.ts 已打包在内）" };
  }
  return { kind: "other", module: sources[0] ?? null, role: "其他 chunk" };
}

const PACK_README = (release) => `# ${release} 版维修网点维护资料（离线查错包）

本包只对应发行版 **${release}**，供偏远柜台在**无法连接总部**时独立处理该版浏览器报错。

## 包内内容

- \`pack-manifest.json\`：版次、chunk 与 sourcemap 的对应关系、期望源码行号。
- \`maps/\`：该版构建的隐藏 sourcemap（含 sourcesContent），仅用于查错，不属于公开交付内容。
- \`src/\`、\`data/\`：该版源码与营业表快照（与构建映射一致），\`sources.json\` 为 SHA-256 清单。
- \`index.html\` + \`assets/\`：值班台（离线查错界面，与总部 /duty/ 同一份构建）。
- \`errors/\`：该版两条真实浏览器报错中的本版工单（验收后由 verify 流程写入）。
- \`serve-pack.mjs\`：零依赖本地静态服务器。

## 使用步骤

1. 解压/进入本目录（无需联网、无需 npm install）。
2. 启动离线服务：

   \`\`\`sh
   node serve-pack.mjs . 88${release === "R1" ? "11" : "22"}
   \`\`\`

   （若本机没有 Node，也可用 \`python3 -m http.server 8811\` 后打开 http://127.0.0.1:8811/ 。）
3. 浏览器打开提示的地址，进入“离线查错”页。
4. 把值班员收到的报错回执 JSON 或浏览器控制台堆栈粘贴进文本框（也可点“填充本版真实工单”）。
5. 点击“定位源码”，得到形如 \`src/releases/${release.toLowerCase()}/hours.ts:<行号>\` 的模块与行号、源码片段与逐帧映射。

## 版次纪律

- 报错带 \`[${release}]\` 标识或回执 \`release="${release}"\` 时才允许使用本包。
- 若把其他版次（如 R2 的资料查 R1 报错）的工单粘进来，工具会明确提示版次不匹配，
  不会把堆栈映射到不相干文件；此时应领用对应版次的维护包。
- 总部更正本版一个网点后，柜台只需重新领用更正清单（reports 中的重领文件列表）所列内容。
`;

function buildEdition(release) {
  const buildDir = join(repoRoot, ".build", release);
  const maintDir = join(repoRoot, "maintenance", release);
  const packDir = join(repoRoot, "packs", `repair-maintenance-${release}`);
  rmLoud(maintDir);
  rmLoud(packDir);
  mkdirSync(join(maintDir, "maps"), { recursive: true });
  mkdirSync(join(packDir, "maps"), { recursive: true });

  // 1) maps
  const mapNames = readdirSync(join(buildDir, "assets")).filter((n) => n.endsWith(".map"));
  const chunks = [];
  for (const name of mapNames) {
    const mapPath = join(buildDir, "assets", name);
    const map = JSON.parse(readFileSync(mapPath, "utf8"));
    const mapBytes = readFileSync(mapPath).length;
    cpSync(mapPath, join(maintDir, "maps", name));
    const cls = classifyMap(map, release);
    chunks.push({
      ...cls,
      jsChunk: map.file ?? name.replace(/\.map$/, ""),
      mapFile: `maps/${name}`,
      mapBytes,
      sources: (map.sources ?? []).map((s) => s.replace(/\\/g, "/")),
    });
  }

  // 2) 源码与数据快照
  copyDir(join(repoRoot, "src"), join(maintDir, "src"));
  copyDir(join(repoRoot, "data"), join(maintDir, "data"));
  const sourceRels = [];
  const walkRels = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walkRels(abs, rel);
      else sourceRels.push(rel);
    }
  };
  walkRels(join(maintDir, "src"), "src");
  walkRels(join(maintDir, "data"), "data");
  writeFileSync(join(maintDir, "sources.json"), JSON.stringify(shaManifest(maintDir, sourceRels), null, 2));

  // 3) 期望定位行号
  const throwLine = findThrowLine(`src/releases/${release.toLowerCase()}/hours.ts`);
  const manifest = {
    pack: `repair-maintenance-${release}`,
    release,
    editionLabel: release === "R1" ? "旧版（柜台印出版次）" : "当前版",
    builtAt: new Date().toISOString(),
    repoRootHint: "构建机源码路径；映射按 src/ 相对路径归一化展示",
    publicEntry: release === "R1" ? "/R1/" : ["/", "/directory/", "/R2/"],
    sharedQueryModule: {
      source: "src/catalog/query.ts",
      bytes: readFileSync(join(repoRoot, "src/catalog/query.ts")).length,
      sha256: sha256(readFileSync(join(repoRoot, "src/catalog/query.ts"))),
      note: "两版共有查询模块（版次识别/哈希路由/二维码载荷/回执构造），已打包进 app-index chunk",
    },
    sharedOutletsData: {
      source: "data/outlets.json",
      bytes: readFileSync(join(repoRoot, "data/outlets.json")).length,
      sha256: sha256(readFileSync(join(repoRoot, "data/outlets.json"))),
    },
    editionHoursTable: {
      source: `src/releases/${release.toLowerCase()}/hours.ts`,
      data: "data/edition-hours.json",
      throwLine,
      errorId: `${release}-hours-error`,
      marker: `[${release}]`,
    },
    chunks,
  };
  writeFileSync(join(maintDir, "pack-manifest.json"), JSON.stringify(manifest, null, 2));

  // 4) 组装可领走的单版包
  cpSync(join(maintDir, "maps"), join(packDir, "maps"), { recursive: true });
  cpSync(join(maintDir, "src"), join(packDir, "src"), { recursive: true });
  cpSync(join(maintDir, "data"), join(packDir, "data"), { recursive: true });
  cpSync(join(maintDir, "sources.json"), join(packDir, "sources.json"));
  cpSync(join(maintDir, "pack-manifest.json"), join(packDir, "pack-manifest.json"));
  mkdirSync(join(packDir, "errors"), { recursive: true });

  // 值班台构建作为离线查错界面（duty.html 产物改名为 index.html）
  const dutyDist = join(repoRoot, "duty-dist");
  if (!existsSync(join(dutyDist, "index.html")) && existsSync(join(dutyDist, "duty.html"))) {
    cpSync(join(dutyDist, "duty.html"), join(dutyDist, "index.html"));
  }
  copyDir(dutyDist, packDir);
  // duty-dist 内若残留 duty.html 不影响；删除避免双入口混淆
  rmSync(join(packDir, "duty.html"), { force: true });

  cpSync(join(repoRoot, "scripts/serve-pack.mjs"), join(packDir, "serve-pack.mjs"));
  writeFileSync(join(packDir, "README-离线查错.md"), PACK_README(release));

  // 初始校验和（验收/收尾阶段会写入 errors 与报告后重新生成）
  const packFiles = [];
  const walkPack = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walkPack(abs, rel);
      else packFiles.push({ rel, abs });
    }
  };
  walkPack(packDir, "");
  const sums = packFiles
    .map(({ rel, abs }) => `${sha256(readFileSync(abs))}  ${rel}`)
    .sort()
    .join("\n");
  writeFileSync(join(packDir, "SHA256SUMS"), sums + "\n");

  const totalBytes = packFiles.reduce((s, f) => s + readFileSync(f.abs).length, 0);
  console.log(`[packs] ${release}: maintenance/${release} + packs/repair-maintenance-${release}（${packFiles.length} 文件 / ${totalBytes} 字节；throw 行 ${throwLine}）`);
  return { release, packDir, maintDir, fileCount: packFiles.length, totalBytes, throwLine };
}

const results = ["R1", "R2"].map(buildEdition);
writeFileSync(
  join(repoRoot, "reports", "pack-build.json"),
  JSON.stringify({ builtAt: new Date().toISOString(), packs: results.map(({ release, fileCount, totalBytes, throwLine }) => ({ release, fileCount, totalBytes, throwLine })) }, null, 2),
);
console.log("[packs] 两版维护包组装完成");
