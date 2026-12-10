# 维修网点目录 · 双版静态发布 + 值班验收/离线查错（React + TypeScript + Vite）

居民扫描柜台二维码查询维修网点的接单（营业）时间。本工程交付：

- **维修网点目录**：React 19 + TypeScript + Vite，含 4 个网点的地址、电话、营业表、柜台打印与二维码；
- **两个使用中的发行版可独立重建的静态发布版**：`R1`（旧二维码印出版，时间冻结）与 `R2`（当前版，松桥网点已改为新时间）；
- **值班员入口**：总部 `/duty/` 值班台（登录后查看验收记录、浏览器内离线查错、资料计量、一键重跑验收）+ 命令行验收/查错工具；
- **分版维护资料包**：每版一个自包含离线包（sourcemap + 源码快照 + 值班台 + 零依赖本地服务器），偏远柜台只领走一版即可在断网时独立定位该版报错；
- **发布验收记录、资料量计量、旧版更正重领清单、两班次工单演练**等实际产物（见 `reports/` 与 `corrections/`）；
- **跨电脑离线诊断交接（feature-3）**：针对“同一工单在发布机打开正确行、换电脑却打开另一份同名文件”的事故，新增**逻辑路径 + 源码 SHA-256 + 语句台账**的跨电脑交接协议——首班 R1 完整包、续班 R2 仅诊断包+新增/改动源码增量、两处值班点定位一致、同名错版替换明确判「位置无法核实」、移动/搬迁/移包后行为可核实；`npm run handoff:accept` 一键跑完两轮 38 项断言（含两轮各自的公开零私有字节检查）与题目 fixture 9 项对拍（详见第 10 节与 `handoff/README.md`）；
- **一键启动的 Dockerfile / docker-compose.yml**（含 `handoff` profile 可在容器内跑交接验收）。

题目附件 `fixture.zip` 仅作为事故复现与口径参考（其中的样本站点/映射在本任务容器外的 `/tmp/fixture-reference`），本工程不依赖该附件，全部源码与产物在本仓库内重建。

---

## 1. 场景与版次规则（对应题目叙述）

| 入口 | URL（本机） | 服务版次 | 说明 |
| --- | --- | --- | --- |
| 根路径 | http://127.0.0.1:8080/ | **R2 当前版** | 迁移到新静态托管平台后的首页 |
| 目录前缀 | http://127.0.0.1:8080/directory/ | **R2 当前版** | 带 `/directory/` 前缀的迁移入口（自包含副本） |
| 旧二维码 | http://127.0.0.1:8080/R1/ | **R1 旧印出版** | 柜台旧二维码 `…/R1/#/store/<网点>`，按印出时版次服务 |
| 当前版次入口 | http://127.0.0.1:8080/R2/ | **R2 当前版** | 当前打印发行包二维码入口 |

- 居民在任意入口都可：浏览目录 → 进入网点查看**地址** → 点击「查看营业时间」打开**营业表** → 「返回目录」。网点深链使用哈希路由（`#/store/<id>`），任意静态托管平台无需 SPA 回退。
- **一家门店营业表变更**：松桥网点 R1 为 `周一至周五 09:00–17:00`（印出时版次，旧二维码永远看到它），R2 为 `周一至周五 10:00–18:00`（当前目录显示新时间）。两版其余网点时间一致。
- **事故修复口径**：公开站点 `site/` 中**不含任何 `.map`、`.ts/.tsx` 源码与 `sourceMappingURL` 引用**（构建时 `sourcemap: 'hidden'`，映射只进入维护包）；fixture 中 `/R1/archive/*.js.json`（含 sourcesContent 的调试映射）与 `/R2/community-notes.txt`（私有交接备注）这类“访客可取得的内部资料”在本交付中对应路径全部 404，`/maintenance/`、`/packs/` 在总部服务器上匿名访问返回 401。
- **查错不再指错文件**：每条浏览器报错的故障回执都带 `release` 与错误消息中的 `[R1]`/`[R2]` 标识；查错核心只按堆栈里的产物 chunk 文件名选择**同版次** sourcemap。拿 R2 资料查 R1 报错会明确返回「版次不匹配，请领用 R1 维护包」（CLI 退出码 2），绝不会映射到不相干文件。

