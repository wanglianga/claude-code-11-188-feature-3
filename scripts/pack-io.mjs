/** Node 侧维护包/维护目录读取助手（浏览器端不使用本文件）。 */
import { readdirSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createMapIndex, resolveWithIndex } from "../src/shared/lookup-core.mjs";

export async function readPackManifest(packDir) {
  const manifestPath = join(packDir, "pack-manifest.json");
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(await readFile(manifestPath, "utf8"));
}

/** 读取目录下全部 *.map 并构建索引。 */
export async function loadMapIndex(mapsDir) {
  const entries = [];
  if (existsSync(mapsDir)) {
    const names = (await readdir(mapsDir)).filter((n) => n.endsWith(".map"));
    for (const name of names) {
      const mapPath = join(mapsDir, name);
      const map = JSON.parse(await readFile(mapPath, "utf8"));
      entries.push({
        mapPath,
        mapFileName: name,
        chunkFile: map.file ?? name.replace(/\.map$/, ""),
        map,
      });
    }
  }
  return createMapIndex(entries);
}

/** 针对单个版次维护包/维护目录解析工单文本。 */
export async function resolveAgainstPack(packDir, text, options = {}) {
  const manifest = await readPackManifest(packDir);
  const packRelease = options.packRelease ?? manifest?.release ?? null;
  const index = await loadMapIndex(join(packDir, "maps"));
  const result = resolveWithIndex(text, index, { packRelease });
  if (!result.resolved && manifest && Array.isArray(manifest.chunks)) {
    result.packInfo = { pack: manifest.pack, release: manifest.release, chunks: manifest.chunks.length };
  }
  return result;
}

/** 总部留存两版：合并 maintenance/R1 与 maintenance/R2 的映射后解析。 */
export async function resolveAgainstHeadquarters(maintenanceRoot, text) {
  const { detectReleaseInText } = await import("../src/shared/lookup-core.mjs");
  const errorRelease = detectReleaseInText(text);
  const entries = [];
  for (const release of ["R1", "R2"]) {
    const mapsDir = join(maintenanceRoot, release, "maps");
    if (!existsSync(mapsDir)) continue;
    for (const name of (await readdir(mapsDir)).filter((n) => n.endsWith(".map"))) {
      const mapPath = join(mapsDir, name);
      const map = JSON.parse(await readFile(mapPath, "utf8"));
      entries.push({ mapPath, mapFileName: name, chunkFile: map.file ?? name.replace(/\.map$/, ""), map });
    }
  }
  const index = await createMapIndex(entries);
  const result = resolveWithIndex(text, index, { packRelease: errorRelease });
  if (!result.resolved && errorRelease && !existsSync(join(maintenanceRoot, errorRelease, "maps"))) {
    result.missingPack = errorRelease;
  }
  return result;
}

/** 递归列出目录下全部文件（同步，供字节计量/打包使用）。 */
export function listFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (current, relPrefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else out.push({ abs, rel, size: statSync(abs).size });
    }
  };
  walk(dir, "");
  return out;
}

export function fileSize(abs) {
  return statSync(abs).size;
}
