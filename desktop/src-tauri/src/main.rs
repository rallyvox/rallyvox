// 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod hotkey;
mod recovery;
use recovery::OverlayEvent;
mod updater;

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
#[cfg(target_os = "windows")]
use webview2_com::{
    take_pwstr,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Profile4, ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    },
    PermissionRequestedEventHandler, SetPermissionStateCompletedHandler,
};
#[cfg(target_os = "windows")]
use windows::core::{Interface, HSTRING, PWSTR};

use tauri::{
    ipc::CapabilityBuilder,
    webview::{Color, PageLoadEvent},
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Listener, Manager, Url, UserAttentionType, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

/// 悬浮窗是否处于「调整位置」状态(可拖动、不穿透)
static OVERLAY_UNLOCKED: AtomicBool = AtomicBool::new(false);

/// 悬浮窗加载的服务器来源:悬浮窗意外不存在时据此重建
struct OverlayServer(Url);

/// 悬浮窗位置、大小(逻辑像素)与显隐:%APPDATA%\app.rallyvox.desktop\overlay.json。
/// 缺字段用默认值,整份读不出或类型不对时整份回落默认
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(default)]
struct OverlayLayout {
    #[serde(default)]
    version: u8,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
}

impl Default for OverlayLayout {
    fn default() -> Self {
        Self { version: 1, x: 16.0, y: 16.0, width: 260.0, height: 420.0, visible: false }
    }
}

fn overlay_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("overlay.json"))
}

fn read_layout(file: &Path) -> std::io::Result<OverlayLayout> {
    let mut layout = parse_layout(&fs::read_to_string(file)?);
    if layout.version == 0 {
        layout.version = 1;
        layout.visible = false;
        fs::write(file, serde_json::to_vec(&layout)?)?;
    }
    Ok(layout)
}

fn parse_layout(text: &str) -> OverlayLayout {
    serde_json::from_str(text).unwrap_or_default()
}

/// 尺寸夹到 160–800 × 100–1000;左上角不在任何一块显示器的工作区(逻辑像素 x, y, 宽, 高)里时
/// (副屏拔掉了、坐标异常)放回主屏 (16, 16)
fn clamp_layout(layout: OverlayLayout, screens: &[(f64, f64, f64, f64)]) -> OverlayLayout {
    let defaults = OverlayLayout::default();
    let size = |value: f64, min: f64, max: f64, fallback: f64| if value.is_finite() { value.clamp(min, max) } else { fallback };
    let inside = screens.iter().any(|&(x, y, width, height)| layout.x >= x && layout.y >= y && layout.x < x + width && layout.y < y + height);
    let (x, y) = if inside { (layout.x, layout.y) } else { (defaults.x, defaults.y) };
    OverlayLayout { version: 1, x, y, width: size(layout.width, 160.0, 800.0, defaults.width), height: size(layout.height, 100.0, 1000.0, defaults.height), visible: layout.visible }
}

/// 读保存的悬浮窗布局,并按当前接着的显示器校验
fn saved_layout(app: &AppHandle) -> OverlayLayout {
    let layout = overlay_file(app).ok().and_then(|file| read_layout(&file).ok()).unwrap_or_default();
    let screens: Vec<_> = app.available_monitors().unwrap_or_default().iter().map(|monitor| {
        let (area, scale) = (monitor.work_area(), monitor.scale_factor());
        (area.position.x as f64 / scale, area.position.y as f64 / scale, area.size.width as f64 / scale, area.size.height as f64 / scale)
    }).collect();
    clamp_layout(layout, &screens)
}

/// 记下悬浮窗当前的位置、大小与显隐(锁定、隐藏、关闭、退出时调用,不在拖动中逐像素写盘);拿不到几何信息或尺寸为 0 时只更新显隐
fn save_layout(app: &AppHandle, visible: bool) {
    let mut layout = overlay_file(app).ok().and_then(|file| fs::read_to_string(file).ok()).map(|text| parse_layout(&text)).unwrap_or_default();
    if let Some(window) = app.get_webview_window("overlay") {
        if let (Ok(position), Ok(size), Ok(scale)) = (window.outer_position(), window.inner_size(), window.scale_factor()) {
            if size.width > 0 && size.height > 0 {
                let (position, size) = (position.to_logical::<f64>(scale), size.to_logical::<f64>(scale));
                layout = OverlayLayout { version: 1, x: position.x, y: position.y, width: size.width, height: size.height, visible };
            }
        }
    }
    layout.version = 1;
    layout.visible = visible;
    if let Err(error) = write_config(overlay_file(app), &serde_json::to_string(&layout).expect("布局")) {
        eprintln!("无法保存悬浮窗位置:{error}");
    }
}

/// 保存服务器地址的配置文件:%APPDATA%\app.rallyvox.desktop\server.txt
fn config_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("server.txt"))
}

/// 桌面端界面语言:网页启动与切换语言时经 desktop-lang 同步,保存在同目录 lang.txt
fn lang_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("lang.txt"))
}

fn valid_lang(text: &str) -> Option<&'static str> {
    match text.trim() {
        "zh-CN" => Some("zh-CN"),
        "en" => Some("en"),
        _ => None,
    }
}

/// 事件载荷是 JSON 字符串,如 "en"
fn parse_lang(payload: &str) -> Option<&'static str> {
    valid_lang(&serde_json::from_str::<String>(payload).ok()?)
}

/// 没保存过时用中文,网页加载后会立即同步实际语言
fn saved_lang(app: &AppHandle) -> &'static str {
    lang_file(app).ok().and_then(|file| fs::read_to_string(file).ok()).and_then(|text| valid_lang(&text)).unwrap_or("zh-CN")
}

/// 产品名(主窗口标题、托盘提示)、悬浮窗标题、托盘菜单 7 项(「更新」项的实际文字随更新状态变,见 updater::label)
struct TrayLabels {
    product: &'static str,
    overlay: &'static str,
    items: [(&'static str, &'static str); 7],
}

fn tray_labels(lang: &str) -> TrayLabels {
    if lang == "en" {
        TrayLabels {
            product: "RallyVox",
            overlay: "RallyVox · Overlay",
            items: [("show", "Show Window"), ("overlay", "Show/Hide Overlay"), ("overlay-mode", "Overlay: All / Speakers"), ("overlay-move", "Overlay: Move / Lock"), ("server", "Change Server"), ("update", "Check for Updates"), ("quit", "Quit")],
        }
    } else {
        TrayLabels {
            product: "RallyVox",
            overlay: "RallyVox · 悬浮窗",
            items: [("show", "显示主窗口"), ("overlay", "显示/隐藏悬浮窗"), ("overlay-mode", "悬浮窗:切换全部/说话者"), ("overlay-move", "悬浮窗:调整位置/锁定"), ("server", "更换服务器"), ("update", "检查更新"), ("quit", "退出")],
        }
    }
}

// 以下地址解析与预检返回的错误都是连接页词典(public/i18n/desktop.json)的键

/// 只认 https;http 只给本机回环地址
fn checked(url: Url) -> Result<Url, String> {
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
        return Err("unsupportedScheme".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("invalidUrl".into());
    }
    Ok(url)
}

/// 纯邀请码不能当成单标签主机交给 DNS。URL 解析器会把纯数字改写为 IPv4,须在此之前判断。
fn bare_code(text: &str) -> bool {
    if text.is_empty() || text.contains("://") {
        return false;
    }
    let host = text.split(['/', '?', '#']).next().unwrap();
    let host = host.rsplit_once(':').filter(|(_, port)| port.parse::<u16>().is_ok()).map_or(host, |(host, _)| host);
    !host.contains('.') && !host.eq_ignore_ascii_case("localhost") && host != "[::1]" && text != "::1"
}

/// 连接页输入的地址:省略协议时补 https://;保留完整路径、查询与 #片段(社区短链、邀请码),供连接后首次打开
fn parse_target(address: &str) -> Result<Url, String> {
    let text = address.trim();
    if bare_code(text) {
        return Err("bareCode".into());
    }
    let text = if text == "::1" { "[::1]" } else { text };
    let text = if text.contains("://") { text.to_string() } else { format!("https://{text}") };
    checked(Url::parse(&text).map_err(|_| "invalidUrl".to_string())?)
}

/// 保存的服务器配置只留来源(协议 + 主机 + 端口)
fn server_origin(address: &str) -> Result<Url, String> {
    let server = parse_target(address)?;
    Url::parse(&server.origin().ascii_serialization()).map_err(|e| e.to_string())
}

/// 唤起协议 rallyvox://open?url=<编码后的完整地址>(安装版注册):只认 open 这一个动作,
/// 目标须写明协议且是 https(或回环 http),javascript:、file:、其他自定义协议一律不认
fn deep_link(link: &str) -> Option<Url> {
    let link = Url::parse(link).ok()?;
    if link.scheme() != "rallyvox" || link.host_str() != Some("open") || !matches!(link.path(), "" | "/") {
        return None;
    }
    let target = link.query_pairs().find(|(key, _)| key == "url")?.1;
    checked(Url::parse(&target).ok()?).ok()
}

/// 命令行参数里的唤起链接(第一个是程序路径)
fn deep_link_arg(args: impl Iterator<Item = String>) -> Option<Url> {
    args.skip(1).find_map(|arg| deep_link(&arg))
}

/// 本进程启动参数里的唤起链接。Tauri 重启时沿用原来的启动参数,所以用环境变量(重启出的新进程会继承)
/// 记下已经处理过,免得之后每次重启(连接、更换服务器)都把它再套用一遍
fn launch_link() -> Option<Url> {
    if std::env::var_os("RALLYVOX_LINK_DONE").is_some() {
        return None;
    }
    std::env::set_var("RALLYVOX_LINK_DONE", "1");
    deep_link_arg(std::env::args())
}

/// 先看用户配置目录的 server.txt;没有这个文件时再看程序所在目录的 server.txt(IT 预置后打包的便携版,解压即用)。
/// 用户配置目录里的文件存在但为空时不再回落,否则永远换不掉预置的服务器
fn read_server(file: &Path, portable: Option<&Path>) -> Option<Url> {
    let text = match fs::read_to_string(file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::read_to_string(portable?).ok()?,
        result => result.ok()?,
    };
    server_origin(text.trim()).ok()
}

fn saved_server(app: &AppHandle) -> Option<Url> {
    let portable = std::env::current_exe().ok().map(|exe| exe.with_file_name("server.txt"));
    read_server(&config_file(app).ok()?, portable.as_deref())
}

fn valid_theme(value: &str) -> Option<&'static str> {
    match value {
        "light" => Some("light"),
        "dark" => Some("dark"),
        _ => None,
    }
}

fn saved_theme(app: &AppHandle) -> &'static str {
    app.path().app_config_dir().ok().and_then(|dir| fs::read_to_string(dir.join("theme.txt")).ok())
        .and_then(|text| valid_theme(text.trim())).unwrap_or("dark")
}

fn background(theme: &str) -> Color {
    if theme == "light" { Color(238, 242, 246, 255) } else { Color(11, 13, 17, 255) }
}

// 50i-1 从片段读访客码。查询中的临时码也移入片段,不随首个 GET 发给服务器。
fn guest_target(mut url: Url) -> (Url, bool) {
    let mut hash = url.clone();
    hash.set_query(url.fragment());
    let guest = |url: &Url| url.query_pairs().find(|(key, value)| key == "temp" && !value.is_empty()).map(|(_, value)| value.into_owned());
    let Some(token) = guest(&hash).or_else(|| guest(&url)) else { return (url, false) };
    let without_guest = |url: &Url| url.query_pairs().filter(|(key, _)| key != "temp")
        .map(|(key, value)| (key.into_owned(), value.into_owned())).collect::<Vec<_>>();
    let query = without_guest(&url);
    url.set_query(None);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    let fragment = without_guest(&hash);
    hash.set_query(None);
    hash.query_pairs_mut().append_pair("temp", &token).extend_pairs(fragment);
    url.set_fragment(hash.query());
    (url, true)
}

/// 只在用户确认并通过预检后跨进程传递。访客标记由 URL 推导,不信任文件里的布尔值。
#[derive(serde::Deserialize, serde::Serialize, Debug)]
struct Pending {
    url: Url,
    confirmed: bool,
    ephemeral: bool,
    name: Option<String>,
}

impl Pending {
    fn new(url: Url, name: Option<String>) -> Self {
        let (url, ephemeral) = guest_target(url);
        Self { url, confirmed: true, ephemeral, name }
    }
}

fn take_pending(dir: &Path) -> Result<Option<Pending>, Box<dyn std::error::Error>> {
    let file = dir.join("pending.json");
    let bytes = match fs::read(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    fs::remove_file(file)?;
    let pending: Pending = serde_json::from_slice(&bytes)?;
    if !pending.confirmed {
        return Ok(None);
    }
    Ok(Some(Pending::new(checked(pending.url)?, pending.name)))
}

#[derive(serde::Deserialize, serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Recent {
    origin: String,
    name: Option<String>,
    last_used: u64,
}

fn recents(dir: &Path) -> Result<Vec<Recent>, String> {
    match fs::read(dir.join("servers.json")) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
    }
}

