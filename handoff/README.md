# 跨电脑离线诊断交接（Cross-PC Offline Diagnostic Handoff）

> 对应题目《柜台把目录上的报错交给两处值班点》的能力补强。
> 主工程 README 第 10 节给出任务口径与本轮实测数字；本文件是协议与工具手册。

## 1. 要解决的事故

样本（题目附件 `fixture.zip`）里有**两处同名营业表组件**（外加一个同名打印模块）：

| 逻辑路径 | 角色 | 工单触发语句 | 题目样本 chunk |
| --- | --- | --- | --- |
| `src/legacy/hours.ts` | R1 旧版营业表（旧二维码印出版在用） | `if (legacyDirectory && fail) throw new Error(...)`（样本第 5 行） | `hours-BcqPpG9Y.js` |
| `src/hours.ts` | R2 当前营业表（第二版新增） | `if (fail) throw new Error(...)`（样本第 2 行） | `hours-DnnVNkZa.js` |
| `src/print/hours.ts` | 两版共有柜台打印 | `if (fail) throw new Error(...)`（样本第 3 行） | `hours-DB63ZlfI.js` |

事故根因：构建出的 sourcemap 在 `sources` 里携带**发布机绝对工作目录**
（`D:/claude-code-qa/output/prose-188/fixture/src/legacy/hours.ts`）。
- 值班点 A 在发布机上用发布时工作目录，路径天然对得上，能打开正确行；
- 值班点 B 把源码解到任意本地目录后，绝对路径失效；若按文件名 `hours.ts` 找文件，
  会在三份同名文件之间串档（R1 工单可能被指到 `src/hours.ts:2` 而不是
  `src/legacy/hours.ts:5`）；
- 若原文件被同名错版替换，任何“按文件名+行号”的工具都会给出貌似精确、实则错误的位置。

## 2. 协议：逻辑路径 + 内容指纹 + 语句台账

交接包不携带任何工作站绝对路径，所有源码身份使用三重锚定：

1. **逻辑路径**：仓库相对 POSIX 路径（`src/legacy/hours.ts`）。构建期把 map.sources
   中的绝对/相对前缀统一归一（`normalizeLogicalSource`），运行时再防御性归一一次。
2. **内容 SHA-256**：源码原始字节哈希，口径与题目样本 `sources.json` 完全一致
   （已用 fixture 实测核对）。诊断包 `pack-manifest.json.files[].sha256` 与
   `statement-ledger.json` 中每张工单的 `fileSha256` 都记录它。
3. **语句台账**：`statement-ledger.json` 为每张真实工单记录
   `工单 id / 版次 / 产物 chunk / 产物行列 / 逻辑路径 / 源码行 / 列 / 确切语句文本 /
   文件哈希 / map 文件`，且在构建期用 `source-map@0.6.1` 与本仓库内置零依赖 VLQ
   解码器双向对拍（`decoderParity.agree=true`）。

工作站查错时，CLI 用内置解码器把堆栈帧映射回逻辑语句，然后**强制核对工作站源码根上
对应文件的 SHA-256**：

| verdict | 退出码 | 含义 |
| --- | ---: | --- |
| `VERIFIED` | 0 | 常规逻辑路径上的本地源码哈希与台账一致，语句行内容对拍一致；两处值班点结论相同 |
| `VERIFIED_RELOCATED` | 0 | 常规路径缺失，但在工作站源码根内按 SHA-256 找到被移动/改名的同一份源码，报告其相对实际位置 |
| `UNVERIFIABLE` | 3 | 常规路径被同名错版占据（哈希不符）、找不到匹配指纹或语句漂移 —— 明确输出「位置无法核实」，**绝不按 basename 猜行号** |
| `MATERIAL_MISSING` | 2 | 缺少工单对应版次的诊断包（资料被移走/未领用） |
| `UNRESOLVED` | 2 | 堆栈帧在该版 map 中映射不到应用源码 |

## 3. 交接物布局（`handoff-dist/`，演练产物）

```
handoff-dist/
├── build-manifest.json              # 全部产物字节/哈希、V1→V2 增量分类、解码器对拍
├── R1-diagnostic/                  # 第一版诊断包
│   ├── pack-manifest.json          # 版次、全部源码文件逻辑路径+sha256、chunk/map 清单
│   ├── statement-ledger.json       # R1 两张工单的权威定位指纹
│   ├── maps/*.map                  # 净化后的 hidden sourcemap（sources 全为逻辑路径）
│   ├── tickets/R1-hours.json …     # Chromium 真实捕获的浏览器报错工单
│   └── SHA256SUMS
├── R2-diagnostic/                  # 第二版诊断包（同上，R2 两张工单）
├── handoff-R1-full/                # ★首班交接包（新电脑首接旧版，自包含）
│   ├── HANDOFF-README.md / handoff-manifest.json
│   ├── diagnostic/                 # = R1-diagnostic
│   ├── source/                     # R1 第一版完整源码快照（handoff-lab/v1 全量）
│   └── tool/                      # 零依赖 handoff-lookup.mjs + handoff-core.mjs + 断网守卫
├── handoff-R2-delta/               # ★续班交接包（旧机接第二版，只含增量）
│   ├── HANDOFF-README.md / handoff-manifest.json / delta-manifest.json
│   ├── diagnostic/                 # = R2-diagnostic（第二版诊断包）
│   └── source-delta/               # 仅新增 src/hours.ts + 改动 src/App.tsx
├── handoff-R1-full.tar.gz
└── handoff-R2-delta.tar.gz
```

