/**
 * 断网强制守卫（演练用，CommonJS preload）：
 * 通过 NODE_OPTIONS="--require .../offline-guard.cjs" 注入到工作站查错子进程，
 * 一旦任何代码尝试 TCP/HTTP 网络访问或全局 fetch，立即抛错。
 * 交接查错核心只使用 node:fs / node:path / node:crypto，正常定位不会触发守卫；
 * 若工具偷连网络，子进程会非零退出，两轮验收据此判定“断网定位”成立。
 */
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");

function block(name) {
  return function blocked() {
    throw new Error(`OFFLINE_GUARD: ${name} 网络访问被禁止（定位必须在工作站断网时完成）`);
  };
}

try {
  net.connect = block("net.connect");
  net.createConnection = block("net.createConnection");
  http.request = block("http.request");
  http.get = block("http.get");
  https.request = block("https.request");
  https.get = block("https.get");
} catch {
  // 某些运行时属性只读时忽略；核心路径不依赖这些模块。
}

if (typeof globalThis.fetch === "function") {
  globalThis.fetch = async function blockedFetch() {
    throw new Error("OFFLINE_GUARD: global fetch 网络访问被禁止（定位必须在工作站断网时完成）");
  };
}
