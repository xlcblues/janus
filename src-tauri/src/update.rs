//! Release candidate helpers for the M8 milestone.
//!
//! Version parsing/comparison and a lightweight GitHub Releases check are kept
//! pure (unit-testable); the network call is a thin `ureq` GET with explicit
//! timeouts and a user-facing Chinese error on failure.
//!
//! M30: in-app download & install. The latest-release payload now includes
//! `assets` so the frontend can download the Windows installer inside the app
//! instead of jumping to the GitHub releases page.
//!
//! M33: fully automatic update. `install_downloaded` launches the NSIS
//! installer with the silent flag (`/S`) so the new version installs without
//! any user interaction after the frontend downloads it.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tauri::Emitter;

#[cfg(target_os = "windows")]
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
#[cfg(target_os = "windows")]
use winreg::RegKey;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseInfo {
    pub tag_name: String,
    pub html_url: String,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateCheck {
    pub current: String,
    pub latest: String,
    pub has_update: bool,
    /// 直接安装包地址；未找到安装包时回退为 releases 页面地址。
    pub download_url: String,
    /// 安装包文件名；`None` 表示该版本没有可用的安装包，只能跳转页面。
    pub asset_name: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DownloadProgress {
    pub percent: f64,
    pub downloaded: u64,
    pub total: u64,
    pub asset_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DownloadResult {
    pub file_path: String,
    pub asset_name: String,
    pub size_bytes: u64,
}

/// 全局更新任务锁：自动更新与手动更新共用同一把锁，保证同一时刻只有一个
/// 下载/安装任务在运行，避免两个任务交替推送进度事件导致前端进度条来回抖动。
static UPDATE_TASK_LOCK: Mutex<()> = Mutex::new(());

/// 尝试获取更新任务锁；若已有任务正在进行则立即返回中文错误提示，
/// 调用方（download_installer / install_downloaded）会据此快速失败。
fn acquire_update_task_guard() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    UPDATE_TASK_LOCK
        .try_lock()
        .map_err(|_| "已有更新任务正在进行（自动更新或手动更新），请稍候再试。".to_string())
}

/// 把 "v1.2.3-beta.1" 这类版本串拆成数字段：去掉 v 前缀，
/// 再按 `.` `-` `+` 切分，只保留能解析为数字的部分。
pub fn parse_version(value: &str) -> Vec<u32> {
    value
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .filter_map(|part| part.parse::<u32>().ok())
        .collect()
}

/// 逐段比较两个版本号，缺失段按 0 处理（1.0 < 1.0.1）。
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let left = parse_version(a);
    let right = parse_version(b);
    let len = left.len().max(right.len());
    for index in 0..len {
        let lhs = left.get(index).copied().unwrap_or(0);
        let rhs = right.get(index).copied().unwrap_or(0);
        let ordering = lhs.cmp(&rhs);
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    Ordering::Equal
}

/// 从 release assets 中选择 Windows 安装包（`-setup.exe`），优先 x64。
pub fn installer_asset(release: &ReleaseInfo) -> Option<&ReleaseAsset> {
    let candidates: Vec<&ReleaseAsset> = release
        .assets
        .iter()
        .filter(|asset| asset.name.to_ascii_lowercase().ends_with("-setup.exe"))
        .collect();
    candidates
        .iter()
        .find(|asset| asset.name.to_ascii_lowercase().contains("x64"))
        .or_else(|| candidates.first())
        .copied()
}

pub fn parse_release_payload(payload: &str) -> Result<ReleaseInfo, String> {
    serde_json::from_str(payload)
        .map_err(|error| format!("无法解析版本信息（{error}）。"))
}

pub fn resolve_update(current: &str, release: &ReleaseInfo) -> UpdateCheck {
    let latest = release.tag_name.trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_versions(&latest, current) == Ordering::Greater;
    let asset = installer_asset(release);
    UpdateCheck {
        current: current.to_string(),
        latest,
        has_update,
        download_url: asset
            .map(|item| item.browser_download_url.clone())
            .unwrap_or_else(|| release.html_url.clone()),
        asset_name: asset.map(|item| item.name.clone()),
        published_at: release.published_at.clone(),
    }
}

/// 规范化 Windows 注册表 ProxyServer 为 ureq 可用的 http://host:port 形式。
///
/// 支持常见写法：
/// - 127.0.0.1:7890（所有协议共用）
/// - http=127.0.0.1:7890;https=127.0.0.1:7890（按协议区分）
/// - 可带 <local> 等绕过标记，直接忽略。
pub fn parse_proxy_server_string(server: &str) -> Option<String> {
    let mut selected: Option<String> = None;
    for part in server.split(';') {
        let part = part.trim();
        if part.is_empty() || part.eq_ignore_ascii_case("<local>") {
            continue;
        }
        let (scheme, value) = match part.split_once('=') {
            Some((scheme, value)) => (scheme.trim(), value.trim()),
            None => ("", part),
        };
        if value.is_empty() {
            continue;
        }
        let lower = scheme.to_ascii_lowercase();
        if lower == "http" || lower == "https" {
            selected = Some(value.to_string());
            break;
        }
        // 无协议前缀的简单形式，仅在没有明确协议条目时使用。
        if scheme.is_empty() && selected.is_none() {
            selected = Some(value.to_string());
        }
    }
    selected.map(|value| {
        if value.contains("://") {
            value
        } else {
            format!("http://{value}")
        }
    })
}

/// 探测系统代理：优先环境变量，其次 Windows 注册表系统代理。
///
/// 浏览器会自动读取系统代理，而桌面应用的内置 HTTP 客户端不会，
/// 因此 VPN 处于“系统代理 / PAC”模式时应用直连 GitHub 会失败。
pub fn system_proxy_url() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(value) = std::env::var(key) {
            let value = value.trim().to_string();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let settings = hkcu
            .open_subkey_with_flags(
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                KEY_READ,
            )
            .ok()?;
        let enabled: u32 = settings.get_value("ProxyEnable").unwrap_or(0);
        if enabled != 1 {
            return None;
        }
        let server: String = settings.get_value("ProxyServer").ok()?;
        return parse_proxy_server_string(&server);
    }
    #[cfg(not(target_os = "windows"))]
    None
}

/// 构建带显式超时的 HTTP 客户端；探测到系统代理时自动使用。
fn build_agent(connect: u64, read: u64, write: u64) -> ureq::Agent {
    let mut builder = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(connect))
        .timeout_read(Duration::from_secs(read))
        .timeout_write(Duration::from_secs(write));
    if let Some(proxy) = system_proxy_url() {
        if proxy.starts_with("http://") || proxy.starts_with("https://") {
            if let Ok(proxy) = ureq::Proxy::new(&proxy) {
                builder = builder.proxy(proxy);
            }
        }
    }
    builder.build()
}