增量判定（按 SHA-256 逐文件比对冻结快照 `handoff-lab/v1` 与 `handoff-lab/v2`）：

- 新增：`src/hours.ts`（R2 同名营业表新组件）
- 改动：`src/App.tsx`（营业表动态导入从 `./legacy/hours` 切到 `./hours`）
- 未改动沿用 R1 原件（5 个，含 `src/legacy/hours.ts`、`src/print/hours.ts`、
  `src/main.tsx`、`src/style.css`、`index.html`），不进入续班携带量。

## 4. 手动使用（任意工作站、断网、无需 npm install）

首班包拷到任意目录后：

```sh
tar xzf handoff-R1-full.tar.gz
cd handoff-R1-full
# 把完整源码解到“本地任意位置”（路径含中文/空格也可）
cp -r source "/home/duty/任意目录/r1-src"
# 定位 R1 工单（工具就在包内 tool/，只依赖 Node 内置模块）
node tool/handoff-lookup.mjs \
  --pack diagnostic \
  --source-root "/home/duty/任意目录/r1-src" \
  --ticket diagnostic/tickets/R1-hours.json --json
# 文本模式（中文结论）：去掉 --json
```

续班时把 `handoff-R2-delta/` 收到已有 R1 源码的工作站：

```sh
# 1) 增量源码按相对路径叠加到既有 R1 源码根（只覆盖/新增 2 个文件）
cp -r source-delta/. /path/to/r1-src/
# 2) 同时挂 R1/R2 两个诊断包，可交错处理两版工单（工具沿用首班包内的）
node /path/to/handoff-R1-full/tool/handoff-lookup.mjs \
  --pack diagnostic --pack /path/to/handoff-R1-full/diagnostic \
  --source-root /path/to/r1-src \
  --ticket diagnostic/tickets/R2-hours.json --json
```

参数：`--pack <dir>` 可重复；`--source-root <dir>` 可重复；`--ticket <file>`
（本协议工单 / 旧版回执 / 纯堆栈 JSON 均可）；`--meter-out <file>` 输出本次实际
读取的资料字节与逐文件计量；退出码见上表。

## 5. 一键验收与脚本

| 命令 | 作用 |
| --- | --- |
| `npm run handoff:build` | 构建 `handoff-lab/v1|v2` 两版（Vite hidden map）→ Chromium 捕获 4 张真实工单 → 组装两个交接包 |
| `npm run handoff:drill` | 只跑两轮演练（使用 `handoff-dist/` 与 `reports/handoff/tickets/`） |
| `npm run handoff:audit` | 单独执行公开边界审计（文件系统 + 起服务器真实 HTTP 探测/下载资产） |
| `npm run handoff:fixture` | 用 `/task-input/fixture.zip` 原始样本对拍（含真实浏览器、绝对路径剥离、fixture 自身同名错版替换） |
| `npm run handoff:accept` | **本题验收一键链**：build → drill（38 断言，含两轮各自的公开零字节检查）→ fixture 对拍（9 断言）→ 写全部报告 |

容器内：`docker compose --profile handoff run --rm handoff`
（镜像已含 Node 依赖与 Playwright Chromium；无 `/task-input/fixture.zip` 时
fixture 对拍自动记为 skipped，两轮主验收不受影响）。

## 6. 证据产物（`reports/handoff/`）

- `acceptance.json` / `交接验收报告.md`：两轮 38 项断言、交错序列、移动/错版/
  移包/搬迁全过程、两轮公开审计结论（落盘前已脱敏绝对路径）。
- `byte-accounting.json`：两次交班携带字节与首班/续班/交错三段实际读取字节。
- `fixture-conformance.json`：题目原始样本 9 项对拍。
- `public-audit.json`：公开树扫描 + 10 条 HTTP 探测 + 10 个对外资产扫描明细。
- `tickets/*.json`：4 张真实 Chromium 工单（含堆栈、对外取得文件清单）。
- `meters/**/*.meter.json`：每次查错的逐文件读取计量。

## 7. 安全边界

- 居民公开交付根 `site/` 与值班台 `duty-dist/` 不含任何 `.map/.ts/.tsx`、
  `sourceMappingURL` 指令、handoff 标记或工作站绝对路径；`public-audit` 同时做
  文件系统扫描与匿名 HTTP 实测（交接/报告/源码路径全部 404，`/maintenance` 401）。
- `handoff-dist/`、`reports/handoff/`、`.handoff-run/` 是值班侧资料与演练沙箱：
  总部服务器 `scripts/server.mjs` 不路由 `/handoff-dist/`、`/handoff-lab/`、
  `/reports/`（匿名均落到公开根 404）；`.handoff-run/`、`.handoff-build/` 已加入
  `.gitignore` 与 `.dockerignore`。
- 查错子进程在演练中经 `handoff/offline-guard.cjs` 禁止一切网络调用；
  `handoff-core.mjs` / `handoff-lookup.mjs` 只 import Node 内置模块，可物理断网运行。
