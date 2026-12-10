/**
 * 跨电脑离线诊断交接 · 核心逻辑（零第三方依赖，Node 内置模块即可运行）。
 *
 * 解决的问题（对应题目事故）：
 *  - 同一工单在发布机（使用发布时工作目录）能定位到正确语句；换一台电脑、
 *    把源码解到任意目录后，sourcemap 里的 sources 仍是发布机绝对路径
 *    （如 D:/.../fixture/src/legacy/hours.ts），按路径找不到文件，按
 *    basename「hours.ts」又会撞上另外两份同名组件（src/hours.ts、
 *    src/print/hours.ts），从而打开另一份同名文件。
 *
 * 本核心的身份模型（不依赖任何工作站绝对路径）：
 *  - 逻辑路径：仓库相对 POSIX 路径（src/legacy/hours.ts），由 map.sources
 *    归一化得到（剥离 D:/.../src 之类的绝对前缀）；
 *  - 内容指纹：源码文件原始字节的 SHA-256（与题目样本 sources.json 同一口径）；
 *  - 语句台账：交接包 statement-ledger.json 记录每张工单的
 *    逻辑路径:行:列 + 确切源码语句 + 文件哈希 + 产物帧位置。
 *
 * 定位结论 verdict：
 *  - VERIFIED            常规逻辑路径上的本地源码哈希与台账一致；
 *  - VERIFIED_RELOCATED   常规路径缺失，但在工作站源码根内按内容哈希
 *                         唯一/一致地找到被移动的同一份源码；
 *  - UNVERIFIABLE         常规路径被同名错版替换（哈希不一致）、找不到
 *                         匹配指纹、或语句漂移 —— 明确提示“位置无法核实”，
 *                         绝不按 basename 猜一个行号；
 *  - MATERIAL_MISSING     缺少对应版次的诊断包/台账；
 *  - UNRESOLVED           堆栈帧无法映射（缺少对应 chunk 的 map 等）。
 *
 * 该文件只 import node 内置模块，可被原样拷进离线交接包的 tool/ 目录，
 * 在断网工作站上直接 `node handoff-lookup.mjs` 运行。
 */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, basename, posix } from "node:path";
import { createHash } from "node:crypto";

export const SCHEMA = "repair-directory-handoff/1";

/* ------------------------------------------------------------------ */
/* 计量：记录定位过程中实际从磁盘读取的资料字节（用于交班/交错资料量核算） */
/* ------------------------------------------------------------------ */

export class ReadMeter {
  constructor() {
    this.files = [];
    this.totalBytes = 0;
  }

  /** 读取文件 Buffer 并计量；label 必须是相对标签，禁止写入工作站绝对路径。 */
  readBuffer(filePath, role, label) {
    const buf = readFileSync(filePath);
    this.totalBytes += buf.length;
    this.files.push({ label: label ?? basename(filePath), role, bytes: buf.length });
    return buf;
  }

  readText(filePath, role, label) {
    return this.readBuffer(filePath, role, label).toString("utf8");
  }

  toJSON(extra = {}) {
    return { totalBytes: this.totalBytes, fileCount: this.files.length, files: this.files, ...extra };
  }
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath, meter = null, role = "source", label = null) {
  const buf = meter ? meter.readBuffer(filePath, role, label) : readFileSync(filePath);
  return sha256Buffer(buf);
}

/** 递归列举目录下的常规文件（POSIX 相对路径）。 */
export function walkFiles(rootDir) {
  const out = [];
  if (!existsSync(rootDir)) return out;
  const walk = (dir, relPrefix) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) out.push({ abs, rel: rel.split("\\").join("/"), size: st.size });
    }
  };
  walk(rootDir, "");
  return out;
}

/* ------------------------------------------------------------------ */
/* Source Map v3 的最小 VLQ 解码器（零依赖；构建期另有 source-map 包对拍） */
/* ------------------------------------------------------------------ */

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_VALUE = new Map([...B64_CHARS].map((c, i) => [c, i]));