## 2. 目录结构

```
.
├── src/
│   ├── catalog/query.ts          # 两版共有的查询模块：版次识别、入口判定、哈希路由、QR 载荷、回执
│   ├── catalog/...               # 网点资料来自 data/outlets.json
│   ├── releases/r1/hours.ts      # R1 专属营业表（诊断 throw 在第 16 行）
│   ├── releases/r2/hours.ts      # R2 专属营业表（诊断 throw 在第 15 行）
│   ├── print/hours.ts           # 两版共有柜台打印模块（跨版同内容 chunk）
│   ├── App.tsx / main.tsx / style.css   # 居民目录（React）
│   ├── duty/                    # 值班台 React 应用（查错/验收记录/资料计量）
│   └── shared/lookup-core.mjs    # 浏览器/Node 共用的 sourcemap 解析核心（纯逻辑）
├── data/
│   ├── outlets.json             # 两版共有网点资料（4 个网点）
│   ├── edition-hours.json       # 两版营业表主数据
│   ├── generated/edition-hours-r1|r2.json  # 构建期按版派生的单表（别名注入）
│   └── r1-correction.json       # 旧版青石桥网点更正演练定义
├── scripts/
│   ├── qr.mjs                   # 生成 20 个二维码载荷、内嵌 QR 模块、dispatch 打印包、qr-manifest
│   ├── gen-edition-data.mjs     # 派生每版专属营业表 JSON
│   ├── build-releases.mjs       # 两版独立 Vite 构建 + 部署（支持 --only R1|R2）
│   ├── deploy-site.mjs          # 组装 site/ 四个自包含入口副本 + 公开包安全扫描
│   ├── build-packs.mjs          # 组装 maintenance/R1|R2 与 packs/repair-maintenance-R1|R2
│   ├── acceptance.mjs           # 发布验收：Playwright 全入口流程 + 报错捕获定位 + 泄露检查 + 值班/离线包 UI
│   ├── lookup.mjs               # 命令行离线查错
│   ├── pack-io.mjs / browser.mjs / serve-pack.mjs / server.mjs
│   ├── correct-r1.mjs           # 旧版单网点更正：隔离补丁构建 + 重领清单 + 浏览器回归 + R2 隔离
│   ├── shift-drill.mjs          # 连续同版 / 两版交错两种班次工单演练
│   ├── measure.mjs              # 资料量计量 → reports/material-bytes.json + material-accounting.md
│   ├── finalize-packs.mjs       # 报告入包 + SHA256SUMS + tar.gz
│   ├── check-duty-materials.mjs # 浏览器验证值班台资料计量页
│   └── verify-all.mjs           # 一键全量流水线（npm run verify）
├── duty.html / index.html / vite.config.ts / duty.vite.config.ts / tsconfig.json
├── site/                        # 公开静态发布（构建产物，可直接托管；零源码/零映射）
│   ├── index.html + assets/     # R2 @ /
│   ├── directory/               # R2 @ /directory/
│   ├── R1/                      # R1 @ /R1/（旧二维码）
│   ├── R2/                      # R2 @ /R2/
│   └── dispatch/                # 服务车/柜台打印发行包（含二维码 PNG/SVG、图例、打印页）
├── duty-dist/                   # 值班台构建（总部 /duty/ 与每个离线包共用）
├── maintenance/R1|R2/           # 总部留存的两版维护资料（maps/、src/、data/、pack-manifest.json、errors/）
├── packs/
│   ├── repair-maintenance-R1/   # R1 单版离线包（目录，可直接领走）
│   ├── repair-maintenance-R2/   # R2 单版离线包
│   ├── repair-maintenance-R1.tar.gz / -R2.tar.gz
├── corrections/R1-qingshi/      # 旧版更正增量：refetch-manifest.json、REFETCH.md、delta/、更新包验证副本
├── handoff/                     # 跨电脑离线诊断交接：零依赖核心/CLI、两轮演练、公开审计、fixture 对拍、协议文档
├── handoff-lab/                 # 交接样本实验室：v1/v2 冻结源码快照（两处同名 hours.ts）、wrong 错版、Vite 配置、真实工单捕获
├── handoff-dist/                # 交接产物：R1-diagnostic、R2-diagnostic、handoff-R1-full（首班包）、handoff-R2-delta（续班增量包）、tar.gz、build-manifest
├── reports/                     # 全部验收/计量/演练记录与真实报错工单
│   └── handoff/                 # 两轮验收 acceptance.json/交接验收报告.md、byte-accounting.json、fixture-conformance.json、public-audit.json、tickets/、meters/
├── Dockerfile / docker-compose.yml / .dockerignore
└── package.json
```

