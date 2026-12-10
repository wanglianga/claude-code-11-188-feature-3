import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  createMapIndex,
  resolveWithIndex,
  formatLocation,
  detectReleaseInText,
  type LookupResult,
  type MapEntry,
} from "./lookup-bridge";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyRecord = Record<string, any>;

interface PackManifest extends AnyRecord {
  pack: string;
  release: "R1" | "R2";
  chunks: Array<{ kind: string; module?: string; mapFile: string; jsChunk?: string }>;
}

interface SampleError {
  id: string;
  release: "R1" | "R2";
  text: string;
}

type Mode =
  | { kind: "detecting" }
  | { kind: "hq"; authenticated: boolean; user: string | null }
  | { kind: "pack"; manifest: PackManifest };

type Tab = "lookup" | "acceptance" | "materials";

async function fetchJson(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: any }> {
  try {
    const res = await fetch(url, { credentials: "same-origin", ...init });
    let data: any = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { ok: res.ok, status: res.status, data };
  } catch (error) {
    return { ok: false, status: 0, data: { error: String((error as Error)?.message ?? error) } };
  }
}

function formatBytes(bytes: number | undefined | null): string {
  if (bytes == null || Number.isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function DutyApp() {
  const [mode, setMode] = useState<Mode>({ kind: "detecting" });
  const [tab, setTab] = useState<Tab>("lookup");

  // 查错状态
  const [input, setInput] = useState("");
  const [forcedRelease, setForcedRelease] = useState<"auto" | "R1" | "R2">("auto");
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [samples, setSamples] = useState<SampleError[]>([]);

  // 登录状态
  const [loginUser, setLoginUser] = useState("duty");
  const [loginPass, setLoginPass] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  // 报告状态
  const [state, setState] = useState<{
    report?: AnyRecord;
    materials?: AnyRecord;
    shift?: AnyRecord;
    correction?: AnyRecord;
    finalPack?: AnyRecord;
  }>({});
  const [runningAccept, setRunningAccept] = useState(false);
  const [acceptLog, setAcceptLog] = useState<string>("");

  // 识别运行模式：包根目录存在 pack-manifest.json => 单版离线包；否则为总部 /duty/。
  useEffect(() => {
    (async () => {
      const probe = await fetchJson("./pack-manifest.json");
      if (probe.ok && probe.data?.release) {
        setMode({ kind: "pack", manifest: probe.data as PackManifest });
      } else {
        const session = await fetchJson("/api/session");
        setMode({
          kind: "hq",
          authenticated: Boolean(session.data?.authenticated),
          user: session.data?.user ?? null,
        });
      }
    })();
  }, []);

  const isPack = mode.kind === "pack";

  const loadSamples = useCallback(async () => {
    if (mode.kind === "pack") {
      const manifest = mode.manifest;
      const list: SampleError[] = [];
      for (const rel of ["R1", "R2"] as const) {
        const probe = await fetchJson(`./errors/${rel}-error.json`);
        if (probe.ok && probe.data) {
          list.push({ id: `${rel}-hours-error`, release: rel, text: JSON.stringify(probe.data, null, 2) });
        }
      }
      // 包内通常只有本版；若命名不同则尝试 manifest 声明
      if (list.length === 0 && manifest) {
        const declared = (manifest as AnyRecord).sampleErrors as string[] | undefined;
        for (const path of declared ?? []) {
          const probe = await fetchJson(`./${path}`);
          if (probe.ok && probe.data) {
            const rel = detectReleaseInText(JSON.stringify(probe.data)) ?? manifest.release;
            list.push({ id: path, release: rel, text: JSON.stringify(probe.data, null, 2) });
          }
        }
      }
      setSamples(list);
    } else if (mode.kind === "hq" && mode.authenticated) {
      const res = await fetchJson("/api/sample-errors");
      if (res.ok && Array.isArray(res.data?.errors)) setSamples(res.data.errors as SampleError[]);
    }
  }, [mode]);

  useEffect(() => {
    if (mode.kind !== "detecting") void loadSamples();
  }, [mode, loadSamples]);

  const loadState = useCallback(async () => {
    if (mode.kind === "hq" && mode.authenticated) {
      const res = await fetchJson("/api/state");
      if (res.ok) setState(res.data ?? {});
      if (res.status === 401) setMode({ kind: "hq", authenticated: false, user: null });
    } else if (mode.kind === "pack") {
      const [report, materials, shift, correction, finalPack] = await Promise.all([
        fetchJson("./acceptance-report.json"),
        fetchJson("./material-bytes.json"),
        fetchJson("./shift-drill.json"),
        fetchJson("./correction-r1.json"),
        fetchJson("./final-pack-artifacts.json"),
      ]);
      setState({
        report: report.ok ? report.data : undefined,
        materials: materials.ok ? materials.data : undefined,
        shift: shift.ok ? shift.data : undefined,
        correction: correction.ok ? correction.data : undefined,
        finalPack: finalPack.ok ? finalPack.data : undefined,
      });
    }
  }, [mode]);

  useEffect(() => {
    if (tab === "acceptance" || tab === "materials") void loadState();
  }, [tab, loadState]);

  async function doLogin(event: FormEvent) {
    event.preventDefault();
    setLoginError(null);
    setLoggingIn(true);
    const res = await fetchJson("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: loginUser, password: loginPass }),
    });
    setLoggingIn(false);
    if (res.ok && res.data?.ok) {
      setMode({ kind: "hq", authenticated: true, user: res.data.user ?? loginUser });
    } else {
      setLoginError(res.data?.error ?? "登录失败，请检查值班账号");
    }
  }

  async function doLogout() {
    await fetchJson("/api/logout", { method: "POST" });
    setMode({ kind: "hq", authenticated: false, user: null });
  }

  async function runLookup() {
    setLooking(true);
    setLookupError(null);
    setLookupResult(null);
    try {
      if (mode.kind === "hq") {
        const res = await fetchJson("/api/lookup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: input, release: forcedRelease }),
        });
        if (res.status === 401) {
          setMode({ kind: "hq", authenticated: false, user: null });
          setLookupError("登录已过期，请重新登录");
          return;
        }
        if (!res.ok) {
          setLookupError(res.data?.error ?? "服务端查错失败");
          return;
        }
        setLookupResult(res.data.result as LookupResult);
      } else if (mode.kind === "pack") {
        const manifest = mode.manifest;
        const entries: MapEntry[] = [];
        for (const chunk of manifest.chunks ?? []) {
          const mapRes = await fetchJson(`./${chunk.mapFile}`);
          if (mapRes.ok && mapRes.data) {
            entries.push({ mapFileName: chunk.mapFile.split("/").pop(), chunkFile: chunk.jsChunk, map: mapRes.data });
          }
        }
        const index = await createMapIndex(entries);
        const effectiveText = input;
        const result = resolveWithIndex(effectiveText, index, { packRelease: manifest.release });
        setLookupResult(result);
      }
    } catch (error) {
      setLookupError(String((error as Error)?.stack ?? error));
    } finally {
      setLooking(false);
    }
  }

  async function runAcceptance() {
    setRunningAccept(true);
    setAcceptLog("验收已启动（Playwright 将驱动 Chromium 遍历全部公开入口并捕获两条真实报错）……");
    const res = await fetchJson("/api/accept", { method: "POST" });
    setRunningAccept(false);
    if (res.ok && res.data?.report) {
      setState((s) => ({ ...s, report: res.data.report }));
      setAcceptLog(res.data.log ? String(res.data.log).slice(-4000) : "验收完成，报告已刷新。");
      setTab("acceptance");
    } else {
      setAcceptLog(`验收执行失败：${res.data?.error ?? res.status}\n${res.data?.log ?? ""}`.slice(-4000));
    }
  }

  const detectedRelease = useMemo(() => detectReleaseInText(input), [input]);

  if (mode.kind === "detecting") {
    return <div className="duty-loading">正在识别值班台运行模式…</div>;
  }

  // 总部模式未登录：登录卡片
  if (mode.kind === "hq" && !mode.authenticated) {
    return (
      <main className="duty-page login-page">
        <form className="login-card" data-testid="duty-login" onSubmit={doLogin}>
          <h1>维修网点值班台</h1>
          <p className="login-sub">发布验收 · 离线查错（总部入口）</p>
          <label>
            值班账号
            <input data-testid="login-user" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} autoComplete="username" />
          </label>
          <label>
            密码
            <input data-testid="login-pass" type="password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} autoComplete="current-password" />
          </label>
          {loginError && <p className="login-error" data-testid="login-error">{loginError}</p>}
          <button className="duty-btn duty-btn-primary" data-testid="login-submit" type="submit" disabled={loggingIn}>
            {loggingIn ? "登录中…" : "登录"}
          </button>
          <p className="login-hint">演示测试账号：duty / duty123（由 Docker 或服务器环境变量覆盖）</p>
        </form>
      </main>
    );
  }

  const report = state.report;
  const materials = state.materials;

  return (
    <main className="duty-page" data-testid="duty-app">
      <header className="duty-header">
        <div>
          <h1>维修网点值班台</h1>
          <p className="duty-sub">两版目录发布验收 · 带发行标识报错的源码定位 · 分版离线维护</p>
        </div>
        <div className="duty-header-right">
          <span
            className={`mode-badge ${isPack ? "mode-pack" : "mode-hq"}`}
            data-testid="duty-mode"
          >
            {isPack ? `离线维护包 · ${(mode as { kind: "pack"; manifest: PackManifest }).manifest.release}` : `总部在线 · ${(mode as { kind: "hq"; user: string | null }).user}`}
          </span>
          {mode.kind === "hq" && (
            <button className="duty-btn duty-btn-ghost" onClick={doLogout}>
              退出
            </button>
          )}
        </div>
      </header>

      <nav className="duty-tabs">
        <button className={tab === "lookup" ? "tab active" : "tab"} data-testid="tab-lookup" onClick={() => setTab("lookup")}>
          离线查错
        </button>
        <button className={tab === "acceptance" ? "tab active" : "tab"} data-testid="tab-acceptance" onClick={() => setTab("acceptance")}>
          发布验收记录
        </button>
        <button className={tab === "materials" ? "tab active" : "tab"} data-testid="tab-materials" onClick={() => setTab("materials")}>
          资料量与更正
        </button>
      </nav>

      {tab === "lookup" && (
        <section className="duty-panel">
          <div className="lookup-toolbar">
            <label className="release-select">
              版次选择
              <select data-testid="lookup-release" value={forcedRelease} onChange={(e) => setForcedRelease(e.target.value as typeof forcedRelease)}>
                <option value="auto">自动识别（回执/[R#] 标识）</option>
                <option value="R1">R1 旧版</option>
                <option value="R2">R2 当前版</option>
              </select>
            </label>
            <div className="sample-buttons">
              {samples.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="duty-btn duty-btn-ghost"
                  data-testid={`sample-${s.release}`}
                  onClick={() => {
                    setInput(s.text);
                    setLookupResult(null);
                    setLookupError(null);
                    setForcedRelease("auto");
                  }}
                >
                  填充 {s.release} 真实工单
                </button>
              ))}
              {samples.length === 0 && <span className="muted">未找到本包/总部的示例工单（可先运行发布验收生成）</span>}
            </div>
          </div>

          <textarea
            className="lookup-input"
            data-testid="lookup-input"
            placeholder={"粘贴故障回执 JSON（含 release 与 stack）或浏览器控制台堆栈，例如：\nError: [R1] Directory schedule unavailable ...\n    at a (http://host/R1/assets/hours-xxxx.js:1:376)"}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            rows={10}
          />
          <div className="lookup-actions">
            <button className="duty-btn duty-btn-primary" data-testid="lookup-run" onClick={() => void runLookup()} disabled={looking || !input.trim()}>
              {looking ? "正在解析 sourcemap…" : "定位源码模块与行号"}
            </button>
            {detectedRelease && <span className="detected">识别到发行标识：<strong>{detectedRelease}</strong></span>}
          </div>

          {lookupError && (
            <div className="result-card result-error" data-testid="lookup-error">
              <pre>{lookupError}</pre>
            </div>
          )}

          {lookupResult && (
            <div className="result-card" data-testid="lookup-result">
              {lookupResult.releaseMismatch && (
                <p className="mismatch" data-testid="lookup-mismatch">
                  ⚠ {formatLocation(lookupResult)}
                </p>
              )}
              {lookupResult.resolved && lookupResult.primary && (
                <>
                  <p className="location-line" data-testid="lookup-location">
                    {lookupResult.primary.source}:{lookupResult.primary.line}
                    {lookupResult.primary.column ? `:${lookupResult.primary.column}` : ""}
                    <span className="location-chunk">（产物帧 {lookupResult.primaryChunk}）</span>
                  </p>
                  {lookupResult.primary.sourceLineText && (
                    <pre className="source-snippet">{lookupResult.primary.sourceLineText.trim()}</pre>
                  )}
                  <p className="location-verdict">{formatLocation(lookupResult)}</p>
                </>
              )}
              {!lookupResult.resolved && !lookupResult.releaseMismatch && (
                <p className="mismatch" data-testid="lookup-unresolved">{formatLocation(lookupResult)}</p>
              )}
              <details className="frame-details">
                <summary>逐帧映射（{lookupResult.frames.length} 帧）</summary>
                <table className="frame-table">
                  <thead>
                    <tr>
                      <th>产物帧</th>
                      <th>源码位置</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lookupResult.frames.map((f, i) => (
                      <tr key={i} className={f.mapped?.source?.startsWith("src/") ? "app-frame" : ""}>
                        <td>
                          {f.file}:{f.line}:{f.column}
                          {f.functionName ? ` （${f.functionName}）` : ""}
                        </td>
                        <td>{f.mapped ? `${f.mapped.source}:${f.mapped.line}:${f.mapped.column}` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </div>
          )}

          <p className="panel-note">
            查错只使用与报错版次匹配的维护映射；{isPack ? "当前为单版离线包，所有解析均在浏览器本地完成，不发起网络请求。" : "总部模式由服务器读取 maintenance/ 下两版映射；维护资料不对匿名访客开放。"}
          </p>
        </section>
      )}

      {tab === "acceptance" && (
        <section className="duty-panel">
          {mode.kind === "hq" && (
            <div className="accept-actions">
              <button className="duty-btn duty-btn-primary" data-testid="run-accept" onClick={() => void runAcceptance()} disabled={runningAccept}>
                {runningAccept ? "验收运行中（约 1 分钟）…" : "重新运行发布验收"}
              </button>
              <span className="muted">将重建检查所需的运行实例由服务器驱动 Playwright/Chromium 执行</span>
            </div>
          )}
          {acceptLog && <pre className="accept-log" data-testid="accept-log">{acceptLog}</pre>}

          {!report && <p className="empty">尚无验收记录。{mode.kind === "hq" ? "点击上方按钮运行，或在终端执行 npm run accept。" : "离线包内未附带验收记录。"}</p>}

          {report && <AcceptanceReport report={report} />}
        </section>
      )}

      {tab === "materials" && (
        <section className="duty-panel">
          {!materials && <p className="empty">尚无资料计量报告，请先运行 npm run measure（或 npm run verify）。</p>}
          {materials && <MaterialsReport materials={materials} correction={state.correction} shift={state.shift} finalPack={state.finalPack} />}
        </section>
      )}

      <footer className="duty-footer">
        维修网点目录值班台 · 公开站点零内部源码/零调试映射 · 维护资料按版分离、可离线查错
      </footer>
    </main>
  );
}

function AcceptanceReport({ report }: { report: AnyRecord }) {
  const overallPass = report.overallPass === true || report.verdict === "PASS";
  return (
    <div className="report">
      <div className={`verdict-banner ${overallPass ? "verdict-pass" : "verdict-fail"}`} data-testid="acceptance-verdict">
        {overallPass ? "ACCEPTANCE_PASS · 两个发行版全部入口流程通过" : "ACCEPTANCE_FAIL · 存在未通过项，该次发布不得验收"}
      </div>
      <p className="report-meta">生成时间：{report.generatedAt ?? "—"} · 基准地址：{report.baseUrl ?? "—"}</p>

      {Array.isArray(report.releases) &&
        report.releases.map((rel: AnyRecord) => (
          <div className="report-release" key={rel.release} data-testid={`release-report-${rel.release}`}>
            <h3>
              发行版 {rel.release}
              <span className={`mini-verdict ${rel.pass ? "pass" : "fail"}`}>{rel.pass ? "PASS" : "FAIL"}</span>
            </h3>
            <table className="entry-table">
              <thead>
                <tr>
                  <th>可用入口</th>
                  <th>类型</th>
                  <th>HTTP</th>
                  <th>流程（地址→营业表→返回）</th>
                  <th>实际加载字节</th>
                  <th>结果</th>
                </tr>
              </thead>
              <tbody>
                {(rel.entries ?? []).map((e: AnyRecord, i: number) => (
                  <tr key={i} className={e.pass ? "" : "row-fail"}>
                    <td className="mono">{e.url}</td>
                    <td>{e.kind}</td>
                    <td>{e.httpStatus ?? "—"}</td>
                    <td>{e.flowSummary ?? (e.pass ? "通过" : "失败")}</td>
                    <td>{formatBytes(e.loadedBytes ?? e.entryBytes)}</td>
                    <td>{e.pass ? "✅" : "❌ " + (e.error ?? "")}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <h4>安全扫描（公开交付包）</h4>
            <ul className="check-list">
              <li>站点内 .map 文件：{rel.security?.mapFilesInSite?.length ?? 0} 个；调试映射字节：{formatBytes(rel.security?.publicDebugMapBytes)}</li>
              <li>sourceMappingURL 引用：{rel.security?.sourceMappingUrlRefs?.length ?? 0} 处；内部源码类文件：{rel.security?.internalSourceLikeFiles?.length ?? 0} 个</li>
              <li>匿名访问维护资料路径：{JSON.stringify(rel.security?.protectedProbes ?? [])}</li>
            </ul>

            <h4>真实报错离线定位</h4>
            <table className="entry-table">
              <thead>
                <tr>
                  <th>工单</th>
                  <th>报错标识</th>
                  <th>定位模块:行</th>
                  <th>使用维护包</th>
                  <th>结果</th>
                </tr>
              </thead>
              <tbody>
                {(rel.lookups ?? []).map((l: AnyRecord, i: number) => (
                  <tr key={i} className={l.pass ? "" : "row-fail"}>
                    <td className="mono">{l.errorId}</td>
                    <td>{l.errorRelease}</td>
                    <td className="mono">{l.location ?? "—"}</td>
                    <td>{l.pack}</td>
                    <td>{l.pass ? "✅" : "❌ " + (l.reason ?? "")}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            {rel.dutyUiChecks && (
              <>
                <h4>值班入口浏览器验证</h4>
                <ul className="check-list">
                  {(rel.dutyUiChecks as AnyRecord[]).map((c, i) => (
                    <li key={i} className={c.pass ? "" : "row-fail"}>
                      {c.name}：{c.pass ? "通过" : `失败（${c.detail ?? ""}）`}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ))}

      {report.leakChecks && (
        <>
          <h3>访客可取得内容检查</h3>
          <table className="entry-table">
            <thead>
              <tr><th>探测路径</th><th>状态</th><th>字节</th><th>结论</th></tr>
            </thead>
            <tbody>
              {(report.leakChecks as AnyRecord[]).map((c, i) => (
                <tr key={i} className={c.expected ? "" : "row-fail"}>
                  <td className="mono">{c.path}</td>
                  <td>{c.status}</td>
                  <td>{formatBytes(c.bytes)}</td>
                  <td>{c.expected ? "不可取得/已防护" : "异常"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

function MaterialsReport({ materials, correction, shift, finalPack }: { materials: AnyRecord; correction?: AnyRecord; shift?: AnyRecord; finalPack?: AnyRecord }) {
  const packs = materials.packs ?? [];
  const hqTotal = materials.hq?.totalBytes ?? materials.hqTotalBytes;
  const hqTarTotal = materials.hq?.twoTarGzTotalBytes ?? materials.hqTarTotalBytes;
  const sharedQueryPath = materials.sharedModules?.queryModule?.path ?? materials.sharedQuery?.source;
  const sharedQueryBytes = materials.sharedModules?.queryModule?.bytes ?? materials.sharedQuery?.bytes;
  const tarBytesFor = (release: string, pack: AnyRecord) =>
    pack.packTarBytes ?? finalPack?.artifacts?.find((a: AnyRecord) => a.release === release)?.tarBytes;
  return (
    <div className="report materials-report">
      <div className="material-cards">
        {packs.map((p: AnyRecord) => (
          <div className="material-card" key={p.release}>
            <h3>柜台单版领用 · {p.release}</h3>
            <p className="material-big">{formatBytes(p.packDirBytes)}</p>
            <p className="muted">离线包目录（{p.fileCount} 个文件）；tar.gz 交付 {formatBytes(tarBytesFor(p.release, p))}</p>
            <table className="entry-table">
              <tbody>
                {(p.categories ?? []).map((c: AnyRecord, i: number) => (
                  <tr key={i}>
                    <td>{c.role}</td>
                    <td className="mono">{formatBytes(c.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
        <div className="material-card material-card-hq">
          <h3>总部同时留存两版总量</h3>
          <p className="material-big">{formatBytes(hqTotal)}</p>
          <p className="muted">maintenance/ 两版维护资料合计（R1 {formatBytes(materials.hq?.R1Bytes)} + R2 {formatBytes(materials.hq?.R2Bytes)}，含各自 maps、源码快照、清单）</p>
          <p className="muted">两个 tar.gz 分发包合计 {formatBytes(hqTarTotal)}</p>
          <p className="muted">两版共有查询模块源码 <span className="mono">{sharedQueryPath}</span> = {formatBytes(sharedQueryBytes)}（两版构建共用同一份）</p>
        </div>
      </div>

      {correction && (
        <div className="correction-box">
          <h3>旧版 R1 单网点更正 · 柜台须重新领用</h3>
          <p>工单 {correction.ticket}：{correction.outletName}（{correction.outletId}）{correction.field}：{correction.from} → {correction.to}</p>
          <p>重领内容合计 <strong>{formatBytes(correction.refetchTotalBytes)}</strong>（{correction.refetchFiles?.length ?? 0} 个变更文件）：</p>
          <table className="entry-table">
            <thead><tr><th>须重新领用文件</th><th>字节</th><th>原因</th></tr></thead>
            <tbody>
              {(correction.refetchFiles ?? []).map((f: AnyRecord, i: number) => (
                <tr key={i}><td className="mono">{f.path}</td><td>{formatBytes(f.bytes)}</td><td>{f.reason}</td></tr>
              ))}
            </tbody>
          </table>
          <p className={correction.r2Unaffected?.pass ? "check-ok" : "check-bad"}>
            R2 原工单隔离验证：{correction.r2Unaffected?.pass ? `通过（R2 包 SHA-256 不变，${correction.r2Unaffected.lookup}）` : "失败"}
          </p>
        </div>
      )}

      {shift && (
        <div className="shift-box">
          <h3>两种班次工单演练</h3>
          <table className="entry-table">
            <thead><tr><th>班次</th><th>工单顺序</th><th>定位结果</th><th>结论</th></tr></thead>
            <tbody>
              {(shift.schedules ?? []).map((s: AnyRecord, i: number) => (
                <tr key={i}>
                  <td>{s.name}</td>
                  <td className="mono">{(s.tickets ?? []).map((t: AnyRecord) => t.release).join(" → ")}</td>
                  <td className="mono">{(s.results ?? []).map((r: AnyRecord) => r.location).join("；")}</td>
                  <td>{s.pass ? "✅" : "❌"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
