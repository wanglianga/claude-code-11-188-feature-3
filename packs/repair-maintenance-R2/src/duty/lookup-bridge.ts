/**
 * TypeScript 值班台与纯 ESM 查错核心（src/shared/lookup-core.mjs）之间的桥接。
 * 核心逻辑只有一份，Node CLI/验收/服务端与浏览器值班台共用。
 */
export {
  createMapIndex,
  resolveWithIndex,
  formatLocation,
  detectReleaseInText,
  parseStackFrames,
  normalizeSourcePath,
} from "../shared/lookup-core.mjs";

export interface MapEntry {
  mapPath?: string;
  mapFileName?: string;
  chunkFile?: string;
  map: Record<string, unknown>;
}

export interface MappedPosition {
  source: string;
  originalSource: string;
  line: number;
  column: number;
  name: string | null;
  sourceLineText: string | null;
}

export interface StackFrame {
  functionName: string | null;
  url: string;
  file: string;
  line: number;
  column: number;
  mapped: MappedPosition | null;
}

export interface LookupResult {
  resolved: boolean;
  errorRelease: "R1" | "R2" | null;
  packRelease: "R1" | "R2" | null;
  releaseMismatch: { errorRelease: string; packRelease: string } | null;
  primary: MappedPosition | null;
  primaryChunk: string | null;
  frames: StackFrame[];
  stack: string;
  missingPack?: string;
}
