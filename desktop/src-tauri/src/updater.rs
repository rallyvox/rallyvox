// 应用内自动更新:检查、Ed25519 签名校验、原生确认框与安装重启全在 Rust 侧,网页只能经两个无参事件请求「回放」与「运行」
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 便携版、安装失败时打开的固定下载页
const RELEASES: &str = "https://github.com/rallyvox/rallyvox/releases/latest";

/// 托盘「更新」项的状态
#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    /// 空闲:有已发现的新版本时带版本号
    Idle(Option<String>),
    Checking { silent: bool },
    Downloading { version: String, percent: Option<u8>, downloaded: u64, total: Option<u64> },
    Installing { version: String },
}

/// 托盘「更新」项的文字与是否可点(检查中、下载中置灰)
pub fn label(lang: &str, phase: &Phase) -> (String, bool) {
    let en = lang == "en";
    match phase {
        Phase::Idle(None) => ((if en { "Check for Updates" } else { "检查更新" }).into(), true),
        Phase::Idle(Some(ver)) => (if en { format!("Update to v{ver}") } else { format!("更新到 v{ver}") }, true),
        Phase::Checking { .. } => ((if en { "Checking for Updates…" } else { "正在检查更新…" }).into(), false),
        Phase::Downloading { percent: Some(pct), .. } => (if en { format!("Downloading Update ({pct}%)…") } else { format!("正在下载更新 ({pct}%)…") }, false),
        Phase::Installing { .. } => ((if en { "Installing Update…" } else { "正在安装更新…" }).into(), false),
        Phase::Downloading { percent: None, .. } => ((if en { "Downloading Update…" } else { "正在下载更新…" }).into(), false),
    }
}

/// 更新状态:busy 防重复点击;update 缓存检查到的官方 Update(安装失败或完成后清空);phase 供托盘显示
pub struct UpdateState {
    busy: AtomicBool,
    update: Mutex<Option<Update>>,
    phase: Mutex<Phase>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self { busy: AtomicBool::new(false), update: Mutex::new(None), phase: Mutex::new(Phase::Idle(None)) }
    }
}

/// Windows:NSIS 安装版在程序目录留有 uninstall.exe(不分大小写),没有就是便携版;
/// 其他平台(macOS .app)一律走覆盖更新
pub fn is_portable_dir(exe_dir: &Path) -> bool {
    if !cfg!(target_os = "windows") {
        return false;
    }
    let installed = std::fs::read_dir(exe_dir)
        .map(|entries| entries.flatten().any(|entry| entry.file_name().to_string_lossy().eq_ignore_ascii_case("uninstall.exe")))
        .unwrap_or(false);
    !installed
}

/// 是否以 Microsoft Store MSIX 打包方式运行(Windows 经 GetCurrentPackageFullName 判断;非 Windows 恒为 false)。
/// 商店版由 Microsoft Store 负责分发与更新,遵循商店政策关闭应用内自更新与托盘更新入口
#[cfg(target_os = "windows")]
pub fn is_msix_packaged() -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentPackageFullName(length: *mut u32, full_name: *mut u16) -> i32;
    }
    let mut len: u32 = 0;
    // 0 = ERROR_SUCCESS, 122 = ERROR_INSUFFICIENT_BUFFER; 15700 = APPMODEL_ERROR_NO_PACKAGE
    matches!(unsafe { GetCurrentPackageFullName(&mut len, std::ptr::null_mut()) }, 0 | 122)
}

#[cfg(not(target_os = "windows"))]
pub fn is_msix_packaged() -> bool {
    false
}

fn portable() -> bool {
    if is_msix_packaged() {
        return false;
    }
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(is_portable_dir)).unwrap_or(false)
}

/// 当前托盘「更新」项的文字与可点状态(重建菜单、切换语言时沿用)
pub fn tray_item(app: &AppHandle, lang: &str) -> (String, bool) {
    label(lang, &app.state::<UpdateState>().phase.lock().unwrap())
}

