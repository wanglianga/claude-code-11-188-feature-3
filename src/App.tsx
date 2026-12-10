import { useEffect, useMemo, useState } from "react";
import {
  OUTLETS,
  RELEASE_IDS,
  buildFaultReceipt,
  buildQrUrl,
  detectEntryKind,
  getOutlet,
  parseHashRoute,
  storeHash,
  type EntryKind,
  type FaultReceipt,
  type ReleaseId,
} from "./catalog/query";
import { QR_BY_KEY } from "@qr-codes";

const RELEASE = (import.meta.env.VITE_RELEASE as ReleaseId | undefined) ?? "R2";
const DIAG_HOURS = new URLSearchParams(location.search).has("hoursError");
const DIAG_PRINT = new URLSearchParams(location.search).has("printError");

interface FaultState {
  receipt: FaultReceipt;
  details: string;
}

export function App() {
  const [hash, setHash] = useState(() => location.hash);
  const [doorplate, setDoorplate] = useState("");
  const [hoursText, setHoursText] = useState<string>();
  const [weekendText, setWeekendText] = useState<string>();
  const [printCaption, setPrintCaption] = useState<string>();
  const [fault, setFault] = useState<FaultState>();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onHashChange = () => setHash(location.hash);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const route = useMemo(() => parseHashRoute(hash), [hash]);
  const entryKind: EntryKind = detectEntryKind(location.pathname);
  const outlet = route.name === "store" ? getOutlet(route.outletId) : null;

  // 切换网点或返回目录时清空上一个网点的营业表/报错状态。
  useEffect(() => {
    setHoursText(undefined);
    setWeekendText(undefined);
    setPrintCaption(undefined);
    setFault(undefined);
    setCopied(false);
  }, [hash]);

  function goCatalog() {
    location.hash = "";
  }

  async function openHours() {
    if (!outlet) return;
    try {
      const { weekdayHours, weekendHours } = await import("@release/hours");
      const text = weekdayHours(outlet.id, DIAG_HOURS);
      setHoursText(text);
      setWeekendText(weekendHours(outlet.id));
      setPrintCaption(undefined);
      setFault(undefined);
    } catch (error) {
      reportFault("hours", outlet.id, error);
    }
  }

  async function openPrint() {
    if (!outlet) return;
    try {
      const { printCaption: getCaption } = await import("./print/hours");
      const caption = getCaption(outlet.name, DIAG_PRINT);
      setPrintCaption(caption);
      setHoursText(undefined);
      setWeekendText(undefined);
      setFault(undefined);
    } catch (error) {
      reportFault("print", outlet.id, error);
    }
  }

  function reportFault(area: "hours" | "print", outletId: string, error: unknown) {
    const stack = error instanceof Error ? error.stack ?? error.message : String(error);
    const receipt = buildFaultReceipt({
      release: RELEASE,
      entryKind,
      area,
      outletId,
      doorplate: doorplate.trim(),
      address: outlet ? outlet.address : "",
      url: location.href,
      stack,
      sequence: performance.now(),
    });
    setFault({ receipt, details: stack });
    console.error(`[${RELEASE}] ${area} fault`, stack);
  }

  async function copyReceipt() {
    if (!fault) return;
    const value = JSON.stringify(fault.receipt, null, 2);
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // 某些静态环境剪贴板权限受限，回执仍完整展示在页面上供值班员复制。
    }
    setCopied(true);
  }

  const qrKey = outlet ? `${RELEASE}:${entryKind}:${outlet.id}` : null;
  const qr = qrKey ? QR_BY_KEY[qrKey] : undefined;
  const canonicalQrPath =
    entryKind === "directory" ? "/directory/" : entryKind === "R1" ? "/R1/" : entryKind === "R2" ? "/R2/" : "/";

  return (
    <main className="page" data-release-build={RELEASE}>
      <header className="site-header">
        <div className="brand">
          <p className="eyebrow">维修网点目录 · 柜台扫码查询接单时间</p>
          <h1>
            {outlet ? outlet.name : `${RELEASE === "R1" ? "旧版" : "当前版"}维修网点目录`}
          </h1>
        </div>
        <div className="badges">
          <span data-testid="release" className={`badge badge-release badge-${RELEASE.toLowerCase()}`}>
            发行版 {RELEASE}
          </span>
          <span data-testid="entry-kind" className="badge badge-entry">
            入口：{entryKind === "root" ? "根路径 /" : entryKind === "directory" ? "目录前缀 /directory/" : `版次入口 /${entryKind}/`}
          </span>
        </div>
      </header>

      {route.name === "catalog" && (
        <section data-testid="catalog" className="catalog">
          <p className="intro">
            本目录共 {OUTLETS.length} 个维修网点。选择网点查看地址与营业（接单）时间；
            旧柜台二维码对应 <strong>R1 印出版</strong>，根路径与 /directory/ 前缀服务 <strong>R2 当前版</strong>。
          </p>
          <ul className="outlet-list">
            {OUTLETS.map((item) => (
              <li key={item.id}>
                <a
                  className="outlet-card"
                  data-testid={`outlet-card-${item.id}`}
                  href={storeHash(item.id)}
                >
                  <span className="outlet-name">{item.name}</span>
                  <span className="outlet-address">{item.address}</span>
                  <span className="outlet-phone">{item.phone}</span>
                  <span className="outlet-go">查看地址与营业表 →</span>
                </a>
              </li>
            ))}
          </ul>
          <p className="edition-note" data-testid="edition-note">
            {RELEASE_IDS.map((id) => (
              <span key={id} className={`edition-chip edition-chip-${id.toLowerCase()}`}>
                {id}：{id === "R1" ? "印出时版次，时间冻结服务旧二维码" : "当前最新营业时间"}
              </span>
            ))}
          </p>
        </section>
      )}

      {route.name === "store" && outlet && (
        <section data-testid="store-detail" className="store-detail">
          <button type="button" className="btn btn-ghost" data-testid="back-catalog" onClick={goCatalog}>
            ← 返回目录
          </button>

          <div className="store-head">
            <div>
              <h2 data-testid="store-name">{outlet.name}</h2>
              <p className="address-line">
                地址：<span data-testid="address">{outlet.address}</span>
              </p>
              <p className="phone-line">电话：{outlet.phone}</p>
              <p className="counter-line">柜台：{outlet.counter}</p>
              <label className="doorplate">
                附近门牌（合成复验用）：
                <input
                  data-testid="doorplate"
                  value={doorplate}
                  placeholder="例如：松桥路 21 号"
                  onChange={(event) => setDoorplate(event.target.value)}
                />
              </label>
            </div>
            <div className="qr-box">
              {qr ? (
                <>
                  <img data-testid="qr-img" className="qr-img" src={qr.svgDataUrl} alt={`${outlet.name}二维码`} width={148} height={148} />
                  <p className="qr-caption">柜台二维码（{RELEASE} 版）</p>
                  <p data-testid="qr-url" className="qr-url">{qr.payload}</p>
                </>
              ) : (
                <p className="qr-caption">二维码载荷：{buildQrUrl(location.origin, canonicalQrPath, outlet.id)}</p>
              )}
            </div>
          </div>

          <div className="actions">
            <button type="button" className="btn btn-primary" data-testid="open-hours" onClick={() => void openHours()}>
              查看营业时间（接单时间）
            </button>
            <button type="button" className="btn" data-testid="open-print" onClick={() => void openPrint()}>
              打开柜台打印
            </button>
          </div>

          {hoursText && (
            <div className="result result-hours" aria-live="polite">
              <p role="status" data-testid="hours-status" className="hours-text">
                {outlet.name} · 工作日接单时间：{hoursText}
              </p>
              {weekendText && <p className="weekend-text">周末：{weekendText}</p>}
              <p className="hours-edition">本表来自发行版 {RELEASE} 的专属营业表。</p>
            </div>
          )}
          {printCaption && (
            <p role="status" data-testid="print-status" className="result result-print">
              可打印：{printCaption}
            </p>
          )}

          {fault && (
            <div className="fault-panel" data-testid="fault-panel" role="alert">
              <p className="fault-title">资料暂时无法打开（发行版 {fault.receipt.release}）。</p>
              <p className="fault-hint">值班员可复制故障回执，到值班台用对应版次维护资料离线定位。</p>
              <button type="button" className="btn btn-danger" data-testid="copy-receipt" onClick={() => void copyReceipt()}>
                复制故障回执
              </button>
              {copied && <span className="copied-tip">已复制到剪贴板</span>}
              <output aria-label="故障回执" data-testid="fault-receipt" className="receipt-output">
                {JSON.stringify(fault.receipt)}
              </output>
            </div>
          )}

          <p className="diag-hint">
            值班演练入口：在本页网址后附加 <code>?hoursError=1</code> 可生成带 {RELEASE} 标识的营业表报错；
            附加 <code>?printError=1</code> 可生成共享打印模块报错。
          </p>
        </section>
      )}

      <footer className="site-footer">
        <span>维修网点目录 · 静态发布可重建 · 两版资料分版维护</span>
      </footer>
    </main>
  );
}