fn write_recents(dir: &Path, items: &[Recent]) -> Result<(), String> {
    write_config(Ok(dir.join("servers.json")), &serde_json::to_string(items).expect("最近连接"))
}

fn remove_recent(dir: &Path, origin: &str) -> Result<(), String> {
    let mut items = recents(dir)?;
    items.retain(|item| item.origin != origin);
    write_recents(dir, &items)
}

fn remember(dir: &Path, target: &Pending, change_default: bool) -> Result<(), String> {
    if target.ephemeral {
        return Ok(());
    }
    let origin = target.url.origin().ascii_serialization();
    if change_default {
        write_config(Ok(dir.join("server.txt")), &origin)?;
    }
    let mut items = recents(dir)?;
    let name = target.name.clone().or_else(|| items.iter().find(|item| item.origin == origin)?.name.clone());
    items.retain(|item| item.origin != origin);
    let last_used = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs();
    items.insert(0, Recent { origin, name, last_used });
    items.truncate(8);
    write_recents(dir, &items)
}

fn write_config(file: tauri::Result<PathBuf>, text: &str) -> Result<(), String> {
    let file = file.map_err(|e| e.to_string())?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(&file, text).map_err(|e| e.to_string())
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// 连前只请求来源下的 /api/state,不带深链参数。通过后仍须等待主窗就绪才保存。
async fn probe(app: &AppHandle, server: &Url) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    return app.state::<win_probe::Probes>().run(server).await;
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        http_probe(server).await
    }
}

#[cfg(not(target_os = "windows"))]
async fn http_probe(server: &Url) -> Result<Option<String>, String> {
    let failed = |error: reqwest::Error| {
        let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&error);
        while let Some(inner) = source {
            if inner.is::<native_tls::Error>() {
                return "tls".to_string();
            }
            source = inner.source();
        }
        "unreachable".to_string()
    };
    let origin = server.origin();
    let redirects = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.url().origin() != origin || attempt.previous().len() >= 10 { attempt.stop() } else { attempt.follow() }
    });
    let client = reqwest::Client::builder().redirect(redirects).timeout(PROBE_TIMEOUT).build().map_err(failed)?;
    let response = client.get(server.join("/api/state").expect("固定路径")).send().await.map_err(failed)?;
    if !response.status().is_success() || response.url().origin() != server.origin() {
        return Err("notRallyvox".into());
    }
    let body = response.bytes().await.map_err(failed)?;
    state_name(&body)
}

fn state_name(body: &[u8]) -> Result<Option<String>, String> {
    match serde_json::from_slice::<serde_json::Value>(body) {
        Ok(state) if state.get("member").is_some() => {
            let name = [state.get("siteName"), state.pointer("/guild/name")].into_iter().flatten()
                .filter_map(|name| name.as_str()).map(str::trim).find(|name| !name.is_empty());
            Ok(name.map(|name| name.chars().take(48).collect()))
        }
        _ => Err("notRallyvox".into()),
    }
}

#[cfg(target_os = "windows")]
mod win_probe {
    use super::{state_name, Url, PROBE_TIMEOUT};
    use std::{
        fs, path::Path, sync::{atomic::{AtomicBool, AtomicU64, Ordering}, mpsc, Arc, Mutex},
        thread, time::{Duration, Instant},
    };
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
    use windows::{
        core::{w, Interface, HSTRING, PCWSTR, PWSTR, Result},
        Win32::{
            Foundation::{E_ABORT, E_ACCESSDENIED, E_OUTOFMEMORY, E_POINTER, HWND, WAIT_FAILED},
            System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
            UI::{Shell::SHCreateMemStream, WindowsAndMessaging::*},
        },
    };

    type Outcome = std::result::Result<Option<String>, String>;

    pub(super) fn sweep(root: &Path) -> std::io::Result<()> {
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some((pid, seq)) = name.to_str().and_then(|s| s.strip_prefix("rallyvox-probe-"))
                .and_then(|s| s.split_once('-')) else { continue };
            let (Ok(pid), Ok(_)) = (pid.parse::<u32>(), seq.parse::<u64>()) else { continue };
            if pid == std::process::id() || !entry.file_type()?.is_dir() {
                continue;
            }
            if let Err(error) = fs::remove_dir_all(entry.path()) {
                if !matches!(error.raw_os_error(), Some(2 | 3 | 5 | 32 | 145)) {
                    eprintln!("无法清理旧预检目录:{error}");
                }
            }
        }
        Ok(())
    }

    pub(super) fn sweep_on_start() {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
        thread::spawn(|| {
            if let Err(error) = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) } {
                eprintln!("无法降低清扫线程优先级:{error}");
            }
            if let Err(error) = sweep(&std::env::temp_dir()) {
                eprintln!("无法扫描旧预检目录:{error}");
            }
        });
    }

    // 重启不等浏览器退出,遗留目录由后续启动清扫。
    #[derive(Default)]
    pub(super) struct Probes {
        exiting: Arc<AtomicBool>,
        threads: Mutex<Vec<thread::JoinHandle<()>>>,
    }

    impl Probes {
        pub(super) async fn run(&self, server: &Url) -> Outcome {
            let origin = server.origin().ascii_serialization();
            let (tx, mut rx) = tauri::async_runtime::channel(1);
            {
                let mut threads = self.threads.lock().unwrap();
                if self.exiting.load(Ordering::SeqCst) {
                    return Err("unreachable".into());
                }
                threads.retain(|thread| !thread.is_finished());
                let exiting = self.exiting.clone();
                threads.push(thread::spawn(move || {
                    if let Err(error) = isolated(&origin, &exiting, tx) {
                        eprintln!("WebView2 预检或清理失败:{error}");
                    }
                }));
            }
            rx.recv().await.ok_or("unreachable")?
        }

        pub(super) fn detach_for_restart(&self) {
            self.exiting.store(true, Ordering::SeqCst);
            self.threads.lock().unwrap().clear();
        }

        pub(super) fn shutdown(&self) {
            self.exiting.store(true, Ordering::SeqCst);
            self.wait_cleanup();
        }

        pub(super) fn wait_cleanup(&self) {
            for thread in self.threads.lock().unwrap().drain(..) {
                thread.join().expect("预检线程异常退出");
            }
        }
    }

    fn isolated(origin: &str, exiting: &AtomicBool, reply: tauri::async_runtime::Sender<Outcome>) -> std::result::Result<(), Box<dyn std::error::Error>> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("rallyvox-probe-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir(&dir)?;
        let result = unsafe { on_sta(origin, &dir, exiting, reply) };
        // 启动中断时运行时仍可能短暂持有文件。只等本次新建的目录解锁。
        let until = Instant::now() + Duration::from_secs(3);
        loop {
            match fs::remove_dir_all(&dir) {
                Ok(()) => break,
                Err(error) if matches!(error.raw_os_error(), Some(5 | 32 | 145)) && Instant::now() < until =>
                    thread::sleep(Duration::from_millis(50)),
                Err(error) => return Err(error.into()),
            }
        }
        result.map_err(Into::into)
    }

    // 在 DispatchMessage 返回后才取结果,绝不在 WebView2 回调栈内 Close 或嵌套泵消息。
    fn wait<T>(rx: mpsc::Receiver<T>, deadline: Instant, exiting: &AtomicBool) -> Result<T> {
        let mut msg = MSG::default();
        loop {
            if exiting.load(Ordering::SeqCst) || Instant::now() >= deadline {
                return Err(E_ABORT.into());
            }
            if let Ok(value) = rx.try_recv() {
                return Ok(value);
            }
            unsafe {
                if PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    if msg.message == WM_QUIT {
                        return Err(E_ABORT.into());
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                } else {
                    let ms = deadline.saturating_duration_since(Instant::now()).as_millis().min(100) as u32;
                    if MsgWaitForMultipleObjectsEx(None, ms, QS_ALLINPUT, MWMO_INPUTAVAILABLE) == WAIT_FAILED {
                        return Err(windows::core::Error::from_thread());
                    }
                }
            }
        }
    }

    unsafe fn on_sta(origin: &str, dir: &Path, exiting: &AtomicBool, reply: tauri::async_runtime::Sender<Outcome>) -> Result<()> {
        let init_deadline = Instant::now() + Duration::from_secs(30);
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = CreateWindowExW(Default::default(), w!("STATIC"), PCWSTR::null(), WS_POPUP,
            0, 0, 1, 1, None, None, None, None).and_then(|hwnd| {
            let result = create(hwnd, origin, dir, init_deadline, exiting, reply);
            DestroyWindow(hwnd)?;
            result
        });
        CoUninitialize();
        result
    }

    unsafe fn create(hwnd: HWND, origin: &str, dir: &Path, init_deadline: Instant, exiting: &AtomicBool,
                     reply: tauri::async_runtime::Sender<Outcome>) -> Result<()> {
        let (tx, rx) = mpsc::channel();
        let ready = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |status, env| {
            tx.send(status.and_then(|_| env.ok_or(E_POINTER.into()))).map_err(|_| E_ABORT.into())
        }));
        CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(dir.as_os_str()), None, &ready)?;
        let env = wait(rx, init_deadline, exiting)??;
        // 系统策略可能覆盖用户数据目录,绝不在共享配置下创建控制器。
        let mut folder = PWSTR::null();
        env.cast::<ICoreWebView2Environment7>()?.UserDataFolder(&mut folder)?;
        if !super::recovery::same_folder(Path::new(&take_pwstr(folder)), dir) {
            return Err(E_ACCESSDENIED.into());
        }

        let (tx, exited) = mpsc::channel();
        let mut token = 0;
        env.cast::<ICoreWebView2Environment5>()?.add_BrowserProcessExited(&BrowserProcessExitedEventHandler::create(
            Box::new(move |_, _| tx.send(()).map_err(|_| E_ABORT.into()))
        ), &mut token)?;
        let (tx, rx) = mpsc::channel();
        let ready = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |status, controller| {
            tx.send(status.and_then(|_| controller.ok_or(E_POINTER.into()))).map_err(|_| E_ABORT.into())
        }));
        env.CreateCoreWebView2Controller(hwnd, &ready)?;
        let controller = wait(rx, init_deadline, exiting)??;
        let result = fetch(&controller, env.clone(), origin, Instant::now() + PROBE_TIMEOUT, exiting);
        // 初始化失败时发送端随栈释放,接收端立即返回 unreachable。取数结束后清理不再影响结果。
        let _ = reply.try_send(result.unwrap_or_else(|error| {
            eprintln!("WebView2 预检失败:{error}");
            Err("unreachable".into())
        }));
        controller.Close()?;
        drop(controller);
        // 取数已结束。实站从 Close 到浏览器释放目录超过 6 秒,退出时也要继续泵消息。
        wait(exited, Instant::now() + Duration::from_secs(30), &AtomicBool::new(false))
    }

    const HTML: &str = r#"<!doctype html><meta charset="utf-8"><script>
