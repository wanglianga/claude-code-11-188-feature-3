import { useState } from "react";

// 第二版（R2）发布工作目录中的目录应用：营业表改走新增的同名组件 ./hours
// （与 R1 的 ./legacy/hours 文件名相同、目录不同、内容哈希不同）。
const release = "R2";
const street = "松桥";
const params = new URLSearchParams(location.search);

export function App() {
  const [hours, setHours] = useState<string>();
  const [fault, setFault] = useState<{ area: string; sequence: number; details: string }>();
  const [receipt, setReceipt] = useState("");
  const [address, setAddress] = useState("");
  const [printing, setPrinting] = useState(false);

  async function openArea(area: "hours" | "print") {
    try {
      if (area === "hours") {
        const { weekdayHours } = await import("./hours");
        setHours(weekdayHours(params.has("hoursError")));
      } else {
        const { printCaption } = await import("./print/hours");
        printCaption(params.has("printError"));
        setPrinting(true);
      }
      setFault(undefined);
    } catch (error) {
      const details = error instanceof Error ? error.stack ?? error.message : String(error);
      setFault({ area, details, sequence: performance.now() });
      console.error(details);
    }
  }

  async function copyReceipt() {
    if (!fault) return;
    const value = JSON.stringify({ release, ...fault, address, url: location.href });
    setReceipt(value);
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // 无头/离线环境剪贴板可能不可用；回执文本已在页面 output 中，不影响堆栈捕获。
    }
  }

  return (
    <main>
      <header>
        <div>
          <p className="eyebrow">维修网点目录 · 跨电脑诊断交接样本</p>
          <h1>{street}维修点</h1>
        </div>
      </header>
      <p data-testid="version">{release}</p>
      <p>{street}路 21 号</p>
      <p><label>附近门牌 <input value={address} onChange={(event) => setAddress(event.target.value)} /></label></p>
      <button onClick={() => void openArea("hours")}>查看营业时间</button>
      <button onClick={() => void openArea("print")}>打开柜台打印</button>
      <button onClick={() => { setHours(undefined); setPrinting(false); setFault(undefined); }}>返回目录</button>
      {hours && <p role="status">{hours}</p>}
      {printing && <p role="status">可打印 {street}维修点</p>}
      {fault && <><p role="alert">资料暂时无法打开。</p><button onClick={() => void copyReceipt()}>复制故障回执</button></>}
      {receipt && <output aria-label="已复制回执">{receipt}</output>}
    </main>
  );
}