## 3. 本地启动（开发/演示）

环境：Node.js 22（本任务容器固定入口 `/opt/node-22/bin/node`、npm 10.9）；构建仅需 npm 依赖。
浏览器自动化验收需要 Chromium（脚本会自动探测 `PLAYWRIGHT_EXECUTABLE_PATH`、Playwright 缓存与系统 Chromium；本环境已用 Playwright 1.65.1 + Chromium 131 headless shell 实测）。

```sh
# 1) 安装依赖（已配置 npmmirror；本仓库自带 .npmrc）
npm install            # 如在受限环境，可加 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1，验收时改用已有 Chromium

# 2) 构建全部交付物（二维码 → R1/R2 构建 → site 部署 → 值班台 → 分版维护包）
npm run build:all

# 3) 启动总部服务器（公开站点 + 值班台 + 鉴权维护资料）
npm start              # 默认 127.0.0.1:8080，可用 PORT/HOST 覆盖
```

打开：

- 居民目录：<http://127.0.0.1:8080/>（R2 当前版）
- 目录前缀入口：<http://127.0.0.1:8080/directory/>
- 旧二维码版：<http://127.0.0.1:8080/R1/>（松桥网点旧时间 09:00–17:00）
- 值班台：<http://127.0.0.1:8080/duty/>

**测试账号（值班员）**：用户名 `duty`，密码 `duty123`
（可用环境变量 `DUTY_USER` / `DUTY_PASS` 覆盖；居民页面无需登录。）

开发模式（热更新）：`npm run dev`（目录）或 `npm run dev:duty`（值班台）。
类型检查：`npm run typecheck`。

## 4. 值班员的两个入口

### 4.1 总部值班台（浏览器）

`/duty/` 登录后三个页签：

1. **离线查错**：粘贴故障回执 JSON 或浏览器堆栈，或点「填充 R1/R2 真实工单」，选择版次（默认自动识别），点「定位源码模块与行号」。总部模式由服务器用 `maintenance/` 两版映射解析；结果显示 `src/releases/r1/hours.ts:16` 这样的模块:行、源码行片段、逐帧映射；版次不匹配时给出明确告警。
2. **发布验收记录**：展示 `reports/acceptance-report.json` 的结论——每个发行版的全部可用入口、HTTP、流程断言、实际字节、两条报错定位、泄露检查、值班台/离线包浏览器验证；点「重新运行发布验收」会调用 `POST /api/accept`，由服务器驱动 Chromium 重跑完整验收并刷新记录（实测接口 26s 返回 `ACCEPTANCE_PASS`）。
3. **资料量与更正**：单版领用字节、总部两版总量、分类明细、R1 更正重领清单与 R2 隔离结论、两种班次演练结果。

### 4.2 柜台单版离线查错（断网可用）

偏远柜台只领走一版资料（例如 `packs/repair-maintenance-R1.tar.gz`，或直接拷贝 `packs/repair-maintenance-R1/` 目录），收到后**不需要总部、不需要 npm install**：

```sh
tar xzf repair-maintenance-R1.tar.gz
cd repair-maintenance-R1
node serve-pack.mjs . 8811        # 零依赖；没有 Node 也可用 python3 -m http.server 8811
# 浏览器打开 http://127.0.0.1:8811/
# → 自动识别为“离线维护包 · R1” → 「填充 R1 真实工单」→「定位源码模块与行号」
```

