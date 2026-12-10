import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 跨电脑交接样本实验室的专用 Vite 配置：
//  - 两个冻结版次快照（handoff-lab/v1、handoff-lab/v2）分别以 --root 构建；
//  - sourcemap 以 hidden 方式产出：JS 不追加 sourceMappingURL，映射只进入
//    诊断交接包；公开居民入口（主工程 site/）与本实验室构建产物互不混用。
export default defineConfig({
  plugins: [react()],
  build: {
    sourcemap: "hidden",
    target: "es2020",
    assetsInlineLimit: 0,
    emptyOutDir: true,
  },
  logLevel: "warn",
});
