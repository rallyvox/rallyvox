// 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod hotkey;

use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use tauri_plugin_notification::NotificationExt;

use tauri::{
    ipc::CapabilityBuilder,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Listener, Manager, Url, UserAttentionType, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

/// 悬浮窗是否处于「调整位置」状态(可拖动、不穿透)
static OVERLAY_UNLOCKED: AtomicBool = AtomicBool::new(false);

/// 保存服务器地址的配置文件:%APPDATA%\app.rallyvox.desktop\server.txt
fn config_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    app.path().app_config_dir().map(|dir| dir.join("server.txt"))
}

/// 标识符由 com.echoguild.desktop 改为 app.rallyvox.desktop:新配置目录还不存在、旧目录有 server.txt 时,
/// 把 server.txt 与 lang.txt 复制过来。只复制不删旧目录,失败就按新用户首次启动处理。
/// 只在新目录不存在时迁移,免得「更换服务器」删掉 server.txt 后重启又被旧地址填回
fn migrate_old_config(dir: &Path) {
    let Some(old) = dir.parent().map(|parent| parent.join("com.echoguild.desktop")) else { return };
    if dir.exists() || !old.join("server.txt").is_file() {
        return;
    }
    for name in ["server.txt", "lang.txt"] {
        if old.join(name).is_file() {
            if let Err(error) = fs::create_dir_all(dir).and_then(|_| fs::copy(old.join(name), dir.join(name))) {
                eprintln!("无法迁移旧版配置 {name}:{error}");
            }
        }
    }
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

/// 产品名(主窗口标题、托盘提示)、悬浮窗标题、托盘菜单 6 项
struct TrayLabels {
    product: &'static str,
    overlay: &'static str,
    items: [(&'static str, &'static str); 6],
}

fn tray_labels(lang: &str) -> TrayLabels {
    if lang == "en" {
        TrayLabels {
            product: "RallyVox",
            overlay: "RallyVox · Overlay",
            items: [("show", "Show Window"), ("overlay", "Show/Hide Overlay"), ("overlay-mode", "Overlay: All / Speakers"), ("overlay-move", "Overlay: Move / Lock"), ("server", "Change Server"), ("quit", "Quit")],
        }
    } else {
        TrayLabels {
            product: "RallyVox",
            overlay: "RallyVox · 悬浮窗",
            items: [("show", "显示主窗口"), ("overlay", "显示/隐藏悬浮窗"), ("overlay-mode", "悬浮窗:切换全部/说话者"), ("overlay-move", "悬浮窗:调整位置/锁定"), ("server", "更换服务器"), ("quit", "退出")],
        }
    }
}

fn server_origin(address: &str) -> Result<Url, String> {
    let server = Url::parse(address).map_err(|_| "地址格式不对,例如 https://voice.example.com".to_string())?;
    let loopback = matches!(server.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if server.scheme() != "https" && !(server.scheme() == "http" && loopback) {
        return Err("请使用 HTTPS 地址。只有本机回环地址可以使用 HTTP。".into());
    }
    Url::parse(&server.origin().ascii_serialization()).map_err(|e| e.to_string())
}

fn saved_server(app: &AppHandle) -> Option<Url> {
    let text = fs::read_to_string(config_file(app).ok()?).ok()?;
    server_origin(text.trim()).ok()
}

/// 主窗口:有服务器地址就直接加载网页,否则显示本地「连接服务器」页
fn build_main(app: &AppHandle, server: Option<&Url>, lang: &str) -> tauri::Result<()> {
    let url = match server {
        Some(server) => WebviewUrl::External(server.clone()),
        None => WebviewUrl::App("index.html".into()),
    };
    let mut window = WebviewWindowBuilder::new(app, "main", url);
    if server.is_none() {
        // 连接页在离线时也能读取词典；导航到服务器后无需注入。
        let dictionary = include_str!("../../../public/i18n/desktop.json");
        let dev_origin = app.config().build.dev_url.as_ref().filter(|_| tauri::is_dev())
            .map(|url| url.origin().ascii_serialization()).unwrap_or_default();
        window = window.initialization_script(format!(
            "if (location.protocol === 'tauri:' || location.hostname === 'tauri.localhost' || location.origin === {dev_origin:?}) window.desktopTranslations = {dictionary};"
        ));
    }
    window
        .title(tray_labels(lang).product)
        .inner_size(1200.0, 780.0)
        .min_inner_size(720.0, 480.0)
        .decorations(false)
        .shadow(true)
        .build()?;
    Ok(())
}

/// 透明、置顶、鼠标穿透的游戏内悬浮窗,复用服务器上的 /overlay 页面
fn build_overlay(app: &AppHandle, server: &Url, lang: &str) -> tauri::Result<()> {
    let url = server.join("/overlay?desktop=1").expect("固定路径");
    let window = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::External(url))
        .title(tray_labels(lang).overlay)
        .inner_size(260.0, 420.0)
        .position(16.0, 16.0)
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

/// 两个窗口共用服务器事件权限，只有主窗口可以控制窗口。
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
        CapabilityBuilder::new(format!("server-main-{id}"))
            .remote(format!("{origin}/*"))
            .windows(["main"])
            .permission("core:window:allow-start-dragging")
            .permission("core:window:allow-internal-toggle-maximize")
            .permission("core:window:allow-minimize")
            .permission("core:window:allow-toggle-maximize")
            .permission("core:window:allow-close")
            .permission("core:window:allow-is-maximized"),
    )
}