fn payload(phase: &Phase, portable: bool) -> serde_json::Value {
    let (phase, version, percent, downloaded, total, silent) = match phase {
        Phase::Idle(version) => ("idle", version.as_ref(), None, 0, None, false),
        Phase::Checking { silent } => ("checking", None, None, 0, None, *silent),
        Phase::Downloading { version, percent, downloaded, total } => ("downloading", Some(version), *percent, *downloaded, *total, false),
        Phase::Installing { version } => ("installing", Some(version), None, 0, None, false),
    };
    serde_json::json!({ "phase": phase, "version": version, "percent": percent, "downloaded": downloaded,
        "total": total, "portable": portable, "silent": silent })
}

fn publish(app: &AppHandle) {
    let state = app.state::<UpdateState>();
    let progress = payload(&state.phase.lock().unwrap(), portable());
    for label in ["main", "picker", "splash"] {
        if app.get_webview_window(label).is_some() {
            if let Err(error) = app.emit_to(label, "desktop-update-state", &progress) {
                eprintln!("无法发送更新进度:{error}");
            }
        }
    }
}

/// 改托盘状态并重建菜单(菜单只能在主线程改)
fn set_phase(app: &AppHandle, phase: Phase) {
    *app.state::<UpdateState>().phase.lock().unwrap() = phase;
    publish(app);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::refresh_tray(&handle));
}

/// 检查官方 latest.json(请求超时 10 秒,免得国内无代理时卡住)
fn check(app: &AppHandle) -> Result<Option<Update>, String> {
    let updater = app.updater_builder().timeout(Duration::from_secs(10)).build().map_err(|e| e.to_string())?;
    tauri::async_runtime::block_on(updater.check()).map_err(|e| e.to_string())
}

/// 告诉主窗口有新版本(网页据此弹一次轻量提示条)
fn announce(app: &AppHandle, update: &Update) {
    let payload = serde_json::json!({ "current": update.current_version, "version": update.version, "portable": portable() });
    let _ = app.emit_to("main", "desktop-update-available", payload);
}

/// 发现新版本:缓存、托盘改成「更新到 v{ver}」(网页提示条只在静默检查发现时发,用户主动检查时已有原生确认框)
fn found(app: &AppHandle, update: Update) {
    set_phase(app, Phase::Idle(Some(update.version.clone())));
    *app.state::<UpdateState>().update.lock().unwrap() = Some(update);
}

/// 主窗口加载完(desktop-update-ready):回放已发现的新版本,防慢加载错过事件
pub fn replay(app: &AppHandle) {
    if is_msix_packaged() {
        return;
    }
    publish(app);
    if let Some(update) = app.state::<UpdateState>().update.lock().unwrap().as_ref() {
        announce(app, update);
    }
}

/// 启动约 8 秒后静默检查一次:失败、已是最新都只记日志,不弹任何框
pub fn spawn_startup_check(app: &AppHandle) {
    if is_msix_packaged() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        let state = app.state::<UpdateState>();
        if state.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        set_phase(&app, Phase::Checking { silent: true });
        match check(&app) {
            Ok(Some(update)) => {
                announce(&app, &update);
                found(&app, update);
            }
            Ok(None) => set_phase(&app, Phase::Idle(None)),
            Err(error) => {
                eprintln!("静默检查更新失败:{error}");
                set_phase(&app, Phase::Idle(None));
            }
        }
        state.busy.store(false, Ordering::SeqCst);
    });
}

/// 托盘「更新」或网页 desktop-update-run:检查中、下载中直接忽略;对话框是阻塞的,放在独立线程
pub fn run(app: &AppHandle) {
    if is_msix_packaged() {
        return;
    }
    if app.state::<UpdateState>().busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        interact(&app);
        app.state::<UpdateState>().busy.store(false, Ordering::SeqCst);
    });
}

fn message(app: &AppHandle, text: String) {
    app.dialog().message(text).kind(MessageDialogKind::Info).blocking_show();
}

fn confirm(app: &AppHandle, text: String, kind: MessageDialogKind, ok: &str, cancel: &str) -> bool {
    app.dialog().message(text).kind(kind).buttons(MessageDialogButtons::OkCancelCustom(ok.into(), cancel.into())).blocking_show()
}

/// 用系统默认浏览器打开固定的下载页(不接受任何外部传入的地址)
fn open_releases() {
    let program = if cfg!(target_os = "windows") { "explorer" } else { "open" };
    if let Err(error) = std::process::Command::new(program).arg(RELEASES).spawn() {
        eprintln!("无法打开下载页:{error}");
    }
}

