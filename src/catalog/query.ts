import outletsData from "../../data/outlets.json";

/**
 * 两版目录（R1 旧印出版 / R2 当前版）共有的查询模块。
 * 两个发行版的构建都会原样打包本模块；版次差异只来自各自的营业表模块
 * （src/releases/r1/hours.ts、src/releases/r2/hours.ts）与构建期注入的 RELEASE。
 */

export type ReleaseId = "R1" | "R2";

export interface Outlet {
  id: string;
  name: string;
  street: string;
  address: string;
  phone: string;
  counter: string;
}

export interface EditionHoursRow {
  weekday: string;
  weekend?: string;
}

export interface EditionHoursTable {
  release: ReleaseId;
  label: string;
  printedBatch: string;
  notice: string;
  stores: Record<string, EditionHoursRow>;
}

export const OUTLETS = outletsData as Outlet[];

export const RELEASE_IDS: ReleaseId[] = ["R1", "R2"];

export function getOutlet(id: string | null | undefined): Outlet {
  return OUTLETS.find((item) => item.id === id) ?? OUTLETS[0];
}

export type EntryKind = "root" | "directory" | "R1" | "R2" | "unknown";

/**
 * 按部署路径判断居民入口类型：
 * - `/`            -> root（根路径，当前版 R2）
 * - `/directory/`  -> directory（带目录前缀的迁移入口，当前版 R2）
 * - `/R1/`         -> R1（旧二维码印出版入口）
 * - `/R2/`         -> R2（当前版次命名入口）
 */
export function detectEntryKind(pathname: string): EntryKind {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return "root";
  if (path === "/directory") return "directory";
  if (path === "/R1") return "R1";
  if (path === "/R2") return "R2";
  const match = path.match(/\/(R1|R2)(?:\/|$)/);
  if (match) return match[1] as ReleaseId;
  return "unknown";
}

/** 入口类型到发行版的映射：根路径与 /directory/ 前缀都服务当前版 R2。 */
export function releaseForEntry(kind: EntryKind, buildRelease: ReleaseId): ReleaseId {
  if (kind === "R1") return "R1";
  if (kind === "R2") return "R2";
  return buildRelease;
}

export type HashRoute = { name: "catalog" } | { name: "store"; outletId: string };

/** 哈希路由保证任意静态托管平台（无 SPA 回退）都能直接打开网点深链。 */
export function parseHashRoute(hash: string): HashRoute {
  const normalized = hash.replace(/^#/, "");
  const match = normalized.match(/^\/store\/([A-Za-z0-9_-]+)/);
  if (match) return { name: "store", outletId: match[1] };
  return { name: "catalog" };
}

export function storeHash(outletId: string): string {
  return `#/store/${outletId}`;
}

/** 构造柜台二维码编码的完整 URL（哈希段不会发送给静态服务器）。 */
export function buildQrUrl(origin: string, entryPath: string, outletId: string): string {
  const base = entryPath.endsWith("/") ? entryPath : `${entryPath}/`;
  return `${origin}${base}${storeHash(outletId)}`;
}

export interface FaultReceipt {
  release: ReleaseId;
  entryKind: EntryKind;
  area: "hours" | "print";
  outletId: string;
  doorplate: string;
  address: string;
  url: string;
  stack: string;
  sequence: number;
  capturedAt: string;
}

/** 故障回执：每条浏览器报错都带发行标识，值班台据此选择对应版次维护包。 */
export function buildFaultReceipt(input: Omit<FaultReceipt, "capturedAt">): FaultReceipt {
  return { ...input, capturedAt: new Date().toISOString() };
}

/** 从回执 JSON 或原始堆栈文本中识别发行版标识。 */
export function detectReleaseInText(text: string): ReleaseId | null {
  try {
    const parsed = JSON.parse(text) as Partial<FaultReceipt> & { release?: string };
    if (parsed.release === "R1" || parsed.release === "R2") return parsed.release;
  } catch {
    // 不是回执 JSON，继续在堆栈文本里找 [R1]/[R2] 标记
  }
  const marker = text.match(/\[(R1|R2)\]/);
  if (marker) return marker[1] as ReleaseId;
  const receiptRelease = text.match(/"release"\s*:\s*"(R1|R2)"/);
  if (receiptRelease) return receiptRelease[1] as ReleaseId;
  const pathRelease = text.match(/\/(R1|R2)\/assets\//);
  if (pathRelease) return pathRelease[1] as ReleaseId;
  return null;
}