离线包内的值班台在浏览器本地读取 `maps/*.map` 完成解析（不发起任何外部请求）。验收已用真实 Chromium 验证：R1 包独立定位 `src/releases/r1/hours.ts:16` 成功；把 R2 工单粘进 R1 包会被版次隔离拦截。

命令行等价入口（总部/值班机）：

```sh
node scripts/lookup.mjs --pack packs/repair-maintenance-R1 --error reports/errors/R1-error.json
# 定位成功：src/releases/r1/hours.ts:16（产物帧 hours-BzywsOJ-.js）
#   源码行：throw new Error(`[R1] Directory schedule unavailable ...`);
#   逐帧：hours-BzywsOJ-.js:1:376 -> src/releases/r1/hours.ts:16
#         index-1xexiUjG.js:49:50983 -> src/App.tsx:62

node scripts/lookup.mjs --hq --error reports/errors/R2-error.json   # 总部两版合并映射
node scripts/lookup.mjs --pack packs/repair-maintenance-R2 --error reports/errors/R1-error.json
# 版次不匹配：报错属于 R1，当前维护资料是 R2；请领用 R1 版维护包后再查。（退出码 2）
```

## 5. 验证方式与实际结果（本环境均已实际执行）

一键全量验证（重新构建 + 启动服务器 + 全部检查，约 1–3 分钟）：

```sh
npm run verify
```

该命令在本任务容器（Node v22.14.0、Playwright Chromium 131.0.6778.33、Linux）实际运行，**7 个阶段全部 PASS、退出码 0**：

| 阶段 | 结果 |
| --- | --- |
| 构建两版发布 + 值班台 + 维护包 | PASS |
| 发布验收（20 个 QR/入口真实浏览器流程 + 2 条报错定位 + 泄露探测 + 总部/离线包 UI） | PASS `ACCEPTANCE_PASS` |
| 旧版 R1 单网点更正演练（隔离补丁构建 + 重领清单 + 浏览器回归 + R2 隔离） | PASS |
| 两种班次工单演练（R1×3 连续；R1→R2→R1→R2 交错；R2×2） | PASS |
| 资料量计量 | PASS |
| 收尾打包（报告入包 + SHA256SUMS + tar.gz） | PASS |
| 值班台资料计量页浏览器断言 | PASS |

也可分步执行：

```sh
npm run build:all
npm start &                         # 或另开终端
npm run accept                      # 默认 http://127.0.0.1:8080；也可 --base http://127.0.0.1:8137
npm run correct-r1                 # 旧版更正演练
npm run shift-drill                # 班次演练
npm run measure                     # 资料量计量
npm run finalize-packs              # 报告入包 + 打包
node scripts/check-duty-materials.mjs --base http://127.0.0.1:8080
```

验收记录与证据：

- `reports/验收记录.md` / `reports/acceptance-report.json`：两个发行版各自的可用入口（R1 5 个、R2 15 个，含全部网点 QR 深链）、HTTP 状态、「地址→营业表（断言该版本文本）→打印→返回」流程、浏览器实际加载字节、两条报错的模块:行定位（R1 `src/releases/r1/hours.ts:16`、R2 `src/releases/r2/hours.ts:15`，maintenance 与单版包双路径均通过）、跨版防护、11 项泄露/防护探测、总部值班 UI 4 项与离线包 UI 3 项浏览器检查。
- `reports/errors/R1-error.json`、`R2-error.json`：真实 Chromium 中由 `?hoursError=1` 触发并捕获的故障回执（含 `[R#]` 标识与完整堆栈）。
- `reports/material-accounting.md` / `material-bytes.json`：资料量计量。
- `reports/correction-r1.json`、`corrections/R1-qingshi/REFETCH.md`：旧版更正演练与重领清单。
- `reports/shift-drill.json`：两种班次演练。
- `reports/final-pack-artifacts.json`、`reports/build-manifest.json`：最终包字节与公开包安全扫描。

> 说明：本任务容器内没有 Docker CLI/守护进程（`docker`/`podman` 均不可用），因此**未在本环境实际构建 Docker 镜像**；Dockerfile 基于 `node:22-bookworm-slim`，使用 npmmirror 源并安装 Playwright Chromium，其构建内执行的 `npm run build:all` 与本机直接执行的命令完全相同，后者已全部实测通过。