function decodeVlq(mappings, pos) {
  let result = 0;
  let shift = 0;
  let digit;
  do {
    const ch = mappings[pos++];
    digit = B64_VALUE.get(ch);
    if (digit === undefined) throw new Error(`非法 VLQ 字符 ${JSON.stringify(ch)} @${pos}`);
    result |= (digit & 0x1f) << shift;
    shift += 5;
  } while (digit & 0x20);
  const negative = result & 1;
  result >>= 1;
  return { value: negative ? -result : result, pos };
}

/** 把 map.mappings 解码为按生成行分组的段数组。 */
export function decodeMappings(mappings) {
  const lines = String(mappings || "").split(";");
  const byLine = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (let genLine = 0; genLine < lines.length; genLine++) {
    const line = lines[genLine];
    const segments = [];
    let generatedColumn = 0;
    let pos = 0;
    while (pos < line.length) {
      let decoded = decodeVlq(line, pos);
      generatedColumn += decoded.value;
      pos = decoded.pos;
      const seg = { genLine, genColumn: generatedColumn, sourceIndex: null, origLine: null, origColumn: null, nameIndex: null };

      if (pos < line.length && line[pos] !== ",") {
        decoded = decodeVlq(line, pos);
        sourceIndex += decoded.value;
        pos = decoded.pos;
        seg.sourceIndex = sourceIndex;

        decoded = decodeVlq(line, pos);
        originalLine += decoded.value;
        pos = decoded.pos;
        seg.origLine = originalLine + 1; // map 内为 0-based 行

        decoded = decodeVlq(line, pos);
        originalColumn += decoded.value;
        pos = decoded.pos;
        seg.origColumn = originalColumn;

        if (pos < line.length && line[pos] !== ",") {
          decoded = decodeVlq(line, pos);
          nameIndex += decoded.value;
          pos = decoded.pos;
          seg.nameIndex = nameIndex;
        }
      }
      segments.push(seg);
      if (line[pos] === ",") pos++;
    }
    segments.sort((a, b) => a.genColumn - b.genColumn);
    byLine.push(segments);
  }
  return byLine;
}

