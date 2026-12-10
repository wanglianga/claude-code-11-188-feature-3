/**
 * 用真实 Chromium 打开 handoff-lab 构建产物，触发 ?hoursError=1 / ?printError=1，
 * 捕获浏览器实际抛出的故障堆栈（console.error 中的 Error.stack），
 * 写成交接工单 reports/handoff/tickets/<id>.json，并记录浏览器真正对外取得的文件。
 *
 * 这是“实际浏览器报错”证据：堆栈里的 chunk 文件名/行列来自真实压缩产物，
 * 不是人工编造；后续定位完全围绕这些真实帧与构建出的 sourcemap。
 */
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TICKET_DIR = join(repoRoot, "reports/handoff/tickets");
mkdirSync(TICKET_DIR, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function startStaticServer(rootDir) {
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname.split("?")[0]);
      let target = join(rootDir, rel);
      if (!target.startsWith(rootDir)) {
        res.writeHead(403);
        return res.end("Forbidden");
      }
      try {
        if (statSync(target).isDirectory()) target = join(target, "index.html");
      } catch { /* 读盘时再 404 */ }
      const data = readFileSync(target); // 先读盘，成功后再发响应头
      res.writeHead(200, { "Content-Type": MIME[extname(target)] || "application/octet-stream" });
      res.end(data);
    } catch {
      if (!res.headersSent) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404");
      }
    }
  });
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolveServer({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

const SPECS = [
  { id: "R1-hours", release: "R1", buildDir: ".handoff-build/R1", entry: "/?hoursError=1", button: "查看营业时间", area: "hours" },
  { id: "R1-print", release: "R1", buildDir: ".handoff-build/R1", entry: "/?printError=1", button: "打开柜台打印", area: "print" },
  { id: "R2-hours", release: "R2", buildDir: ".handoff-build/R2", entry: "/?hoursError=1", button: "查看营业时间", area: "hours" },
  { id: "R2-print", release: "R2", buildDir: ".handoff-build/R2", entry: "/?printError=1", button: "打开柜台打印", area: "print" },
];

export async function captureTickets() {
  const expected = JSON.parse(readFileSync(join(repoRoot, "handoff-lab/expected.json"), "utf8"));
  const expectedById = new Map(expected.tickets.map((t) => [t.id, t]));

  const browser = await launchBrowser();
  const summary = { capturedAt: new Date().toISOString(), tickets: [] };
  try {
    for (const spec of SPECS) {
      const rootDir = join(repoRoot, spec.buildDir);
      const { server, base } = await startStaticServer(rootDir);
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const consoleErrors = [];
      const networkFetches = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("response", (response) => {
        try {
          const u = new URL(response.url());
          if (u.hostname === "127.0.0.1") {
            networkFetches.push({
              url: response.url().replace(base, ""),
              status: response.status(),
              contentType: response.headers()["content-type"] ?? null,
              contentLength: Number(response.headers()["content-length"] ?? 0) || null,
            });
          }
        } catch {
          // 忽略 URL 解析异常
        }
      });

      const url = base + spec.entry;
      await page.goto(url, { waitUntil: "load", timeout: 30_000 });
      await page.getByRole("button", { name: spec.button, exact: true }).click();
      await page.waitForSelector("[role=alert]", { timeout: 15_000 });
      await page.waitForTimeout(600); // 等 console.error 刷出完整堆栈

      const stackLine = consoleErrors.find((t) => t.includes("at ") && /unavailable/i.test(t));
      if (!stackLine) {
        throw new Error(`[capture] ${spec.id} 未捕获到含堆栈的 console.error；console=${JSON.stringify(consoleErrors).slice(0, 800)}`);
      }
      const stack = stackLine.split("\n").filter((l) => /^\s*at |^Error:/.test(l)).join("\n");
      if (!/hours-[A-Za-z0-9_-]+\.js:\d+:\d+/.test(stack)) {
        throw new Error(`[capture] ${spec.id} 堆栈中缺少 hours-*.js 帧：\n${stack}`);
      }

      const exp = expectedById.get(spec.id);
      const ticket = {
        id: spec.id,
        release: spec.release,
        area: spec.area,
        capturedAt: new Date().toISOString(),
        url: page.url(),
        expectedLocation: `${exp.logicalPath}:${exp.line}`,
        expectedStatement: exp.statementContains,
        receipt: {
          release: spec.release,
          area: spec.area,
          address: "松桥路 21 号",
          doorplate: "合成门牌 1 号",
          url: page.url(),
          stack,
        },
        browserConsole: consoleErrors,
        networkFetches,
      };
      writeFileSync(join(TICKET_DIR, `${spec.id}.json`), JSON.stringify(ticket, null, 2));
      summary.tickets.push({
        id: spec.id,
        release: spec.release,
        stackFrames: stack.split("\n").length,
        hoursFrame: (stack.match(/hours-[A-Za-z0-9_-]+\.js:\d+:\d+/) || [null])[0],
        fetchedFiles: networkFetches.filter((f) => f.status === 200).length,
        fetchedBytes: networkFetches.reduce((a, f) => a + (f.contentLength ?? 0), 0),
        ticketFile: `reports/handoff/tickets/${spec.id}.json`,
      });
      console.log(`[capture] ${spec.id} OK  帧=${summary.tickets.at(-1).hoursFrame}  对外取得文件=${summary.tickets.at(-1).fetchedFiles}`);
      await context.close();
      await new Promise((r) => server.close(r));
    }
  } finally {
    await browser.close();
  }

  writeFileSync(join(repoRoot, "reports/handoff/capture-summary.json"), JSON.stringify(summary, null, 2));
  console.log(`[capture] 4 张真实工单已写入 ${TICKET_DIR}`);
  return summary;
}

// 允许直接运行：node handoff-lab/capture-tickets.mjs
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  captureTickets().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