## 6. Docker 一键启动

```sh
docker compose up --build            # 启动 app：http://localhost:8080
```

- 居民入口：`http://localhost:8080/`、`/directory/`、`/R1/`、`/R2/`；值班台 `http://localhost:8080/duty/`，账号 `duty / duty123`（compose 中可用环境变量修改）。
- 可选容器内验收：`docker compose --profile acceptance run --rm acceptance`（对 app 服务跑 `scripts/acceptance.mjs`）。
- 可选容器内完整流水线：`docker compose --profile verify run --rm verify`（容器内重新构建并执行 `npm run verify`，含浏览器）。

## 7. 资料量与旧版更正（实测字节）

口径：单版领用量 = 该版离线维护包（maps 调试映射 + 源码/数据快照 + 值班台构建 + 查错工具 + 真实工单 + 说明/校验和）；总部总量 = `maintenance/R1` + `maintenance/R2`；更正重领 = 更正演练产出的增量清单。

| 项目 | 实测值 |
| --- | ---: |
| 柜台领走 R1 单版包（最终目录，41 文件，含随包记录） | **1,400,120 B**；`repair-maintenance-R1.tar.gz` **336,992 B** |
| 柜台领走 R2 单版包（最终目录，39 文件，含随包记录） | **1,421,835 B**；`repair-maintenance-R2.tar.gz` **339,053 B** |
| 总部同时留存两版 `maintenance/` 总量 | **2,227,315 B**（R1 1,100,525 + R2 1,126,790） |
| 两版共有查询模块源码 `src/catalog/query.ts` | 4,131 B（两版构建共用同一份；单版包为离线自包含各带一份快照与映射） |
| R1/R2 专属营业表源码 | 1,217 B / 1,111 B；派生单表数据 671 B / 617 B |
| 旧版 R1 更正青石桥一个网点（`09:00–16:30 → 09:00–17:00`）后柜台须重新领用 | **4 个文件 / 915,101 B**：新 R1 营业表 map 1,715 B、新 R1 入口 map 912,456 B、更正后营业表数据 671 B、清单更新说明 259 B |

更正演练同时证明：

- 保留旧哈希 map 后，**R1 原工单仍定位 `src/releases/r1/hours.ts:16`**；补丁版真实浏览器报错（新 chunk `hours-C70UbCM7.js`）经“新旧映射并存”的更新包同样定位到第 16 行；
- 演练前后 `maintenance/R2` 与 `packs/repair-maintenance-R2` 的全部文件 SHA-256 清单**完全一致**，R2 原工单仍定位 `src/releases/r2/hours.ts:15`——即“只更正旧版一个网点，另一版原工单仍可离线定位”；
- 总部两种班次（连续同版、两版交错）共 9 张工单全部定位成功。

## 8. 安全边界

- **公开交付包 `site/` 与访客可取得内容中，内部源码与调试映射字节为 0**：构建清单 `reports/build-manifest.json.securityScan` 记录 `mapFilesInSite=[]`、`sourceMappingUrlRefs=[]`、`internalSourceLikeFiles=[]`、`publicInternalSourceBytes=0`、`publicDebugMapBytes=0`；验收还对历史事故路径与 `*.map` 路径做了匿名 HTTP 探测（全部 404）。
- sourcemap 以 `hidden` 方式生成：公开 JS 不追加 `sourceMappingURL`，map 文件只写入 `.build/` → `maintenance/<版>/maps/` 与单版包。
- 总部服务器对 `/maintenance/`、`/packs/` 与查错/验收 API 启用 HttpOnly 会话 Cookie 登录门禁（默认 `duty/duty123`，仅用于隔离演示；生产请通过环境变量设置强口令并置于 HTTPS 之后）。
- 柜台离线包通过物理/受控分发获得，包内不含总部地址或凭据，纯本地解析。

## 9. 常用命令速查