(async () => {
  const send = data => chrome.webview.postMessage(data);
  try {
    const response = await fetch('/api/state', { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    const { ok, status, url } = response;
    if (!ok || !response.body) return send({ ok, status, url, body: '' });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0, body = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262144) {
        reader.cancel();
        return send({ error: 'tooLarge' });
      }
      body += decoder.decode(value, { stream: true });
    }
    send({ ok, status, url, body: body + decoder.decode() });
  } catch {
    send({ error: 'network' });
  }
})();
</script>"#;
    const HEADERS: &str = "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; connect-src 'self'; script-src 'sha256-cpltr5IGJTnMs72bXKkaaYmW6VYO2+vjKDE4MYP/Oeg='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

    #[test]
    fn verifies_message_origin_and_final_url() {
        let page = "https://example.org/__rallyvox_probe__";
        let api = "https://example.org/api/state";
        let mut data = serde_json::json!({"ok":true,"status":200,"url":api,"body":"{\"member\":null}"});
        assert_eq!(message(page, page, api, &data), Ok(None));
        assert_eq!(message(api, page, api, &data).unwrap_err(), "notRallyvox");
        data["url"] = format!("{api}?next").into();
        assert_eq!(message(page, page, api, &data).unwrap_err(), "notRallyvox");
        data["url"] = api.into();
        data["status"] = 302.into();
        assert_eq!(message(page, page, api, &data).unwrap_err(), "notRallyvox");
    }

    fn message(source: &str, page: &str, api: &str, data: &serde_json::Value) -> Outcome {
        if source != page {
            return Err("notRallyvox".into());
        }
        let body = data["body"].as_str().ok_or("notRallyvox")?;
        if data["ok"] != true || data["url"] != api || !matches!(data["status"].as_u64(), Some(200..=299)) || body.len() > 262144 {
            return Err("notRallyvox".into());
        }
        state_name(body.as_bytes())
    }

    unsafe fn fetch(controller: &ICoreWebView2Controller, env: ICoreWebView2Environment, origin: &str,
                   deadline: Instant, exiting: &AtomicBool) -> Result<Outcome> {
        controller.SetIsVisible(false)?;
        let view = controller.CoreWebView2()?;
        let settings = view.Settings()?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetAreDevToolsEnabled(false)?;
        let mut token = 0;
        view.add_NewWindowRequested(&NewWindowRequestedEventHandler::create(Box::new(|_, args| {
            args.ok_or(E_POINTER)?.SetHandled(true)
        })), &mut token)?;
        view.add_PermissionRequested(&PermissionRequestedEventHandler::create(Box::new(|_, args| {
            args.ok_or(E_POINTER)?.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)
        })), &mut token)?;
        view.cast::<ICoreWebView2_4>()?.add_DownloadStarting(&DownloadStartingEventHandler::create(Box::new(|_, args| {
            args.ok_or(E_POINTER)?.SetCancel(true)
        })), &mut token)?;
        view.cast::<ICoreWebView2_5>()?.add_ClientCertificateRequested(&ClientCertificateRequestedEventHandler::create(Box::new(|_, args| {
            args.ok_or(E_POINTER)?.SetCancel(true)
        })), &mut token)?;
        view.cast::<ICoreWebView2_10>()?.add_BasicAuthenticationRequested(&BasicAuthenticationRequestedEventHandler::create(Box::new(|_, args| {
            args.ok_or(E_POINTER)?.SetCancel(true)
        })), &mut token)?;

        let page = format!("{origin}/__rallyvox_probe__");
        let api = format!("{origin}/api/state");
        let document = page.clone();
        view.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(move |_, args| {
            let args = args.ok_or(E_POINTER)?;
            let mut uri = PWSTR::null();
            args.SetCancel(true)?;
            args.Uri(&mut uri)?;
            args.SetCancel(take_pwstr(uri) != document)
        })), &mut token)?;

        let document = page.clone();
        let endpoint = api.clone();
        let mut sent = false;
        let stream = SHCreateMemStream(Some(HTML.as_bytes())).ok_or(E_OUTOFMEMORY)?;
        let local = env.CreateWebResourceResponse(&stream, 200, w!("OK"), &HSTRING::from(HEADERS))?;
        let denied = env.CreateWebResourceResponse(None, 403, w!("Forbidden"), w!("Cache-Control: no-store"))?;
        view.AddWebResourceRequestedFilter(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
        view.add_WebResourceRequested(&WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
            let args = args.ok_or(E_POINTER)?;
            // 先拒绝,即便后续 COM 读取失败也不能把虚拟页发往远端。
            args.SetResponse(&denied)?;
            let request = args.Request()?;
            let mut raw = PWSTR::null();
            request.Uri(&mut raw)?;
            let uri = take_pwstr(raw);
            request.Method(&mut raw)?;
            let get = take_pwstr(raw) == "GET";
            let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
            args.ResourceContext(&mut context)?;
            if get && uri == document && context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT {
                args.SetResponse(&local)
            } else if get && uri == endpoint && !sent && matches!(context,
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH | COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST) {
                sent = true;
                args.SetResponse(None)
            } else {
                Ok(())
            }
        })), &mut token)?;

        let (tx, rx) = mpsc::channel();
        let cert = tx.clone();
        view.cast::<ICoreWebView2_14>()?.add_ServerCertificateErrorDetected(&ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
            args.ok_or(E_POINTER)?.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)?;
            cert.send(Err("tls".into())).map_err(|_| E_ABORT.into())
        })), &mut token)?;
        // redirect:error 和网络故障在脚本中都表现为 TypeError,且 302 不触发
        // WebResourceResponseReceived。此实例只放行一次真实请求,从 Network 事件取状态。
        let (done, enabled) = mpsc::channel();
        view.CallDevToolsProtocolMethod(w!("Network.enable"), w!("{}"), &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, _| {
            done.send(status).map_err(|_| E_ABORT.into())
        })))?;
        wait(enabled, deadline, exiting)??;
        let mut receivers = Vec::new();
        for name in ["Network.responseReceivedExtraInfo", "Network.loadingFailed"] {
            let receiver = view.GetDevToolsProtocolEventReceiver(&HSTRING::from(name))?;
            let failure = tx.clone();
            receiver.add_DevToolsProtocolEventReceived(&DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                let mut raw = PWSTR::null();
                args.ok_or(E_POINTER)?.ParameterObjectAsJson(&mut raw)?;
                let event: serde_json::Value = serde_json::from_str(&take_pwstr(raw)).map_err(|_| E_ABORT)?;
                let reason = if matches!(event["statusCode"].as_u64(), Some(300..=599)) {
                    "notRallyvox"
                } else if event["type"] == "Fetch" {
                    match event["errorText"].as_str().ok_or(E_ABORT)? {
                        "net::ERR_ABORTED" => return Ok(()), // 超限时脚本主动取消读取
                        error if error.starts_with("net::ERR_CERT_") || error.starts_with("net::ERR_SSL_") => "tls",
                        _ => "unreachable",
                    }
                } else {
                    return Ok(());
                };
                failure.send(Err(reason.into())).map_err(|_| E_ABORT.into())
            })), &mut token)?;
            receivers.push(receiver);
        }
        let url = HSTRING::from(&page);
        view.add_WebMessageReceived(&WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let args = args.ok_or(E_POINTER)?;
            let mut raw = PWSTR::null();
            args.Source(&mut raw)?;
            let source = take_pwstr(raw);
            args.WebMessageAsJson(&mut raw)?;
            let data: serde_json::Value = serde_json::from_str(&take_pwstr(raw)).map_err(|_| E_ABORT)?;
            if source == page && data["error"] == "network" {
                return Ok(()); // 等待宿主的具体失败事件,避免 JS 报错抢先盖掉重定向或 TLS。
            }
            tx.send(message(&source, &page, &api, &data)).map_err(|_| E_ABORT.into())
        })), &mut token)?;
        view.Navigate(&url)?;
        wait(rx, deadline, exiting)
    }
}

/// WebView2 的权限请求:当前服务器来源的麦克风、本地连接页读剪贴板(识别复制的地址)直接放行,其余来源与权限走默认
#[cfg(target_os = "windows")]
fn granted(kind: COREWEBVIEW2_PERMISSION_KIND, uri: &str, server: Option<&Url>) -> bool {
    let Ok(uri) = Url::parse(uri) else { return false };
    (kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE && server.is_some_and(|server| server.origin() == uri.origin()))
        || (kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ && uri.host_str() == Some("tauri.localhost"))
}

/// 主窗口不再弹 WebView2 自带的站点权限框(选过「拒绝」会被记住,桌面端没有地址栏可改,麦克风就永久打不开),
/// 并把当前服务器可能已被记住的麦克风「拒绝」改回允许
#[cfg(target_os = "windows")]
fn allow_permissions(window: &tauri::WebviewWindow, server: Option<&Url>) -> tauri::Result<()> {
    let server = server.cloned();
    let app = window.app_handle().clone();
    window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let mut runtime = PWSTR::null();
        if webview.environment().BrowserVersionString(&mut runtime).is_ok() {
            append_diag(&app, "WebView2", &take_pwstr(runtime));
        }
        if let Some(server) = &server {
            watch_process(app, &core);
            let profile = core.cast::<ICoreWebView2_13>().and_then(|core| core.Profile()).and_then(|profile| profile.cast::<ICoreWebView2Profile4>());
            if let Ok(profile) = profile {
                let origin = HSTRING::from(server.origin().ascii_serialization());
                let done = SetPermissionStateCompletedHandler::create(Box::new(|_| Ok(())));
                if let Err(error) = profile.SetPermissionState(COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, &origin, COREWEBVIEW2_PERMISSION_STATE_ALLOW, &done) {
                    eprintln!("无法重置麦克风权限:{error}");
                }
            }
        }
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            let mut uri = PWSTR::null();
            args.Uri(&mut uri)?;
            if granted(kind, &take_pwstr(uri), server.as_ref()) {
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
            Ok(())
        }));
        let mut token = 0;
        if let Err(error) = core.add_PermissionRequested(&handler, &mut token) {
            eprintln!("无法注册权限回调:{error}");
        }
    })
}

/// macOS 的 WKWebView 申请麦克风时由系统按 Info.plist 的用途说明弹授权框,这里不用处理
#[cfg(not(target_os = "windows"))]
fn allow_permissions(_window: &tauri::WebviewWindow, _server: Option<&Url>) -> tauri::Result<()> {
    Ok(())
}

/// 过渡窗只负责显示。地址、重试轮次和计时都由 Rust 持有。
struct Startup {
    target: Pending,
    change_default: bool,
    boot: Mutex<Boot>,
}

#[derive(Default)]
struct Boot {
    attempt: u64,
    shown: bool,
    ready: bool,
    slow: bool,
    recovery: bool,
    legacy: bool,
}

impl Boot {
    fn advance(&mut self, attempt: u64, seconds: u8) -> bool {
        if self.attempt != attempt || self.shown {
            return false;
        }
        match seconds {
            3 => self.slow = true,
            4 => self.legacy = true,
            10 => self.recovery = true,
            _ => unreachable!(),
        }
        true
    }
}

fn splash_state(app: &AppHandle) {
    let startup = app.state::<Startup>();
    let progress = {
        let boot = startup.boot.lock().unwrap();
        serde_json::json!({ "slow": boot.slow, "recovery": boot.recovery, "legacy": boot.legacy })
    };
    if let Err(error) = app.emit_to("splash", "desktop-connection", progress) {
        eprintln!("无法更新连接状态:{error}");
    }
}

fn start_timer(app: &AppHandle, finished: bool) {
    let app = app.clone();
    let attempt = app.state::<Startup>().boot.lock().unwrap().attempt;
    std::thread::spawn(move || {
        let deadlines: &[u8] = if finished { &[4] } else { &[3, 10] };
        let mut previous = 0;
        for &seconds in deadlines {
            std::thread::sleep(Duration::from_secs((seconds - previous) as u64));
            previous = seconds;
            if !app.state::<Startup>().boot.lock().unwrap().advance(attempt, seconds) {
                break;
            }
            splash_state(&app);
        }
    });
}

/// picker 活跃时即使后台加载完毕也不抢焦点。站外登录与手动放行仅展示页面,不据此更改默认服。
fn reveal(app: &AppHandle, ready_attempt: Option<u64>) {
    let startup = app.state::<Startup>();
    let show = {
        let mut boot = startup.boot.lock().unwrap();
        if ready_attempt.is_some_and(|attempt| attempt != boot.attempt || boot.ready) {
            return;
        }
        let show = !boot.shown;
        boot.shown = true;
        boot.ready |= ready_attempt.is_some();
        show
    };
    if show {
        log_diag(app, "Main shown");
        if !app.state::<Picker>().active.load(Ordering::SeqCst) {
            focus(app, "main");
        }
        if let Some(splash) = app.get_webview_window("splash") {
            if let Err(error) = splash.destroy() {
                eprintln!("无法关闭过渡窗:{error}");
            }
        }
    }
    if ready_attempt.is_some() {
        let dir = app.path().app_config_dir().expect("配置目录");
        if let Err(error) = remember(&dir, &startup.target, startup.change_default) {
            eprintln!("无法保存连接记录:{error}");
        }
    }
}

// 全局 event.emit 不携带发送窗口,emitTo 的目标也不能证明来源。仅主窗在文档启动前将三个
// 50i-1 事件转交受 origin / 窗口双重约束的命令。旧文档发来的迟到 ready 不能结束新一轮重试。
const MAIN_EVENTS: &str = r#"
(() => {
  const { event, core } = window.__TAURI__;
  const attempt = core.invoke('main_event', { name: 'document' });
  let reported = false, observer;
  window.__TAURI__.event = { ...event, async emit(name, payload) {
    if (name === 'desktop-app-ready') {
      reported = true;
      observer?.disconnect();
    }
    if (['desktop-app-ready', 'desktop-theme', 'desktop-switch-server'].includes(name)) {
      await core.invoke('main_event', { name, payload, attempt: await attempt });
      return;
    }
    return event.emit(name, payload);
  }};

  // 旧服在首屏状态渲染完成后移除 data-boot。新服由页面自己报告,包括可重试的错误页。
  const legacyReady = () => {
    if (reported || document.querySelector('#boot-screen') || document.documentElement.dataset.boot !== undefined) return;
    if (document.querySelector('#auth, #setup, .app')) {
      window.__TAURI__.event.emit('desktop-app-ready', { kind: 'ready' });
    }
  };
  document.addEventListener('DOMContentLoaded', () => {
    if (reported || document.querySelector('#boot-screen')) return;
    const root = document.documentElement;
    if (root.dataset.boot !== undefined) {
      observer = new MutationObserver(legacyReady);
      observer.observe(root, { attributes: true, attributeFilter: ['data-boot'] });
    } else {
      legacyReady();
    }
  });
  window.addEventListener('load', legacyReady);
})();
"#;

#[tauri::command]
fn main_event(window: tauri::WebviewWindow, name: String, payload: Option<serde_json::Value>, attempt: Option<u64>) -> Result<u64, String> {
    let app = window.app_handle();
    let startup = app.state::<Startup>();
    if window.label() != "main" || window.url().map_err(|e| e.to_string())?.origin() != startup.target.url.origin() {
        return Err("invalidUrl".into());
    }
    let current = startup.boot.lock().unwrap().attempt;
    if attempt != Some(current) {
        return Ok(current);
    }
    match name.as_str() {
        "desktop-app-ready" => match payload.as_ref().and_then(|p| p["kind"].as_str()) {
            Some("auth" | "setup" | "ready") => reveal(app, attempt),
            // 50i-1 已画好可重试的错误页,展示但不把失败连接记作成功。
            Some("error") => reveal(app, None),
            _ => {}
        },
        "desktop-switch-server" if payload.is_none() => open_picker(app),
        "desktop-theme" => {
            if let Some(theme) = payload.as_ref().and_then(|p| p.as_str()).and_then(valid_theme) {
                write_config(app.path().app_config_dir().map(|dir| dir.join("theme.txt")), theme)?;
                for label in ["splash", "picker"] {
                    app.emit_to(label, "desktop-theme", theme).map_err(|e| e.to_string())?;
                }
            }
        }
        _ => {}
    }
    Ok(current)
}

