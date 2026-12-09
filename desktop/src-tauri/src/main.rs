// 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod hotkey;
mod updater;

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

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
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
}

impl Default for OverlayLayout {
    fn default() -> Self {
        Self { x: 16.0, y: 16.0, width: 260.0, height: 420.0, visible: true }
    }
}

fn overlay_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("overlay.json"))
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
    OverlayLayout { x, y, width: size(layout.width, 160.0, 800.0, defaults.width), height: size(layout.height, 100.0, 1000.0, defaults.height), visible: layout.visible }
}

/// 读保存的悬浮窗布局,并按当前接着的显示器校验
fn saved_layout(app: &AppHandle) -> OverlayLayout {
    let layout = overlay_file(app).ok().and_then(|file| fs::read_to_string(file).ok()).map(|text| parse_layout(&text)).unwrap_or_default();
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
                layout = OverlayLayout { x: position.x, y: position.y, width: size.width, height: size.height, visible };
            }
        }
    }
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
    Ok(url)
}

/// 连接页输入的地址:省略协议时补 https://;保留完整路径、查询与 #片段(社区短链、邀请码),供连接后首次打开
fn parse_target(address: &str) -> Result<Url, String> {
    let text = address.trim();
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
/// 用户配置目录里的文件存在但为空(「更换服务器」清空的)时不再回落,否则永远换不掉预置的服务器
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

/// 一次性的「启动时打开的完整地址」:连接成功后写入(保留路径与邀请码),运行中收到的唤起链接也经它交给重启后的新进程;读出即删
fn open_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("open.txt"))
}

fn take_open(app: &AppHandle) -> Option<Url> {
    let file = open_file(app).ok()?;
    let text = fs::read_to_string(&file).ok()?;
    let _ = fs::remove_file(&file);
    parse_target(text.trim()).ok()
}

fn write_config(file: tauri::Result<PathBuf>, text: &str) -> Result<(), String> {
    let file = file.map_err(|e| e.to_string())?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(&file, text).map_err(|e| e.to_string())
}