/// 查询 GitHub Releases 最新版本。失败时返回用户可理解的中文提示。
pub fn check_for_update(current: &str, repo: &str) -> Result<UpdateCheck, String> {
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");
    let agent = build_agent(8, 15, 15);
    let body = agent
        .get(&url)
        .set("User-Agent", &format!("Janus/{current}"))
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|error| format!("检查更新失败，请检查网络后重试（{error}）。"))?
        .into_string()
        .map_err(|error| format!("检查更新失败：{error}"))?;
    let release = parse_release_payload(&body)?;
    Ok(resolve_update(current, &release))
}

/// 从 GitHub Releases 下载安装包到 `data_dir/downloads/`，分块写入并推送进度。
pub fn download_installer(
    app: &tauri::AppHandle,
    data_dir: &Path,
    url: &str,
    asset_name: &str,
) -> Result<DownloadResult, String> {
    let _task_guard = acquire_update_task_guard()?;
    if !url.starts_with("https://") {
        return Err("下载地址无效，请重新检查更新。".to_string());
    }
    let file_name = if asset_name.trim().is_empty() {
        "janus-setup.exe".to_string()
    } else {
        // 只保留文件名部分，防止路径穿越。
        Path::new(asset_name)
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "janus-setup.exe".to_string())
    };
    let downloads_dir = data_dir.join("downloads");
    std::fs::create_dir_all(&downloads_dir)
        .map_err(|error| format!("无法创建下载目录：{error}"))?;
    let file_path = downloads_dir.join(&file_name);
    let _ = std::fs::remove_file(&file_path);

    let agent = build_agent(8, 300, 300);
    let mut response = agent
        .get(url)
        .set("User-Agent", "Janus-Updater")
        .call()
        .map_err(|error| format!("下载失败，请检查网络后重试（{error}）。"))?;

    let total: u64 = response
        .header("Content-Length")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);

    let mut reader = response.into_reader();
    let mut file = File::create(&file_path)
        .map_err(|error| format!("无法创建安装包文件：{error}"))?;
    let mut downloaded: u64 = 0;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("下载中断：{error}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|error| format!("写入安装包失败：{error}"))?;
        downloaded += read as u64;
        if total > 0 {
            let percent = (downloaded as f64 / total as f64 * 100.0).min(100.0);
            let _ = app.emit(
                "download-progress",
                DownloadProgress {
                    percent,
                    downloaded,
                    total,
                    asset_name: file_name.clone(),
                },
            );
        }
    }
    file.flush().map_err(|error| format!("写入安装包失败：{error}"))?;

    if total > 0 && downloaded != total {
        let _ = std::fs::remove_file(&file_path);
        return Err("下载不完整，请重试。".to_string());
    }

    Ok(DownloadResult {
        file_path: file_path.to_string_lossy().to_string(),
        asset_name: file_name,
        size_bytes: downloaded,
    })
}