fn build_main(app: &AppHandle, server: &Url) -> tauri::Result<()> {
    let startup = app.state::<Startup>();
    let origin = server.origin();
    let script = format!("if (window === window.top && location.origin === {:?}) {{ {MAIN_EVENTS} }}", origin.ascii_serialization());
    start_timer(app, false);
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(startup.target.url.clone()))
        .initialization_script(script)
        .visible(false)
        .background_color(background(saved_theme(app)))
        .on_page_load(move |window, load| {
            let app = window.app_handle();
            if app.state::<Startup>().boot.lock().unwrap().shown {
                return;
            }
            if load.event() != PageLoadEvent::Finished { return; }
            if load.url().origin() != origin {
                log_diag(app, "Unexpected origin");
                app.state::<Startup>().boot.lock().unwrap().recovery = true;
                splash_state(app);
            } else {
                start_timer(app, true);
            }
        })
        .title("RallyVox")
        .inner_size(1200.0, 780.0)
        .min_inner_size(720.0, 480.0)
        .decorations(cfg!(target_os = "macos"))
        .shadow(true)
        // 关闭原生拦截,保留网页内拖人、拖频道排序与聊天区拖图。
        .disable_drag_drop_handler()
        .build()?;
    allow_permissions(&window, Some(server))
}

#[derive(Default)]
struct Picker {
    active: AtomicBool,
    generation: AtomicU64,
}

fn local_page(url: &Url) -> bool {
    matches!((url.scheme(), url.host_str()), ("tauri", Some("localhost")) | ("http", Some("tauri.localhost")))
        && url.port().is_none() && matches!(url.path(), "" | "/" | "/index.html")
}

fn build_local(app: &AppHandle, label: &str, open: Option<&Url>, replacing: Option<&Url>) -> Result<(), String> {
    let theme = saved_theme(app);
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let mut data = serde_json::json!({
        "theme": theme, "lang": fs::read_to_string(dir.join("lang.txt")).ok().and_then(|text| valid_lang(&text)),
        "mac": cfg!(target_os = "macos"), "view": label,
    });
    if label == "picker" {
        data["recent"] = serde_json::json!(recents(&dir)?);
        data["open"] = serde_json::json!(open);
        data["replacing"] = serde_json::json!(replacing);
        data["cancel"] = serde_json::json!(app.try_state::<Startup>().is_some() || replacing.is_some());
    } else {
        data["host"] = serde_json::json!(host(&app.state::<Startup>().target.url));
    }
    let dictionary = include_str!("../../../public/i18n/desktop.json");
    let script = format!("window.desktopTranslations = {dictionary}; window.desktop = {data};");
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .on_navigation(local_page)
        .initialization_script(script)
        .title("RallyVox")
        .background_color(background(theme))
        .inner_size(1200.0, 780.0)
        .min_inner_size(720.0, 480.0)
        .decorations(cfg!(target_os = "macos"))
        .build().map_err(|e| e.to_string())?;
    if label == "picker" {
        allow_permissions(&window, None).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn open_picker(app: &AppHandle) {
    let picker = app.state::<Picker>();
    if picker.active.swap(true, Ordering::SeqCst) {
        focus(app, "picker");
        return;
    }
    for label in ["main", "splash"] {
        if let Some(window) = app.get_webview_window(label) {
            // 原生窗与 WebView 的可见性分别设置,让网页的 document.hidden 同步生效。
            if let Err(error) = window.hide().and_then(|_| window.as_ref().hide()) {
                eprintln!("无法隐藏 {label}:{error}");
            }
        }
    }
    // Windows 在托盘或同步 IPC 回调里建 WebView 会死锁。
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = build_local(&app, "picker", None, None) {
            eprintln!("无法打开选服窗:{error}");
            cancel_picker(&app);
        }
    });
}

fn cancel_picker(app: &AppHandle) {
    let picker = app.state::<Picker>();
    picker.generation.fetch_add(1, Ordering::SeqCst);
    picker.active.store(false, Ordering::SeqCst);
    if app.try_state::<Startup>().is_none() {
        // 冷启动异源链接被取消:原配置从未改动,重启不再消费启动参数。
        if saved_server(app).is_some() {
            app.request_restart();
        } else {
            app.exit(0);
        }
        return;
    }
    if let Some(window) = app.get_webview_window("picker") {
        if let Err(error) = window.destroy() {
            eprintln!("无法关闭选服窗:{error}");
        }
    }
    show_main(app);
}

#[tauri::command]
fn forget(app: AppHandle, origin: String) -> Result<(), String> {
    remove_recent(&app.path().app_config_dir().map_err(|e| e.to_string())?, &origin)
}

#[tauri::command]
fn splash_action(app: AppHandle, action: String) -> Result<(), String> {
    let startup = app.state::<Startup>();
    let mut boot = startup.boot.lock().unwrap();
    if boot.shown {
        return Ok(());
    }
    if action == "retry" {
        *boot = Boot { attempt: boot.attempt + 1, ..Boot::default() };
    }
    drop(boot);
    match action.as_str() {
        "ready" => splash_state(&app),
        "retry" => {
            splash_state(&app);
            start_timer(&app, false);
            let main = app.get_webview_window("main").ok_or("missingWindow")?;
            let target = &startup.target.url;
            if main.url().as_ref().ok() == Some(target) {
                main.reload()
            } else {
                main.navigate(target.clone())
            }.map_err(|e| e.to_string())?;
        }
        "show" => reveal(&app, None),
        "switch" => open_picker(&app),
        "exit" => app.exit(0),
        _ => return Err("未知启动操作".into()),
    }
    Ok(())
}

/// 透明、置顶、鼠标穿透的游戏内悬浮窗,复用服务器上的 /overlay 页面;位置、大小与显隐按 overlay.json 恢复
/// (show 为 true 时不管上次是否隐藏都显示:悬浮窗意外不存在、用户要打开时重建)
fn build_overlay(app: &AppHandle, server: &Url, lang: &str) -> tauri::Result<()> {
    let layout = saved_layout(app);
    let url = server.join("/overlay?desktop=1").expect("固定路径");
    WebviewWindowBuilder::new(app, "overlay", WebviewUrl::External(url))
        .title(tray_labels(lang).overlay)
        .inner_size(layout.width, layout.height)
        .position(layout.x, layout.y)
        .visible(false)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .build()?;
    Ok(())
}

/// 悬浮窗显隐与解锁状态:告诉主窗口(顶栏按钮按下态、设置里的按钮文案)与悬浮窗(虚线框与拖动抓手)
fn emit_overlay_state(app: &AppHandle) {
    let visible = app.state::<Mutex<recovery::Overlay>>().lock().unwrap().visible();
    let unlocked = OVERLAY_UNLOCKED.load(Ordering::Relaxed);
    let _ = app.emit_to("main", "desktop-overlay-state", serde_json::json!({ "visible": visible, "unlocked": unlocked }));
    let _ = app.emit_to("overlay", "desktop-overlay-unlock", serde_json::json!({ "unlocked": unlocked }));
}

/// 解锁:不穿透、可缩放,由网页显示虚线框与抓手拖动(始终无系统标题栏、保持透明);锁定:恢复穿透与固定大小
fn set_unlocked(window: &tauri::WebviewWindow, unlocked: bool) {
    OVERLAY_UNLOCKED.store(unlocked, Ordering::Relaxed);
    let _ = window.set_resizable(unlocked);
    let _ = window.set_ignore_cursor_events(!unlocked);
}

/// Previous behavior:
/// 收起悬浮窗(关闭按钮、托盘、顶栏按钮):先锁定恢复穿透,再隐藏并记下位置与「隐藏」;窗口保留,随时再打开
/// Hiding now saves the layout and destroys the overlay. Showing it creates a fresh WebView.
fn hide_overlay(app: &AppHandle, window: &tauri::WebviewWindow) {
    set_unlocked(window, false);
    save_layout(app, false);
    let _ = window.hide();
    let _ = window.as_ref().hide();
    if window.destroy().is_err() { log_diag(app, "Overlay destroy failed"); }
}

/// 显示 / 隐藏悬浮窗;窗口意外不存在时按保存的服务器重建(Windows 上在事件回调里同步建窗会死锁,放到独立线程)
fn overlay_event(app: &AppHandle, event: OverlayEvent) {
    use recovery::OverlayAction;
    let Some(server) = app.try_state::<OverlayServer>() else { return };
    // Serialize transitions and persistence on the UI thread. Only construction runs off-thread.
    let action = app.state::<Mutex<recovery::Overlay>>().lock().unwrap().update(event);
    match action {
        OverlayAction::Build => {
            let server = server.0.clone();
            let handle = app.clone();
            std::thread::spawn(move || {
                let event = if build_overlay(&handle, &server, saved_lang(&handle)).is_ok() {
                    OverlayEvent::Built
                } else {
                    log_diag(&handle, "Overlay creation failed");
                    OverlayEvent::Failed
                };
                queue_overlay(&handle, event);
            });
        }
        OverlayAction::Present(unlocked) => {
            if let Some(window) = app.get_webview_window("overlay") {
                set_unlocked(&window, unlocked);
                if window.as_ref().show().and_then(|_| window.show()).is_err() {
                    log_diag(app, "Overlay show failed");
                    overlay_event(app, OverlayEvent::Hide);
                    return;
                }
                save_layout(app, true);
            }
        }
        OverlayAction::Destroy => {
            if let Some(window) = app.get_webview_window("overlay") {
                hide_overlay(app, &window);
            }
        }
        OverlayAction::Wait => {}
    }
    emit_overlay_state(app);
}

fn queue_overlay(app: &AppHandle, event: OverlayEvent) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || overlay_event(&handle, event));
}

/// 两个窗口共用服务器事件权限;悬浮窗只多一个解锁时拖动抓手用的拖动权限,其余窗口控制只给主窗口。
fn allow_server(app: &AppHandle, server: &Url) -> tauri::Result<()> {
    let origin = server.origin().ascii_serialization();
    let id: String = origin.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    app.add_capability(
        CapabilityBuilder::new(format!("server-{id}"))
            .remote(format!("{origin}/*"))
            .windows(["main", "overlay"])
            .permission("core:event:default"),
    )?;
    app.add_capability(
        CapabilityBuilder::new(format!("server-overlay-{id}"))
            .remote(format!("{origin}/*"))
            .windows(["overlay"])
            .permission("core:window:allow-start-dragging"),
    )?;
    app.add_capability(
        CapabilityBuilder::new(format!("server-main-{id}"))
            .remote(format!("{origin}/*"))
            .windows(["main"])
            .permission("core:window:allow-start-dragging")
            .permission("core:window:allow-internal-toggle-maximize")
            .permission("core:window:allow-minimize")
            .permission("core:window:allow-toggle-maximize")
            .permission("core:window:allow-close")
            .permission("core:window:allow-is-maximized")
            // 「无法访问麦克风」引导里的「打开系统麦克风设置」;connect 不给远程页面
            .permission("allow-open-mic-settings")
            .permission("allow-main-event"),
    )
}

fn host(url: &Url) -> String {
    match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap()),
        None => url.host_str().unwrap().into(),
    }
}

fn restart_with(app: &AppHandle, pending: Pending) -> Result<(), String> {
    let file = app.path().app_config_dir().map(|dir| dir.join("pending.json"));
    write_config(file, &serde_json::to_string(&pending).expect("待打开地址"))?;
    if let Some(window) = app.get_webview_window("overlay") {
        save_layout(app, window.is_visible().unwrap_or(true));
    }
    #[cfg(target_os = "windows")]
    app.state::<win_probe::Probes>().detach_for_restart();
    app.request_restart();
    Ok(())
}

fn is_current(app: &AppHandle, target: &Url) -> bool {
    app.try_state::<OverlayServer>().is_some_and(|server| server.0 == *target)
}

/// 取消或重新打开选服窗后,旧预检即使成功也不得重启。
#[tauri::command]
async fn connect(app: AppHandle, url: String) -> Result<(), String> {
    let target = parse_target(&url)?;
    if is_current(&app, &target) {
        cancel_picker(&app);
        return Ok(());
    }
    let picker = app.state::<Picker>();
    let generation = picker.generation.load(Ordering::SeqCst);
    let name = probe(&app, &target).await?;
    if picker.active.load(Ordering::SeqCst) && picker.generation.load(Ordering::SeqCst) == generation {
        restart_with(&app, Pending::new(target, name))?;
    }
    Ok(())
}