/// 新进程只给刚保存的来源授权，原进程的窗口、按键绑定和动态权限一起退出。
#[tauri::command]
async fn connect(app: AppHandle, url: String) -> Result<(), String> {
    let server = server_origin(&url)?;
    let file = config_file(&app).map_err(|e| e.to_string())?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(&file, server.as_str()).map_err(|e| e.to_string())?;
    app.request_restart();
    Ok(())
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
        "overlay" => {
            if let Some(window) = overlay {
                let _ = if window.is_visible().unwrap_or(false) { window.hide() } else { window.show() };
            }
        }
        // 交给网页切换并保存「全部成员 / 只显示说话者」
        "overlay-mode" => {
            let _ = app.emit_to("main", "desktop-overlay-mode", ());
        }
        // 解锁后显示边框,可拖动和调整大小;再点一次锁定并恢复穿透
        "overlay-move" => {
            if let Some(window) = overlay {
                let unlocked = !OVERLAY_UNLOCKED.fetch_xor(true, Ordering::Relaxed);
                let _ = window.show();
                let _ = window.set_decorations(unlocked);
                let _ = window.set_resizable(unlocked);
                let _ = window.set_ignore_cursor_events(!unlocked);
            }
        }
        "server" => {
            // 清除旧地址后重启到本地连接页，同时销毁两个窗口及其来源授权。
            match config_file(app).and_then(|file| Ok(fs::remove_file(file)?)) {
                Ok(()) => app.request_restart(),
                Err(tauri::Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => app.request_restart(),
                Err(error) => eprintln!("无法清除已保存的服务器地址：{error}"),
            }
        }
        "quit" => app.exit(0),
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

fn tray_menu(app: &AppHandle, lang: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let items = tray_labels(lang).items.map(|(id, text)| MenuItem::with_id(app, id, text, true, None::<&str>));
    let items = items.into_iter().collect::<tauri::Result<Vec<_>>>()?;
    let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items.iter().map(|item| item as _).collect();
    Menu::with_items(app, &refs)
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
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![connect])
        .setup(move |app| {
            let handle = app.handle().clone();
            if let Ok(dir) = handle.path().app_config_dir() {
                migrate_old_config(&dir);
            }
            let server = saved_server(&handle);
            let lang = saved_lang(&handle);
            if let Some(server) = &server {
                allow_server(&handle, server)?;
                build_overlay(&handle, server, lang)?;
            }
            build_main(&handle, server.as_ref(), lang)?;
            build_tray(&handle, lang)?;
            // 网页启动和切换语言时同步(菜单只能在主线程改)
            let lang_handle = handle.clone();
            app.listen_any("desktop-lang", move |event| {
                if let Some(lang) = parse_lang(event.payload()) {
                    let app = lang_handle.clone();
                    let _ = lang_handle.run_on_main_thread(move || apply_lang(&app, lang));
                }
            });
            // 网页启动和改键时同步键位(来自 localStorage 的 echo-settings.keys)
            app.listen_any("desktop-keys", move |event| {
                if let Some(next) = hotkey::parse_keys(event.payload()) {
                    *listener_keys.lock().unwrap() = next;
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
            hotkey::spawn(handle, keys.clone());
            Ok(())
        })
        // 关闭主窗口只是隐藏到托盘,语音不断开
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("启动 RallyVox 桌面客户端失败");
}

#[cfg(test)]
mod tests {
    use super::{migrate_old_config, parse_alert, parse_icon, parse_lang, server_origin, tray_labels};
    use std::fs;

    #[test]
    fn migrates_old_config_only_into_missing_new_dir() {
        let root = std::env::temp_dir().join(format!("rallyvox-migrate-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (old, new) = (root.join("com.echoguild.desktop"), root.join("app.rallyvox.desktop"));
        // 旧目录没有 server.txt:不迁移、不建新目录
        migrate_old_config(&new);
        assert!(!new.exists());
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("server.txt"), "https://voice.example.com/").unwrap();
        fs::write(old.join("lang.txt"), "en").unwrap();
        migrate_old_config(&new);
        assert_eq!(fs::read_to_string(new.join("server.txt")).unwrap(), "https://voice.example.com/");
        assert_eq!(fs::read_to_string(new.join("lang.txt")).unwrap(), "en");
        assert!(old.join("server.txt").is_file(), "旧目录保留");
        // 「更换服务器」删掉新 server.txt 后重启:新目录已存在,不再填回旧地址
        fs::remove_file(new.join("server.txt")).unwrap();
        migrate_old_config(&new);
        assert!(!new.join("server.txt").exists());
        fs::remove_dir_all(&root).unwrap();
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
        assert_eq!(en.items.map(|(_, text)| text), ["Show Window", "Show/Hide Overlay", "Overlay: All / Speakers", "Overlay: Move / Lock", "Change Server", "Quit"]);
        assert!(en.items.iter().all(|(_, text)| text.is_ascii()));
        assert_eq!(tray_labels("fr").overlay, "RallyVox · 悬浮窗");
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
}
