/**
 * 离线查错核心（浏览器 / Node 通用的纯逻辑层）：
 * 解析 V8/Chromium 报错堆栈，用 sourcemap 把压缩产物帧映射回源码模块与行号。
 *
 * 被以下入口复用：
 *  - src/duty/DutyApp.tsx（值班台浏览器端，单版维护包内直接调用）
 *  - scripts/lookup.mjs、scripts/acceptance.mjs、scripts/server.mjs、
 *    scripts/shift-drill.mjs、scripts/correct-r1.mjs（Node 侧配合 pack-io.mjs 读盘）
 *
 * 安全原则：只按堆栈中的产物 chunk 文件名选择映射；发行标识（回执 release 或
 * 错误消息里的 [R1]/[R2]）必须与维护包版次一致。拿 R2 资料查 R1 报错时
 * 明确返回“缺少对应版次映射”，绝不在无关文件上强行映射。
 */

import { SourceMapConsumer } from "source-map";

export function detectReleaseInText(text) {
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && (parsed.release === "R1" || parsed.release === "R2")) return parsed.release;
    if (parsed && typeof parsed.stack === "string") return detectReleaseInText(parsed.stack);
    if (parsed && typeof parsed.details === "string") return detectReleaseInText(parsed.details);
  } catch {
    // 纯堆栈文本
  }
  const marker = text.match(/\[(R1|R2)\]/);
  if (marker) return marker[1];
  const receiptRelease = text.match(/"release"\s*:\s*"(R1|R2)"/);
  if (receiptRelease) return receiptRelease[1];
  const pathRelease = text.match(/\/(R1|R2)\/assets\//);
  if (pathRelease) return pathRelease[1];
  return null;
}

/** 把各种来源的工单文本归一为堆栈字符串（支持回执 JSON / {stack} / 原始堆栈）。 */
export function extractStack(text) {
  if (typeof text !== "string") return String(text ?? "");
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.stack === "string") return parsed.stack;
    if (parsed && typeof parsed.details === "string") return parsed.details;
    if (parsed && parsed.receipt && typeof parsed.receipt.stack === "string") return parsed.receipt.stack;
  } catch {
    // 原始堆栈
  }
  return text;
}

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

/** D:/.../src/releases/r1/hours.ts 或 /workspace/.../src/App.tsx -> src/releases/r1/hours.ts */
export function normalizeSourcePath(source) {
  if (!source) return null;
  const normalized = source.replace(/\\/g, "/");
  const idx = normalized.indexOf("/src/");
  if (idx >= 0) return normalized.slice(idx + 1);
  if (normalized.startsWith("src/")) return normalized;
  const parts = normalized.split("/");
  const srcIdx = parts.lastIndexOf("src");
  if (srcIdx >= 0) return parts.slice(srcIdx).join("/");
  return normalized;
}

/**
 * 由若干 { chunkFile?, mapFileName?, mapPath?, map } 构建 chunk 文件名 -> consumer 索引。
 * 同一个 map 同时按 map.file 与 map 文件名（去掉 .map）登记。
 */
export async function createMapIndex(mapEntries) {
  const index = new Map();
  for (const entry of mapEntries) {
    if (!entry?.map) continue;
    let consumer;
    try {
      consumer = new SourceMapConsumer(entry.map);
    } catch (error) {
      index.set(entry.chunkFile || entry.mapFileName || "unknown", { error: String(error.message ?? error) });
      continue;
    }
    const keys = new Set();
    if (entry.chunkFile) keys.add(entry.chunkFile);
    if (entry.map.file) keys.add(entry.map.file);
    if (entry.mapPath) keys.add(entry.mapPath.split("/").pop());
    if (entry.mapFileName) keys.add(entry.mapFileName.replace(/\.map$/, ""));
    for (const key of keys) {
      if (key && !index.has(key)) index.set(key, { consumer, map: entry.map });
    }
  }
  return index;
}

/** 用已构建的 map 索引解析一段报错文本，返回逐帧映射与主定位结果。 */
export function resolveWithIndex(text, mapIndex, options = {}) {
  const stack = extractStack(text);
  const errorRelease = detectReleaseInText(text);
  const frames = parseStackFrames(stack);
  const mappedFrames = [];

  for (const frame of frames) {
    const hit = mapIndex.get(frame.file);
    if (!hit || hit.error || !hit.consumer) {
      mappedFrames.push({ ...frame, mapped: null });
      continue;
    }
    const pos = hit.consumer.originalPositionFor({ line: frame.line, column: frame.column });
    const sourcePath = normalizeSourcePath(pos.source);
    let sourceLineText = null;
    if (sourcePath && Array.isArray(hit.map.sources) && Array.isArray(hit.map.sourcesContent)) {
      const sourceIndex = hit.map.sources.findIndex((s) => normalizeSourcePath(s) === sourcePath);
      if (sourceIndex >= 0) {
        const content = hit.map.sourcesContent[sourceIndex];
        if (typeof content === "string") sourceLineText = content.split(/\r?\n/)[pos.line - 1] ?? null;
      }
    }
    mappedFrames.push({
      ...frame,
      mapped: pos.source
        ? {
            source: sourcePath,
            originalSource: pos.source,
            line: pos.line,
            column: pos.column,
            name: pos.name ?? null,
            sourceLineText,
          }
        : null,
    });
  }

  // 主定位：最靠近抛错点、且映射到 src/ 应用源码的第一帧（营业表 throw 帧）。
  const primary = mappedFrames.find((f) => f.mapped && f.mapped.source && f.mapped.source.startsWith("src/")) ?? null;

  const packRelease = options.packRelease ?? null;
  let releaseMismatch = null;
  if (errorRelease && packRelease && errorRelease !== packRelease) {
    releaseMismatch = { errorRelease, packRelease };
  }

  return {
    resolved: Boolean(primary),
    errorRelease,
    packRelease,
    releaseMismatch,
    primary: primary?.mapped ?? null,
    primaryChunk: primary?.file ?? null,
    frames: mappedFrames,
    stack,
  };
}

/** 生成给人看的定位结论行。 */
export function formatLocation(result) {
  if (result.releaseMismatch) {
    return `版次不匹配：报错属于 ${result.releaseMismatch.errorRelease}，当前维护资料是 ${result.releaseMismatch.packRelease}；请领用 ${result.releaseMismatch.errorRelease} 版维护包后再查。`;
  }
  if (result.missingPack) {
    return `缺少 ${result.missingPack} 版维护资料，无法离线定位该报错。`;
  }
  if (!result.resolved || !result.primary) {
    return "未能在维护映射中找到对应源码位置（可能缺少该 chunk 的 sourcemap）。";
  }
  const p = result.primary;
  const snippet = p.sourceLineText ? `\n  源码行：${p.sourceLineText.trim()}` : "";
  return `定位成功：${p.source}:${p.line}（产物帧 ${result.primaryChunk}）${snippet}`;
}