fn switch_message(en: bool, from: &Url, target: &Pending) -> String {
    let (from, to) = (host(from), host(&target.url));
    let mut text = if en {
        format!("Switch from {from} to {to}? Voice will briefly disconnect.")
    } else {
        format!("从 {from} 切换到 {to}？当前语音会暂时断开。")
    };
    if target.ephemeral {
        text.push_str(if en { " This guest link will not change your default server." } else { "本次访客连接不会更改默认服务器。" });
    }
    text
}

/// 运行中先确认、再预检,均在独立线程完成。两个步骤都不会关闭原会话。
fn reopen(app: &AppHandle, target: &Url) {
    if is_current(app, target) {
        show_main(app);
        return;
    }
    let mut pending = Pending::new(target.clone(), None);
    let saved = saved_server(app);
    let current = app.try_state::<OverlayServer>();
    // 临时会话可能与默认服不同,既不静默替换默认服,也不静默中断另一台服的通话。
    let change = current.as_ref().map(|server| &server.0).into_iter().chain(saved.as_ref())
        .find(|from| from.origin() != target.origin()).cloned();
    let needs_probe = change.is_some() || saved.is_none();
    let app = app.clone();
    std::thread::spawn(move || {
        let lang = saved_lang(&app);
        if let Some(from) = change {
            let en = lang == "en";
            let (ok, cancel) = if en { ("Switch", "Cancel") } else { ("切换", "取消") };
            if !app.dialog().message(switch_message(en, &from, &pending)).kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(ok.into(), cancel.into())).blocking_show() {
                return;
            }
        }
        if needs_probe {
            match tauri::async_runtime::block_on(probe(&app, &pending.url)) {
                Ok(name) => pending.name = name,
                Err(error) => {
                    let words: serde_json::Value = serde_json::from_str(include_str!("../../../public/i18n/desktop.json")).expect("桌面词典");
                    app.dialog().message(words[lang][&error].as_str().expect("预检错误")).kind(MessageDialogKind::Error).blocking_show();
                    return;
                }
            }
        }
        if let Err(error) = restart_with(&app, pending) {
            eprintln!("无法保存唤起链接:{error}");
        }
    });
}

/// 直接进入的只可能是已确认候选、已存服务器或它的同源深链。
fn direct_target(pending: Option<Pending>, link: Option<&Url>, saved: Option<&Url>) -> Option<Pending> {
    pending.or_else(|| {
        let server = saved?;
        let target = link.unwrap_or(server);
        (server.origin() == target.origin()).then(|| Pending::new(target.clone(), None))
    })
}

fn start(app: &AppHandle, link: Option<Url>) -> Result<(), Box<dyn std::error::Error>> {
    log_diag(app, "Startup");
    let saved = saved_server(app);
    let pending = take_pending(&app.path().app_config_dir()?)?;
    let Some(target) = direct_target(pending, link.as_ref(), saved.as_ref()) else {
        app.state::<Picker>().active.store(true, Ordering::SeqCst);
        return Ok(build_local(app, "picker", link.as_ref(), saved.as_ref())?);
    };
    let server = server_origin(target.url.as_str())?;
    let change_default = saved.as_ref() != Some(&server);
    app.manage(Startup { target, change_default, boot: Mutex::new(Boot::default()) });
    app.manage(OverlayServer(server.clone()));
    build_local(app, "splash", None, None)?;
    allow_server(app, &server)?;
    build_main(app, &server)?;
    log_diag(app, "Main created");
    if saved_layout(app).visible {
        queue_overlay(app, OverlayEvent::Show);
    }
    Ok(())
}

/// 网页「无法访问麦克风」引导里的按钮:打开系统设置的麦克风隐私页(系统级开关关着时网页里恢复不了)
#[tauri::command]
fn open_mic_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let (program, page) = ("explorer", "ms-settings:privacy-microphone");
    #[cfg(target_os = "macos")]
    let (program, page) = ("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
    std::process::Command::new(program).arg(page).spawn().map(drop).map_err(|e| e.to_string())
}

fn active_label(app: &AppHandle) -> &'static str {
    if app.state::<Picker>().active.load(Ordering::SeqCst) {
        "picker"
    } else if app.try_state::<Startup>().is_some_and(|startup| !startup.boot.lock().unwrap().shown) {
        "splash"
    } else {
        "main"
    }
}

fn show_main(app: &AppHandle) {
    let label = active_label(app);
    focus(app, label);
}

fn focus(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        if let Err(error) = window.unminimize().and_then(|_| window.as_ref().show()).and_then(|_| window.show()).and_then(|_| window.set_focus()) {
            eprintln!("无法显示 {label}:{error}");
        }
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    let overlay = app.get_webview_window("overlay");
    match id {
        "show" => show_main(app),
        "reload" => {
            let label = active_label(app);
            if label == "splash" && splash_action(app.clone(), "retry".into()).is_err() {
                log_diag(app, "Startup retry failed");
            }
            if let Some(window) = app.get_webview_window(label) {
                if window.reload().is_err() { log_diag(app, "Window reload failed"); }
                focus(app, label);
            }
        }
        #[cfg(windows)]
        "compat_disable_gpu" => prompt_gpu(app, !saved_gpu_mode(app)),
        "overlay" => queue_overlay(app, OverlayEvent::Toggle),
        // 交给网页切换并保存「全部成员 / 只显示说话者」
        "overlay-mode" => {
            let _ = app.emit_to("main", "desktop-overlay-mode", ());
        }
        // 解锁后由网页显示虚线框与拖动抓手,可拖动和调整大小(不出系统标题栏);再点一次锁定并恢复穿透
        "overlay-move" => {
                // 锁定时记下拖好的位置与大小(不在拖动中逐像素写盘)
            queue_overlay(app, OverlayEvent::Move);
        }
        "server" => open_picker(app),
        // 检查 / 安装更新:原生确认框与签名校验都在 updater.rs
        "update" => updater::run(app),
        "quit" => {
            if let Some(window) = &overlay {
                save_layout(app, window.is_visible().unwrap_or(true));
            }
            app.exit(0);
        }
        _ => {}
    }
}

/// 作战通知:网页只发事件,由这里弹系统通知并闪任务栏(不给远程页面开通知插件权限)
fn parse_alert(payload: &str) -> Option<(String, String)> {
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    let clip = |key: &str, max: usize| value.get(key)?.as_str().map(|text| text.chars().take(max).collect::<String>());
    Some((clip("title", 120)?, clip("body", 240).unwrap_or_default()))
}

fn show_alert(app: &AppHandle, payload: &str) {
    let Some((title, body)) = parse_alert(payload) else { return };
    if let Err(error) = app.notification().builder().title(title).body(body).show() {
        eprintln!("无法显示系统通知:{error}");
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(Some(UserAttentionType::Critical));
    }
}

/// 任务栏与托盘图标跟随社区(有标志用标志,没有则是社区主色底的默认图形):
/// 网页把图标画成正方形的 RGBA 像素发来(desktop-icon)。边长或像素数对不上的一律忽略
#[derive(serde::Deserialize)]
struct IconPayload {
    size: u32,
    rgba: Vec<u8>,
}

fn parse_icon(payload: &str) -> Option<tauri::image::Image<'static>> {
    let icon: IconPayload = serde_json::from_str(payload).ok()?;
    if !(16..=256).contains(&icon.size) || icon.rgba.len() != (icon.size * icon.size * 4) as usize {
        return None;
    }
    Some(tauri::image::Image::new_owned(icon.rgba, icon.size, icon.size))
}

fn apply_icon(app: &AppHandle, payload: &str) {
    let Some(image) = parse_icon(payload) else { return };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_icon(image.clone());
    }
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_icon(Some(image));
    }
}

fn tray_menu_entries(lang: &str, include_update: bool) -> Vec<(&'static str, &'static str)> {
    let en = lang == "en";
    let mut items: Vec<_> = tray_labels(lang).items.into_iter().filter(|(id, _)| include_update || *id != "update").collect();
    items.insert(1, ("reload", if en { "Reload Window" } else { "重新加载窗口" }));
    #[cfg(windows)]
    items.insert(2, ("compat_disable_gpu", if en { "Compatibility mode (Disable GPU)" } else { "兼容模式（禁用 GPU 加速）" }));
    items
}

fn tray_menu(app: &AppHandle, lang: &str) -> tauri::Result<Menu<tauri::Wry>> {
    // 商店 MSIX 版由 Microsoft Store 托管更新,托盘省略「更新」项(6 项);其余版本按当前更新状态出文字与可点状态
    let items = tray_menu_entries(lang, !updater::is_msix_packaged())
        .into_iter()
        .map(|(id, text)| match id {
            "update" => {
                let (text, enabled) = updater::tray_item(app, lang);
                MenuItem::with_id(app, id, text, enabled, None::<&str>)
            }
            _ => MenuItem::with_id(app, id, text, true, None::<&str>),
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items.iter().map(|item| item as _).collect();
    Menu::with_items(app, &refs)
}

/// 更新状态变了:按当前语言重建托盘菜单(须在主线程调用)
fn refresh_tray(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id("main") {
        match tray_menu(app, saved_lang(app)) {
            Ok(menu) => { let _ = tray.set_menu(Some(menu)); }
            Err(error) => eprintln!("无法更新托盘菜单:{error}"),
        }
    }
}

/// 切换语言:保存并立即更新两个窗口标题、托盘提示与菜单
fn apply_lang(app: &AppHandle, lang: &'static str) {
    if let Ok(file) = lang_file(app) {
        let _ = fs::create_dir_all(file.parent().unwrap());
        if let Err(error) = fs::write(&file, lang) {
            eprintln!("无法保存界面语言:{error}");
        }
    }
    let labels = tray_labels(lang);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(labels.product);
    }
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.set_title(labels.overlay);
    }
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(labels.product));
        match tray_menu(app, lang) {
            Ok(menu) => { let _ = tray.set_menu(Some(menu)); }
            Err(error) => eprintln!("无法更新托盘菜单:{error}"),
        }
    }
}

fn build_tray(app: &AppHandle, lang: &str) -> tauri::Result<()> {
    let menu = tray_menu(app, lang)?;
    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().expect("缺少图标"))
        .tooltip(tray_labels(lang).product)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| on_menu(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn log_diag(app: &AppHandle, stage: &'static str) {
    append_diag(app, stage, "");
}

fn append_diag(app: &AppHandle, stage: &'static str, runtime: &str) {
    use std::io::Write;
    static LOCK: Mutex<()> = Mutex::new(());
    let Ok(_guard) = LOCK.lock() else { return };
    let Ok(dir) = app.path().app_data_dir() else { return };
    if fs::create_dir_all(&dir).is_err() { return; }
    let file = dir.join("desktop.log");
    let time = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let version: String = runtime.chars().take(48).take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let line = format!("{time} {} {stage} {version}\n", env!("CARGO_PKG_VERSION"));
    if file.metadata().is_ok_and(|m| m.len() + line.len() as u64 > 256 * 1024) {
        let _ = fs::write(file, line);
    } else if let Ok(mut out) = fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = out.write_all(line.as_bytes());
    }
}

#[cfg(windows)]
const GPU_ARGS: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

#[cfg(windows)]
fn gpu_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("compat_disable_gpu"))
}

#[cfg(windows)]
fn saved_gpu_mode(app: &AppHandle) -> bool {
    gpu_file(app).ok().and_then(|path| fs::read_to_string(path).ok()).as_deref() == Some("true")
}

#[cfg(windows)]
struct GpuDisabled(bool);

#[cfg(windows)]
fn configure_gpu(app: &AppHandle) {
    use std::env;
    let current = env::var(GPU_ARGS).unwrap_or_default();
    let added = env::var_os("RALLYVOX_GPU_SUFFIX").is_some();
    let requested = saved_gpu_mode(app) || env::args_os().any(|arg| arg == "--disable-gpu");
    // WebView2 appends this to wry's environment options (features and autoplay).
    let (args, injected) = recovery::browser_args(&current, added, requested);
    if args != current { env::set_var(GPU_ARGS, &args); }
    if injected {
        env::set_var("RALLYVOX_GPU_SUFFIX", "1");
    } else if added {
        env::remove_var("RALLYVOX_GPU_SUFFIX");
    }
    let disabled = args.split_ascii_whitespace().any(|arg| arg == "--disable-gpu");
    app.manage(GpuDisabled(disabled));
    log_diag(app, if disabled { "GPU disabled" } else { "GPU default" });
}

#[cfg(windows)]
fn prompt_gpu(app: &AppHandle, enable: bool) {
    let handle = app.clone();
    let en = saved_lang(app) == "en";
    let message = match (en, enable) {
        (true, true) => "Disable GPU acceleration and restart RallyVox?",
        (true, false) => "Restore default GPU settings and restart RallyVox? The --disable-gpu launch flag takes precedence.",
        (false, true) => "要禁用 GPU 硬件加速并重启 RallyVox 吗？",
        (false, false) => "要恢复默认 GPU 设置并重启 RallyVox 吗？（注：启动参数 --disable-gpu 优先级更高）",
    };
    let save_err = if en { "Could not save graphics settings." } else { "无法保存图形兼容设置。" };
    app.dialog().message(message).buttons(MessageDialogButtons::OkCancel).show(move |ok| {
        if !ok { return; }
        if write_config(gpu_file(&handle), if enable { "true" } else { "false" }).is_ok() {
            handle.request_restart();
        } else {
            log_diag(&handle, "GPU preference write failed");
            handle.dialog().message(save_err).show(|_| {});
        }
    });
}

