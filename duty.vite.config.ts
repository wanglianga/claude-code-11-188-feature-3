import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const repoRoot = dirname(fileURLToPath(import.meta.url));

// 值班台（发布验收记录展示 + 离线查错）。
// 同一份构建既部署在总部服务器 /duty/（登录后使用服务端 API），
// 也被复制进每个单版维护包根目录（读取包内 maps/ 做纯离线解析）。
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: resolve(repoRoot, "duty-dist"),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2020",
    rollupOptions: {
      input: resolve(repoRoot, "duty.html"),
    },
  },
});
