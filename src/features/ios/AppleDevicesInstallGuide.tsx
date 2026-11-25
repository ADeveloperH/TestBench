import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export function AppleDevicesInstallGuide() {
  const [openFailed, setOpenFailed] = useState(false);

  return (
    <div className="toolbar-row apple-devices-install-guide">
      <span className="device-waiting-status" role="status">
        {openFailed
          ? "无法打开商店，请手动打开 Microsoft Store 并搜索「Apple 设备」。"
          : "此电脑还缺少连接 iPhone 所需的 Apple 设备服务。"}
        {" 在商店点击「获取」并完成安装。用 USB 连接并解锁 iPhone，如有提示，点击「信任此电脑」。然后回到 TestBench 点「刷新」，选择你的 iPhone。"}
      </span>
      <button onClick={async () => {
        setOpenFailed(false);
        try {
          await invoke("ios_open_apple_devices_store");
        } catch {
          setOpenFailed(true);
        }
      }}>
        打开 Microsoft Store
      </button>
    </div>
  );
}