fn interact(app: &AppHandle) {
    let en = crate::saved_lang(app) == "en";
    let cached = app.state::<UpdateState>().update.lock().unwrap().clone();
    let update = match cached {
        Some(update) => update,
        None => {
            set_phase(app, Phase::Checking { silent: false });
            match check(app) {
                Ok(Some(update)) => {
                    found(app, update.clone());
                    update
                }
                Ok(None) => {
                    set_phase(app, Phase::Idle(None));
                    let ver = app.package_info().version.to_string();
                    return message(app, if en { format!("You are already on the latest version (v{ver}).") } else { format!("当前已是最新版本（v{ver}）。") });
                }
                Err(error) => {
                    eprintln!("检查更新失败:{error}");
                    set_phase(app, Phase::Idle(None));
                    return message(app, (if en { "Could not check for updates. Check your network or download the latest version from the website." } else { "暂时无法检查更新，请检查网络或前往官网下载最新版。" }).into());
                }
            }
        }
    };
    let (ver, cur) = (update.version.clone(), update.current_version.clone());
    // 便携版只提示去下载页,绝不下载或运行 NSIS 安装包(免得在便携目录之外再装出一份)
    if portable() {
        let text = if en { format!("RallyVox v{ver} is available (current: v{cur}). Portable builds cannot self-update. Open the download page?") } else { format!("发现 RallyVox v{ver}（当前 v{cur}）。便携版不支持自动覆盖，是否打开下载页面手动替换？") };
        if confirm(app, text, MessageDialogKind::Info, if en { "Open Download Page" } else { "打开下载页面" }, if en { "Cancel" } else { "取消" }) {
            open_releases();
        }
        return;
    }
    let text = if en { format!("RallyVox v{ver} is available (current: v{cur}). Installing the update will restart RallyVox and briefly disconnect voice. Update now?") } else { format!("发现 RallyVox v{ver}（当前 v{cur}）。下载并安装更新会重启客户端（当前语音会暂时断开），是否立即更新？") };
    if !confirm(app, text, MessageDialogKind::Info, if en { "Update Now" } else { "立即更新" }, if en { "Later" } else { "稍后" }) {
        return;
    }
    if let Err(error) = install(app, update) {
        eprintln!("更新失败:{error}");
        *app.state::<UpdateState>().update.lock().unwrap() = None;
        set_phase(app, Phase::Idle(None));
        let text = if en { format!("Update failed: {error}\nOpen the download page to install manually?") } else { format!("更新失败：{error}\n是否打开下载页面手动安装？") };
        if confirm(app, text, MessageDialogKind::Warning, if en { "Open Download Page" } else { "打开下载页面" }, if en { "Cancel" } else { "取消" }) {
            open_releases();
        }
    }
}

fn should_publish(last: Option<(Instant, Option<u8>)>, now: Instant, percent: Option<u8>) -> bool {
    let Some((time, shown)) = last else { return true };
    now.duration_since(time) >= Duration::from_millis(250)
        || percent.is_some_and(|pct| pct == 100 || shown.is_none_or(|prev| pct >= prev + 2))
}

