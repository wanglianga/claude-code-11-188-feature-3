# 首班跨电脑离线诊断交接包 · R1（第一版完整资料）

本包用于**新电脑首接旧版**：值班工作站把 `source/` 解到任意本地目录后，
在断网状态下用零依赖工具定位 R1 工单。

## 目录
- `diagnostic/`：R1 诊断包（pack-manifest.json、statement-ledger.json 语句台账、maps/ 净化 sourcemap、tickets/ 真实浏览器工单、SHA256SUMS）。
- `source/`：R1 第一版**完整源码快照**（含两处同名营业表组件之一 `src/legacy/hours.ts` 与共有 `src/print/hours.ts`）。
- `tool/handoff-lookup.mjs` + `handoff-core.mjs`：零第三方依赖查错工具（Node 18+；不需要 npm install，不访问网络）。

## 用法（路径可任意）
```sh
# 1) 把 source/ 解到任意位置，例如 /home/duty/任意目录/r1-src
cp -r source /home/duty/任意目录/r1-src
# 2) 定位工单（在本包根目录执行）
node tool/handoff-lookup.mjs \
  --pack diagnostic \
  --source-root /home/duty/任意目录/r1-src \
  --ticket diagnostic/tickets/R1-hours.json --json
```
判定：`VERIFIED` 为定位核实通过（退出码 0）；`UNVERIFIABLE`（退出码 3）表示
同名原件被换成错版或指纹不符，结论为“位置无法核实”。