```sh
npm run typecheck          # tsc --noEmit（已通过）
npm run dev                # 目录开发服务器
npm run build:all          # 全量构建交付物
npm run build:r1           # 仅独立重建 R1（不影响 site 下 R2 入口）
npm run build:r2           # 仅独立重建 R2
npm start                  # 总部服务器 :8080
npm run accept -- --base http://127.0.0.1:8080   # 发布验收
npm run verify             # 一键全量验证
node scripts/lookup.mjs --pack packs/repair-maintenance-R1 --error reports/errors/R1-error.json
node scripts/serve-pack.mjs packs/repair-maintenance-R1 8811   # 柜台离线包服务
# —— 跨电脑离线诊断交接（feature-3，详见第 10 节）——
npm run handoff:accept          # 一键：重建两版同名组件样本→真实工单→交接包→两轮37断言→fixture对拍→公开审计
npm run handoff:build           # 仅重建 handoff-dist/ 交接包与 reports/handoff/tickets/
npm run handoff:drill           # 仅跑两轮验收演练
npm run handoff:fixture         # 仅用 /task-input/fixture.zip 原始样本对拍
npm run handoff:audit           # 仅跑公开交付零私有字节审计
node handoff/handoff-lookup.mjs --pack handoff-dist/R1-diagnostic --source-root handoff-lab/v1 \
  --ticket reports/handoff/tickets/R1-hours.json --json   # 单工单离线定位（零依赖）
```

---

## 10. 跨电脑离线诊断交接（本题 feature-3 交付）

### 10.1 事故模型与解法

柜台把目录报错交给两处值班点：A 点用**发布时的工作目录**（原电脑，绝对路径天然可对）；B 点把收到的源码**解到本地任意位置**。题目样本 `fixture.zip` 中恰好有三份同名 `hours.ts`：R1 在用的 `src/legacy/hours.ts`（throw 在第 5/10 行，视快照排版）、R2 新增的 `src/hours.ts`（第 2/7 行）、两版共有的 `src/print/hours.ts`（第 3/6 行）；而样本 sourcemap 的 `sources` 内嵌发布机绝对路径 `D:/claude-code-qa/output/prose-188/fixture/...`。于是同一条 R1 工单在原电脑指对 `legacy/hours.ts`，换电脑后按 basename 可能打开 `src/hours.ts`；原件若被同名错版替换，普通工具仍会“自信地”给出错误行号。

本工程在既有双版目录之外，新增一套**与绝对路径无关、可内容核实、可增量交班**的交接协议（实现见 `handoff/`，协议手册见 `handoff/README.md`）：

- **逻辑路径**（仓库相对 POSIX 路径，构建期从 map.sources 剥离绝对前缀）+ **源码原始字节 SHA-256**（口径与题目样本 `sources.json` 一致，已实测）+ **语句台账**（每张真实工单的 `路径:行:列 + 确切语句 + 文件哈希 + 产物帧`，构建期用 `source-map` 库与内置零依赖 VLQ 解码器三路对拍）。
- 工作站查错时先映射堆栈，再**强制核对本地源码哈希**：一致 → `VERIFIED`；常规路径缺失但按哈希在任意子目录找回被移动文件 → `VERIFIED_RELOCATED`；常规路径被同名错版占据/指纹不符 → `UNVERIFIABLE`（退出码 3）并明确输出**「位置无法核实」**，绝不按文件名猜行号；缺对应版次包 → `MATERIAL_MISSING`（退出码 2）。
- 查错工具与核心只依赖 Node 内置模块，随首班包 `tool/` 分发，**工作站断网即可运行**；两轮演练的查错子进程还注入 `handoff/offline-guard.cjs` 禁止任何网络调用。

### 10.2 样本与两版资料

`handoff-lab/` 是按题目样本拓扑重建、并为交班增量设计的可重建实验室（React 19 + TS + Vite，复用本仓库依赖与 Playwright Chromium）：