#[cfg(windows)]
fn watch_process(app: AppHandle, core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2) {
    use recovery::{Action, Failure};
    use webview2_com::{ProcessFailedEventHandler, Microsoft::Web::WebView2::Win32::*};
    let start = Instant::now();
    let policy = Mutex::new(recovery::Recovery::default());
    let handle = app.clone();
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        unsafe { args.ProcessFailedKind(&mut kind)?; }
        let failure = match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => Failure::Renderer,
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => Failure::Frame,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => Failure::Hung,
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => Failure::Gpu,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => Failure::Browser,
            _ => Failure::Other,
        };
        let action = policy.lock().unwrap().record(failure, start.elapsed());
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            log_diag(&app, match failure {
                Failure::Renderer => "ProcessFailed renderer",
                Failure::Frame => "ProcessFailed frame",
                Failure::Hung => "ProcessFailed unresponsive",
                Failure::Gpu => "ProcessFailed GPU",
                Failure::Browser => "ProcessFailed browser",
                Failure::Other => "ProcessFailed other",
            });
            match action {
                Action::Reload => {
                    if let Some(main) = app.get_webview_window("main") {
                        if main.reload().is_err() { log_diag(&app, "Renderer reload failed"); }
                    }
                }
                Action::SuggestGpu if !app.state::<GpuDisabled>().0 => prompt_gpu(&app, true),
                Action::SuggestRestart => {
                    let handle = app.clone();
                    let msg = if saved_lang(&app) == "en" {
                        "WebView2 stopped. Restart RallyVox?"
                    } else {
                        "WebView2 渲染进程已停止，是否重启 RallyVox？"
                    };
                    app.dialog().message(msg)
                        .buttons(MessageDialogButtons::OkCancel).show(move |ok| {
                            if ok { handle.request_restart(); }
                        });
                }
                _ => {}
            }
        });
        Ok(())
    }));
    let mut token = 0;
    if unsafe { core.add_ProcessFailed(&handler, &mut token) }.is_err() {
        log_diag(&app, "ProcessFailed registration failed");
    }
}