/// 下载(首次、每涨 2%、间隔满 250ms 或达到 100% 时刷新)并校验 Ed25519 签名 → 保存悬浮窗布局 → 安装:
/// Windows 由 NSIS passive 安装器接管(插件拉起安装器后直接退出本进程,装完自动重启);macOS 覆盖 .app 后重启
fn install(app: &AppHandle, mut update: Update) -> Result<(), String> {
    // 检查用的 10 秒超时会沿用到下载,整包下载放宽到 10 分钟
    update.timeout = Some(Duration::from_secs(600));
    let version = update.version.clone();
    let (mut received, mut last) = (0u64, None);
    set_phase(app, Phase::Downloading { version: version.clone(), percent: None, downloaded: 0, total: None });
    let bytes = tauri::async_runtime::block_on(update.download(
        |chunk, total| {
            received += chunk as u64;
            let total = total.filter(|total| *total > 0);
            let percent = total.map(|size| (received * 100 / size).min(100) as u8);
            let now = Instant::now();
            if should_publish(last, now, percent) {
                last = Some((now, percent));
                set_phase(app, Phase::Downloading { version: version.clone(), percent, downloaded: received, total });
            }
        },
        || {},
    ))
    .map_err(|e| e.to_string())?;
    set_phase(app, Phase::Installing { version });
    if let Some(window) = app.get_webview_window("overlay") {
        crate::save_layout(app, window.is_visible().unwrap_or(true));
    }
    update.install(bytes).map_err(|e| e.to_string())?;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::{is_msix_packaged, is_portable_dir, label, payload, should_publish, Duration, Instant, Phase};
    use std::fs;

    #[test]
    fn unpackaged_test_process_is_not_msix() {
        assert!(!is_msix_packaged());
    }

    #[test]
    fn tells_portable_from_installed_by_uninstaller() {
        let root = std::env::temp_dir().join(format!("rallyvox-updater-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = |name: &str, files: &[&str]| {
            let dir = root.join(name);
            fs::create_dir_all(&dir).unwrap();
            for file in files {
                fs::write(dir.join(file), "").unwrap();
            }
            dir
        };
        let installed = [dir("lower", &["RallyVox.exe", "uninstall.exe"]), dir("upper", &["RallyVox.exe", "Uninstall.exe"]), dir("caps", &["UNINSTALL.EXE"])];
        let portable = [dir("empty", &[]), dir("portable", &["RallyVox.exe", "server.txt"]), dir("lookalike", &["uninstall.exe.bak", "my-uninstall.exe"])];
        // 只有 Windows 区分便携版;macOS 一律走覆盖更新
        let windows = cfg!(target_os = "windows");
        for path in &installed {
            assert!(!is_portable_dir(path), "{}", path.display());
        }
        for path in &portable {
            assert_eq!(is_portable_dir(path), windows, "{}", path.display());
        }
        fs::remove_dir_all(&root).unwrap();
    }

    fn downloading(percent: Option<u8>) -> Phase {
        Phase::Downloading { version: "1.0.0".into(), percent, downloaded: 45, total: percent.map(|_| 100) }
    }

    #[test]
    fn progress_payload_and_throttle() {
        for silent in [true, false] {
            let state = payload(&Phase::Checking { silent }, true);
            assert_eq!(state["phase"], "checking");
            assert_eq!(state["silent"], silent);
            assert_eq!(state["portable"], true);
        }
        assert_eq!(payload(&downloading(Some(45)), false), serde_json::json!({
            "phase": "downloading", "version": "1.0.0", "percent": 45, "downloaded": 45, "total": 100, "portable": false, "silent": false
        }));
        let unknown = payload(&downloading(None), false);
        assert!(unknown["total"].is_null() && unknown["percent"].is_null());
        assert_eq!(unknown["downloaded"], 45);
        let installing = payload(&Phase::Installing { version: "1.0.0".into() }, false);
        assert_eq!(installing["phase"], "installing");
        assert_eq!(installing["version"], "1.0.0");
        assert_eq!(payload(&Phase::Idle(None), false)["phase"], "idle");
        let time = Instant::now();
        assert!(should_publish(None, time, None));
        let last = Some((time, Some(30)));
        assert!(!should_publish(last, time + Duration::from_millis(249), Some(31)));
        assert!(should_publish(last, time, Some(32)));
        assert!(should_publish(Some((time, None)), time + Duration::from_millis(250), None));
        assert!(should_publish(Some((time, Some(99))), time, Some(100)));
    }

    #[test]
    fn tray_update_labels_cover_every_phase_in_both_languages() {
        let ver = Some("0.8.6".to_string());
        let cases = [
            (Phase::Idle(None), ("检查更新", "Check for Updates"), true),
            (Phase::Idle(ver), ("更新到 v0.8.6", "Update to v0.8.6"), true),
            (Phase::Installing { version: "1.0.0".into() }, ("正在安装更新…", "Installing Update…"), false),
            (Phase::Checking { silent: false }, ("正在检查更新…", "Checking for Updates…"), false),
            (downloading(Some(45)), ("正在下载更新 (45%)…", "Downloading Update (45%)…"), false),
            (downloading(None), ("正在下载更新…", "Downloading Update…"), false),
        ];
        for (phase, (zh, en), enabled) in cases {
            assert_eq!(label("zh-CN", &phase), (zh.to_string(), enabled), "{phase:?}");
            assert_eq!(label("en", &phase), (en.to_string(), enabled), "{phase:?}");
            assert!(!en.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)), "{en}");
        }
    }
}