- `handoff-lab/v1/`：第一版完整源码快照，营业表走 `src/legacy/hours.ts`（R1 旧时间 09:00–17:00，throw 语句 `[R1] legacy business hours unavailable` 在第 10 行），含共有 `src/print/hours.ts`（第 6 行）。
- `handoff-lab/v2/`：第二版快照，营业表改走**新增同名组件** `src/hours.ts`（R2 时间 10:00–18:00，throw 在第 7 行），`App.tsx` 动态导入切换；`legacy/hours.ts`、`print/hours.ts`、`main.tsx`、`style.css`、`index.html` 与 V1 **字节一致**。
- 4 张工单（`R1-hours/R1-print/R2-hours/R2-print`）由真实 Chromium 打开构建产物、点击按钮、捕获 `console.error` 中的真实堆栈得到（`reports/handoff/tickets/`，含浏览器实际取得文件清单）。
- 交接包：`handoff-dist/handoff-R1-full/`（首班：R1 诊断包 + R1 完整源码 `source/` + 零依赖工具）与 `handoff-dist/handoff-R2-delta/`（续班：R2 诊断包 + **仅** `source-delta/src/hours.ts`（新增）与 `source-delta/src/App.tsx`（改动）；5 个未改动文件不携带）。

### 10.3 两轮验收（`npm run handoff:accept`，本环境已实际执行，drill 38/38 + fixture 9/9 PASS，退出码 0）

演练在 `.handoff-run/` 中模拟两台值班点（沙箱每次重建）：

- **值班点 A（发布机）**：使用 `handoff-lab/v1|v2` 的冻结副本作为发布时工作目录，对每张工单给出参考定位。
- **值班点 B（新工作站）**：首班把 R1 完整包拷入含中文/空格的任意路径 `…/值班工作站B/首接旧版-任意目录 2026/`，把 `source/` 解到 `…/解包源码/r1-source`，用包内 `tool/handoff-lookup.mjs` 断网查错。

**第一轮 · 新电脑首接旧版**：R1 两张工单在 A/B 两点均定位 `src/legacy/hours.ts:10` 与 `src/print/hours.ts:6`（确切语句逐字一致）；整套资料 `rename` 搬迁到 `…/搬迁后工作站-9f3a/异地任意目录-交接点/` 后重查仍正确；用 `handoff-lab/wrong/hours.wrong-r1.ts`（候选 R3 同名错版，哈希 `0ac29440…`）覆盖 `src/legacy/hours.ts`（台账期望 `5f88f61f…`）→ `UNVERIFIABLE`「位置无法核实」（退出码 3），而同轮 `R1-print` 仍 VERIFIED；恢复原件后哈希复原、重新定位正确。

**第二轮 · 已有旧版的电脑接第二版**：接收 R2 增量包并逐文件叠加（合并后源码根同时存在 `src/legacy/hours.ts` 与 `src/hours.ts` 两份同名营业表）；R2 两张续班工单定位 `src/hours.ts:7`、`src/print/hours.ts:6`，与 A 点一致；随后按 **R1-hours → R2-hours → R1-print → R2-print** 交错处理两版各两张工单，四张全部 VERIFIED、同名组件零串档（产物帧分别为 `hours-CitSc2zF.js`、`hours-C03j1Os5.js`、`hours-BY84X5bC.js`×2）；用河口错版 `hours.wrong-r2.ts`（哈希 `75e10efb…`）替换 `src/hours.ts`（期望 `91bb533f…`）→ R2 判 `UNVERIFIABLE`，同轮 R1 工单仍正确；恢复后通过；把 R2 诊断包整体移到 `point-B/removed-materials/` → R1 工单不受影响，R2 得到 `MATERIAL_MISSING`（退出码 2，提示重新领用），移回后恢复；**最后把仍在使用的 `src/legacy/hours.ts` 移动为 `src/_relocated-by-drill/legacy-hours.moved.ts`** → 常规路径缺失，工具按 SHA-256 找回并判 `VERIFIED_RELOCATED`，逻辑语句仍是 `src/legacy/hours.ts:10`。

**公开交付零私有字节**：`handoff/public-audit.mjs` 扫描 `site/` 与 `duty-dist/`（无 `.map/.ts/.tsx`、无 `sourceMappingURL` 指令、无 handoff 标记/绝对路径），并启动总部服务器匿名实测 10 条路径（`/`、`/directory/`、`/R1/`、`/R2/`、`/duty/` 200；`/handoff-dist/…`、`/reports/handoff/…`、`/handoff-lab/…` 全部 404；`/maintenance/R1/sources.json` 401），再把公开 HTML 引用的 10 个 JS/CSS 资产逐一真实下载扫描——**进入公开交付的诊断资料与工作站本地路径字节数 = 0**。交接/报告目录不被 `scripts/server.mjs` 路由，`.handoff-run/`、`.handoff-build/` 已加入 `.gitignore`/`.dockerignore`。