/// 启动已下载的安装包进行安装。Windows 下以静默模式（/S）直接运行 NSIS 安装器，
/// 无需用户点击安装向导；短暂延迟后退出当前应用，避免安装器无法覆盖正在运行的程序。
pub fn install_downloaded(app: &tauri::AppHandle, file_path: &str) -> Result<(), String> {
    let _task_guard = acquire_update_task_guard()?;
    let path = Path::new(file_path);
    if !path.is_file() {
        return Err("安装包不存在或已被删除，请重新下载。".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        // 全自动更新：静默安装（/S），不弹出安装向导，用户无需任何点击。
        std::process::Command::new(path)
            .arg("/S")
            .spawn()
            .map_err(|error| format!("无法启动安装程序：{error}"))?;
        let handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            handle.exit(0);
        });
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, path);
        Err("当前平台暂不支持应用内安装，请手动运行安装包。".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_proxy_server_string_supports_simple_form() {
        assert_eq!(
            parse_proxy_server_string("127.0.0.1:7890"),
            Some("http://127.0.0.1:7890".to_string())
        );
    }

    #[test]
    fn parse_proxy_server_string_prefers_explicit_entries() {
        assert_eq!(
            parse_proxy_server_string("http=127.0.0.1:7890;https=127.0.0.1:7891;<local>"),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(
            parse_proxy_server_string("https=127.0.0.1:7891;http=127.0.0.1:7890"),
            Some("http://127.0.0.1:7891".to_string())
        );
    }

    #[test]
    fn parse_proxy_server_string_keeps_existing_scheme() {
        assert_eq!(
            parse_proxy_server_string("https://user:pass@127.0.0.1:7890"),
            Some("https://user:pass@127.0.0.1:7890".to_string())
        );
    }

    #[test]
    fn parse_proxy_server_string_empty_or_local_only_is_none() {
        assert_eq!(parse_proxy_server_string(""), None);
        assert_eq!(parse_proxy_server_string("<local>"), None);
        assert_eq!(parse_proxy_server_string(";;;<local>;;"), None);
    }

    #[test]
    fn parse_version_strips_prefix_and_splits() {
        assert_eq!(parse_version("v1.2.3"), vec![1, 2, 3]);
        assert_eq!(parse_version("0.10.0"), vec![0, 10, 0]);
        assert_eq!(parse_version("1.2.3-beta.1"), vec![1, 2, 3, 1]);
    }

    #[test]
    fn compare_versions_orders_correctly() {
        assert_eq!(compare_versions("1.2.3", "1.2.2"), Ordering::Greater);
        assert_eq!(compare_versions("1.10.0", "1.9.9"), Ordering::Greater);
        assert_eq!(compare_versions("0.1.0", "0.1.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.0", "1.0.1"), Ordering::Less);
        assert_eq!(compare_versions("v1.2.3", "1.2.3"), Ordering::Equal);
    }

    #[test]
    fn parse_release_payload_reads_fields() {
        let payload = r#"{
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/xlcblues/janus/releases/tag/v0.2.0",
            "published_at": "2026-11-20T00:00:00Z",
            "assets": [
                {
                    "name": "Janus_0.2.0_x64-setup.exe",
                    "browser_download_url": "https://github.com/xlcblues/janus/releases/download/v0.2.0/Janus_0.2.0_x64-setup.exe"
                }
            ]
        }"#;
        let release = parse_release_payload(payload).unwrap();
        assert_eq!(release.tag_name, "v0.2.0");
        assert_eq!(release.published_at.as_deref(), Some("2026-11-20T00:00:00Z"));
        assert_eq!(release.assets.len(), 1);
        assert_eq!(release.assets[0].name, "Janus_0.2.0_x64-setup.exe");
    }

    #[test]
    fn parse_release_payload_without_assets_is_accepted() {
        let payload = r#"{
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/xlcblues/janus/releases/tag/v0.2.0"
        }"#;
        let release = parse_release_payload(payload).unwrap();
        assert!(release.assets.is_empty());
    }

    #[test]
    fn installer_asset_prefers_x64_and_skips_non_installer() {
        let release = ReleaseInfo {
            tag_name: "v0.2.0".to_string(),
            html_url: "https://github.com/xlcblues/janus/releases/tag/v0.2.0".to_string(),
            published_at: None,
            assets: vec![
                ReleaseAsset {
                    name: "Janus_0.2.0_arm64-setup.exe".to_string(),
                    browser_download_url: "https://example.com/arm".to_string(),
                },
                ReleaseAsset {
                    name: "Janus_0.2.0_x64-setup.exe".to_string(),
                    browser_download_url: "https://example.com/x64".to_string(),
                },
                ReleaseAsset {
                    name: "Janus_0.2.0_x64.msi".to_string(),
                    browser_download_url: "https://example.com/msi".to_string(),
                },
            ],
        };
        let asset = installer_asset(&release).unwrap();
        assert_eq!(asset.name, "Janus_0.2.0_x64-setup.exe");
    }

    #[test]
    fn resolve_update_uses_installer_asset_url() {
        let release = ReleaseInfo {
            tag_name: "v0.2.0".to_string(),
            html_url: "https://github.com/xlcblues/janus/releases/tag/v0.2.0".to_string(),
            published_at: None,
            assets: vec![ReleaseAsset {
                name: "Janus_0.2.0_x64-setup.exe".to_string(),
                browser_download_url: "https://github.com/xlcblues/janus/releases/download/v0.2.0/Janus_0.2.0_x64-setup.exe".to_string(),
            }],
        };
        let result = resolve_update("0.1.0", &release);
        assert!(result.has_update);
        assert_eq!(result.latest, "0.2.0");
        assert_eq!(
            result.download_url,
            "https://github.com/xlcblues/janus/releases/download/v0.2.0/Janus_0.2.0_x64-setup.exe"
        );
        assert_eq!(result.asset_name.as_deref(), Some("Janus_0.2.0_x64-setup.exe"));
    }

    #[test]
    fn resolve_update_falls_back_to_release_page_without_assets() {
        let release = ReleaseInfo {
            tag_name: "v0.2.0".to_string(),
            html_url: "https://github.com/xlcblues/janus/releases/tag/v0.2.0".to_string(),
            published_at: None,
            assets: vec![],
        };
        let result = resolve_update("0.1.0", &release);
        assert!(result.has_update);
        assert_eq!(result.download_url, release.html_url);
        assert!(result.asset_name.is_none());
    }

    #[test]
    fn resolve_update_is_false_for_older_or_equal_release() {
        let same = ReleaseInfo {
            tag_name: "v0.1.0".to_string(),
            html_url: "https://github.com/xlcblues/janus/releases/tag/v0.1.0".to_string(),
            published_at: None,
            assets: vec![],
        };
        assert!(!resolve_update("0.1.0", &same).has_update);

        let older = ReleaseInfo {
            tag_name: "0.0.9".to_string(),
            html_url: "https://github.com/xlcblues/janus/releases/tag/0.0.9".to_string(),
            published_at: None,
            assets: vec![],
        };
        assert!(!resolve_update("0.1.0", &older).has_update);
    }

    #[test]
    fn malformed_payload_is_reported() {
        assert!(parse_release_payload("not-json").is_err());
    }

    #[test]
    fn update_task_lock_serializes_download_and_install() {
        let guard = acquire_update_task_guard().expect("first acquisition succeeds");
        assert!(
            acquire_update_task_guard().is_err(),
            "second acquisition must fail while the task lock is held"
        );
        drop(guard);
        assert!(
            acquire_update_task_guard().is_ok(),
            "acquisition succeeds again after the guard is released"
        );
    }
}
