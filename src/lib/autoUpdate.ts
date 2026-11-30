import { useEffect } from "react";
import { api, toUserMessage } from "./api";
import { isTauriRuntime } from "./desktop";

/** 启动后延迟检查更新的时间（毫秒），避免影响刚打开应用的使用体验。 */
const AUTO_UPDATE_DELAY_MS = 15_000;
/** 下载完成后到自动安装前的等待时间（毫秒），让用户看到提示再关闭应用。 */
const AUTO_INSTALL_DELAY_MS = 5_000;

/**
 * 全自动更新（M33）：应用启动后自动检查新版本；发现新版后自动下载安装包，
 * 下载完成自动静默安装（后端以 /S 启动安装器并退出当前应用），全程无需用户操作。
 * 仅在 Tauri 桌面运行时生效；浏览器预览模式直接跳过。
 */
export function useAutoUpdate(onNotify: (message: string) => void): void {
  useEffect(() => {
    if (!isTauriRuntime) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const check = await api.checkForUpdate();
        if (cancelled) return;
        if (!check.has_update || !check.asset_name || !check.download_url) return;
        onNotify(`发现新版本 v${check.latest}，正在自动下载安装包…`);
        const result = await api.downloadUpdate(check.download_url, check.asset_name);
        if (cancelled) return;
        onNotify(`新版 v${check.latest} 已下载完成，即将自动安装，Janus 会自动关闭…`);
        await new Promise((resolve) => window.setTimeout(resolve, AUTO_INSTALL_DELAY_MS));
        if (cancelled) return;
        await api.installUpdate(result.file_path);
      } catch (error) {
        if (!cancelled) onNotify(`自动更新失败：${toUserMessage(error)}`);
      }
    }, AUTO_UPDATE_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [onNotify]);
}