**题目原始附件对拍**（`reports/handoff/fixture-conformance.json`，9/9 PASS）：解压 `/task-input/fixture.zip`，用真实 Chromium 打开 `samples/public/R1/` 与根入口的 `?hoursError=1` 捕获原始堆栈（`hours-BcqPpG9Y.js:1:54`、`hours-DnnVNkZa.js:1:26`），用本核心解析其 `samples/maintenance/R{1,2}` 地图：R1 → `src/legacy/hours.ts:5`、R2 → `src/hours.ts:2`，内嵌 `D:/claude-code-qa/…` 绝对路径被正确剥离；列出三份同名 `hours.ts`（throw 行 2/5/3、哈希互异）证明 basename 陷阱；再用 fixture 自己的 `src/hours.ts` 覆盖副本 `src/legacy/hours.ts` → `UNVERIFIABLE`；并 HTTP 复现样本中访客可取得的历史泄露向量（`/R1/archive/hours-BcqPpG9Y.js.json` 含绝对路径与 sourcesContent、`/R2/community-notes.txt` 私有备注）作为本交付公开边界的对照。

### 10.4 资料量实测（2026-12-10 本容器，Node v22.14.0）

两次交班**携带**字节（目录递归口径；tar.gz 为分发压缩包）：

| 交班 | 内容 | 目录字节 | 文件数 | tar.gz 字节 |
| --- | --- | ---: | ---: | ---: |
| 首班（新电脑首接旧版 R1） | R1 诊断包 + R1 完整源码 + 零依赖工具 | 931,129 | 18 | 218,395 |
| 续班（已有 R1 接第二版 R2） | R2 诊断包 + 2 个新增/改动源码 | 898,135 | 12 | 207,386 |
| **两次合计** | | **1,829,264 B（≈1.74 MiB）** | 30 | **425,781 B（≈416 KiB）** |

定位时**实际读取**资料量（工作站查错子进程 `ReadMeter` 逐文件计量，每次查错独立进程；大头是堆栈第二帧引用的入口 sourcemap ≈ 881 KB，营业表小 map 仅约 0.9 KB）：

| 阶段 | 读取字节 |
| --- | ---: |
| 首班交接定位（R1 两张工单） | 1,790,316 B |
| 续班交接定位（R2 两张工单） | 1,791,698 B |
| 交错定位（R1h→R2h→R1p→R2p 四次） | 3,606,976 B |

逐工单/逐文件计量见 `reports/handoff/meters/` 与 `reports/handoff/byte-accounting.json`；全部断言与证据见 `reports/handoff/acceptance.json`、`reports/handoff/交接验收报告.md`、`reports/handoff/public-audit.json`、`reports/handoff/fixture-conformance.json`。

> 说明：工单含捕获时刻与临时端口，重跑 `npm run handoff:accept` 时 tar/读取字节可能有个位级波动，结论与定位语句不变；报告文件随每次验收重新生成。

### 10.5 复现方式与容器

```sh
npm install            # 已配置 npmmirror；Playwright Chromium 本环境已在 ~/.cache/ms-playwright
npm run handoff:accept # 约 1–3 分钟；末尾打印 [drill] 38/38 与 [fixture] PASS，退出码 0
```

容器（本任务容器内无 Docker CLI，未实际构建镜像；Dockerfile 已含 Node 依赖与 Playwright Chromium，compose 新增 `handoff` profile）：

```sh
docker compose --profile handoff run --rm handoff   # 容器内执行同一验收链（fixture 缺失自动 skip）
```

居民侧不受影响：`npm start` 后 <http://127.0.0.1:8080/>、`/directory/`、`/R1/`、`/R2/` 照常浏览门店与营业表；值班台 `http://127.0.0.1:8080/duty/`（`duty / duty123`）仍提供原有验收记录与在线查错。
