# 续班跨电脑离线诊断交接包 · R2（第二版诊断包 + 新增/改动源码增量）

前提：本工作站已在首班领取 `handoff-R1-full`，并把 R1 完整源码解包到本地源码根；
查错工具沿用首班包内的 `tool/handoff-lookup.mjs`（本包不重复携带工具）。

## 本次携带（仅这些）
- `diagnostic/`：R2 诊断包（R2 语句台账、净化 maps、R2 真实工单、SHA256SUMS）。
- `source-delta/`：R2 相对 R1 **新增或改动**的源码，共 2 个文件：
  - [新增] src/hours.ts
  - [改动] src/App.tsx
- 其余 5 个源码文件与 R1 快照字节一致（含 `src/legacy/hours.ts`、`src/print/hours.ts`），
  沿用工作站上已解包的 R1 原件即可，台账哈希会自动复核。

## 应用与定位
```sh
# 把增量源码叠加到既有 R1 源码根（路径结构一致，覆盖改动文件、落入新增文件）
cp -r source-delta/. /path/to/r1-source-root/
# 用首班工具，同时挂 R1/R2 两个诊断包，可交错处理两版工单
node /path/to/handoff-R1-full/tool/handoff-lookup.mjs \
  --pack diagnostic --pack /path/to/handoff-R1-full/diagnostic \
  --source-root /path/to/r1-source-root \
  --ticket diagnostic/tickets/R2-hours.json --json
```
移走本 R2 包只影响 R2 工单；R1 工单仍由首班 R1 包与 R1 源码独立定位。