/// 连前预检:GET <服务器>/api/state(6 秒超时),回的是 RallyVox 的状态(JSON 对象且带 member 字段)才算通过。
/// 走系统证书库与系统代理;失败分三类:证书有问题 tls、连不上 unreachable、不是 RallyVox 服务 notRallyvox
async fn probe(server: &Url) -> Result<(), String> {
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
    let client = reqwest::Client::builder().timeout(Duration::from_secs(6)).build().map_err(failed)?;
    let response = client.get(server.join("/api/state").expect("固定路径")).send().await.map_err(failed)?;
    let body = response.bytes().await.map_err(failed)?;
    match serde_json::from_slice::<serde_json::Value>(&body) {
        Ok(state) if state.get("member").is_some() => Ok(()),
        _ => Err("notRallyvox".into()),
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
    window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        if let Some(server) = &server {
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

/// 主窗口:有服务器地址就直接加载网页(有待打开的完整地址时打开它),否则显示本地「连接服务器」页。
/// 带着待打开的地址时自动填好:还没配置过服务器就直接连接;要换掉已保存的服务器(replacing)时只填好并说明,等用户点「连接」(防钓鱼)
fn build_main(app: &AppHandle, server: Option<&Url>, open: Option<&Url>, replacing: Option<&Url>, lang: &str) -> tauri::Result<()> {
    let url = match server {
        Some(server) => WebviewUrl::External(open.unwrap_or(server).clone()),
        None => WebviewUrl::App("index.html".into()),
    };
    let mut window = WebviewWindowBuilder::new(app, "main", url);
    if server.is_none() {
        // 连接页在离线时也能读取词典；导航到服务器后无需注入。
        let dictionary = include_str!("../../../public/i18n/desktop.json");
        let open = serde_json::to_string(&open.map(Url::as_str)).expect("字符串");
        let replacing = serde_json::to_string(&replacing.map(Url::as_str)).expect("字符串");
        let dev_origin = app.config().build.dev_url.as_ref().filter(|_| tauri::is_dev())
            .map(|url| url.origin().ascii_serialization()).unwrap_or_default();
        window = window.initialization_script(format!(
            "if (location.protocol === 'tauri:' || location.hostname === 'tauri.localhost' || location.origin === {dev_origin:?}) {{ window.desktopTranslations = {dictionary}; window.desktopOpen = {open}; window.desktopReplacing = {replacing}; }}"
        ));
    }
    let window = window
        .title(tray_labels(lang).product)
        .inner_size(1200.0, 780.0)
        .min_inner_size(720.0, 480.0)
        // Windows 用网页自绘的标题栏与右上角三键;macOS 保留系统交通灯(全屏、分屏与系统习惯一致),网页隐藏三键
        .decorations(cfg!(target_os = "macos"))
        .shadow(true)
        // Tauri 2 默认开启原生文件拖放拦截器,Windows WebView2 下会覆盖 OLE IDropTarget,吞掉网页内全部 HTML5 dragover / drop 事件;
        // 本客户端不使用 tauri://drag-drop,关闭后恢复网页内拖人、拖频道排序与聊天区拖图,且不影响顶栏 data-tauri-drag-region 与悬浮窗 startDragging()
        .disable_drag_drop_handler()
        .build()?;
    allow_permissions(&window, server)
}

/// 透明、置顶、鼠标穿透的游戏内悬浮窗,复用服务器上的 /overlay 页面;位置、大小与显隐按 overlay.json 恢复
/// (show 为 true 时不管上次是否隐藏都显示:悬浮窗意外不存在、用户要打开时重建)
fn build_overlay(app: &AppHandle, server: &Url, lang: &str, show: bool) -> tauri::Result<()> {
    let layout = saved_layout(app);
    let url = server.join("/overlay?desktop=1").expect("固定路径");
    let window = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::External(url))
        .title(tray_labels(lang).overlay)
        .inner_size(layout.width, layout.height)
        .position(layout.x, layout.y)
        .visible(show || layout.visible)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .build()?;
    window.set_ignore_cursor_events(true)?;
    OVERLAY_UNLOCKED.store(false, Ordering::Relaxed);
    Ok(())
}

/// 悬浮窗显隐与解锁状态:告诉主窗口(顶栏按钮按下态、设置里的按钮文案)与悬浮窗(虚线框与拖动抓手)
fn emit_overlay_state(app: &AppHandle) {
    let visible = app.get_webview_window("overlay").is_some_and(|window| window.is_visible().unwrap_or(false));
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

/// 收起悬浮窗(关闭按钮、托盘、顶栏按钮):先锁定恢复穿透,再隐藏并记下位置与「隐藏」;窗口保留,随时再打开
fn hide_overlay(app: &AppHandle, window: &tauri::WebviewWindow) {
    set_unlocked(window, false);
    let _ = window.hide();
    save_layout(app, false);
}

/// 显示 / 隐藏悬浮窗;窗口意外不存在时按保存的服务器重建(Windows 上在事件回调里同步建窗会死锁,放到独立线程)
fn toggle_overlay(app: &AppHandle) {
    match app.get_webview_window("overlay") {
        Some(window) if window.is_visible().unwrap_or(false) => hide_overlay(app, &window),
        Some(window) => {
            let _ = window.show();
            save_layout(app, true);
        }
        None => {
            let Some(server) = app.try_state::<OverlayServer>().map(|server| server.0.clone()) else { return };
            let app = app.clone();
            std::thread::spawn(move || match build_overlay(&app, &server, saved_lang(&app), true) {
                Ok(()) => {
                    save_layout(&app, true);
                    emit_overlay_state(&app);
                }
                Err(error) => eprintln!("无法重建悬浮窗:{error}"),
            });
            return;
        }
    }
    emit_overlay_state(app);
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
            .permission("allow-open-mic-settings"),
    )
}

/// 预检通过才保存(只存来源),并记下完整地址供重启后首次打开;
/// 新进程只给刚保存的来源授权，原进程的窗口、按键绑定和动态权限一起退出。
#[tauri::command]
async fn connect(app: AppHandle, url: String) -> Result<(), String> {
    let target = parse_target(&url)?;
    let server = server_origin(target.as_str())?;
    probe(&server).await?;
    write_config(config_file(&app), server.as_str())?;
    write_config(open_file(&app), target.as_str())?;
    app.request_restart();
    Ok(())
}

/// 运行中收到唤起链接:记下后重启,由新进程按启动流程打开(同一服务器直接打开,换服务器先回连接页预检)
fn reopen(app: &AppHandle, target: &Url) {
    match write_config(open_file(app), target.as_str()) {
        Ok(()) => app.request_restart(),
        Err(error) => eprintln!("无法保存唤起链接:{error}"),
    }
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

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    let overlay = app.get_webview_window("overlay");
    match id {
        "show" => show_main(app),
        "overlay" => toggle_overlay(app),
        // 交给网页切换并保存「全部成员 / 只显示说话者」
        "overlay-mode" => {
            let _ = app.emit_to("main", "desktop-overlay-mode", ());
        }
        // 解锁后由网页显示虚线框与拖动抓手,可拖动和调整大小(不出系统标题栏);再点一次锁定并恢复穿透
        "overlay-move" => {
            if let Some(window) = overlay {
                let _ = window.show();
                let unlocked = !OVERLAY_UNLOCKED.load(Ordering::Relaxed);
                set_unlocked(&window, unlocked);
                // 锁定时记下拖好的位置与大小(不在拖动中逐像素写盘)
                if !unlocked {
                    save_layout(app, true);
                }
                emit_overlay_state(app);
            }
        }
        "server" => {
            if let Some(window) = &overlay {
                save_layout(app, window.is_visible().unwrap_or(true));
            }
            // 清空旧地址后重启到本地连接页，同时销毁两个窗口及其来源授权。
            // 留下空文件而不是删除:程序目录里预置的 server.txt 只在没有这个文件时才采用
            match write_config(config_file(app), "") {
                Ok(()) => app.request_restart(),
                Err(error) => eprintln!("无法清除已保存的服务器地址：{error}"),
            }
        }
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
    tray_labels(lang).items.into_iter().filter(|(id, _)| include_update || *id != "update").collect()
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

fn main() {
    let keys = hotkey::default_keys();
    let listener_keys = keys.clone();
    tauri::Builder::default()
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
        .invoke_handler(tauri::generate_handler![connect, open_mic_settings])
        .setup(move |app| {
            let handle = app.handle().clone();
            let saved = saved_server(&handle);
            let lang = saved_lang(&handle);
            // 待打开的完整地址(唤起链接,或上次连接成功后留下的):与已保存的服务器同源就直接打开;
            // 不同源(换服务器)回连接页,填好地址等用户确认;还没保存过服务器时连接页直接预检
            let open = launch_link().or_else(|| take_open(&handle));
            let (server, replacing) = match &open {
                Some(target) if saved.as_ref().is_some_and(|server| server.origin() != target.origin()) => (None, saved),
                _ => (saved, None),
            };
            if let Some(server) = &server {
                allow_server(&handle, server)?;
                handle.manage(OverlayServer(server.clone()));
                build_overlay(&handle, server, lang, false)?;
            }
            build_main(&handle, server.as_ref(), open.as_ref(), replacing.as_ref(), lang)?;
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
            let last_rebind = Mutex::new(None);
            app.listen_any("desktop-keys", move |event| {
                let Some(next) = hotkey::parse_keys(event.payload()) else { return };
                let focused = keys_handle.get_webview_window("main").and_then(|window| window.is_focused().ok()).unwrap_or(false);
                let mut last = last_rebind.lock().unwrap();
                let mut keys = listener_keys.lock().unwrap();
                if last.is_some() && *keys == next {
                    return;
                }
                let now = Instant::now();
                if hotkey::allow_rebind(*last, focused, now) {
                    *last = Some(now);
                    *keys = next;
                }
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
            app.listen_any("desktop-overlay-toggle", move |_| toggle_overlay(&toggle_handle));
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
            hotkey::spawn(handle, keys.clone());
            Ok(())
        })
        // 关闭主窗口只是隐藏到托盘,语音不断开;关闭悬浮窗(如 Alt+F4)也只是锁定并收起,不销毁,随时能再打开
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
                if window.label() == "overlay" {
                    api.prevent_close();
                    let app = window.app_handle();
                    if let Some(overlay) = app.get_webview_window("overlay") {
                        hide_overlay(app, &overlay);
                    }
                    emit_overlay_state(app);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 RallyVox 桌面客户端失败")
        .run(|_app, _event| {
            // macOS:点 Dock 图标唤回藏到后台的主窗口;rallyvox:// 唤起走系统 Opened 事件(冷启动时在窗口建好之后才到),
            // 同样只认 deep_link 校验通过的链接,经 open.txt 重启,换服务器时回连接页等用户确认
            #[cfg(target_os = "macos")]
            match _event {
                tauri::RunEvent::Reopen { .. } => show_main(_app),
                tauri::RunEvent::Opened { urls } => {
                    if let Some(target) = urls.iter().find_map(|url| deep_link(url.as_str())) {
                        reopen(_app, &target);
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_layout, deep_link, deep_link_arg, parse_alert, parse_icon, parse_lang, parse_layout, parse_target, probe, read_server,
        server_origin, tray_labels, tray_menu_entries, OverlayLayout,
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
        let layout = OverlayLayout { x: -1500.0, y: 40.5, width: 300.0, height: 500.0, visible: false };
        assert_eq!(parse_layout(&serde_json::to_string(&layout).unwrap()), layout);
        let defaults = OverlayLayout::default();
        assert_eq!(defaults, OverlayLayout { x: 16.0, y: 16.0, width: 260.0, height: 420.0, visible: true });
        // 缺字段只补那一项;类型不对、不是 JSON、空文件整份回落默认
        assert_eq!(parse_layout(r#"{"x":100,"visible":false}"#), OverlayLayout { x: 100.0, visible: false, ..defaults });
        for text in [r#"{"x":"100"}"#, r#"{"visible":1}"#, "null", "不是 JSON", ""] {
            assert_eq!(parse_layout(text), defaults, "{text}");
        }
    }

    #[test]
    fn overlay_layout_is_clamped_to_connected_screens() {
        // 主屏 1920×1040 工作区 + 左侧副屏(负坐标)
        let both = [(0.0, 0.0, 1920.0, 1040.0), (-1280.0, 0.0, 1280.0, 1000.0)];
        let on_second = OverlayLayout { x: -1200.0, y: 300.0, width: 300.0, height: 500.0, visible: true };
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
            assert_eq!(full, ["show", "overlay", "overlay-mode", "overlay-move", "server", "update", "quit"]);
            assert_eq!(store, ["show", "overlay", "overlay-mode", "overlay-move", "server", "quit"]);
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

    /// 本机起一个只答一次的 HTTP 服务,回给定的正文
    fn serve_once(body: &'static str, kind: &'static str) -> Url {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port())).unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        });
        url
    }

    #[test]
    fn probes_for_a_rallyvox_state() {
        let run = |url: &Url| tauri::async_runtime::block_on(probe(url));
        assert_eq!(run(&serve_once(r#"{"label":"x","member":null,"account":null}"#, "application/json")), Ok(()));
        assert_eq!(run(&serve_once("<!doctype html><title>nginx</title>", "text/html")).unwrap_err(), "notRallyvox");
        assert_eq!(run(&serve_once(r#"{"status":"ok"}"#, "application/json")).unwrap_err(), "notRallyvox");
        let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(run(&Url::parse(&format!("http://127.0.0.1:{closed}/")).unwrap()).unwrap_err(), "unreachable");
    }
}