fn main() {
    let keys = hotkey::default_keys();
    let listener_keys = keys.clone();
    #[cfg(target_os = "macos")]
    let mut launch = Some(launch_link());
    tauri::Builder::default()
        .manage(Picker::default())
        .manage(Mutex::new(recovery::Overlay::default()))
        // 只留一个实例:再次启动(包括点了 rallyvox:// 链接)时把参数交给正在运行的实例。须最先注册
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main(app);
            if let Some(target) = deep_link_arg(args.into_iter()) {
                reopen(app, &target);
            }
        }))
        .plugin(tauri_plugin_notification::init())
        // 只供 Rust 侧调用:capabilities 与 allow_server() 都不给任何网页 updater / dialog 权限
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![connect, forget, splash_action, main_event, open_mic_settings])
        .setup(move |app| {
            let handle = app.handle().clone();
            #[cfg(target_os = "windows")]
            {
                configure_gpu(&handle);
                win_probe::sweep_on_start();
                handle.manage(win_probe::Probes::default());
            }
            let lang = saved_lang(&handle);
            // 托盘菜单的「更新」项要读更新状态,须在建托盘之前托管
            handle.manage(updater::UpdateState::default());
            build_tray(&handle, lang)?;
            // 网页启动和切换语言时同步(菜单只能在主线程改)
            let lang_handle = handle.clone();
            app.listen_any("desktop-lang", move |event| {
                if let Some(lang) = parse_lang(event.payload()) {
                    let app = lang_handle.clone();
                    let _ = lang_handle.run_on_main_thread(move || apply_lang(&app, lang));
                }
            });
            // 网页启动和改键时同步键位(来自 localStorage 的 echo-settings.keys)。启动后第一次直接生效;
            // 此后须主窗口在前台且距上次生效满 2 秒(hotkey::allow_rebind),防服务器页面在后台循环改绑采样按键。
            // 键位没变的(网页每次保存设置都会重发)不算一次改绑,免得调个音量就挡住紧接着的改键
            let keys_handle = handle.clone();
            app.listen_any("desktop-keys", move |event| {
                #[cfg(windows)]
                let focused = hotkey::MAIN_FOCUSED.load(Ordering::Relaxed);
                #[cfg(not(windows))]
                let focused = keys_handle.get_webview_window("main").and_then(|window| window.is_focused().ok()).unwrap_or(false);
                let ack = listener_keys.lock().unwrap().rebind(event.payload(), focused, Instant::now());
                let _ = keys_handle.emit_to("main", "desktop-keys-ack", ack);
            });
            let alert_handle = handle.clone();
            app.listen_any("desktop-alert", move |event| show_alert(&alert_handle, event.payload()));
            // 网页登录后、社区换了标志或主色时发来新图标(窗口与托盘图标只能在主线程改)
            let icon_handle = handle.clone();
            app.listen_any("desktop-icon", move |event| {
                let app = icon_handle.clone();
                let payload = event.payload().to_string();
                let _ = icon_handle.run_on_main_thread(move || apply_icon(&app, &payload));
            });
            // 语音设置里的「调整悬浮窗位置」,与托盘菜单同一操作
            let overlay_handle = handle.clone();
            app.listen_any("desktop-overlay-move", move |_| on_menu(&overlay_handle, "overlay-move"));
            // 顶栏悬浮窗按钮:与托盘「显示/隐藏悬浮窗」同一操作
            let toggle_handle = handle.clone();
            app.listen_any("desktop-overlay-toggle", move |_| queue_overlay(&toggle_handle, OverlayEvent::Toggle));
            // 主窗口或悬浮窗网页(重新)加载后回报当前显隐与解锁状态
            let ready_handle = handle.clone();
            app.listen_any("desktop-overlay-ready", move |_| emit_overlay_state(&ready_handle));
            // 两个无参事件:主窗口就绪时回放已发现的新版本;网页提示条「立即更新」与托盘「更新」同一流程(仍要原生确认与签名校验);
            // Microsoft Store MSIX 版由商店托管更新,不注册这两个事件也不做启动检查
            if !updater::is_msix_packaged() {
                let update_ready = handle.clone();
                app.listen_any("desktop-update-ready", move |_| updater::replay(&update_ready));
                let update_run = handle.clone();
                app.listen_any("desktop-update-run", move |_| updater::run(&update_run));
                updater::spawn_startup_check(&handle);
            }
            #[cfg(not(target_os = "macos"))]
            start(&handle, launch_link())?;
            hotkey::spawn(handle, keys.clone());
            Ok(())
        })
        // Previous behavior:
        // 关闭主窗口只是隐藏到托盘,语音不断开;关闭悬浮窗(如 Alt+F4)也只是锁定并收起,不销毁,随时能再打开
        // Main closes to the tray with audio active. Overlay close destroys its window.
        .on_window_event(|window, event| {
            if let WindowEvent::Focused(focused) = event {
                if window.label() == "main" { hotkey::MAIN_FOCUSED.store(*focused, Ordering::Relaxed); }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "picker" {
                    api.prevent_close();
                    cancel_picker(window.app_handle());
                }
                if window.label() == "splash" {
                    api.prevent_close();
                    window.app_handle().exit(0);
                }
                if window.label() == "main" {
                    api.prevent_close();
                    hotkey::MAIN_FOCUSED.store(false, Ordering::Relaxed);
                    let _ = window.hide();
                    if let Some(main) = window.app_handle().get_webview_window("main") {
                        if main.as_ref().hide().is_err() { log_diag(window.app_handle(), "WebView hide failed"); }
                    }
                }
                if window.label() == "overlay" {
                    api.prevent_close();
                    queue_overlay(window.app_handle(), OverlayEvent::Hide);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 RallyVox 桌面客户端失败")
        .run(move |_app, _event| {
            // Tauri releases the old label before delivering this run event.
            if let tauri::RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } = &_event {
                if label == "overlay" { overlay_event(_app, OverlayEvent::Destroyed); }
            }
            #[cfg(target_os = "windows")]
            if let tauri::RunEvent::Exit = _event {
                _app.state::<win_probe::Probes>().shutdown();
            }
            // macOS 冷启动的 Opened 随首轮事件一起到达。收齐再建窗,避免先连接旧服。
            #[cfg(target_os = "macos")]
            match _event {
                tauri::RunEvent::MainEventsCleared => {
                    if let Some(link) = launch.take() {
                        start(_app, link).expect("无法打开启动窗口");
                    }
                }
                tauri::RunEvent::Reopen { .. } => show_main(_app),
                tauri::RunEvent::Opened { urls } => {
                    if let Some(target) = urls.iter().find_map(|url| deep_link(url.as_str())) {
                        if let Some(link) = &mut launch {
                            *link = Some(target);
                        } else {
                            reopen(_app, &target);
                        }
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_layout, deep_link, deep_link_arg, parse_alert, parse_icon, parse_lang, parse_layout, parse_target, read_server,
        server_origin, tray_labels, tray_menu_entries, OverlayLayout,
        direct_target, local_page, recents, remember, remove_recent, switch_message, take_pending, valid_theme, Boot, Pending,
    };
    use std::{fs, io::{Read, Write}, net::TcpListener};
    use tauri::Url;
    #[cfg(target_os = "windows")]
    use super::granted;
    #[cfg(target_os = "windows")]
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
    };

    #[test]
    fn overlay_layout_round_trips_and_falls_back() {
        let layout = OverlayLayout { version: 1, x: -1500.0, y: 40.5, width: 300.0, height: 500.0, visible: true };
        let file = std::env::temp_dir().join(format!("rallyvox-layout-{}.json", std::process::id()));
        for legacy in [r#"{"x":-1500,"y":40.5,"width":300,"height":500,"visible":true}"#,
                       r#"{"version":0,"x":-1500,"y":40.5,"width":300,"height":500,"visible":true}"#] {
            fs::write(&file, legacy).unwrap();
            let migrated = OverlayLayout { visible: false, ..layout };
            assert_eq!(super::read_layout(&file).unwrap(), migrated);
            assert_eq!(parse_layout(&fs::read_to_string(&file).unwrap()), migrated);
        }
        fs::write(&file, serde_json::to_vec(&layout).unwrap()).unwrap();
        assert_eq!(super::read_layout(&file).unwrap(), layout);
        fs::remove_file(file).unwrap();
        let defaults = OverlayLayout::default();
        assert_eq!(defaults, OverlayLayout { version: 1, x: 16.0, y: 16.0, width: 260.0, height: 420.0, visible: false });
        // 缺字段只补那一项;类型不对、不是 JSON、空文件整份回落默认
        assert_eq!(parse_layout(r#"{"version":1,"x":100,"visible":false}"#), OverlayLayout { x: 100.0, visible: false, ..defaults });
        for text in [r#"{"x":"100"}"#, r#"{"visible":1}"#, "null", "不是 JSON", ""] {
            assert_eq!(parse_layout(text), defaults, "{text}");
        }
    }

    #[test]
    fn overlay_layout_is_clamped_to_connected_screens() {
        // 主屏 1920×1040 工作区 + 左侧副屏(负坐标)
        let both = [(0.0, 0.0, 1920.0, 1040.0), (-1280.0, 0.0, 1280.0, 1000.0)];
        let on_second = OverlayLayout { version: 1, x: -1200.0, y: 300.0, width: 300.0, height: 500.0, visible: true };
        assert_eq!(clamp_layout(on_second, &both), on_second, "在副屏上保持原位");
        // 拔掉副屏:回到主屏 (16, 16),大小与显隐保留
        let primary = [(0.0, 0.0, 1920.0, 1040.0)];
        assert_eq!(clamp_layout(on_second, &primary), OverlayLayout { x: 16.0, y: 16.0, ..on_second });
        // 左上角压在工作区右下边界外、最小化时的 -32000、取不到显示器:都回到 (16, 16)
        for (x, y) in [(1920.0, 10.0), (10.0, 1040.0), (-32000.0, -32000.0)] {
            let moved = clamp_layout(OverlayLayout { x, y, ..on_second }, &primary);
            assert_eq!((moved.x, moved.y), (16.0, 16.0), "{x},{y}");
        }
        assert_eq!((clamp_layout(on_second, &[]).x, clamp_layout(on_second, &[]).y), (16.0, 16.0));
        // 尺寸夹到 160–800 × 100–1000
        let tiny = clamp_layout(OverlayLayout { width: 20.0, height: 5.0, ..OverlayLayout::default() }, &primary);
        assert_eq!((tiny.width, tiny.height), (160.0, 100.0));
        let huge = clamp_layout(OverlayLayout { width: 5000.0, height: 4000.0, ..OverlayLayout::default() }, &primary);
        assert_eq!((huge.width, huge.height), (800.0, 1000.0));
        let hidden = clamp_layout(OverlayLayout { visible: false, ..OverlayLayout::default() }, &primary);
        assert_eq!(hidden, OverlayLayout { visible: false, ..OverlayLayout::default() });
    }

    #[test]
    fn accepts_only_square_rgba_icons_of_sane_size() {
        let pixels = |count: usize| vec!["0"; count].join(",");
        let icon = parse_icon(&format!(r#"{{"size":16,"rgba":[{}]}}"#, pixels(16 * 16 * 4))).unwrap();
        assert_eq!((icon.width(), icon.height(), icon.rgba().len()), (16, 16, 1024));
        // 像素数对不上、边长过小或过大、缺字段、不是 JSON:都不认
        for payload in [
            format!(r#"{{"size":16,"rgba":[{}]}}"#, pixels(16 * 16 * 4 - 1)),
            format!(r#"{{"size":8,"rgba":[{}]}}"#, pixels(8 * 8 * 4)),
            r#"{"size":4096,"rgba":[]}"#.to_string(),
            r#"{"size":16}"#.to_string(),
            "null".to_string(),
            "不是 JSON".to_string(),
        ] {
            assert!(parse_icon(&payload).is_none(), "{}", &payload[..payload.len().min(40)]);
        }
    }

    #[test]
    fn parses_only_supported_languages() {
        assert_eq!(parse_lang(r#""en""#), Some("en"));
        assert_eq!(parse_lang(r#""zh-CN""#), Some("zh-CN"));
        for payload in [r#""fr""#, r#""""#, "en", r#"{"lang":"en"}"#, "不是 JSON"] {
            assert_eq!(parse_lang(payload), None, "{payload}");
        }
    }

    #[test]
    fn tray_labels_cover_both_languages() {
        let zh = tray_labels("zh-CN");
        let en = tray_labels("en");
        assert_eq!((zh.product, zh.overlay), ("RallyVox", "RallyVox · 悬浮窗"));
        assert_eq!((en.product, en.overlay), ("RallyVox", "RallyVox · Overlay"));
        // 两种语言的菜单 id 一致,文字各不相同,英文不含中文
        assert_eq!(zh.items.map(|(id, _)| id), en.items.map(|(id, _)| id));
        assert_eq!(en.items.map(|(_, text)| text), ["Show Window", "Show/Hide Overlay", "Overlay: All / Speakers", "Overlay: Move / Lock", "Change Server", "Check for Updates", "Quit"]);
        assert_eq!(zh.items.map(|(_, text)| text), ["显示主窗口", "显示/隐藏悬浮窗", "悬浮窗:切换全部/说话者", "悬浮窗:调整位置/锁定", "更换服务器", "检查更新", "退出"]);
        // 「更新」夹在「更换服务器」与「退出」之间
        assert_eq!(zh.items.map(|(id, _)| id)[4..], ["server", "update", "quit"]);
        assert!(en.items.iter().all(|(_, text)| text.is_ascii()));
        assert_eq!(tray_labels("fr").overlay, "RallyVox · 悬浮窗");
        // MSIX 商店版省略「更新」项(6 项),普通版保留 7 项
        for lang in ["zh-CN", "en"] {
            let full: Vec<_> = tray_menu_entries(lang, true).into_iter().map(|(id, _)| id).collect();
            let store: Vec<_> = tray_menu_entries(lang, false).into_iter().map(|(id, _)| id).collect();
            for entries in [&full, &store] {
                assert!(entries.contains(&"reload"));
                assert_eq!(entries.contains(&"compat_disable_gpu"), cfg!(windows));
            }
            let original = |items: Vec<&'static str>| items.into_iter().filter(|id| !matches!(*id, "reload" | "compat_disable_gpu")).collect::<Vec<_>>();
            assert_eq!(original(full), ["show", "overlay", "overlay-mode", "overlay-move", "server", "update", "quit"]);
            assert_eq!(original(store), ["show", "overlay", "overlay-mode", "overlay-move", "server", "quit"]);
        }
    }

    #[test]
    fn parses_and_clips_alert_payload() {
        let (title, body) = parse_alert(&format!(r#"{{"title":"{}","body":"集合 大厅"}}"#, "警".repeat(300))).unwrap();
        assert_eq!(title.chars().count(), 120);
        assert_eq!(body, "集合 大厅");
        assert_eq!(parse_alert(r#"{"title":"只有标题"}"#).unwrap().1, "");
        assert!(parse_alert(r#"{"body":"缺标题"}"#).is_none());
        assert!(parse_alert("不是 JSON").is_none());
    }

    #[test]
    fn accepts_https_and_exact_http_loopback_hosts() {
        for (address, origin) in [
            ("https://voice.example.com/path?q=1", "https://voice.example.com/"),
            ("http://localhost:7419/path", "http://localhost:7419/"),
            ("http://127.0.0.1/", "http://127.0.0.1/"),
            ("http://[::1]:7419/", "http://[::1]:7419/"),
        ] {
            assert_eq!(server_origin(address).unwrap().as_str(), origin);
        }
        for address in ["http://voice.example.com", "http://localhost.example.com", "http://127.0.0.2", "http://[::2]", "ftp://localhost"] {
            assert!(server_origin(address).is_err(), "{address}");
        }
    }

    #[test]
    fn completes_https_and_keeps_the_full_target() {
        for (input, target, origin) in [
            ("voice.example.com", "https://voice.example.com/", "https://voice.example.com/"),
            ("  voice.example.com/g/alpha#invite=Ab3 ", "https://voice.example.com/g/alpha#invite=Ab3", "https://voice.example.com/"),
            ("https://voice.example.com:8443/?guild=x#temp=T1", "https://voice.example.com:8443/?guild=x#temp=T1", "https://voice.example.com:8443/"),
            ("localhost:7419", "https://localhost:7419/", "https://localhost:7419/"),
            ("http://localhost:7419/#invite=Ab3", "http://localhost:7419/#invite=Ab3", "http://localhost:7419/"),
        ] {
            assert_eq!(parse_target(input).unwrap().as_str(), target, "{input}");
            assert_eq!(server_origin(input).unwrap().as_str(), origin, "{input}");
        }
        for (input, error) in [
            ("", "invalidUrl"),
            ("https://", "invalidUrl"),
            ("voice example.com", "invalidUrl"),
            ("http://voice.example.com/#invite=Ab3", "unsupportedScheme"),
            ("javascript://voice.example.com/%0Aalert(1)", "unsupportedScheme"),
            ("file:///C:/Windows/win.ini", "unsupportedScheme"),
            ("rallyvox://open?url=https%3A%2F%2Fvoice.example.com", "unsupportedScheme"),
        ] {
            assert_eq!(parse_target(input).unwrap_err(), error, "{input}");
        }
    }

    #[test]
    fn deep_links_only_open_https_or_loopback_targets() {
        let target = "https://voice.example.com/g/alpha#invite=Ab3";
        let encoded = "https%3A%2F%2Fvoice.example.com%2Fg%2Falpha%23invite%3DAb3";
        for link in [format!("rallyvox://open?url={encoded}"), format!("rallyvox://open/?url={encoded}&from=web")] {
            assert_eq!(deep_link(&link).unwrap().as_str(), target, "{link}");
        }
        assert_eq!(deep_link("rallyvox://open?url=http%3A%2F%2F127.0.0.1%3A7419%2F").unwrap().as_str(), "http://127.0.0.1:7419/");
        // 恶意或不完整的唤起:别的协议、别的动作、多余路径、缺目标、目标不是 https / 回环 http、目标没写协议、套娃
        for link in [
            "rallyvox://open?url=javascript%3Aalert(1)",
            "rallyvox://open?url=javascript://voice.example.com/%250Aalert(1)",
            "rallyvox://open?url=file%3A%2F%2F%2FC%3A%2FWindows%2Fwin.ini",
            "rallyvox://open?url=data%3Atext%2Fhtml%2C%3Cscript%3Ealert(1)%3C%2Fscript%3E",
            "rallyvox://open?url=http%3A%2F%2Fevil.example.com",
            "rallyvox://open?url=voice.example.com",
            "rallyvox://open?url=rallyvox%3A%2F%2Fopen%3Furl%3Dhttps%253A%252F%252Fvoice.example.com",
            "rallyvox://open",
            "rallyvox://open?target=https%3A%2F%2Fvoice.example.com",
            "rallyvox://connect?url=https%3A%2F%2Fvoice.example.com",
            "rallyvox://open/../connect?url=https%3A%2F%2Fvoice.example.com",
            "rallyvox:open?url=https%3A%2F%2Fvoice.example.com",
            "https://open?url=https%3A%2F%2Fvoice.example.com",
            "不是链接",
        ] {
            assert!(deep_link(link).is_none(), "{link}");
        }
        // 命令行第一个参数是程序路径,不当作唤起链接
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>().into_iter();
        let link = format!("rallyvox://open?url={encoded}");
        assert_eq!(deep_link_arg(args(&["RallyVox.exe", "--flag", link.as_str()])).unwrap().as_str(), target);
        assert!(deep_link_arg(args(&[link.as_str()])).is_none());
        assert!(deep_link_arg(args(&["RallyVox.exe", "rallyvox://open?url=javascript%3Aalert(1)"])).is_none());
    }

    #[test]
    fn falls_back_to_server_txt_next_to_the_program() {
        let root = std::env::temp_dir().join(format!("rallyvox-portable-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (config, portable) = (root.join("config").join("server.txt"), root.join("app").join("server.txt"));
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        fs::create_dir_all(portable.parent().unwrap()).unwrap();
        let read = || read_server(&config, Some(&portable)).map(|url| url.to_string());
        assert_eq!(read(), None, "两处都没有");
        // 预置文件可以是完整链接、可以省略协议,只取来源
        fs::write(&portable, "voice.example.com/g/alpha#invite=Ab3\r\n").unwrap();
        assert_eq!(read().as_deref(), Some("https://voice.example.com/"));
        fs::write(&portable, "http://voice.example.com").unwrap();
        assert_eq!(read(), None, "预置地址不合法就不用");
        fs::write(&portable, "https://preset.example.com").unwrap();
        assert_eq!(read_server(&config, None), None, "取不到程序路径时不回落");
        // 用户自己连过的优先;「更换服务器」清空后不再回落到预置的
        fs::write(&config, "https://mine.example.com/").unwrap();
        assert_eq!(read().as_deref(), Some("https://mine.example.com/"));
        fs::write(&config, "").unwrap();
        assert_eq!(read(), None);
        fs::remove_file(&config).unwrap();
        assert_eq!(read().as_deref(), Some("https://preset.example.com/"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn grants_only_server_microphone_and_local_clipboard() {
        let server = Url::parse("https://voice.example.com/").unwrap();
        let mic = COREWEBVIEW2_PERMISSION_KIND_MICROPHONE;
        assert!(granted(mic, "https://voice.example.com/g/alpha", Some(&server)));
        for (uri, server) in [
            ("https://evil.example.com/", Some(&server)),
            ("https://voice.example.com:8443/", Some(&server)),
            ("http://voice.example.com/", Some(&server)),
            ("https://voice.example.com.evil.example/", Some(&server)),
            ("https://voice.example.com/", None),
            ("不是地址", Some(&server)),
        ] {
            assert!(!granted(mic, uri, server), "{uri}");
        }
        assert!(!granted(COREWEBVIEW2_PERMISSION_KIND_CAMERA, "https://voice.example.com/", Some(&server)));
        let clipboard = COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ;
        assert!(granted(clipboard, "http://tauri.localhost/index.html", None));
        assert!(!granted(clipboard, "https://voice.example.com/", Some(&server)));
        assert!(!granted(mic, "http://tauri.localhost/index.html", None));
    }

    #[test]
    fn local_windows_only_load_the_embedded_page() {
        for url in ["tauri://localhost", "tauri://localhost/index.html", "http://tauri.localhost/", "http://tauri.localhost/index.html"] {
            assert!(local_page(&Url::parse(url).unwrap()), "{url}");
        }
        for url in ["https://voice.example.org/", "http://localhost/", "http://tauri.localhost:3000/", "tauri://other/index.html", "http://tauri.localhost/other"] {
            assert!(!local_page(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn rejects_bare_codes_before_dns_and_accepts_loopback() {
        for code in ["AB12", "12345678", "alpha#temp=ok", "xyz/path.html", "localhostX:8080"] {
            assert_eq!(parse_target(code).unwrap_err(), "bareCode");
        }
        for address in ["localhost", "localhost:7419", "::1", "[::1]:7419", "https://intranet", "example.org"] {
            assert!(parse_target(address).is_ok(), "{address}");
        }
        assert!(parse_target("https://user:secret@example.org").is_err());
    }

    #[test]
    fn only_known_themes_and_current_timers_are_accepted() {
        assert_eq!(valid_theme("light"), Some("light"));
        assert_eq!(valid_theme("dark"), Some("dark"));
        for invalid in ["", "auto", "Dark", "light\nbad"] {
            assert_eq!(valid_theme(invalid), None);
        }
        let mut boot = Boot::default();
        assert!(boot.advance(0, 3) && boot.slow && !boot.recovery);
        assert!(boot.advance(0, 4) && boot.legacy);
        boot = Boot { attempt: 1, ..Boot::default() };
        assert!(!boot.advance(0, 10) && !boot.recovery && !boot.slow && !boot.legacy);
        assert!(boot.advance(1, 10) && boot.recovery);
        boot.shown = true;
        assert!(!boot.advance(1, 4));
    }

    #[test]
    fn temporary_links_never_replace_default_or_recents() {
        let dir = std::env::temp_dir().join(format!("rallyvox-guest-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let from = parse_target("old.example.org").unwrap();
        remember(&dir, &Pending::new(from.clone(), None), true).unwrap();
        let history = fs::read(dir.join("servers.json")).unwrap();
        for suffix in ["#temp=a%2Bb", "?temp=a%2Bb", "?guild=x&temp=a%2Bb#foo=1", "#x=1&temp=&temp=a%2Bb"] {
            let guest = Pending::new(parse_target(&format!("guest.example.org/{suffix}")).unwrap(), None);
            assert!(guest.ephemeral);
            assert!(guest.url.fragment().unwrap().starts_with("temp=a%2Bb"));
            assert!(!guest.url.query_pairs().any(|(key, _)| key == "temp"));
            for en in [true, false] {
                let text = switch_message(en, &from, &guest);
                assert!(text.contains("old.example.org") && text.contains("guest.example.org") && !text.contains("a%2Bb"));
                assert!(text.contains(if en { "default server" } else { "默认服务器" }));
            }
            remember(&dir, &guest, true).unwrap();
            assert_eq!(fs::read_to_string(dir.join("server.txt")).unwrap(), "https://old.example.org");
            assert_eq!(fs::read(dir.join("servers.json")).unwrap(), history);
        }
        for suffix in ["#temp=", "?temp=", "#attempt=token", "?invite=temp"] {
            assert!(!Pending::new(parse_target(&format!("voice.example.org/{suffix}")).unwrap(), None).ephemeral);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn history_is_origin_only_bounded_and_independent_from_default() {
        let dir = std::env::temp_dir().join(format!("rallyvox-history-{}", std::process::id()));
        for i in 0..10 {
            let url = parse_target(&format!("voice{i}.example.org/g/private?room=7#invite=secret")).unwrap();
            remember(&dir, &Pending::new(url, Some(format!("社区{i}"))), true).unwrap();
        }
        let again = Pending::new(parse_target("voice4.example.org").unwrap(), None);
        remember(&dir, &again, true).unwrap();
        let entries = recents(&dir).unwrap();
        assert_eq!(entries.len(), 8);
        assert_eq!(entries[0].name.as_deref(), Some("社区4"));
        assert_eq!(entries[1].name.as_deref(), Some("社区9"));
        assert_eq!(entries[7].name.as_deref(), Some("社区2"));
        assert_eq!(entries.iter().filter(|entry| entry.origin.ends_with("4.example.org")).count(), 1);
        let text = fs::read_to_string(dir.join("servers.json")).unwrap();
        assert!(text.contains("lastUsed") && !text.contains("private") && !text.contains("room") && !text.contains("secret"));
        remove_recent(&dir, "https://voice4.example.org").unwrap();
        assert_eq!(recents(&dir).unwrap().len(), 7);
        assert_eq!(fs::read_to_string(dir.join("server.txt")).unwrap(), "https://voice4.example.org");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_distinguishes_external_links_from_confirmed_targets() {
        let saved = parse_target("voice.example.org").unwrap();
        let same = parse_target("voice.example.org/g/team#invite=ABC").unwrap();
        let other = parse_target("voice.example.org:8443/g/team#temp=ABC").unwrap();
        assert!(direct_target(None, None, None).is_none());
        assert!(direct_target(None, Some(&same), None).is_none());
        assert_eq!(direct_target(None, None, Some(&saved)).unwrap().url, saved);
        assert_eq!(direct_target(None, Some(&same), Some(&saved)).unwrap().url, same);
        assert!(direct_target(None, Some(&other), Some(&saved)).is_none());
        let confirmed = Pending::new(other.clone(), None);
        let next = direct_target(Some(confirmed), None, Some(&saved)).unwrap();
        assert!(next.ephemeral);
        assert_eq!(next.url, other);
    }

    #[test]
    fn main_events_handoff_once() {
        // 用 Node 执行实际注入脚本,模拟 DOM 生命周期和 Tauri 命令通道。
        let script = r#"
const assert = require('node:assert/strict');
async function page(modern) {
  const root = { dataset: { boot: 'loading' } };
  const events = {}, calls = [];
  let mutation;
  const listen = (name, fn) => events[name] = fn;
  const window = { addEventListener: listen, __TAURI__: { event: {}, core: {
    invoke(command, args) {
      assert.equal(command, 'main_event');
      if (args.name === 'document') return Promise.resolve(7);
      calls.push(args);
    }
  }}};
  const document = { documentElement: root, addEventListener: listen,
    querySelector: selector => selector === '#boot-screen' ? modern : selector === '#auth, #setup, .app' };
  class MutationObserver {
    constructor(fn) { mutation = fn; }
    observe(node, options) {
      assert.equal(node, root);
      assert.deepEqual(options, { attributes: true, attributeFilter: ['data-boot'] });
    }
    disconnect() { mutation = undefined; }
  }
  MAIN_EVENTS
  events.DOMContentLoaded();
  await Promise.resolve();
  assert.equal(calls.length, 0);
  delete root.dataset.boot;
  if (modern) await window.__TAURI__.event.emit('desktop-app-ready', { kind: 'auth' });
  else mutation();
  events.load();
  await Promise.resolve();
  assert.equal(mutation, undefined);
  assert.deepEqual(calls, [{ name: 'desktop-app-ready', attempt: 7, payload: { kind: modern ? 'auth' : 'ready' } }]);
}
page(false).then(() => page(true));
"#;
        let output = std::process::Command::new("node").arg("-e")
            .arg(script.replace("MAIN_EVENTS", super::MAIN_EVENTS)).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn pending_is_consumed_once_and_does_not_commit_before_ready() {
        let dir = std::env::temp_dir().join(format!("rallyvox-pending-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("pending.json");
        let server = dir.join("server.txt");
        fs::write(&server, "old.example.org").unwrap();
        let mut next = Pending::new(parse_target("new.example.org/#invite=abc").unwrap(), None);
        next.confirmed = false;
        fs::write(&file, serde_json::to_vec(&next).unwrap()).unwrap();
        assert!(take_pending(&dir).unwrap().is_none() && !file.exists());
        assert_eq!(fs::read_to_string(&server).unwrap(), "old.example.org");
        next.confirmed = true;
        fs::write(&file, serde_json::to_vec(&next).unwrap()).unwrap();
        let opened = take_pending(&dir).unwrap().unwrap();
        assert_eq!(opened.url, next.url);
        assert!(take_pending(&dir).unwrap().is_none() && !file.exists());
        assert_eq!(fs::read_to_string(&server).unwrap(), "old.example.org");
        remember(&dir, &opened, true).unwrap();
        assert_eq!(fs::read_to_string(server).unwrap(), "https://new.example.org");
        assert_eq!(recents(&dir).unwrap()[0].origin, "https://new.example.org");
        fs::remove_dir_all(dir).unwrap();
    }

    /// 本机起一个只答一次的 HTTP 服务,回给定的正文
    fn serve_once(body: &str, kind: &'static str) -> Url {
        serve_status("200 OK".into(), body, kind)
    }

    fn serve_status(status: String, body: &str, kind: &'static str) -> Url {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port())).unwrap();
        let body = body.to_string();
        std::thread::spawn(move || {
            // Chromium 可先建立空 TCP 预连接。只回答真正的 GET。
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                stream.set_read_timeout(Some(std::time::Duration::from_millis(500))).unwrap();
                let mut buf = [0; 4096];
                let n = match stream.read(&mut buf) {
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::ConnectionReset) => continue,
                    Ok(0) => continue,
                    result => result.unwrap(),
                };
                let headers = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                assert!(headers.starts_with("get /api/state http/"));
                assert!(!headers.contains("\r\ncookie:") && !headers.contains("\r\nreferer:"));
                let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                break;
            }
        });
        url
    }

    #[cfg(target_os = "windows")]
    fn check_self_signed(run: impl Fn(&Url) -> Result<Option<String>, String>) {
        // 仅在内存中生成含回环 IP 的自签证书,不写系统信任库。
        let pfx = std::process::Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", r#"
$ErrorActionPreference = 'Stop'
$rsa = [System.Security.Cryptography.RSA]::Create(2048)
$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost', $rsa,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddIpAddress([ipaddress]::Loopback)
$req.CertificateExtensions.Add($san.Build())
$now = [DateTimeOffset]::UtcNow
$cert = $req.CreateSelfSigned($now.AddMinutes(-1), $now.AddHours(1))
$pfx = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, 'probe')
[Console]::OpenStandardOutput().Write($pfx, 0, $pfx.Length)
"#]).output().unwrap();
        assert!(pfx.status.success(), "{}", String::from_utf8_lossy(&pfx.stderr));
        let identity = native_tls::Identity::from_pkcs12(&pfx.stdout, "probe").unwrap();
        let tls = native_tls::TlsAcceptor::new(identity).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("https://{}/", listener.local_addr().unwrap())).unwrap();
        listener.set_nonblocking(true).unwrap();
        let (stop, done) = std::sync::mpsc::channel::<()>();
        let server = std::thread::spawn(move || {
            while done.try_recv() == Err(std::sync::mpsc::TryRecvError::Empty) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
                        assert!(tls.accept(stream).is_err());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(std::time::Duration::from_millis(10)),
                    Err(error) => panic!("{error}"),
                }
            }
        });
        let result = run(&url);
        drop(stop);
        server.join().unwrap();
        assert_eq!(result.unwrap_err(), "tls");
    }

    #[cfg(target_os = "windows")]
    fn assert_probe_clean() {
        let prefix = format!("rallyvox-probe-{}-", std::process::id());
        assert!(!fs::read_dir(std::env::temp_dir()).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().starts_with(&prefix)));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn sweep_only_old_probe_directories() {
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("rallyvox-sweep-{pid}"));
        fs::create_dir(&root).unwrap();
        let old = root.join(format!("rallyvox-probe-{}-2", pid + 1));
        let current = root.join(format!("rallyvox-probe-{pid}-1"));
        let unrelated = root.join("rallyvox-probe-1-backup");
        for dir in [&old, &current, &unrelated] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("data"), "test").unwrap();
        }
        super::win_probe::sweep(&root).unwrap();
        assert!(!old.exists());
        assert!(current.join("data").exists() && unrelated.join("data").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn probes_for_a_rallyvox_state() {
        #[cfg(target_os = "windows")]
        let run = |url: &Url| {
            let probes = super::win_probe::Probes::default();
            let result = tauri::async_runtime::block_on(probes.run(url));
            probes.wait_cleanup();
            assert_probe_clean();
            result
        };
        #[cfg(not(target_os = "windows"))]
        let run = |url: &Url| tauri::async_runtime::block_on(super::http_probe(url));
        assert_eq!(run(&serve_once(r#"{"label":"x","member":null,"account":null}"#, "application/json")), Ok(None));
        assert_eq!(run(&serve_once("<!doctype html><title>nginx</title>", "text/html")).unwrap_err(), "notRallyvox");
        assert_eq!(run(&serve_once(r#"{"status":"ok"}"#, "application/json")).unwrap_err(), "notRallyvox");
        let state = r#"{"member":null,"guild":{"name":"社区"}}"#;
        assert_eq!(run(&serve_status("201 Created".into(), state, "application/json")), Ok(Some("社区".into())));
        let long = r#"{"member":null,"siteName":"123456789012345678901234567890123456789012345678901","guild":{"name":"ignored"}}"#;
        assert_eq!(run(&serve_once(long, "application/json")).unwrap().unwrap().len(), 48);
        assert_eq!(run(&serve_status("403 Forbidden".into(), state, "application/json")).unwrap_err(), "notRallyvox");
        let other = TcpListener::bind("127.0.0.1:0").unwrap();
        let status = format!("302 Found\r\nLocation: http://{}/api/state", other.local_addr().unwrap());
        assert_eq!(run(&serve_status(status, state, "application/json")).unwrap_err(), "notRallyvox");
        other.set_nonblocking(true).unwrap();
        assert_eq!(other.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
        #[cfg(target_os = "windows")]
        {
            let deep_link = serve_once(r#"{"member":null,"siteName":"  星海  "}"#, "application/json").join("g/test?temp=private#invite").unwrap();
            assert_eq!(run(&deep_link), Ok(Some("星海".into())));
            assert_eq!(run(&serve_status("404 Not Found".into(), state, "application/json")).unwrap_err(), "notRallyvox");
            let same = "302 Found\r\nLocation: /other".into();
            assert_eq!(run(&serve_status(same, state, "application/json")).unwrap_err(), "notRallyvox");
            let oversized = format!("{state}{}", " ".repeat(262145 - state.len()));
            assert_eq!(run(&serve_once(&oversized[..262144], "application/json")), Ok(Some("社区".into())));
            assert_eq!(run(&serve_once(&oversized, "application/json")).unwrap_err(), "notRallyvox");
            let html = format!(r#"<script>fetch('http://{0}/js')</script><img src="http://{0}/img">"#, other.local_addr().unwrap());
            assert_eq!(run(&serve_once(&html, "text/html")).unwrap_err(), "notRallyvox");
            assert_eq!(other.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
            check_self_signed(run);
        }
        let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(run(&Url::parse(&format!("http://127.0.0.1:{closed}/")).unwrap()).unwrap_err(), "unreachable");
    }
}