/** 单个 sourcemap 的查询器，接口与 source-map 的 originalPositionFor 对齐。 */
export function createMapDecoder(map) {
  const byLine = decodeMappings(map.mappings);
  return {
    map,
    originalPositionFor({ line, column }) {
      const genLine = Math.max(0, Math.floor(line) - 1);
      const col = Number(column) || 0;
      const segments = byLine[genLine] || [];
      if (!segments.length) return { source: null, line: null, column: null, name: null };
      let chosen = null;
      for (const seg of segments) {
        if (seg.genColumn <= col) chosen = seg;
        else break;
      }
      if (!chosen) chosen = segments[0];
      if (chosen.sourceIndex === null || !map.sources?.[chosen.sourceIndex]) {
        return { source: null, line: null, column: null, name: null };
      }
      return {
        source: map.sources[chosen.sourceIndex],
        line: chosen.origLine,
        column: chosen.origColumn,
        name: chosen.nameIndex !== null ? map.names?.[chosen.nameIndex] ?? null : null,
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* 工单与堆栈解析                                                      */
/* ------------------------------------------------------------------ */

const FRAME_RE =
  /^\s*at (?:(?<fn>[^\s()]+)\s+\()?(?<url>(?:https?:\/\/[^\s/]+)?[^\s()]+?):(?<line>\d+):(?<col>\d+)\)?\s*$/;

export function parseStackFrames(stackText) {
  const frames = [];
  for (const rawLine of String(stackText).split(/\r?\n/)) {
    const match = rawLine.match(FRAME_RE);
    if (!match) continue;
    let file = match.groups.url;
    try {
      file = new URL(match.groups.url, "http://placeholder.invalid").pathname;
    } catch {
      // 相对路径保持原样
    }
    const base = file.split("?")[0].split("#")[0].split("/").pop() ?? file;
    frames.push({
      functionName: match.groups.fn ?? null,
      url: match.groups.url,
      file: base,
      line: Number(match.groups.line),
      column: Number(match.groups.col),
    });
  }
  return frames;
}

/**
 * 把各种工单形态归一为 { release, stack, ticketId, area }：
 *  - 本交接包工单 {id, release, receipt:{stack}, ...}
 *  - 旧版回执 {release, stack|details}
 *  - 纯堆栈文本（release 可由 [R1]/[R2] 标记或调用方指定）
 */
export function normalizeTicket(input, fallbackRelease = null) {
  if (typeof input === "string") {
    return { ticketId: null, release: fallbackRelease || detectRelease(input), stack: input, area: null, raw: null };
  }
  const obj = input && typeof input === "object" ? input : {};
  const receipt = obj.receipt && typeof obj.receipt === "object" ? obj.receipt : obj;
  const stack = receipt.stack ?? obj.stack ?? receipt.details ?? obj.details ?? "";
  const release = obj.release ?? receipt.release ?? fallbackRelease ?? detectRelease(String(stack));
  return {
    ticketId: obj.id ?? receipt.id ?? obj.ticketId ?? null,
    release: release ?? null,
    stack: String(stack),
    area: obj.area ?? receipt.area ?? null,
    raw: obj,
  };
}

export function detectRelease(text) {
  const s = String(text || "");
  const marker = s.match(/\[(R1|R2)\b/);
  if (marker) return marker[1];
  const quoted = s.match(/"release"\s*:\s*"(R1|R2)"/);
  if (quoted) return quoted[1];
  const pathRelease = s.match(/\/(R1|R2)\/assets\//);
  if (pathRelease) return pathRelease[1];
  return null;
}

/**
 * 把 map.sources 里的任意形态路径归一为仓库逻辑路径：
 *  D:/claude-code-qa/output/prose-188/fixture/src/legacy/hours.ts -> src/legacy/hours.ts
 *  /workspace/.../handoff-lab/v1/src/legacy/hours.ts             -> src/legacy/hours.ts
 *  ../src/legacy/hours.ts / src/legacy/hours.ts                  -> src/legacy/hours.ts
 */
export function normalizeLogicalSource(source) {
  if (!source) return null;
  let normalized = String(source).replace(/\\/g, "/");
  // 去掉 query/hash
  normalized = normalized.split("?")[0].split("#")[0];
  const srcIdx = normalized.indexOf("/src/");
  if (srcIdx >= 0) return normalized.slice(srcIdx + 1);
  if (normalized.startsWith("src/")) return normalized;
  const parts = normalized.split("/");
  const lastSrc = parts.lastIndexOf("src");
  if (lastSrc >= 0) return parts.slice(lastSrc).join("/");
  // 相对路径 ./../ 形式且不含 src 段时，原样返回（调用方谨慎处理）
  return normalized.replace(/^\.\//, "");
}

/* ------------------------------------------------------------------ */
/* 交接包加载                                                          */
/* ------------------------------------------------------------------ */

/**
 * 加载一个诊断包目录（清单/台账立即读；sourcemap 按需惰性读取），兼容三种形态：
 *  1) 本协议 handoff 包：pack-manifest.json + statement-ledger.json + maps/**.map + tickets/
 *  2) 题目样本 maintenance/R#：sources.json（逻辑路径->sha256）+ 顶层 *.map + src/ 快照
 *  3) 仅含 *.map 的目录
 *
 * 惰性加载使计量只统计当前工单堆栈真正引用到的 chunk map
 * （营业表工单只需小的 hours chunk map；若堆栈含 index 帧才会读大入口 map）。
 */
export function loadPack(packDir, meter = null) {
  const readText = (p, role, label) =>
    meter ? meter.readText(p, role, label) : readFileSync(p, "utf8");

  const manifestPath = join(packDir, "pack-manifest.json");
  let manifest = null;
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(readText(manifestPath, "manifest", "pack-manifest.json"));
  }

  let hashIndex = null;
  const sourcesJsonPath = join(packDir, "sources.json");
  if (existsSync(sourcesJsonPath)) {
    hashIndex = JSON.parse(readText(sourcesJsonPath, "manifest", "sources.json"));
  }

  let ledger = null;
  const ledgerPath = join(packDir, "statement-ledger.json");
  if (existsSync(ledgerPath)) {
    ledger = JSON.parse(readText(ledgerPath, "ledger", "statement-ledger.json"));
  }

  // 仅枚举 map 文件（stat 级别，不读内容）；键为产物 chunk 文件名（去掉 .map）。
  const mapFiles = walkFiles(packDir)
    .filter((f) => f.rel.endsWith(".map"))
    .map((f) => ({ mapRel: f.rel, chunkKey: basename(f.rel).replace(/\.map$/, "") }));
  const entryCache = new Map();

  function getMapEntry(chunkFile) {
    const hit = mapFiles.find((m) => m.chunkKey === chunkFile || basename(m.mapRel) === `${chunkFile}.map`);
    if (!hit) return null;
    if (entryCache.has(hit.mapRel)) return entryCache.get(hit.mapRel);
    const abs = join(packDir, hit.mapRel);
    const label = `pack:${hit.mapRel}`;
    let map;
    let mapSha256 = null;
    if (meter) {
      const buf = meter.readBuffer(abs, "map", label);
      mapSha256 = sha256Buffer(buf);
      map = JSON.parse(buf.toString("utf8"));
    } else {
      const buf = readFileSync(abs);
      mapSha256 = sha256Buffer(buf);
      map = JSON.parse(buf.toString("utf8"));
    }
    const entry = { map, mapRel: hit.mapRel, mapSha256, decoder: createMapDecoder(map) };
    entryCache.set(hit.mapRel, entry);
    return entry;
  }

  const release = manifest?.release ?? ledger?.release ?? null;
  return { dir: packDir, manifest, hashIndex, ledger, release, mapFiles, getMapEntry };
}

function ledgerTargetFor(pack, ticket) {
  const tickets = pack.ledger?.tickets ?? pack.ledger?.targets ?? null;
  if (!tickets) return null;
  if (Array.isArray(tickets)) {
    return (
      tickets.find((t) => ticket.ticketId && (t.ticketId === ticket.ticketId || t.id === ticket.ticketId)) ??
      tickets.find((t) => t.release === ticket.release && t.area === ticket.area) ??
      null
    );
  }
  return tickets[ticket.ticketId] ?? tickets[ticket.release] ?? null;
}

function expectedHashFor(pack, logicalPath, target) {
  if (target?.fileSha256) return target.fileSha256;
  if (pack.manifest?.files) {
    const f = pack.manifest.files.find((x) => x.path === logicalPath);
    if (f?.sha256) return f.sha256;
  }
  if (pack.hashIndex && pack.hashIndex[logicalPath]) return pack.hashIndex[logicalPath];
  return null;
}

function sourceLineFromMap(entry, logicalPath, line) {
  const map = entry.map;
  const idx = map.sources?.findIndex((s) => normalizeLogicalSource(s) === logicalPath) ?? -1;
  if (idx < 0 || !Array.isArray(map.sourcesContent)) return null;
  const content = map.sourcesContent[idx];
  if (typeof content !== "string") return null;
  return content.split(/\r?\n/)[line - 1] ?? null;
}

/* ------------------------------------------------------------------ */
/* 同名候选与内容指纹搜索                                               */
/* ------------------------------------------------------------------ */

/** 在源码根内查找与期望哈希一致的文件，以及所有同名（basename）文件。 */
function searchSourceRoot(rootDir, logicalPath, expectedSha, meter) {
  const result = {
    root: rootDir,
    conventionalExists: existsSync(join(rootDir, logicalPath)),
    conventional: null, // { rel, sha256, bytes, lineText? }
    hashMatches: [], // 内容指纹一致的文件（相对路径）
    sameName: [], // 所有与逻辑文件同名（hours.ts）的文件及哈希
    scannedFiles: 0,
  };
  const targetBase = posix.basename(logicalPath);
  const files = walkFiles(rootDir);
  result.scannedFiles = files.length;
  for (const f of files) {
    // 跳过明显的依赖/构建目录，避免把 node_modules / 构建产物当作工作站源码
    if (/^(node_modules|\.git|\.handoff-run)\//.test(f.rel)) continue;
    const buf = meter.readBuffer(f.abs, "source-scan", `source-scan:${f.rel}`);
    const hash = sha256Buffer(buf);
    const item = { rel: f.rel, sha256: hash, bytes: buf.length };
    if (f.rel === logicalPath) result.conventional = item;
    if (posix.basename(f.rel) === targetBase) result.sameName.push(item);
    if (expectedSha && hash === expectedSha) result.hashMatches.push(item);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 主解析 + 核实                                                       */
/* ------------------------------------------------------------------ */

/**
 * 解析一张工单并做本地源码核实。
 * @param {object} opts
 * @param {object|string} opts.ticket  工单对象/JSON 字符串/堆栈文本
 * @param {Array<object>} opts.packs   loadPack() 结果数组（可同时给 R1+R2）
 * @param {Array<string>} opts.sourceRoots 工作站解包源码根（任意本地路径）
 * @param {ReadMeter} [opts.meter]
 * @param {string} [opts.fallbackRelease]
 */
export async function resolveTicket(opts) {
  const meter = opts.meter ?? new ReadMeter();
  const ticket = normalizeTicket(opts.ticket, opts.fallbackRelease ?? null);
  const packs = opts.packs ?? [];
  const sourceRoots = opts.sourceRoots ?? [];

  const base = {
    schema: SCHEMA,
    ticketId: ticket.ticketId,
    release: ticket.release,
    area: ticket.area,
    verdict: "UNRESOLVED",
    exitCode: 2,
    message: "",
    primary: null,
    frames: [],
    verification: null,
    meter: meter.toJSON(),
  };

  // 1) 选择版次匹配的诊断包
  let pack = null;
  if (ticket.release) {
    pack =
      packs.find((p) => p.release === ticket.release) ??
      packs.find((p) => p.manifest?.release === ticket.release) ??
      null;
  }
  if (!pack && packs.length === 1) pack = packs[0];

  if (!pack) {
    base.verdict = "MATERIAL_MISSING";
    base.exitCode = 2;
    base.message = ticket.release
      ? `缺少 ${ticket.release} 版诊断交接资料：工作站上没有与工单版次 ${ticket.release} 对应的诊断包/台账，无法离线定位。请领取 ${ticket.release} 诊断包及该版新增/改动源码后再查。`
      : "没有可用的诊断包，且工单未标识版次，无法离线定位。";
    return base;
  }

  const frames = parseStackFrames(ticket.stack);
  base.frames = frames.map((f) => ({ file: f.file, line: f.line, column: f.column, mapped: null }));

  // 2) 逐帧用该版 map 映射（内置解码器；map 惰性读取，只统计堆栈引用到的映射）
  let primary = null;
  for (const frame of frames) {
    const entry = pack.getMapEntry(frame.file);
    if (!entry) continue;
    const pos = entry.decoder.originalPositionFor({ line: frame.line, column: frame.column });
    const logicalPath = normalizeLogicalSource(pos.source);
    const sourceLineText = logicalPath ? sourceLineFromMap(entry, logicalPath, pos.line) : null;
    const mapped = pos.source
      ? {
          chunk: frame.file,
          generatedLine: frame.line,
          generatedColumn: frame.column,
          originalSource: pos.source,
          logicalPath,
          line: pos.line,
          column: pos.column,
          name: pos.name,
          sourceLineText,
          mapRel: entry.mapRel,
        }
      : null;
    const outFrame = base.frames.find((f) => f.file === frame.file && f.line === frame.line && f.column === frame.column);
    if (outFrame) outFrame.mapped = mapped;
    if (mapped && logicalPath && logicalPath.startsWith("src/") && !primary) primary = mapped;
  }

  if (!primary) {
    base.verdict = "UNRESOLVED";
    base.exitCode = 2;
    base.message = `堆栈中的产物帧（${frames.map((f) => f.file).join(", ") || "无"}）在 ${pack.release ?? "该"} 版诊断包的 sourcemap 中映射不到应用源码；可能缺少对应 chunk 的映射或工单与资料不匹配。`;
    return base;
  }
  base.primary = primary;

  // 3) 台账目标与期望指纹（台账优先；其次 manifest/sources.json）
  const target = ledgerTargetFor(pack, ticket);
  const logicalPath = target?.logicalPath ?? primary.logicalPath;
  const line = target?.line ?? primary.line;
  const expectedStatement = target?.statement ?? primary.sourceLineText ?? null;
  const expectedSha = expectedHashFor(pack, logicalPath, target) ?? target?.fileSha256 ?? null;

  base.expected = {
    release: pack.release,
    logicalPath,
    line,
    column: target?.column ?? primary.column,
    statement: expectedStatement,
    fileSha256: expectedSha,
    chunk: target?.chunk ?? primary.chunk,
    mapRel: primary.mapRel,
  };

  if (!expectedSha) {
    base.verdict = "UNVERIFIABLE";
    base.exitCode = 3;
    base.message = `诊断包缺少 ${logicalPath} 的内容指纹（SHA-256），无法核实工作站源码是否为该版原件，位置不予确认。`;
    return base;
  }

  // 4) 在工作站源码根内做内容核实（逐根）
  const searches = sourceRoots.map((root) => searchSourceRoot(root, logicalPath, expectedSha, meter));
  base.verification = {
    expectedSha256: expectedSha,
    sourceRoots: sourceRoots,
    searches: searches.map((s) => ({
      root: s.root,
      conventionalExists: s.conventionalExists,
      conventional: s.conventional,
      hashMatches: s.hashMatches,
      sameName: s.sameName,
      scannedFiles: s.scannedFiles,
    })),
  };

  const conventionalHit = searches.find((s) => s.conventional && s.conventional.sha256 === expectedSha);
  const conventionalWrong = searches.find((s) => s.conventional && s.conventional.sha256 !== expectedSha);
  const anyHashMatch = searches.flatMap((s) => s.hashMatches.map((m) => ({ ...m, root: s.root })));

  // 语句一致性：用命中的本地源码行与 map/台账语句对拍
  const checkStatement = (item, root) => {
    const abs = join(root, item.rel);
    const buf = meter.readBuffer(abs, "source-statement", `source-line:${item.rel}`);
    const localLine = buf.toString("utf8").split(/\r?\n/)[line - 1] ?? null;
    const a = (localLine ?? "").trim();
    const b = (expectedStatement ?? "").trim();
    return { localLine, mapLine: expectedStatement, matches: Boolean(localLine && b && a === b) };
  };

  if (conventionalHit) {
    const stmt = checkStatement(conventionalHit.conventional, conventionalHit.root);
    base.verification.statementCheck = stmt;
    if (!stmt.matches) {
      base.verdict = "UNVERIFIABLE";
      base.exitCode = 3;
      base.message = `位置无法核实：${logicalPath}:${line} 的映射语句与工作站本地文件该行内容不一致（文件哈希虽匹配但行内容漂移），请重新领用对应版次源码。`;
      return base;
    }
    base.verdict = "VERIFIED";
    base.exitCode = 0;
    base.message =
      `定位核实通过（两处值班点一致）：工单 ${ticket.ticketId ?? ticket.release}（${ticket.release}）→ ` +
      `${logicalPath}:${line}，产物帧 ${primary.chunk}；` +
      `确切语句：${(expectedStatement ?? "").trim()}；` +
      `工作站源码 ${logicalPath} 的 SHA-256 与交接台账一致（${expectedSha.slice(0, 12)}…）。`;
    return base;
  }

  if (conventionalWrong) {
    // 常规逻辑路径被同名（甚至同目录名）错版占据：核心事故形态，必须明确不可核实。
    const wrong = conventionalWrong.conventional;
    const sameNames = conventionalWrong.sameName.map((x) => `${x.rel}#${x.sha256.slice(0, 10)}`);
    base.verdict = "UNVERIFIABLE";
    base.exitCode = 3;
    base.message =
      `位置无法核实：工单要求的源码身份 ${logicalPath}（台账 SHA-256 ${expectedSha.slice(0, 12)}…）` +
      `在工作站常规路径上的同名文件 ${wrong.rel}（实际 SHA-256 ${wrong.sha256.slice(0, 12)}…）内容不一致，` +
      `原文件已被换成同名错版（或版本资料错配）。已拒绝按文件名/ basename 给出行号。` +
      `请移走错版并重新领用 ${ticket.release} 对应源码后再查。` +
      (sameNames.length > 1 ? ` 工作站内同名 hours.ts 候选：${sameNames.join("；")}。` : "");
    return base;
  }

  // 常规路径不存在：可能是源码被移动到任意位置 —— 按内容指纹找回。
  if (anyHashMatch.length > 0) {
    const match = anyHashMatch[0];
    const stmt = checkStatement(match, match.root);
    base.verification.relocatedStatementCheck = stmt;
    base.verdict = "VERIFIED_RELOCATED";
    base.exitCode = 0;
    base.relocated = { actualLocalPath: match.rel, root: match.root, allMatches: anyHashMatch };
    base.message =
      `定位核实通过（源码已移动到任意位置，按内容指纹找回）：工单 ${ticket.ticketId ?? ticket.release}（${ticket.release}）→ ` +
      `逻辑身份 ${logicalPath}:${line}（确切语句：${(expectedStatement ?? "").trim()}）；` +
      `常规路径缺失，已在工作站源码根内按 SHA-256 找到同一份源码：${match.rel}（${match.sha256.slice(0, 12)}…）。`;
    return base;
  }

  base.verdict = "UNVERIFIABLE";
  base.exitCode = 3;
  base.message =
    `位置无法核实：工作站源码根中找不到与台账指纹 ${expectedSha.slice(0, 12)}… 一致的 ${logicalPath}，` +
    `也没有常规路径原件；无法确认同名文件是否为对应版次。请把 ${ticket.release} 完整/增量源码解包到工作站后再查。`;
  return base;
}

/** 给人看的简洁结论（CLI 文本模式）。 */
export function formatConclusion(result) {
  const lines = [result.message];
  if (result.primary) {
    const p = result.primary;
    lines.push(`  映射帧：${p.chunk}:${p.generatedLine}:${p.generatedColumn} -> ${p.logicalPath}:${p.line}（map: ${p.mapRel}）`);
    if (p.sourceLineText) lines.push(`  源码行（map sourcesContent）：${p.sourceLineText.trim()}`);
  }
  if (result.verification?.searches) {
    for (const s of result.verification.searches) {
      if (s.sameName?.length) {
        lines.push(`  同名文件候选：${s.sameName.map((x) => `${x.rel} [${x.sha256.slice(0, 10)}]`).join("、")}`);
      }
    }
  }
  lines.push(`  判定：${result.verdict}（退出码 ${result.exitCode}）；本次读取资料 ${result.meter?.totalBytes ?? 0} B`);
  return lines.join("\n");
}
